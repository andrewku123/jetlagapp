import type { TripUpdate } from './gtfsrt'

export interface FeedDef {
  id: string
  intervalMs: number
  url: (env: Env) => string | null
  // Without a day: only the map's lines, what raw polls fall back to (see Recorder).
  keep: (route: string, tripId: string, day?: string) => boolean
}

export interface Env {
  DB: D1Database
  RECORDER: DurableObjectNamespace
  GROUP_PASSWORD_HASH?: string
  SF511_API_KEY?: string
  // Local testing only: record outside 08:30-22:00.
  ALWAYS_RECORD?: string
}

// Lines on the Bay Area / SF Muni maps (src/data/stations.json `lines`), as
// 511 RG route ids. BART comes from its own 30 s feed. Muni and VTA buses, owl buses and other operators are dropped
// (Muni buses are kept on ALL_MUNI_DAYS).
const RG_ROUTES: Record<string, Set<string> | RegExp | 'all'> = {
  SF: new Set(['J', 'K', 'L', 'M', 'N', 'T', 'F', 'S']),
  SC: /(^Event-| Line$)/, // all VTA light rail (GTFS route_type 0: Blue/Green/Orange Line, Event-*); its buses are numbered, Rapid, Express, School, ACE
  CT: 'all',
  SB: new Set(['OAS']), // Oakland Alameda Water Shuttle (511 lists it as not monitored)
}

// Pacific days that also record every Muni bus (games played in SF only).
// Cable cars stay out. These days are kept past RETENTION_DAYS.
export const ALL_MUNI_DAYS = new Set(['2026-12-25'])
const MUNI_CABLE_CARS = new Set(['CA', 'PH', 'PM'])

export function keepRg(route: string, tripId: string, day?: string): boolean {
  const src = route || tripId
  const i = src.indexOf(':')
  if (i < 0) return false
  const op = src.slice(0, i)
  const rule = RG_ROUTES[op]
  if (!rule) return false
  if (rule === 'all') return true
  if (route === '') return false
  const id = route.slice(i + 1)
  if (op === 'SF' && day && ALL_MUNI_DAYS.has(day)) return !MUNI_CABLE_CARS.has(id)
  return rule instanceof RegExp ? rule.test(id) : rule.has(id)
}

export const FEEDS: FeedDef[] = [
  {
    id: 'bart',
    intervalMs: 30_000,
    url: () => 'https://api.bart.gov/gtfsrt/tripupdate.aspx',
    keep: () => true,
  },
  {
    // 60 requests per hour per key by default: 61 s keeps it at 59.
    id: '511',
    intervalMs: 61_000,
    url: (env) =>
      env.SF511_API_KEY
        ? `https://api.511.org/transit/tripupdates?agency=RG&api_key=${encodeURIComponent(env.SF511_API_KEY)}`
        : null,
    keep: keepRg,
  },
]

// The recorded network: both Bay Area maps read the same feeds.
export const SOURCE = 'bayarea'
export const REGION_SOURCES: Record<string, string> = { bayarea: SOURCE, sfmuni: SOURCE }
export const REGIONS = new Set(['bayarea', 'sfmuni', 'la', 'dc'])

// Compact stored form: [tripId, route, startDate, startTime, rel, [[stop, arr, dep, delay, skipped]]]
export type PackedTrip = [string, string, string, string, number, (string | number | null)[][]]

export function packTrip(t: TripUpdate): PackedTrip {
  return [
    t.id,
    t.route,
    t.date,
    t.start,
    t.rel ?? 0,
    t.stops.map((s) => (s.skipped ? [s.stop, s.arr, s.dep, s.delay, 1] : [s.stop, s.arr, s.dep, s.delay])),
  ]
}
