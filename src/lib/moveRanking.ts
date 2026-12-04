import type { LatLng, QuestionKind, QuestionRecord, Station } from '../types'
import { stationPasses } from './elimination'
import { answerOptions } from './answerSplit'
import { haversineMiles } from './geo'
import { cityAt } from './cities'
import { nearestPoi, nearestPoiMiles, poiKey, poiCategoryLabel, QUESTION_POI_CATEGORIES } from './poi'
import { AVAILABLE_MEASURE_FEATURE_KEYS, distanceToFeatureMiles, MEASURE_FEATURE_LABELS } from './measureFeatures'
import { arrivalAt, earliestArrivals, legsTo, walkSeconds, BOARD_BUFFER_S, type DayTimetable } from './transitNetwork'
import { RADAR_OPTIONS } from '../data/questions'

// Postgame move ranking. A move is where the seekers went and the question they
// asked there. Each is scored in minutes, on what the seekers believed when they
// set off: every station still possible is an equally likely hiding spot, a
// question is worth MINUTES_PER_BIT for each bit of information its answer is
// expected to give (hider answering from the station itself), the trip there
// costs its minutes, and every mile left between them and the stations still
// possible (on average) costs what a mile took by transit from where they set
// off (paceFrom), so getting closer counts. The real
// move is ranked against every question the app can score from every station
// they could have gone to instead.
export const MINUTES_PER_BIT = 12
export const MINUTES_PER_MILE = 6 // pace when the timetable can't give one

// Typical minutes per straight-line mile from `from`: the median over stations
// more than 2 miles away of the fastest trip there.
export function paceFrom(from: LatLng, spots: Station[], toStation: Map<string, number>): number {
  const paces = spots
    .map((s) => ({ mi: haversineMiles(from, s), m: toStation.get(s.id) }))
    .filter((x): x is { mi: number; m: number } => x.mi > 2 && x.m !== undefined && Number.isFinite(x.m))
    .map((x) => x.m / x.mi)
    .sort((a, b) => a - b)
  return paces.length ? paces[Math.floor(paces.length / 2)] : MINUTES_PER_MILE
}

const meanMiles = (p: LatLng, believed: Station[]) =>
  believed.reduce((m, s) => m + haversineMiles(p, s), 0) / believed.length

// Questions with an eliminator; the rest are notes and aren't ranked.
const RANKABLE: ReadonlySet<QuestionKind> = new Set<QuestionKind>([
  'radar', 'thermometer', 'match-county', 'match-city', 'match-airport', 'match-namelength', 'match-line',
  'match-poi', 'measure-airport', 'measure-sealevel', 'measure-poi', 'measure-feature', 'measure-zip',
  'tentacle', 'tentacle-line',
])
export const rankable = (q: QuestionRecord) => RANKABLE.has(q.kind) && q.eliminates && !q.curse && !q.vetoed

// Expected bits from splitting `n` equally likely stations into groups.
export function bitsOf(sides: ArrayLike<number | string | boolean>): number {
  const n = sides.length
  if (n < 2) return 0
  const count = new Map<number | string | boolean, number>()
  for (let i = 0; i < n; i++) count.set(sides[i], (count.get(sides[i]) ?? 0) + 1)
  let h = 0
  for (const c of count.values()) h += (c / n) * Math.log2(n / c)
  return h
}

// Which answer the hider would give from each station, for a logged question:
// its first answer passes or not (tentacles: the first place that passes).
export function recordSides(q: QuestionRecord, stations: Station[]): number[] | null {
  const opts = answerOptions(q.kind, q.params)
  if (!opts.length) return null
  const recs = opts.map((o) => ({ ...q, params: o.params, active: true, eliminates: true, vetoed: false }))
  return stations.map((s) => {
    const k = recs.findIndex((r) => stationPasses(s, r, 0))
    return k < 0 ? recs.length : k
  })
}

// Per-station values the candidate questions compare, worked out once.
const memo = new Map<string, Map<string, number | string | null>>()
function val(key: string, s: Station, f: () => number | string | null): number | string | null {
  let m = memo.get(key)
  if (!m) memo.set(key, (m = new Map()))
  if (!m.has(s.id)) m.set(s.id, f())
  return m.get(s.id)!
}

interface Template {
  label: string
  side: (s: Station) => boolean | string | number
}

// Every question the app can score, asked from station c.
function templates(c: Station): Template[] {
  const out: Template[] = RADAR_OPTIONS.map((r) => ({ label: `Radar ${r} mi`, side: (s) => haversineMiles(s, c) <= r }))
  const same = (label: string, key: string, f: (s: Station) => number | string | null) => {
    const mine = val(key, c, () => f(c))
    if (mine != null) out.push({ label, side: (s) => val(key, s, () => f(s)) === mine })
  }
  const closer = (label: string, key: string, f: (s: Station) => number | null) => {
    const mine = val(key, c, () => f(c)) as number | null
    if (mine != null && Number.isFinite(mine))
      out.push({ label, side: (s) => {
        const v = val(key, s, () => f(s)) as number | null
        return v == null || !Number.isFinite(v) ? 'unknown' : v <= mine
      } })
  }
  same('Matching county', 'county', (s) => s.county)
  same('Matching city', 'city', (s) => cityAt(s))
  same('Matching airport', 'airport', (s) => s.nearestAirport)
  same("Matching station's name length", 'namelen', (s) => s.nameLength)
  for (const line of c.lines) out.push({ label: `Matching line (${line})`, side: (s) => s.lines.includes(line) })
  closer('Measuring airport', 'airportMi', (s) => Math.min(...Object.values(s.airportDist)) / 1609.344)
  closer('Measuring sea level', 'elev', (s) => s.elevation)
  for (const cat of QUESTION_POI_CATEGORIES) {
    const name = poiCategoryLabel(cat).toLowerCase()
    same(`Matching ${name}`, `poi:${cat}`, (s) => {
      const p = nearestPoi(s, cat)
      return p ? poiKey(p) : null
    })
    closer(`Measuring ${name}`, `poiMi:${cat}`, (s) => nearestPoiMiles(s, cat))
  }
  for (const f of AVAILABLE_MEASURE_FEATURE_KEYS)
    closer(`Measuring ${MEASURE_FEATURE_LABELS[f].toLowerCase()}`, `feat:${f}`, (s) => distanceToFeatureMiles(s, f))
  return out
}

// Minutes from `from` at t0 (seconds into the day) to every station, the way the
// travel rows count it. Already aboard: any train that left `from` up to 3 min
// earlier may be ridden on.
export function minutesToStations(tt: DayTimetable, from: LatLng, t0: number, aboard: boolean, back = 3 * 60): Map<string, number> {
  const plain = earliestArrivals(tt, from, t0, t0 + 3 * 3600)
  const ride = aboard ? earliestArrivals(tt, from, t0 - back - BOARD_BUFFER_S, t0 + 3 * 3600) : null
  const rideOn: number[] = []
  if (ride)
    for (let s = 0; s < tt.stations.length; s++) {
      if (!Number.isFinite(ride.arr[s])) continue
      const [first, second] = legsTo(tt, ride, s)
      if (first?.kind === 'walk' && first.from === null && walkSeconds(from, tt.stations[first.to]) <= 1 && second?.kind === 'ride') rideOn.push(s)
    }
  const out = new Map<string, number>()
  for (const p of tt.stations) {
    let at = arrivalAt(tt, plain, p).at
    for (const s of rideOn) at = Math.min(at, ride!.arr[s] + walkSeconds(tt.stations[s], p))
    out.set(p.id, Math.max(0, (at - t0) / 60))
  }
  return out
}

export interface MoveRank {
  rank: number // 1 = the best-scoring move
  of: number // moves compared, the real one included
  lost: number // minutes behind the best move
  bits: number
  pace: number // minutes per mile closer to the stations still possible
  left: number // stations believed possible when they set off
  mine: MoveOption // the move they made
  top: MoveOption // the best-scoring move (theirs when rank is 1)
}

// One move's score, broken down: 12 min per bit − trip − pace × average miles left.
export interface MoveOption {
  label: string
  station?: string // candidate station; none for the move they made
  minutes: number
  bits: number
  expectLeft: number // stations left on average once answered
  away: number // pace × average miles to the stations still possible
  score: number
  sides: Record<string, number | string | boolean> // believed station id -> which answer it gives
}

// Average size of the group the answer leaves, every station equally likely.
export function expectedLeft(sides: ArrayLike<number | string | boolean>): number {
  const n = sides.length
  if (!n) return 0
  const count = new Map<number | string | boolean, number>()
  for (let i = 0; i < n; i++) count.set(sides[i], (count.get(sides[i]) ?? 0) + 1)
  let sq = 0
  for (const c of count.values()) sq += c * c
  return sq / n
}

function option(label: string, station: string | undefined, minutes: number, believed: Station[], sides: (number | string | boolean)[], away: number): MoveOption {
  const bits = bitsOf(sides)
  return {
    label,
    station,
    minutes,
    bits,
    expectLeft: expectedLeft(sides),
    away,
    score: MINUTES_PER_BIT * bits - minutes - away,
    sides: Object.fromEntries(believed.map((s, i) => [s.id, sides[i]])),
  }
}

// Rank the real move (question `q` at `spot` after `minutes` of travel) against every
// candidate: each scored question from each station, reached at `toStation`'s
// minutes.
export function rankMove(
  q: QuestionRecord,
  minutes: number,
  spot: LatLng,
  believed: Station[],
  spots: Station[],
  toStation: Map<string, number>,
  pace = MINUTES_PER_MILE,
): MoveRank | null {
  if (believed.length < 2) return null
  const sides = recordSides(q, believed)
  if (!sides) return null
  const bits = bitsOf(sides)
  const score = MINUTES_PER_BIT * bits - minutes - pace * meanMiles(spot, believed)
  let best: { score: number; label: string; at?: Station; minutes: number; side?: (s: Station) => boolean | string | number } = {
    score,
    label: 'the move they made',
    minutes,
  }
  let better = 0
  let of = 1
  for (const c of spots) {
    const m = toStation.get(c.id)
    if (m === undefined || !Number.isFinite(m)) continue
    const away = pace * meanMiles(c, believed)
    for (const t of templates(c)) {
      const v = MINUTES_PER_BIT * bitsOf(believed.map(t.side)) - m - away
      of++
      if (v > score + 0.5) better++
      if (v > best.score) best = { score: v, label: t.label, at: c, minutes: m, side: t.side }
    }
  }
  const mine = option('the move they made', undefined, minutes, believed, sides, pace * meanMiles(spot, believed))
  return {
    rank: better + 1,
    of,
    lost: better ? Math.round(best.score - score) : 0,
    bits,
    pace,
    left: believed.length,
    mine,
    top: best.side && best.at && better > 0 ? option(best.label, best.at.id, best.minutes, believed, believed.map(best.side), pace * meanMiles(best.at, believed)) : mine,
  }
}
