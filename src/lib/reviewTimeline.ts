import type { GameState, QuestionRecord, Station } from '../types'
import { applyFilters } from './elimination'
import { defaultHidingRadiusMi } from './hidingZone'
import { ANSWER_WINDOW_MIN, SIZE_PARAMS, type GameSize } from '../data/questionSets'

export const REVIEW_CUTOFF_MIN = { small: 35, medium: 65, large: 270 } as const

export type TimelineEvent =
  | { kind: 'question'; at: number; record: QuestionRecord; left: number; before: number; keptHider: boolean | null }
  | { kind: 'out' | 'back'; at: number; stationId: string; left: number; before: number; keptHider: boolean | null }

// Questions the review counts: ticked in cleanup and not vetoed. Unticking only
// changes the review copy, never the saved game.
export function countedQuestions(game: GameState, excluded: Set<string>): QuestionRecord[] {
  return game.questions.filter((q) => !excluded.has(q.id) && !q.vetoed)
}

// Stations the seekers still believed possible at time t: every counted answer
// logged by then and every hand cross-out in force then (outAt <= t < backAt).
export function remainingAt(
  base: Station[],
  game: GameState,
  questions: QuestionRecord[],
  t: number,
): Station[] {
  const zoneMi = defaultHidingRadiusMi(game.gameSize)
  const out = new Set(
    game.eliminationLog.filter((m) => m.outAt <= t && (m.backAt === undefined || m.backAt > t)).map((m) => m.stationId),
  )
  for (const q of questions) if (q.createdAt <= t) for (const id of ruledOut(base, q, zoneMi)) out.add(id)
  return base.filter((s) => !out.has(s.id))
}

// The review counts a question even if it was switched off in the game. One
// stable copy per record keeps the geometry caches (keyed by record) warm.
const activeCopy = new WeakMap<QuestionRecord, QuestionRecord>()
export function asActive(q: QuestionRecord): QuestionRecord {
  let rec = activeCopy.get(q)
  if (!rec) activeCopy.set(q, (rec = { ...q, active: true }))
  return rec
}

// Each answer rules stations out on its own, so the stations a question
// eliminates are worked out once per record and reused for every timeline row.
const ruledOutCache = new WeakMap<QuestionRecord, WeakMap<Station[], Map<number, Set<string>>>>()
function ruledOut(base: Station[], q: QuestionRecord, zoneMi: number): Set<string> {
  let byBase = ruledOutCache.get(q)
  if (!byBase) ruledOutCache.set(q, (byBase = new WeakMap()))
  let byZone = byBase.get(base)
  if (!byZone) byBase.set(base, (byZone = new Map()))
  let ids = byZone.get(zoneMi)
  if (!ids) {
    ids = applyFilters(base, [asActive(q)], zoneMi).eliminatedByQuestion
    byZone.set(zoneMi, ids)
  }
  return ids
}

// One row per logged question, hand cross-out and put-back, oldest first, with
// how many stations were left before and after it.
export function buildTimeline(
  base: Station[],
  game: GameState,
  excluded: Set<string>,
  hiderStation?: string,
): TimelineEvent[] {
  const questions = countedQuestions(game, excluded)
  type Raw = { at: number; order: number } & (
    | { kind: 'question'; record: QuestionRecord }
    | { kind: 'out' | 'back'; stationId: string }
  )
  const raw: Raw[] = []
  questions.forEach((q, i) => raw.push({ kind: 'question', at: q.createdAt, order: i, record: q }))
  game.eliminationLog.forEach((m, i) => {
    raw.push({ kind: 'out', at: m.outAt, order: 10_000 + i, stationId: m.stationId })
    if (m.backAt !== undefined) raw.push({ kind: 'back', at: m.backAt, order: 20_000 + i, stationId: m.stationId })
  })
  raw.sort((a, b) => a.at - b.at || a.order - b.order)
  const has = (list: Station[]) => (hiderStation ? list.some((s) => s.id === hiderStation) : null)
  let prev = raw.length ? remainingAt(base, game, questions, raw[0].at - 1) : base
  const events: TimelineEvent[] = []
  for (let i = 0; i < raw.length; i++) {
    const r = raw[i]
    // rows at the same instant (a line cross-out) share one count after the last
    const nextAt = raw[i + 1]?.at
    const now = nextAt === r.at ? null : remainingAt(base, game, questions, r.at)
    const after = now ?? prev
    const common = { at: r.at, before: prev.length, left: after.length, keptHider: now ? has(now) : null }
    if (r.kind === 'question') events.push({ ...common, kind: 'question', record: r.record })
    else events.push({ ...common, kind: r.kind, stationId: r.stationId })
    if (now) prev = now
  }
  return events
}

// Seekers can beat the timetable by a little (running, a bus ahead of
// schedule). Up to max(3 min, 20% of the estimate) faster counts as 0 min lost;
// more than that is a schedule mismatch and isn't counted.
export const beatSlackMin = (fastest: number) => Math.max(3, 0.2 * fastest)
export const scheduleMismatch = (fastest: number, took: number) => fastest - took > beatSlackMin(fastest)

// When each question was asked. The game only logs when the answer came in, so
// unless the review or the record says otherwise, assume one answer window
// earlier (5 min; photos 10 min, or 20 in a large game), never before the
// previous question's ask.
export function askTimes(questions: QuestionRecord[], size: GameSize, edited: Record<string, number> = {}): Map<string, number> {
  const out = new Map<string, number>()
  let prev = -Infinity
  for (const q of [...questions].sort((a, b) => a.createdAt - b.createdAt)) {
    const windowMin = q.kind === 'photo' ? SIZE_PARAMS[size].photoAnswerWindowMin : ANSWER_WINDOW_MIN
    const at = edited[q.id] ?? q.askedAt ?? Math.max(prev, q.createdAt - windowMin * 60_000)
    out.set(q.id, at)
    prev = at
  }
  return out
}
