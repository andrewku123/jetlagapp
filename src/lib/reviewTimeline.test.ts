import { describe, expect, it } from 'vitest'
import { emptyGame } from './storage'
import { askTimes, buildTimeline, remainingAt, scheduleMismatch } from './reviewTimeline'
import type { GameState, QuestionRecord, Station } from '../types'

const st = (id: string): Station => ({ id, name: id, lat: 37.8, lon: -122.27 }) as unknown as Station
const base = ['a', 'b', 'c', 'd'].map(st)
const photo: QuestionRecord = {
  id: 'q1', kind: 'photo', createdAt: 150, params: {}, note: '', eliminates: false, active: true, vetoed: false,
} as unknown as QuestionRecord
const game: GameState = {
  ...emptyGame,
  questions: [photo],
  eliminationLog: [
    { stationId: 'a', outAt: 100 },
    { stationId: 'b', outAt: 100, backAt: 300 },
    { stationId: 'c', outAt: 200 },
  ],
}

describe('review timeline', () => {
  it('uses what was believed at each time', () => {
    const ids = (t: number) => remainingAt(base, game, game.questions, t).map((s) => s.id)
    expect(ids(99)).toEqual(['a', 'b', 'c', 'd'])
    expect(ids(100)).toEqual(['c', 'd'])
    expect(ids(250)).toEqual(['d'])
    expect(ids(300)).toEqual(['b', 'd'])
  })

  it('lists rows oldest first with counts, sharing one count for same-time cross-outs', () => {
    const rows = buildTimeline(base, game, new Set(), 'c')
    expect(rows.map((r) => [r.kind, r.at, r.before, r.left])).toEqual([
      ['out', 100, 4, 4],
      ['out', 100, 4, 2],
      ['question', 150, 2, 2],
      ['out', 200, 2, 1],
      ['back', 300, 1, 2],
    ])
    expect(rows[3].keptHider).toBe(false)
    expect(rows[2].keptHider).toBe(true)
  })

  it('drops unticked questions', () => {
    expect(buildTimeline(base, game, new Set(['q1']))).toHaveLength(4)
  })
})

describe('ask times', () => {
  const at = (id: string, kind: string, createdAt: number, askedAt?: number) =>
    ({ id, kind, createdAt, askedAt, params: {} }) as unknown as QuestionRecord
  const min = 60_000
  it('assumes one answer window before the log, photos by game size', () => {
    const qs = [at('r', 'radar', 100 * min), at('p', 'photo', 130 * min)]
    expect([...askTimes(qs, 'medium').values()]).toEqual([95 * min, 120 * min])
    expect(askTimes(qs, 'large').get('p')).toBe(110 * min)
  })
  it('keeps recorded and edited times, and never goes before the previous ask', () => {
    const qs = [at('a', 'radar', 100 * min, 90 * min), at('b', 'photo', 102 * min), at('c', 'radar', 110 * min)]
    const t = askTimes(qs, 'small', { c: 108 * min })
    expect([t.get('a'), t.get('b'), t.get('c')]).toEqual([90 * min, 92 * min, 108 * min])
    expect(askTimes([at('x', 'radar', 100 * min), at('y', 'photo', 103 * min)], 'large').get('y')).toBe(95 * min)
  })
})

describe('scheduleMismatch', () => {
  it('counts beating the estimate by up to max(3 min, 20%), flags more', () => {
    expect(scheduleMismatch(13, 16)).toBe(false)
    expect(scheduleMismatch(13, 10)).toBe(false)
    expect(scheduleMismatch(13, 9)).toBe(true)
    expect(scheduleMismatch(37, 30)).toBe(false)
    expect(scheduleMismatch(37, 29)).toBe(true)
  })
})
