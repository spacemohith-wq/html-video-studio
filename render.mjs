import { chromium } from 'playwright';
import { spawn, execFile } from 'child_process';
import { promisify } from 'util';
import { once } from 'events';
import { pathToFileURL } from 'url';
import path from 'path';
import fs from 'fs';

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

function ensureEven(n, fallback) {
  const num = Math.round(Number(n) || fallback);
  return Math.max(2, Math.floor(num / 2) * 2);
}

function clamp(n, min, max, fallback) {
  const v = Number(n);
  if (!Number.isFinite(v)) return fallback;
  return Math.min(max, Math.max(min, v));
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
      if (errTail.length > 5000) errTail = errTail.slice(-5000);
    });
    proc.on('error', reject);
    proc.on('close', code => {
      if (code === 0) return resolve();
      reject(new Error(`${label} failed (exit ${code}): ${errTail.slice(-800)}`));
    });
  });
}

function buildAudioFilterChain(inputIdx, opts, videoDurationSec, outPad) {
  const filters = ['aformat=sample_rates=48000:channel_layouts=stereo'];

  if (opts.speed && Math.abs(opts.speed - 1.0) > 0.005) {
    const sp = clamp(opts.speed, 0.5, 2.0, 1.0);
    filters.push(`atempo=${sp.toFixed(4)}`);
  }

  const vol = clamp(opts.volume, 0, 2.5, 1.0);
  if (Math.abs(vol - 1.0) > 0.001) {
    filters.push(`volume=${vol.toFixed(3)}`);
  }

  const fadeIn = clamp(opts.fadeIn, 0, Math.max(0, videoDurationSec / 2), 0);
  if (fadeIn > 0.01) {
    filters.push(`afade=t=in:st=0:d=${fadeIn.toFixed(3)}`);
  }

  const delayMs = Math.round(clamp(opts.delay, 0, Math.max(0, videoDurationSec - 0.1), 0) * 1000);
  if (delayMs > 0) {
    filters.push(`adelay=${delayMs}|${delayMs}`);
  }

  filters.push('apad');
  filters.push(`atrim=0:${videoDurationSec.toFixed(3)}`);
  filters.push('asetpts=PTS-STARTPTS');

  const fadeOut = clamp(opts.fadeOut, 0, Math.max(0, videoDurationSec / 2), 0);
  if (fadeOut > 0.01 && videoDurationSec > fadeOut + 0.02) {
    const fadeStart = Math.max(0, videoDurationSec - fadeOut);
    filters.push(`afade=t=out:st=${fadeStart.toFixed(3)}:d=${fadeOut.toFixed(3)}`);
  }

  return `[${inputIdx}:a]${filters.join(',')}[${outPad}]`;
}

function buildColorFilters(editor) {
  let brightness = clamp(editor.brightness, -0.5, 0.5, 0);
  let contrast = clamp(editor.contrast, 0.5, 2.0, 1.0);
  let saturation = clamp(editor.saturation, 0.0, 2.5, 1.0);
  const preset = String(editor.filter_preset || 'none').toLowerCase();
  const filters = [];

  let balance = null;
  if (preset === 'vivid') {
    contrast = clamp(contrast + 0.12, 0.5, 2.0, 1.12);
    saturation = clamp(saturation + 0.35, 0.0, 2.5, 1.35);
  } else if (preset === 'cinematic') {
    contrast = clamp(contrast + 0.14, 0.5, 2.0, 1.14);
    saturation = clamp(saturation - 0.16, 0.0, 2.5, 0.84);
    brightness = clamp(brightness - 0.03, -0.5, 0.5, -0.03);
    balance = 'colorbalance=rs=-0.03:gs=0.01:bs=0.06:rh=0.04:bh=-0.03';
  } else if (preset === 'warm') {
    saturation = clamp(saturation + 0.10, 0.0, 2.5, 1.10);
    balance = 'colorbalance=rs=0.08:gs=0.02:bs=-0.08:rh=0.06:bh=-0.05';
  } else if (preset === 'cool') {
    balance = 'colorbalance=rs=-0.07:gs=0.01:bs=0.09:rh=-0.05:bh=0.06';
  } else if (preset === 'bw') {
    saturation = 0;
    contrast = clamp(contrast + 0.14, 0.5, 2.0, 1.14);
  } else if (preset === 'vintage') {
    saturation = clamp(saturation - 0.32, 0.0, 2.5, 0.68);
    contrast = clamp(contrast - 0.06, 0.5, 2.0, 0.94);
    brightness = clamp(brightness + 0.02, -0.5, 0.5, 0.02);
    balance = 'colorbalance=rs=0.10:gs=0.04:bs=-0.10:rm=0.04:bm=-0.04';
  }

  if (Math.abs(brightness) > 0.005 || Math.abs(contrast - 1.0) > 0.005 || Math.abs(saturation - 1.0) > 0.005) {
    filters.push(`eq=brightness=${brightness.toFixed(3)}:contrast=${contrast.toFixed(3)}:saturation=${saturation.toFixed(3)}`);
  }
  if (balance) {
    filters.push(balance);
  }

  const vig = clamp(editor.vignette, 0, 1, 0);
  if (vig > 0.05) {
    const angle = (0.32 + vig * 0.48).toFixed(3);
    filters.push(`vignette=angle=${angle}`);
  }

  return filters;
}

async function renderTextOverlayPngs(browser, textLayers, width, height) {
  const outputs = [];
  if (!textLayers.length) return outputs;

  const ctx = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: 1 });
  const page = await ctx.newPage();

  for (let i = 0; i < textLayers.length; i++) {
    const layer = textLayers[i];
    const text = String(layer.text || '').trim();
    if (!text) continue;

    const pos = String(layer.pos || 'center');
    const fontSize = Math.round(clamp(layer.size, 18, 220, Math.round(Math.min(width, height) * 0.06)));
    const color = /^#[0-9a-fA-F]{3,8}$/.test(String(layer.color || '')) ? layer.color : '#FFFFFF';
    const bgEnabled = layer.bg !== false;
    const bgColor = /^rgba?\(|^#[0-9a-fA-F]{3,8}$/.test(String(layer.bg_color || ''))
      ? layer.bg_color
      : 'rgba(18, 16, 14, 0.72)';

    let alignItems = 'center';
    let justifyContent = 'center';
    let padding = `${Math.round(height * 0.08)}px ${Math.round(width * 0.06)}px`;
    if (pos === 'top') alignItems = 'flex-start';
    else if (pos === 'bottom') alignItems = 'flex-end';
    else if (pos === 'top-left') { alignItems = 'flex-start'; justifyContent = 'flex-start'; }
    else if (pos === 'bottom-right') { alignItems = 'flex-end'; justifyContent = 'flex-end'; }

    const doc = `<!DOCTYPE html><html><head><meta charset="utf-8"><style>
      html, body {
        margin: 0; padding: 0; width: ${width}px; height: ${height}px;
        background: transparent; overflow: hidden;
        display: flex; align-items: ${alignItems}; justify-content: ${justifyContent};
        box-sizing: border-box; padding: ${padding};
        font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "DejaVu Sans", sans-serif;
      }
      .pill {
        max-width: 90%;
        font-size: ${fontSize}px;
        font-weight: 700;
        line-height: 1.22;
        letter-spacing: -0.015em;
        color: ${color};
        text-align: center;
        white-space: pre-wrap;
        word-break: break-word;
        ${bgEnabled
          ? `background: ${bgColor}; padding: ${Math.round(fontSize * 0.28)}px ${Math.round(fontSize * 0.52)}px; border-radius: ${Math.round(fontSize * 0.28)}px; box-shadow: 0 8px 28px rgba(0,0,0,0.35);`
          : `text-shadow: 0 3px 16px rgba(0,0,0,0.75), 0 1px 4px rgba(0,0,0,0.9);`}
      }
    </style></head><body><div class="pill">${escHtml(text)}</div></body></html>`;

    const filePath = path.resolve(`overlay_${i}.png`);
    await page.setContent(doc, { waitUntil: 'load' });
    await page.screenshot({ path: filePath, type: 'png', omitBackground: true });
    outputs.push({
      path: filePath,
      start: Math.max(0, Number(layer.start) || 0),
      end: Math.max(0.1, Number(layer.end) || 999)
    });
  }

  await ctx.close();
  return outputs;
}

async function processFinalVideo({
  sourceMode,
  inputVideoPath,
  outputPath,
  width,
  height,
  fps,
  crf,
  trimStart,
  trimmedDur,
  exactDuration,
  speed,
  editor,
  srcHasAudio,
  audioCfg,
  overlayPngs
}) {
  const args = ['-y'];

  // Input 0: main video
  if (sourceMode === 'video') {
    if (trimStart > 0.001) args.push('-ss', trimStart.toFixed(3));
    args.push('-t', trimmedDur.toFixed(3));
  }
  args.push('-i', inputVideoPath);

  let nextIdx = 1;
  const overlayInputs = [];
  for (const ov of overlayPngs) {
    args.push('-i', ov.path);
    overlayInputs.push({ idx: nextIdx++, start: ov.start, end: ov.end });
  }

  const hasPrimary = Boolean(audioCfg.primary_url);
  const hasBgm = Boolean(audioCfg.bgm_url);
  let primaryIdx = null;
  let bgmIdx = null;

  if (hasPrimary) {
    if (audioCfg.mode === 'loop') args.push('-stream_loop', '-1');
    const ts = clamp(audioCfg.trim_start_sec, 0, 3600, 0);
    if (ts > 0.001) args.push('-ss', ts.toFixed(3));
    args.push('-i', 'audio_primary.bin');
    primaryIdx = nextIdx++;
  }

  if (hasBgm) {
    args.push('-stream_loop', '-1');
    const bts = clamp(audioCfg.bgm_trim_start_sec, 0, 3600, 0);
    if (bts > 0.001) args.push('-ss', bts.toFixed(3));
    args.push('-i', 'audio_bgm.bin');
    bgmIdx = nextIdx++;
  }

  // Build Video Filter Chain
  const vFilters = [];
  const rot = Number(editor.rotate) || 0;
  if (rot === 90) vFilters.push('transpose=1');
  else if (rot === 180) vFilters.push('transpose=1,transpose=1');
  else if (rot === 270) vFilters.push('transpose=2');

  if (editor.flip_h) vFilters.push('hflip');
  if (editor.flip_v) vFilters.push('vflip');

  const fitMode = editor.fit_mode === 'contain' ? 'contain' : 'cover';
  if (fitMode === 'contain') {
    vFilters.push(`scale=${width}:${height}:force_original_aspect_ratio=decrease:flags=lanczos`);
    vFilters.push(`pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2:black`);
    vFilters.push('setsar=1');
  } else {
    vFilters.push(`scale=${width}:${height}:force_original_aspect_ratio=increase:flags=lanczos`);
    vFilters.push(`crop=${width}:${height}`);
    vFilters.push('setsar=1');
  }

  const zoom = clamp(editor.zoom, 1.0, 2.5, 1.0);
  if (zoom > 1.005) {
    const zw = ensureEven(width * zoom, width);
    const zh = ensureEven(height * zoom, height);
    vFilters.push(`scale=${zw}:${zh}:flags=lanczos`);
    vFilters.push(`crop=${width}:${height}:(iw-${width})/2:(ih-${height})/2`);
    vFilters.push('setsar=1');
  }

  if (sourceMode === 'video' && Math.abs(speed - 1.0) > 0.005) {
    vFilters.push(`setpts=${(1 / speed).toFixed(6)}*PTS`);
  }

  vFilters.push(`fps=${fps}`);
  vFilters.push(...buildColorFilters(editor));

  const filterParts = [];
  let vLabel = 'v_base';
  filterParts.push(`[0:v]${vFilters.join(',')}[${vLabel}]`);

  // Overlay timed text PNGs
  for (let k = 0; k < overlayInputs.length; k++) {
    const ov = overlayInputs[k];
    const st = clamp(ov.start, 0, exactDuration, 0);
    const en = clamp(ov.end, st + 0.05, exactDuration + 0.5, exactDuration);
    const nextLabel = `v_ov_${k}`;
    filterParts.push(`[${vLabel}][${ov.idx}:v]overlay=0:0:enable='between(t,${st.toFixed(3)},${en.toFixed(3)})'[${nextLabel}]`);
    vLabel = nextLabel;
  }

  // Video Fades & final pixel format
  const postV = [];
  const fadeIn = clamp(editor.fade_in, 0, Math.min(5, exactDuration / 2), 0);
  const fadeOut = clamp(editor.fade_out, 0, Math.min(5, exactDuration / 2), 0);
  if (fadeIn > 0.02) postV.push(`fade=t=in:st=0:d=${fadeIn.toFixed(3)}`);
  if (fadeOut > 0.02 && exactDuration > fadeOut + 0.04) {
    postV.push(`fade=t=out:st=${(exactDuration - fadeOut).toFixed(3)}:d=${fadeOut.toFixed(3)}`);
  }
  postV.push('format=yuv420p');
  filterParts.push(`[${vLabel}]${postV.join(',')}[v_out]`);

  // Build Audio Filter Chain (up to 3 tracks: original video audio + primary + BGM)
  const audioPads = [];
  const srcVol = clamp(editor.source_volume, 0, 2.5, 1.0);
  if (sourceMode === 'video' && srcHasAudio && !editor.mute_source && srcVol > 0.001) {
    filterParts.push(buildAudioFilterChain(0, {
      speed,
      volume: srcVol,
      delay: 0,
      fadeIn: fadeIn > 0.02 ? fadeIn : 0,
      fadeOut: fadeOut > 0.02 ? fadeOut : 0
    }, exactDuration, 'a_src'));
    audioPads.push('a_src');
  }

  if (primaryIdx !== null) {
    filterParts.push(buildAudioFilterChain(primaryIdx, {
      volume: audioCfg.volume ?? 1.0,
      delay: audioCfg.delay_sec ?? 0,
      fadeIn: audioCfg.fade_in_sec ?? 0.05,
      fadeOut: audioCfg.fade_out_sec ?? 0.25
    }, exactDuration, 'a_primary'));
    audioPads.push('a_primary');
  }

  if (bgmIdx !== null) {
    filterParts.push(buildAudioFilterChain(bgmIdx, {
      volume: audioCfg.bgm_volume ?? 0.25,
      delay: audioCfg.bgm_delay_sec ?? 0,
      fadeIn: audioCfg.bgm_fade_in_sec ?? 0.4,
      fadeOut: audioCfg.bgm_fade_out_sec ?? 0.8
    }, exactDuration, 'a_bgm'));
    audioPads.push('a_bgm');
  }

  let finalAudioPad = null;
  const normFilter = audioCfg.normalize ? ',loudnorm=I=-14:TP=-1.5:LRA=11' : '';
  if (audioPads.length > 1) {
    const padInputs = audioPads.map(p => `[${p}]`).join('');
    filterParts.push(
      `${padInputs}amix=inputs=${audioPads.length}:duration=first:dropout_transition=0:normalize=0,alimiter=limit=0.95${normFilter}[a_out]`
    );
    finalAudioPad = 'a_out';
  } else if (audioPads.length === 1) {
    if (audioCfg.normalize) {
      filterParts.push(`[${audioPads[0]}]loudnorm=I=-14:TP=-1.5:LRA=11[a_out]`);
      finalAudioPad = 'a_out';
    } else {
      finalAudioPad = audioPads[0];
    }
  }

  args.push(
    '-filter_complex', filterParts.join(';'),
    '-map', '[v_out]'
  );
  if (finalAudioPad) {
    args.push('-map', `[${finalAudioPad}]`, '-c:a', 'aac', '-b:a', '192k', '-ar', '48000', '-ac', '2');
  } else {
    args.push('-an');
  }

  args.push(
    '-c:v', 'libx264',
    '-pix_fmt', 'yuv420p',
    '-profile:v', 'high',
    '-level', '4.2',
    '-crf', String(crf),
    '-preset', 'medium',
    '-t', exactDuration.toFixed(3),
    '-movflags', '+faststart',
    outputPath
  );

  logInfo(`FFmpeg compose (${sourceMode} | ${width}x${height} @ ${fps}fps | overlays=${overlayInputs.length} | audioTracks=${audioPads.length})`);
  await runFfmpeg(args, 'FFmpeg editor render');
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

function installVirtualClock() {
  let now = 0;
  let nextId = 1;
  const rafQueue = new Map();
  const timers = new Map();
  const RealDate = window.Date;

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

  window.__initFrame = () => {
    syncTimelines(0);
    flushTimersAndRaf();
  };

  window.__advanceFrame = (dt) => {
    now += dt;
    syncTimelines(now);
    flushTimersAndRaf();
  };
}

async function run() {
  logInfo('Starting cloud render & editor pipeline');
  await updateJob({ status: 'rendering', progress_pct: 4, error_log: null });

  const res = await fetchWithRetry(`${SUPABASE_URL}/rest/v1/render_jobs?id=eq.${JOB_ID}&select=*`, {
    headers: jsonHeaders
  });
  if (!res.ok) throw new Error(`Failed to fetch render job (HTTP ${res.status})`);
  const rows = await res.json();
  if (!rows.length) throw new Error('Render job UUID not found in database');

  const cfg = rows[0].render_config || {};
  const editor = cfg.editor_config || {};
  const sourceMode = cfg.source_mode === 'video' && cfg.source_video_url ? 'video' : 'html';

  const width = ensureEven(cfg.width, 1080);
  const height = ensureEven(cfg.height, 1920);
  const fps = clamp(cfg.fps, 1, 120, 60);
  const crf = clamp(cfg.crf, 10, 32, 18);
  const scale = clamp(cfg.scale, 1, 2, 1);
  const speed = clamp(editor.speed, 0.5, 2.0, 1.0);
  const textLayers = Array.isArray(editor.text_layers)
    ? editor.text_layers.filter(t => t && String(t.text || '').trim())
    : [];

  const rawAudio = cfg.audio_config || {};
  const audioCfg = {
    primary_url: rawAudio.primary_url || cfg.audio_url || null,
    delay_sec: clamp(rawAudio.delay_sec, 0, 600, 0),
    trim_start_sec: clamp(rawAudio.trim_start_sec, 0, 3600, 0),
    volume: clamp(rawAudio.volume, 0, 2.5, 1.0),
    fade_in_sec: clamp(rawAudio.fade_in_sec, 0, 10, 0.05),
    fade_out_sec: clamp(rawAudio.fade_out_sec, 0, 10, 0.25),
    mode: ['fit', 'loop', 'match_audio'].includes(rawAudio.mode) ? rawAudio.mode : 'fit',
    normalize: Boolean(rawAudio.normalize),
    bgm_url: rawAudio.bgm_url || null,
    bgm_volume: clamp(rawAudio.bgm_volume, 0, 2.0, 0.25),
    bgm_delay_sec: clamp(rawAudio.bgm_delay_sec, 0, 600, 0),
    bgm_trim_start_sec: clamp(rawAudio.bgm_trim_start_sec, 0, 3600, 0),
    bgm_fade_in_sec: clamp(rawAudio.bgm_fade_in_sec, 0, 10, 0.4),
    bgm_fade_out_sec: clamp(rawAudio.bgm_fade_out_sec, 0, 10, 0.8)
  };

  let duration = clamp(cfg.duration, 0.5, 180, 5);
  if (audioCfg.primary_url) {
    logInfo('Downloading primary audio track');
    await downloadToFile(audioCfg.primary_url, 'audio_primary.bin', 'Primary audio');
    if (sourceMode === 'html' && audioCfg.mode === 'match_audio') {
      const info = await probeMedia('audio_primary.bin');
      if (info.duration) {
        const usable = Math.max(0.5, info.duration - audioCfg.trim_start_sec) + audioCfg.delay_sec;
        duration = clamp(usable, 0.5, 180, duration);
        logInfo(`Matched duration to primary audio: ${duration.toFixed(2)}s`);
      }
    }
  }
  if (audioCfg.bgm_url) {
    logInfo('Downloading background music track');
    await downloadToFile(audioCfg.bgm_url, 'audio_bgm.bin', 'BGM audio');
  }

  let inputVideoPath = 'video_raw.mp4';
  let srcHasAudio = false;
  let trimStart = 0;
  let trimmedDur = duration;
  let exactDuration = duration;
  let overlayPngs = [];

  if (sourceMode === 'video') {
    await updateJob({ progress_pct: 12 });
    logInfo('Downloading source video clip');
    await downloadToFile(cfg.source_video_url, 'source_input.mp4', 'Source video');
    const info = await probeMedia('source_input.mp4');
    const srcDur = info.duration || duration;
    srcHasAudio = info.hasAudio;

    trimStart = clamp(editor.trim_start, 0, Math.max(0, srcDur - 0.1), 0);
    const trimEnd = editor.trim_end !== undefined && editor.trim_end !== null && Number(editor.trim_end) > 0
      ? clamp(editor.trim_end, trimStart + 0.1, srcDur, srcDur)
      : srcDur;
    trimmedDur = Math.max(0.2, trimEnd - trimStart);
    exactDuration = clamp(trimmedDur / speed, 0.2, 180, trimmedDur);
    inputVideoPath = 'source_input.mp4';

    logInfo(`Video Edit: ${srcDur.toFixed(2)}s -> trim [${trimStart.toFixed(2)}s..${trimEnd.toFixed(2)}s] @ ${speed}x = ${exactDuration.toFixed(2)}s`);
    await updateJob({ progress_pct: 32 });

    if (textLayers.length) {
      logInfo(`Rendering ${textLayers.length} text overlay layer(s)`);
      const browser = await chromium.launch({
        args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage']
      });
      try {
        overlayPngs = await renderTextOverlayPngs(browser, textLayers, width, height);
      } finally {
        await browser.close();
      }
    }
    await updateJob({ progress_pct: 48 });
  } else {
    trimStart = clamp(editor.trim_start, 0, 180, 0);
    const trimEnd = editor.trim_end !== undefined && editor.trim_end !== null && Number(editor.trim_end) > trimStart
      ? clamp(editor.trim_end, trimStart + 0.2, 180, duration)
      : duration;
    const rawSpan = Math.max(0.2, trimEnd - trimStart);
    const totalFrames = Math.max(1, Math.round((rawSpan / speed) * fps));
    exactDuration = totalFrames / fps;
    const stepMs = (1000 / fps) * speed;
    const warmupMs = clamp(cfg.warmup_ms, 0, 2000, 0) + Math.round(trimStart * 1000);

    logInfo(`HTML Scene: ${width}x${height} @ ${fps}fps | ${totalFrames} frames (${exactDuration.toFixed(2)}s) | speed=${speed}x`);

    const fullHtml = buildHtmlDocument(cfg);
    const scenePath = path.resolve('scene.html');
    fs.writeFileSync(scenePath, fullHtml, 'utf8');

    const browser = await chromium.launch({
      args: [
        '--no-sandbox',
        '--disable-setuid-sandbox',
        '--disable-dev-shm-usage',
        '--use-gl=angle',
        '--use-angle=swiftshader',
        '--font-render-hinting=none'
      ]
    });

    let encodeCode = -1;
    let ffmpegErr = '';

    try {
      const context = await browser.newContext({
        viewport: { width, height },
        deviceScaleFactor: scale
      });

      await context.addInitScript(installVirtualClock);
      const page = await context.newPage();

      await page.goto(pathToFileURL(scenePath).href, { waitUntil: 'load', timeout: 45000 });
      await page.waitForLoadState('networkidle', { timeout: 3500 }).catch(() => {});

      const clockReady = await page.evaluate(async () => {
        if (document.fonts && document.fonts.ready) {
          await Promise.race([document.fonts.ready, new Promise(r => setTimeout(r, 4000))]);
        }
        const imgs = Array.from(document.images || []);
        await Promise.all(imgs.map(img => img.decode ? img.decode().catch(() => {}) : Promise.resolve()));
        if (window.__renderReady && typeof window.__renderReady.then === 'function') {
          await Promise.race([window.__renderReady, new Promise(r => setTimeout(r, 5000))]);
        }
        if (typeof window.__initFrame === 'function') window.__initFrame();
        return typeof window.__advanceFrame === 'function';
      });

      if (!clockReady) {
        throw new Error('Virtual clock failed to initialize in Chromium page context');
      }

      if (warmupMs > 0) {
        await page.evaluate((ms) => window.__advanceFrame(ms), warmupMs);
      }

      await updateJob({ progress_pct: 10 });

      const ffmpeg = spawn('ffmpeg', [
        '-y',
        '-f', 'image2pipe',
        '-vcodec', 'png',
        '-r', String(fps),
        '-i', 'pipe:0',
        '-vf', `scale=${width}:${height}:flags=lanczos`,
        '-c:v', 'libx264',
        '-pix_fmt', 'yuv420p',
        '-crf', '14',
        '-preset', 'veryfast',
        'video_raw.mp4'
      ], { stdio: ['pipe', 'ignore', 'pipe'] });

      ffmpeg.stdin.on('error', () => {});
      ffmpeg.stderr.on('data', chunk => {
        ffmpegErr += chunk.toString();
        if (ffmpegErr.length > 4000) ffmpegErr = ffmpegErr.slice(-4000);
      });

      let lastReported = 10;
      for (let i = 0; i < totalFrames; i++) {
        const png = await page.screenshot({ type: 'png', animations: 'allow' });
        if (!ffmpeg.stdin.write(png)) {
          await once(ffmpeg.stdin, 'drain');
        }
        if (i < totalFrames - 1) {
          await page.evaluate((dt) => window.__advanceFrame(dt), stepMs);
        }

        const pct = Math.min(68, Math.round(10 + ((i + 1) / totalFrames) * 58));
        if (pct - lastReported >= 5 || i === totalFrames - 1) {
          lastReported = pct;
          logInfo(`Captured ${i + 1}/${totalFrames} frames (${pct}%)`);
          await updateJob({ progress_pct: pct });
        }
      }

      ffmpeg.stdin.end();
      [encodeCode] = await once(ffmpeg, 'close');

      if (encodeCode === 0 && textLayers.length) {
        logInfo(`Rendering ${textLayers.length} text overlay layer(s)`);
        overlayPngs = await renderTextOverlayPngs(browser, textLayers, width, height);
      }
    } finally {
      await browser.close();
    }

    if (encodeCode !== 0) {
      throw new Error(`FFmpeg frame encode failed (exit ${encodeCode}): ${ffmpegErr.slice(-600)}`);
    }
  }

  await updateJob({ progress_pct: 74 });
  await processFinalVideo({
    sourceMode,
    inputVideoPath,
    outputPath: 'output.mp4',
    width,
    height,
    fps,
    crf,
    trimStart,
    trimmedDur,
    exactDuration,
    speed,
    editor,
    srcHasAudio,
    audioCfg,
    overlayPngs
  });

  await updateJob({ progress_pct: 88 });

  let thumbnailUrl = null;
  try {
    const thumbTs = Math.min(Math.max(0, exactDuration * 0.35), Math.max(0, exactDuration - 0.1));
    await runFfmpeg([
      '-y',
      '-ss', thumbTs.toFixed(3),
      '-i', 'output.mp4',
      '-frames:v', '1',
      '-vf', 'scale=480:-2',
      '-q:v', '4',
      'thumb.jpg'
    ], 'Thumbnail extract');
    const thumbBuf = fs.readFileSync('thumb.jpg');
    thumbnailUrl = await uploadToStorage(`thumbnails/${JOB_ID}.jpg`, thumbBuf, 'image/jpeg');
  } catch (err) {
    logInfo(`Thumbnail skipped (${err.message})`);
  }

  await updateJob({ progress_pct: 95 });
  const videoBuf = fs.readFileSync('output.mp4');
  const fileSizeMb = Number((videoBuf.length / (1024 * 1024)).toFixed(2));
  const outputUrl = await uploadToStorage(`videos/${JOB_ID}.mp4`, videoBuf, 'video/mp4');

  await updateJob({
    status: 'done',
    progress_pct: 100,
    output_url: outputUrl,
    thumbnail_url: thumbnailUrl,
    file_size_mb: fileSizeMb,
    error_log: null
  });

  logInfo(`Render complete (${fileSizeMb} MB, ${exactDuration.toFixed(2)}s @ ${fps}fps).`);
}

run().catch(async (err) => {
  const safeMsg = sanitizeText(err?.message || err);
  console.error(`[job:${SHORT_ID}] Render failed: ${safeMsg}`);
  await updateJob({
    status: 'failed',
    error_log: safeMsg
  });
  process.exit(1);
});
