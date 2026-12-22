-- ============================================================================
-- HTML Video Studio v2.0 — Zero-Cost Personal Supabase Schema (Idempotent)
-- Safe to run on a fresh database OR an existing v1 database.
-- ============================================================================

CREATE TABLE IF NOT EXISTS templates (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    name TEXT NOT NULL,
    html_content TEXT NOT NULL,
    css_content TEXT DEFAULT '',
    js_content TEXT DEFAULT '',
    variables_json JSONB DEFAULT '{}'::jsonb,
    updated_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS presets (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    label TEXT NOT NULL,
    width INT NOT NULL,
    height INT NOT NULL,
    fps INT DEFAULT 60,
    crf INT DEFAULT 18,
    codec TEXT DEFAULT 'libx264'
);

CREATE TABLE IF NOT EXISTS render_jobs (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    template_id UUID REFERENCES templates(id) ON DELETE SET NULL,
    status TEXT DEFAULT 'queued',
    progress_pct INT DEFAULT 0,
    render_config JSONB NOT NULL,
    output_url TEXT,
    thumbnail_url TEXT,
    file_size_mb NUMERIC(6,2),
    error_log TEXT,
    created_at TIMESTAMPTZ DEFAULT NOW()
);

ALTER TABLE render_jobs ADD COLUMN IF NOT EXISTS thumbnail_url TEXT;

INSERT INTO presets (label, width, height, fps, crf, codec)
SELECT * FROM (VALUES
    ('Reels 9:16',    1080, 1920, 60, 18, 'libx264'),
    ('YouTube 16:9',  1920, 1080, 60, 18, 'libx264'),
    ('Square 1:1',    1080, 1080, 60, 18, 'libx264'),
    ('Quick Draft',    720, 1280, 30, 22, 'libx264'),
    ('YouTube 4K',    3840, 2160, 30, 18, 'libx264')
) AS v(label, width, height, fps, crf, codec)
WHERE NOT EXISTS (SELECT 1 FROM presets LIMIT 1);

INSERT INTO templates (name, html_content, css_content, js_content, variables_json)
SELECT * FROM (VALUES
    (
      'Market Breakout Chart',
      '<div class="frame">
  <div class="top">
    <div>
      <div class="ticker">{{ticker}}</div>
      <div class="sub">{{exchange}} • {{timeframe}}</div>
    </div>
    <div class="delta">{{change}}</div>
  </div>
  <canvas id="chart"></canvas>
  <div class="foot">
    <span>{{brand}}</span>
    <span>{{note}}</span>
  </div>
</div>',
      '* { box-sizing: border-box; }
body {
  margin: 0;
  width: 100vw;
  height: 100vh;
  background: {{bg}};
  color: #FAF8F4;
  font-family: system-ui, -apple-system, sans-serif;
  display: flex;
  padding: 72px;
}
.frame {
  width: 100%;
  height: 100%;
  border: 2px solid #2F2A24;
  border-radius: 24px;
  padding: 56px;
  display: flex;
  flex-direction: column;
  justify-content: space-between;
  background: #1C1916;
}
.top { display: flex; justify-content: space-between; align-items: flex-start; }
.ticker { font-size: 64px; font-weight: 800; letter-spacing: -0.03em; }
.sub { font-family: monospace; font-size: 24px; color: #A69E91; margin-top: 8px; }
.delta {
  font-family: monospace;
  font-size: 42px;
  font-weight: 700;
  color: {{accent}};
  background: rgba(61, 163, 110, 0.14);
  padding: 12px 24px;
  border-radius: 12px;
}
canvas { width: 100%; height: 58%; display: block; }
.foot {
  display: flex;
  justify-content: space-between;
  font-family: monospace;
  font-size: 22px;
  color: #8C8477;
  border-top: 1px solid #2F2A24;
  padding-top: 24px;
}',
      'const canvas = document.getElementById(''chart'');
const ctx = canvas.getContext(''2d'');
const pts = [38, 41, 39, 44, 43, 47, 45, 52, 51, 58, 63, 61, 72, 79, 86, 94];
const accent = ''{{accent}}'';

function draw(now) {
  const w = canvas.width = canvas.clientWidth * 2;
  const h = canvas.height = canvas.clientHeight * 2;
  ctx.clearRect(0, 0, w, h);

  ctx.strokeStyle = ''rgba(255,255,255,0.06)'';
  ctx.lineWidth = 2;
  for (let i = 1; i <= 4; i++) {
    const y = (h / 5) * i;
    ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(w, y); ctx.stroke();
  }

  const progress = Math.min(1, now / 3200);
  const eased = 1 - Math.pow(1 - progress, 3);
  const maxIdx = eased * (pts.length - 1);

  const coords = pts.map((v, i) => ({
    x: (i / (pts.length - 1)) * (w - 60) + 30,
    y: h - ((v - 30) / 72) * (h - 80) - 40
  }));

  ctx.strokeStyle = accent;
  ctx.lineWidth = 8;
  ctx.lineCap = ''round'';
  ctx.lineJoin = ''round'';
  ctx.beginPath();
  for (let i = 0; i < coords.length; i++) {
    if (i <= Math.floor(maxIdx)) {
      if (i === 0) ctx.moveTo(coords[i].x, coords[i].y);
      else ctx.lineTo(coords[i].x, coords[i].y);
    }
  }
  const lo = Math.floor(maxIdx);
  const hi = Math.min(coords.length - 1, lo + 1);
  const frac = maxIdx - lo;
  const tipX = coords[lo].x + (coords[hi].x - coords[lo].x) * frac;
  const tipY = coords[lo].y + (coords[hi].y - coords[lo].y) * frac;
  ctx.lineTo(tipX, tipY);
  ctx.stroke();

  ctx.fillStyle = ''#FAF8F4'';
  ctx.beginPath();
  ctx.arc(tipX, tipY, 13, 0, Math.PI * 2);
  ctx.fill();

  requestAnimationFrame(draw);
}
requestAnimationFrame(draw);',
      '{"ticker": "NIFTY 50", "exchange": "NSE", "timeframe": "20/50 EMA PULLBACK", "change": "+4.82%", "brand": "PARABOLIC PULSE", "note": "GOLDEN POCKET RETEST", "bg": "#141210", "accent": "#3DA36E"}'::jsonb
    ),
    (
      'Editorial Kinetic Title',
      '<div class="stage">
  <div class="eyebrow">{{eyebrow}}</div>
  <h1 class="headline">{{headline}}</h1>
  <div class="rule"></div>
  <p class="caption">{{caption}}</p>
</div>',
      'body {
  margin: 0;
  width: 100vw;
  height: 100vh;
  background: {{paper}};
  color: {{ink}};
  display: grid;
  place-items: center;
  font-family: system-ui, -apple-system, sans-serif;
}
.stage { width: 82%; max-width: 920px; }
.eyebrow {
  font-family: monospace;
  font-size: 26px;
  letter-spacing: 0.22em;
  text-transform: uppercase;
  color: {{accent}};
  opacity: 0;
  animation: fadeUp 0.7s cubic-bezier(0.2, 0, 0, 1) 0.15s forwards;
}
.headline {
  font-size: 92px;
  line-height: 1.04;
  letter-spacing: -0.03em;
  margin: 22px 0 34px;
  opacity: 0;
  animation: fadeUp 0.9s cubic-bezier(0.2, 0, 0, 1) 0.4s forwards;
}
.rule {
  height: 5px;
  width: 100%;
  background: {{accent}};
  transform-origin: left;
  transform: scaleX(0);
  animation: drawRule 1.0s cubic-bezier(0.2, 0, 0, 1) 0.85s forwards;
}
.caption {
  font-family: monospace;
  font-size: 28px;
  color: #5C564C;
  margin-top: 28px;
  opacity: 0;
  animation: fadeUp 0.8s cubic-bezier(0.2, 0, 0, 1) 1.2s forwards;
}
@keyframes fadeUp {
  from { opacity: 0; transform: translateY(34px); }
  to { opacity: 1; transform: translateY(0); }
}
@keyframes drawRule {
  from { transform: scaleX(0); }
  to { transform: scaleX(1); }
}',
      '',
      '{"eyebrow": "WEEKLY BRIEFING \u2022 ISSUE 14", "headline": "Discipline Beats Prediction.", "caption": "Three clean setups to watch before Monday open.", "paper": "#FAF8F4", "ink": "#171512", "accent": "#9A6B2F"}'::jsonb
    ),
    (
      'Countdown Precision Card',
      '<div class="card">
  <div class="meta">{{label}}</div>
  <div class="counter" id="num">05</div>
  <div class="track"><div class="fill" id="bar"></div></div>
  <div class="sub">{{cta}}</div>
</div>',
      'body {
  margin: 0;
  width: 100vw;
  height: 100vh;
  background: #171512;
  color: #FAF8F4;
  display: grid;
  place-items: center;
  font-family: system-ui, -apple-system, sans-serif;
}
.card {
  width: 78%;
  max-width: 820px;
  background: #23201B;
  border: 2px solid #332E27;
  border-radius: 26px;
  padding: 64px;
  text-align: center;
}
.meta {
  font-family: monospace;
  font-size: 24px;
  letter-spacing: 0.18em;
  color: {{accent}};
  text-transform: uppercase;
}
.counter {
  font-family: monospace;
  font-variant-numeric: tabular-nums;
  font-size: 210px;
  font-weight: 700;
  line-height: 1.05;
  margin: 28px 0;
}
.track {
  height: 12px;
  background: #332E27;
  border-radius: 6px;
  overflow: hidden;
  margin-bottom: 32px;
}
.fill { height: 100%; width: 0%; background: {{accent}}; }
.sub { font-size: 32px; color: #A69E91; }',
      'const totalSec = Number(''{{seconds}}'') || 5;
const numEl = document.getElementById(''num'');
const barEl = document.getElementById(''bar'');

function tick(now) {
  const elapsed = now / 1000;
  const remain = Math.max(0, Math.ceil(totalSec - elapsed));
  numEl.textContent = String(remain).padStart(2, ''0'');
  const pct = Math.min(100, (elapsed / totalSec) * 100);
  barEl.style.width = pct.toFixed(2) + ''%'';
  requestAnimationFrame(tick);
}
requestAnimationFrame(tick);',
      '{"label": "STARTING SHORTLY", "seconds": "5", "cta": "Stay tuned for the full breakdown", "accent": "#C08B45"}'::jsonb
    )
) AS t(name, html_content, css_content, js_content, variables_json)
WHERE NOT EXISTS (SELECT 1 FROM templates LIMIT 1);

GRANT USAGE ON SCHEMA public TO anon, authenticated, service_role;
GRANT ALL ON TABLE templates, presets, render_jobs TO anon, authenticated, service_role;

INSERT INTO storage.buckets (id, name, public)
VALUES ('renders', 'renders', true)
ON CONFLICT (id) DO NOTHING;

DROP POLICY IF EXISTS "Personal full access to renders bucket" ON storage.objects;
CREATE POLICY "Personal full access to renders bucket"
ON storage.objects FOR ALL
USING (bucket_id = 'renders')
WITH CHECK (bucket_id = 'renders');
