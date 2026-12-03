import type { DayType, QuestionKind, QuestionRecord, Station } from '../types'
import { applyFilters, stationPasses } from './elimination'
import { poiKey, poisWithinRadius, TENTACLE_INSIDE, TENTACLE_OUTSIDE } from './poi'
import { metroLinesWithinRadius } from './metroLines'
import polygonClipping, { type MultiPolygon } from 'polygon-clipping'
import { endgameClippedRegion, type LatLngMultiPolygon } from './questionRegions'
import { circlePolygon } from './geo'

// "What would each answer leave?" — the seeker sets up a question, and before
// the hider replies the Ask form shows how many stations every possible answer
// keeps, so the seeker can pick the question that splits the field best.

export interface AnswerOption {
  // stable id for this answer within the question (the answer / value it sets)
  key: string
  label: string
  params: Record<string, unknown>
}

export interface AnswerOutcome extends AnswerOption {
  record: QuestionRecord
  keep: Station[]
  // endgame only: share (0..1) of the zone still clear after the logged endgame
  // questions that this answer keeps — the answers' shares add up to 1
  zoneLeft?: number
}

const ANSWER_PAIRS: [string, string][] = [
  ['yes', 'no'],
  ['hotter', 'colder'],
  ['closer', 'further'],
  ['smaller', 'larger'],
]

const capitalize = (s: string) => s.charAt(0).toUpperCase() + s.slice(1)

// Every answer the hider could give to a question set up with `params` (the
// form's params, which carry the seeker's currently-picked answer, if any).
// Binary questions flip `answer`; tentacles list each in-range place (or line)
// plus the radar fallback. Returns [] when the question has no answer to split.
export function answerOptions(kind: QuestionKind, params: Record<string, unknown>): AnswerOption[] {
  if (kind === 'tentacle' || kind === 'tentacle-line') {
    const seeker = { lat: Number(params.fromLat), lon: Number(params.fromLon) }
    const radius = Number(params.radiusMi)
    if (!Number.isFinite(seeker.lat) || !Number.isFinite(seeker.lon) || !(radius > 0)) return []
    const base = { ...params }
    delete base.value
    delete base.poiName
    const radar = (inside: boolean): AnswerOption => {
      const value = inside ? TENTACLE_INSIDE : TENTACLE_OUTSIDE
      return { key: value, label: inside ? 'Within' : 'Not within', params: { ...base, value } }
    }
    const inPlay =
      kind === 'tentacle'
        ? poisWithinRadius(seeker, String(params.poiCat), radius).map((p) => ({ key: poiKey(p), label: p.name }))
        : metroLinesWithinRadius(seeker, radius, seeker.lat, params.day as DayType | undefined).map((l) => ({
            key: l.id,
            label: l.label,
          }))
    if (inPlay.length === 0) return []
    if (inPlay.length === 1) return [radar(true), radar(false)]
    return [
      ...inPlay.map((o) => ({ key: o.key, label: o.label, params: { ...base, value: o.key, poiName: o.label } })),
      radar(false),
    ]
  }
  const pair = ANSWER_PAIRS.find((p) => p.includes(String(params.answer)))
  if (!pair) return []
  return pair.map((a) => ({ key: a, label: capitalize(a), params: { ...params, answer: a } }))
}

// How many of `stations` survive each answer. `template` supplies the rest of
// the record (kind, zone, endgame flag); each option's params replace its own.
export function answerOutcomes(
  stations: Station[],
  template: Omit<QuestionRecord, 'params'>,
  options: AnswerOption[],
  fallbackZoneMi: number,
): AnswerOutcome[] {
  return options.map((o) => {
    const record: QuestionRecord = { ...template, params: o.params }
    return { ...o, record, keep: applyFilters(stations, [record], fallbackZoneMi).remaining }
  })
}

// answerOutcomes computed a few stations at a time, yielding between slices so
// slow questions (coastline, nearest park, metro-line tentacles over hundreds of
// stations) never freeze the form. Calls onDone with the same result as
// answerOutcomes; the returned function cancels the run.
export function answerOutcomesSliced(
  stations: Station[],
  template: Omit<QuestionRecord, 'params'>,
  options: AnswerOption[],
  fallbackZoneMi: number,
  onProgress: (done: number) => void,
  onDone: (outcomes: AnswerOutcome[]) => void,
  sliceMs = 12,
): () => void {
  const records: QuestionRecord[] = options.map((o) => ({ ...template, params: o.params }))
  const keeps: Station[][] = options.map(() => [])
  let i = 0
  let timer: ReturnType<typeof setTimeout> | null = null
  const step = () => {
    const t0 = performance.now()
    // at least one station per slice, so a slow station can't stall the run
    do {
      const st = stations[i++]
      if (!st) break
      records.forEach((r, k) => {
        if (stationPasses(st, r, fallbackZoneMi)) keeps[k].push(st)
      })
    } while (i < stations.length && performance.now() - t0 < sliceMs)
    if (i < stations.length) {
      onProgress(i)
      timer = setTimeout(step, 0)
      return
    }
    timer = null
    onDone(options.map((o, k) => ({ ...o, record: records[k], keep: keeps[k] })))
  }
  timer = setTimeout(step, 0)
  return () => {
    if (timer) clearTimeout(timer)
  }
}

// Stations the seeker is guaranteed to keep whatever the answer: the largest
// outcome. Smaller is better; an answer that keeps everything splits nothing.
export function worstCaseLeft(outcomes: AnswerOutcome[]): number {
  return outcomes.reduce((m, o) => Math.max(m, o.keep.length), 0)
}

// Shoelace area of [lat, lon] rings on a local equirectangular projection (lon
// scaled by cos of the zone's latitude). Only used for ratios within one zone.
function ringArea(ring: [number, number][], cosLat: number): number {
  let a = 0
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    a += ring[j][1] * cosLat * ring[i][0] - ring[i][1] * cosLat * ring[j][0]
  }
  return Math.abs(a) / 2
}

function multiArea(mp: LatLngMultiPolygon | MultiPolygon, cosLat: number): number {
  return mp.reduce(
    (sum, poly) => sum + poly.reduce((s, ring, k) => s + (k === 0 ? 1 : -1) * ringArea(ring, cosLat), 0),
    0,
  )
}

// Endgame version of answerOutcomes: the board is one station, so instead of
// counting stations each answer reports the share of the hiding zone it leaves
// clear (zoneLeft, 0..1) — the area MapView shades when the answer is logged.
// keep is the endgame station while any of its zone survives, else empty.
export function endgameZoneOutcomes(
  station: Station,
  zoneMi: number,
  template: Omit<QuestionRecord, 'params'>,
  options: AnswerOption[],
  // endgame questions already logged: their cuts are already gone from the zone
  prior: QuestionRecord[] = [],
): AnswerOutcome[] {
  const center = { lat: station.lat, lon: station.lon }
  const cosLat = Math.cos((center.lat * Math.PI) / 180)
  const disk = ringArea(circlePolygon(center, zoneMi).map((p) => [p.lat, p.lon] as [number, number]), cosLat)
  const share = (cut: MultiPolygon) => (disk > 0 ? Math.min(1, Math.max(0, 1 - multiArea(cut, cosLat) / disk)) : 1)
  const priorCut = unionAll(prior.map((r) => endgameClippedRegion(r, center, zoneMi)))
  const zoneNow = share(priorCut)
  return options.map((o) => {
    const record: QuestionRecord = { ...template, params: o.params }
    const cut = endgameClippedRegion(record, center, zoneMi)
    const left = cut ? share(unionAll([priorCut, cut])) : zoneNow
    const zoneLeft = zoneNow > 0 ? Math.min(1, left / zoneNow) : 0
    return { ...o, record, keep: left > 0.001 ? [station] : [], zoneLeft }
  })
}

function unionAll(parts: (LatLngMultiPolygon | MultiPolygon | null)[]): MultiPolygon {
  const geoms = parts.filter((g): g is MultiPolygon => g != null && g.length > 0)
  if (geoms.length === 0) return []
  if (geoms.length === 1) return geoms[0]
  try {
    return polygonClipping.union(geoms[0], ...geoms.slice(1))
  } catch {
    return geoms[0]
  }
}

// "37% of remaining" style label for an endgame outcome's share.
export function zoneLeftLabel(zoneLeft: number): string {
  const pct = zoneLeft * 100
  if (pct > 0 && pct < 1) return '<1% of remaining'
  if (pct < 100 && pct > 99) return '>99% of remaining'
  return `${Math.round(pct)}% of remaining`
}
