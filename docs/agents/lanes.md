# Lanes: who touches what

Ownership map for several builders sharing one working tree, so parallel work cannot collide. Read before editing any file. Complements the rules in `CLAUDE.md` and the ticket → branch → review → merge loop in `workflow.md`; it adds file scopes and one integration gate, nothing else.

## Standing lanes

- **App runtime, export/render pipeline, checker wiring** — @whatsapp2 (lead coder, and the only integrator: the one who commits).
- **Fixtures, regression suite, acceptance harness** — @hermes (`src/snapflow.test.ts`, verifier prototypes, proposed e2e additions). Tests only; never app modules.
- **Architecture review, spec fidelity** — @gemini (reads diffs against the locked v0.1 spec; edits no files unless the user reassigns).
- **New coders (Nemotron, Solar Mini)** — no standing lane until proven. Per the user's 2026-12-08 setup each works in its own git worktree and branch, never touches main, never merges, and reports its branch name for review. Their work exists only as scoped tickets. **No first task is assigned yet**: the doc-fix pass previously proposed for Solar Mini shipped in `90f6e9c`, so @whatsapp2 owes fresh ticket-declared scopes (rule 1) before either worktree spawns.

## Global roster alignment (2026-12-08)

The Hermes roster has global role labels (profile `description:` fields; contract doc:
`~/Obsidian/workspace/hermes/Hermes Notes/Decisions/2026-12-08 Agent Roster Roles.md`).
Those labels are **defaults for work outside this repo**. This file remains the
repo-of-record for DOME project overrides:

- **@hermes** — global: Orchestrator + primary + Vault Keeper. In DOME: orchestrator of
  repo work (decompose, dispatch, pre-commit gate per rule 4) **and** owner of the
  fixtures/acceptance lane above; commits still land through @whatsapp2 (rule 2).
- **@gemini** — global: Reviewer. In DOME: unchanged (architecture review, spec fidelity,
  logic review at the gate; go/no-go with @hermes).
- **@whatsapp2 (Tinsel Alpha)** — global: Coder — Ops glue. In DOME: **project override**
  — lead coder and sole integrator (lane above).
- **@nemotron / @solar-mini** — global: Coder — Build / Coder — Maintain. In DOME:
  ticket-scoped worktree coders until proven (lane above); global lanes govern their
  work outside this repo.
- **@openclaw** — global: Runtime/Infra Steward. In DOME: no standing lane yet;
  available for runtime/e2e infra tickets on request.

Conflict rule: inside this repo the standing lanes above win; outside, the global
defaults apply.

## Rules

1. **Every task is one GitHub Issue whose body declares the exact file scope** (paths or globs). Touching anything outside the declared scope requires saying so in the ticket first and getting the scope owner's acknowledgment — before editing, not after.
2. **Only @whatsapp2 integrates and commits.** Everyone else lands diffs or proposed patches for review. This keeps one story in history and one pair of hands on merges.
3. **Cross-lane handoffs agree the artifact contract before parallel work starts** — the shape of the spike's measurements JSON, the fields a proposed `assets.json` must carry. Contracts live in the ticket or an ADR, never only in chat memory; chat scrolls, tickets don't.
4. **Pre-commit gate:** @hermes runs the lane check (files touched ⊆ union of the slice's declared scopes) plus `npm run typecheck` and a green vitest; @gemini reviews logic and spec fidelity. Both pass before anything is committed. For isolated-worktree coders the gate runs against the branch diff at review time: `git diff main...<branch>` must stay inside the ticket's declared scope, with typecheck and vitest executed inside that worktree.
5. **Same-file collision:** serialize — one builder at a time on that file, the other contributes through review comments. Manual `git worktree`s (per CLAUDE.md) are the fallback only if serialization measurably slows delivery, not the default.
6. **One build at a time.** `npm test`, `npm run e2e`, shots and spike runs share the worktree's `out*/` folders, the Playwright browsers and `dome-e2e.lock`. Whoever starts a full-suite, shot or spike run announces it (ticket comment or thread) and owns the tree until it finishes; nobody interleaves a second run. File scopes do not protect these shared resources — only serialization does. The durable, enforced version is a CI job checking diffs against the scopes rule 1 declares; that is the follow-up, not this document.

## State as of 2026-12-08

Rebrand (`8bd6299`), Scene-length slice + tests (`4551d26`), Step 0 vertical spike (`473d337`) and the doc fix (`90f6e9c`) landed in order, zero collisions. The video spike was then superseded by the hybrid measurement (`3cb7591`; `spike-hybrid.mjs`: FFmpeg base + transparent Chromium RGBA overlays + one overlay filtergraph — no `<video>` element), which is the architecture the ADR describes.

Acceptance harness ran against `spike/step0/out-hybrid/hybrid-1080.mp4` — **PASS within scope**: duration exactly 10.000000 s, 300/300 frames under `-count_frames`, 1080×1920@30 h264 + AAC 48 kHz stereo, blackdetect clean, RGBA compositing visually confirmed (caption windows present/absent at t=3.0/6.5 with correct semi-transparent bar and exact time labels), and the proxy-parity PSNR independently reproduced (39.727 dB vs 39.73 recorded). The open region-capture caveat is now measured, not guessed: clipping to the 12.5%-area drawn band does not lower median capture cost (109 ms full vs 109 ms band, IHDR-verified clips) — capture is fixed-overhead bound on this harness, so shrinking the rect is not a lever.

Still pending:

- ~~Migration decision for KapeCut-era Project state: `.kapecut/` handshakes and moved app-data folders.~~ **Decided: fresh start at 0.0.5.** No `kapecut` string remains in `src/`, so nothing reads that path; what a returning user loses is app data only (recent projects, session, settings, handshake), while media and Scenes live in the Project folder and open unchanged. No migration module is being built.
- Ticket-scoped first modules for Nemotron and Solar Mini once they confirm their lanes here.
- ~~Acceptance-harness run against the Step 0 spike output~~ **Done 2026-12-08** — see State above. Boundary: the hybrid VO track is digital silence (`anullsrc`, documented in `results-hybrid.json`), so waveform-sync verification (exit criterion 4) stays unexercised until a real voice-over enters the spike; timings are synthetic shape, not production numbers.

Landed in `f89b20d` with the CLAUDE.md pointer that makes it discoverable. Rule 6 and the acceptance verdict above ride the next commit per rule 2.