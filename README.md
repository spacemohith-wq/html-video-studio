# HTML Video Studio v2.0 (Option 2: Single Public Repo + GitHub Pages `/docs`)

A 100% free, zero-credit-card HTML/CSS/JS-to-MP4 cloud render farm with deterministic 60 FPS capture, dual-track audio placement & mixing, automatic thumbnails, and a client-side AES-GCM encrypted credential vault.

## Repository Layout
- `docs/index.html` — Live web studio UI served by **GitHub Pages (`/docs`)**.
- `docs/.nojekyll` — Disables Jekyll so static assets serve cleanly.
- `render.mjs` — Deterministic 60 FPS Playwright + FFmpeg engine (virtual clock, CSS/Web Animations/SVG/Canvas sync, dual-track audio placement & loudness normalization, thumbnail extraction, and public-log secret scrubbing).
- `package.json` — Node.js 20 ESM manifest.
- `.github/workflows/render.yml` — Cached GitHub Actions worker (`workflow_dispatch`, unlimited free minutes on public repos).
- `.github/workflows/keep-alive.yml` — 5-day cron ping so Supabase's free tier never pauses.
- `supabase/schema.sql` — Idempotent PostgreSQL schema + 5 presets + 3 starter 60 FPS templates + `renders` bucket.
- `templates/*.json` — Portable starter template backups.

---

## Option 2 Setup Guide (100% Phone-Friendly)

### 1. Supabase Setup (Free Tier, No Card)
1. Sign in at https://supabase.com and create a free project.
2. Open **SQL Editor**, paste the entire `supabase/schema.sql`, and click **Run**.
3. Open **Project Settings -> API** and copy:
   - **Project URL** (`https://xxxx.supabase.co`)
   - **anon public** key
   - **service_role** secret key *(for GitHub Secrets only)*

### 2. GitHub Repository Setup (Single Public Repo)
1. Create a **Public** repository named `html-video-studio` (or switch your existing repo to **Public** under **Settings -> General -> Danger Zone**).
2. Upload every file in this archive to the repository root so the structure matches:
   - `package.json`
   - `render.mjs`
   - `.github/workflows/render.yml`
   - `.github/workflows/keep-alive.yml`
   - `supabase/schema.sql`
   - `docs/index.html`
   - `docs/.nojekyll`
3. Add two **Actions Secrets** under **Settings -> Secrets and variables -> Actions**:
   - `SUPABASE_URL` = your Supabase Project URL
   - `SUPABASE_SERVICE_KEY` = your Supabase `service_role` secret key
4. Enable **GitHub Pages** under **Settings -> Pages**:
   - Source: **Deploy from a branch**
   - Branch: **`main`**, Folder: **`/docs`** -> click **Save**.
5. Generate a **Fine-Grained Personal Access Token** (GitHub Settings -> Developer settings -> Personal access tokens -> Fine-grained tokens):
   - Repository access: **Only select repositories** -> `html-video-studio`
   - Permissions: **Actions -> Read and write** (leave everything else at No access).

### 3. Connect Your Encrypted Vault & Render
1. Open `https://<your-username>.github.io/html-video-studio/` on your phone (and tap **Add to Home Screen** in Chrome).
2. Tap **Vault: Local** in the top bar:
   - Toggle **Cloud Runner Mode** ON.
   - Enter your Supabase URL, Anon Key, GitHub Repo (auto-detected on GitHub Pages!), and Fine-Grained Token.
   - Tap **Test Connections** to verify Supabase + GitHub Actions reachability.
   - Set a 4+ digit PIN and tap **Encrypt & Save**.
3. Choose a starter template, configure **Video** and **Audio Placement** (Start Delay, Trim Start, Volume, Fades, Loop/Fit/Match Audio, optional BGM, EBU R128 Loudness Normalize), test live synced playback with **Preview**, and tap **Render in Cloud (60 FPS)**.
4. Download your MP4 when **DONE 100%** appears, then hold **Free Storage** for 1 second (or swipe left on mobile) to delete the MP4 & thumbnail from Supabase Storage and stay well below the 1 GB free limit.
