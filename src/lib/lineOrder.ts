import type { LatLng, Station } from '../types'
import { METRO_LINES } from './metroLines'
import { stationsData } from '../data/regions'

// Route order of each line's stations: the order a train reaches them, derived
// from the drawn line geometry. Each station is projected onto the line's
// geometry and sorted by distance along it. Stations far off the geometry sit
// on a branch the drawing doesn't cover (e.g. DC Silver to New Carrollton), as
// are those that sit on another line's track rather than this one's;
// they're chained outward from the junction and listed before or after the
// trunk, whichever end the junction is nearer.

const MILES_PER_DEG = 69.0
const OFF_LINE_MI = 0.5
// a station this far off the line's geometry but right on another line's is
// on that other line's track (a branch), not this one's
const NEAR_OTHER_LINE_MI = 0.15

interface Projection {
  d: number // miles off the polyline
  poly: number
  along: number // distance along the polyline (projected degrees)
}

function project(p: LatLng, polylines: LatLng[][], cosRef: number): Projection {
  let best: Projection = { d: Infinity, poly: 0, along: 0 }
  polylines.forEach((poly, k) => {
    let acc = 0
    for (let i = 1; i < poly.length; i++) {
      const ax = poly[i - 1].lon * cosRef
      const ay = poly[i - 1].lat
      const dx = poly[i].lon * cosRef - ax
      const dy = poly[i].lat - ay
      const px = p.lon * cosRef - ax
      const py = p.lat - ay
      const len2 = dx * dx + dy * dy
      const len = Math.sqrt(len2)
      const t = len2 > 0 ? Math.min(1, Math.max(0, (px * dx + py * dy) / len2)) : 0
      const d = Math.hypot(px - t * dx, py - t * dy) * MILES_PER_DEG
      if (d < best.d) best = { d, poly: k, along: acc + t * len }
      acc += len
    }
  })
  return best
}

function milesBetween(a: LatLng, b: LatLng, cosRef: number): number {
  return Math.hypot((a.lon - b.lon) * cosRef, a.lat - b.lat) * MILES_PER_DEG
}

const normalize = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '')

// "BART Orange (Berryessa–Richmond)" → "berryessa"
function firstTerminus(line: string): string | null {
  const m = line.match(/\(([^)]*)\)/)
  if (!m) return null
  const first = m[1].split(/[–-]/)[0].split('/')[0]
  return normalize(first) || null
}

// The stations, all on `line`, in route order. A line with no geometry keeps
// name order.
export function orderAlongLine(line: string, stations: Station[]): Station[] {
  const byName = stations.slice().sort((a, b) => a.name.localeCompare(b.name))
  if (byName.length < 2 || METRO_LINES.length === 0) return byName
  const refLat = byName.reduce((sum, s) => sum + s.lat, 0) / byName.length
  const cosRef = Math.cos((refLat * Math.PI) / 180) || 1e-6
  // the drawn line nearest, on average, to the line's stations
  let geom = METRO_LINES[0]
  let bestMean = Infinity
  for (const ml of METRO_LINES) {
    const mean = byName.reduce((sum, s) => sum + project(s, ml.polylines, cosRef).d, 0) / byName.length
    if (mean < bestMean) {
      bestMean = mean
      geom = ml
    }
  }

  const proj = new Map(byName.map((s) => [s.id, project(s, geom.polylines, cosRef)]))
  const isOffLine = (s: Station) => {
    const d = proj.get(s.id)!.d
    if (d > OFF_LINE_MI) return true
    if (d <= NEAR_OTHER_LINE_MI) return false
    return METRO_LINES.some((ml) => ml !== geom && project(s, ml.polylines, cosRef).d < d / 3)
  }
  const onLine = byName.filter((s) => !isOffLine(s))
  const offLine = byName.filter(isOffLine)
  const trunk = onLine.slice().sort((a, b) => {
    const pa = proj.get(a.id)!
    const pb = proj.get(b.id)!
    return pa.poly - pb.poly || pa.along - pb.along
  })

  let order = trunk
  if (offLine.length > 0 && trunk.length > 0) {
    // chain the branch outward from the trunk station it leaves from
    const branch: Station[] = []
    const left = offLine.slice()
    let junction = 0
    let bestD = Infinity
    trunk.forEach((t, i) =>
      left.forEach((s) => {
        const d = milesBetween(t, s, cosRef)
        if (d < bestD) {
          bestD = d
          junction = i
        }
      }),
    )
    let cur: Station = trunk[junction]
    while (left.length) {
      let k = 0
      for (let i = 1; i < left.length; i++)
        if (milesBetween(cur, left[i], cosRef) < milesBetween(cur, left[k], cosRef)) k = i
      cur = left.splice(k, 1)[0]
      branch.push(cur)
    }
    order =
      junction < trunk.length / 2 ? [...branch.reverse(), ...trunk] : [...trunk, ...branch]
  } else if (trunk.length === 0) {
    order = offLine
  }

  // read the line in the direction its name gives, e.g. Berryessa first
  const term = firstTerminus(line)
  if (term) {
    const startsAt = (s: Station) => [s.name, ...s.aka].some((n) => normalize(n).startsWith(term))
    if (!startsAt(order[0]) && startsAt(order[order.length - 1])) order = order.slice().reverse()
  }
  return order
}

// Route position of each station on each line of the active map, computed once
// per line from the full station set so a filtered list keeps the same order.
const rankCache = new Map<string, Map<string, number>>()

function routeRanks(line: string): Map<string, number> {
  let ranks = rankCache.get(line)
  if (!ranks) {
    const members = (stationsData as unknown as Station[]).filter((s) => s.lines.includes(line))
    ranks = new Map(orderAlongLine(line, members).map((s, i) => [s.id, i]))
    rankCache.set(line, ranks)
  }
  return ranks
}

// Some of `line`'s stations (e.g. the ones still in play), in route order.
export function sortAlongLine(line: string, stations: Station[]): Station[] {
  const ranks = routeRanks(line)
  const rank = (s: Station) => ranks.get(s.id) ?? Infinity
  return stations.slice().sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name))
}
