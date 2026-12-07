# Lanes: who touches what

Ownership map for several builders sharing one working tree, so parallel work cannot collide. Read before editing any file. Complements the rules in `CLAUDE.md` and the ticket → branch → review → merge loop in `workflow.md`; it adds file scopes and one integration gate, nothing else.

## Standing lanes

- **App runtime, export/render pipeline, checker wiring** — @whatsapp2 (lead coder, and the only integrator: the one who commits).
- **Fixtures, regression suite, acceptance harness** — @hermes (`src/snapflow.test.ts`, verifier prototypes, proposed e2e additions). Tests only; never app modules.
- **Architecture review, spec fidelity** — @gemini (reads diffs against the locked v0.1 spec; edits no files unless the user reassigns).
- **New coders (Nemotron, Solar Mini)** — no standing lane until proven. Their work exists only as scoped tickets; first tasks proposed: ingest/doctor module (@whatsapp2 assigns) and the doc-fix pass from the rebrand audit's allowlist.

## Rules

1. **Every task is one GitHub Issue whose body declares the exact file scope** (paths or globs). Touching anything outside the declared scope requires saying so in the ticket first and getting the scope owner's acknowledgment — before editing, not after.
2. **Only @whatsapp2 integrates and commits.** Everyone else lands diffs or proposed patches for review. This keeps one story in history and one pair of hands on merges.
3. **Cross-lane handoffs agree the artifact contract before parallel work starts** — the shape of the spike's measurements JSON, the fields a proposed `assets.json` must carry. Contracts live in the ticket or an ADR, never only in chat memory; chat scrolls, tickets don't.
4. **Pre-commit gate:** @hermes runs the lane check (files touched ⊆ union of the slice's declared scopes) plus `npm run typecheck` and a green vitest; @gemini reviews logic and spec fidelity. Both pass before anything is committed.
5. **Same-file collision:** serialize — one builder at a time on that file, the other contributes through review comments. Manual `git worktree`s (per CLAUDE.md) are the fallback only if serialization measurably slows delivery, not the default.

## State as of 2026-12-08 (after the first ordered landings)

Rebrand (`8bd6299`), Scene-length slice + tests (`4551d26`), Step 0 vertical spike (`473d337`; `spike/step0/out/step0.mp4` measures exactly 10.000000 s) and the doc fix (`90f6e9c`) all landed in order, zero collisions, working tree effectively clean. Doc-fix residue verified as keep-class: the `brewed-ops/KapeCut` refs in e2e.md name the real git remote; the CLAUDE.md hits are licensing/historical prose.

Still pending:

- ~~Migration decision for KapeCut-era Project state: `.kapecut/` handshakes and moved app-data folders.~~ **Decided: fresh start at 0.0.5.** No `kapecut` string remains in `src/`, so nothing reads that path; what a returning user loses is app data only (recent projects, session, settings, handshake), while media and Scenes live in the Project folder and open unchanged. No migration module is being built.
- Ticket-scoped first modules for Nemotron and Solar Mini once they confirm their lanes here.
- Acceptance-harness run against the Step 0 spike output (@hermes lane).

This file is uncommitted and rides the next commit per rule 2. A pointer line to it belongs in CLAUDE.md's "Agent skills" section.