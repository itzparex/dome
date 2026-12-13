import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  ALLOWED_LANES,
  ALLOWED_PLAYBOOK_DEPENDENCIES,
  LANE_BUDGET_CAPS,
  classifyChangeScope,
  isProjectQuarantinedForGlobalLessons,
  parseAndValidatePlaybook,
  validateLaneExecutionBudget,
  verifyPinnedProjectPlan,
  type ChangeScopeInput,
  type Lane,
  type LaneExecutionBudgetInput,
} from './main/adaptive/adaptive-plan'
import {
  addNote,
  crossedApart,
  deleteNote,
  editNote,
  mergeNotes,
  notesOnScene,
  parseNotes,
  sceneIndex,
  spanAt,
  spanOf,
  type NewNote,
  type Note,
  type NotesFile,
} from './renderer/notes/notes'
import { frameCount } from './renderer/viewer/project-time'
import { BROKEN_LENGTH, sceneLayout, type SceneState } from './renderer/viewer/scene-layout'

/** Deterministic seeded PRNG (Mulberry32) for reproducible property-style state invariant checks. */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const randInt = (rng: () => number, min: number, max: number): number =>
  Math.floor(rng() * (max - min + 1)) + min

const pick = <T>(rng: () => number, items: readonly T[]): T => items[randInt(rng, 0, items.length - 1)]!

const shuffle = <T>(rng: () => number, items: readonly T[]): T[] => {
  const out = [...items]
  for (let i = out.length - 1; i > 0; i--) {
    const j = randInt(rng, 0, i)
    ;[out[i], out[j]] = [out[j]!, out[i]!]
  }
  return out
}

const sha256 = (data: Buffer | string): string => createHash('sha256').update(data).digest('hex')

describe('state-invariants (seeded property tests)', () => {
  const tempDirs: string[] = []
  const makeTempDir = (prefix: string): string => {
    const dir = mkdtempSync(join(tmpdir(), prefix))
    tempDirs.push(dir)
    return dir
  }

  afterEach(() => {
    while (tempDirs.length) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true })
    }
  })

  it('notes 3-way merge & cut-crossing preserve monotonic IDs, agent done flips, and fail-closed validation across 300 transitions', () => {
    const rng = mulberry32(0xd04e2026)
    const scenePool = ['intro.json', 'hook.mjs', 'demo.json', 'outro.json']
    const T0 = '2026-12-13T10:00:00.000Z'

    let base: NotesFile = parseNotes(null)
    let disk: NotesFile = parseNotes(null)
    const retiredIds = new Set<number>()
    let maxNextSeen = 1

    const makeNewNote = (step: number, order: string[]): NewNote => {
      const fps = rng() < 0.5 ? 30 : 60
      const scene = pick(rng, order)
      const kind = randInt(rng, 0, 3)
      const sceneTime = Number((randInt(rng, 0, 40) / 10).toFixed(2))
      const frame = randInt(rng, 0, 180)
      const time = Number((frame / fps).toFixed(4))
      if (kind === 0) {
        return { text: `pt-${step}`, scene, sceneTime, time, frame, point: { x: randInt(rng, 0, 1080), y: randInt(rng, 0, 1920) } }
      }
      if (kind === 1) {
        return {
          text: `box-${step}`,
          scene,
          sceneTime,
          time,
          frame,
          box: { x: randInt(rng, 0, 500), y: randInt(rng, 0, 900), w: randInt(rng, 10, 400), h: randInt(rng, 10, 400) },
        }
      }
      if (kind === 2) {
        return {
          text: `stroke-${step}`,
          scene,
          sceneTime,
          time,
          frame,
          stroke: [
            { x: randInt(rng, 0, 500), y: randInt(rng, 0, 500) },
            { x: randInt(rng, 0, 500), y: randInt(rng, 0, 500) },
          ],
        }
      }
      const a = randInt(rng, 0, 60)
      const b = a + randInt(rng, 0, 45)
      const span = spanOf(a, b, fps)
      const startIdx = order.indexOf(scene)
      const crosses =
        order.length >= 2 && startIdx >= 0 && startIdx < order.length - 1 && rng() < 0.6
          ? order.slice(startIdx, startIdx + randInt(rng, 2, Math.min(3, order.length - startIdx)))
          : undefined
      return {
        text: `span-${step}`,
        scene,
        sceneTime,
        time: span.start,
        frame: a,
        range: spanAt(span, span.start),
        ...(crosses ? { scenes: crosses } : {}),
      }
    }

    for (let step = 0; step < 300; step++) {
      const orderLen = randInt(rng, 2, 5)
      const order = Array.from({ length: orderLen }, () => pick(rng, scenePool))
      const nowIso = `2026-12-13T10:${String(Math.floor(step / 60)).padStart(2, '0')}:${String(step % 60).padStart(2, '0')}.000Z`

      // Agent may concurrently mutate disk: flip done, rewrite text (stale), or append new Notes >= base.next
      if (rng() < 0.45 && disk.notes.length > 0) {
        const target = pick(rng, disk.notes)
        disk = editNote(disk, target.n, { done: !target.done, text: `agent-text-${step}` }, nowIso)
      }
      if (rng() < 0.2) {
        const syncedDisk = { ...disk, next: Math.max(disk.next, base.next) }
        disk = addNote(syncedDisk, makeNewNote(step, order), nowIso).file
      }

      const rawDisk = JSON.parse(JSON.stringify(disk)) as unknown
      const diskParsed = parseNotes(rawDisk)

      // User starts from base (synced with disk.next before add, matching notes-ui.ts) and performs an action
      let mine: NotesFile = base
      const op = randInt(rng, 0, 3)
      const prevDiskByN = new Map(diskParsed.notes.map((n) => [n.n, n]))
      const prevBaseByN = new Map(base.notes.map((n) => [n.n, n]))

      if (op === 0 || mine.notes.length === 0) {
        const synced = { ...mine, next: Math.max(mine.next, diskParsed.next) }
        const added = addNote(synced, makeNewNote(step, order), nowIso)
        expect(retiredIds.has(added.note.n)).toBe(false)
        mine = added.file
      } else if (op === 1) {
        const target = pick(rng, mine.notes)
        mine = editNote(
          mine,
          target.n,
          rng() < 0.5 ? { text: `user-edit-${step}` } : { done: !target.done, text: `user-edit-${step}` },
          nowIso,
        )
      } else if (op === 2) {
        const target = pick(rng, mine.notes)
        retiredIds.add(target.n)
        mine = deleteNote(mine, target.n)
      } else {
        // Pure reload merge (no user edit)
        mine = base
      }

      const merged = mergeNotes(base, mine, rawDisk)

      // Invariant 1: monotonic next ID & retired IDs never reappear
      expect(merged.next).toBeGreaterThanOrEqual(maxNextSeen)
      expect(merged.next).toBeGreaterThanOrEqual(Math.max(mine.next, diskParsed.next))
      maxNextSeen = merged.next
      for (const n of merged.notes) {
        expect(retiredIds.has(n.n)).toBe(false)
        expect(n.n).toBeLessThan(merged.next)
      }

      // Invariant 2: unique Note numbers and valid round-trip parseNotes
      const ids = merged.notes.map((n) => n.n)
      expect(new Set(ids).size).toBe(ids.length)
      expect(parseNotes(JSON.parse(JSON.stringify(merged)))).toEqual(merged)

      // Invariant 3: 3-way ownership rules (agent owns done flips since base; user owns list/text/other done)
      const mergedByN = new Map(merged.notes.map((n) => [n.n, n]))
      for (const mNote of mine.notes) {
        const out = mergedByN.get(mNote.n)
        expect(out).toBeDefined()
        const bNote = prevBaseByN.get(mNote.n)
        const dNote = prevDiskByN.get(mNote.n)
        expect(out!.text).toBe(mNote.text)
        if (bNote && dNote && bNote.done !== dNote.done) {
          expect(out!.done).toBe(dNote.done)
        } else {
          expect(out!.done).toBe(mNote.done)
        }
      }
      for (const dNote of diskParsed.notes) {
        if (dNote.n >= base.next && !mine.notes.some((m) => m.n === dNote.n)) {
          expect(mergedByN.get(dNote.n)).toEqual(dNote)
        }
      }

      // Invariant 4: cut-crossing & scene deletion matching under randomized Scene orders
      const shuffledOrder = shuffle(rng, order)
      for (const note of merged.notes) {
        const isApart = crossedApart(note, shuffledOrder)
        if (!note.scenes) {
          expect(isApart).toBe(false)
        } else {
          const contiguousMatch = shuffledOrder.some((_, i) =>
            note.scenes!.every((s, k) => shuffledOrder[i + k] === s),
          )
          expect(isApart).toBe(note.scenes[0] !== note.scene || !contiguousMatch)
        }
        const idx = sceneIndex(note, shuffledOrder)
        if (idx >= 0) {
          expect(shuffledOrder[idx]).toBe(note.scene)
        }
      }
      const delIdx = randInt(rng, 0, shuffledOrder.length - 1)
      const delFile = shuffledOrder[delIdx]!
      const repeated = shuffledOrder.filter((f) => f === delFile).length > 1
      const dropped = notesOnScene(merged.notes, delIdx, shuffledOrder)
      for (const n of dropped) {
        expect(sceneIndex(n, shuffledOrder)).toBe(delIdx)
        if (repeated) {
          expect(Boolean(n.scenes) && !crossedApart(n, shuffledOrder)).toBe(true)
        }
      }

      base = merged
      disk = merged
    }

    // Fail-closed rejection on malformed versions and duplicate IDs
    const { note: sampleA } = addNote(parseNotes(null), { text: 'a', scene: 's1.json', sceneTime: 0.1, time: 0.1, frame: 3, point: { x: 1, y: 2 } }, T0)
    const sampleB: Note = { ...sampleA, n: sampleA.n }
    expect(() => parseNotes({ version: 2, next: 3, notes: [sampleA] })).toThrow('version 2')
    expect(() => parseNotes({ version: 1, next: 3, notes: [sampleA, sampleB] })).toThrow('two Notes')
    expect(() => mergeNotes(base, base, { version: 99, next: 1, notes: [] })).toThrow('version 99')
    expect(() => mergeNotes(base, base, { version: 1, next: 3, notes: [sampleA, sampleB] })).toThrow('two Notes')
    expect(mergeNotes(base, base, null)).toEqual(base)
  })

  it('timeline sceneLayout preserves monotonic bounds, locate clamping, BROKEN_LENGTH, and loading flag guard across 300 layouts', () => {
    const rng = mulberry32(0x51a7e202)
    const fileNames = ['a.json', 'b.mjs', 'c.json', 'd.html', 'e.json', 'a.json']

    for (let trial = 0; trial < 300; trial++) {
      const fps = rng() < 0.5 ? 30 : 60
      const count = randInt(rng, 1, 8)
      const states: SceneState[] = Array.from({ length: count }, (_, idx) => {
        const file = `scene-${idx}-${pick(rng, fileNames)}`
        const kind = randInt(rng, 0, 3)
        if (kind === 0) return { file } // loading
        if (kind === 1) return { file, error: 'boom' } // failed before opening
        const total = Number((randInt(rng, 5, 60) / 10).toFixed(2))
        if (kind === 2) return { file, total, error: 'boom' } // failed after opening
        return { file, total } // settled
      })

      const layout = sceneLayout(states, fps)
      const rows = layout.rows()
      expect(rows).toHaveLength(states.length)

      const expectedSettled = states.every((s) => s.total !== undefined || Boolean(s.error))
      expect(layout.settled).toBe(expectedSettled)

      let expectedFrames = 0
      for (let i = 0; i < states.length; i++) {
        const s = states[i]!
        const expectedLen = s.total ?? (s.error ? BROKEN_LENGTH : 0)
        expect(rows[i]!.len).toBe(expectedLen)
        expect(rows[i]!.start).toBe(layout.sceneStart(i))
        expect(rows[i]!.end).toBe(layout.sceneEnd(i))
        expect(layout.sceneStart(i)).toBeLessThanOrEqual(layout.sceneEnd(i))
        if (i === 0) expect(layout.sceneStart(i)).toBe(0)
        else expect(layout.sceneStart(i)).toBe(layout.sceneEnd(i - 1))
        expectedFrames += frameCount(expectedLen, fps)
      }
      expect(layout.frames).toBe(expectedFrames)
      expect(layout.sceneEnd(states.length - 1)).toBe(layout.duration)

      // locate(t) clamps inside [0, scenes.length - 1] for negative, interior, and past-end timestamps
      const probeTimes = [-10, -0.01, 0, layout.duration / 2, layout.duration, layout.duration + 25]
      for (const t of probeTimes) {
        const loc = layout.locate(t)
        expect(loc.scene).toBeGreaterThanOrEqual(0)
        expect(loc.scene).toBeLessThan(states.length)
        expect(loc.file).toBe(states[loc.scene]!.file)
        expect(loc.sceneTime).toBeGreaterThanOrEqual(0)
        if (layout.frames > 0) {
          expect(layout.sceneEnd(loc.scene)).toBeGreaterThan(layout.sceneStart(loc.scene))
        }
      }

      // scenesIn never includes zero-frame loading scenes
      const inRange = layout.scenesIn({ start: 0, end: Math.max(0.1, layout.duration + 1) })
      for (const f of inRange) {
        const matching = rows.filter((r) => r.file === f)
        expect(matching.some((r) => r.end > r.start)).toBe(true)
      }

      // flag(note, span) NEVER flags 'past the Project end' while settled === false
      const targetIdx = randInt(rng, 0, states.length - 1)
      const targetFile = states[targetIdx]!.file
      const hugeSpan = { start: 0, end: layout.duration + 120 }
      const flagRes = layout.flag({ scene: targetFile, sceneTime: 0 }, hugeSpan)
      if (!layout.settled) {
        expect(flagRes).not.toBe('past the Project end')
      } else {
        expect(flagRes).toBe('past the Project end')
      }
      expect(layout.flag({ scene: 'missing-scene.json', sceneTime: 0 }, hugeSpan)).toBe('Scene not in the Project')
    }
  })

  it('ADR 0010 lane budgets, change scope classification, and 1-byte tamper verification fail closed across 300+ fuzz cases', async () => {
    const rng = mulberry32(0xad20010)
    const majorBooleans: ReadonlyArray<keyof ChangeScopeInput> = [
      'changesMessage',
      'changesBrand',
      'changesVisualStyle',
      'changesSecurity',
      'changesNetworkAccess',
      'changesStoredData',
      'changesProjectStructure',
      'changesConceptOrPaletteOrFont',
      'changesResolutionOrFpsOrAspect',
      'sceneCountChanged',
      'externalGenerativeApiUsed',
      'exceedsLaneCap',
      'entersDeepRnd',
      'writesLayer1Or2Or3',
      'untrustedProjectWritesPendingLesson',
    ]

    // 1. Fuzz validateLaneExecutionBudget & classifyChangeScope (300 iterations)
    for (let i = 0; i < 300; i++) {
      const lane: Lane = pick(rng, ALLOWED_LANES)
      const cap = LANE_BUDGET_CAPS[lane]
      const rexApproved = rng() < 0.35 ? true : rng() < 0.5 ? false : undefined
      const separatelyBilledApiUsed = rng() < 0.3
      const researchQueries = cap.maxResearchQueries === null ? randInt(rng, 0, 20) : randInt(rng, 0, cap.maxResearchQueries + 2)
      const researchSeconds = cap.maxResearchSeconds === null ? randInt(rng, 0, 300) : randInt(rng, 0, cap.maxResearchSeconds + 30)
      const workers = randInt(rng, 0, cap.maxWorkers + 2)
      const fixMinutes = Number((rng() * (cap.maxFixMinutes + 5)).toFixed(2))
      const buildMinutes = Number((rng() * (cap.maxBuildMinutes + 5)).toFixed(2))
      const spendUsd = Number((rng() * (cap.maxSpendUsd + 1.5)).toFixed(2))

      const input: LaneExecutionBudgetInput = {
        lane,
        researchQueries,
        researchSeconds,
        workers,
        fixMinutes,
        buildMinutes,
        spendUsd,
        rexApproved,
        separatelyBilledApiUsed,
      }
      const budgetRes = validateLaneExecutionBudget(input)

      const exceeds =
        (cap.maxResearchQueries !== null && researchQueries > cap.maxResearchQueries) ||
        (cap.maxResearchSeconds !== null && researchSeconds > cap.maxResearchSeconds) ||
        workers > cap.maxWorkers ||
        fixMinutes > cap.maxFixMinutes ||
        buildMinutes > cap.maxBuildMinutes ||
        spendUsd > cap.maxSpendUsd
      const needsRex = (cap.requiresPreApproval || separatelyBilledApiUsed) && rexApproved !== true

      expect(budgetRes.ok).toBe(!exceeds && !needsRex)
      if (needsRex) expect(budgetRes.ok).toBe(false)
      if (!budgetRes.ok) expect(budgetRes.violations.length).toBeGreaterThan(0)

      // Major boolean trigger invariant
      const triggerKey = pick(rng, majorBooleans)
      const majorRes = classifyChangeScope({
        durationDeltaSec: 0.1,
        copyLengthChangeRatio: 0.01,
        newDependenciesCount: 0,
        tier2AddedCount: 0,
        totalTier2Scenes: 1,
        [triggerKey]: true,
      })
      expect(majorRes.scope).toBe('Major')
      expect(majorRes.reasons).toContain(triggerKey)

      // Small-bounded change invariant
      const smallInput: ChangeScopeInput = {
        durationDeltaSec: Number(((rng() - 0.5) * 1.0).toFixed(3)), // strictly in [-0.5, 0.5]
        copyLengthChangeRatio: Number((rng() * 0.05).toFixed(4)),
        newDependenciesCount: 0,
        tier2AddedCount: 0,
        totalTier2Scenes: randInt(rng, 0, 2),
      }
      expect(classifyChangeScope(smallInput)).toEqual({ scope: 'Small', reasons: [] })
    }

    // 2. Fuzz 1-byte tampers across pinned playbooks (body + frontmatter) using temp domeHome
    const projectDir = makeTempDir('dome-state-inv-proj-')
    const domeHome = makeTempDir('dome-state-inv-home-')
    const playbooksDir = join(domeHome, 'playbooks')
    mkdirSync(join(projectDir, '.dome'), { recursive: true })
    mkdirSync(playbooksDir, { recursive: true })

    for (let trial = 0; trial < 40; trial++) {
      const id = `style-${trial}`
      const version = `1.${trial % 5}.${trial % 3}`
      const lane: Lane = trial % 2 === 0 ? 'fast' : 'standard'
      const dep = pick(rng, ALLOWED_PLAYBOOK_DEPENDENCIES)
      const body = `# Style ${trial}\n\nRule line ${trial} with spacing 24px and caption pacing.\n`
      const contentSha = sha256(body)
      const raw = [
        '---',
        `id: ${id}`,
        `version: ${version}`,
        `content_sha256: ${contentSha}`,
        `lane: ${lane}`,
        `dependencies: ["${dep}"]`,
        `description: Preset rule ${trial}`,
        '---',
        body,
      ].join('\n')
      const rawBuf = Buffer.from(raw, 'utf8')
      const fileSha = sha256(rawBuf)
      const pbPath = join(playbooksDir, `${id}@${version}.md`)
      const planPath = join(projectDir, '.dome', 'plan.json')

      writeFileSync(pbPath, rawBuf)
      writeFileSync(
        planPath,
        JSON.stringify({
          version: 1,
          trust: 'local',
          lane,
          playbooks: [{ id, version, sha256: fileSha }],
        }),
      )

      const validParsed = parseAndValidatePlaybook(rawBuf, id, version)
      expect(validParsed.ok).toBe(true)
      const validPlan = await verifyPinnedProjectPlan(projectDir, { domeHome })
      expect(validPlan.ok).toBe(true)

      // Flip 1 byte at a random position (frontmatter OR body) -> verifyPinnedProjectPlan MUST fail closed with playbook_pin_mismatch
      const tampered = Buffer.from(rawBuf)
      const bodyStart = raw.indexOf('\n---\n', 3) + 5
      const tamperInBody = trial % 2 === 0
      const idx = tamperInBody
        ? randInt(rng, bodyStart, tampered.length - 1)
        : randInt(rng, 0, bodyStart - 1)
      tampered[idx] = tampered[idx] === 0x58 ? 0x59 : 0x58 // 'X' vs 'Y', guaranteed 1-byte mutation
      writeFileSync(pbPath, tampered)

      const tamperedPlan = await verifyPinnedProjectPlan(projectDir, { domeHome })
      expect(tamperedPlan.ok).toBe(false)
      expect(tamperedPlan.plan).toBeNull()
      expect(tamperedPlan.issues.some((iss) => iss.code === 'playbook_pin_mismatch')).toBe(true)

      if (tamperInBody) {
        expect(parseAndValidatePlaybook(tampered, id, version).ok).toBe(false)
      }
    }

    // 3. Quarantine fail-closed checks (external trust, symlink, malformed plan.json)
    const extProj = makeTempDir('dome-state-inv-ext-')
    mkdirSync(join(extProj, '.dome'), { recursive: true })
    writeFileSync(join(extProj, '.dome', 'plan.json'), JSON.stringify({ version: 1, trust: 'external', playbooks: [] }))
    expect(isProjectQuarantinedForGlobalLessons(extProj)).toBe(true)

    const localProj = makeTempDir('dome-state-inv-local-')
    mkdirSync(join(localProj, '.dome'), { recursive: true })
    writeFileSync(join(localProj, '.dome', 'plan.json'), JSON.stringify({ version: 1, trust: 'local', playbooks: [] }))
    expect(isProjectQuarantinedForGlobalLessons(localProj)).toBe(false)
    expect(isProjectQuarantinedForGlobalLessons(localProj, { trustOverride: 'external' })).toBe(true)

    const symProj = makeTempDir('dome-state-inv-sym-')
    mkdirSync(join(symProj, '.dome'), { recursive: true })
    symlinkSync(join(localProj, '.dome', 'plan.json'), join(symProj, '.dome', 'plan.json'))
    expect(isProjectQuarantinedForGlobalLessons(symProj)).toBe(true)
  })
})
