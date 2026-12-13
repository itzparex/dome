# DOME Architecture Statecharts

This document describes DOME's runtime and governance lifecycles in plain English alongside three Mermaid `stateDiagram-v2` statecharts derived directly from the repository implementation (`src/main/`, `src/renderer/`, `src/shared/`, `skills/dome/`, and `docs/adr/`).

---

## Plain-English Overview

DOME is a desktop video editor where an AI agent builds Scenes as code inside a Project folder while the user previews, annotates, and exports deterministic MP4 video:

1. **Startup & Project Lifecycle:** Before any Project can open, DOME runs a local **Setup Gate** verifying `ffmpeg` (`>= 4.4`), `ffprobe`, at least one supported AI CLI (`claude`, `codex`, `opencode`, `agy`, `grok`, `cursor-agent`), and Chromium/Chrome/Edge. Once past Setup, opening a Project folder writes a `session.json` pointer, starts a live filesystem watcher, runs an ingest/doctor pass (`assets.json`, 540p proxies/sprites in `.dome-cache/`, and optional Whisper transcripts), and publishes folder health blockers. Users can optionally inspect frames and lock creative presets/knobs in the **Pre-Build Review Gate** (`.dome/review.json`), hand off prompts to an agent (which confirms `session.json` and writes `.dome/agent.json`), watch live scene edits reload automatically, mark frame-pinned **Notes** (`notes.json` merged 3-way so neither user edits nor agent `done` flags are lost), and run **Pre-Export Verification** before rendering via standard WebCodecs/Mediabunny or the **Hybrid FFmpeg Overlay Compositor**.
2. **Scene Slot & Dual-Tier Sandbox Lifecycle:** Each entry in `project.json`'s `scenes` array gets one viewer slot. Declarative **Tier 1 `.json` Scenes** (the default) are schema-validated (`validateScene`) and mounted scriptlessly inside a same-origin `about:blank` iframe via `mountTier1Scene`. Escape-hatch **Tier 2 Scenes** (`.js`/`.mjs` modules or `.html`/`.htm` pages, capped at `<= 2` per video) run inside a cross-origin `dome-scene://scene` sandbox iframe (`mountSandboxedScene`) communicating over a private `MessageChannel` and mirroring bitmaps onto a host canvas. Both tiers share a `15 s` open timeout and `window.TOTAL` contract. If a Scene fails to open, its slot enters an error state holding `BROKEN_LENGTH = 1 s` (or its last valid duration if it opened previously) so downstream timeline positions never collapse, while Export refuses until fixed.
3. **ADR 0010 3-Layer Adaptive Quarantine Lifecycle:** DOME keeps safety and schema rules in an immutable **Layer 1 kernel** (`skills/dome/`, SHA-256 checked against `~/.claude/skills/dome`), reusable creative taste in versioned **Layer 2 playbooks** (`~/.dome/playbooks/<id>@<semver>.md`, SHA-256 pinned per Project in `.dome/plan.json`), and runtime improvement notes in a quarantined **Layer 3 ledger** (`~/.dome/lessons/pending/`). External or untrusted Projects (`trust: "external"`, symlinked `.dome/plan.json`, or malformed plans) are quarantined read-only and cannot emit global lessons. Trusted local lessons promote only offline via `dome-eval-and-promote`, passing a **Poteto Pyramid "Code-Before-Prose" Gate** (routing mechanical invariants to code checks instead of prose bloat), deterministic `check-scenes.mjs --strict-craft` + multi-CLI checks (`>= 2` CLIs), an anti-regression check, and explicit human approval.

---

## 1. Project & Editor Lifecycle

Derived from `src/main/index.ts`, `src/main/setup-checks.ts`, `src/main/ingest.ts`, `src/main/doctor/media-health.ts`, `src/main/review/review-plan.ts`, `src/renderer/agent/status-ui.ts`, `src/renderer/notes/notes-ui.ts`, `src/main/orchestration/export-preflight.ts`, `src/main/export.ts`, and `src/main/hybrid/hybrid-export.ts`.

```mermaid
stateDiagram-v2
    [*] --> SetupGate

    state "Setup Gate (ffmpeg, ffprobe, agent, browser)" as SetupGate
    state "No Project (Welcome / Empty Editor)" as NoProject
    state "Project Open & Ingest (session.json + assets.json + .dome-cache)" as ProjectIngest
    state "Set-Up State (no project.json yet)" as SetUpState
    state "Project Error (invalid project.json)" as ProjectError
    state "Pre-Build Visual Review (.dome/review.json)" as ReviewGate
    state "Agent Handoff & Handshake (.dome/agent.json)" as AgentHandshake
    state "Active Editor & Dual-Tier Live Watcher" as LiveEditor {
        state "Live Scene Watcher (watchProject -> sync -> reload)" as SceneWatcher
        state "Frame-Pinned Notes 3-Way Merge (notes.json)" as NotesMerge
        SceneWatcher --> NotesMerge: user pins mark or agent updates done
        NotesMerge --> SceneWatcher: Scene save triggers reload
    }
    state "Pre-Export Verifier (validateProjectExport)" as PreExportGate
    state "Standard Export (Mediabunny + ffmpeg remux)" as StandardExport
    state "Hybrid FFmpeg Export (RGBA pipe + footage)" as HybridExport
    state "Export Complete (atomic rename)" as ExportDone

    SetupGate --> SetupGate: missing tools - Re-check or Run install
    SetupGate --> NoProject: allPass true - no start folder
    SetupGate --> ProjectIngest: allPass true - DOME_PROJECT or recent

    NoProject --> ProjectIngest: open folder, sample, or drop directory
    ProjectIngest --> SetUpState: project.json 404
    ProjectIngest --> ProjectError: parseProject throws
    ProjectIngest --> LiveEditor: valid project.json and Scenes

    SetUpState --> ReviewGate: click Review frames and plan
    ReviewGate --> SetUpState: save or lock .dome/review.json
    SetUpState --> AgentHandshake: Connect or Hand off prompt
    AgentHandshake --> SetUpState: agent confirms session.json and writes handshake
    SetUpState --> LiveEditor: agent writes valid project.json

    ProjectError --> LiveEditor: project.json fixed on disk

    LiveEditor --> ReviewGate: click Review
    ReviewGate --> LiveEditor: close or lock updated review knobs
    LiveEditor --> AgentHandshake: Connect, Copy Prompt, or Challenge Critic
    AgentHandshake --> LiveEditor: non-own file activity turns pill active

    LiveEditor --> PreExportGate: click Export - pauseViewer on
    PreExportGate --> LiveEditor: broken slot, missing asset, or plan mismatch
    PreExportGate --> StandardExport: no project.footage
    PreExportGate --> HybridExport: project.footage present
    StandardExport --> ExportDone: remux and atomic rename succeed
    HybridExport --> ExportDone: pipe capture and atomic rename succeed
    StandardExport --> LiveEditor: Export cancelled or ffmpeg error
    HybridExport --> LiveEditor: Export cancelled or ffmpeg error
    ExportDone --> LiveEditor: pauseViewer off - flush queued saves
```

---

## 2. Scene Slot & Dual-Tier Sandbox Lifecycle

Derived from `src/renderer/main.ts`, `src/renderer/viewer/scene.ts`, `src/renderer/scene-schema/scene-schema.ts`, `src/renderer/scene-schema/tier1-player.ts`, `src/renderer/viewer/sandbox-scene.ts`, `src/main/scene-sandbox.ts`, `src/shared/scene-sandbox-rules.ts`, and `src/renderer/viewer/scene-layout.ts`.

```mermaid
stateDiagram-v2
    [*] --> Unmounted

    state "Unmounted (waiting in sync)" as Unmounted
    state "Loading Slot (len = 0, settled = false)" as LoadingSlot {
        state "Tier 1 .json (validateScene -> mountTier1Scene)" as Tier1Mount
        state "Tier 2 .js/.mjs/.html (dome-scene://scene sandbox)" as Tier2Mount
        state "Open Contract Wait (15s timeout, canvas #c, TOTAL)" as OpenContract
        Tier1Mount --> OpenContract: about:blank scriptless canvas ready
        Tier2Mount --> OpenContract: MessageChannel dome:init -> dome:open
    }
    state "Settled Ready (total >= 0, optional middle-frame thumb)" as SettledReady
    state "Rendering Frame (renderAt / dome:draw)" as RenderingFrame
    state "Runtime Draw Error (keeps last total, .error overlay)" as DrawError
    state "Open Failed (BROKEN_LENGTH = 1s if never opened)" as OpenFailed
    state "Disposed (slot removed)" as Disposed

    Unmounted --> LoadingSlot: project.json lists scene file
    LoadingSlot --> Tier1Mount: isTier1SceneFile true
    LoadingSlot --> Tier2Mount: isTier1SceneFile false and <= 2 Tier 2

    OpenContract --> SettledReady: finite TOTAL >= 0 and initial draw ok
    OpenContract --> OpenFailed: 15s timeout, schema fail, or missing #c/TOTAL

    SettledReady --> RenderingFrame: transport play, seek, or export draw
    RenderingFrame --> SettledReady: draw resolves ok
    RenderingFrame --> DrawError: renderAt throws on newest draw
    DrawError --> RenderingFrame: subsequent draw succeeds

    OpenFailed --> LoadingSlot: file-saved triggers slot reload
    SettledReady --> LoadingSlot: file-saved triggers slot reload
    DrawError --> LoadingSlot: file-saved triggers slot reload

    LoadingSlot --> Disposed: removed from project.json
    SettledReady --> Disposed: removed from project.json
    DrawError --> Disposed: removed from project.json
    OpenFailed --> Disposed: removed from project.json
    Disposed --> [*]
```

---

## 3. ADR 0010 3-Layer Adaptive Quarantine Lifecycle

Derived from `docs/adr/0010-adaptive-skill-architecture.md`, `src/main/adaptive/adaptive-plan.ts`, `src/main/setup-checks.ts`, `skills/dome/manage-style.mjs`, `skills/dome/references/adaptive-style.md`, and `~/.agents/skills/dome-eval-and-promote/SKILL.md`.

> **Layer Numbering Note (`ADR 0010`):** **Layer 1** is the immutable constitutional kernel (`skills/dome/`). **Layer 2** is the user's versioned creative/technical playbooks (`~/.dome/playbooks/<id>@<semver>.md`, pinned per Project in `.dome/plan.json`). **Layer 3** is the quarantined lesson ledger (`~/.dome/lessons/pending/`) and offline promotion gate (`dome-eval-and-promote`).

```mermaid
stateDiagram-v2
    [*] --> TrustGate

    state "Project Trust Gate (isProjectQuarantinedForGlobalLessons)" as TrustGate
    state "Quarantined Read-Only (trust: external or bad plan)" as ExternalQuarantine
    state "Trusted Local Project (trust: local or no plan)" as TrustedLocal
    state "Layer 3 Pending Quarantine (~/.dome/lessons/pending/)" as PendingQuarantine
    state "Ask Deferred / Dismissed (skip or never)" as DismissedLesson
    state "Code-Before-Prose Gate (dome-eval-and-promote)" as CodeBeforeProse
    state "Code Enforcement PR (verifier, schema, guardrails, craft)" as CodeCandidate
    state "Deterministic & Multi-CLI Eval (check-scenes --strict-craft, >= 2 CLIs)" as MultiCliEval
    state "Anti-Regression & Rex Approval Gate" as ApprovalGate
    state "Layer 2 Playbook (~/.dome/playbooks/id@semver.md, SHA-256 pinned)" as Layer2Playbook
    state "Layer 1 Kernel (skills/dome/, hashFolder locked)" as Layer1Kernel

    TrustGate --> ExternalQuarantine: trust external, symlink, or invalid plan.json
    TrustGate --> TrustedLocal: local trust verified

    ExternalQuarantine --> ExternalQuarantine: blocks --record-lesson and playbook writes

    TrustedLocal --> PendingQuarantine: manage-style --record-lesson passes secret scan
    PendingQuarantine --> DismissedLesson: user replies Skip or Never
    PendingQuarantine --> CodeBeforeProse: readyToAsk >= 2 or >= 5 and user asks to promote

    CodeBeforeProse --> CodeCandidate: Enforcement Tier = code-candidate
    CodeCandidate --> Layer1Kernel: reviewed repo commit updates kernel or verifier

    CodeBeforeProse --> MultiCliEval: Enforcement Tier = playbook-prose
    MultiCliEval --> PendingQuarantine: eval fails - stop without promoting
    MultiCliEval --> ApprovalGate: strict-craft and >= 2 CLIs pass

    ApprovalGate --> DismissedLesson: rejected or missing --anti-regression
    ApprovalGate --> Layer2Playbook: --promote --approved writes new semver and archives lesson

    Layer2Playbook --> TrustedLocal: .dome/plan.json pins id, version, sha256 fail-closed
    Layer1Kernel --> TrustedLocal: immutable baseline checked by setup-checks hashFolder
```
