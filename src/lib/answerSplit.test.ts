import { describe, it, expect } from 'vitest'
import { answerOptions, answerOutcomes, answerOutcomesSliced, endgameZoneOutcomes, worstCaseLeft, zoneLeftLabel } from './answerSplit'
import type { AnswerOutcome } from './answerSplit'
import { applyFilters } from './elimination'
import { TENTACLE_OUTSIDE, TENTACLE_INSIDE } from './poi'
import type { QuestionRecord, Station } from '../types'
import { countyAt } from './counties'
import { cityAt } from './cities'
import { zipAt } from './zip'
import stationsJson from '../data/stations.json'

const STATIONS = stationsJson as unknown as Station[]
const ZONE = 0.25
const template = (kind: QuestionRecord['kind']): Omit<QuestionRecord, 'params'> => ({
  id: 'preview',
  kind,
  createdAt: 0,
  eliminates: true,
  active: true,
  zoneMi: ZONE,
})
// Downtown Oakland (12th St BART)
const OAK = { lat: 37.8037, lon: -122.2715 }

describe('answerOptions', () => {
  it('flips the binary answer whichever side the form has picked', () => {
    for (const [picked, other] of [['yes', 'no'], ['colder', 'hotter'], ['further', 'closer'], ['larger', 'smaller']]) {
      const keys = answerOptions('radar', { answer: picked }).map((o) => o.key)
      expect(keys).toContain(picked)
      expect(keys).toContain(other)
      expect(keys).toHaveLength(2)
    }
  })

  it('returns nothing for a question without an answer to split', () => {
    expect(answerOptions('photo', { photoTitle: 'x' })).toEqual([])
    expect(answerOptions('traffic', { value: 3 })).toEqual([])
  })

  it('lists every in-range tentacle place plus "not within", ignoring a picked answer', () => {
    const opts = answerOptions('tentacle', {
      poiCat: 'museum', radiusMi: 1, fromLat: OAK.lat, fromLon: OAK.lon, value: 'stale', poiName: 'stale',
    })
    expect(opts.length).toBeGreaterThan(2)
    expect(opts[opts.length - 1].key).toBe(TENTACLE_OUTSIDE)
    expect(opts.every((o) => o.params.value === o.key)).toBe(true)
  })

  it('treats a single in-range place as a within / not-within radar', () => {
    // far out in the play area, no museum within a tenth of a mile
    const opts = answerOptions('tentacle', { poiCat: 'museum', radiusMi: 0.0001, fromLat: OAK.lat, fromLon: OAK.lon })
    expect(opts).toEqual([])
    const one = answerOptions('tentacle', { poiCat: 'museum', radiusMi: 1, fromLat: OAK.lat, fromLon: OAK.lon })
    if (one.length === 2) expect(one.map((o) => o.key)).toEqual([TENTACLE_INSIDE, TENTACLE_OUTSIDE])
  })
})

describe('answerOutcomes', () => {
  it('matches logging each answer for real', () => {
    const params = { lat: OAK.lat, lon: OAK.lon, radiusMiles: 3, answer: 'yes' }
    const outcomes = answerOutcomes(STATIONS, template('radar'), answerOptions('radar', params), ZONE)
    for (const o of outcomes) {
      const real = applyFilters(STATIONS, [{ ...template('radar'), params: o.params }], ZONE).remaining
      expect(o.keep.map((s) => s.id)).toEqual(real.map((s) => s.id))
    }
    const [yes, no] = outcomes
    expect(yes.keep.length).toBeGreaterThan(0)
    expect(no.keep.length).toBeGreaterThan(0)
    // the zone overlaps both answers near the circle's edge, so they can share stations
    expect(yes.keep.length + no.keep.length).toBeGreaterThanOrEqual(STATIONS.length)
    expect(worstCaseLeft(outcomes)).toBe(Math.max(yes.keep.length, no.keep.length))
  })

  it('only counts the stations it is given', () => {
    const some = STATIONS.slice(0, 10)
    const outcomes = answerOutcomes(some, template('radar'), answerOptions('radar', { lat: OAK.lat, lon: OAK.lon, radiusMiles: 500, answer: 'no' }), ZONE)
    expect(outcomes.find((o) => o.key === 'yes')!.keep).toHaveLength(10)
    expect(outcomes.find((o) => o.key === 'no')!.keep).toHaveLength(0)
  })
})

describe('answerOutcomesSliced', () => {
  const sliced = (kind: QuestionRecord['kind'], params: Record<string, unknown>, sliceMs: number) =>
    new Promise<{ outcomes: AnswerOutcome[]; progress: number[] }>((resolve) => {
      const progress: number[] = []
      answerOutcomesSliced(STATIONS, template(kind), answerOptions(kind, params), ZONE, (n) => progress.push(n), (outcomes) =>
        resolve({ outcomes, progress }),
      sliceMs)
    })

  it('gives the same result as counting in one go, across many slices', async () => {
    const cases: [QuestionRecord['kind'], Record<string, unknown>][] = [
      ['radar', { lat: OAK.lat, lon: OAK.lon, radiusMiles: 3, answer: 'yes' }],
      ['measure-airport', { fromLat: OAK.lat, fromLon: OAK.lon, answer: 'closer' }],
      ['tentacle', { poiCat: 'museum', radiusMi: 1, fromLat: OAK.lat, fromLon: OAK.lon }],
    ]
    for (const [kind, params] of cases) {
      const { outcomes, progress } = await sliced(kind, params, 1)
      expect(progress.length).toBeGreaterThan(1)
      const once = answerOutcomes(STATIONS, template(kind), answerOptions(kind, params), ZONE)
      expect(outcomes.map((o) => [o.key, o.keep.map((s) => s.id)])).toEqual(once.map((o) => [o.key, o.keep.map((s) => s.id)]))
    }
  }, 30000)

  it('stops when cancelled', async () => {
    let done = false
    const cancel = answerOutcomesSliced(STATIONS, template('radar'), answerOptions('radar', { lat: OAK.lat, lon: OAK.lon, radiusMiles: 3, answer: 'yes' }), ZONE, () => {}, () => {
      done = true
    }, 0)
    cancel()
    await new Promise((r) => setTimeout(r, 50))
    expect(done).toBe(false)
  })
})

describe('every station survives some answer (Bay Area)', () => {
  // The hider is somewhere, so no station may be ruled out by every answer.
  it('holds for each question type from downtown Oakland', () => {
    const at = { fromLat: OAK.lat, fromLon: OAK.lon }
    const cases: [QuestionRecord['kind'], Record<string, unknown>][] = [
      ['radar', { lat: OAK.lat, lon: OAK.lon, radiusMiles: 5, answer: 'yes' }],
      ['thermometer', { ...at, toLat: OAK.lat + 0.02, toLon: OAK.lon, thermometerMiles: 1, answer: 'hotter' }],
      ['measure-airport', { ...at, answer: 'closer' }],
      ['match-county', { ...at, value: 'Alameda', answer: 'yes' }],
      ['tentacle', { poiCat: 'museum', radiusMi: 1, ...at }],
    ]
    for (const [kind, params] of cases) {
      const outcomes = answerOutcomes(STATIONS, template(kind), answerOptions(kind, params), ZONE)
      expect(outcomes.length, kind).toBeGreaterThan(1)
      const union = new Set(outcomes.flatMap((o) => o.keep.map((s) => s.id)))
      expect(union.size, kind).toBe(STATIONS.length)
    }
  })
})

describe('area answers match logging (Bay Area, land-only)', () => {
  // county / city / ZIP only hold on land, so a station near the water or an
  // area edge is where the preview could drift from a logged answer
  const SEEKERS = {
    oakland: OAK,
    sfEmbarcadero: { lat: 37.7929, lon: -122.3971 },
    alameda: { lat: 37.7652, lon: -122.2416 },
    sanJose: { lat: 37.3297, lon: -121.9024 },
  }
  // the form stores the seeker's own area as `value`
  const KINDS: [QuestionRecord['kind'], string, (p: { lat: number; lon: number }) => string | null][] = [
    ['match-county', 'yes', countyAt],
    ['match-city', 'yes', cityAt],
    ['measure-zip', 'smaller', zipAt],
  ]
  for (const [where, at] of Object.entries(SEEKERS)) {
    it(`from ${where}`, async () => {
      for (const [kind, answer, areaAt] of KINDS) {
        const value = areaAt(at)
        expect(value, `${kind} area`).toBeTruthy()
        const params = { value, fromLat: at.lat, fromLon: at.lon, answer }
        const opts = answerOptions(kind, params)
        expect(opts, kind).toHaveLength(2)
        const outcomes = await new Promise<AnswerOutcome[]>((done) => {
          answerOutcomesSliced(STATIONS, template(kind), opts, ZONE, () => {}, done, 5)
        })
        for (const o of outcomes) {
          const logged = applyFilters(STATIONS, [{ ...template(kind), params: o.params }], ZONE).remaining
          expect(o.keep.map((s) => s.id), `${kind} ${o.key}`).toEqual(logged.map((s) => s.id))
        }
      }
    }, 60000)
  }
})

describe('endgameZoneOutcomes', () => {
  const st = STATIONS[0]
  const endgameTemplate = { ...template('radar'), endgame: true, zoneMi: 1 }

  it('reports the share of the hiding zone each radar answer leaves', () => {
    const params = { lat: st.lat, lon: st.lon, radiusMiles: 0.5, answer: 'yes' }
    const out = endgameZoneOutcomes(st, 1, endgameTemplate, answerOptions('radar', params))
    const yes = out.find((o) => o.key === 'yes')!
    const no = out.find((o) => o.key === 'no')!
    // a half-radius circle at the centre is a quarter of the zone
    expect(yes.zoneLeft).toBeCloseTo(0.25, 1)
    expect(no.zoneLeft).toBeCloseTo(0.75, 1)
    expect(yes.keep).toEqual([st])
    expect(yes.record.params.answer).toBe('yes')
  })

  it('keeps the whole zone, or none of it, for a radar that misses it', () => {
    const params = { lat: st.lat + 1, lon: st.lon, radiusMiles: 1, answer: 'yes' }
    const out = endgameZoneOutcomes(st, 1, endgameTemplate, answerOptions('radar', params))
    expect(out.find((o) => o.key === 'yes')!.keep).toEqual([])
    expect(out.find((o) => o.key === 'no')!.zoneLeft).toBeCloseTo(1, 3)
  })

  it('splits only what logged endgame questions left, adding up to 100%', () => {
    // logged: not within 0.5 mi of the centre, so the inner quarter is gone
    const prior: QuestionRecord = {
      ...endgameTemplate,
      id: 'prior',
      params: { lat: st.lat, lon: st.lon, radiusMiles: 0.5, answer: 'no' },
    }
    // a radar covering half the zone: Yes keeps the 0.5–0.71 mi ring (1/4 of
    // the zone, 1/3 of what's left), No the outer half (2/3 of what's left)
    const params = { lat: st.lat, lon: st.lon, radiusMiles: Math.SQRT1_2, answer: 'yes' }
    const out = endgameZoneOutcomes(st, 1, endgameTemplate, answerOptions('radar', params), [prior])
    const yes = out.find((o) => o.key === 'yes')!
    const no = out.find((o) => o.key === 'no')!
    expect(yes.zoneLeft).toBeCloseTo(1 / 3, 1)
    expect(no.zoneLeft).toBeCloseTo(2 / 3, 1)
    expect(yes.zoneLeft! + no.zoneLeft!).toBeCloseTo(1, 2)
  })

  it('labels small and large shares without rounding to 0% / 100%', () => {
    expect(zoneLeftLabel(0.004)).toBe('<1% of remaining')
    expect(zoneLeftLabel(0.995)).toBe('>99% of remaining')
    expect(zoneLeftLabel(0.37)).toBe('37% of remaining')
  })
})
