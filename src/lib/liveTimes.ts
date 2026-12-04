// Recorded train times over the published timetable, for the postgame review.
// The recorder (worker/) keeps every BART and 511 real-time poll of a game day;
// a train's last prediction for a stop before it got there is when it was there.
// Recorded trains replace their published run, extra recorded trains are
// added, and everything the recorder didn't catch keeps the published times.
import { pacificTime, type DayTimetable } from './transitNetwork'

export type LiveStopMap = Record<string, Record<string, string>> // operator -> recorder stop id -> station id

export interface FeedRow {
  trips: { id: string; route: string; stops: { stop: string; arr: number | null; dep: number | null; skipped?: boolean }[] }[]
}

export interface LiveTrip {
  id: string
  op: string // BART, SF, CT, SC or SB
  route: string // the operator's line name ('' for BART)
  stops: [string, number][] // recorder stop id, unix seconds, in stop order
}

export interface LiveDay {
  date: string
  trips: LiveTrip[]
  stops: LiveStopMap
}

const FEEDS = ['bart', '511'] as const
const MAX_RANGE_MS = 2 * 3600_000

// The recorder keeps Muni buses too; the timetable is rail only, so a bus would
// otherwise be added as an extra train through any station near its stops.
const MUNI_RAIL = new Set(['F', 'J', 'K', 'L', 'M', 'N', 'S', 'T'])
const railOnly = (t: LiveTrip) => t.op !== 'SF' || MUNI_RAIL.has(t.route)

// [tripId, route, startTime, [[stop, unix s]]]: the recorder's per-train stop times.
type TimedTrip = [string, string, string, [string, number][]]

// The day's per-train times (GET /times) when the recorder has them, else
// every raw poll in [from, to].
export async function fetchLiveTrips(
  apiUrl: string,
  region: string,
  date: string,
  from: number,
  to: number,
  password: string,
  fetchFn: typeof fetch = (...args) => fetch(...args),
): Promise<LiveTrip[]> {
  const base = apiUrl.replace(/\/$/, '')
  const headers = { 'X-Group-Password': password }
  const times = await fetchFn(`${base}/${region}/${date}/times`, { headers })
  if (times.ok) {
    const feeds = ((await times.json()) as { feeds?: Record<string, TimedTrip[]> }).feeds ?? {}
    const trips = FEEDS.flatMap((feed) =>
      (feeds[feed] ?? []).map(([id, route, , stops]): LiveTrip => ({
        id,
        op: feed === 'bart' ? 'BART' : id.split(':')[0],
        route: feed === 'bart' ? '' : route.split(':').slice(1).join(':') || route,
        stops,
      })),
    )
    if (trips.length) return trips.filter(railOnly)
  } else if (times.status === 401) throw new Error('recorder said 401')
  const rows: { feed: (typeof FEEDS)[number]; rows: FeedRow[] }[] = []
  for (const feed of FEEDS) {
    for (let a = from; a < to; a += MAX_RANGE_MS) {
      const b = Math.min(to, a + MAX_RANGE_MS)
      const res = await fetchFn(`${base}/${region}/${date}/${feed}?from=${a}&to=${b}`, { headers })
      if (!res.ok) throw new Error(`recorder said ${res.status}`)
      rows.push({ feed, rows: ((await res.json()) as { rows?: FeedRow[] }).rows ?? [] })
    }
  }
  return observedTrips(rows)
}

export function observedTrips(feeds: { feed: string; rows: FeedRow[] }[]): LiveTrip[] {
  const seen = new Map<string, { op: string; route: string; at: Map<string, number> }>()
  for (const { feed, rows } of feeds) {
    for (const row of rows) {
      for (const t of row.trips) {
        const op = feed === 'bart' ? 'BART' : t.id.split(':')[0]
        const key = `${op}|${t.id}`
        let o = seen.get(key)
        if (!o) seen.set(key, (o = { op, route: t.route.split(':').slice(1).join(':') || t.route, at: new Map() }))
        if (feed === 'bart') o.route = ''
        for (const s of t.stops) {
          const time = s.dep ?? s.arr
          if (s.skipped) o.at.delete(s.stop)
          else if (time) o.at.set(s.stop, time)
        }
      }
    }
  }
  return [...seen]
    .map(([key, o]) => ({
      id: key.slice(key.indexOf('|') + 1),
      op: o.op,
      route: o.route,
      stops: [...o.at].sort((a, b) => a[1] - b[1]),
    }))
    .filter(railOnly)
}

const OP_OF: [string, string][] = [
  ['BART ', 'BART'],
  ['Muni ', 'SF'],
  ['Caltrain ', 'CT'],
  ['VTA ', 'SC'],
  ['Water Shuttle ', 'SB'],
]
const opOf = (route: string) => OP_OF.find(([p]) => route.startsWith(p))?.[1]
const SYSTEM = Object.fromEntries(OP_OF.map(([p, op]) => [op, p.trim()]))

// A recorded train is the published run of its line through the same stations
// whose time at its first matched station is closest, within 5 min early to
// 45 min late.
const EARLY_S = 5 * 60
const LATE_S = 45 * 60

export interface LiveResult {
  tt: DayTimetable
  matched: number // published runs given recorded times
  added: number // recorded trains with no published run
}

export function applyLive(tt: DayTimetable, live: LiveDay): LiveResult {
  const index = new Map(tt.stations.map((s, i) => [s.id, i]))
  const secOf = (unix: number) => {
    const p = pacificTime(unix * 1000)
    return p.sec + (p.date === tt.date ? 0 : p.date > tt.date ? 86_400 : -86_400)
  }

  // Each published run as its stations and times.
  const runs: { st: number[]; t: number[] }[] = tt.tripRoute.map(() => ({ st: [], t: [] }))
  for (let c = 0; c < tt.dep.length; c++) {
    const r = runs[tt.trip[c]]
    if (!r.st.length) {
      r.st.push(tt.from[c])
      r.t.push(tt.dep[c])
    }
    r.st.push(tt.to[c])
    r.t.push(tt.arr[c])
  }
  // Connections come sorted by departure, so a run's legs are in order.
  const byStation = new Map<string, { trip: number; pos: number }[]>()
  runs.forEach((r, trip) => {
    const op = opOf(tt.tripRoute[trip])
    if (!op) return
    r.st.forEach((s, pos) => {
      const k = `${op}|${s}`
      let l = byStation.get(k)
      if (!l) byStation.set(k, (l = []))
      l.push({ trip, pos })
    })
  })

  // Recorded trains as station sequences in seconds after midnight.
  const seqs = live.trips.map((lt) => {
    const map = live.stops[lt.op] ?? {}
    const seq: [number, number][] = []
    for (const [stop, unix] of lt.stops) {
      const st = index.get(map[stop])
      if (st === undefined) continue
      const sec = secOf(unix)
      if (seq.length && seq[seq.length - 1][0] === st) seq[seq.length - 1][1] = sec
      else seq.push([st, sec])
    }
    return { lt, seq }
  })

  const candidates: { live: number; trip: number; times: Map<number, number>; score: number }[] = []
  seqs.forEach(({ lt, seq }, li) => {
    if (!seq.length) return
    let best: (typeof candidates)[number] | null = null
    for (const { trip, pos } of byStation.get(`${lt.op}|${seq[0][0]}`) ?? []) {
      if (lt.route && !tt.tripRoute[trip].endsWith(` ${lt.route}`)) continue
      const run = runs[trip]
      const delay = seq[0][1] - run.t[pos]
      if (delay < -EARLY_S || delay > LATE_S) continue
      const times = new Map<number, number>([[pos, seq[0][1]]])
      let p = pos
      for (let k = 1; k < seq.length; k++) {
        const next = run.st.indexOf(seq[k][0], p + 1)
        if (next < 0) continue
        times.set(next, seq[k][1])
        p = next
      }
      if (seq.length > 1 && times.size < 2) continue
      const score = Math.abs(delay)
      if (!best || score < best.score) best = { live: li, trip, times, score }
    }
    if (best) candidates.push(best)
  })
  candidates.sort((a, b) => a.score - b.score)

  const retimed = new Map<number, number[]>()
  const matchedLive = new Set<number>()
  for (const c of candidates) {
    if (retimed.has(c.trip)) continue
    const run = runs[c.trip]
    const known = [...c.times.keys()].sort((a, b) => a - b)
    const t = run.t.map((s, i) => {
      if (c.times.has(i)) return c.times.get(i)!
      const before = known.filter((k) => k < i).pop()
      const after = known.find((k) => k > i)
      const ref = before ?? after!
      return s + (c.times.get(ref)! - run.t[ref])
    })
    for (let i = 1; i < t.length; i++) t[i] = Math.max(t[i], t[i - 1])
    retimed.set(c.trip, t)
    matchedLive.add(c.live)
  }

  const conns: [number, number, number, number, number][] = []
  for (let c = 0; c < tt.dep.length; c++) {
    if (!retimed.has(tt.trip[c])) conns.push([tt.dep[c], tt.arr[c], tt.from[c], tt.to[c], tt.trip[c]])
  }
  for (const [trip, t] of retimed) {
    const st = runs[trip].st
    for (let k = 0; k + 1 < st.length; k++) conns.push([t[k], t[k + 1], st[k], st[k + 1], trip])
  }
  const tripRoute = [...tt.tripRoute]
  let added = 0
  seqs.forEach(({ lt, seq }, li) => {
    if (matchedLive.has(li) || seq.length < 2) return
    const trip = tripRoute.length
    tripRoute.push(`${SYSTEM[lt.op] ?? lt.op}${lt.route ? ` ${lt.route}` : ''}`)
    added++
    for (let k = 0; k + 1 < seq.length; k++) {
      if (seq[k + 1][1] >= seq[k][1]) conns.push([seq[k][1], seq[k + 1][1], seq[k][0], seq[k + 1][0], trip])
    }
  })

  conns.sort((a, b) => a[0] - b[0] || a[1] - b[1])
  const n = conns.length
  const out: DayTimetable = {
    ...tt,
    dep: new Int32Array(n),
    arr: new Int32Array(n),
    from: new Int32Array(n),
    to: new Int32Array(n),
    trip: new Int32Array(n),
    tripRoute,
  }
  conns.forEach(([d, a, f, to, tr], i) => {
    out.dep[i] = d
    out.arr[i] = a
    out.from[i] = f
    out.to[i] = to
    out.trip[i] = tr
  })
  return { tt: out, matched: retimed.size, added }
}
