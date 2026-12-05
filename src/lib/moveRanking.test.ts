import { describe, expect, it } from 'vitest'
import { bitsOf, expectedLeft, MINUTES_PER_BIT, MINUTES_PER_MILE, questionKey, rankMove, REACH_MINUTES, roundScore, VETO_MINUTES, type Spot } from './moveRanking'
import type { QuestionRecord, Station } from '../types'

const st = (id: string, lat: number): Station =>
  ({ id, name: id, lat, lon: -122.27, lines: [], airportDist: { OAK: 5000 }, elevation: null, county: 'Alameda', nameLength: 3 }) as unknown as Station
const line = [0, 1, 2, 3, 4, 5, 6, 7].map((i) => st(`s${i}`, 37.8 + i * 0.05))
const here = line[0]
const radar = (radiusMiles: number, lat = 37.8): QuestionRecord =>
  ({ id: 'q', kind: 'radar', createdAt: 0, params: { lat, lon: -122.27, radiusMiles, answer: 'yes' }, eliminates: true, active: true }) as unknown as QuestionRecord
// Only where they stood is reachable, so where they ask doesn't matter.
const stay = new Map([['s0', 0]])

describe('move ranking', () => {
  it('scores an even split as one bit and a one-sided split as none', () => {
    expect(bitsOf([true, true, false, false])).toBe(1)
    expect(bitsOf([true, true, true])).toBe(0)
    expect(bitsOf([1, 2, 3, 4])).toBe(2)
  })

  it('ranks a useless question behind one splitting the stations in half, a bit lost', () => {
    const wasted = rankMove(radar(0.25, 30), 0, here, line, line, stay)!
    expect(wasted.bits).toBe(0)
    expect(wasted.rank).toBeGreaterThan(1)
    expect(wasted.lost).toBe(MINUTES_PER_BIT)
    expect(wasted.top.where).toBe(line[0].name)
    const good = rankMove(radar(12), 0, here, line, line, stay)!
    expect(good.rank).toBe(1)
    expect(good.lost).toBe(0)
  })

  it('charges travel time to the move', () => {
    expect(rankMove(radar(12), 20, here, line, line, stay)!.lost).toBe(20)
  })

  it('counts getting closer to the stations still possible', () => {
    const anywhere = new Map(line.map((s) => [s.id, 0]))
    const r = rankMove(radar(12), 0, here, line, line, anywhere)!
    expect(r.top.where).not.toBe(line[0].name)
    expect(r.lost).toBeGreaterThan(MINUTES_PER_MILE)
    expect(rankMove(radar(12), 0, line[3], line, line, anywhere)!.lost).toBeLessThan(r.lost)
  })

  it('charges re-asking a vetoed question', () => {
    const good = rankMove(radar(12), 0, here, line, line, stay)!
    const again = rankMove(radar(12), 0, here, line, line, stay, MINUTES_PER_MILE, [], undefined, REACH_MINUTES, new Set([questionKey('radar', { radiusMiles: 12 })]))!
    expect(again.mine.veto).toBe(VETO_MINUTES)
    expect(again.mine.score).toBeCloseTo(good.mine.score - VETO_MINUTES)
    expect(again.top.veto).toBe(0)
  })

  it('has nothing to rank with one station left', () => {
    expect(rankMove(radar(12), 0, here, line.slice(0, 1), line, stay)).toBeNull()
  })

  it('averages the stations an answer leaves', () => {
    expect(expectedLeft([true, true, false, false])).toBe(2)
    expect(expectedLeft([true, true, true, false])).toBe(2.5)
  })

  it('breaks the top move down beside the move they made', () => {
    const wasted = rankMove(radar(0.25, 30), 0, here, line, line, stay)!
    expect(wasted.top).not.toBe(wasted.mine)
    expect(wasted.top.score - wasted.mine.score).toBeCloseTo(wasted.lost, 0)
    expect(wasted.mine.expectLeft).toBe(line.length)
    expect(Object.keys(wasted.top.sides)).toHaveLength(line.length)
    const good = rankMove(radar(12), 0, here, line, line, stay)!
    expect(good.top).toBe(good.mine)
  })

  it('tries spots off the stations, thermometers to them, and only ones reachable in time', () => {
    const mid = (minutes: number): Spot => ({ at: { lat: 37.975, lon: -122.27 }, minutes, where: 'mid', key: 'test-mid' })
    const r = rankMove(radar(0.25, 30), 0, here, line, line, new Map(), MINUTES_PER_MILE, [mid(0)])!
    expect(r.rank).toBeGreaterThan(1)
    expect(r.top.where).toBe('mid')
    const withThermo = rankMove(radar(0.25, 30), 0, here, line, line, new Map(), MINUTES_PER_MILE, [mid(0)], here)!
    expect(withThermo.of).toBe(r.of + 1)
    const twice = rankMove(radar(0.25, 30), 0, here, line, line, new Map(), MINUTES_PER_MILE, [mid(0), { ...mid(5), key: 'test-mid-2' }])!
    expect(twice.of).toBe(r.of)
    expect(twice.top.minutes).toBe(0)
    const late = rankMove(radar(0.25, 30), 0, here, line, line, new Map(), MINUTES_PER_MILE, [mid(REACH_MINUTES + 1)])!
    expect(late.of).toBe(1)
  })
})

describe('roundScore', () => {
  it('sums minutes lost and picks the highest-ranked and costliest moves', () => {
    expect(roundScore(new Map())).toBeNull()
    const wasted = rankMove(radar(0.25, 30), 0, here, line, line, new Map(), MINUTES_PER_MILE, [{ at: { lat: 37.975, lon: -122.27 }, minutes: 0, where: 'mid', key: 'test-mid' }])!
    const good = rankMove(radar(12), 0, here, line, line, stay)!
    const s = roundScore(new Map([['a', wasted], ['b', good]]))!
    expect(s.moves).toBe(2)
    expect(s.lost).toBe(wasted.lost)
    expect(s.matched).toBe(1)
    expect(s.highest.id).toBe('b')
    expect(s.costliest?.id).toBe('a')
    expect(s.topBits).toBeGreaterThanOrEqual(s.bits)
    expect(roundScore(new Map([['b', good]]))!.costliest).toBeNull()
  })
})
