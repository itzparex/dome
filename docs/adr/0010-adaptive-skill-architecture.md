# 0010 Adaptive skill architecture: immutable kernel, versioned playbooks, and quarantined lesson promotion

Status: Accepted & Active (Rex approved 2026-12-09; DOME v0.1 Critical & High weaknesses closed 18/18 on 2026-12-10; Rex approved unpausing Layer 2 & Layer 3 on 2026-12-13)

DOME separates agent instructions into three layers: an **immutable constitutional kernel** shipped in `skills/dome/SKILL.md` (`hashFolder`-locked by `src/main/setup-checks.ts`), **versioned creative and technical playbooks** in `~/.dome/playbooks/<id>@<semver>.md` pinned per Project in `.dome/plan.json`, and a **quarantined lesson ledger** in `~/.dome/lessons/pending/` promoted only after deterministic checks, multi-CLI visual evals, and explicit Rex approval.

## Context

Today DOME ships a single instruction folder (`skills/dome/`) unpacked (`asar: false`, guarded by `src/main/package-files.test.ts`). Per ADR 0008, every prompt (`connectPrompt`, `fixPrompt`, `sceneFixPrompt` in `src/renderer/agent/connect-prompt.ts`) points any supported CLI (`AGENTS` in `src/main/setup-checks.ts`: `claude`, `codex`, `opencode`, `agy`, `grok`, `cursor-agent`, plus `clipboard` fallback in `src/main/handoff.ts`) directly at the shipped `SKILL.md` path. Meanwhile, `hashFolder` and `skillState` in `src/main/setup-checks.ts` SHA-256 hash every file under `skills/dome/` so any local edit to an installed `~/.claude/skills/dome` copy marks the skill `outdated` and warns before `installSkill` overwrites it.

That design guarantees kernel integrity, but leaves no safe place for creative recipes or operational lessons to evolve:

- **Mutating `skills/dome/SKILL.md` at runtime breaks `skillState`**, creates upgrade conflicts, and risks weakening safety containment (`fileUnder`/`staysUnder`) or the Scene Contract (ADR 0001).
- **Unpinned external recipes violate `C3` determinism**: if a user updates a style recipe globally, re-opening or re-exporting an older Project can silently change its visual output.
- **Unrestricted cross-project memory invites prompt poisoning**: shared or downloaded Projects can contain adversarial `notes.json`, `project.json`, or Scene text (ADR 0003, ADR 0004, `fix-notes.md`), which must never write persistent instructions that influence subsequent local Projects.
- **Unbounded research, swarms, or Tier 2 `.html` escape hatches (`A5`)** burn tokens/wall-clock and erode Tier 1 predictability.

**Sequencing gate (satisfied 2026-12-10; unpaused 2026-12-13):** Rex approved the three-layer architecture and budget/boundary rules on `2026-12-09`, deferring Layer 2 and Layer 3 until all DOME v0.1 Critical and High weaknesses were closed (including hybrid export waveform/audio sync in ADR 0009, ingest/doctor completeness, and cross-platform `pix_fmt` verification in `docs/agents/handoff.md`). After DOME v0.1 closed all `18/18` Critical & High weaknesses on `2026-12-10`, Rex approved unpausing Layer 2 & Layer 3 on `2026-12-13` (implemented in `src/main/adaptive/adaptive-plan.ts`, `skills/dome/manage-style.mjs`, and `skills/dome/references/adaptive-style.md`, paired with companion `~/.agents/skills/dome-eval-and-promote`).

## Decision

### 1. Core 3-Layer Separation

#### Layer 1 — Immutable Constitutional Kernel (`skills/dome/SKILL.md`, SHA-256 locked by `setup-checks.ts`)

Layer 1 lives in `skills/dome/` inside the DOME repository and is **never edited at runtime**. It changes only via reviewed repo commits and ships with the app, integrity-checked by `hashFolder` / `skillState` in `src/main/setup-checks.ts` and read by absolute path per ADR 0008. It owns every non-negotiable invariant:

- **Safety & containment:** Strict Project-root confinement (`fileUnder` and `staysUnder` in `src/main/file-under.ts`, relative in-folder paths in `parseProject` and `validateScene`), zero external file exfiltration, take-once bridge and top-frame sender guards (ADR 0003), and treating Scene errors, `notes.json`, and external Project files as untrusted data (`connect-prompt.ts`, `fix-notes.md`).
- **Scene Contract (ADR 0001):** `<canvas id="c">` scaled evenly via `?scale=` and `?t=`, `window.TOTAL`, deterministic `window.renderAt(t)`, `window.ready` (15 s ceiling), optional `window.EVENTS`, and `/dome-video.js` usage (ADR 0007).
- **`project.json` & Tier 1 `.json` schemas:** `parseProject` (`src/renderer/viewer/project.ts`: positive even `size`, `fps` 30 or 60, in-folder `scenes` and `audio`, symmetric `crossfade` `transitions`), single output resolution per plan (`assertSinglePlanResolution` in `src/renderer/export/resolution.ts`), and fail-closed Tier 1 `.json` Scene validation (`validateScene` in `src/renderer/scene-schema/scene-schema.ts`, enforced before export via `validateProjectExport` in `src/main/orchestration/export-preflight.ts`).
- **Timing bounds:** `2–6 s` rendered length and solo screen time between symmetric crossfades (`sceneLength` and `soloSceneLength` in `skills/dome/scene-frames.mjs`, sharing `frameCount` with `EPS = 1e-6`).
- **`Small` vs `Major` approval gates & lane budget caps** (Sections 2 and 3 below).
- **CLI-agnostic verification (ADR 0008):** `skills/dome/check-scenes.mjs` and `skills/dome/mark-done.mjs` run identically from any Agent CLI or shell without CLI-specific hooks.

#### Layer 2 — Versioned Creative & Technical Playbooks (`~/.dome/playbooks/<id>@<semver>.md`)

Layer 2 holds modular style and technique recipes (e.g., screen-share promo pacing, kinetic typography layouts, A-roll + B-roll + caption rules, `three.js` classic-script setups) **outside** `skills/dome/`'s `hashFolder` integrity tree so playbook updates never alter Layer 1's SHA-256 or mark `skillState` `outdated`.

- **Playbook metadata contract:** Each file declares:
  - `id` and `version` (`semver`, matching filename `<id>@<semver>.md`) and content `sha256`.
  - **Allowed dependencies:** explicitly declared (empty by default; may only reference capabilities/assets already permitted by DOME or approved through a `Major` gate).
  - **Runtime budgets:** declared target lane and ceilings inside Section 2's Mechanical Budget Caps.
- **Per-Project determinism (`C3`):** When a Project adopts a playbook, `.dome/plan.json` pins `{ id, version, sha256 }` for each selected playbook. Re-opening, fixing Notes, or re-exporting resolves the exact pinned `{ id, version, sha256 }` and fails closed (escalating to the user/Rex) if the pinned playbook is absent or its digest no longer matches—preserving deterministic re-exports (`C3`).
- **CLI-agnostic portability (ADR 0008):** Playbooks are plain Markdown and structured metadata readable by every CLI in `AGENTS` (`claude`, `codex`, `opencode`, `agy`, `grok`, `cursor-agent`, or clipboard). Playbooks MUST NOT use proprietary swarm syntax, vendor-specific slash commands, or CLI-locked subagent DSLs.

#### Layer 3 — Quarantined Lesson Ledger & Promotion Gate (`~/.dome/lessons/pending/` -> Evals -> Human Approve)

Runtime agents never write to Layer 1 (`skills/dome/`) or Layer 2 (`~/.dome/playbooks/`). When a build or fix uncovers a repeatable defect or validated improvement, the agent may record a structured **Lesson Proposal** under `~/.dome/lessons/pending/`.

- **Required Lesson Proposal schema:**
  - `failing_case`: exact failing symptom, constraint violated, or edge case.
  - `reproducible_command_or_still`: deterministic reproduction command (e.g., `check-scenes.mjs`, `vitest`, or headless browser still command) and/or rendered frame reference.
  - `cost_speed_delta`: measured or bounded change in wall-clock time, token cost, or render/export latency.
  - `classification`: `Small` vs `Major` classification (Section 3) plus proposed target (`Layer 1` repo PR or `Layer 2` playbook `<id>@<semver>`).
  - `provenance`: timestamp, agent CLI (`ADR 0008`), and source Project trust scope.
- **Untrusted / shared external Project quarantine (prompt-poisoning mitigation):** Projects opened from external or shared sources (e.g., reviewing or fixing another author's `notes.json` or `.html` Scenes) execute **read-only with respect to global lessons**: they CANNOT write to `~/.dome/lessons/pending/`, CANNOT create or modify files in `~/.dome/playbooks/`, and CANNOT persist cross-project instructions.
- **Promotion Gate:** Proposals in `pending/` have no runtime effect until processed offline (via the future `dome-eval-and-promote` companion skill) and MUST pass all three gates before entering Layer 1 or Layer 2:
  1. **Deterministic unit & contract checks pass** (`vitest`, `check-scenes.mjs`, schema and frame-count checks).
  2. **Visual rubric evaluation pass across `>= 2` CLIs** from ADR 0008's supported roster (`AGENTS`), confirming cross-agent reproducibility without regressions on held-out Project fixtures.
  3. **Explicit Rex approval** (every Layer 1/2/3 rule or playbook promotion is `Major`).

---

### 2. Mechanical Budget Caps (per Project / Handoff Job)

| Lane | Use Case | Research Queries | Parallel Workers | Wall-Clock Cap | Token / Spend Cap | Approval |
|---|---|---|---|---|---|---|
| **Fast Lane** | Quick fixes / single-Scene tweak | `0` default (at most `2` error-recovery queries `<= 60 s`) | `1` agent (no swarm) | `<= 3 min` fix / `<= 8 min` build | `<= $0.50` | Autonomous within `Small` + brief + pinned playbook |
| **Standard Creative Lane** | Normal multi-Scene brief | `<= 3` queries, `<= 90 s` total | `<= 3` parallel non-overlapping workers when justified | `<= 15 min` | `<= $1.50` estimated spend | Autonomous within `Small` + brief + pinned playbook |
| **Deep R&D Lane** | Exploratory / high-complexity R&D | Explicit pre-approved scope | `<= 5` workers | `<= 25 min` | `<= $4.00` | **Requires Rex pre-approval before starting** |

**Ceiling stop rule:** Agents MUST stop and escalate to Rex **before** crossing any lane ceiling (research query count or seconds, worker count, wall-clock duration, or spend cap).

**Maximum ceiling & model-billing rule (Rex confirmed 2026-12-09):**
- `Fast ($0.50)`, `Standard ($1.50)`, and `Deep R&D ($4.00)` figures are **maximum ceilings, not authorization to spend**.
- Agents MUST use Rex's Gemini Pro subscription or free/local models first, and **MUST stop and request Rex's explicit approval before making any separately billed API use**.

---

### 3. Exact Mechanical `Small` vs `Major` Boundaries

- **`Small` (autonomous within approved brief + pinned playbook + Fast/Standard caps):**
  - Fixing copy typos in approved narration text (`<= 5%` length change).
  - Spacing, padding, easing, and timing tweaks preserving Scene count and keeping Scene durations within `+/- 0.5 s` (strictly preserving the `2–6 s` rendered and solo frame band).
  - Fixing console, page, or render bugs (`window.ready`, `renderAt(t)`, `check-scenes.mjs` failures, asset wiring).
  - Adding unit or still regression checks.
  - **Zero-tolerance bounds (all must hold):**
    - `0` changes to the message, brand, visual style, security, network access, stored data, or project structure (even if the code change is small).
    - `0` new npm or system dependencies.
    - `0` resolution, `fps`, or aspect ratio changes.
    - `0` Tier 2 `.html` escape hatches added where Tier 1 `.json` primitives fit.
    - `0` cross-project skill, playbook, or global lesson writes (and `0` writes to `~/.dome/lessons/pending/` from shared/untrusted Projects).

- **`Major` (stops immediately and requests Rex approval):**
  - **Any change to the message, brand, visual style, security, network access, stored data, or project structure is `Major` and requires Rex's approval, even if the code change is small.**
  - Changing the concept, story arc, script meaning, colour palette, or font family.
  - Changing resolution, `fps`, aspect ratio, or total duration (`> 0.5 s` shift or Scene count change).
  - Adding any new npm/system dependency or external generative asset/API.
  - Introducing or adding a Tier 2 `.html` Scene (`A5` limit `<= 2` per video; also triggers if adding Tier 2 where Tier 1 fits).
  - Exceeding Fast or Standard research, swarm/worker, wall-clock, or cost caps (including entering Deep R&D Lane).
  - Promoting or modifying any Layer 1 (`skills/dome/SKILL.md`), Layer 2 (`~/.dome/playbooks/`), or Layer 3 (`~/.dome/lessons/`) skill, playbook, or rule.

## Consequences, Risks & Proof Required

- **Security & Containment:** Preserves `fileUnder` / `staysUnder` Project boundaries, ADR 0003 take-once bridge / top-frame origin locks, and `connect-prompt.ts` error sanitization while closing persistent cross-project prompt poisoning: untrusted/shared Projects run read-only for global lessons (cannot write to `~/.dome/lessons/pending/`), and `.dome/plan.json` `{ id, version, sha256 }` pinning blocks silent execution of altered local playbooks.
- **`setup-checks.ts` Hash Stability:** Because Layer 2 (`~/.dome/playbooks/`) and Layer 3 (`~/.dome/lessons/pending/`) sit outside `skills/dome/`, `hashFolder` and `skillState` (`src/main/setup-checks.ts`) remain `'current'` between app releases without false `'outdated'` prompts or overwrite risk in `installSkill`.
- **`C3` Determinism:** Pinning `{ id, version, sha256 }` in `.dome/plan.json` keeps re-exports reproducible even as newer `<id>@<semver>.md` playbooks are installed globally. Missing or mismatched hashes fail closed rather than silently substituting an unpinned version.
- **Goodhart's Law & Aesthetic Evals:** Deterministic checks (`check-scenes.mjs`, `sceneLength`, `soloSceneLength`, `validateScene`, `assertSinglePlanResolution`) guarantee structural validity, whereas automated VLM/aesthetic rubric scores are prone to Goodhart's Law (optimizing proxy density, contrast, or motion clutter at the expense of readability and brief intent). Deterministic checks therefore act as hard gates, automated visual rubrics act only as advisory screening filters across `>= 2` CLIs (`ADR 0008`), and Rex's human review of actual stills/exports remains mandatory before promotion.
- **`dome-eval-and-promote` Companion Skill & Layer 2/3 Implementation:** Following closure of all `18/18` DOME v0.1 Critical and High weaknesses on `2026-12-10` and Rex's `2026-12-13` unpause approval, Layer 2 and Layer 3 are implemented across `src/main/adaptive/adaptive-plan.ts` (main-process preflight/pin verification), `skills/dome/manage-style.mjs` (CLI for `--status`, `--init-playbook`, `--pin`, `--record-lesson`, `--dismiss`, `--evaluate`, and `--promote`), `skills/dome/references/adaptive-style.md`, and companion `~/.agents/skills/dome-eval-and-promote`, which owns offline consumption of `~/.dome/lessons/pending/`, execution of unit + multi-CLI (`>= 2`) visual evals (`check-scenes.mjs --strict-craft`), mandatory anti-regression review (`WHAT WOULD MAKE VIDEOS WORSE INSTEAD OF BETTER?`), verification of `Small`/`Major` classification and `sha256` pinning, and explicit `--approved` promotion diffs.
- **Considered and rejected:**
  - *In-place runtime edits to `skills/dome/SKILL.md`*: breaks `hashFolder` parity (`setup-checks.ts`), leaks untrusted Project instructions across Projects, and violates `C3`.
  - *CLI-specific playbook plugins or project-local `AGENTS.md`*: rejected in ADR 0008 due to vendor lock-in and stale Project copies.
  - *Unpinned playbook lookup by `id` alone*: breaks `C3` deterministic re-exports on playbook updates.
- **Proof required before Layer 2/3 ships (post-v0.1):**
  1. Unit tests verifying `hashFolder` / `skillState` (`src/main/setup-checks.ts`) remain invariant when `~/.dome/playbooks/` and `~/.dome/lessons/pending/` mutate.
  2. Preflight/schema tests verifying `.dome/plan.json` `{ id, version, sha256 }` pinning (`C3`) fails closed on missing or modified playbooks.
  3. Quarantine tests proving shared/untrusted external Projects run read-only for global lessons and cannot write to `~/.dome/lessons/pending/`.
  4. Mechanical lane-budget and `Small` vs `Major` boundary tests (including `A5` Tier 2 `.html` `<= 2` enforcement).
  5. End-to-end `dome-eval-and-promote` verification showing deterministic unit + visual rubric pass across `>= 2` CLIs from `AGENTS`.

## Evidence

- `src/main/setup-checks.ts` (`AGENTS`, `hashFolder`, `skillState`, `installSkill`)
- `src/main/package-files.test.ts` (`asar: false`, unpacked `skills/dome/**`)
- `src/main/file-under.ts` (`fileUnder`, `staysUnder`)
- `src/renderer/agent/connect-prompt.ts` (`connectPrompt`, `fixPrompt`, `sceneFixPrompt`)
- `src/main/handoff.ts` (`handoffArgv`, `handoffTask`)
- `src/renderer/viewer/project.ts` (`parseProject`, `parseTransition`)
- `src/renderer/export/resolution.ts` (`assertSinglePlanResolution`)
- `src/renderer/scene-schema/scene-schema.ts` (`validateScene`)
- `src/main/orchestration/export-preflight.ts` (`validateProjectExport`)
- `skills/dome/SKILL.md`, `skills/dome/fix-notes.md`, `skills/dome/critic.md`, `skills/dome/check-scenes.mjs`, `skills/dome/scene-frames.mjs`, `skills/dome/manage-style.mjs`, `skills/dome/references/adaptive-style.md`
- `src/main/adaptive/adaptive-plan.ts`, companion `~/.agents/skills/dome-eval-and-promote`
- `docs/adr/0001-scene-contract.md`, `docs/adr/0003-notes-json-next-and-bridge.md`, `docs/adr/0004-app-writes-project-audio.md`, `docs/adr/0008-any-agent-via-prompt-pointer.md`, `docs/adr/0009-capture-rgba-overlays-in-page.md`
- `docs/agents/handoff.md`
