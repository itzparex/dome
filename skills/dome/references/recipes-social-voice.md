# Social, Voice & Reframe Recipes (Automated Director)

Pick the single recipe matching the folder's brief and `assets.json`. On `9:16` (`1080 x 1920`) with safe zone ON, keep **every face, `callout`, `text`, logo, and `caption` inside `x 90 to 890, y 260 to 1420`**.

---

## 1. Founder Talking-Head + B-Roll

- **Format & `project.style`:** `"style": "aroll-broll-captions"` (`9:16` `1080 x 1920`, safe zone ON, `30 fps`). Source gate requires: (a) `>= 1` wired `voiceover` audio (`vo` or `voiceover` in basename without extension), (b) `>= 1` wired A-roll video (`"footage": "aroll.mp4"`), (c) `>= 2` distinct visual assets total (A-roll + `>= 1` B-roll video/still), and (d) captions/text in Scenes (`style_source_gate`).
- **Tier 1 / Tier 2 Budget:** 4–7 Scenes (`2.2–4.5 s` varied lengths):
  - **Tier 1 `.json` (majority):** Alternate transparent A-roll overlay Scenes (transparent bg over `project.footage` + `caption` at `y 1140..1360`, optional subtle top `callout` `y 270..430`) with full-canvas B-roll cutaway Scenes (`rect` bg `#12100e` + `image` B-roll clip/still + `trimStart` + `punch-in` + `caption`).
  - **Tier 2 (`<= 2` slots):** Optional speaker face punch-in `.mjs` hook (`1.2x` scale on `init.openVideo`) or bespoke hero `Animated Counter` / `Waveform Visualizer`.
- **Pre-build Pipeline:**
  ```sh
  node <this skill folder>/slice-footage.mjs --project <dir> --spec <spec.json> --look warm-film --extract-vo vo-aroll.m4a --out aroll-clean.mp4
  node <this skill folder>/slice-footage.mjs --project <dir> --duck-music <music> --vo vo-aroll.m4a --duration <sec> --out music-ducked.m4a
  node <this skill folder>/plan-beats.mjs --project <dir>
  ```
- **Critic Checklist (Founder Talking-Head + B-Roll):**
  1. Do speaker face, `callout` cards, and `caption` boxes all stay inside `x 90..890, y 260..1420` without covering the eyes/mouth or colliding?
  2. Do B-roll cutaway Scenes cover the frame cleanly (`rect` + `image`) and return to transparent A-roll overlays cleanly across adjacent cuts (`Adjacency Anti-Clone`)?
  3. Are Scene boundaries snapped to Whisper pauses via `plan-beats.mjs` (`Phrase-Boundary Cut`) with `caption.words[]` drift `<= 0.15 s`?

---

## 2. 16:9 → 9:16 Smart Vertical Reframe

- **Format & `project.style`:** `"style": "screen-share-promo"` (UI/demo source) or `"style": "aroll-broll-captions"` (speaker + B-roll + VO), targeting `9:16` `1080 x 1920` with safe zone ON.
- **Two Reframe Modes (`slice-footage.mjs --reframe`):**
  - **`blurred-glass`:** Centers the full `16:9` frame horizontally (`w: 1080, h: 608` around `y 520..1128`) over a softly blurred, darkened `1080 x 1920` background derived from the same clip — zero cropped UI edges, leaving `y 260..480` for a clean top `callout` and `y 1160..1380` for `caption`.
  - **`stacked-split`:** Stacks two `16:9` crops vertically (e.g., speaker face crop in upper zone `y 260..760` + product UI/slides in lower zone `y 790..1300`) with caption band anchored at `y 1310..1410` inside safe zone.
- **Pre-build Pipeline:**
  ```sh
  node <this skill folder>/slice-footage.mjs --project <dir> --spec <spec.json> --reframe blurred-glass --look clean-tech --extract-vo vo-out.m4a --out footage-base.mp4
  node <this skill folder>/slice-footage.mjs --project <dir> --duck-music <music> --vo vo-out.m4a --duration <sec> --out music-ducked.m4a
  node <this skill folder>/plan-beats.mjs --project <dir>
  ```
  (Swap `--reframe blurred-glass` for `--reframe stacked-split` when dual camera + screen crops are needed.)
- **Critic Checklist (16:9 → 9:16 Smart Vertical Reframe):**
  1. Does `blurred-glass` or `stacked-split` keep key UI controls and speaker faces unclipped and readable at `540p` proxy scale?
  2. Are top `callout` (`y 260..480`) and bottom `caption` (`y 1160..1400`) visually separated from the reframed center viewport (`Single-Focal-Text`)?
  3. Is the reframed output CFR BT.709 `1080 x 1920` with `soloSceneLength >= 2.0 s` across every transition?

---

## 3. Podcast / Voice Quote & Kinetic Manifesto

- **Format & `project.style`:**
  - Use `"style": "kinetic-typography"` when audio + typography only (`9:16` `1080 x 1920` or `1:1` `1080 x 1080`) — **forbids** `project.footage` and any wired `video` asset (`style_source_gate`).
  - Use `"style": "aroll-broll-captions"` if podcast video + `>= 1` cutaway visual exist (`vo` audio required).
- **Tier 1 / Tier 2 Budget:** 4–6 rhythmic Scenes (`2.2–4.5 s` varied lengths):
  - **Tier 1 `.json` (majority):** Multi-interval `[from, to]` statement cards + unified `kinetic-stack`, `keyword-emphasis`, or `editorial` captions timed from Whisper `words[]`; keep contrast `>= 4.5` (`#12100e` / `#f4efe6` / `#f0a726` or `#0f172a` / `#f8fafc` / `#38bdf8`).
  - **Tier 2 (`<= 1–2` slots):** `Waveform Visualizer` (`.mjs`) synced to spoken energy envelope + optional speaker quote card.
- **Pre-build Pipeline:**
  Run `plan-beats.mjs --project <dir>` for phrase-synced beat lengths; if extracting VO from a video for `kinetic-typography`, run `slice-footage.mjs --project <dir> --spec <spec.json> --extract-vo vo-clip.wav --out temp-clip.mp4` and wire only the resulting `vo-clip.wav` in `project.json` (do NOT wire video files). When pairing with a music bed, run `slice-footage.mjs --project <dir> --duck-music <music> --vo vo-clip.wav --duration <sec> --out music-ducked.m4a`.
- **Critic Checklist (Podcast / Voice Quote & Kinetic Manifesto):**
  1. Does `project.json` pass `style_source_gate` cleanly (`kinetic-typography` has zero video/`footage`; `aroll-broll-captions` has VO + video + `>= 2` visuals)?
  2. Do stacked manifesto/caption phrases stay `<= 15–18 CPS` with `>= 25%` negative space (`Visual Breathing Quota`) and zero silent frozen captions?
  3. Does the Tier 2 `Waveform Visualizer` drive motion deterministically from `state.t` without stealing legibility from the spoken quote?

---

## 4. Milestone / Victory Stat Card

- **Format & `project.style`:** `"style": "kinetic-typography"` (audio + typography only) or `"style": "screen-share-promo"` / `"aroll-broll-captions"` (if celebrating alongside product video/A-roll). `9:16` `1080 x 1920` or `1:1` `1080 x 1080`.
- **Tier 1 / Tier 2 Budget:** 3–4 tight Scenes (`2.2–3.6 s`):
  - **Tier 1 `.json` (2–3 Scenes):** Setup hook (`callout` context), Breakdown stat rows (`[from, to]` staggered `slide-snap`), Brand CTA close (`spring-scale`).
  - **Tier 2 (`1` slot):** `Animated Counter` (`.mjs` from `tier2-hero-patterns.md`) rolling up to the milestone headline (`10,000+`, `$1M ARR`, `99.9%`) with an `EVENTS` beat hit at settle.
- **Pre-build Pipeline:**
  Run `plan-beats.mjs --project <dir>` for tight beat intervals and `slice-footage.mjs --project <dir> --duck-music <music> --vo <vo> --duration <sec> --out music-ducked.m4a` (plus `--spec <spec.json> --look clean-tech` if backing footage exists).
- **Critic Checklist (Milestone / Victory Stat Card):**
  1. Does the Tier 2 `Animated Counter` finish easing at least `0.6 s` before `duration` so the final number sits crisp on the `end` still (`(frameCount - 1) / fps`)?
  2. Are Tier 2 slots restricted to the hero counter (`<= 2` cap) while setup and CTA stay Tier 1 `.json`?
  3. Do all stat figures, units, and CTA text fit inside `x 90..890, y 260..1420` (`9:16` safe zone) at `>= 3.0` contrast?
