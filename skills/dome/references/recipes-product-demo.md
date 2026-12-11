# Product & UI Demo Recipes (Automated Director)

Pick the single recipe matching the brief and media in `assets.json`. Keep **~80–85%+ of Scenes Tier 1 `.json`** and cap Tier 2 `.js`/`.mjs`/`.html` at **`<= 2` Scenes total**.

---

## 1. SaaS / Product Launch

- **Format & `project.style`:** `"style": "screen-share-promo"` (`16:9` `1920 x 1080` default for desktop UI, or `9:16` `1080 x 1920` with safe zone ON for mobile feeds; `30` or `60 fps`). Requires `>= 1` wired video asset (`style_source_gate`).
- **Tier 1 / Tier 2 Budget:** 4–6 varied-duration Scenes (`2.2–4.8 s`):
  - **Tier 1 `.json` (3–4 Scenes):** Scene 1 Hook card (`callout` + `dashboard-card.png` + `slide-snap`), Feature focus Scenes (`image` + `trimStart` + `punch-in` + non-overlapping `callout`), Final CTA payoff (`spring-scale`).
  - **Tier 2 (`<= 2` slots):** Optional `3D Tilted Browser Card` (`.html` opener) + interactive `openVideo` walkthrough zoom (`.mjs`).
- **Pre-build Pipeline (`slice-footage.mjs` & `plan-beats.mjs`):**
  ```sh
  node <this skill folder>/slice-footage.mjs --project <dir> --spec <spec.json> --look crisp-ui [--reframe blurred-glass] [--extract-vo] [--duck-music] --out footage-base.mp4
  node <this skill folder>/plan-beats.mjs --project <dir>
  ```
- **Tier 1 Composition Pattern (`1920 x 1080`, zero box overlap):**
  - Left column (`x: 110, y: 180, w: 620`): `callout` badge + short takeaway (`<= 6` words).
  - Right stage (`x: 780, y: 140, w: 1030, h: 640`): UI video/image with `punch-in` (`zoom: 1.25`, `focusX: 0.62`, `focusY: 0.38`).
  - Bottom center (`x: 240, y: 840, w: 1440`): single `caption` (`highlight` preset) aligned to Whisper `words[]`.
- **Critic Checklist (SaaS / Product Launch):**
  1. Does Scene 1 hook with real UI proof or crisp outcome by `t = 0.5 s` (zero empty dark intro)?
  2. Do `callout` cards sit in outer margins (`>= 40 px` gap) without masking the active UI target under `punch-in`?
  3. Are VFR screen captures normalized to CFR BT.709 via `slice-footage.mjs` and music ducked cleanly (`--duck-music`)?

---

## 2. Before vs. After Breakdown

- **Format & `project.style`:** `"style": "screen-share-promo"` when comparing video clips (omit `style` if still-image-only comparison). `16:9` or `9:16` (`30 fps`).
- **Tier 1 / Tier 2 Budget:** 3–5 Scenes (`2.4–4.2 s`):
  - **Tier 1 `.json` (2–4 Scenes):** Pain/Before Scene (`slide-snap` `left`), Root-cause callout + After state (`[from, to]` sub-cut at midpoint), Metric Proof & CTA.
  - **Tier 2 (`<= 1` slot):** `Before/After Diagonal Wipe` (`.mjs` from `tier2-hero-patterns.md`) revealing aligned Before and After captures across one diagonal sweep.
- **Pre-build Pipeline:**
  Use `slice-footage.mjs --project <dir> --spec <spec.json> --look clean` so Before and After recordings share exact resolution, frame rate, and color gamut before wipe/comparison; add `--duck-music` when pairing VO with music.
- **Critic Checklist (Before vs. After Breakdown):**
  1. Do Before and After states occupy distinct compositions (`Adjacency Anti-Clone`) with unambiguous `BEFORE` / `AFTER` badges (`>= 3.0` contrast)?
  2. Are Before and After images/videos framed at matching scale so the Diagonal Wipe reveals a true alignment delta?
  3. Does every Scene honor `soloSceneLength >= 2.0 s` across symmetric crossfades and cut at phrase boundaries (`plan-beats.mjs`)?

---

## 3. Step-by-Step Walkthrough

- **Format & `project.style`:** `"style": "screen-share-promo"`, typically `16:9` `1920 x 1080` (use `--reframe` for `9:16`).
- **Tier 1 / Tier 2 Budget:** 4–7 Scenes (`2.4–5.0 s`):
  - **Tier 1 `.json` (majority):** Step-numbered Scenes (`01`, `02`, `03` via `callout.props.badge` + `image` with `trimStart` + intra-scene `[from, to]` sub-cuts swapping focus coords), alternating `callout` side left/right between adjacent steps (`Adjacency Anti-Clone`).
  - **Tier 2 (`<= 1` slot):** One continuous multi-step screen zoom `.mjs` Scene (`init.openVideo(...)`) if a single uninterrupted workflow requires dynamic cursor framing.
- **Pre-build Pipeline:**
  Run `slice-footage.mjs` with `--spec` to extract key workflow moments from long recordings into `footage-base.mp4` (or per-step clips), `--extract-vo` if narrator audio lives inside the screen recording, and `--duck-music` + `plan-beats.mjs` to lock step cuts to spoken clauses.
- **Critic Checklist (Step-by-Step Walkthrough):**
  1. Does every `image` with `trimStart` satisfy `asset.duration >= trimStart + (to - from)` with zero `asset_too_short` errors?
  2. Do consecutive step Scenes alternate layout anchor (`left` -> `right` -> `full-frame`) and avoid repeating spoken narration verbatim in `callout.title` (`Single-Focal-Text`)?
  3. Is caption pace `<= 18 CPS` so viewers can track both UI action and text cleanly?

---

## 4. Changelog / What's New Drop

- **Format & `project.style`:** `"style": "screen-share-promo"` (when feature video clips exist) OR `"style": "kinetic-typography"` (for bold audio + typographic release notes — **never** include `footage` or any `video` asset with `kinetic-typography` or `style_source_gate` fails). `16:9`, `9:16`, or `1:1`.
- **Tier 1 / Tier 2 Budget:** 4–6 punchy, varied-length Scenes (`2.1–3.8 s` Anti-Metronome):
  - **Tier 1 `.json` (3–5 Scenes):** Version badge `callout` (`spring-scale`), rapid `[from, to]` release feature reveals, unified `kinetic-stack` or `keyword-emphasis` captions.
  - **Tier 2 (`<= 2` slots):** `Animated Counter` (e.g. `3.4x Faster`) and/or `3D Tilted Browser Card` showcasing the hero release screenshot.
- **Pre-build Pipeline:**
  Run `plan-beats.mjs --project <dir>` for tight rhythmic beat splits; if video demos are present (`screen-share-promo`), run `slice-footage.mjs --look crisp-ui --duck-music`.
- **Critic Checklist (Changelog / What's New Drop):**
  1. Does `project.json` satisfy `style_source_gate` cleanly (`kinetic-typography` has `0` wired video/`footage`; `screen-share-promo` has `>= 1` wired video)?
  2. Do Scene durations vary intentionally (`2.2 s / 3.4 s / 2.5 s`) instead of uniform metronome blocks?
  3. Do all Scenes share one `caption.preset`, one locked palette (`>= 3.0` contrast), and zero frozen silent captions?
