# 0009 Capture RGBA overlays in-page and composite in ffmpeg

The overlay layer (captions, shapes, stickers) is captured in-page as RGBA frames and
composited over the footage by ffmpeg in the same filtergraph that builds the base.
mediabunny keeps doing the final opaque H.264/AAC mux (ADR 0002).

## Context

Step 0 measured two very different capture costs for the same 300-frame render:

- CDP `page.screenshot` of a full 1080x1920 canvas: ~109 ms median, ~159 ms when the
  PNG is written to disk. Clipping the rect changed nothing (109 ms both, n=60), so the
  cost is CDP round-trip and readback, not pixels. 300 frames = ~51 s.
- In-page `renderAt` -> `new VideoFrame(canvas)` -> `copyTo`: median 3.2 ms/frame,
  p95 10.2 ms, format **BGRA**, alpha present at frame level. That is ~34x cheaper.
  (Measured by @hermes in the Step 0 ticket. The in-page `VideoFrame` wrap is the shape
  `export-video.ts` already uses for opaque exports; the `copyTo` transport these
  numbers price is new — the existing path reads frames without it, per the note below.)

The reason capture can't stay a screenshot problem: the geometry knob makes the
capture cost scale with frame count. A 5 s scene at 30 fps is 150 frames; serial CDP
capture of that is 17-24 s, which is why exit-criterion-2 previews must not be
full-timeline batches.

The one thing that ruled out the obvious shortcut: **mediabunny cannot carry alpha
into MP4.** Its `VideoSource` config only keeps transparency for output configs that
support it, and names WebM with VP9 as that case. MP4 is a container without an alpha
track, so an alpha intermediate has to be composited before the final H.264 encode —
which the hybrid architecture already does, with ffmpeg as the compositor.

The existing mediabunny path is a different mechanism, and does not need any of this:
`export-video.ts` hands a `VideoFrame` straight to a `VideoSampleSource`, which reads
the canvas format itself — no `copyTo`, no pix_fmt. The pipe is new code with its own
format contract.

The hybrid path itself is measured, not assumed: `spike/step0/spike-hybrid.mjs`
(`3cb7591`) produces 300 frames at exactly 10.000000 s with ffmpeg owning the base,
Chromium emitting only transparent RGBA frames, and one `overlay` filtergraph.
1.53 s to encode 1080, 1.24 s for the 540 proxy, 39.73 dB PSNR between them.

## Decision

1. The overlay layer is rendered in-page and captured as RGBA frames via
   `VideoFrame` + `copyTo` (BGRA). No CDP screenshots in the production path.
2. Frames reach ffmpeg as a raw pipe (`-f rawvideo -pix_fmt <fmt>`). The layout is
   **not a constant**: `VideoFrame.format` reports BGRA on macOS/Windows but
   frequently RGBA on Linux and software renderers, and `copyTo` follows it.
   Read `frame.format`, map BGRA→`bgra` and RGBA→`rgba`, and fail loud on
   anything else. A hard-coded `bgra` silently swaps R and B on Linux CI.
3. ffmpeg composites base and overlays in one filtergraph, same as the spike:
   scale/pad the base, `overlay` the RGBA layer, then encode once. The preview proxy
   runs the identical graph at 540p, so preview and export can't drift.
4. When a Scene has no overlay, the existing mediabunny/avc path (ADR 0002) is
   unchanged. Two exporters for two cases, not one exporter with a mode flag.

Considered and rejected:

- **CDP screenshots.** 34-150x the capture cost, and the cost is fixed overhead, so
  no cropping trick recovers it.
- **VP9/WebM alpha intermediate via mediabunny** (`alpha: 'keep'`). It is the only
  mediabunny output that keeps transparency, so it means encoding twice (WebM, then
  ffmpeg decode) to land on MP4. The raw pipe avoids the second encode and keeps one
  graph.
- **Compositing in the renderer** with a second canvas/ffmpeg.wasm. Pulls ffmpeg into
  the renderer, which ADR 0002 deliberately keeps out.

## Consequences

- Capture for the 300-frame spike is ~1.0 s instead of ~51 s; a 60 s promo is ~5.8 s
  of capture, and ffmpeg's share is ~9.2 s extrapolated from the measured 1.53 s/300 f.
  That puts the full cycle near 15 s against the ~120 s exit-criterion-5 budget.
- The geometry knob at the review gate re-renders the displayed frame or a contact
  sheet of stills in-page (~ms) over the proxy. Full-timeline capture happens only
  at export. This is what makes sub-second previews real rather than aspirational.
- Waveform sync (exit criterion 4) stays **unverified**: the spike VO is
  `anullsrc` silence (volumedetect ~-91 dB), so audio plumbing is proven and audio
  sync is not. Must not be cited as ready.
- The format mapping (`frame.format` → `-pix_fmt`) is now a correctness requirement,
  not an implementation detail, and it must be exercised on a non-macOS CI runner:
  the pixel check only catches the swap if the build actually produces RGBA. It belongs
  in the code next to the pipe, not in a comment.

## Open

- Alpha survival is proven through the spike's PNG overlays, not through a rawvideo
  pipe into the shipped ffmpeg build. One probe: pipe BGRA with a known transparent
  region through the real graph and check the alpha channel survives to an intermediate.
- Non-silent audio through the graph, for exit criterion 4.

## Evidence

- `spike/step0/spike-hybrid.mjs`, `spike/step0/results-hybrid.json` (300 f, 10.000000 s,
  1.53 s export, 39.73 dB parity)
- `spike/step0/spike.mjs` — superseded, measures Chromium `<video>` seeking
- `src/renderer/export/export-video.ts` (mediabunny avc path), `draw-each-frame.ts`
- ADR 0002 (encode in renderer), ADR 0007 (video files in scenes)