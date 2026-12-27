import { chromium } from 'playwright';
import { spawn, execFile } from 'child_process';
import { promisify } from 'util';
import { once } from 'events';
import { pathToFileURL } from 'url';
import path from 'path';
import fs from 'fs';
import os from 'os';

const execFileAsync = promisify(execFile);

const SUPABASE_URL = (process.env.SUPABASE_URL || '')
  .trim()
  .replace(/\/rest\/v1\/?$/i, '')
  .replace(/\/+$/, '');
const SUPABASE_KEY = (process.env.SUPABASE_SERVICE_KEY || '')
  .trim()
  .replace(/^Sb_(publishable|secret)_/, 'sb_$1_');
const JOB_ID = (process.env.JOB_ID || '').trim();

if (!SUPABASE_URL || !SUPABASE_KEY || !JOB_ID) {
  console.error('[fatal] Missing required environment variables: SUPABASE_URL, SUPABASE_SERVICE_KEY, JOB_ID');
  process.exit(1);
}

const SHORT_ID = JOB_ID.slice(0, 8);
let jobTerminal = false;

async function handleShutdownSignal(sig) {
  if (jobTerminal) process.exit(143);
  jobTerminal = true;
  console.error(`[job:${SHORT_ID}] Received ${sig} — marking job failed before exit`);
  try {
    await updateJob({
      status: 'failed',
      error_log: `Render interrupted (${sig}) on cloud runner.`
    });
  } catch {}
  process.exit(143);
}
process.on('SIGTERM', () => { handleShutdownSignal('SIGTERM'); });
process.on('SIGINT', () => { handleShutdownSignal('SIGINT'); });

function sanitizeText(input) {
  let out = String(input ?? '');
  if (SUPABASE_URL) out = out.split(SUPABASE_URL).join('[SUPABASE_URL]');
  if (SUPABASE_KEY) out = out.split(SUPABASE_KEY).join('[REDACTED_KEY]');
  out = out.replace(/https?:\/\/[^\s"'<>]+/gi, '[REDACTED_URL]');
  out = out.replace(/eyJ[a-zA-Z0-9_-]{10,}\.[a-zA-Z0-9_-]{10,}\.[a-zA-Z0-9_-]{10,}/g, '[REDACTED_JWT]');
  out = out.replace(/sb_(?:secret|publishable)_[a-zA-Z0-9_-]+/g, '[REDACTED_SB_KEY]');
  return out;
}

function logInfo(msg) {
  console.log(`[job:${SHORT_ID}] ${sanitizeText(msg)}`);
}

if (SUPABASE_KEY.startsWith('sb_publishable_')) {
  console.warn('[warn] SUPABASE_SERVICE_KEY looks like a publishable key. Swap it to sb_secret_ in GitHub Secrets.');
}

function supaAuthHeaders(extra = {}) {
  const h = { apikey: SUPABASE_KEY, ...extra };
  if (!SUPABASE_KEY.startsWith('sb_')) {
    h.Authorization = `Bearer ${SUPABASE_KEY}`;
  }
  return h;
}

const jsonHeaders = supaAuthHeaders({ 'Content-Type': 'application/json' });

async function fetchWithRetry(url, opts = {}, attempts = 3) {
  let lastErr;
  for (let i = 1; i <= attempts; i++) {
    try {
      const res = await fetch(url, opts);
      if (res.ok || (res.status >= 400 && res.status < 500 && res.status !== 429)) {
        return res;
      }
      lastErr = new Error(`HTTP ${res.status}`);
    } catch (err) {
      lastErr = err;
    }
    if (i < attempts) {
      await new Promise(r => setTimeout(r, 700 * i));
    }
  }
  throw lastErr;
}

async function updateJob(patch) {
  try {
    const res = await fetchWithRetry(`${SUPABASE_URL}/rest/v1/render_jobs?id=eq.${JOB_ID}`, {
      method: 'PATCH',
      headers: jsonHeaders,
      body: JSON.stringify(patch)
    });
    if (!res.ok) {
      logInfo(`Warning: status patch returned HTTP ${res.status}`);
    }
  } catch (err) {
    logInfo(`Warning: status patch failed (${err.message})`);
  }
}

function interpolate(str = '', vars = {}) {
  return String(str).replace(/\{\{\s*([\w.-]+)\s*\}\}/g, (_, key) =>
    vars[key] !== undefined && vars[key] !== null ? String(vars[key]) : ''
  );
}

function escHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, c => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  }[c]));
}

function ensureEven(n, fallback) {
  const num = Math.round(Number(n) || fallback);
  return Math.max(2, Math.floor(num / 2) * 2);
}

function clamp(n, min, max, fallback) {
  const v = Number(n);
  if (!Number.isFinite(v)) return fallback;
  return Math.min(max, Math.max(min, v));
}

function hexToFfmpegColor(hex, fallback = '0x000000') {
  const m = /^#([0-9a-fA-F]{6})$/.exec(String(hex || '').trim());
  return m ? `0x${m[1]}` : fallback;
}

function buildHtmlDocument({ html = '', css = '', js = '', variables = {} }) {
  const h = interpolate(html, variables);
  const c = interpolate(css, variables);
  const j = interpolate(js, variables);

  if (/<html[\s>]/i.test(h)) {
    let doc = h;
    if (c.trim()) {
      doc = /<\/head>/i.test(doc)
        ? doc.replace(/<\/head>/i, `<style>${c}</style></head>`)
        : `<style>${c}</style>${doc}`;
    }
    if (j.trim()) {
      doc = /<\/body>/i.test(doc)
        ? doc.replace(/<\/body>/i, `<script>${j}</script></body>`)
        : `${doc}<script>${j}</script>`;
    }
    return doc;
  }

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <style>
    html, body { margin: 0; padding: 0; overflow: hidden; }
    ${c}
  </style>
</head>
<body>
  ${h}
  <script>${j}</script>
</body>
</html>`;
}

async function downloadToFile(url, destPath, label = 'Media') {
  const res = await fetchWithRetry(url, {}, 3);
  if (!res.ok) throw new Error(`${label} download failed with HTTP ${res.status}`);
  const buf = Buffer.from(await res.arrayBuffer());
  if (!buf.length) throw new Error(`Downloaded ${label.toLowerCase()} file is empty`);
  fs.writeFileSync(destPath, buf);
  return buf.length;
}

async function probeMedia(filePath) {
  try {
    const { stdout } = await execFileAsync('ffprobe', [
      '-v', 'error',
      '-print_format', 'json',
      '-show_format',
      '-show_streams',
      filePath
    ]);
    const data = JSON.parse(stdout || '{}');
    const dur = parseFloat(data?.format?.duration);
    const streams = Array.isArray(data?.streams) ? data.streams : [];
    const hasAudio = streams.some(s => s.codec_type === 'audio');
    const vStream = streams.find(s => s.codec_type === 'video');
    return {
      duration: Number.isFinite(dur) && dur > 0 ? dur : null,
      hasAudio,
      width: vStream?.width || null,
      height: vStream?.height || null
    };
  } catch {
    return { duration: null, hasAudio: false, width: null, height: null };
  }
}

function runFfmpeg(args, label) {
  return new Promise((resolve, reject) => {
    const proc = spawn('ffmpeg', args, { stdio: ['ignore', 'ignore', 'pipe'] });
    let errTail = '';
    proc.stderr.on('data', chunk => {
      errTail += chunk.toString();
      if (errTail.length > 6000) errTail = errTail.slice(-6000);
    });
    proc.on('error', reject);
    proc.on('close', code => {
      if (code === 0) return resolve();
      reject(new Error(`${label} failed (exit ${code}): ${errTail.slice(-900)}`));
    });
  });
}

async function uploadToStorage(storagePath, buffer, contentType) {
  const res = await fetchWithRetry(`${SUPABASE_URL}/storage/v1/object/renders/${storagePath}`, {
    method: 'POST',
    headers: supaAuthHeaders({
      'Content-Type': contentType,
      'x-upsert': 'true'
    }),
    body: buffer
  }, 3);
  if (!res.ok) {
    throw new Error(`Storage upload failed (HTTP ${res.status})`);
  }
  return `${SUPABASE_URL}/storage/v1/object/public/renders/${storagePath}`;
}

/**
 * Deterministic virtual clock injected at BrowserContext level before navigation.
 */
function installVirtualClock() {
  let now = 0;
  let nextId = 1;
  const rafQueue = new Map();
  const timers = new Map();
  const RealDate = window.Date;
  const RealSetTimeout = window.setTimeout.bind(window);
  window.__hvsRealSetTimeout = RealSetTimeout;

  window.Date = class extends RealDate {
    constructor(...args) {
      super(...(args.length ? args : [now]));
    }
    static now() { return now; }
  };

  try {
    Object.defineProperty(window.performance, 'now', {
      value: () => now,
      configurable: true,
      writable: true
    });
  } catch {
    try { window.performance.now = () => now; } catch {}
  }

  window.requestAnimationFrame = (cb) => {
    const id = nextId++;
    rafQueue.set(id, cb);
    return id;
  };
  window.cancelAnimationFrame = (id) => rafQueue.delete(id);

  window.setTimeout = (fn, delay = 0, ...args) => {
    const id = nextId++;
    timers.set(id, { fn, args, due: now + Math.max(0, Number(delay) || 0), repeat: null });
    return id;
  };
  window.clearTimeout = (id) => timers.delete(id);

  window.setInterval = (fn, delay = 16, ...args) => {
    const id = nextId++;
    const step = Math.max(1, Number(delay) || 16);
    timers.set(id, { fn, args, due: now + step, repeat: step });
    return id;
  };
  window.clearInterval = (id) => timers.delete(id);

  function syncTimelines(tMs) {
    if (document.getAnimations) {
      const anims = (() => {
        try { return document.getAnimations({ subtree: true }); }
        catch { return document.getAnimations(); }
      })();
      for (const anim of anims) {
        try {
          anim.pause();
          anim.currentTime = tMs;
        } catch {}
      }
    }
    document.querySelectorAll('svg').forEach(svg => {
      try {
        if (typeof svg.pauseAnimations === 'function') {
          svg.pauseAnimations();
          svg.setCurrentTime(tMs / 1000);
        }
      } catch {}
    });
    document.querySelectorAll('video').forEach(v => {
      try {
        v.pause();
        v.currentTime = tMs / 1000;
      } catch {}
    });
  }

  function flushTimersAndRaf() {
    let safety = 0;
    while (safety < 500) {
      let earliestId = null;
      let earliestDue = Infinity;
      for (const [id, t] of timers.entries()) {
        if (t.due <= now && t.due < earliestDue) {
          earliestDue = t.due;
          earliestId = id;
        }
      }
      if (earliestId === null) break;
      const t = timers.get(earliestId);
      if (t.repeat) t.due += t.repeat;
      else timers.delete(earliestId);
      if (typeof t.fn === 'function') {
        try { t.fn(...t.args); } catch {}
      }
      safety++;
    }

    const batch = Array.from(rafQueue.values());
    rafQueue.clear();
    for (const cb of batch) {
      try { cb(now); } catch {}
    }
  }

  function driveCustomRenderScene(tMs) {
    const tSec = tMs / 1000;
    if (typeof window.renderScene === 'function') {
      try { window.renderScene(tSec); } catch {}
    } else if (typeof window.renderAt === 'function') {
      try { window.renderAt(tSec); } catch {}
    }
  }

  // Protected namespace so scene scripts defining window.__advanceFrame (in seconds) NEVER hijack our clock
  window.__hvsClock = {
    init: () => {
      now = 0;
      syncTimelines(0);
      flushTimersAndRaf();
      driveCustomRenderScene(0);
    },
    advanceMs: (dtMs) => {
      now += Math.max(0, Number(dtMs) || 0);
      syncTimelines(now);
      flushTimersAndRaf();
      driveCustomRenderScene(now);
    },
    setTimeMs: (tMs) => {
      now = Math.max(0, Number(tMs) || 0);
      syncTimelines(now);
      flushTimersAndRaf();
      driveCustomRenderScene(now);
    }
  };

  // Capture dynamic HTMLAudioElement.play() calls with exact virtual timestamp for SFX rendering
  window.__hvsCapturedSfx = [];
  try {
    const origPlay = HTMLMediaElement.prototype.play;
    HTMLMediaElement.prototype.play = function() {
      try {
        if (this.tagName === 'AUDIO' || (this instanceof Audio)) {
          const src = this.currentSrc || this.src || (this.querySelector && this.querySelector('source')?.src) || '';
          if (src) {
            window.__hvsCapturedSfx.push({
              src: String(src),
              startSec: Number((now / 1000).toFixed(3)),
              volume: Math.round((Number.isFinite(this.volume) ? this.volume : 1) * 100),
              loop: Boolean(this.loop)
            });
          }
        }
      } catch {}
      return Promise.resolve();
    };
    window.__hvsOrigMediaPlay = origPlay;
  } catch {}
}

/**
 * Evaluate a clip's speed at normalized progress u in [0, 1].
 */
function sampleSpeedRamp(clip, u) {
  const base = clamp(clip.speed, 0.1, 16, 1.0);
  const ramp = Array.isArray(clip.speedRamp) ? clip.speedRamp : [];
  if (ramp.length < 2) return base;
  const pts = [...ramp].sort((a, b) => a.t - b.t);
  const x = Math.min(1, Math.max(0, u));
  if (x <= pts[0].t) return clamp(pts[0].s, 0.1, 16, base);
  if (x >= pts[pts.length - 1].t) return clamp(pts[pts.length - 1].s, 0.1, 16, base);
  for (let i = 0; i < pts.length - 1; i++) {
    const a = pts[i], b = pts[i + 1];
    if (x >= a.t && x <= b.t) {
      const f = (b.t - a.t) > 0.0001 ? (x - a.t) / (b.t - a.t) : 0;
      return clamp(a.s + (b.s - a.s) * f, 0.1, 16, base);
    }
  }
  return base;
}

/**
 * Build valid FFmpeg atempo chain for any speed in [0.1, 16.0].
 * FFmpeg's atempo filter accepts [0.5, 2.0] per stage, so we chain stages.
 */
function buildAtempoChain(speed, preservePitch = true) {
  const sp = clamp(speed, 0.1, 16, 1.0);
  if (Math.abs(sp - 1.0) < 0.005) return [];
  if (!preservePitch) {
    const sr = Math.max(8000, Math.min(192000, Math.round(48000 * sp)));
    return [`asetrate=${sr}`, 'aresample=48000'];
  }
  const chain = [];
  let rem = sp;
  while (rem > 2.0) {
    chain.push('atempo=2.0');
    rem /= 2.0;
  }
  while (rem < 0.5) {
    chain.push('atempo=0.5');
    rem /= 0.5;
  }
  if (Math.abs(rem - 1.0) > 0.004) {
    chain.push(`atempo=${rem.toFixed(4)}`);
  }
  return chain;
}

/**
 * Build color grading + filter preset + temperature + exposure + blur + vignette filters.
 */
function buildClipColorFilters(clip) {
  let brightness = clamp(clip.brightness, -50, 50, 0) / 100;
  let contrast = clamp(clip.contrast, 50, 200, 100) / 100;
  let saturation = clamp(clip.saturation, 0, 200, 100) / 100;
  const exposure = clamp(clip.exposure, -100, 100, 0) / 100;
  const temp = clamp(clip.temperature, -100, 100, 0) / 100;
  const preset = String(clip.filter || 'none').toLowerCase();

  let rs = 0, gs = 0, bs = 0, rh = 0, bh = 0;

  if (preset === 'vivid') {
    contrast += 0.12; saturation += 0.35;
  } else if (preset === 'cinematic') {
    contrast += 0.14; saturation = Math.max(0, saturation - 0.16); brightness -= 0.03;
    rs -= 0.03; gs += 0.01; bs += 0.06; rh += 0.04; bh -= 0.03;
  } else if (preset === 'warm') {
    saturation += 0.10; rs += 0.08; gs += 0.02; bs -= 0.08; rh += 0.06; bh -= 0.05;
  } else if (preset === 'cool') {
    rs -= 0.07; gs += 0.01; bs += 0.09; rh -= 0.05; bh += 0.06;
  } else if (preset === 'bw') {
    saturation = 0; contrast += 0.16;
  } else if (preset === 'vintage') {
    saturation = Math.max(0, saturation - 0.32); contrast -= 0.06; brightness += 0.02;
    rs += 0.10; gs += 0.04; bs -= 0.10;
  } else if (preset === 'high_contrast') {
    contrast += 0.32; saturation += 0.12;
  }

  // Exposure shifts brightness & gamma smoothly
  brightness = clamp(brightness + exposure * 0.22, -0.5, 0.5, 0);
  const gamma = clamp(1.0 + exposure * 0.45, 0.5, 2.0, 1.0);
  contrast = clamp(contrast, 0.5, 2.2, 1.0);
  saturation = clamp(saturation, 0.0, 2.5, 1.0);

  // Temperature shifts red/blue balance
  rs = clamp(rs + temp * 0.16, -0.5, 0.5, 0);
  bs = clamp(bs - temp * 0.16, -0.5, 0.5, 0);
  rh = clamp(rh + temp * 0.10, -0.5, 0.5, 0);
  bh = clamp(bh - temp * 0.10, -0.5, 0.5, 0);

  const filters = [];
  if (Math.abs(brightness) > 0.005 || Math.abs(contrast - 1) > 0.005 || Math.abs(saturation - 1) > 0.005 || Math.abs(gamma - 1) > 0.01) {
    filters.push(`eq=brightness=${brightness.toFixed(3)}:contrast=${contrast.toFixed(3)}:saturation=${saturation.toFixed(3)}:gamma=${gamma.toFixed(3)}`);
  }
  if (Math.abs(rs) > 0.005 || Math.abs(gs) > 0.005 || Math.abs(bs) > 0.005 || Math.abs(rh) > 0.005 || Math.abs(bh) > 0.005) {
    filters.push(`colorbalance=rs=${rs.toFixed(3)}:gs=${gs.toFixed(3)}:bs=${bs.toFixed(3)}:rh=${rh.toFixed(3)}:bh=${bh.toFixed(3)}`);
  }

  const blurPx = clamp(clip.blur, 0, 20, 0);
  if (blurPx > 0.2) {
    filters.push(`gblur=sigma=${(blurPx * 0.85).toFixed(2)}`);
  }

  const vig = clamp(clip.vignette, 0, 100, 0) / 100;
  if (vig > 0.04) {
    filters.push(`vignette=angle=${(0.32 + vig * 0.52).toFixed(3)}`);
  }

  return filters;
}

/**
 * Render an HTML clip deterministically via Playwright Chromium.
 */
/**
 * Deterministic 48kHz 16-bit Stereo PCM WAV Synthesizer for built-in SFX presets.
 * Produces crisp studio-grade SFX with zero external dependencies.
 */
function synthesizeProceduralSfxWav(preset, destPath) {
  const sr = 48000;
  const key = String(preset || 'pop').toLowerCase();
  const durMap = {
    pop: 0.16,
    click: 0.08,
    whoosh: 0.55,
    boom: 0.95,
    chime: 0.85,
    shatter: 0.90,
    glitch: 0.35,
    riser: 1.50
  };
  const dur = durMap[key] || 0.25;
  const totalSamples = Math.max(1, Math.floor(sr * dur));
  const left = new Float32Array(totalSamples);
  const right = new Float32Array(totalSamples);

  // Deterministic PRNG for noise-based SFX (whoosh, shatter, glitch)
  let seed = 19842026;
  const rand = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return (seed / 4294967296) * 2 - 1;
  };

  let lpL = 0, lpR = 0;
  for (let i = 0; i < totalSamples; i++) {
    const t = i / sr;
    const u = t / dur;
    let sL = 0, sR = 0;

    if (key === 'pop') {
      const freq = 520 * Math.pow(0.24, u);
      const env = Math.pow(1 - u, 2.4) * Math.min(1, t / 0.003);
      const val = Math.sin(2 * Math.PI * freq * t) * 0.85 + Math.sin(2 * Math.PI * freq * 2.1 * t) * 0.18;
      sL = sR = val * env;
    } else if (key === 'click') {
      const env = Math.exp(-t * 68) * Math.min(1, t / 0.001);
      const val = (Math.sin(2 * Math.PI * 1950 * t) * 0.55 + rand() * 0.45) * env;
      sL = sR = val * 0.92;
    } else if (key === 'whoosh') {
      const env = Math.sin(Math.PI * u) * Math.pow(Math.sin(Math.PI * u), 0.7);
      const alpha = 0.04 + 0.32 * Math.sin(Math.PI * u);
      lpL += alpha * (rand() - lpL);
      lpR += alpha * (rand() - lpR);
      const panL = 1.0 - 0.35 * u;
      const panR = 0.65 + 0.35 * u;
      sL = lpL * env * 1.45 * panL;
      sR = lpR * env * 1.45 * panR;
    } else if (key === 'boom') {
      const f = 98 * Math.pow(0.32, Math.min(1, t / 0.42));
      const env = Math.exp(-t * 3.8) * Math.min(1, t / 0.004);
      const punch = Math.sin(2 * Math.PI * f * t) * 0.92;
      const sub = Math.sin(2 * Math.PI * 42 * t) * 0.42 * Math.exp(-t * 2.5);
      const thud = rand() * Math.exp(-t * 34) * 0.35;
      sL = sR = Math.tanh((punch + sub + thud) * 1.25) * env;
    } else if (key === 'chime') {
      const env1 = Math.exp(-t * 4.5) * Math.min(1, t / 0.003);
      const t2 = Math.max(0, t - 0.09);
      const env2 = t >= 0.09 ? Math.exp(-t2 * 4.0) * Math.min(1, t2 / 0.003) : 0;
      const bell1 = (Math.sin(2 * Math.PI * 1318.5 * t) * 0.55 + Math.sin(2 * Math.PI * 2637 * t) * 0.25) * env1;
      const bell2 = (Math.sin(2 * Math.PI * 1760.0 * t2) * 0.58 + Math.sin(2 * Math.PI * 3520 * t2) * 0.22) * env2;
      sL = bell1 * 0.85 + bell2 * 0.72;
      sR = bell1 * 0.72 + bell2 * 0.88;
    } else if (key === 'shatter') {
      const burst = rand() * Math.exp(-t * 14) * Math.min(1, t / 0.002);
      // High-pass shimmer for breaking glass
      lpL += 0.22 * (burst - lpL);
      const hpL = burst - lpL;
      let shardsL = 0, shardsR = 0;
      const freqs = [2840, 3490, 4180, 5120, 6240, 7380];
      for (let k = 0; k < freqs.length; k++) {
        const dt = t - k * 0.055;
        if (dt > 0) {
          const se = Math.exp(-dt * 12) * 0.22;
          const tone = Math.sin(2 * Math.PI * freqs[k] * dt) * se;
          if (k % 2 === 0) { shardsL += tone; shardsR += tone * 0.45; }
          else { shardsR += tone; shardsL += tone * 0.45; }
        }
      }
      sL = Math.tanh((hpL * 1.35 + shardsL) * 1.15);
      sR = Math.tanh((hpL * 1.20 + shardsR) * 1.15);
    } else if (key === 'glitch') {
      const gate = ((Math.floor(t * 42) % 3) !== 0) ? 1 : 0.08;
      const env = (1 - u * 0.65) * gate;
      const sq = Math.sin(2 * Math.PI * (240 + Math.floor(t * 28) * 190) * t) > 0 ? 0.5 : -0.5;
      sL = (sq * 0.55 + rand() * 0.45) * env * 0.82;
      sR = (sq * 0.45 + rand() * 0.55) * env * 0.82;
    } else if (key === 'riser') {
      const env = Math.pow(u, 2.2) * (1 - Math.max(0, (u - 0.94) / 0.06));
      const f = 140 * Math.pow(7.5, u);
      const alpha = 0.03 + 0.42 * u;
      lpL += alpha * (rand() - lpL);
      const tone = Math.sin(2 * Math.PI * f * t * 0.5) * 0.45 + Math.sin(2 * Math.PI * (f * 1.006) * t * 0.5) * 0.45;
      sL = (tone * 0.55 + lpL * 0.85) * env;
      sR = (tone * 0.55 - lpL * 0.75) * env;
    } else {
      const env = Math.exp(-t * 16);
      sL = sR = Math.sin(2 * Math.PI * 660 * t) * env * 0.8;
    }

    left[i] = Math.max(-0.98, Math.min(0.98, sL));
    right[i] = Math.max(-0.98, Math.min(0.98, sR));
  }

  const dataBytes = totalSamples * 4; // 2ch * 16-bit
  const buf = Buffer.alloc(44 + dataBytes);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(2, 22);
  buf.writeUInt32LE(sr, 24);
  buf.writeUInt32LE(sr * 4, 28);
  buf.writeUInt16LE(4, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(dataBytes, 40);

  let pos = 44;
  for (let i = 0; i < totalSamples; i++) {
    buf.writeInt16LE(Math.round(left[i] * 32767), pos);
    buf.writeInt16LE(Math.round(right[i] * 32767), pos + 2);
    pos += 4;
  }
  fs.writeFileSync(destPath, buf);
  return dur;
}

/**
 * Extract static SFX_CUES array from HTML/JS source if defined:
 * e.g. const SFX_CUES = [{ t: 2.5, type: 'shatter', volume: 100 }];
 */
function extractStaticHtmlSfxCues(htmlSource = '', jsSource = '') {
  const combined = `${htmlSource}\n${jsSource}`;
  const m = /(?:const|let|var|window\.)\s*SFX_CUES\s*=\s*\[([\s\S]*?)\]\s*;/.exec(combined);
  if (!m || !m[1]) return [];
  const cues = [];
  const objRe = /\{([^{}]+)\}/g;
  let om;
  while ((om = objRe.exec(m[1])) !== null) {
    const b = om[1];
    const tM = /\b(?:t|time|s|start)\s*:\s*(\d+(?:\.\d+)?)/.exec(b);
    const tyM = /\b(?:type|preset|sfx|name)\s*:\s*["'`]([a-zA-Z0-9_-]+)["'`]/.exec(b);
    const urlM = /\b(?:url|src)\s*:\s*["'`](https?:\/\/[^"'`]+|data:audio\/[^"'`]+)["'`]/.exec(b);
    const vM = /\b(?:vol|volume)\s*:\s*(\d+(?:\.\d+)?)/.exec(b);
    const pM = /\b(?:pitch)\s*:\s*(\d+(?:\.\d+)?)/.exec(b);
    if (!tM || (!tyM && !urlM)) continue;
    cues.push({
      start: Number(tM[1]),
      preset: tyM ? tyM[1].toLowerCase() : null,
      src: urlM ? urlM[1] : null,
      volume: vM ? clamp(Number(vM[1]), 0, 200, 100) : 100,
      pitch: pM ? clamp(Number(pM[1]), 0.5, 2.0, 1.0) : 1.0
    });
  }
  return cues;
}

async function prepareHtmlWorkerPage(browser, scenePath, width, height, scale, blurGuard) {
  const context = await browser.newContext({
    viewport: { width, height },
    deviceScaleFactor: scale,
    userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
  });

  await context.addInitScript(installVirtualClock);
  const page = await context.newPage();
  await page.goto(`${pathToFileURL(scenePath).href}?headless=1&clean=1&energy=hyper&introEnd=banner`, { waitUntil: 'load', timeout: 60000 });
  await page.waitForLoadState('networkidle', { timeout: 6500 }).catch(() => {});

  const baseHideCss = '#studioHud,#record-toast{display:none!important;opacity:0!important;visibility:hidden!important;}';
  const injectedCss = blurGuard
    ? `${baseHideCss} *,*::before,*::after{backdrop-filter:none!important;-webkit-backdrop-filter:none!important;}`
    : baseHideCss;
  await page.addStyleTag({ content: injectedCss }).catch(() => {});

  const clockInfo = await page.evaluate(async ({ vpW, vpH }) => {
    const waitMs = (ms) => new Promise(r => (window.__hvsRealSetTimeout || setTimeout)(r, ms));
    // Apply clean-record / hud-hidden states and 16:9 Outro hide-slots automatically
    if (document.body) {
      document.body.classList.add('hud-hidden', 'clean-record');
    }
    const stageEl = document.getElementById('stage');
    if (stageEl && vpW > vpH) {
      const styleText = Array.from(document.querySelectorAll('style')).map(s => s.textContent || '').join('\n');
      if (/hide-slots/.test(styleText)) stageEl.classList.add('hide-slots');
    }
    // Wait for Google Fonts (Anton, Montserrat, Space Grotesk, etc.) before Frame 0
    if (document.fonts && document.fonts.ready) {
      await Promise.race([document.fonts.ready, waitMs(5000)]);
    }
    const imgs = Array.from(document.images || []);
    await Promise.race([
      Promise.all(imgs.map(img => {
        if (img.complete) return img.decode ? img.decode().catch(() => {}) : Promise.resolve();
        return new Promise(res => {
          img.addEventListener('load', () => (img.decode ? img.decode().catch(() => {}).finally(res) : res()), { once: true });
          img.addEventListener('error', res, { once: true });
        });
      })),
      waitMs(7500)
    ]);
    if (window.__renderReady && typeof window.__renderReady.then === 'function') {
      await Promise.race([window.__renderReady, waitMs(5000)]);
    }
    if (window.__hvsClock) window.__hvsClock.init();
    return {
      ready: Boolean(window.__hvsClock && typeof window.__hvsClock.advanceMs === 'function'),
      hasRenderScene: typeof window.renderScene === 'function' || typeof window.renderAt === 'function'
    };
  }, { vpW: width, vpH: height });

  if (!clockInfo.ready) {
    await context.close();
    throw new Error('Virtual clock failed to initialize');
  }

  let cdp = null;
  try {
    cdp = await context.newCDPSession(page);
  } catch {}

  return { context, page, cdp, hasRenderScene: clockInfo.hasRenderScene };
}

async function captureFrameBuffer(page, cdp, useJpeg) {
  if (cdp) {
    try {
      const res = await cdp.send('Page.captureScreenshot', useJpeg
        ? { format: 'jpeg', quality: 96, fromSurface: true }
        : { format: 'png', fromSurface: true }
      );
      if (res && res.data) return Buffer.from(res.data, 'base64');
    } catch {}
  }
  return page.screenshot(useJpeg
    ? { type: 'jpeg', quality: 96, animations: 'allow' }
    : { type: 'png', animations: 'allow' }
  );
}

/**
 * Render an HTML clip deterministically via Playwright Chromium.
 * Uses multi-core parallel workers for seekable window.renderScene(t) scenes
 * and fast CDP HQ-JPEG capture for heavy 1080p/4K workloads.
 */
async function renderHtmlClipToRaw(browser, clip, idx, width, height, fps, scale, renderOpts, onProgress) {
  const duration = clamp(clip.duration, 0.2, 180, 5);
  const totalFrames = Math.max(1, Math.round(duration * fps));
  const frameMs = 1000 / fps;
  const trimStartMs = Math.max(0, Number(clip.trimStart) || 0) * 1000;

  const useJpeg = (renderOpts?.captureMode || 'fast_jpeg') !== 'lossless_png';
  const blurGuard = renderOpts?.blurGuard !== false;
  const cpuCount = Math.max(1, (os.cpus() || []).length);
  const reqWorkers = Number(renderOpts?.workers) || 0;
  const maxWorkers = reqWorkers > 0 ? clamp(reqWorkers, 1, 4, 2) : Math.min(4, cpuCount);

  const fullHtml = buildHtmlDocument({
    html: clip.html || '',
    css: clip.css || '',
    js: clip.js || '',
    variables: clip.variables || {}
  });
  const scenePath = path.resolve(`scene_clip_${idx}.html`);
  fs.writeFileSync(scenePath, fullHtml, 'utf8');

  // Precompute exact timestamp (ms) for every output frame (handles speedRamp cleanly)
  const frameTimesMs = new Float64Array(totalFrames);
  frameTimesMs[0] = trimStartMs;
  for (let i = 1; i < totalFrames; i++) {
    const u = totalFrames > 1 ? (i - 1) / (totalFrames - 1) : 0;
    frameTimesMs[i] = frameTimesMs[i - 1] + frameMs * sampleSpeedRamp(clip, u);
  }

  const outPath = path.resolve(`clip_raw_${idx}.mp4`);
  const inCodec = useJpeg ? 'mjpeg' : 'png';

  // Open Worker 0 first to detect window.renderScene(t) seekability
  const worker0 = await prepareHtmlWorkerPage(browser, scenePath, width, height, scale, blurGuard);
  const canParallel = worker0.hasRenderScene && maxWorkers > 1 && totalFrames >= 60;
  const activeWorkers = canParallel ? Math.min(maxWorkers, Math.ceil(totalFrames / 30)) : 1;

  logInfo(
    `HTML Clip ${idx + 1}: ${totalFrames}f (${duration.toFixed(1)}s @ ${fps}fps) | ` +
    `capture=${useJpeg ? 'HQ-JPEG(96)' : 'Lossless-PNG'} | blurGuard=${blurGuard ? 'ON' : 'OFF'} | ` +
    `workers=${activeWorkers}/${cpuCount} CPU (${worker0.hasRenderScene ? 'renderScene parallel' : 'sequential rAF'})`
  );

  let completedFrames = 0;
  const capturedHtmlSfx = [];
  let lastReportedFrac = 0;
  let progressPending = false;
  const reportFrameDone = () => {
    completedFrames++;
    if (!onProgress) return;
    const frac = completedFrames / totalFrames;
    if (completedFrames === totalFrames || (!progressPending && frac - lastReportedFrac >= 0.03)) {
      lastReportedFrac = frac;
      progressPending = true;
      Promise.resolve(onProgress(frac)).catch(() => {}).finally(() => { progressPending = false; });
    }
  };

  if (activeWorkers === 1) {
    let encodeCode = -1;
    let ffmpegErr = '';
    try {
      if (trimStartMs > 0) {
        if (worker0.hasRenderScene) {
          await worker0.page.evaluate((ms) => window.__hvsClock.setTimeMs(ms), trimStartMs);
        } else {
          await worker0.page.evaluate((ms) => window.__hvsClock.advanceMs(ms), trimStartMs);
        }
      }

      const ffmpeg = spawn('ffmpeg', [
        '-y',
        '-f', 'image2pipe',
        '-vcodec', inCodec,
        '-r', String(fps),
        '-i', 'pipe:0',
        '-vf', `scale=${width}:${height}:flags=lanczos`,
        '-c:v', 'libx264',
        '-pix_fmt', 'yuv420p',
        '-crf', '14',
        '-preset', 'veryfast',
        outPath
      ], { stdio: ['pipe', 'ignore', 'pipe'] });

      ffmpeg.stdin.on('error', () => {});
      ffmpeg.stderr.on('data', ch => {
        ffmpegErr += ch.toString();
        if (ffmpegErr.length > 4000) ffmpegErr = ffmpegErr.slice(-4000);
      });

      for (let i = 0; i < totalFrames; i++) {
        const buf = await captureFrameBuffer(worker0.page, worker0.cdp, useJpeg);
        if (!ffmpeg.stdin.write(buf)) await once(ffmpeg.stdin, 'drain');

        if (i < totalFrames - 1) {
          if (worker0.hasRenderScene) {
            await worker0.page.evaluate((ms) => window.__hvsClock.setTimeMs(ms), frameTimesMs[i + 1]);
          } else {
            const stepMs = frameTimesMs[i + 1] - frameTimesMs[i];
            await worker0.page.evaluate((dt) => window.__hvsClock.advanceMs(dt), stepMs);
          }
        }
        reportFrameDone();
      }

      ffmpeg.stdin.end();
      [encodeCode] = await once(ffmpeg, 'close');
      if (renderOpts?.captureHtmlSfx) {
        try {
          const cap = await worker0.page.evaluate(() => Array.isArray(window.__hvsCapturedSfx) ? window.__hvsCapturedSfx : []);
          capturedHtmlSfx.push(...cap);
        } catch {}
      }
    } finally {
      await worker0.context.close();
    }

    if (encodeCode !== 0) {
      throw new Error(`HTML clip ${idx} encode failed: ${ffmpegErr.slice(-500)}`);
    }
  } else {
    // Multi-core parallel chunk rendering for stateless renderScene(t) scenes
    const chunkSize = Math.ceil(totalFrames / activeWorkers);
    const chunks = [];
    for (let w = 0; w < activeWorkers; w++) {
      const startF = w * chunkSize;
      const endF = Math.min(totalFrames, startF + chunkSize);
      if (startF < endF) {
        chunks.push({ w, startF, endF, outChunk: path.resolve(`clip_raw_${idx}_w${w}.mp4`) });
      }
    }

    const runChunk = async (chunk) => {
      const worker = chunk.w === 0
        ? worker0
        : await prepareHtmlWorkerPage(browser, scenePath, width, height, scale, blurGuard);

      let encodeCode = -1;
      let ffmpegErr = '';
      try {
        const ffmpeg = spawn('ffmpeg', [
          '-y',
          '-f', 'image2pipe',
          '-vcodec', inCodec,
          '-r', String(fps),
          '-i', 'pipe:0',
          '-vf', `scale=${width}:${height}:flags=lanczos`,
          '-c:v', 'libx264',
          '-pix_fmt', 'yuv420p',
          '-crf', '14',
          '-preset', 'veryfast',
          '-threads', '2',
          chunk.outChunk
        ], { stdio: ['pipe', 'ignore', 'pipe'] });

        ffmpeg.stdin.on('error', () => {});
        ffmpeg.stderr.on('data', ch => {
          ffmpegErr += ch.toString();
          if (ffmpegErr.length > 3000) ffmpegErr = ffmpegErr.slice(-3000);
        });

        for (let i = chunk.startF; i < chunk.endF; i++) {
          await worker.page.evaluate((ms) => window.__hvsClock.setTimeMs(ms), frameTimesMs[i]);
          const buf = await captureFrameBuffer(worker.page, worker.cdp, useJpeg);
          if (!ffmpeg.stdin.write(buf)) await once(ffmpeg.stdin, 'drain');
          reportFrameDone();
        }

        ffmpeg.stdin.end();
        [encodeCode] = await once(ffmpeg, 'close');
        if (renderOpts?.captureHtmlSfx) {
          try {
            const cap = await worker.page.evaluate(() => Array.isArray(window.__hvsCapturedSfx) ? window.__hvsCapturedSfx : []);
            capturedHtmlSfx.push(...cap);
          } catch {}
        }
      } finally {
        await worker.context.close();
      }

      if (encodeCode !== 0) {
        throw new Error(`HTML clip ${idx} worker ${chunk.w} failed: ${ffmpegErr.slice(-500)}`);
      }
      return chunk.outChunk;
    };

    let chunkPaths;
    try {
      chunkPaths = await Promise.all(chunks.map(runChunk));
    } catch (err) {
      await worker0.context.close().catch(() => {});
      throw err;
    }

    const listFile = path.resolve(`concat_html_${idx}.txt`);
    fs.writeFileSync(listFile, chunkPaths.map(p => `file '${p.replace(/'/g, "'\\''")}'`).join('\n'));
    await runFfmpeg(['-y', '-f', 'concat', '-safe', '0', '-i', listFile, '-c', 'copy', outPath], `Concat parallel HTML clip ${idx}`);
  }

  // If reversed, apply FFmpeg reverse cleanly on the captured clip
  if (clip.reverse) {
    const revPath = path.resolve(`clip_rev_${idx}.mp4`);
    await runFfmpeg(['-y', '-i', outPath, '-vf', 'reverse', '-c:v', 'libx264', '-crf', '14', '-preset', 'veryfast', '-pix_fmt', 'yuv420p', revPath], `Reverse HTML clip ${idx}`);
    return { path: revPath, hasAudio: false, duration: totalFrames / fps, capturedHtmlSfx };
  }

  return { path: outPath, hasAudio: false, duration: totalFrames / fps, capturedHtmlSfx };
}

/**
 * Render a Freeze Frame clip (from either a video URL or an HTML snapshot).
 */
async function renderFreezeClipToRaw(browser, clip, idx, width, height, fps) {
  const duration = clamp(clip.duration, 0.2, 60, 2);
  const frameImg = path.resolve(`freeze_${idx}.png`);
  const outPath = path.resolve(`clip_raw_${idx}.mp4`);

  if (clip.sourceUrl) {
    const srcPath = path.resolve(`freeze_src_${idx}.mp4`);
    await downloadToFile(clip.sourceUrl, srcPath, 'Freeze source video');
    const ts = Math.max(0, Number(clip.freezeTime) || 0);
    await runFfmpeg(['-y', '-ss', ts.toFixed(3), '-i', srcPath, '-frames:v', '1', frameImg], `Freeze extract ${idx}`);
  } else {
    const fullHtml = buildHtmlDocument({
      html: clip.html || '', css: clip.css || '', js: clip.js || '', variables: clip.variables || {}
    });
    const scenePath = path.resolve(`freeze_scene_${idx}.html`);
    fs.writeFileSync(scenePath, fullHtml, 'utf8');
    const ctx = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: 1 });
    try {
      await ctx.addInitScript(installVirtualClock);
      const page = await ctx.newPage();
      await page.goto(`${pathToFileURL(scenePath).href}?headless=1`, { waitUntil: 'load', timeout: 30000 });
      await page.addStyleTag({ content: '#studioHud,#record-toast{display:none!important;opacity:0!important;}' }).catch(() => {});
      await page.evaluate(async (ms) => {
        if (window.__hvsClock) {
          window.__hvsClock.init();
          if (ms > 0) window.__hvsClock.advanceMs(ms);
        }
      }, Math.max(0, Number(clip.freezeTime) || 0) * 1000);
      await page.screenshot({ path: frameImg, type: 'png' });
    } finally {
      await ctx.close();
    }
  }

  await runFfmpeg([
    '-y', '-loop', '1', '-i', frameImg,
    '-t', duration.toFixed(3), '-r', String(fps),
    '-vf', `scale=${width}:${height}:force_original_aspect_ratio=increase:flags=lanczos,crop=${width}:${height},setsar=1`,
    '-c:v', 'libx264', '-crf', '14', '-preset', 'veryfast', '-pix_fmt', 'yuv420p',
    outPath
  ], `Freeze encode ${idx}`);

  return { path: outPath, hasAudio: false, duration };
}

/**
 * Prepare a Video clip (trim, speed/speedRamp, reverse, audio pitch preservation).
 */
async function renderVideoClipToRaw(clip, idx, fps) {
  const srcPath = path.resolve(`src_clip_${idx}.mp4`);
  await downloadToFile(clip.sourceUrl, srcPath, `Video clip ${idx}`);
  const info = await probeMedia(srcPath);
  const srcDur = info.duration || clamp(clip.sourceDuration, 0.2, 180, 5);

  const trimStart = clamp(clip.trimStart, 0, Math.max(0, srcDur - 0.1), 0);
  const trimEnd = Number(clip.trimEnd) > trimStart
    ? clamp(clip.trimEnd, trimStart + 0.1, srcDur, srcDur)
    : srcDur;
  const span = Math.max(0.2, trimEnd - trimStart);
  const speed = clamp(clip.speed, 0.1, 16, 1.0);
  const preservePitch = clip.preservePitch !== false;
  const ramp = Array.isArray(clip.speedRamp) && clip.speedRamp.length >= 2 ? clip.speedRamp : null;

  const outPath = path.resolve(`clip_raw_${idx}.mp4`);
  const wantAudio = info.hasAudio && !clip.muteSource && (clamp(clip.sourceVolume, 0, 200, 100) > 0);

  if (ramp) {
    // Piecewise speed ramp: split trimmed span into 6 smooth segments with individual setpts/atempo
    const segs = 6;
    const segSpan = span / segs;
    const segPaths = [];
    let totalOutDur = 0;

    for (let s = 0; s < segs; s++) {
      const u = (s + 0.5) / segs;
      const segSp = sampleSpeedRamp(clip, u);
      const segStart = trimStart + s * segSpan;
      const segOut = path.resolve(`clip_${idx}_seg_${s}.mp4`);
      const vChain = [`setpts=${(1 / segSp).toFixed(6)}*PTS`, `fps=${fps}`];
      const args = ['-y', '-ss', segStart.toFixed(3), '-t', segSpan.toFixed(3), '-i', srcPath];
      if (wantAudio) {
        const aChain = ['aformat=sample_rates=48000:channel_layouts=stereo', ...buildAtempoChain(segSp, preservePitch)];
        args.push('-vf', vChain.join(','), '-af', aChain.join(','), '-c:a', 'aac', '-b:a', '192k');
      } else {
        args.push('-vf', vChain.join(','), '-an');
      }
      args.push('-c:v', 'libx264', '-crf', '14', '-preset', 'veryfast', '-pix_fmt', 'yuv420p', segOut);
      await runFfmpeg(args, `Speed ramp seg ${s}`);
      segPaths.push(segOut);
      totalOutDur += segSpan / segSp;
    }

    const listFile = path.resolve(`concat_${idx}.txt`);
    fs.writeFileSync(listFile, segPaths.map(p => `file '${p.replace(/'/g, "'\\''")}'`).join('\n'));
    const cArgs = ['-y', '-f', 'concat', '-safe', '0', '-i', listFile];
    if (clip.reverse) {
      cArgs.push('-vf', 'reverse');
      if (wantAudio) cArgs.push('-af', 'areverse');
      cArgs.push('-c:v', 'libx264', '-crf', '14', '-preset', 'veryfast', '-pix_fmt', 'yuv420p');
      if (wantAudio) cArgs.push('-c:a', 'aac', '-b:a', '192k');
    } else {
      cArgs.push('-c', 'copy');
    }
    cArgs.push(outPath);
    await runFfmpeg(cArgs, `Concat ramp clip ${idx}`);
    return { path: outPath, hasAudio: wantAudio, duration: Math.max(0.2, totalOutDur) };
  }

  // Standard uniform speed + optional reverse
  const outDur = Math.max(0.2, span / speed);
  const vFilters = [];
  if (Math.abs(speed - 1.0) > 0.005) vFilters.push(`setpts=${(1 / speed).toFixed(6)}*PTS`);
  if (clip.reverse) vFilters.push('reverse');
  vFilters.push(`fps=${fps}`);

  const args = ['-y', '-ss', trimStart.toFixed(3), '-t', span.toFixed(3), '-i', srcPath, '-vf', vFilters.join(',')];
  if (wantAudio) {
    const aFilters = ['aformat=sample_rates=48000:channel_layouts=stereo', ...buildAtempoChain(speed, preservePitch)];
    if (clip.reverse) aFilters.push('areverse');
    const vol = clamp(clip.sourceVolume, 0, 200, 100) / 100;
    if (Math.abs(vol - 1.0) > 0.01) aFilters.push(`volume=${vol.toFixed(3)}`);
    args.push('-af', aFilters.join(','), '-c:a', 'aac', '-b:a', '192k', '-ar', '48000', '-ac', '2');
  } else {
    args.push('-an');
  }

  args.push('-c:v', 'libx264', '-crf', '14', '-preset', 'veryfast', '-pix_fmt', 'yuv420p', outPath);
  await runFfmpeg(args, `Video clip ${idx}`);
  return { path: outPath, hasAudio: wantAudio, duration: outDur };
}

/**
 * Generate a gradient PNG background via Playwright when bgType === 'gradient'.
 */
async function renderGradientBgPng(browser, width, height, c1, c2) {
  const out = path.resolve('canvas_grad_bg.png');
  const col1 = /^#[0-9a-fA-F]{3,8}$/.test(c1 || '') ? c1 : '#12110F';
  const col2 = /^#[0-9a-fA-F]{3,8}$/.test(c2 || '') ? c2 : '#2A1F14';
  const ctx = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: 1 });
  try {
    const page = await ctx.newPage();
    await page.setContent(`<!DOCTYPE html><html><body style="margin:0;width:100vw;height:100vh;background:linear-gradient(135deg,${col1},${col2});"></body></html>`);
    await page.screenshot({ path: out, type: 'png' });
  } finally {
    await ctx.close();
  }
  return out;
}

/**
 * Apply Crop, Rotate (90/freeform), Flip, Background Fill (black/solid/gradient/blur),
 * Zoom, Ken Burns Pan, Color Grading, and normalize audio presence for seamless transitions.
 */
async function processSingleClipVisuals(browser, rawInfo, clip, idx, canvas, fps) {
  const { width, height } = canvas;
  const outPath = path.resolve(`clip_proc_${idx}.mp4`);
  const dur = Math.max(0.2, rawInfo.duration);

  const args = ['-y', '-i', rawInfo.path];
  let gradInputIdx = null;
  const fitMode = clip.fitMode === 'contain' ? 'contain' : 'cover';
  const bgType = canvas.bgType || 'black';

  if (fitMode === 'contain' && bgType === 'gradient') {
    const gradPng = await renderGradientBgPng(browser, width, height, canvas.bgColor, canvas.bgColor2);
    args.push('-loop', '1', '-t', dur.toFixed(3), '-i', gradPng);
    gradInputIdx = 1;
  }

  // Always add silent audio generator if clip lacks audio so multi-clip xfade/acrossfade never fails
  const silentIdx = gradInputIdx !== null ? 2 : 1;
  if (!rawInfo.hasAudio) {
    args.push('-f', 'lavfi', '-t', dur.toFixed(3), '-i', 'anullsrc=channel_layout=stereo:sample_rate=48000');
  }

  const pre = [];
  // 1. Crop (%)
  const crop = clip.crop || {};
  const ct = clamp(crop.top, 0, 45, 0) / 100;
  const cb = clamp(crop.bottom, 0, 45, 0) / 100;
  const cl = clamp(crop.left, 0, 45, 0) / 100;
  const cr = clamp(crop.right, 0, 45, 0) / 100;
  if (ct + cb > 0.005 || cl + cr > 0.005) {
    const cw = Math.max(0.1, 1 - cl - cr).toFixed(4);
    const ch = Math.max(0.1, 1 - ct - cb).toFixed(4);
    pre.push(`crop=iw*${cw}:ih*${ch}:iw*${cl.toFixed(4)}:ih*${ct.toFixed(4)}`);
  }

  // 2. Rotate (exact 90/180/270 or freeform)
  const rot = clamp(clip.rotate, -180, 180, 0);
  if (rot === 90 || rot === -270) pre.push('transpose=1');
  else if (rot === 180 || rot === -180) pre.push('transpose=1,transpose=1');
  else if (rot === 270 || rot === -90) pre.push('transpose=2');
  else if (Math.abs(rot) > 0.1) {
    const rad = (rot * Math.PI / 180).toFixed(5);
    pre.push(`rotate=${rad}:fillcolor=black@1`);
  }

  // 3. Flip
  if (clip.flipH) pre.push('hflip');
  if (clip.flipV) pre.push('vflip');

  const filterParts = [];
  let vCurr = '0:v';
  if (pre.length) {
    filterParts.push(`[0:v]${pre.join(',')}[v_pre]`);
    vCurr = 'v_pre';
  }

  // 4. Framing & Background Fill
  if (fitMode === 'contain' && bgType === 'blur') {
    filterParts.push(
      `[${vCurr}]split=2[v_bg_in][v_fg_in];` +
      `[v_bg_in]scale=${width}:${height}:force_original_aspect_ratio=increase:flags=lanczos,crop=${width}:${height},gblur=sigma=28,setsar=1[v_bg];` +
      `[v_fg_in]scale=${width}:${height}:force_original_aspect_ratio=decrease:flags=lanczos,setsar=1[v_fg];` +
      `[v_bg][v_fg]overlay=(W-w)/2:(H-h)/2[v_fit]`
    );
    vCurr = 'v_fit';
  } else if (fitMode === 'contain' && bgType === 'gradient' && gradInputIdx !== null) {
    filterParts.push(
      `[${vCurr}]scale=${width}:${height}:force_original_aspect_ratio=decrease:flags=lanczos,setsar=1[v_fg];` +
      `[${gradInputIdx}:v][v_fg]overlay=(W-w)/2:(H-h)/2[v_fit]`
    );
    vCurr = 'v_fit';
  } else if (fitMode === 'contain') {
    const padCol = bgType === 'solid' ? hexToFfmpegColor(canvas.bgColor, '0x000000') : '0x000000';
    filterParts.push(
      `[${vCurr}]scale=${width}:${height}:force_original_aspect_ratio=decrease:flags=lanczos,pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2:${padCol},setsar=1[v_fit]`
    );
    vCurr = 'v_fit';
  } else {
    filterParts.push(
      `[${vCurr}]scale=${width}:${height}:force_original_aspect_ratio=increase:flags=lanczos,crop=${width}:${height},setsar=1[v_fit]`
    );
    vCurr = 'v_fit';
  }

  // 5. Zoom or Ken Burns Pan/Zoom
  const pan = clip.pan || {};
  const post = [];
  if (pan.enabled) {
    const totalF = Math.max(2, Math.round(dur * fps));
    const z0 = clamp(pan.startZoom, 100, 250, 100) / 100;
    const z1 = clamp(pan.endZoom, 100, 250, 120) / 100;
    const x0 = clamp(pan.startX, -50, 50, 0) / 100;
    const y0 = clamp(pan.startY, -50, 50, 0) / 100;
    const x1 = clamp(pan.endX, -50, 50, 0) / 100;
    const y1 = clamp(pan.endY, -50, 50, 0) / 100;
    const pExpr = `min(1,on/${totalF})`;
    const zExpr = `${z0.toFixed(3)}+(${(z1 - z0).toFixed(3)})*${pExpr}`;
    const pxExpr = `${x0.toFixed(3)}+(${(x1 - x0).toFixed(3)})*${pExpr}`;
    const pyExpr = `${y0.toFixed(3)}+(${(y1 - y0).toFixed(3)})*${pExpr}`;
    post.push(`zoompan=z='${zExpr}':x='(iw-iw/zoom)*(0.5+${pxExpr})':y='(ih-ih/zoom)*(0.5+${pyExpr})':d=1:s=${width}x${height}:fps=${fps}`);
  } else {
    const z = clamp(clip.zoom, 100, 250, 100) / 100;
    if (z > 1.005) {
      const zw = ensureEven(width * z, width);
      const zh = ensureEven(height * z, height);
      post.push(`scale=${zw}:${zh}:flags=lanczos`, `crop=${width}:${height}:(iw-${width})/2:(ih-${height})/2`, 'setsar=1');
    }
  }

  // 6. Color Grading, Filter Presets, Blur, Vignette
  post.push(...buildClipColorFilters(clip));
  post.push(`fps=${fps}`, 'format=yuv420p', 'settb=AVTB', 'setpts=PTS-STARTPTS');

  filterParts.push(`[${vCurr}]${post.join(',')}[v_out]`);

  // Normalize audio stream
  const aIn = rawInfo.hasAudio ? '0:a' : `${silentIdx}:a`;
  filterParts.push(`[${aIn}]aformat=sample_rates=48000:channel_layouts=stereo,apad,atrim=0:${dur.toFixed(3)},asetpts=PTS-STARTPTS[a_out]`);

  args.push(
    '-filter_complex', filterParts.join(';'),
    '-map', '[v_out]',
    '-map', '[a_out]',
    '-c:v', 'libx264', '-crf', '14', '-preset', 'veryfast', '-pix_fmt', 'yuv420p',
    '-c:a', 'aac', '-b:a', '192k', '-ar', '48000', '-ac', '2',
    '-t', dur.toFixed(3),
    outPath
  );

  await runFfmpeg(args, `Visual process clip ${idx}`);
  return { path: outPath, duration: dur, transition: clip.transition || { type: 'none', duration: 0.5 } };
}

/**
 * Assemble processed clips with FFmpeg xfade transitions & acrossfade audio.
 */
async function assembleTimelineClips(processedClips, fps) {
  if (processedClips.length === 1) {
    return { path: processedClips[0].path, duration: processedClips[0].duration };
  }

  const xfadeMap = {
    crossfade: 'fade',
    dip_black: 'fadeblack',
    dip_white: 'fadewhite',
    slide_left: 'slideleft',
    slide_up: 'slideup',
    zoom: 'zoomin',
    wipe: 'wipeleft'
  };

  const args = ['-y'];
  processedClips.forEach(c => args.push('-i', c.path));

  const filterParts = [];
  let vLabel = '0:v';
  let aLabel = '0:a';
  let cumDur = processedClips[0].duration;

  for (let i = 1; i < processedClips.length; i++) {
    const cur = processedClips[i];
    const tType = cur.transition?.type || 'none';
    const mapped = xfadeMap[tType];
    const maxTrans = Math.max(0.05, Math.min(cumDur - 0.1, cur.duration - 0.1));
    const tDur = mapped ? clamp(cur.transition?.duration, 0.1, Math.min(2.0, maxTrans), 0.5) : 0;

    const nextV = `v_m_${i}`;
    const nextA = `a_m_${i}`;

    if (mapped && tDur >= 0.08) {
      const offset = Math.max(0.01, cumDur - tDur);
      filterParts.push(`[${vLabel}][${i}:v]xfade=transition=${mapped}:duration=${tDur.toFixed(3)}:offset=${offset.toFixed(3)}[${nextV}]`);
      filterParts.push(`[${aLabel}][${i}:a]acrossfade=d=${tDur.toFixed(3)}:c1=tri:c2=tri[${nextA}]`);
      cumDur = cumDur + cur.duration - tDur;
    } else {
      filterParts.push(`[${vLabel}][${aLabel}][${i}:v][${i}:a]concat=n=2:v=1:a=1[${nextV}][${nextA}]`);
      cumDur = cumDur + cur.duration;
    }

    vLabel = nextV;
    aLabel = nextA;
  }

  const outPath = path.resolve('timeline_base.mp4');
  args.push(
    '-filter_complex', filterParts.join(';'),
    '-map', `[${vLabel}]`,
    '-map', `[${aLabel}]`,
    '-r', String(fps),
    '-c:v', 'libx264', '-crf', '14', '-preset', 'veryfast', '-pix_fmt', 'yuv420p',
    '-c:a', 'aac', '-b:a', '192k', '-ar', '48000', '-ac', '2',
    outPath
  );

  logInfo(`Assembling ${processedClips.length} clips (total ${cumDur.toFixed(2)}s)`);
  await runFfmpeg(args, 'Timeline clip assembly');
  return { path: outPath, duration: cumDur };
}

/**
 * Evaluate keyframed text properties at relative local time (sec) for cloud text rendering.
 */
function evalTextPropsAt(layer, relTime) {
  const dur = Math.max(0.1, Number(layer.duration) || 3);
  let x = Number(layer.x ?? 50);
  let y = Number(layer.y ?? 50);
  let scale = Number(layer.scale ?? 100);
  let rotate = Number(layer.rotate ?? 0);
  let opacity = Number(layer.opacity ?? 100);

  const kfs = Array.isArray(layer.keyframes) ? [...layer.keyframes].sort((a, b) => a.t - b.t) : [];
  if (kfs.length >= 2) {
    if (relTime <= kfs[0].t) {
      ({ x, y, scale, rotate, opacity } = kfs[0]);
    } else if (relTime >= kfs[kfs.length - 1].t) {
      ({ x, y, scale, rotate, opacity } = kfs[kfs.length - 1]);
    } else {
      for (let i = 0; i < kfs.length - 1; i++) {
        const a = kfs[i], b = kfs[i + 1];
        if (relTime >= a.t && relTime <= b.t) {
          const f = (b.t - a.t) > 0.0001 ? (relTime - a.t) / (b.t - a.t) : 0;
          x = a.x + (b.x - a.x) * f;
          y = a.y + (b.y - a.y) * f;
          scale = a.scale + (b.scale - a.scale) * f;
          rotate = a.rotate + (b.rotate - a.rotate) * f;
          opacity = a.opacity + (b.opacity - a.opacity) * f;
          break;
        }
      }
    }
  }

  const aSp = clamp(layer.animSpeed, 0.1, 2.0, 0.45);
  let dy = 0;
  let visibleText = String(layer.text || '');

  // Enter animation
  if (layer.animIn && layer.animIn !== 'none' && relTime < aSp) {
    const p = Math.min(1, Math.max(0, relTime / aSp));
    const ease = 1 - Math.pow(1 - p, 3);
    if (layer.animIn === 'fade') opacity *= ease;
    else if (layer.animIn === 'pop') { scale *= (0.4 + 0.6 * ease); opacity *= ease; }
    else if (layer.animIn === 'slide_up') { dy += (1 - ease) * 48; opacity *= ease; }
    else if (layer.animIn === 'bounce') {
      const b = p < 0.6 ? (p / 0.6) * 1.15 : 1.15 - ((p - 0.6) / 0.4) * 0.15;
      scale *= b; opacity *= Math.min(1, p * 2.5);
    } else if (layer.animIn === 'typewriter') {
      const chars = Math.max(1, Math.round(visibleText.length * p));
      visibleText = visibleText.slice(0, chars);
    }
  }

  // Loop animation
  if (layer.animLoop === 'pulse') {
    scale *= (1 + Math.sin(relTime * 4.5) * 0.05);
  } else if (layer.animLoop === 'float') {
    dy += Math.sin(relTime * 3.2) * 10;
  }

  // Exit animation
  if (layer.animOut && layer.animOut !== 'none' && relTime > dur - aSp) {
    const p = Math.min(1, Math.max(0, (dur - relTime) / aSp));
    const ease = p * p * (3 - 2 * p);
    if (layer.animOut === 'fade') opacity *= ease;
    else if (layer.animOut === 'pop') { scale *= (0.4 + 0.6 * ease); opacity *= ease; }
    else if (layer.animOut === 'slide_down') { dy += (1 - ease) * 48; opacity *= ease; }
  }

  return { x, y, dy, scale, rotate, opacity: Math.min(100, Math.max(0, opacity)), visibleText };
}

function buildTextLayerHtml(layer, stateAt, width, height) {
  const font = String(layer.fontFamily || 'Plus Jakarta Sans').replace(/[^a-zA-Z0-9 _-]/g, '');
  const gFont = encodeURIComponent(font).replace(/%20/g, '+');
  const fontSize = clamp(layer.fontSize, 12, 260, 64);
  const weight = clamp(layer.fontWeight, 300, 900, 700);
  const ls = clamp(layer.letterSpacing, -5, 30, 0);
  const lh = clamp(layer.lineHeight, 0.8, 2.5, 1.2);
  const color = /^#[0-9a-fA-F]{3,8}$/.test(layer.color || '') ? layer.color : '#FFFFFF';
  const strokeW = clamp(layer.strokeWidth, 0, 16, 0);
  const strokeCol = /^#[0-9a-fA-F]{3,8}$/.test(layer.strokeColor || '') ? layer.strokeColor : '#000000';
  const bgHex = /^#([0-9a-fA-F]{6})$/.exec(layer.bgColor || '#12110F');
  const bgOp = clamp(layer.bgOpacity, 0, 100, 75) / 100;
  const r = bgHex ? parseInt(bgHex[1].slice(0, 2), 16) : 18;
  const g = bgHex ? parseInt(bgHex[1].slice(2, 4), 16) : 17;
  const b = bgHex ? parseInt(bgHex[1].slice(4, 6), 16) : 15;
  const pad = clamp(layer.bgPadding, 0, 80, 18);
  const rad = clamp(layer.bgRadius, 0, 80, 14);
  const bgCss = layer.bgEnabled
    ? `background:rgba(${r},${g},${b},${bgOp.toFixed(2)});padding:${pad}px ${Math.round(pad * 1.45)}px;border-radius:${rad}px;`
    : '';
  const shadowCss = layer.shadow !== false ? 'text-shadow:0 4px 18px rgba(0,0,0,0.75);' : '';
  const strokeCss = strokeW > 0 ? `-webkit-text-stroke:${strokeW}px ${strokeCol};paint-order:stroke fill;` : '';

  return `<!DOCTYPE html><html><head><meta charset="utf-8">
    <link href="https://fonts.googleapis.com/css2?family=${gFont}:wght@400;600;700;800;900&display=swap" rel="stylesheet" />
    <style>
      html, body { margin:0; padding:0; width:${width}px; height:${height}px; background:transparent; overflow:hidden; position:relative; }
      .box {
        position:absolute;
        left:${stateAt.x.toFixed(2)}%;
        top:${stateAt.y.toFixed(2)}%;
        transform:translate(-50%,-50%) translateY(${stateAt.dy.toFixed(1)}px) scale(${(stateAt.scale / 100).toFixed(3)}) rotate(${stateAt.rotate.toFixed(1)}deg);
        opacity:${(stateAt.opacity / 100).toFixed(3)};
        max-width:92%;
        font-family:'${font}', -apple-system, BlinkMacSystemFont, "DejaVu Sans", sans-serif;
        font-size:${fontSize}px;
        font-weight:${weight};
        letter-spacing:${ls}px;
        line-height:${lh};
        color:${color};
        text-align:center;
        white-space:pre-wrap;
        word-break:break-word;
        ${bgCss}${shadowCss}${strokeCss}
      }
    </style></head><body><div class="box">${escHtml(stateAt.visibleText)}</div></body></html>`;
}

/**
 * Render static or animated/keyframed text layers cleanly via Playwright.
 */
async function prepareTextOverlayAssets(browser, texts, width, height, fps, totalDuration) {
  const results = [];
  if (!texts.length) return results;

  const ctx = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: 1 });
  const page = await ctx.newPage();

  for (let i = 0; i < texts.length; i++) {
    const layer = texts[i];
    if (!String(layer.text || '').trim()) continue;
    const start = clamp(layer.start, 0, totalDuration, 0);
    const dur = clamp(layer.duration, 0.1, Math.max(0.1, totalDuration - start), 3);
    const end = Math.min(totalDuration, start + dur);

    const isAnimated = (layer.animIn && layer.animIn !== 'none')
      || (layer.animLoop && layer.animLoop !== 'none')
      || (layer.animOut && layer.animOut !== 'none')
      || (Array.isArray(layer.keyframes) && layer.keyframes.length >= 2);

    if (!isAnimated) {
      const pngPath = path.resolve(`txt_static_${i}.png`);
      const st = evalTextPropsAt(layer, dur / 2);
      await page.setContent(buildTextLayerHtml(layer, st, width, height), { waitUntil: 'load' });
      await page.evaluate(() => document.fonts ? Promise.race([document.fonts.ready, new Promise(r => setTimeout(r, 2500))]) : null);
      await page.screenshot({ path: pngPath, type: 'png', omitBackground: true });
      results.push({ kind: 'image', path: pngPath, start, end });
    } else {
      // Animated transparent overlay sequence -> lossless RGBA .mov at capped 30fps for speed + smooth alpha
      const ovFps = Math.min(fps, 30);
      const frames = Math.max(1, Math.round((end - start) * ovFps));
      const movPath = path.resolve(`txt_anim_${i}.mov`);

      // Load fonts once
      await page.setContent(buildTextLayerHtml(layer, evalTextPropsAt(layer, 0), width, height), { waitUntil: 'load' });
      await page.evaluate(() => document.fonts ? Promise.race([document.fonts.ready, new Promise(r => setTimeout(r, 2500))]) : null);

      const ff = spawn('ffmpeg', [
        '-y', '-f', 'image2pipe', '-vcodec', 'png', '-r', String(ovFps), '-i', 'pipe:0',
        '-c:v', 'png', '-pix_fmt', 'rgba', movPath
      ], { stdio: ['pipe', 'ignore', 'pipe'] });
      ff.stdin.on('error', () => {});

      for (let f = 0; f < frames; f++) {
        const relT = f / ovFps;
        const st = evalTextPropsAt(layer, relT);
        await page.evaluate((s) => {
          const el = document.querySelector('.box');
          if (!el) return;
          el.textContent = s.visibleText;
          el.style.left = `${s.x.toFixed(2)}%`;
          el.style.top = `${s.y.toFixed(2)}%`;
          el.style.transform = `translate(-50%,-50%) translateY(${s.dy.toFixed(1)}px) scale(${(s.scale / 100).toFixed(3)}) rotate(${s.rotate.toFixed(1)}deg)`;
          el.style.opacity = `${(s.opacity / 100).toFixed(3)}`;
        }, st);
        const png = await page.screenshot({ type: 'png', omitBackground: true });
        if (!ff.stdin.write(png)) await once(ff.stdin, 'drain');
      }

      ff.stdin.end();
      const [code] = await once(ff, 'close');
      if (code === 0) {
        results.push({ kind: 'video', path: movPath, start, end });
      }
    }
  }

  await ctx.close();
  return results;
}

/**
 * Build FFmpeg volume expression for keyframed volume envelopes or voiceover auto-ducking.
 */
function buildVolumeKeyframeExpr(keyframes, baseVol) {
  const kfs = Array.isArray(keyframes) ? [...keyframes].sort((a, b) => a.t - b.t) : [];
  if (kfs.length < 2) return null;
  let expr = `${((kfs[kfs.length - 1].v / 100) * baseVol).toFixed(3)}`;
  for (let i = kfs.length - 2; i >= 0; i--) {
    const a = kfs[i], b = kfs[i + 1];
    const va = (a.v / 100) * baseVol;
    const vb = (b.v / 100) * baseVol;
    const dt = Math.max(0.01, b.t - a.t);
    const seg = `${va.toFixed(3)}+(${(vb - va).toFixed(3)})*(t-${a.t.toFixed(3)})/${dt.toFixed(3)}`;
    expr = `if(between(t,${a.t.toFixed(3)},${b.t.toFixed(3)}),${seg},${expr})`;
  }
  const v0 = (kfs[0].v / 100) * baseVol;
  return `if(lt(t,${kfs[0].t.toFixed(3)}),${v0.toFixed(3)},${expr})`;
}

function buildAutoDuckExpr(voiceIntervals, depthPct, fadeSec) {
  if (!voiceIntervals.length) return null;
  const minGain = clamp(1 - depthPct / 100, 0.05, 0.95, 0.35);
  const f = clamp(fadeSec, 0.05, 1.5, 0.25);
  // Build nested min() expression across all voiceover intervals
  const parts = voiceIntervals.map(([s, e]) => {
    const s0 = Math.max(0, s - f).toFixed(3);
    const s1 = s.toFixed(3);
    const e0 = e.toFixed(3);
    const e1 = (e + f).toFixed(3);
    const d = (1 - minGain).toFixed(3);
    return `if(between(t,${s1},${e0}),${minGain.toFixed(3)},if(between(t,${s0},${s1}),1-${d}*(t-${s0})/${f.toFixed(3)},if(between(t,${e0},${e1}),${minGain.toFixed(3)}+${d}*(t-${e0})/${f.toFixed(3)},1)))`;
  });
  let expr = parts[0];
  for (let i = 1; i < parts.length; i++) {
    expr = `min(${expr},${parts[i]})`;
  }
  return expr;
}

function buildTrackEqFilters(trackCfg, isVoice) {
  const f = [];
  if (isVoice && trackCfg.noiseReduction) {
    f.push('highpass=f=85', 'afftdn=nf=-25');
  }
  if (trackCfg.eq === 'voice_clarity') {
    f.push('highpass=f=100', 'equalizer=f=3000:t=q:w=1.5:g=4', 'equalizer=f=200:t=q:w=1.2:g=-2');
  } else if (trackCfg.eq === 'bass_boost') {
    f.push('equalizer=f=80:t=q:w=1.0:g=6', 'equalizer=f=160:t=q:w=1.0:g=3');
  }
  return f;
}

/**
 * Composite overlays, text/captions, 6-track audio mixer (with Auto-Ducking, Mute/Solo,
 * Noise Reduction, EQ, Normalization, Keyframes), and encode to MP4 / WebM / GIF.
 */
async function finalComposeAndExport({
  baseVideoPath,
  totalDuration,
  project,
  textAssets,
  overlayFiles,
  audioFiles
}) {
  const { width, height, fps } = project.canvas;
  const exp = project.export || {};
  const format = ['mp4', 'webm', 'gif'].includes(exp.format) ? exp.format : 'mp4';
  const crf = clamp(exp.crf, 0, 40, 18);
  const audioBitrate = clamp(exp.audioBitrate, 96, 320, 192);
  const audioTracks = project.audioTracks || {};

  const args = ['-y', '-i', baseVideoPath];
  let nextIdx = 1;

  // Register Overlay / PiP inputs
  const ovRegs = [];
  for (const ov of overlayFiles) {
    if (ov.type === 'image') {
      args.push('-loop', '1', '-t', totalDuration.toFixed(3), '-i', ov.filePath);
    } else {
      args.push('-itsoffset', ov.start.toFixed(3), '-i', ov.filePath);
    }
    ovRegs.push({ ...ov, idx: nextIdx++ });
  }

  // Register Text overlay inputs
  const txtRegs = [];
  for (const t of textAssets) {
    if (t.kind === 'video') {
      args.push('-itsoffset', t.start.toFixed(3), '-i', t.path);
    } else {
      args.push('-i', t.path);
    }
    txtRegs.push({ ...t, idx: nextIdx++ });
  }

  // Determine Solo / Mute logic across Voice, Music, SFX tracks
  const tVoice = audioTracks.voice || { volume: 100, muted: false, solo: false };
  const tMusic = audioTracks.music || { volume: 35, muted: false, solo: false, autoDuck: true, duckDepth: 65, duckFade: 0.25 };
  const tSfx = audioTracks.sfx || { volume: 100, muted: false, solo: false };
  const anySolo = Boolean(tVoice.solo || tMusic.solo || tSfx.solo);
  const trackAudible = (tName) => {
    const t = tName === 'voice' ? tVoice : (tName === 'music' ? tMusic : tSfx);
    if (t.muted) return false;
    if (anySolo && !t.solo) return false;
    return true;
  };

  // Register Audio clip inputs (avoid input -ss on VBR MP3s for sample-accurate sync)
  const audRegs = [];
  for (const ac of audioFiles) {
    if (!trackAudible(ac.track)) continue;
    const startSec = Math.max(0, Number(ac.start) || 0);
    if (startSec >= totalDuration - 0.01) continue;
    if (ac.loop) args.push('-stream_loop', '-1');
    args.push('-i', ac.filePath);
    audRegs.push({ ...ac, idx: nextIdx++ });
  }

  const filterParts = [];
  let vLabel = '0:v';

  // 1. Composite Overlay / PiP track
  for (let i = 0; i < ovRegs.length; i++) {
    const ov = ovRegs[i];
    const targetW = ensureEven((clamp(ov.scale, 5, 100, 35) / 100) * width, 240);
    const op = clamp(ov.opacity, 0, 100, 100) / 100;
    const rot = clamp(ov.rotate, -180, 180, 0);
    const ovChain = [`scale=${targetW}:-2:flags=lanczos`, 'format=rgba'];
    if (op < 0.99) ovChain.push(`colorchannelmixer=aa=${op.toFixed(3)}`);
    if (Math.abs(rot) > 0.1) {
      const rad = (rot * Math.PI / 180).toFixed(5);
      ovChain.push(`rotate=${rad}:c=none:ow=rotw(${rad}):oh=roth(${rad})`);
    }
    const ovPad = `pip_${i}`;
    const nextV = `v_pip_${i}`;
    const cx = clamp(ov.x, 0, 100, 50) / 100;
    const cy = clamp(ov.y, 0, 100, 20) / 100;
    const st = clamp(ov.start, 0, totalDuration, 0);
    const en = clamp(ov.start + ov.duration, st + 0.05, totalDuration + 0.5, totalDuration);

    filterParts.push(`[${ov.idx}:v]${ovChain.join(',')}[${ovPad}]`);
    filterParts.push(
      `[${vLabel}][${ovPad}]overlay=x='W*${cx.toFixed(3)}-w/2':y='H*${cy.toFixed(3)}-h/2':eof_action=pass:enable='between(t,${st.toFixed(3)},${en.toFixed(3)})'[${nextV}]`
    );
    vLabel = nextV;
  }

  // 2. Composite Text & Captions track
  for (let i = 0; i < txtRegs.length; i++) {
    const t = txtRegs[i];
    const nextV = `v_txt_${i}`;
    filterParts.push(
      `[${vLabel}][${t.idx}:v]overlay=0:0:eof_action=pass:enable='between(t,${t.start.toFixed(3)},${t.end.toFixed(3)})'[${nextV}]`
    );
    vLabel = nextV;
  }

  filterParts.push(`[${vLabel}]format=yuv420p[v_final]`);

  // 3. Build 6-track Audio Mixdown (skip for GIF)
  let hasFinalAudio = false;
  if (format !== 'gif') {
    const mixPads = [];
    // Base video audio from timeline clips (only if no audio track soloed)
    if (!anySolo) {
      filterParts.push(`[0:a]aformat=sample_rates=48000:channel_layouts=stereo,apad,atrim=0:${totalDuration.toFixed(3)},asetpts=PTS-STARTPTS[a_base]`);
      mixPads.push('a_base');
    }

    const byTrack = { voice: [], music: [], sfx: [] };
    const voiceIntervals = [];

    for (let i = 0; i < audRegs.length; i++) {
      const ac = audRegs[i];
      const isSfx = ac.track === 'sfx';
      const startSec = clamp(ac.start, 0, Math.max(0, totalDuration - 0.02), 0);
      const remaining = Math.max(0.05, totalDuration - startSec);
      const trimIn = clamp(ac.trimStart, 0, 3600, 0);
      const probedSrcDur = ac.probedDuration && ac.probedDuration > 0 ? Math.max(0.05, ac.probedDuration - trimIn) : null;
      const pitch = clamp(ac.pitch, 0.5, 2.0, 1.0);
      const rawReqDur = clamp(ac.duration, 0.05, 3600, probedSrcDur || (isSfx ? 1.5 : 3));
      const effSrcDur = (!ac.loop && probedSrcDur) ? Math.min(rawReqDur, probedSrcDur / pitch) : rawReqDur;
      const clipDur = Math.min(effSrcDur, remaining);
      const startMs = Math.round(startSec * 1000);
      const clipVol = clamp(ac.volume, 0, 200, 100) / 100;

      // Preserve sharp SFX attack transients (0ms fade-in, 20ms tail default on SFX)
      const defFi = isSfx ? 0 : 0.05;
      const defFo = isSfx ? Math.min(0.02, clipDur * 0.15) : 0.2;
      const fi = clamp(ac.fadeIn, 0, clipDur * 0.45, defFi);
      const fo = clamp(ac.fadeOut, 0, clipDur * 0.45, defFo);

      // Sample-accurate PCM seek via atrim eliminates VBR MP3 offset drift
      const af = [
        'aformat=sample_rates=48000:channel_layouts=stereo',
        `atrim=start=${trimIn.toFixed(3)}:duration=${(clipDur * pitch).toFixed(3)}`,
        'asetpts=PTS-STARTPTS'
      ];
      if (Math.abs(pitch - 1.0) > 0.01) {
        const sr = Math.max(12000, Math.min(192000, Math.round(48000 * pitch)));
        af.push(`asetrate=${sr}`, 'aresample=48000');
      }
      const panVal = clamp(ac.pan, -1, 1, 0);
      if (Math.abs(panVal) > 0.02) {
        const gL = clamp(1 - Math.max(0, panVal), 0, 1, 1).toFixed(3);
        const gR = clamp(1 + Math.min(0, panVal), 0, 1, 1).toFixed(3);
        af.push(`pan=stereo|c0=${gL}*c0|c1=${gR}*c1`);
      }
      const kfExpr = buildVolumeKeyframeExpr(ac.keyframes, clipVol);
      if (kfExpr) {
        af.push(`volume='${kfExpr}':eval=frame`);
      } else if (Math.abs(clipVol - 1.0) > 0.01) {
        af.push(`volume=${clipVol.toFixed(3)}`);
      }
      if (fi > 0.005) af.push(`afade=t=in:st=0:d=${fi.toFixed(3)}`);
      if (fo > 0.005 && clipDur > fo + 0.01) {
        af.push(`afade=t=out:st=${Math.max(0, clipDur - fo).toFixed(3)}:d=${fo.toFixed(3)}`);
      }
      if (startMs > 0) af.push(`adelay=${startMs}|${startMs}`);
      af.push('apad', `atrim=0:${totalDuration.toFixed(3)}`, 'asetpts=PTS-STARTPTS');

      const pad = `ac_${i}`;
      filterParts.push(`[${ac.idx}:a]${af.join(',')}[${pad}]`);
      byTrack[ac.track].push(pad);

      if (ac.track === 'voice') {
        voiceIntervals.push([startSec, Math.min(totalDuration, startSec + clipDur)]);
      }
    }

    // Sub-mix each audio track with its own Volume, Noise Reduction, EQ, Normalization, and Auto-Ducking
    for (const tName of ['voice', 'music', 'sfx']) {
      const pads = byTrack[tName];
      if (!pads.length) continue;
      const tCfg = tName === 'voice' ? tVoice : (tName === 'music' ? tMusic : tSfx);
      const tVol = clamp(tCfg.volume, 0, 200, 100) / 100;

      let subPad = pads[0];
      if (pads.length > 1) {
        subPad = `t_raw_${tName}`;
        filterParts.push(`${pads.map(p => `[${p}]`).join('')}amix=inputs=${pads.length}:duration=first:dropout_transition=0:normalize=0[${subPad}]`);
      }

      const tf = [...buildTrackEqFilters(tCfg, tName === 'voice')];
      if (Math.abs(tVol - 1.0) > 0.01) tf.push(`volume=${tVol.toFixed(3)}`);
      if (tName === 'music' && tCfg.autoDuck && voiceIntervals.length) {
        const duckExpr = buildAutoDuckExpr(voiceIntervals, clamp(tCfg.duckDepth, 15, 90, 65), clamp(tCfg.duckFade, 0.05, 1.5, 0.25));
        if (duckExpr) tf.push(`volume='${duckExpr}':eval=frame`);
      }
      if (tCfg.normalize) tf.push('loudnorm=I=-14:TP=-1.5:LRA=11');

      const outSub = `t_out_${tName}`;
      if (tf.length) {
        filterParts.push(`[${subPad}]${tf.join(',')}[${outSub}]`);
        mixPads.push(outSub);
      } else {
        mixPads.push(subPad);
      }
    }

    if (mixPads.length > 1) {
      filterParts.push(`${mixPads.map(p => `[${p}]`).join('')}amix=inputs=${mixPads.length}:duration=first:dropout_transition=0:normalize=0,alimiter=limit=0.95,aresample=async=1:first_pts=0[a_final]`);
      hasFinalAudio = true;
    } else if (mixPads.length === 1) {
      filterParts.push(`[${mixPads[0]}]alimiter=limit=0.95,aresample=async=1:first_pts=0[a_final]`);
      hasFinalAudio = true;
    }
  }

  // 4. Final Encoding per Format
  const masterPath = path.resolve('master_composed.mp4');
  args.push('-filter_complex', filterParts.join(';'), '-map', '[v_final]');
  if (hasFinalAudio) {
    args.push('-map', '[a_final]');
  } else {
    args.push('-an');
  }

  if (format === 'mp4') {
    const finalPath = path.resolve('output.mp4');
    args.push(
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-profile:v', 'high', '-level', '4.2',
      '-crf', String(crf), '-preset', (totalDuration >= 30 || width * height > 2100000) ? 'fast' : 'medium',
      ...(hasFinalAudio ? ['-c:a', 'aac', '-b:a', `${audioBitrate}k`, '-ar', '48000', '-ac', '2'] : []),
      '-t', totalDuration.toFixed(3),
      '-movflags', '+faststart',
      finalPath
    );
    await runFfmpeg(args, 'Final MP4 encode');
    return { filePath: finalPath, ext: 'mp4', mime: 'video/mp4' };
  }

  if (format === 'webm') {
    const finalPath = path.resolve('output.webm');
    const vp9Crf = clamp(crf + 6, 10, 48, 28);
    args.push(
      '-c:v', 'libvpx-vp9', '-crf', String(vp9Crf), '-b:v', '0', '-deadline', 'good', '-cpu-used', '3', '-pix_fmt', 'yuv420p',
      ...(hasFinalAudio ? ['-c:a', 'libopus', '-b:a', `${audioBitrate}k`, '-ar', '48000', '-ac', '2'] : []),
      '-t', totalDuration.toFixed(3),
      finalPath
    );
    await runFfmpeg(args, 'Final WebM encode');
    return { filePath: finalPath, ext: 'webm', mime: 'video/webm' };
  }

  // GIF: compose lossless master first, then 2-pass palettegen/paletteuse for crisp dithering
  args.push('-c:v', 'libx264', '-crf', '14', '-preset', 'veryfast', '-pix_fmt', 'yuv420p', '-an', '-t', totalDuration.toFixed(3), masterPath);
  await runFfmpeg(args, 'GIF master compose');

  const gifFps = Math.min(fps, 24);
  const gifW = Math.min(width, 720);
  const palettePath = path.resolve('palette.png');
  const finalGif = path.resolve('output.gif');
  await runFfmpeg(['-y', '-i', masterPath, '-vf', `fps=${gifFps},scale=${gifW}:-1:flags=lanczos,palettegen=stats_mode=diff`, palettePath], 'GIF palettegen');
  await runFfmpeg(['-y', '-i', masterPath, '-i', palettePath, '-lavfi', `fps=${gifFps},scale=${gifW}:-1:flags=lanczos[x];[x][1:v]paletteuse=dither=bayer:bayer_scale=3`, finalGif], 'GIF paletteuse');
  return { filePath: finalGif, ext: 'gif', mime: 'image/gif' };
}

/**
 * Normalize legacy v2/v3 render_config into the unified v4 project structure.
 */
function normalizeProject(cfg) {
  if (cfg && cfg.project_v4 && Array.isArray(cfg.clips) && cfg.clips.length) {
    return cfg;
  }
  const ed = cfg.editor_config || {};
  const ac = cfg.audio_config || {};
  const isVid = cfg.source_mode === 'video' && cfg.source_video_url;
  const clipDur = clamp(cfg.duration, 0.5, 180, 5);
  const audioClips = [];
  if (ac.primary_url) {
    audioClips.push({
      id: 'leg-p', track: 'voice', url: ac.primary_url,
      start: ac.delay_sec || 0, duration: clipDur, trimStart: ac.trim_start_sec || 0,
      volume: Math.round((ac.volume ?? 1) * 100), fadeIn: ac.fade_in_sec ?? 0.05, fadeOut: ac.fade_out_sec ?? 0.25,
      loop: ac.mode === 'loop', keyframes: []
    });
  }
  if (ac.bgm_url) {
    audioClips.push({
      id: 'leg-b', track: 'music', url: ac.bgm_url,
      start: 0, duration: clipDur, trimStart: ac.bgm_trim_start_sec || 0,
      volume: Math.round((ac.bgm_volume ?? 0.25) * 100), fadeIn: 0.4, fadeOut: 0.8,
      loop: true, keyframes: []
    });
  }
  return {
    project_v4: true,
    name: cfg.name || 'Render',
    canvas: {
      width: ensureEven(cfg.width, 1080),
      height: ensureEven(cfg.height, 1920),
      fps: clamp(cfg.fps, 1, 120, 60),
      bgType: 'black', bgColor: '#000000', bgColor2: '#1a1815'
    },
    clips: [{
      id: 'leg-c0',
      type: isVid ? 'video' : 'html',
      start: 0, duration: clipDur,
      trimStart: ed.trim_start || 0, trimEnd: ed.trim_end || clipDur, sourceDuration: clipDur,
      html: cfg.html || '', css: cfg.css || '', js: cfg.js || '', variables: cfg.variables || {},
      sourceUrl: cfg.source_video_url || null,
      speed: ed.speed || 1, speedRamp: [], reverse: false, preservePitch: true,
      transition: { type: 'none', duration: 0.5 },
      fitMode: ed.fit_mode || 'cover', crop: {}, zoom: Math.round((ed.zoom || 1) * 100),
      rotate: ed.rotate || 0, flipH: Boolean(ed.flip_h), flipV: Boolean(ed.flip_v),
      pan: { enabled: false }, filter: ed.filter_preset || 'none',
      brightness: Math.round((ed.brightness || 0) * 100), contrast: Math.round((ed.contrast || 1) * 100),
      saturation: Math.round((ed.saturation || 1) * 100), exposure: 0, temperature: 0,
      vignette: Math.round((ed.vignette || 0) * 100), blur: 0,
      muteSource: Boolean(ed.mute_source), sourceVolume: Math.round((ed.source_volume ?? 1) * 100)
    }],
    overlays: [],
    texts: (ed.text_layers || []).map((t, i) => ({
      id: `leg-t${i}`, text: t.text, start: t.start || 0, duration: Math.max(0.2, (t.end || clipDur) - (t.start || 0)),
      x: 50, y: t.pos === 'top' ? 14 : (t.pos === 'bottom' ? 86 : 50), scale: 100, rotate: 0,
      fontSize: t.size || 64, color: t.color || '#FFFFFF', opacity: 100, bgEnabled: t.bg !== false,
      animIn: 'none', animLoop: 'none', animOut: 'none', keyframes: []
    })),
    audioTracks: {
      voice: { volume: 100, muted: false, solo: false, noiseReduction: false, eq: 'none', normalize: Boolean(ac.normalize) },
      music: { volume: 100, muted: false, solo: false, autoDuck: false, duckDepth: 60, duckFade: 0.25, eq: 'none', normalize: false },
      sfx: { volume: 100, muted: false, solo: false, eq: 'none', normalize: false }
    },
    audioClips,
    export: { format: 'mp4', crf: clamp(cfg.crf, 0, 40, 18), audioBitrate: 192, hidpi: cfg.scale === 2 }
  };
}

async function run() {
  logInfo('Starting Video Studio v4.6.1 Heavy + Pro SFX + renderAt pipeline');
  await updateJob({ status: 'rendering', progress_pct: 4, error_log: null });

  const res = await fetchWithRetry(`${SUPABASE_URL}/rest/v1/render_jobs?id=eq.${JOB_ID}&select=*`, { headers: jsonHeaders });
  if (!res.ok) throw new Error(`Failed to fetch render job (HTTP ${res.status})`);
  const rows = await res.json();
  if (!rows.length) throw new Error('Render job UUID not found');

  const project = normalizeProject(rows[0].render_config || {});
  project.canvas.width = ensureEven(project.canvas.width, 1080);
  project.canvas.height = ensureEven(project.canvas.height, 1920);
  project.canvas.fps = clamp(project.canvas.fps, 1, 120, 60);
  const { width, height, fps } = project.canvas;
  const scale = project.export?.hidpi ? 2 : 1;

  logInfo(`Project: ${project.clips.length} clip(s) | ${width}x${height} @ ${fps}fps | format=${project.export?.format || 'mp4'}`);

  const needsBrowser = project.clips.some(c => c.type === 'html' || (c.type === 'freeze' && !c.sourceUrl))
    || (project.texts && project.texts.length > 0)
    || (project.canvas.bgType === 'gradient');

  let browser = null;
  if (needsBrowser) {
    browser = await chromium.launch({
      args: [
        '--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage',
        '--use-gl=angle', '--use-angle=swiftshader', '--font-render-hinting=none',
        '--disable-background-timer-throttling', '--disable-renderer-backgrounding',
        '--disable-ipc-flooding-protection'
      ]
    });
  }

  let baseTimeline;
  let textAssets = [];
  const overlayFiles = [];
  const audioFiles = [];
  const htmlRuntimeSfx = [];

  try {
    // 1. Render & process each clip on Track 1 (progress 6% -> 62%)
    const processedClips = [];
    let lastPct = 6;
    const nClips = project.clips.length;

    for (let i = 0; i < nClips; i++) {
      const clip = project.clips[i];
      const baseP = 6 + (i / nClips) * 56;
      const spanP = 56 / nClips;
      let rawInfo;

      if (clip.type === 'video' && clip.sourceUrl) {
        logInfo(`Clip ${i + 1}/${nClips}: Video (${clip.speed || 1}x, rev=${Boolean(clip.reverse)})`);
        rawInfo = await renderVideoClipToRaw(clip, i, fps);
      } else if (clip.type === 'freeze') {
        logInfo(`Clip ${i + 1}/${nClips}: Freeze Frame (${clip.duration}s)`);
        rawInfo = await renderFreezeClipToRaw(browser, clip, i, width, height, fps);
      } else {
        logInfo(`Clip ${i + 1}/${nClips}: HTML Scene (${clip.duration}s @ ${fps}fps)`);
        rawInfo = await renderHtmlClipToRaw(browser, clip, i, width, height, fps, scale, project.export || {}, async (frac) => {
          const pct = Math.min(62, Math.round(baseP + frac * spanP * 0.85));
          if (pct - lastPct >= 4) {
            lastPct = pct;
            await updateJob({ progress_pct: pct });
          }
        });
      }

      if (rawInfo.capturedHtmlSfx && rawInfo.capturedHtmlSfx.length) {
        const cStart = Number(clip.start) || 0;
        rawInfo.capturedHtmlSfx.forEach(s => htmlRuntimeSfx.push({ ...s, startSec: cStart + (Number(s.startSec) || 0) }));
      }
      const proc = await processSingleClipVisuals(browser, rawInfo, clip, i, project.canvas, fps);
      processedClips.push(proc);
      const donePct = Math.min(62, Math.round(baseP + spanP));
      if (donePct > lastPct) {
        lastPct = donePct;
        await updateJob({ progress_pct: donePct });
      }
    }

    // 2. Assemble multi-clip timeline with transitions (68%)
    baseTimeline = await assembleTimelineClips(processedClips, fps);
    await updateJob({ progress_pct: 68 });

    // 3. Download Overlay / PiP assets
    for (let i = 0; i < (project.overlays || []).length; i++) {
      const ov = project.overlays[i];
      if (!ov || !ov.url) continue;
      const ext = ov.type === 'video' ? 'mp4' : 'png';
      const fp = path.resolve(`pip_in_${i}.${ext}`);
      await downloadToFile(ov.url, fp, `Overlay ${i + 1}`);
      overlayFiles.push({ ...ov, filePath: fp });
    }

    // 4. Render Text / Titles / SRT Captions (76%)
    if (project.texts && project.texts.length) {
      logInfo(`Rendering ${project.texts.length} text/caption layer(s)`);
      textAssets = await prepareTextOverlayAssets(browser, project.texts, width, height, fps, baseTimeline.duration);
    }
    await updateJob({ progress_pct: 76 });
  } finally {
    if (browser) await browser.close();
  }

  // 5. Download & synthesize Audio track clips (Voice, Music, SFX)
  for (let i = 0; i < (project.audioClips || []).length; i++) {
    const ac = project.audioClips[i];
    if (!ac) continue;
    if (ac.sfxPreset && !ac.url) {
      const fp = path.resolve(`aud_sfx_preset_${i}.wav`);
      const dur = synthesizeProceduralSfxWav(ac.sfxPreset, fp);
      audioFiles.push({ ...ac, track: ac.track || 'sfx', filePath: fp, probedDuration: dur });
      logInfo(`Synthesized SFX preset '${ac.sfxPreset}' @ ${(Number(ac.start) || 0).toFixed(2)}s (${dur.toFixed(2)}s)`);
    } else if (ac.url) {
      const fp = path.resolve(`aud_in_${i}.bin`);
      await downloadToFile(ac.url, fp, `Audio ${i + 1}`);
      const info = await probeMedia(fp);
      audioFiles.push({ ...ac, filePath: fp, probedDuration: info.duration });
    }
  }

  // 5b. Optional In-HTML SFX capture (static SFX_CUES + dynamic <audio>.play() events)
  if (project.export?.captureHtmlSfx) {
    let hSfxIdx = 0;
    for (let ci = 0; ci < (project.clips || []).length; ci++) {
      const clip = project.clips[ci];
      if (clip.type !== 'html') continue;
      const staticCues = extractStaticHtmlSfxCues(clip.html || '', clip.js || '');
      for (const cue of staticCues) {
        const absStart = (Number(clip.start) || 0) + cue.start;
        if (absStart >= baseTimeline.duration) continue;
        if (cue.preset) {
          const fp = path.resolve(`html_sfx_p_${hSfxIdx++}.wav`);
          const dur = synthesizeProceduralSfxWav(cue.preset, fp);
          audioFiles.push({
            id: `hsfx-p-${hSfxIdx}`, track: 'sfx', filePath: fp, probedDuration: dur,
            start: absStart, duration: dur, trimStart: 0, volume: cue.volume, pitch: cue.pitch,
            fadeIn: 0, fadeOut: 0.02, loop: false, keyframes: []
          });
        } else if (cue.src) {
          const fp = path.resolve(`html_sfx_u_${hSfxIdx++}.bin`);
          try {
            if (/^data:audio\/[^;]+;base64,/i.test(cue.src)) {
              fs.writeFileSync(fp, Buffer.from(cue.src.split(',')[1] || '', 'base64'));
            } else {
              await downloadToFile(cue.src, fp, 'HTML SFX cue');
            }
            const info = await probeMedia(fp);
            if (info.hasAudio) {
              audioFiles.push({
                id: `hsfx-u-${hSfxIdx}`, track: 'sfx', filePath: fp, probedDuration: info.duration,
                start: absStart, duration: info.duration || 2, trimStart: 0, volume: cue.volume, pitch: cue.pitch,
                fadeIn: 0, fadeOut: 0.02, loop: false, keyframes: []
              });
            }
          } catch {}
        }
      }
    }

    // Dedupe dynamic runtime <audio>.play() calls captured during HTML stepping
    const seenRuntime = new Set();
    for (const ev of htmlRuntimeSfx) {
      const key = `${ev.src}|${Math.round(ev.startSec * 20)}`;
      if (seenRuntime.has(key) || ev.startSec >= baseTimeline.duration) continue;
      seenRuntime.add(key);
      const fp = path.resolve(`html_sfx_r_${hSfxIdx++}.bin`);
      try {
        if (/^data:audio\/[^;]+;base64,/i.test(ev.src)) {
          fs.writeFileSync(fp, Buffer.from(ev.src.split(',')[1] || '', 'base64'));
        } else if (/^https?:\/\//i.test(ev.src)) {
          await downloadToFile(ev.src, fp, 'HTML runtime audio');
        } else continue;
        const info = await probeMedia(fp);
        if (info.hasAudio) {
          audioFiles.push({
            id: `hsfx-r-${hSfxIdx}`, track: 'sfx', filePath: fp, probedDuration: info.duration,
            start: ev.startSec, duration: info.duration || 2, trimStart: 0, volume: ev.volume ?? 100,
            fadeIn: 0, fadeOut: 0.02, loop: Boolean(ev.loop), keyframes: []
          });
        }
      } catch {}
    }
    if (hSfxIdx > 0) logInfo(`Captured ${hSfxIdx} in-HTML SFX cue(s) into SFX mix`);
  }

  await updateJob({ progress_pct: 80 });

  // 6. Final Composite, Audio Mixdown & Format Encoding (88%)
  const exported = await finalComposeAndExport({
    baseVideoPath: baseTimeline.path,
    totalDuration: baseTimeline.duration,
    project,
    textAssets,
    overlayFiles,
    audioFiles
  });

  await updateJob({ progress_pct: 90 });

  // 7. Extract Thumbnail
  let thumbnailUrl = null;
  try {
    const thumbTs = Math.min(Math.max(0, baseTimeline.duration * 0.35), Math.max(0, baseTimeline.duration - 0.1));
    await runFfmpeg([
      '-y', '-ss', thumbTs.toFixed(3), '-i', exported.ext === 'gif' ? 'master_composed.mp4' : exported.filePath,
      '-frames:v', '1', '-vf', 'scale=480:-2', '-q:v', '4', 'thumb.jpg'
    ], 'Thumbnail extract');
    thumbnailUrl = await uploadToStorage(`thumbnails/${JOB_ID}.jpg`, fs.readFileSync('thumb.jpg'), 'image/jpeg');
  } catch (e) {
    logInfo(`Thumbnail skipped (${e.message})`);
  }

  await updateJob({ progress_pct: 95 });

  // 8. Upload final artifact (.mp4, .webm, or .gif)
  const outBuf = fs.readFileSync(exported.filePath);
  const fileSizeMb = Number((outBuf.length / (1024 * 1024)).toFixed(2));
  const outputUrl = await uploadToStorage(`videos/${JOB_ID}.${exported.ext}`, outBuf, exported.mime);

  jobTerminal = true;
  await updateJob({
    status: 'done',
    progress_pct: 100,
    output_url: outputUrl,
    thumbnail_url: thumbnailUrl,
    file_size_mb: fileSizeMb,
    error_log: null
  });

  logInfo(`Render complete: ${fileSizeMb} MB (${exported.ext.toUpperCase()}, ${baseTimeline.duration.toFixed(2)}s @ ${fps}fps)`);
}

run().catch(async (err) => {
  jobTerminal = true;
  const safeMsg = sanitizeText(err?.message || err);
  console.error(`[job:${SHORT_ID}] Render failed: ${safeMsg}`);
  await updateJob({ status: 'failed', error_log: safeMsg });
  process.exit(1);
});
