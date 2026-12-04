import type { Env, PackedTrip } from './feeds'
import { gunzip, gzip } from './util'

// A train's final time at each stop: the last prediction the feed gave before
// the train got there. Stored and served as [tripId, route, startTime, [[stop, unix s]]],
// stops in time order. This is all the review reads, at a small part of the raw polls' size.
export type TimedTrip = [string, string, string, [string, number][]]

interface Timed {
  route: string
  start: string
  part: string
  at: Map<string, number>
}
export type DayTimes = Map<string, Timed>

// Trips with a GTFS start time go by its hour; BART's feed has none, so those go
// by the hour of the first stop time seen.
function partOf(t: PackedTrip): string {
  if (/^\d\d:/.test(t[3])) return t[3].slice(0, 2)
  const first = t[5].find((s) => typeof (s[2] ?? s[1]) === 'number')
  const unix = first ? Number(first[2] ?? first[1]) : 0
  return `u${Math.floor(unix / 3600)}`
}

// Folds one poll's trips in; returns the parts that changed.
export function mergeTrips(day: DayTimes, trips: PackedTrip[]): Set<string> {
  const dirty = new Set<string>()
  for (const t of trips) {
    let o = day.get(t[0])
    if (!o) day.set(t[0], (o = { route: t[1], start: t[3], part: partOf(t), at: new Map() }))
    let changed = false
    for (const s of t[5]) {
      const stop = String(s[0])
      const time = s[2] ?? s[1]
      if (s[4]) changed = o.at.delete(stop) || changed
      else if (typeof time === 'number' && time > 0 && o.at.get(stop) !== time) {
        o.at.set(stop, time)
        changed = true
      }
    }
    if (changed) dirty.add(o.part)
  }
  return dirty
}

export function timedTrips(day: DayTimes, part?: string): TimedTrip[] {
  const out: TimedTrip[] = []
  for (const [id, o] of day) {
    if (part !== undefined && o.part !== part) continue
    if (o.at.size) out.push([id, o.route, o.start, [...o.at].sort((a, b) => a[1] - b[1])])
  }
  return out
}

function addTimed(day: DayTimes, part: string, trips: TimedTrip[]) {
  for (const [id, route, start, stops] of trips) day.set(id, { route, start, part, at: new Map(stops) })
}

interface TimesRow {
  part: string
  data: ArrayBuffer | number[]
}

export async function loadTimes(env: Env, source: string, day: string, feed: string): Promise<DayTimes> {
  const rows = await env.DB.prepare('SELECT part, data FROM trip_times WHERE source = ? AND day = ? AND feed = ?')
    .bind(source, day, feed)
    .all<TimesRow>()
  const out: DayTimes = new Map()
  for (const r of rows.results) addTimed(out, r.part, JSON.parse(await gunzip(r.data)))
  return out
}

export async function saveTimes(env: Env, source: string, day: string, feed: string, times: DayTimes, parts: Iterable<string>) {
  const now = Date.now()
  const stmts = []
  for (const part of parts) {
    const trips = timedTrips(times, part)
    const data = await gzip(JSON.stringify(trips))
    stmts.push(
      env.DB.prepare(
        `INSERT INTO trip_times (source, day, feed, part, trips, bytes, data, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (source, day, feed, part) DO UPDATE SET trips = excluded.trips, bytes = excluded.bytes,
           data = excluded.data, updated_at = excluded.updated_at`,
      ).bind(source, day, feed, part, trips.length, data.byteLength, data, now),
    )
  }
  if (stmts.length) await env.DB.batch(stmts)
}

// Every feed's trains for a day, for GET /<region>/<date>/times.
export async function dayTimes(env: Env, source: string, day: string, feeds: string[]) {
  const out: Record<string, TimedTrip[]> = {}
  for (const feed of feeds) out[feed] = timedTrips(await loadTimes(env, source, day, feed))
  return { source, day, feeds: out }
}
