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

/**
 * Public-repo log sanitizer: strips URLs, JWTs, and secrets so Option 2 public
 * GitHub Actions logs never leak private endpoints or storage paths.
 */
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
  console.warn('[warn] SUPABASE_SERVICE_KEY looks like a publishable key. Swap it to your sb_secret_ key in GitHub Secrets for full backend privileges.');
}

function supaAuthHeaders(extra = {}) {
  const h = { apikey: SUPABASE_KEY, ...extra };
  // New sb_secret_ / sb_publishable_ keys are not JWTs and reject Authorization: Bearer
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

async function downloadToFile(url, destPath) {
  const res = await fetchWithRetry(url, {}, 3);
  if (!res.ok) throw new Error(`Audio download failed with HTTP ${res.status}`);
  const buf = Buffer.from(await res.arrayBuffer());
  if (!buf.length) throw new Error('Downloaded audio file is empty');
  fs.writeFileSync(destPath, buf);
  return buf.length;
}

async function probeDuration(filePath) {
  try {
    const { stdout } = await execFileAsync('ffprobe', [
      '-v', 'error',
      '-show_entries', 'format=duration',
      '-of', 'default=noprint_wrappers=1:nokey=1',
      filePath
    ]);
    const sec = parseFloat(stdout.trim());
    return Number.isFinite(sec) && sec > 0 ? sec : null;
  } catch {
    return null;
  }
}

function runFfmpeg(args, label) {
  return new Promise((resolve, reject) => {
    const proc = spawn('ffmpeg', args, { stdio: ['ignore', 'ignore', 'pipe'] });
    let errTail = '';
    proc.stderr.on('data', chunk => {
      errTail += chunk.toString();
      if (errTail.length > 4000) errTail = errTail.slice(-4000);
    });
    proc.on('error', reject);
    proc.on('close', code => {
      if (code === 0) return resolve();
      reject(new Error(`${label} failed (exit ${code}): ${errTail.slice(-700)}`));
    });
  });
}

function buildAudioFilterChain(inputIdx, opts, videoDurationSec, outPad) {
  const filters = ['aformat=sample_rates=48000:channel_layouts=stereo'];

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

  // Pad trailing silence so audio never truncates the video, then trim to exact duration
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

async function muxAudioTracks(videoFile, outputFile, audioCfg, videoDurationSec) {
  const hasPrimary = Boolean(audioCfg.primary_url);
  const hasBgm = Boolean(audioCfg.bgm_url);
  if (!hasPrimary && !hasBgm) return videoFile;

  const args = ['-y', '-i', videoFile];
  const filterParts = [];
  let nextIdx = 1;
  let primaryPad = null;
  let bgmPad = null;

  if (hasPrimary) {
    if (audioCfg.mode === 'loop') {
      args.push('-stream_loop', '-1');
    }
    const trimStart = clamp(audioCfg.trim_start_sec, 0, 3600, 0);
    if (trimStart > 0.001) {
      args.push('-ss', trimStart.toFixed(3));
    }
    args.push('-i', 'audio_primary.bin');
    primaryPad = 'a_primary';
    filterParts.push(buildAudioFilterChain(nextIdx, {
      volume: audioCfg.volume ?? 1.0,
      delay: audioCfg.delay_sec ?? 0,
      fadeIn: audioCfg.fade_in_sec ?? 0.05,
      fadeOut: audioCfg.fade_out_sec ?? 0.25
    }, videoDurationSec, primaryPad));
    nextIdx++;
  }

  if (hasBgm) {
    args.push('-stream_loop', '-1');
    const bgmTrim = clamp(audioCfg.bgm_trim_start_sec, 0, 3600, 0);
    if (bgmTrim > 0.001) {
      args.push('-ss', bgmTrim.toFixed(3));
    }
    args.push('-i', 'audio_bgm.bin');
    bgmPad = 'a_bgm';
    filterParts.push(buildAudioFilterChain(nextIdx, {
      volume: audioCfg.bgm_volume ?? 0.25,
      delay: audioCfg.bgm_delay_sec ?? 0,
      fadeIn: audioCfg.bgm_fade_in_sec ?? 0.4,
      fadeOut: audioCfg.bgm_fade_out_sec ?? 0.8
    }, videoDurationSec, bgmPad));
    nextIdx++;
  }

  let finalPad;
  const normFilter = audioCfg.normalize ? ',loudnorm=I=-14:TP=-1.5:LRA=11' : '';

  if (primaryPad && bgmPad) {
    filterParts.push(
      `[${primaryPad}][${bgmPad}]amix=inputs=2:duration=first:dropout_transition=0:normalize=0,alimiter=limit=0.95${normFilter}[a_out]`
    );
    finalPad = 'a_out';
  } else {
    const single = primaryPad || bgmPad;
    if (audioCfg.normalize) {
      filterParts.push(`[${single}]loudnorm=I=-14:TP=-1.5:LRA=11[a_out]`);
      finalPad = 'a_out';
    } else {
      finalPad = single;
    }
  }

  args.push(
    '-filter_complex', filterParts.join(';'),
    '-map', '0:v:0',
    '-map', `[${finalPad}]`,
    '-c:v', 'copy',
    '-c:a', 'aac',
    '-b:a', '192k',
    '-ar', '48000',
    '-ac', '2',
    '-t', videoDurationSec.toFixed(3),
    '-movflags', '+faststart',
    outputFile
  );

  logInfo(`Muxing audio (${[hasPrimary && 'primary', hasBgm && 'bgm'].filter(Boolean).join(' + ')} | mode=${audioCfg.mode} | norm=${Boolean(audioCfg.normalize)})`);
  await runFfmpeg(args, 'FFmpeg audio mux');
  return outputFile;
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
 * Deterministic virtual clock script injected at BrowserContext level BEFORE
 * page creation and navigation so it runs prior to any document <script>.
 */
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
  logInfo('Starting deterministic render pipeline');
  await updateJob({ status: 'rendering', progress_pct: 4, error_log: null });

  const res = await fetchWithRetry(`${SUPABASE_URL}/rest/v1/render_jobs?id=eq.${JOB_ID}&select=*`, {
    headers: jsonHeaders
  });
  if (!res.ok) throw new Error(`Failed to fetch render job (HTTP ${res.status})`);
  const rows = await res.json();
  if (!rows.length) throw new Error('Render job UUID not found in database');

  const cfg = rows[0].render_config || {};
  const width = ensureEven(cfg.width, 1080);
  const height = ensureEven(cfg.height, 1920);
  const fps = clamp(cfg.fps, 1, 120, 60);
  const crf = clamp(cfg.crf, 10, 32, 18);
  const scale = clamp(cfg.scale, 1, 2, 1);
  const warmupMs = clamp(cfg.warmup_ms, 0, 2000, 0);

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
    await downloadToFile(audioCfg.primary_url, 'audio_primary.bin');
    if (audioCfg.mode === 'match_audio') {
      const probed = await probeDuration('audio_primary.bin');
      if (probed) {
        const usable = Math.max(0.5, probed - audioCfg.trim_start_sec) + audioCfg.delay_sec;
        duration = clamp(usable, 0.5, 180, duration);
        logInfo(`Matched video duration to primary audio: ${duration.toFixed(2)}s`);
      }
    }
  }
  if (audioCfg.bgm_url) {
    logInfo('Downloading background music track');
    await downloadToFile(audioCfg.bgm_url, 'audio_bgm.bin');
  }

  const totalFrames = Math.max(1, Math.round(duration * fps));
  const exactDuration = totalFrames / fps;
  const frameMs = 1000 / fps;

  logInfo(`Target: ${width}x${height} @ ${fps}fps | ${totalFrames} frames (${exactDuration.toFixed(2)}s) | CRF ${crf}`);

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

    // Register virtual clock on context BEFORE creating page & navigating so it always executes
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
      if (typeof window.__initFrame === 'function') {
        window.__initFrame();
      }
      return typeof window.__advanceFrame === 'function';
    });

    if (!clockReady) {
      throw new Error('Virtual clock failed to initialize in Chromium page context');
    }

    if (warmupMs > 0) {
      await page.evaluate((ms) => window.__advanceFrame(ms), warmupMs);
    }

    await updateJob({ progress_pct: 10 });
    logInfo('Virtual clock locked. Capturing frames...');

    const ffmpeg = spawn('ffmpeg', [
      '-y',
      '-f', 'image2pipe',
      '-vcodec', 'png',
      '-r', String(fps),
      '-i', 'pipe:0',
      '-vf', `scale=${width}:${height}:flags=lanczos`,
      '-c:v', 'libx264',
      '-pix_fmt', 'yuv420p',
      '-profile:v', 'high',
      '-level', '4.2',
      '-crf', String(crf),
      '-preset', 'medium',
      '-movflags', '+faststart',
      'video_only.mp4'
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
        await page.evaluate((dt) => window.__advanceFrame(dt), frameMs);
      }

      const pct = Math.min(82, Math.round(10 + ((i + 1) / totalFrames) * 72));
      if (pct - lastReported >= 5 || i === totalFrames - 1) {
        lastReported = pct;
        logInfo(`Captured ${i + 1}/${totalFrames} frames (${pct}%)`);
        await updateJob({ progress_pct: pct });
      }
    }

    ffmpeg.stdin.end();
    [encodeCode] = await once(ffmpeg, 'close');
  } finally {
    await browser.close();
  }

  if (encodeCode !== 0) {
    throw new Error(`FFmpeg video encode failed (exit ${encodeCode}): ${ffmpegErr.slice(-600)}`);
  }

  await updateJob({ progress_pct: 86 });
  const finalFile = await muxAudioTracks('video_only.mp4', 'output.mp4', audioCfg, exactDuration);
  await updateJob({ progress_pct: 90 });

  let thumbnailUrl = null;
  try {
    const thumbTs = Math.min(Math.max(0, exactDuration * 0.35), Math.max(0, exactDuration - 0.1));
    await runFfmpeg([
      '-y',
      '-ss', thumbTs.toFixed(3),
      '-i', finalFile,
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
  const videoBuf = fs.readFileSync(finalFile);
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

  logInfo(`Render complete (${fileSizeMb} MB, ${totalFrames} frames @ ${fps}fps).`);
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
