# DOME User-POV Feature Map

Maps DOME's 8 user-facing workflows to their runtime modules, fast Vitest unit suites, targeted Playwright Electron E2E specs, and visual shot states in `scripts/shot-states.mjs`.

## Execution Rules

- **Vitest (fast unit / property tests):** Run targeted files with `npx vitest run <file1> <file2> ...`, or the full suite with `npm test` (`vitest run --dir src`). Never interleave parallel full builds/test runs (`docs/agents/lanes.md` Rule 6).
- **Playwright E2E (serial via `dome-e2e.lock`):** `npm run e2e` builds and runs `src/e2e/*.e2e.ts`. Targeted specs run via `npx playwright test src/e2e/<spec>.e2e.ts` (note `docs/agents/e2e.md`: filter by exact file path so worktree names do not match multiple specs). `scripts/ready-env.mjs` acquires `dome-e2e.lock` in the shared git common dir so only **one** E2E or shot run executes at a time across worktrees; a second run queues automatically until the holder exits or its PID dies (`src/e2e/ready-env-lock.test.ts`).
- **Visual Shot States:** `npm run shot:states -- [outDir]` executes `scripts/shot-states.mjs` (also serialized by `dome-e2e.lock`) against a copy of `examples/three-scenes` plus isolated Setup/Guide/Set-Up launches.

---

## 1. Setup & Environment Checks

**User POV:** On launch, DOME gates the editor behind the Setup dialog until `ffmpeg` (`>= 4.4`), `ffprobe`, at least one supported AI CLI (`claude`, `codex`, `opencode`, `agy`, `grok`, `cursor-agent`), and Chromium/Chrome/Edge are detected. Users can run one-click installers, copy a setup prompt, optionally install/update `~/.claude/skills/dome`, download the local Whisper binary/model, or open the first-launch Guide and Settings.

- **Primary Source Files:**
  - `src/main/setup-checks.ts` (`AGENTS`, `runChecks`, `mediaChecks`, `allPass`, `hashFolder`, `skillState`, `installSkill`, `refreshPath`, `withInstallDirs`)
  - `src/main/terminal.ts` (`runInstall`, `terminalArgv`)
  - `src/main/whisper/whisper-setup.ts`, `src/main/whisper/whisper-ipc.ts`, `src/main/whisper/whisper.ts`, `src/main/whisper/word-timing.ts`
  - `src/main/index.ts` (Setup gate `passed` flag, `tools*` and `whisper:*` IPC handlers)
  - `src/renderer/setup/setup.ts`, `src/renderer/setup/setup-ui.ts` (`wireSetup`, `setupRows`, `passes`, `setupPrompt`)
  - `src/renderer/guide/guide-ui.ts`, `src/renderer/settings/settings-ui.ts`
- **Fast Vitest Unit Tests:**
  - `npx vitest run src/main/setup-checks.test.ts src/renderer/setup/setup.test.ts src/main/terminal.test.ts src/main/whisper/whisper-setup.test.ts src/main/whisper/whisper-ipc.test.ts src/main/whisper/whisper.test.ts src/main/whisper/word-timing.test.ts`
- **Targeted Playwright E2E Specs (`dome-e2e.lock` single-instance):**
  - `npx playwright test src/e2e/setup.e2e.ts`
  - `npx playwright test src/e2e/whisper-setup.e2e.ts`
  - `npx playwright test src/e2e/guide.e2e.ts`
  - `npx playwright test src/e2e/settings.e2e.ts`
- **Visual States (`scripts/shot-states.mjs`):**
  - `setup-window.png`, `setup-window-pass.png`, `setup-window-prompt.png`, `setup-window-prompt-copied.png`, `setup-window-stale.png`, `setup-window-mac.png`, `guide.png`, `guide-min.png`, `empty-editor.png`, `guide-light.png`, `guide-coffee.png`, `guide-glass.png`, `settings-narrow.png`, `settings-{general,setup,updates,appearance}-{dark,light,coffee,glass}.png`

---

## 2. Pre-Build Review & Auto-Presets

**User POV:** Before an agent generates `project.json` (or from an open Project's header), the user opens **Review frames & plan** to inspect sampled video contact sheets, images, and Whisper transcripts, preview 5-signal auto-selected caption/motion/framing presets and director coaching tips, tweak knobs (`style`, `aspect`, `fps`, `safeZone`, `captionY`, `captionScale`, `crossfadeSec`, `musicVolume`, preset overrides), compare pacing variants (`snappy`, `balanced`, `editorial`), and lock `.dome/review.json`.

- **Primary Source Files:**
  - `src/shared/preset-catalog.ts` (`CAPTION_PRESETS`, `ENTRANCE_PRESETS`, `FRAMING_PRESETS`, `PRESET_CATALOG`, `parseColor`, `contrastRatio`)
  - `src/shared/review-contracts.ts` (`REVIEW_STYLES`, `PACING_VARIANTS`, `REVIEW_ASPECTS`, `ReviewKnobs`, `ReviewBeat`, `LockedReviewSummary`, `PresetSelectionSummary`, `DirectorInsights`)
  - `src/shared/director-intelligence.ts` (`analyzeDirectorSignals`, `auditReviewBeatsPacing`)
  - `src/main/presets/preset-catalog.ts`, `src/main/presets/preset-selector.ts` (`selectPresetProfile`, `resolvePresetSelection`)
  - `src/main/review/review-plan.ts` (`inspectReviewGate`, `saveReviewGate`, `parseReviewSaveRequest`, `sizeForAspect`)
  - `src/main/ingest.ts` (`ingestProject`), `src/main/doctor/doctor.ts` (`inspectProject`), `src/main/doctor/media-health.ts` (`inspectFolderHealth`), `src/main/proxies/proxies.ts` (`prepareProjectMedia`)
  - `src/renderer/review/review-ui.ts` (`wireReviewGate`, `resolveClientPresetSelection`, `safeZoneRect`, `captionLayout`)
- **Fast Vitest Unit Tests:**
  - `npx vitest run src/main/presets/preset-catalog.test.ts src/main/presets/preset-selector.test.ts src/main/review/review-plan.test.ts src/renderer/review/review-ui.test.ts src/main/ingest.test.ts src/main/doctor/doctor.test.ts src/main/doctor/media-health.test.ts src/main/proxies/proxies.test.ts`
- **Targeted Playwright E2E Specs (`dome-e2e.lock` single-instance):**
  - `npx playwright test src/e2e/review-gate.e2e.ts`
  - `npx playwright test src/e2e/tier1-presets.e2e.ts`
  - `npx playwright test src/e2e/exit-c1-snapflow.e2e.ts`
- **Visual States (`scripts/shot-states.mjs`):**
  - `setup.png`, `setup-files.png` (Set-Up stage displaying `#setup-review`; open `#review-panel` canvas and knob states are covered in `src/e2e/review-gate.e2e.ts`).

---

## 3. Tier 1 Declarative Scenes

**User POV:** DOME's default (~85%+) Scene format uses declarative `.json` files (`text`, `rect`, `image`, `group`, `caption`, `callout`, plus `slide-snap`, `spring-scale`, `pop`, and `punch-in` motion presets) mounted scriptlessly on `<canvas id="c">` in a same-origin `about:blank` iframe, with export resolution locked to the single Plan size (`A11`).

- **Primary Source Files:**
  - `src/shared/preset-catalog.ts` (`CAPTION_PRESETS`, `MOTION_PRESETS`, `parseColor`, `contrastRatio`)
  - `src/shared/scene-sandbox-rules.ts` (`isTier1SceneFile`)
  - `src/renderer/scene-schema/scene-schema.ts` (`validateScene`)
  - `src/renderer/scene-schema/tier1-player.ts` (`createTier1Player`, `mountTier1Scene`)
  - `src/renderer/main.ts` (`openTier1Scene`)
  - `src/renderer/export/resolution.ts` (`hasTier1Scenes`, `planResolutions`, `assertSinglePlanResolution`)
- **Fast Vitest Unit Tests:**
  - `npx vitest run src/renderer/scene-schema/scene-schema.test.ts src/renderer/scene-schema/tier1-player.test.ts src/renderer/export/resolution.test.ts`
- **Targeted Playwright E2E Specs (`dome-e2e.lock` single-instance):**
  - `npx playwright test src/e2e/tier1-player.e2e.ts`
  - `npx playwright test src/e2e/tier1-presets.e2e.ts`
- **Visual States (`scripts/shot-states.mjs`):**
  - Stage playback and theme rendering use `default.png`, `default-light.png`, `default-coffee.png`, `default-glass.png`, and `playing.png` (note: `shot-states.mjs` runs on `examples/three-scenes` `.html` Scenes, while `.json` Scene rendering is verified by `tier1-player.e2e.ts` and `tier1-presets.e2e.ts`).

---

## 4. Tier 2 Sandboxed Escape-Hatch Scenes

**User POV:** At most `<= 2` custom code Scenes per video (`.js`/`.mjs` `renderFrame(ctx, state)` modules or `.html`/`.htm` `renderAt(t)` pages for hero motion/WebGL/3D) execute inside a cross-origin `dome-scene://scene` sandbox iframe with strict CSP, `.dome` and symlink traversal blocking, private `MessageChannel` bitmap mirroring, bridged `domeVideo` / `openVideo` decoding, and a `15 s` readiness ceiling.

- **Primary Source Files:**
  - `src/shared/scene-sandbox-rules.ts` (`SCENE_SCHEME`, `SCENE_HOST`, `SCENE_ORIGIN`, `MAX_TIER2_SCENES`, `isTier2ModuleFile`, `hasRenderFrameSource`, `findTier2LimitViolation`, `isBlockedSceneProjectPath`)
  - `src/main/scene-sandbox.ts` (`isResolvedSceneFileBlocked`, `injectSceneBootstrap`, `renderSandboxBootstrapJs`, `renderTier2RunnerHtml`)
  - `src/main/csp.ts` (`appCsp`, `sceneCsp`, `withCspHeader`)
  - `src/main/index.ts` (`serveScene` handler for `dome-scene://scene`, `will-navigate`, `setWindowOpenHandler`)
  - `src/main/file-under.ts` (`fileUnder`, `staysUnder`)
  - `src/renderer/viewer/sandbox-scene.ts` (`mountSandboxedScene`)
  - `src/renderer/viewer/scene.ts` (`openScene`, `SceneWindow`)
  - `src/renderer/video/dome-video.ts`, `src/renderer/public/dome-video.js`
- **Fast Vitest Unit Tests:**
  - `npx vitest run src/main/scene-sandbox.test.ts src/renderer/viewer/sandbox-scene.test.ts src/renderer/viewer/scene.test.ts src/main/csp.test.ts src/main/file-under.test.ts src/renderer/video/dome-video.test.ts`
- **Targeted Playwright E2E Specs (`dome-e2e.lock` single-instance):**
  - `npx playwright test src/e2e/tier2-sandbox.e2e.ts`
  - `npx playwright test src/e2e/security.e2e.ts`
  - `npx playwright test src/e2e/video.e2e.ts`
  - `npx playwright test src/e2e/starter.e2e.ts`
  - `npx playwright test src/e2e/shared-files.e2e.ts`
- **Visual States (`scripts/shot-states.mjs`):**
  - `default.png`, `broken.png` (Scene error overlay + `Copy fix prompt` when a Scene fails contract/open), `scene-error-copied.png`, `narrow.png`.

---

## 5. Timeline & Scene Layout

**User POV:** The user scrubs, plays/pauses, steps frame-by-frame, zooms (`+`/`-`/`Ctrl+wheel`), clicks Scene thumbnails, deletes Scenes (blocked on the last Scene or during Export), drops Project files/audio onto the window or Timeline, drags/nudges audio lanes with spring motion, and sees broken Scenes hold `1 s` (`BROKEN_LENGTH`) without shifting later Scenes while live file saves reload smoothly.

- **Primary Source Files:**
  - `src/renderer/viewer/project.ts` (`parseProject`, `parseTransition`, `scaleSize`, `LAST_SCENE`)
  - `src/renderer/viewer/project-time.ts` (`frameCount`, `frameAt`, `projectTime`, `timeIn`)
  - `src/renderer/viewer/scene-layout.ts` (`BROKEN_LENGTH`, `sceneLayout`)
  - `src/renderer/viewer/timeline.ts` (`rulerTicks`, `zoomed`, `follow`, `zoomAt`, `rubberband`, `unrubberband`)
  - `src/renderer/viewer/transport.ts` (`createTransport`)
  - `src/renderer/files/files-ui.ts`, `src/renderer/files/kind.ts`
  - `src/renderer/main.ts` (`wireTimeline`, `wireTransport`, `renderSceneList`, `askDelete`, `sync`, `reload`, `retime`)
  - `src/main/watch-project.ts` (`watchProject`), `src/main/project-files.ts` (`deleteScene`, `writeAudio`, `copyIn`, `listFiles`), `src/main/owned-writes.ts`
- **Fast Vitest Unit Tests:**
  - `npx vitest run src/renderer/viewer/project.test.ts src/renderer/viewer/project-time.test.ts src/renderer/viewer/scene-layout.test.ts src/renderer/viewer/timeline.test.ts src/renderer/viewer/transport.test.ts src/state-invariants.test.ts src/main/project-files.test.ts src/main/watch-project.test.ts src/renderer/files/kind.test.ts`
- **Targeted Playwright E2E Specs (`dome-e2e.lock` single-instance):**
  - `npx playwright test src/e2e/multi-scene.e2e.ts`
  - `npx playwright test src/e2e/delete-scene.e2e.ts`
  - `npx playwright test src/e2e/timeline-motion.e2e.ts`
  - `npx playwright test src/e2e/layout.e2e.ts`
  - `npx playwright test src/e2e/files.e2e.ts`
  - `npx playwright test src/e2e/open-project.e2e.ts`
  - `npx playwright test src/e2e/sample-project.e2e.ts`
- **Visual States (`scripts/shot-states.mjs`):**
  - `default.png`, `sketch-1903.png`, `small-window.png`, `zoomed.png`, `playing.png`, `narrow.png`, `many-lanes.png`, `many-lanes-scrolled.png`, `timeline-drop.png`, `files.png`, `files-copied.png`, `drop-overlay.png`, `scene-delete-hover.png`, `scene-delete-confirm.png`.

---

## 6. Frame-Pinned Notes & Agent Prompts

**User POV:** Pause on any frame to drop a point, box, pencil stroke, or Timeline span Note (`notes.json` + annotated `notes/note-<n>.png`), edit/delete/toggle/hide done Notes, see flags when a shortened Scene or reordered cut breaks a Note, and copy or hand off sanitized prompts (`Connect your agent`, `Copy Prompt` for open Notes, `Copy fix prompt` for Scene errors) to the chosen CLI while watching the Agent status pill (`none` / `active` / `idle`).

- **Primary Source Files:**
  - `src/renderer/notes/notes.ts` (`addNote`, `editNote`, `deleteNote`, `mergeNotes`, `parseNotes`, `readNotes`, `crossedApart`, `sceneIndex`, `notesOnScene`, `spanOf`, `spanAt`)
  - `src/renderer/notes/notes-ui.ts` (`wireNotes`, annotated `picture` PNG capture, popover + Timeline markers)
  - `src/main/notes-files.ts` (`writeNotes`, `writeNoteImage`, `ownNotesWrite`)
  - `src/shared/director-intelligence.ts` (`auditReviewBeatsPacing`, `diagnoseSceneError`)
  - `src/renderer/agent/connect-prompt.ts` (`connectPrompt`, `fixPrompt`, `sceneFixPrompt`, `criticPrompt`)
  - `src/renderer/agent/status.ts`, `src/renderer/agent/status-ui.ts` (`HANDSHAKES`, `agentStatus`, `wireAgentStatus`)
  - `src/renderer/agent/handoff-ui.ts`, `src/main/handoff.ts` (`handoffTask`, `handoffArgv`), `src/main/session-file.ts` (`writeSession`)
- **Fast Vitest Unit Tests:**
  - `npx vitest run src/renderer/notes/notes.test.ts src/state-invariants.test.ts src/main/notes-files.test.ts src/renderer/agent/connect-prompt.test.ts src/renderer/agent/status.test.ts src/main/handoff.test.ts src/main/session-file.test.ts`
- **Targeted Playwright E2E Specs (`dome-e2e.lock` single-instance):**
  - `npx playwright test src/e2e/notes.e2e.ts`
  - `npx playwright test src/e2e/connect.e2e.ts`
  - `npx playwright test src/e2e/handoff.e2e.ts`
  - `npx playwright test src/e2e/agent-status.e2e.ts`
- **Visual States (`scripts/shot-states.mjs`):**
  - `notes.png`, `note-pop.png`, `stroke-draft.png`, `notes-done.png`, `notes-done-light.png`, `notes-done-coffee.png`, `notes-done-glass.png`, `notes-copied.png`, `notes-hidden.png`, `notes-flagged.png`, `span-flagged.png`, `notes-long.png`, `prompt-copied.png`, `agent-active.png`, `agent-active-narrow.png`.

---

## 7. Pre-Export Verifier & Critic

**User POV:** Before exporting or accepting agent edits, DOME enforces fail-closed checks on `.dome/plan.json` playbook SHA-256 pins (`ADR 0010`), `assets.json` media health, `2-6 s` Scene / solo frame bounds, `<= 2` Tier 2 limits, style source gates, audio non-silence / unwired voiceover, blank frames, and uniform caption presets, while the **Challenge** button copies a read-only Critic prompt (`critic.md`).

- **Primary Source Files:**
  - `src/main/verifier/verifier.ts` (`verifyProject`, `VerificationCode`, audio silence, unwired VO, frame bounds, blank-frame pixel check, subprocess `check-scenes.mjs`)
  - `src/main/orchestration/export-preflight.ts` (`ensureProjectManifest`, `validateProjectExport`)
  - `src/main/orchestration/project-validation.ts` (`validateProjectScenes`)
  - `src/main/styles/style-gates.ts` (`readTier2Sources`, `validateStyleSources`)
  - `src/main/adaptive/adaptive-plan.ts` (`verifyPinnedProjectPlan`, `parseAndValidatePlaybook`, `validateLaneExecutionBudget`, `classifyChangeScope`, `isProjectQuarantinedForGlobalLessons`)
  - `src/renderer/agent/connect-prompt.ts` (`criticPrompt`)
  - `skills/dome/check-scenes.mjs`, `skills/dome/scene-frames.mjs`, `skills/dome/manage-style.mjs`, `skills/dome/critic.md`
- **Fast Vitest Unit Tests:**
  - `npx vitest run src/main/verifier/verifier.test.ts src/main/orchestration/export-preflight.test.ts src/main/orchestration/project-validation.test.ts src/main/styles/style-gates.test.ts src/main/adaptive/adaptive-plan.test.ts src/state-invariants.test.ts src/snapflow.test.ts src/skill/check-scenes-parity.test.ts src/skill/manage-style.test.ts src/skill/scene-frames.test.ts src/skill/skill-docs.test.ts`
- **Targeted Playwright E2E Specs (`dome-e2e.lock` single-instance):**
  - `npx playwright test src/e2e/skill-final-check.e2e.ts`
  - `npx playwright test src/e2e/styles-a10.e2e.ts`
  - `npx playwright test src/e2e/c6-rehearsal.e2e.ts`
- **Visual States (`scripts/shot-states.mjs`):**
  - `broken.png` (Export refused on broken Scene), `audio-broken.png` (missing/unreadable audio lane error badge).

---

## 8. Hybrid FFmpeg Export & Audio Mix

**User POV:** Click **Export** to pick an MP4 target (or `540p proxy` when `project.footage` is set), pause viewer playback and queue incoming saves while rendering, encode either standard Mediabunny H.264 + FFmpeg audio remux or Hybrid FFmpeg raw `BGRA`/`RGBA` overlay compositing over `footage`, mix audio tracks at WebAudio-matched stereo levels (`48 kHz` AAC, BT.709, `+faststart`), and atomically land the finished MP4.

- **Primary Source Files:**
  - `src/shared/pixel-format.ts` (`HybridPixFmt`, `mapPixelFormat`)
  - `src/main/hybrid/pixel-format.ts`, `src/main/hybrid/hybrid-export.ts` (`createHybridExporter`, `handleHybridExport`), `src/main/hybrid/hybrid-graph.ts` (`buildHybridArgs`, `buildHybridSequenceArgs`), `src/main/hybrid/waveform-sync.ts`
  - `src/main/export.ts` (`handleExport`), `src/main/mix.ts` (`audioInputs`, `audioFiltergraph`, `remuxArgs`)
  - `src/renderer/export/export-video.ts` (`canEncodeVideo`, `exportVideo`)
  - `src/renderer/export/capture-overlay.ts` (`captureOverlay`, `probeCanvasPixelFormat`, `detectVideoFramePremultipliedAlpha`, `unpremultiplyAlphaInPlace`)
  - `src/renderer/export/draw-each-frame.ts` (`drawEachFrame`), `src/renderer/export/resolution.ts` (`exportResolutions`, `planResolutions`, `proxyResolution`, `assertSinglePlanResolution`)
  - `src/renderer/viewer/audio.ts` (`createAudio`, `loadLanes`, `peaks`, `wavePath`)
  - `src/renderer/main.ts` (`exportProject`, `exportHybridProject`, `openExportPages`, `preflight`)
- **Fast Vitest Unit Tests:**
  - `npx vitest run src/main/hybrid/hybrid-export.test.ts src/main/hybrid/hybrid-graph.test.ts src/main/hybrid/pixel-format.test.ts src/main/hybrid/waveform-sync.test.ts src/main/mix.test.ts src/renderer/export/capture-overlay.test.ts src/renderer/export/draw-each-frame.test.ts src/renderer/export/resolution.test.ts src/renderer/viewer/audio.test.ts`
- **Targeted Playwright E2E Specs (`dome-e2e.lock` single-instance):**
  - `npx playwright test src/e2e/hybrid-export.e2e.ts`
  - `npx playwright test src/e2e/export.e2e.ts`
  - `npx playwright test src/e2e/export-paused.e2e.ts`
  - `npx playwright test src/e2e/files-export-motion.e2e.ts`
  - `npx playwright test src/e2e/audio.e2e.ts`
  - `npx playwright test src/e2e/exit-c3-c5.e2e.ts`
  - `npx playwright test src/e2e/exit-c4-waveform-sync.e2e.ts`
- **Visual States (`scripts/shot-states.mjs`):**
  - `export-progress.png`, `exported.png`, `muted.png`, `audio-broken.png`, `many-lanes.png`, `many-lanes-scrolled.png`.
