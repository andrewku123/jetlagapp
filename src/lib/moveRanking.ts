import type { LatLng, QuestionKind, QuestionRecord, Station } from '../types'
import { stationPasses } from './elimination'
import { answerOptions } from './answerSplit'
import { haversineMiles } from './geo'
import { cityAt } from './cities'
import { nearestPoi, nearestPoiMiles, poiKey, poiCategoryLabel, QUESTION_POI_CATEGORIES } from './poi'
import { AVAILABLE_MEASURE_FEATURE_KEYS, distanceToFeatureMiles, MEASURE_FEATURE_LABELS } from './measureFeatures'
import { arrivalAt, earliestArrivals, legsTo, walkSeconds, BOARD_BUFFER_S, type Arrivals, type DayTimetable } from './transitNetwork'
import { RADAR_OPTIONS, THERMOMETER_OPTIONS } from '../data/questions'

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
export const MINUTES_PER_BIT = 18 // measured: 11/29 games averaged ~18 min per question before endgame (13 gaps, 235 min)
export const VETO_MINUTES = MINUTES_PER_BIT // re-asking a question the hider already vetoed
export const MINUTES_PER_MILE = 6 // pace when the timetable can't give one
export const REACH_MINUTES = 60 // alternatives: every spot reachable this soon after setting off, waits for trains included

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
// What makes two asks the same question for a veto: its kind and size or
// category (radar radius, thermometer distance, place type, border feature).
export function questionKey(kind: QuestionKind, params: Record<string, unknown>): string {
  return `${kind}:${String(params.radiusMiles ?? params.distanceMiles ?? params.poiCat ?? params.feature ?? '')}`
}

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

// Per-spot values the candidate questions compare, worked out once.
const memo = new Map<string, Map<string, number | string | null>>()
function val(key: string, id: string, f: () => number | string | null): number | string | null {
  let m = memo.get(key)
  if (!m) memo.set(key, (m = new Map()))
  if (!m.has(id)) m.set(id, f())
  return m.get(id)!
}

// The question as the app would log it, without its answer: `yes` is the answer
// of stations whose side is true, `no` of those whose side is false.
export interface AltQuestion {
  kind: QuestionKind
  params: Record<string, unknown>
  yes: string
  no: string
}

interface Template {
  label: string
  side: (s: Station) => boolean | string | number
  q: AltQuestion
}

// A place a move could be made from: a station, a point a short walk from one,
// or a point on the track as a train passes it, reached after `minutes`.
export interface Spot {
  at: LatLng
  minutes: number
  where: string
  key: string // memo key: the station id, or a fixed id for the point
  station?: Station
}

export const GRID_STEP_MI = 0.1
export const GRID_RADIUS_MI = 0.25 // a short walk off the station
export const TRACK_STEP_MI = 0.5 // spacing of points on the track between stations

// Every question the app can score, asked from spot c. Off a station only the
// questions that depend on where you stand (radar, city, places, borders).
function templates(c: Spot): Template[] {
  const at = c.at
  const fromHere = { fromLat: at.lat, fromLon: at.lon }
  const out: Template[] = RADAR_OPTIONS.map((r) => ({
    label: `Radar ${r} mi`,
    side: (s) => haversineMiles(s, at) <= r,
    q: { kind: 'radar', params: { lat: at.lat, lon: at.lon, radiusMiles: r }, yes: 'yes', no: 'no' },
  }))
  const same = (label: string, key: string, f: (p: LatLng) => number | string | null, kind: QuestionKind, params: (mine: number | string) => Record<string, unknown> = (v) => ({ value: v })) => {
    const mine = val(key, c.key, () => f(at))
    if (mine != null)
      out.push({ label, side: (s) => val(key, s.id, () => f(s)) === mine, q: { kind, params: { ...fromHere, ...params(mine) }, yes: 'yes', no: 'no' } })
  }
  const closer = (label: string, key: string, f: (p: LatLng) => number | null, kind: QuestionKind, params: (mine: number) => Record<string, unknown> = () => ({})) => {
    const mine = val(key, c.key, () => f(at)) as number | null
    if (mine != null && Number.isFinite(mine))
      out.push({
        label,
        side: (s) => {
          const v = val(key, s.id, () => f(s)) as number | null
          return v == null || !Number.isFinite(v) ? 'unknown' : v <= mine
        },
        q: { kind, params: { ...fromHere, ...params(mine) }, yes: 'closer', no: 'further' },
      })
  }
  const st = c.station
  if (st) {
    const of = (f: (s: Station) => number | string | null) => (p: LatLng) => f(p as Station)
    same('Matching county', 'county', of((s) => s.county), 'match-county')
    same('Matching airport', 'airport', of((s) => s.nearestAirport), 'match-airport')
    same("Matching station's name length", 'namelen', of((s) => s.nameLength), 'match-namelength')
    for (const line of st.lines)
      out.push({ label: `Matching line (${line})`, side: (s) => s.lines.includes(line), q: { kind: 'match-line', params: { value: line }, yes: 'yes', no: 'no' } })
    closer('Measuring airport', 'airportMi', of((s) => Math.min(...Object.values(s.airportDist)) / 1609.344) as (p: LatLng) => number | null, 'measure-airport')
    closer('Measuring sea level', 'elev', of((s) => s.elevation) as (p: LatLng) => number | null, 'measure-sealevel', (v) => ({ value: v }))
  }
  same('Matching city', 'city', (p) => cityAt(p), 'match-city')
  for (const cat of QUESTION_POI_CATEGORIES) {
    const name = poiCategoryLabel(cat).toLowerCase()
    same(`Matching ${name}`, `poi:${cat}`, (p) => {
      const n = nearestPoi(p, cat)
      return n ? poiKey(n) : null
    }, 'match-poi', () => ({ poiCat: cat }))
    closer(`Measuring ${name}`, `poiMi:${cat}`, (p) => nearestPoiMiles(p, cat), 'measure-poi', () => ({ poiCat: cat }))
  }
  for (const f of AVAILABLE_MEASURE_FEATURE_KEYS)
    closer(`Measuring ${MEASURE_FEATURE_LABELS[f].toLowerCase()}`, `feat:${f}`, (p) => distanceToFeatureMiles(p, f), 'measure-feature', () => ({ feature: f }))
  return out
}

// A thermometer started where the seekers set off and ended at spot c: the
// answer is whether the hider is nearer the end. Needs the shortest distance.
function thermometer(from: LatLng, c: Spot): Template | null {
  const d = haversineMiles(from, c.at)
  const size = [...THERMOMETER_OPTIONS].reverse().find((o) => d >= o)
  if (size === undefined) return null
  return {
    label: `Thermometer ${size} mi`,
    side: (s) => haversineMiles(s, c.at) < haversineMiles(s, from),
    q: { kind: 'thermometer', params: { fromLat: from.lat, fromLon: from.lon, toLat: c.at.lat, toLon: c.at.lon, distanceMiles: size }, yes: 'hotter', no: 'colder' },
  }
}

const COMPASS = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW']
const MI_LAT = 69.0

// The grid of points a short walk off each reachable station, reached by walking
// on from the station, and the points along the track every TRACK_STEP_MI,
// reached when the first train the seekers could be on passes them.
export function offStationSpots(
  tt: DayTimetable,
  from: LatLng,
  t0: number,
  aboard: boolean,
  stations: Station[],
  toStation: Map<string, number>,
  within = REACH_MINUTES,
  back = 3 * 60,
): Spot[] {
  const out: Spot[] = []
  const r = Math.round(GRID_RADIUS_MI / GRID_STEP_MI)
  for (const st of stations) {
    const m = toStation.get(st.id)
    if (m === undefined || !Number.isFinite(m)) continue
    const lonMi = MI_LAT * Math.cos((st.lat * Math.PI) / 180)
    for (let dy = -r; dy <= r; dy++)
      for (let dx = -r; dx <= r; dx++) {
        const mi = Math.hypot(dx, dy) * GRID_STEP_MI
        if (!mi || mi > GRID_RADIUS_MI + 1e-9) continue
        const at = { lat: st.lat + (dy * GRID_STEP_MI) / MI_LAT, lon: st.lon + (dx * GRID_STEP_MI) / lonMi }
        const dir = COMPASS[Math.round(((Math.atan2(dx, dy) * 180) / Math.PI + 360) / 45) % 8]
        const minutes = m + walkSeconds(st, at) / 60
        if (minutes > within) continue
        out.push({ at, minutes, where: `${mi.toFixed(1)} mi ${dir} of ${st.name}`, key: `g:${st.id}:${dx}:${dy}` })
      }
  }
  const byId = new Map(stations.map((s) => [s.id, s]))
  const name = (i: number) => byId.get(tt.stations[i].id)?.name ?? tt.stations[i].id
  const best = new Map<string, Spot>()
  const scan = (a: Arrivals, ok: (board: number) => boolean) => {
    for (let i = 0; i < tt.dep.length; i++) {
      if (tt.dep[i] < t0 - back - BOARD_BUFFER_S) continue
      if (tt.dep[i] > t0 + within * 60) break
      const b = a.boardConn[tt.trip[i]]
      if (b < 0 || b > i || !ok(b)) continue
      const p = tt.stations[tt.from[i]]
      const q = tt.stations[tt.to[i]]
      const n = Math.floor(haversineMiles(p, q) / TRACK_STEP_MI)
      for (let k = 1; k <= n; k++) {
        const f = k / (n + 1)
        const at = tt.dep[i] + f * (tt.arr[i] - tt.dep[i])
        if (at < t0) continue
        const key = `t:${p.id}:${q.id}:${k}`
        const minutes = (at - t0) / 60
        if (minutes > within) continue
        if ((best.get(key)?.minutes ?? Infinity) <= minutes) continue
        best.set(key, {
          at: { lat: p.lat + f * (q.lat - p.lat), lon: p.lon + f * (q.lon - p.lon) },
          minutes,
          where: `on the ${tt.tripRoute[tt.trip[i]]} between ${name(tt.from[i])} and ${name(tt.to[i])}`,
          key,
        })
      }
    }
  }
  scan(earliestArrivals(tt, from, t0, t0 + within * 60), (b) => tt.dep[b] >= t0)
  if (aboard)
    scan(earliestArrivals(tt, from, t0 - back - BOARD_BUFFER_S, t0 + within * 60), (b) => walkSeconds(from, tt.stations[tt.from[b]]) <= 1)
  out.push(...best.values())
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

// One move's score, broken down: MINUTES_PER_BIT per bit − trip − pace × average miles left.
export interface MoveOption {
  label: string
  where?: string // where the candidate is asked (a thermometer's end); none for the move they made
  at?: LatLng
  question?: AltQuestion
  minutes: number
  bits: number
  expectLeft: number // stations left on average once answered
  away: number // pace × average miles to the stations still possible
  veto: number // minutes charged for re-asking a question the hider vetoed earlier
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

function option(label: string, spot: Spot | undefined, minutes: number, believed: Station[], sides: (number | string | boolean)[], away: number, veto: number, question?: AltQuestion): MoveOption {
  const bits = bitsOf(sides)
  return {
    label,
    question,
    where: spot?.where,
    at: spot?.at,
    minutes,
    bits,
    expectLeft: expectedLeft(sides),
    away,
    veto,
    score: MINUTES_PER_BIT * bits - minutes - away - veto,
    sides: Object.fromEntries(believed.map((s, i) => [s.id, sides[i]])),
  }
}

// Rank the real move (question `q` at `spot` after `minutes` of travel) against every
// candidate: each scored question from each station (reached at `toStation`'s
// minutes) and each off-station spot, plus a thermometer from `from` to each of
// them. Only spots reachable within REACH_MINUTES count.
export function rankMove(
  q: QuestionRecord,
  minutes: number,
  spot: LatLng,
  believed: Station[],
  spots: Station[],
  toStation: Map<string, number>,
  pace = MINUTES_PER_MILE,
  extra: Spot[] = [],
  from?: LatLng,
  within = REACH_MINUTES,
  vetoed: ReadonlySet<string> = new Set(),
): MoveRank | null {
  if (believed.length < 2) return null
  const sides = recordSides(q, believed)
  if (!sides) return null
  const bits = bitsOf(sides)
  const vetoOf = (kind: QuestionKind, params: Record<string, unknown>) => (vetoed.has(questionKey(kind, params)) ? VETO_MINUTES : 0)
  const myVeto = vetoOf(q.kind, q.params)
  const score = MINUTES_PER_BIT * bits - minutes - pace * meanMiles(spot, believed) - myVeto
  let best: { score: number; t?: Template; c?: Spot; away: number; veto: number } = { score, away: 0, veto: 0 }
  const all: Spot[] = []
  for (const c of spots) {
    const m = toStation.get(c.id)
    if (m !== undefined && m <= within) all.push({ at: c, minutes: m, where: c.name, key: c.id, station: c })
  }
  all.push(...extra.filter((c) => c.minutes <= within))
  // One choice per question type and split: the same split from nearby spots
  // counts once, at its best spot; moves that rule nothing out don't count.
  const choices = new Map<string, number>()
  for (const c of all) {
    const away = pace * meanMiles(c.at, believed)
    const ts = templates(c)
    const th = from && thermometer(from, c)
    if (th) ts.push(th)
    for (const t of ts) {
      const split = believed.map(t.side)
      const b = bitsOf(split)
      if (b <= 0) continue
      const veto = vetoOf(t.q.kind, t.q.params)
      const v = MINUTES_PER_BIT * b - c.minutes - away - veto
      const key = `${t.q.kind}|${split.join(',')}`
      const prev = choices.get(key)
      if (prev === undefined || v > prev) choices.set(key, v)
      if (v > best.score) best = { score: v, t, c, away, veto }
    }
  }
  let better = 0
  for (const v of choices.values()) if (v > score + 0.5) better++
  const of = choices.size + 1
  const mine = option('the move they made', undefined, minutes, believed, sides, pace * meanMiles(spot, believed), myVeto)
  return {
    rank: better + 1,
    of,
    lost: better ? Math.round(best.score - score) : 0,
    bits,
    pace,
    left: believed.length,
    mine,
    top: best.t && best.c && better > 0 ? option(best.t.label, best.c, best.c.minutes, believed, believed.map(best.t.side), best.away, best.veto, best.t.q) : mine,
  }
}

// The round at a glance, over its ranked moves (Map insertion order = ask order).
export interface RoundScore {
  moves: number
  lost: number // minutes behind the top moves, summed
  matched: number // moves that were the top move
  bits: number // information their questions gave, summed
  topBits: number // what the top moves would have given
  questionsSooner: number // topBits − bits, in their questions' average bits
  highest: { id: string; rank: MoveRank } // best share of moves beaten
  costliest: { id: string; rank: MoveRank } | null // most minutes lost, if any
}

export function roundScore(ranks: Map<string, MoveRank>): RoundScore | null {
  const all = [...ranks].map(([id, rank]) => ({ id, rank }))
  if (!all.length) return null
  const sum = (f: (r: MoveRank) => number) => all.reduce((s, x) => s + f(x.rank), 0)
  const bits = sum((r) => r.mine.bits)
  const topBits = sum((r) => r.top.bits)
  const share = (r: MoveRank) => r.rank / r.of
  const highest = all.reduce((a, b) => (share(b.rank) < share(a.rank) || (share(b.rank) === share(a.rank) && b.rank.lost < a.rank.lost) ? b : a))
  const costliest = all.reduce((a, b) => (b.rank.lost > a.rank.lost ? b : a))
  return {
    moves: all.length,
    lost: sum((r) => r.lost),
    matched: all.filter((x) => x.rank.rank === 1).length,
    bits,
    topBits,
    questionsSooner: bits > 0 ? Math.max(0, topBits - bits) / (bits / all.length) : 0,
    highest,
    costliest: costliest.rank.lost > 0 ? costliest : null,
  }
}
