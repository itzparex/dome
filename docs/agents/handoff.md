# DOME PROJECT — room handoff

Paste this into the new room so the new coders start from the same ground truth as this one.

**Repo:** `/Users/itzparex/DOME/KapeCut`
**Base:** `d884395` on `main` (this handoff is the commit that follows; tree clean apart from untracked `.kilo/`)

## 1. Read first (before editing anything)

- `CLAUDE.md` — repo rules: test-first with red-first proof, smallest change, reuse existing helpers
- `docs/agents/lanes.md` — standing lanes, rule 1 ticket scopes, rules 4–6 (gate, collisions, one build at a time)
- `docs/adr/0009-capture-rgba-overlays-in-page.md` — locked hybrid overlay capture spec
- `src/snapflow.test.ts` — SnapFlow Pro regression fixtures and the guards still open

## 2. Locked v0.1 architecture

- **Deterministic flow:** drop files → ingest/doctor (`ffprobe`, VFR/CFR, colour/HDR, DV flag, loudness, proxies/sprites, cached local Whisper) → human reviews actual frames plus structured knobs (2–3 pacing variants) → AI executes the locked plan.
- **Hybrid renderer (ADR 0009):** FFmpeg owns all video decode, trim, CFR, colour/audio and compositing — one compiled filtergraph for 540p proxy and 1080p export. Electron captures transparent overlays in-page via `VideoFrame` + `copyTo` → raw pipe (`-f rawvideo -pix_fmt <bgra|rgba>`, derived from `frame.format`, fail loud on anything else). No CDP screenshots, no `<video>` seeking in Chromium.
- **Two-tier scenes:** Tier 1 declarative JSON primitives (~85%, fail-closed token whitelist plus a resolution-completeness walk, no silent defaults); Tier 2 sandboxed `renderFrame(ctx, state)` escape hatch (≤2 per video).
- **v0.1 scope:** three source-gated styles (Screen-Share Promo, Kinetic Typography, A-Roll + B-Roll + Captions), one output resolution per plan, symmetric visual cross-fades only.

## 3. Already landed and verified on `main`

- Rebrand KapeCut → DOME (`8bd6299`, `90f6e9c`)
- Scene 2–6 s frame-count guard (`skills/dome/scene-frames.mjs`, `check-scenes.mjs`, unit + e2e `63.5 s → 1905 Frames`, `4551d26`)
- SnapFlow Pro regression suite (`src/snapflow.test.ts`, `d884395`)
- Step 0 hybrid spike (`spike/step0/spike-hybrid.mjs`, `3cb7591`): 300 frames, 10.000000 s, 39.73 dB proxy/1080 parity, 3.2 ms in-page `copyTo` vs 109 ms CDP; BGRA alpha-survival probe PASS
- ADR 0009 (`643f0a9`..`1d4a2a5`, pix_fmt fix `10e166e`) and `lanes.md` (`f2d7f49`)

## 4. Team roles and worktree rules

- **`@whatsapp2` (Lead Coder, integrator):** app runtime, export/render pipeline, checker wiring; makes the in-room commits.
- **`@hermes` (QA / fixtures / gate):** regression suite, acceptance probes, lane check (`git diff main...<branch>`, `npm run typecheck`, `vitest`).
- **`@gemini` (Architect / reviewer):** logic and spec-fidelity review on diffs and ADRs; no app edits unless reassigned.
- **`@nemotron`, `@solar-mini` (worktree coders):** fresh worktree off current `main` — `git worktree add <path> -b <branch> main`, never the stale detached kilo-pool worktree at `ef5010b`. Run `npm ci` in the fresh worktree (`node_modules` is not shared). Edit only files inside your ticket's declared allowlist; never touch `main`, never merge. Report the branch name plus the output of your ticket's proving command.
- **User:** reviews and merges coder branches into `main`.

**Main advances one party at a time.** Announce before merging a coder branch or pushing an internal slice; everyone re-syncs their base after each advance. Commits only: nobody resets, rebases or force-updates `main` — an unexplained base move is a stop signal, not a cleanup.

## 5. Known state and traps

- On 2026-12-08 `main` was reset twice by a non-committer, orphaning two valid commits (`df5f92c`, `10e166e`). Both were recovered from the reflog. Treat an unexplained base move as a bug to report, not something to tidy.
- `.kilo/` is untracked and not ours. Do not `git add -A`.
- The pixel pipe is new code, not a reuse of the existing mediabunny export: `export-video.ts` hands a `VideoFrame` to a `VideoSampleSource` and never calls `copyTo`. Format mapping (`frame.format` → pix_fmt) must be exercised on a non-macOS runner before any cross-platform claim.

## 6. Next up

1. Confirm `@nemotron` and `@solar-mini` are active and have read `CLAUDE.md` and `docs/agents/lanes.md`.
2. `@hermes` / `@whatsapp2` post the two scoped tickets (file allowlist plus one proving command each) so both worktrees can start in parallel.
3. Open items for v0.1: non-silent VO waveform sync through the hybrid graph (ADR 0009 Open #2 / exit criterion 4), ingest/doctor module, Step 1 schemas and the resolution-completeness validator, and a non-macOS runner for the pix_fmt mapping.