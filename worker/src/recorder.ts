import { decodeFeed } from './gtfsrt'
import { ALL_MUNI_DAYS, FEEDS, SOURCE, packTrip, type Env, type FeedDef, type PackedTrip } from './feeds'
import { inWindow, pacific } from './time'
import { loadTimes, mergeTrips, saveTimes, type DayTimes } from './times'
import { gunzip, gzip } from './util'

const BUCKET_MS = 10 * 60_000
// D1 rejects a row over 2 MB.
const MAX_ROW_BYTES = 1_900_000
// One day's raw polls with extra (all-Muni) trips stay under this; the map's lines
// alone are ~17 MB a day. Keeps the database under D1's 500 MB free-plan cap.
const MAX_DAY_RAW_BYTES = 200 * 1024 * 1024

interface FeedStat {
  polls: number
  lastOkAt: number | null
  lastTrips: number | null
  lastBytes: number | null
  lastError: string | null
  lastErrorAt: number | null
  // false once raw polls hold only the map's lines on an all-Muni day
  lastRawExtra?: boolean
}

const emptyStat = (): FeedStat => ({
  polls: 0,
  lastOkAt: null,
  lastTrips: null,
  lastBytes: null,
  lastError: null,
  lastErrorAt: null,
})

// One instance (named after the source) polls every feed on an alarm while the
// Pacific clock is inside 07:30-22:00 and stops outside it. A cron kicks it.
export class Recorder implements DurableObject {
  private prev = new Map<string, { bucket: number; trips: Map<string, string>; extra: boolean }>()
  private rawBytes = { day: '', bytes: 0 }
  private stats: Record<string, FeedStat> | null = null
  // Today's final train times per feed; unsaved parts go to D1 with each full poll.
  private times = new Map<string, { day: string; trips: DayTimes; dirty: Set<string> }>()

  constructor(
    private state: DurableObjectState,
    private env: Env,
  ) {}

  private async loadStats(): Promise<Record<string, FeedStat>> {
    if (!this.stats) {
      this.stats = (await this.state.storage.get<Record<string, FeedStat>>('stats')) ?? {}
      for (const f of FEEDS) this.stats[f.id] ??= emptyStat()
    }
    return this.stats
  }

  private recording(now: number): boolean {
    return this.env.ALWAYS_RECORD === '1' || inWindow(now)
  }

  async fetch(req: Request): Promise<Response> {
    const path = new URL(req.url).pathname
    if (path === '/kick') {
      const now = Date.now()
      if (this.recording(now) && (await this.state.storage.getAlarm()) === null) {
        await this.state.storage.setAlarm(now)
        return Response.json({ started: true })
      }
      return Response.json({ started: false })
    }
    if (path === '/times' && req.method === 'POST') return Response.json(await this.rebuild(new URL(req.url)))
    if (path === '/status') {
      const alarm = await this.state.storage.getAlarm()
      return Response.json({ recording: alarm !== null, nextPollAt: alarm, feeds: await this.loadStats() })
    }
    return new Response('not found', { status: 404 })
  }

  async alarm(): Promise<void> {
    const now = Date.now()
    if (!this.recording(now)) {
      this.prev.clear()
      await this.flushTimes()
      this.times.clear()
      return
    }
    const stats = await this.loadStats()
    const due = (await this.state.storage.get<Record<string, number>>('due')) ?? {}
    const toPoll = FEEDS.filter((f) => (due[f.id] ?? 0) <= now)
    for (const f of toPoll) due[f.id] = now + f.intervalMs
    // Saved before polling so an eviction mid-poll can't make 511 poll early.
    await this.state.storage.put('due', due)
    await Promise.all(
      toPoll.map(async (f) => {
        const st = stats[f.id]
        try {
          const extra = await this.poll(f, now, st)
          if (extra) due[f.id] = now + extra
        } catch (e) {
          st.lastError = String((e as Error)?.message ?? e).slice(0, 300)
          st.lastErrorAt = now
        }
      }),
    )
    await this.state.storage.put({ due, stats })
    const next = Math.min(...FEEDS.map((f) => due[f.id] ?? now + f.intervalMs))
    await this.state.storage.setAlarm(Math.max(next, Date.now() + 1000))
  }

  // Returns a longer wait in ms when the feed asks us to back off.
  private async poll(f: FeedDef, now: number, st: FeedStat): Promise<number | void> {
    const url = f.url(this.env)
    if (!url) {
      st.lastError = 'no API key configured'
      st.lastErrorAt = now
      return
    }
    st.polls++
    const res = await fetch(url, { signal: AbortSignal.timeout(25_000) })
    if (res.status === 429) {
      st.lastError = 'HTTP 429 (rate limited)'
      st.lastErrorAt = now
      return 5 * f.intervalMs
    }
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    const buf = new Uint8Array(await res.arrayBuffer())
    const day = pacific(now).day
    const feed = decodeFeed(buf, (route, tripId) => f.keep(route, tripId, day))
    const packed = feed.trips.map(packTrip)
    const bucket = Math.floor(now / BUCKET_MS)

    // Extra trips (all-Muni days) leave the raw polls once the day's raw bytes pass
    // MAX_DAY_RAW_BYTES or a row would pass D1's row cap; train times keep them.
    let row = await this.rawRow(f, feed.ts, packed, bucket, (await this.rawBytesToday(day)) < MAX_DAY_RAW_BYTES)
    if (row.data.byteLength > MAX_ROW_BYTES && row.extra) row = await this.rawRow(f, feed.ts, packed, bucket, false)
    if (row.data.byteLength > MAX_ROW_BYTES) throw new Error(`raw row is ${row.data.byteLength} bytes`)
    await this.env.DB.batch([
      this.env.DB.prepare(
        'INSERT INTO days (source, day, kept) VALUES (?, ?, ?) ON CONFLICT (source, day) DO UPDATE SET kept = 1 WHERE excluded.kept = 1 AND kept = 0',
      ).bind(SOURCE, day, ALL_MUNI_DAYS.has(day) ? 1 : 0),
      this.env.DB.prepare(
        'INSERT INTO snapshots (source, day, feed, fetched_at, feed_ts, kind, trips, bytes, data) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      ).bind(SOURCE, day, f.id, now, feed.ts, row.kind, row.n, row.data.byteLength, row.data),
    ])
    this.rawBytes.bytes += row.data.byteLength
    this.prev.set(f.id, { bucket, trips: row.trips, extra: row.extra })
    await this.addTimes(f.id, day, packed, row.kind === 'full')
    st.lastOkAt = now
    st.lastTrips = packed.length
    st.lastRawExtra = row.extra
    st.lastBytes = buf.byteLength
  }

  // A full row (every kept trip) at the start of each 10-minute bucket, else a diff
  // against the previous poll. `extra` false keeps the row to the map's lines.
  private async rawRow(f: FeedDef, ts: number, packed: PackedTrip[], bucket: number, extra: boolean) {
    const trips = new Map<string, string>()
    for (const t of packed) if (extra || f.keep(t[1], t[0])) trips.set(t[0], JSON.stringify(t))
    extra &&= trips.size > packed.filter((t) => f.keep(t[1], t[0])).length
    const prev = this.prev.get(f.id)
    let kind: 'full' | 'diff'
    let body: string
    let n: number
    if (!prev || prev.bucket !== bucket || prev.extra !== extra) {
      kind = 'full'
      n = trips.size
      body = `{"ts":${ts},"trips":[${[...trips.values()].join(',')}]}`
    } else {
      kind = 'diff'
      const changed: string[] = []
      for (const [id, s] of trips) if (prev.trips.get(id) !== s) changed.push(s)
      const gone = [...prev.trips.keys()].filter((id) => !trips.has(id))
      n = changed.length
      body = `{"ts":${ts},"trips":[${changed.join(',')}],"gone":${JSON.stringify(gone)}}`
    }
    return { kind, n, trips, extra, data: await gzip(body) }
  }

  private async rawBytesToday(day: string): Promise<number> {
    if (this.rawBytes.day !== day) {
      const bytes = await this.env.DB.prepare('SELECT COALESCE(SUM(bytes), 0) AS b FROM snapshots WHERE source = ? AND day = ?')
        .bind(SOURCE, day)
        .first<number>('b')
      if (this.rawBytes.day !== day) this.rawBytes = { day, bytes: bytes ?? 0 }
    }
    return this.rawBytes.bytes
  }

  private async addTimes(feed: string, day: string, packed: PackedTrip[], flush: boolean) {
    let t = this.times.get(feed)
    if (!t || t.day !== day) {
      if (t) await this.flushTimes(feed)
      // Picks up what an earlier instance saved today, after an eviction or deploy.
      t = { day, trips: await loadTimes(this.env, SOURCE, day, feed), dirty: new Set() }
      this.times.set(feed, t)
    }
    for (const p of mergeTrips(t.trips, packed)) t.dirty.add(p)
    if (flush) await this.flushTimes(feed)
  }

  private async flushTimes(only?: string) {
    for (const [feed, t] of this.times) {
      if ((only && feed !== only) || !t.dirty.size) continue
      await saveTimes(this.env, SOURCE, t.day, feed, t.trips, t.dirty)
      t.dirty.clear()
    }
  }

  // POST /times?day=&feed=&from=&to=[&reset=1]: fold the raw polls fetched in
  // [from, to] into that day's train times. Run in time order, a couple of hours at a
  // time, to build them for a day recorded before trip_times existed.
  private async rebuild(url: URL) {
    const day = url.searchParams.get('day') ?? ''
    const feed = url.searchParams.get('feed') ?? ''
    const from = Number(url.searchParams.get('from'))
    const to = Number(url.searchParams.get('to'))
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || !FEEDS.some((f) => f.id === feed) || !(to > from)) {
      return { error: 'pass day, feed, from and to' }
    }
    if (day === pacific(Date.now()).day) return { error: 'today is built live' }
    if (url.searchParams.get('reset') === '1') {
      await this.env.DB.prepare('DELETE FROM trip_times WHERE source = ? AND day = ? AND feed = ?').bind(SOURCE, day, feed).run()
    }
    const times = await loadTimes(this.env, SOURCE, day, feed)
    const rows = await this.env.DB.prepare(
      'SELECT data FROM snapshots WHERE source = ? AND day = ? AND feed = ? AND fetched_at >= ? AND fetched_at < ? ORDER BY fetched_at',
    )
      .bind(SOURCE, day, feed, from, to)
      .all<{ data: ArrayBuffer | number[] }>()
    const dirty = new Set<string>()
    for (const r of rows.results) {
      const d = JSON.parse(await gunzip(r.data)) as { trips: PackedTrip[] }
      for (const p of mergeTrips(times, d.trips)) dirty.add(p)
    }
    await saveTimes(this.env, SOURCE, day, feed, times, dirty)
    return { day, feed, polls: rows.results.length, trips: times.size, parts: [...dirty] }
  }
}
