# Automated Director Anatomy & 7 Anti-Slop Craft Laws

Read this guide before planning Scene 1, alongside **one** matching recipe guide (`recipes-product-demo.md` or `recipes-social-voice.md`).

## Editorial Mini-Bible (Lock Before Scene 1)

Lock these four decisions from `.dome/review.json` (`Locked`), `brand.json`, or folder media before authoring any Scene:

1. **Palette & WCAG contrast:** Pick 1 canvas background (`bg`), 1 primary ink (`color`), and 1 accent (`accent`). Keep text and `callout`/`caption` `color` vs opaque `bg` contrast `>= 3.0` (`low_contrast` fails closed below `3.0`; aim for `>= 4.5` on body copy). Default dark slate (`#0f172a` / `#f8fafc` / `#38bdf8`) or warm charcoal (`#12100e` / `#f4efe6` / `#f0a726`) when no brand palette exists.
2. **Single `caption.preset`:** Lock exactly one `caption.preset` (`pop`, `highlight`, `karaoke`, `kinetic-stack`, `keyword-emphasis`, or `editorial`) across the entire Project (`mixed_caption_presets` fails closed).
3. **Locked look & type scale:** Pick one typographic scale per format and hold it steady across Scenes:
   - `9:16` (`1080 x 1920`, safe zone `x 90..890, y 260..1420`): Hero `68–84px`, Section title `48–56px`, Caption `44–52px`, Badge/eyebrow `24–32px`.
   - `16:9` (`1920 x 1080`): Hero `72–96px`, Card title `36–44px`, Caption `44–50px`, Badge/eyebrow `24–30px`.
   - `1:1` (`1080 x 1080`): Hero `64–78px`, Card title `36–44px`, Caption `42–48px`, Badge/eyebrow `22–28px`.
4. **Motion discipline:** At most 1 non-`pop` entrance (`slide-snap` or `spring-scale`) per Scene (`excess_motion_clutter`). Keep `pop` subtle for secondary elements.

### Curated 5-Color Studio Palettes

When no `brand.json` exists, pick one studio palette below (adapted from MIT `cpp-3d-styles`; pre-verified `>= 3.0` WCAG contrast across both `bg` and `surface`):

| Palette | `bg` | `surface` | `color` | `accent` | Secondary / Rim |
|---|---|---|---|---|---|
| **Dark Enamel & Brass** | `#12161c` | `#1e293b` | `#f4efe6` | `#dfa84b` | `rim #64748b` |
| **Rain-Noir Cinema (#503)** | `#161a1b` | `#2f545d` | `#f2ead8` | `#e0b86b` | `warm #c95b3c` |
| **Architectural Slate & Paper (#600)** | `#232b30` | `#516169` | `#f0f2f2` | `#7fd1ae` | `paper #e4e6e6` |
| **Split-Gel Studio (#590)** | `#120b20` | `#261a3d` | `#f8f5ff` | `#ff6b8b` | `coolKey #5b8def` |
| **Warm Print Poster (#580)** | `#1f1713` | `#362822` | `#faf0df` | `#fd6316` | `sand #f0deb1` |

---

## Part-by-Part Menu (8 Video Parts)

1. **Hook (Scene 1, `2.0–3.2 s`)**
   Lead immediately with the sharpest outcome, UI proof, or spoken hook. Avoid blank intro fades (`blank_frame`). Pair 1 crisp `callout` or short headline (`<= 6` words) with `slide-snap` or `punch-in` (`1.15–1.30x`).
2. **Setup/Problem (`2.4–4.0 s`)**
   Name the friction in 1 short phrase (`4–6` words max) using a contrasting frame layout from Scene 1 (e.g., split card, `callout` top-left + visual below).
3. **Body/Demo (`2.5–5.5 s`)**
   Show real screen capture or A-roll/B-roll. Use Tier 1 `image` with `trimStart` + `punch-in` (`zoom` `1.15–1.35`, `focusX`/`focusY`) and intra-scene `[from, to]` sub-cuts every `1.5–2.2 s` to step focus without adding extra Scenes.
4. **Proof/Comparison (`2.4–4.5 s`)**
   Anchor claims with concrete numbers, side-by-side before/after, or visual payoff. Spend a Tier 2 slot (`tier2-hero-patterns.md`) here only if `Animated Counter` or `Before/After Diagonal Wipe` genuinely elevates the beat.
   - **`Fixed-Anchor Cut`:** When cutting between before/after states, metric changes, or sequential explanations, hold one shared visual anchor (card frame, divider axis, or baseline) at the exact same `(x, y)` coordinates across the cut so the viewer perceives what changed without re-hunting the frame.
5. **Transitions & Rhythm**
   Run `node <this skill folder>/plan-beats.mjs --project <project folder>` first to compute phrase-boundary cut points and crossfade-safe `words[]`. Keep every Scene in `2–6 s` (`60–180 F` @ 30 fps; `120–360 F` @ 60 fps) and `soloSceneLength >= 2.0 s` across symmetric `{ "kind": "crossfade", "duration": 0.2..0.5 }` joins.
6. **Caption & Typography**
   Feed `caption.words[]` directly from `.dome-cache/whisper/<sha256>.json` (or `plan-beats.mjs`). Keep phrases short (`2–5` words per phrase, `<= 15–18 CPS`). On `9:16` with safe zone on, place captions around `y 1120..1360`, `x 90..890` (`w <= 800`), clear of `y > 1420` platform chrome.
7. **Color Looks & Dynamic Audio**
   When raw clips need grading, aspect reframing, VO cleanup, or music ducking, run `slice-footage.mjs` non-destructively before authoring Scenes:
   - `--look <preset>`: apply consistent BT.709 color/contrast finish across clips.
   - `--reframe <mode>`: smart `16:9 -> 9:16` framing (`blurred-glass` or `stacked-split`).
   - `--extract-vo`: extract clean voiceover track named with `vo-` so `assets.json` classifies `role: 'voiceover'`.
   - `--duck-music`: duck background music cleanly under voiceover (`volume ~0.15–0.28` vs VO `1.0`; never silent `<= -60 dB`).
8. **Payoff & CTA (Final Scene, `2.2–4.0 s`)**
   Deliver one clear takeaway + action `callout` (`spring-scale`), keeping the final state legible on `(frameCount - 1) / fps`.

---

## The 7 Anti-Slop Craft Laws

1. **`Phrase-Boundary Cut`:** Never cut between Scenes mid-word or mid-clause. Snap cuts to Whisper pauses (`>= 0.15 s`) via `plan-beats.mjs`, and keep spoken `words[]` clear of crossfade overlap tails so words never clip across Scene boundaries.
2. **`Single-Focal-Text`:** Never duplicate the active `caption` text in a static `text` headline or `callout.title` (`double-text` collision), and never allow `text`, `callout`, and `caption` boxes to overlap. Max 2 text zones visible at once.
3. **`Adjacency Anti-Clone`:** Never stamp identical layouts (`clone-stamp`) across two consecutive Scenes. Alternate compositions: Full-Frame Hero -> Top-Card/Bottom-Visual -> Split/PiP -> Punch-In Detail -> Centered CTA.
4. **`Tight Caption Lifecycle`:** Keep caption boxes `<= 2` lines, reading speed `<= 18 CPS`, and `[from, to]` / `[start, end]` bound tightly to speech so captions never sit frozen over `> 0.8 s` of silence.
5. **`Visual Breathing Quota`:** Preserve `>= 25%` unobstructed negative space per frame and refresh stagnant shots every `1.5–2.5 s` via `[from, to]` sub-cuts, `punch-in`, or B-roll cutaways (`trimStart`).
6. **`Hero-Only Tier 2`:** Respect the hard `<= 2` Tier 2 cap (`tier2_limit_exceeded`). Never spend a `.js`/`.mjs`/`.html` slot on a static card or caption box that Tier 1 `.json` renders cleanly.
7. **`Anti-Metronome & Dynamic Mix`:** Vary Scene durations intentionally (`2.3 s`, `3.6 s`, `2.8 s`, `4.2 s`) to match narrative cadence instead of flat `3.0, 3.0, 3.0` metronome blocks; duck music under speech (`--duck-music`) and mark Tier 2 motion peaks in `EVENTS`.
