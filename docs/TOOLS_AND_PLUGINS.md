# DOME Tools, Plugins & Skill File Catalog

This guide explains every helper program, library, font, and skill file that powers **DOME** in plain, everyday English—what it does, **how DOME uses it**, **how it improves your video**, and **how to install or check it** without guessing.

> **No silent background installs:** DOME never runs hidden package downloads (`npm install`, `brew`, or installers) behind your back. When an optional tool is missing, DOME either falls back gracefully or lets you run it yourself or ask your AI: the launch **Setup** window offers **Run**, **Copy**, and **Copy Prompt** for required tools, while **Settings > Setup** (`Install optional tools with AI`) provides **Ask Agent** and **Copy Prompt** for optional upgrades only when you say so.

---

## Quick Glossary (Plain English)

- **PATH**: Your computer's list of folders where command-line tools live so DOME can find them automatically.
- **Scene**: One short clip (`2–6 seconds`) in your DOME Project folder. DOME stitches Scenes together into your finished MP4 video.
- **Tier 1 vs. Tier 2**: Tier 1 Scenes are plain `.json` description cards (fast, safe, no code execution). Tier 2 Scenes are small `.js`, `.mjs`, or `.html` code files (capped at **at most 2 per video**) reserved for custom animations or live 3D models.
- **Subprocess**: A separate program DOME launches momentarily to do one job (such as encoding MP4 video or turning a CAD script into a `.glb` 3D file), keeping licenses and crashes safely isolated from DOME itself.

---

## A. External Tools & Optional Power-Ups

### 1. `ffmpeg` (4.4+)
- **Role / License:** Open-source audio and video processing engine (`LGPL`/`GPL` external CLI tool, separate from DOME). Required for exporting videos.
- **How DOME uses it:** DOME runs `ffmpeg` as an external subprocess to normalize variable-frame-rate recordings, apply color looks, build vertical reframes, mix and duck background music under voiceover, and encode final MP4s (via `slice-footage.mjs` and DOME's main export pipeline).
- **How it improves your video:** Keeps video and audio synced without drift, smooths uneven phone/screen recordings to crisp 30 or 60 fps, ducks music automatically when someone speaks, and exports reliable H.264 MP4 files.
- **How to install or verify:**
  1. Open DOME. If `ffmpeg` is missing, the launch **Setup** window stops and shows your computer's install command (`brew install ffmpeg` on Mac, `winget install Gyan.FFmpeg` on Windows, `sudo apt install ffmpeg` on Linux).
  2. Click **Run** on the `ffmpeg` row (or click **Copy Prompt** if an AI agent is already installed to copy the setup prompt), then click **Re-check**.
  3. To verify manually in a terminal: run `ffmpeg -version` and confirm the version number is `4.4` or newer.

### 2. `ffprobe`
- **Role / License:** Media file inspector bundled with `ffmpeg` (external CLI tool). Required alongside `ffmpeg`.
- **How DOME uses it:** Runs automatically when you drop media into a Project folder (`assets.json` ingest) and during `check-scenes.mjs` / `slice-footage.mjs` to read exact pixel dimensions, frame rate, duration, and audio loudness (`loudnessLufs`).
- **How it improves your video:** Prevents clipped videos (`asset_too_short`), catches silent or broken audio tracks (`silent_audio`), and ensures DOME knows the real shape of every clip before placing captions or overlays.
- **How to install or verify:** Installed automatically with `ffmpeg`. Check in a terminal with `ffprobe -version`, or look for **yes** next to `ffprobe` in **Settings > Setup**.

### 3. AI Coding Agents (`claude`, `agy`, `codex`, `opencode`, `grok`, `cursor-agent`)
DOME works with six terminal AI coding agents. You only need **at least one** installed on `PATH` (DOME checks all six in priority order and lets you pick your default in **Settings > General > Default AI agent**):

| Command | Name | Role / License | How DOME uses it | How it improves your video |
|---|---|---|---|---|
| `claude` | **Claude Code** | Anthropic CLI coding agent (external CLI, default suggestion) | Launched from DOME's **Hand off** / **Send** menus (or **Copy Prompt**) with your Project path and Note fixes; also loads `~/.claude/skills/dome` automatically. | Plans beats, writes clean Tier 1 `.json` Scenes, checks stills, and ticks off pinned Notes while you watch. |
| `agy` | **Antigravity CLI** | Google Antigravity CLI agent (external CLI) | Launched via `agy -i "<prompt>"` when selected in **Send** / **Hand off** or chosen as default agent. | Reads `skills/dome/` instructions directly to build, critique, and repair Scenes inside your Project folder. |
| `codex` | **Codex** | OpenAI Codex CLI (`@openai/codex`, external npm CLI) | Launched via `codex "<prompt>"` inside your Project folder with `skills/dome/` guidance. | Writes and edits Scene files deterministically, runs `check-scenes.mjs`, and marks fixed Notes done. |
| `opencode` | **OpenCode** | Open-source AI coding CLI (`opencode-ai`, external npm CLI) | Launched via `opencode --prompt "<prompt>"` when selected for handoff. | Gives you an open-source multi-provider option to author and refine DOME Scenes. |
| `grok` | **Grok CLI** | Grok terminal agent (`@vibe-kit/grok-cli`, external npm CLI) | Launched via `grok "<prompt>"` from DOME's handoff menu. | Lets you delegate Scene creation and Note fixes to Grok without leaving DOME. |
| `cursor-agent` | **Cursor Agent** | Cursor terminal CLI agent (external CLI) | Launched via `cursor-agent "<prompt>"` inside your Project folder. | Applies Scene edits and runs DOME verification checks from your existing Cursor setup. |

- **How to install or verify:**
  1. In the launch **Setup** window, open the dropdown on the Agent row to choose any of the six agents (`Claude Code`, `Antigravity CLI`, `Codex`, `OpenCode`, `Grok CLI`, or `Cursor Agent`).
  2. Click **Copy** or **Run** to run the official installer, then click **Re-check**.
  3. Already inside DOME? Open **Settings > General > Default AI agent** to choose which agent opens when you click **Send** / **Hand off** in the editor or **Ask Agent** under **Settings > Setup** (**Install optional tools with AI**).

### 4. `Google Chrome` / `Microsoft Edge`
- **Role / License:** Desktop web browsers (required external apps; Edge ships built-in on Windows).
- **How DOME uses it:** DOME's checker (`check-scenes.mjs`) and `capture-website.mjs` use headless Chromium (`Google Chrome` or `Microsoft Edge`, or Playwright's Chromium) to render Tier 2 `.html` / `.mjs` Scenes into PNG stills and capture smooth scrolling footage from website URLs.
- **How it improves your video:** Lets your agent literally "look" at start, middle, and end frames of custom animations and 3D Scenes before handing the video over—catching blank screens, text collisions, or cropped edges early.
- **How to install or verify:** Install `Google Chrome` (`brew install --cask google-chrome` on Mac, `winget install Google.Chrome` on Windows) or use `Microsoft Edge`. Check **Settings > Setup** for **Chrome or Edge: yes**.

### 5. `Homebrew` (macOS helper)
- **Role / License:** macOS package manager (`BSD-2-Clause`, external CLI tool).
- **How DOME uses it:** On macOS, DOME checks whether `brew` is on `PATH` before offering 1-click terminal installs for `ffmpeg` and optional `whisper-cpp`.
- **How it improves your video:** Makes installing media tools (`ffmpeg`, `whisper-cli`) a clean one-line command on Mac without manual zip hunting.
- **How to install or verify:** If missing on Mac when `ffmpeg` is also missing, the **Setup** window places **Homebrew** at the top with a **Run** button. Verify with `brew --version`.

### 6. `whisper-cli` + `ggml-base.en.bin` (141 MB Offline Captions)
- **Role / License:** Optional local speech-to-text binary (`whisper.cpp`, `MIT`) plus the 141 MB English quantized model `ggml-base.en.bin` (SHA-256 verified).
- **How DOME uses it:** When present, DOME transcribes voiceover and A-roll audio 100% offline on your computer and caches word-by-word timestamps in `.dome-cache/whisper/<sha256>.json`. `plan-beats.mjs` and Tier 1 `caption` primitives read those exact word timestamps.
- **How it improves your video:** Enables tight word-level captions (`pop`, `highlight`, `karaoke`, `kinetic-stack`, `keyword-emphasis`, `editorial`), cuts Scenes cleanly on natural spoken pauses instead of mid-word, and eliminates frozen silent captions.
- **How to install or verify:**
  1. Open **Settings > Setup** and scroll to **Local captions (Whisper)**.
  2. On Windows, click the action button once to download and SHA-256-verify `whisper-cli.exe` and `ggml-base.en.bin`. On Mac, click the button to run `brew install whisper-cpp`, then click again to download the 141 MB model (never blocks editing if skipped).
  3. You can also use **Ask Agent** or **Copy Prompt** under **Settings > Setup** -> **Install optional tools with AI** so your agent checks or installs it for you.

### 7. `DOME skill` (`~/.claude/skills/dome`)
- **Role / License:** The installed copy of DOME's `skills/dome/` folder inside your user home (`MIT`, optional helper for Claude Code).
- **How DOME uses it:** Compares a SHA-256 hash of every file inside `~/.claude/skills/dome` against this DOME app's `skills/dome/` folder. When you click **Install skill** or **Update skill**, DOME copies the complete skill folder atomically so Claude Code knows every current DOME rule.
- **How it improves your video:** Ensures Claude Code automatically applies DOME's latest anti-slop craft laws, Tier 1 presets, website capture tools, and 3D recipes without needing to paste long instructions every time.
- **How to install or verify:** Click **Install skill** (or **Update skill**) in the **Setup** window, or check **Settings > Setup** until `DOME skill` shows **yes**.

### 8. `sculta-3d` (`sculta` CLI — Optional 3D Engine)
- **Role / License:** Optional pure-Rust/WebAssembly headless 3D CAD & mesh engine (`GPL-3.0-or-later`). **Strictly an external CLI/subprocess**—DOME NEVER imports or bundles `sculta-3d` inside `package.json` or DOME's app source code.
- **How DOME uses it:** When installed on `PATH` (or in `~/.npm-global/bin`, `~/.local/bin`, `~/.cargo/bin`, `/opt/homebrew/bin`, `/usr/local/bin`), `skills/dome/render-3d.mjs` calls external `sculta` to validate geometry (`sculta lint --json` for intersections/floating parts), build strict watertight `.glb` models, export dimensioned `.svg` engineering blueprints, optimize heavy user `.glb`/`.stl`/`.obj` drops (`--optimize-mesh`), and render transparent RGBA PNG cutouts (`--cutout` / `--views`). If `sculta` is not installed, `render-3d.mjs` exits cleanly with `SCULTA_NOT_INSTALLED` (`4`) and DOME silently falls back to offline `three-gltf.bundle.js` primitives or 2D Scenes—never nagging mid-video.
- **How it improves your video:** Adds real hard-surface 3D props (hinged laptops/devices, exploded hardware assemblies, engineering blueprint-to-solid wipes, X-ray cutaways, and crisp 3D angle cutouts) whenever a product or hardware brief earns 3D—while keeping talking-head cuts distraction-free.
- **How to install or verify:**
  1. Open **Settings > Setup** to inspect **Sculta 3D** under **Encoder and tools**, then scroll to the **3D modeling (Sculta)** card (**Sculta 3D CAD engine**) and click **Install Sculta 3D** to open a terminal running `npm install -g sculta-3d`—or run `node skills/dome/render-3d.mjs --probe --json` in a terminal.
  2. You can also click **Ask Agent** or **Copy Prompt** in **Settings > Setup** (**Install optional tools with AI** -> *Let your AI install optional upgrades*) to let your AI agent run `npm install -g sculta-3d` with your permission, or run it yourself and check `sculta --version`.

### 9. `code-to-video-cpp` (`petergpt/cpp-3d-styles`, Optional Standalone C++ B-Roll Skill)
- **Role / License:** Optional standalone `MIT`-licensed C++20 3D procedural animation library and AI skill (`~/.agents/skills/code-to-video-cpp`) for power users on macOS/Linux with a C++ compiler (`clang++` / `c++`). **DOME never requires C++**, never bundles or compiles C++ inside the app, and keeps the `dome-scene://scene` sandbox isolated.
- **How DOME uses it:** Optionally, when you specifically ask your AI agent to generate a standalone `.mp4` procedural 3D background or abstract clip outside DOME (`styles.py`), it renders that clip via `c++` + `ffmpeg` directly into your Project folder, where DOME composites Tier 1 `pop` captions, callouts, and voiceover cleanly over it via `footage` or `image.props.src`.
- **How it improves your video:** Gives access to 630 deterministic procedural visual styles (rain reflections, metallic bevels, architectural unfolds) as clean B-roll, while core studio palettes, Three.js lighting finishes, and staging checks live directly inside DOME's offline skills.
- **How to install or verify:** Installed optionally at `~/.agents/skills/code-to-video-cpp` (`SKILL.md`, `scripts/styles.py`, `LICENSE`); verify with `python3 ~/.agents/skills/code-to-video-cpp/scripts/styles.py find "wet night reflections"`.

### 10. `dome-voiceover` (Optional Standalone Neural Voiceover & Whisper Sync Skill)
- **Role / License:** Optional standalone voiceover & audio-ducking skill (`~/.agents/skills/dome-voiceover`, symlinked at `~/.claude/skills/dome-voiceover`). Uses free neural TTS via `uv run --with edge-tts` (with macOS `say` offline fallback), local `whisper-cli` + `ggml-base.en.bin` word-timestamp extraction, and `ffmpeg` sidechain music ducking.
- **How DOME uses it:** When a Project has no recorded voiceover and you ask your agent for narration, `scripts/generate-vo.mjs` generates `vo-narration.m4a`, outputs exact Whisper word timings via `--timings-out` for Scene captions, and builds a separate ducked `music-ducked.m4a` bed wired cleanly into `project.json`.
- **How it improves your video:** Turns silent screen-share or website promos into narrated videos with word-accurate captions and automatically ducked background music—at zero API cost.
- **How to install or verify:** Installed optionally at `~/.agents/skills/dome-voiceover` (`SKILL.md`, `scripts/generate-vo.mjs`); verify files with `ls ~/.agents/skills/dome-voiceover/SKILL.md ~/.agents/skills/dome-voiceover/scripts/generate-vo.mjs`.

---

## B. Bundled Libraries & Vendor Packages

These open-source libraries ship built into DOME itself—you do **not** need to install them separately:

### 1. `mediabunny`
- **Role / License:** Pure TypeScript WebCodecs media muxer/demuxer (`MPL-2.0`, bundled inside DOME's renderer).
- **How DOME uses it:** Powers frame-accurate video decoding (`dome-video.ts`) for smooth preview scrubbing and hardware/software H.264 MP4 encoding (`export-video.ts`) straight from Scene canvases.
- **How it improves your video:** Guarantees frame-for-frame parity between what you preview in DOME and the final MP4 file you export.
- **How to verify:** Built automatically into `npm run dev` / packaged builds (listed in `package.json`).

### 2. `electron-updater`
- **Role / License:** Cross-platform desktop app updater (`MIT`, bundled in `package.json`).
- **How DOME uses it:** Quietly checks GitHub Releases for newer DOME versions (`src/main/updates.ts`) without ever downloading updates automatically until you click inside **Settings > Updates**.
- **How it improves your video:** Keeps DOME's player, checker, and skill rules up to date safely.
- **How to verify:** Open **Settings > Updates** to view your current version and update status.

### 3. `skills/dome/vendor/three-gltf.bundle.js` + `skills/dome/vendor/three.LICENSE.txt`
- **Role / License:** Offline minified bundle of `three.js` (`0.185.0`) + `GLTFLoader` (`MIT License`, full notice in `skills/dome/vendor/three.LICENSE.txt`). Built locally by `scripts/build-three-vendor.mjs` via Vite with zero external network calls (`dome-scene://scene` CSP safe) and a built-in `file://` `XMLHttpRequest` shim so Chromium offline checks (`--allow-file-access-from-files`) load `.glb` models cleanly.
- **How DOME uses it:** `render-3d.mjs --copy-vendor` (and `--glb` builds) copies both files into `<project>/vendor/` so Tier 2 `.html` 3D Scenes work offline inside both DOME and `check-scenes.mjs`.
- **How it improves your video:** Enables smooth 60 fps WebGL lighting, hinged screens, and exploded `.glb` reveals completely offline with zero CDN dependencies.
- **How to verify:** Run `node skills/dome/render-3d.mjs --probe --json` and confirm `threeVendorPath` points to `skills/dome/vendor/three-gltf.bundle.js`.

### 4. Bundled Typography (`src/renderer/styles/fonts/` — `archivo-black`, `geist`, `geist-mono`)
- **Role / License:** Offline `.woff2` web fonts licensed under the **SIL Open Font License 1.1** (`OFL-archivo-black.txt`, `OFL-geist.txt`, `OFL-geist-mono.txt`).
- **How DOME uses it:** Loaded offline in DOME's UI and Tier 1 `.json` Scene text/caption primitives (`700 <size>px Geist, system-ui, sans-serif`) without contacting Google Fonts or any remote server.
- **How it improves your video:** Gives every title card, callout, and word caption sharp, modern editorial typography that renders identically across Mac, Windows, and Linux exports.
- **How to verify:** Included directly inside `src/renderer/styles/fonts/`.

### 5. `skills/dome/vendor/cpp-3d-styles.LICENSE.txt`
- **Role / License:** `MIT License` attribution notice for studio visual patterns adapted from `petergpt/cpp-3d-styles` (curated 5-color studio palettes, WebGL specular sweep + grounded reflection staging, `Key-Direction-Before-Grade`, `Staggered Mechanism`, `Fixed-Anchor Cut`, and `Single Motion-Proof` checks).
- **How DOME uses it:** Ships directly inside `skills/dome/vendor/` (and `~/.claude/skills/dome/vendor/`) so all adapted studio finishes inside DOME's pure-skill references preserve clear upstream MIT attribution with zero C++ dependencies.
- **How it improves your video:** Documents the provenance of DOME's curated studio color palettes and Three.js reflection/lighting craft rules cleanly.
- **How to verify:** Inspect `skills/dome/vendor/cpp-3d-styles.LICENSE.txt`.

---

## C. Every File in `skills/dome/`

This is the complete inventory of every file inside `skills/dome/` (copied to `~/.claude/skills/dome` when you install the skill):

1. **`SKILL.md`** — *Core Director Manual (Markdown).*
   - **How DOME uses it:** The entry playbook your AI agent reads first to connect (`session.json` + `.dome/agent.json`), choose aspect ratio/style, stay inside `<= 2` Tier 2 slots, follow the strictly closed Tier 1 `.json` schema, and run `check-scenes.mjs`.
   - **How it improves your video:** Keeps the whole Project deterministic, fast, and aligned with DOME's exporter.
2. **`critic.md`** — *Read-Only Video Critic Playbook (Markdown).*
   - **How DOME uses it:** Instructs your agent how to audit an existing Project without modifying files—rendering start/mid/end stills outside the Project, measuring caption reading speed (CPS), checking Whisper timing sync, applying the 7 Anti-Slop Craft Laws + `[3D Taste & Legibility]` + `[Fixed-Anchor Cut Test]` + `[Single Motion-Proof & Key-Light Check]`, and delivering a Top 3–5 punch list plus up to 1–2 optional **"Beyond What's Installed"** `Major` upgrade ideas (`find-skills`, `dome-voiceover`, free external CLIs, or standalone 3D/C++/WebGL pre-renders) strictly gated on your approval.
   - **How it improves your video:** Catches visual overlaps, flat pacing, ungrounded ambient-only 3D, shifting comparison anchors, bad audio balance, and forced 3D—and spots high-impact upgrades even outside already-installed tools—before you export.
3. **`fix-notes.md`** — *Pinned Notes Repair Guide (Markdown).*
   - **How DOME uses it:** Guides your agent when you pin Notes (`notes.json`) on Frames in DOME—teaching it how to read `notes/note-<n>.png`, preserve Scene filenames, verify fixes, and run `mark-done.mjs`.
   - **How it improves your video:** Turns visual pins into exact, verified Scene edits without breaking other timestamps.
4. **`capture-website.mjs`** — *Website-to-Video Capture Helper (Node `.mjs` script).*
   - **How DOME uses it:** Given `--project` and `--url`, launches headless Chrome/Edge safely (refusing CAPTCHA/login gates cleanly with `GATED_PAGE` exit `3`), saves `site-hero.png`, `site-section-1.png`/`2.png`, smooth `site-scroll.mp4`, WCAG-checked `brand.json`, untrusted summary `site-brief.json`, and `music-ambient.wav`.
   - **How it improves your video:** Lets you turn any product URL into a polished launch video with real scrolling screen capture and matched brand colors in one command.
5. **`plan-beats.mjs`** — *Beat & Whisper Phrase Planner (Node `.mjs` script).*
   - **How DOME uses it:** Reads `assets.json`, `.dome/review.json`, and Whisper `words[]` caches to compute varied Scene lengths (`2–6 s`), phrase-boundary cuts (`>= 0.15 s` pauses), and crossfade-safe caption word timings.
   - **How it improves your video:** Stops awkward mid-word cuts, flat robotic `3.0 s / 3.0 s` pacing, and captions lingering over silence.
6. **`slice-footage.mjs`** — *FFmpeg Media Prep & Audio Mixer (Node `.mjs` script).*
   - **How DOME uses it:** Runs non-destructive FFmpeg jobs inside the Project folder to trim/join VFR clips into CFR BT.709 `footage-base.mp4`, apply color looks (`--look`), reframe `16:9` to `9:16` (`--reframe blurred-glass` / `stacked-split` / `cover-crop`), extract clean voiceover (`--extract-vo`), and duck music beds (`--duck-music`).
   - **How it improves your video:** Makes raw screen recordings and talking-head footage look graded, framed, and cleanly mixed under voiceovers.
7. **`check-scenes.mjs`** — *Offline Project & Craft Checker (Node `.mjs` script).*
   - **How DOME uses it:** Validates `project.json`, Tier 1 `.json` schemas browserlessly, Tier 2 `.js`/`.mjs`/`.html` Scenes in Playwright/Chrome, audio loudness/wiring, style source gates, and `--strict-craft` `[craft:*]` anti-slop warnings, saving stills outside the Project folder.
   - **How it improves your video:** Acts as the automated quality gate so broken Scenes, missing assets, blank frames, and low contrast never reach final handover.
8. **`scene-frames.mjs`** — *Frame-Rounding Math Module (Node `.mjs` module).*
   - **How DOME uses it:** Shared by `check-scenes.mjs` and `plan-beats.mjs` to compute exact integer frame counts (`frameCount`, `sceneLength`, `soloSceneLength`) matching DOME's viewer and exporter to the frame.
   - **How it improves your video:** Eliminates one-frame rounding mismatches across crossfades and solo Scene minimums (`>= 2 s`).
9. **`mark-done.mjs`** — *Atomic Note Completion Script (Node `.mjs` script).*
   - **How DOME uses it:** Updates only `"done": true` for fixed Note numbers in `notes.json` using temp-file + retry-rename matching DOME's own atomic writer (`writeAtomic`).
   - **How it improves your video:** Turns your pinned Notes into live checkmarks in DOME without overwriting concurrent edits.
10. **`render-3d.mjs`** — *Standalone 3D Asset & Cutout Helper (Node `.mjs` script).*
    - **How DOME uses it:** Probes `sculta` availability (`--probe`), copies `vendor/three-gltf.bundle.js` offline (`--copy-vendor`), runs `sculta lint --json` + `--strict --scene` builds to `.glb`, `.svg` blueprints, and transparent RGBA `.png` cutouts (`--cutout` / `--views`), and optimizes heavy meshes (`--optimize-mesh --decimate --mat`).
    - **How it improves your video:** Delivers watertight 3D models, exploded views, and transparent 3D angle cutouts when earned—and gracefully falls back when `sculta` isn't installed.
11. **`manage-style.mjs`** — *Adaptive Playbook & Lesson CLI (Node `.mjs` script).*
    - **How DOME uses it:** Reads and verifies per-Project `.dome/plan.json` pins against versioned style playbooks in `~/.dome/playbooks/<id>@<semver>.md`, locks older Projects (`C3`) until you confirm `--upgrade`, logs repeatable improvements from trusted local Projects into `~/.dome/lessons/pending/` (quarantining external/untrusted Projects and secrets), and gates offline multi-CLI evaluation and `--approved` playbook promotion.
    - **How it improves your video:** Lets DOME remember your preferred look, pacing, and caption taste across new videos without silently altering older Projects or weakening safety guardrails.
12. **`dome-video-stand-in.js`** — *Offline `domeVideo` Check Stand-In (Browser JS).*
    - **How DOME uses it:** Injected automatically by `check-scenes.mjs` during headless still checks so Tier 2 Scenes using `/dome-video.js` seek `<video>` deterministically outside DOME's main player.
    - **How it improves your video:** Ensures video-textured Tier 2 Scenes (`openVideo` / `domeVideo`) pass full visual still checks before opening DOME.
13. **`starter-2d.html`** — *Minimal ADR 0001 2D Canvas Starter (HTML).*
    - **How DOME uses it:** Clean reference template showing `window.TOTAL`, `window.ready`, `?t=`/`?scale=` handling, and deterministic `window.renderAt(t)` for standalone `.html` Scenes.
    - **How it improves your video:** Guarantees custom HTML Scenes render identically at preview and export scale.
14. **`references/director-anatomy.md`** — *Editorial Mini-Bible & 7 Craft Laws (Markdown).*
    - **How DOME uses it:** Read before Scene 1 to lock palette (`>= 3.0` WCAG contrast, including 5 `cpp-3d-styles`-adapted `Curated 5-Color Studio Palettes`), single `caption.preset`, type scale, 8-part story arc (`Fixed-Anchor Cut` for comparisons), and the 7 Anti-Slop Craft Laws (`Phrase-Boundary Cut`, `Single-Focal-Text`, `Adjacency Anti-Clone`, `Tight Caption Lifecycle`, `Visual Breathing Quota`, `Hero-Only Tier 2`, `Anti-Metronome & Dynamic Mix`).
    - **How it improves your video:** Gives every video editorial rhythm, cohesive studio contrast, steady comparison anchors, clean negative space (`>= 25%`), and zero sloppy template repetition.
15. **`references/recipes-product-demo.md`** — *Product, UI & Website Launch Recipes (Markdown).*
    - **How DOME uses it:** Provides 5 concrete structures (`SaaS / Product Launch`, `Before vs. After Breakdown`, `Step-by-Step Walkthrough`, `Changelog / What's New Drop`, and `Website URL -> Product Launch Video`) with composition layouts and 3-point Critic Checklists.
    - **How it improves your video:** Keeps product UI readable and well-paced instead of cramped screen dumps.
16. **`references/recipes-social-voice.md`** — *Talking-Head, Reframe & Voice Recipes (Markdown).*
    - **How DOME uses it:** Provides 4 structures (`Founder Talking-Head + B-Roll`, `16:9 -> 9:16 Smart Vertical Reframe`, `Podcast / Voice Quote & Kinetic Manifesto`, and `Milestone / Victory Stat Card`) tuned for `9:16` safe zones (`x 90..890, y 260..1420`).
    - **How it improves your video:** Keeps captions, callouts, and faces clear of social-app buttons while cutting smoothly on voice beats.
17. **`references/tier2-hero-patterns.md`** — *Tier 2 Hero Code Recipes (Markdown).*
    - **How DOME uses it:** Copy-ready templates for the rare `<= 2` Tier 2 slots (`Animated Counter`, `Before/After Diagonal Wipe`, `three.js` `3D Tilted Browser Card`, `Waveform Visualizer`, and `cpp-3d-styles`-adapted `Studio Specular Sweep & Grounded Reflection` WebGL pattern + `Single Motion-Proof Check` across `>= 3` `--at=` timestamps).
    - **How it improves your video:** Concentrates custom code strictly on high-impact hero moments that earn extra motion polish and physically grounded specular highlights.
18. **`references/sculta-3d-recipes.md`** — *3D Taste Gate & Studio 3D Recipes (Markdown).*
    - **How DOME uses it:** Read only when `.glb`/`.stl`/`.obj` files or hardware/3D briefs appear; enforces the `"Earn Your 3D"` gate (0% 3D on talking-head cuts, flat `16:9` `PlaneGeometry` for crisp UI screens, no humans/faces), `Key-Direction-Before-Grade` + `Staggered Mechanism` staging rules (`cpp-3d-styles`-adapted), and gives 5 studio recipes (`Tier 1 Cutouts`, `Hinged Device + Live Video`, `Exploded-View Hardware`, `SVG Blueprint -> Solid 3D Wipe`, and `Mesh Optimization & X-Ray Cutaways`).
    - **How it improves your video:** Adds genuine 3D hardware depth, sculpted rim/key lighting, and staggered mechanical timing only where it helps comprehension, with graceful fallback if `sculta` is absent.
19. **`references/adaptive-style.md`** — *Adaptive Style, Pinning & Budget Guide (Markdown).*
    - **How DOME uses it:** Explains the optional 4-question taste intake (`--init-playbook`), `.dome/plan.json` pinning (`C3`), external-Project quarantine, the `Yes / Skip / Never` 1-line ask flow after handover, offline evaluation/promotion (`WHAT WOULD MAKE VIDEOS WORSE INSTEAD OF BETTER?`), and `ADR 0010` lane budget caps (`Fast <= $0.50`, `Standard <= $1.50`, `Deep R&D <= $4.00`).
    - **How it improves your video:** Aligns future videos with your personal style preferences safely while keeping costs, timelines, and older Project exports completely predictable.
20. **`vendor/three-gltf.bundle.js`** — *Vendored Offline Three.js + GLTFLoader IIFE (JS).*
    - **How DOME uses it:** Copied into `<project>/vendor/` by `render-3d.mjs` so Tier 2 `.html` Scenes load `window.THREE` and `THREE.GLTFLoader` completely offline (over both `dome-scene://` and `file://`).
    - **How it improves your video:** Makes 3D `.glb` product animations work reliably without internet access or CSP violations.
21. **`vendor/three.LICENSE.txt`** — *Three.js License Notice (`MIT`, Text).*
    - **How DOME uses it:** Copied alongside `three-gltf.bundle.js` into `<project>/vendor/` so every Project preserves proper MIT attribution.
    - **How it improves your video:** Keeps exported and shared Projects legally clean and self-contained.
22. **`vendor/cpp-3d-styles.LICENSE.txt`** — *`cpp-3d-styles` Attribution Notice (`MIT License`, Text).*
    - **How DOME uses it:** Preserves `MIT License` attribution (`petergpt/cpp-3d-styles`) alongside `skills/dome/` for the adapted 5-color studio palettes, WebGL specular/reflection staging, `Key-Direction-Before-Grade` / `Staggered Mechanism` rules, and `Fixed-Anchor Cut` / `Single Motion-Proof` critic checks.
    - **How it improves your video:** Documents clean MIT provenance for DOME's studio palettes and WebGL lighting/motion craft rules with zero C++ runtime requirements.
