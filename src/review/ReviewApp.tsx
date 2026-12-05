import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import MapView from '../components/MapView'
import QuestionForm from '../components/QuestionForm'
import { askGroupCounts } from '../data/questions'
import { linesExcludedOn } from '../lib/style'
import { describeRecord } from '../lib/describe'
import { emptyGame, loadGame, saveGame } from '../lib/storage'
import { hidingRadiusMi } from '../lib/hidingZone'
import { haversineMeters } from '../lib/geo'
import { countyAt } from '../lib/counties'
import { ELIGIBLE_HEADWAY_MIN, SIZE_PARAMS } from '../data/questionSets'
import { ACTIVE_REGION_ID, MAP_NAME, REGIONS, setActiveRegion, stationsData } from '../data/regions'
import {
  deleteRound,
  exportRound,
  fetchRemoteRounds,
  flushUploads,
  importRound,
  isEmptyBoard,
  loadLocalSetups,
  loadSavedRounds,
  mergeRounds,
  pendingUploads,
  REVIEW_API_URL,
  saveRound,
  saveSetup,
  type ReviewRound,
  type ReviewSetup,
} from '../lib/reviewRounds'
import { asActive, askTimes, buildTimeline, scheduleMismatch, countedQuestions, remainingAt, REVIEW_CUTOFF_MIN, type TimelineEvent } from '../lib/reviewTimeline'
import { arrivalAt, dayTimetable, earliestArrivals, hiderReach, legsTo, pacificTime, rideOnTrip, serviceDate, type DayTimetable, type Leg, type NetworkFile } from '../lib/transitNetwork'
import { curseMinutes, curseOrigin, curseOver, fastestClear, parseSpot, resumeAfterCurse, type ClearTrip, type ReviewCurse } from '../lib/reviewCurses'
import { applyLive, fetchLiveTrips, type LiveDay, type LiveStopMap } from '../lib/liveTimes'
import { groupPassword } from '../lib/gate'
import { MINUTES_PER_BIT, minutesToStations, offStationSpots, paceFrom, questionKey, rankable, rankMove, REACH_MINUTES, roundScore, type MoveRank } from '../lib/moveRanking'
import type { DayType, GameState, LatLng, QuestionRecord, Station } from '../types'

const STATIONS = stationsData as Station[]
const NAME = new Map(STATIONS.map((s) => [s.id, s.name]))
const noop = () => {}

// Where the seekers were when they asked. A thermometer is asked at its end
// point, after walking from its start.
function thermoStart(q: QuestionRecord): LatLng | null {
  if (q.kind !== 'thermometer') return null
  const lat = Number(q.params.fromLat)
  const lon = Number(q.params.fromLon)
  return Number.isFinite(lat) && Number.isFinite(lon) && (lat !== 0 || lon !== 0) ? { lat, lon } : null
}

function spotOf(q: QuestionRecord, askedFrom: Record<string, LatLng> = {}): LatLng | null {
  const end = q.kind === 'thermometer'
  const lat = Number(end ? q.params.toLat : (q.params.fromLat ?? q.params.lat))
  const lon = Number(end ? q.params.toLon : (q.params.fromLon ?? q.params.lon))
  return Number.isFinite(lat) && Number.isFinite(lon) && (lat !== 0 || lon !== 0) ? { lat, lon } : (askedFrom[q.id] ?? null)
}

// A question asked from a moving train (ticked in cleanup, or a spot in the
// water like the Transbay Tube) counts travel from the nearest station.
function travelSpot(q: QuestionRecord, onTrain: Set<string>, askedFrom: Record<string, LatLng> = {}): { spot: LatLng; onBoard?: string } | null {
  const spot = spotOf(q, askedFrom)
  if (!spot) return null
  if (!onTrain.has(q.id) && countyAt(spot)) return { spot }
  let near: Station | null = null
  let d = Infinity
  for (const s of STATIONS) {
    const m = haversineMeters(spot, s)
    if (m < d) [near, d] = [s, m]
  }
  return near ? { spot: { lat: near.lat, lon: near.lon }, onBoard: near.name } : { spot }
}

interface Travel {
  fastest: number // minutes, leaving the previous spot when its answer came in (or when asked, if they left early)
  took: number
  via: string
  onBoard: string[]
  afterCurse?: string // counted from where this curse was cleared, at the clear
  fromStart?: boolean // the first trip, from where the seekers were released
  from: LatLng // where the trip starts, and when (leaving then)
  leaveAt: number
  aboard: boolean
  // A thermometer with a started time: the stretch above ends at its start pin,
  // and this is the ride from there to where it was asked.
  ride?: { fastest: number; took: number; via: string }
}

function useNetwork(): NetworkFile | null | 'none' {
  const [net, setNet] = useState<NetworkFile | null | 'none'>(null)
  useEffect(() => {
    let live = true
    fetch(`${import.meta.env.BASE_URL}transit/${ACTIVE_REGION_ID}.json`)
      .then((r): Promise<NetworkFile | 'none'> | 'none' => (r.ok ? r.json() : 'none'))
      .catch((): 'none' => 'none')
      .then((n) => {
        if (live) setNet(n)
      })
    return () => {
      live = false
    }
  }, [])
  return net
}

// One timetable per game day, read on a stand-in day when the saved file
// doesn't cover it.
// On the recorded day, the recorder's train times replace the published ones
// wherever it caught the train.
const dayCache = new WeakMap<object, Map<string, DayTimetable | null>>()
function timetables(net: NetworkFile, live: LiveDay | null = null) {
  let days = dayCache.get(live ?? net)
  if (!days) dayCache.set(live ?? net, (days = new Map()))
  return (t: number) => {
    const { date, sec } = pacificTime(t)
    if (!days.has(date)) {
      const d = serviceDate(net, date)
      const tt = d ? dayTimetable(net, d, STATIONS) : null
      days.set(date, tt && live && live.date === date && d === date ? applyLive(tt, live).tt : tt)
    }
    return { tt: days.get(date) ?? null, sec }
  }
}

type LiveState = { status: 'loading' | 'none' | 'error' } | { status: 'ok'; day: LiveDay; matched: number; added: number }

// Recorder polls from an hour and a quarter before the seekers' release (the
// hider's head start) to 15 min after the last question or the find.
function useLiveDay(net: NetworkFile | null | 'none', questions: QuestionRecord[], startAt?: number, foundAt?: number): LiveState {
  const first = questions[0]?.createdAt
  const last = Math.max(questions[questions.length - 1]?.createdAt ?? 0, foundAt ?? 0)
  const from = Math.min(startAt ?? Infinity, first ?? Infinity) - 75 * 60_000
  const to = last + 15 * 60_000
  const [state, setState] = useState<LiveState>({ status: 'loading' })
  useEffect(() => {
    if (!net || net === 'none' || !Number.isFinite(from) || !last) {
      setState({ status: 'none' })
      return
    }
    const date = pacificTime(first ?? from).date
    const password = groupPassword()
    if (!REVIEW_API_URL || !password) {
      setState({ status: 'none' })
      return
    }
    let alive = true
    setState({ status: 'loading' })
    Promise.all([
      fetch(`${import.meta.env.BASE_URL}transit/${ACTIVE_REGION_ID}-live-stops.json`).then((r) => (r.ok ? (r.json() as Promise<LiveStopMap>) : null)),
      fetchLiveTrips(REVIEW_API_URL, ACTIVE_REGION_ID, date, from, to, password),
    ])
      .then(([stops, trips]) => {
        if (!alive) return
        if (!stops || !trips.length) return setState({ status: 'none' })
        const day: LiveDay = { date, trips, stops }
        const d = serviceDate(net, date)
        const tt = d === date ? dayTimetable(net, date, STATIONS) : null
        if (!tt) return setState({ status: 'none' })
        const { matched, added } = applyLive(tt, day)
        setState({ status: 'ok', day, matched, added })
      })
      .catch(() => alive && setState({ status: 'error' }))
    return () => {
      alive = false
    }
  }, [net, first, from, to, last])
  return state
}

// Fastest transit time between consecutive question spots, against how long it
// took. A stretch that overlaps a curse is curse time (unless where it was cleared
// is known: then from there, at the clear), and anything from the
// endgame start on is endgame; neither gets a comparison. Nor does the trip to a
// randomized question: the seekers moved to ask a different one.
function travelBetweenQuestions(
  net: NetworkFile,
  questions: QuestionRecord[],
  curses: ReviewCurse[],
  onTrain: Set<string>,
  asked: Map<string, number>,
  endgameAt?: number,
  randomized: Set<string> = new Set(),
  leftEarly: Set<string> = new Set(),
  started: Record<string, number> = {},
  live: LiveDay | null = null,
  start: { spot: LatLng; at: number } | null = null,
  askedFrom: Record<string, LatLng> = {},
): Map<string, Travel> {
  // The first trip starts where and when the seekers were released. Seekers move on once the previous answer is in (when it was logged), or as
  // soon as they asked if they left before the answer or asked from a train; the
  // trip ends when the next question is asked.
  const askedAt = (q: QuestionRecord) => asked.get(q.id) ?? q.createdAt
  const leftAt = (q: QuestionRecord) => (leftEarly.has(q.id) || onTrain.has(q.id) ? askedAt(q) : q.createdAt)
  const out = new Map<string, Travel>()
  const day = timetables(net, live)
  const fastest = (from: LatLng, onBoard: string | undefined, to: LatLng, at: number) => {
    const { tt, sec } = day(at)
    if (!tt) return null
    let secs: number
    let legs: Leg[]
    if (onBoard) {
      // Already aboard: they ride on from the nearest station, on any train
      // that left it up to 3 min before they asked.
      const quick = rideOnTrip(tt, from, to, sec)
      secs = quick.secs
      legs = quick.legs
    } else {
      const a = earliestArrivals(tt, from, sec)
      const best = arrivalAt(tt, a, to)
      secs = best.at - sec
      legs = best.station < 0 ? [] : legsTo(tt, a, best.station)
    }
    const rides = legs.flatMap((l) => (l.kind === 'ride' ? [l.route] : []))
    return { fastest: Math.round(secs / 60), via: rides.length ? rides.join(' → ') : 'walking' }
  }
  const mins = (from: number, to: number) => Math.max(0, Math.round((to - from) / 60_000))
  let prev: { left: number; spot: LatLng; onBoard?: string; start?: boolean } | null = start && { left: start.at, spot: start.spot, start: true }
  for (const q of [...questions].sort((a, b) => a.createdAt - b.createdAt)) {
    const here = travelSpot(q, onTrain, askedFrom)
    if (!here) continue
    const { spot } = here
    if (endgameAt !== undefined && q.createdAt >= endgameAt) break
    if (prev && !randomized.has(q.id)) {
      const left = prev.left
      const startSpot = thermoStart(q)
      const startAt = started[q.id]
      const split = startSpot && startAt !== undefined && startAt > left && startAt < askedAt(q)
      const resume = resumeAfterCurse(curses, left, split ? startAt : askedAt(q), STATIONS)
      if (resume) {
        const from = resume.spot ?? prev.spot
        const aboard = resume.spot ? undefined : prev.onBoard
        const afterCurse = resume.curse ? resume.curse.name || 'the curse' : undefined
        if (split) {
          const toStart = fastest(from, aboard, startSpot, resume.at)
          const ride = curseOver(curses, startAt, askedAt(q)) ? null : fastest(startSpot, undefined, spot, startAt)
          if (toStart) {
            out.set(q.id, {
              ...toStart,
              took: mins(resume.at, startAt),
              onBoard: aboard ? [aboard] : [],
              afterCurse,
              fromStart: prev.start && !resume.spot,
              from,
              leaveAt: resume.at,
              aboard: !!aboard,
              ...(ride && { ride: { ...ride, took: mins(startAt, askedAt(q)) } }),
            })
          }
        } else {
          const best = fastest(from, aboard, spot, resume.at)
          if (best) {
            out.set(q.id, {
              ...best,
              took: mins(resume.at, askedAt(q)),
              onBoard: [aboard, here.onBoard].filter((n): n is string => !!n),
              afterCurse,
              fromStart: prev.start && !resume.spot,
              from,
              leaveAt: resume.at,
              aboard: !!aboard,
            })
          }
        }
      }
    }
    prev = { left: leftAt(q), ...here }
  }
  return out
}

// Each ranked question's move against every move the seekers could have made
// instead, judged on the stations they still believed possible when they asked. Photo, randomized, endgame and curse-time questions have no travel row,
// so no rank; neither does a trip that beat the timetable by too much.
function moveRanks(
  net: NetworkFile,
  questions: QuestionRecord[],
  travel: Map<string, Travel>,
  believedAt: (t: number) => Station[],
  asked: Map<string, number>,
  live: LiveDay | null,
  askedFrom: Record<string, LatLng>,
  vetoes: QuestionRecord[],
): Map<string, MoveRank> {
  const out = new Map<string, MoveRank>()
  const day = timetables(net, live)
  for (const q of questions) {
    const tr = travel.get(q.id)
    if (!tr || !rankable(q)) continue
    const legs = [{ fastest: tr.fastest, took: tr.took }, ...(tr.ride ? [tr.ride] : [])]
    if (legs.some((l) => scheduleMismatch(l.fastest, l.took))) continue
    const { tt, sec } = day(tr.leaveAt)
    const spot = spotOf(q, askedFrom)
    if (!tt || !spot) continue
    // judged on the fastest trip: time spent beyond it shows on the travel line, not as a worse move
    const minutes = legs.reduce((m, l) => m + l.fastest, 0)
    const toStation = minutesToStations(tt, tr.from, sec, tr.aboard)
    const extra = offStationSpots(tt, tr.from, sec, tr.aboard, STATIONS, toStation)
    const at = asked.get(q.id) ?? q.createdAt
    const believed = believedAt(Math.max(tr.leaveAt, at - 1))
    const vetoed = new Set(vetoes.filter((v) => (asked.get(v.id) ?? v.createdAt) < at).map((v) => questionKey(v.kind, v.params)))
    const r = rankMove(q, minutes, spot, believed, STATIONS, toStation, paceFrom(tr.from, STATIONS, toStation), extra, tr.from, REACH_MINUTES, vetoed)
    if (r) out.set(q.id, r)
  }
  return out
}

// Each question whose stretch since the previous one is cut by a curse and can't
// be ranked from where it was cleared. Timed like the travel rows: from leaving
// the previous question to this one's ask.
function cursedQuestions(
  questions: QuestionRecord[],
  curses: ReviewCurse[],
  asked: Map<string, number>,
  leftEarly: Set<string>,
  onTrain: Set<string>,
  started: Record<string, number>,
  startAt?: number,
): Map<string, ReviewCurse> {
  const askedAt = (q: QuestionRecord) => asked.get(q.id) ?? q.createdAt
  const out = new Map<string, ReviewCurse>()
  let prev = startAt
  for (const q of [...questions].sort((a, b) => a.createdAt - b.createdAt)) {
    // A thermometer with a started time is ranked up to its start pin.
    const set = started[q.id]
    const to =
      prev !== undefined && thermoStart(q) && set !== undefined && set > prev && set < askedAt(q) ? set : askedAt(q)
    const c = prev === undefined ? null : curseOver(curses, prev, to)
    if (c && prev !== undefined && !resumeAfterCurse(curses, prev, to, STATIONS)) out.set(q.id, c)
    prev = leftEarly.has(q.id) || onTrain.has(q.id) ? to : q.createdAt
  }
  return out
}

interface CurseTrips {
  listed: ClearTrip | null
  hindsight: ClearTrip | null
}

function curseTrips(
  net: NetworkFile,
  curses: ReviewCurse[],
  questions: QuestionRecord[],
  onTrain: Set<string>,
  live: LiveDay | null = null,
): Map<string, CurseTrips> {
  const out = new Map<string, CurseTrips>()
  const day = timetables(net, live)
  for (const c of curses) {
    if (!c.clearAt?.length && !c.hindsightAt?.length) continue
    const origin = curseOrigin(c, questions, STATIONS, (q) => travelSpot(q, onTrain)?.spot ?? null)
    const { tt } = day(c.startAt)
    if (!origin || !tt) continue
    out.set(c.id, {
      listed: c.clearAt?.length ? fastestClear(tt, origin, c, STATIONS) : null,
      hindsight: c.hindsightAt?.length ? fastestClear(tt, origin, c, STATIONS, c.hindsightAt) : null,
    })
  }
  return out
}

// Games are played in the Bay Area, so the review shows Pacific time on any device.
const TZ = 'America/Los_Angeles'
const clock = (t: number) => new Date(t).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit', timeZone: TZ })
const day = (t: number) => new Date(t).toLocaleDateString([], { weekday: 'short', month: 'numeric', day: 'numeric', timeZone: TZ })
const dayKey = (t: number) => pacificTime(t).date
const startOf = (r: ReviewRound) => r.review?.startAt ?? r.game.questions[0]?.createdAt ?? r.savedAt

// "Sat 11/28, round 3, 2:10 pm": rounds are numbered within their day
function roundLabels(rounds: ReviewRound[]): Map<string, string> {
  const byDay = new Map<string, ReviewRound[]>()
  for (const r of rounds) {
    const k = dayKey(startOf(r))
    byDay.set(k, [...(byDay.get(k) ?? []), r])
  }
  const out = new Map<string, string>()
  for (const list of byDay.values()) {
    list.sort((a, b) => startOf(a) - startOf(b))
    list.forEach((r, i) => out.set(r.id, `${day(startOf(r))}, round ${i + 1}, ${clock(startOf(r))}`))
  }
  return out
}

function download(name: string, text: string) {
  const url = URL.createObjectURL(new Blob([text], { type: 'application/json' }))
  const a = document.createElement('a')
  a.href = url
  a.download = name
  a.click()
  URL.revokeObjectURL(url)
}

// datetime-local <-> unix ms, in Pacific time
const pad = (n: number) => String(n).padStart(2, '0')
const toLocalInput = (t?: number) => {
  if (t === undefined) return ''
  const { date, sec } = pacificTime(t)
  return `${date}T${pad(Math.floor(sec / 3600))}:${pad(Math.floor(sec / 60) % 60)}`
}
const fromLocalInput = (v: string) => {
  if (!v) return undefined
  const [d, hm = '0:0'] = v.split('T')
  const [h, m] = hm.split(':').map(Number)
  const want = Date.parse(`${d}T00:00:00Z`) + (h * 60 + m) * 60_000
  let t = want
  for (let i = 0; i < 2; i++) {
    const p = pacificTime(t)
    t += want - (Date.parse(`${p.date}T00:00:00Z`) + p.sec * 1000)
  }
  return t
}

// The open round, replay time and whether the edit page is open live in the
// URL hash so a reload stays put.
function readHash() {
  const p = new URLSearchParams(location.hash.slice(1))
  const t = Number(p.get('t'))
  const tab = p.get('tab')
  return {
    round: p.get('round'),
    t: p.get('t') !== null && Number.isFinite(t) ? t : undefined,
    editing: p.get('edit') === '1' || tab === 'setup' || tab === 'cleanup',
  }
}

function writeHash(params: Record<string, string>) {
  const hash = new URLSearchParams(params).toString()
  history.replaceState(history.state, '', hash ? `#${hash}` : location.pathname + location.search)
}

export default function ReviewApp() {
  const [rounds, setRounds] = useState<ReviewRound[]>(() => mergeRounds(loadSavedRounds(), [], loadLocalSetups()))
  const [status, setStatus] = useState<string>('Loading saved rounds…')
  const [openId, setOpenId] = useState<string | null>(() => readHash().round)
  const [loaded, setLoaded] = useState(false)
  const [liveEmpty, setLiveEmpty] = useState(() => isEmptyBoard(loadGame()))

  const refresh = useCallback(async () => {
    await flushUploads()
    const local = loadSavedRounds()
    try {
      const remote = await fetchRemoteRounds()
      setRounds(mergeRounds(local, remote, loadLocalSetups()))
      const waiting = pendingUploads().length
      setStatus(waiting ? `${waiting} round${waiting === 1 ? '' : 's'} waiting to upload.` : '')
    } catch {
      setRounds(mergeRounds(local, [], loadLocalSetups()))
      setStatus("Couldn't reach the review server: showing rounds saved on this phone.")
    }
    setLoaded(true)
  }, [])

  useEffect(() => {
    void refresh()
  }, [refresh])

  const labels = useMemo(() => roundLabels(rounds), [rounds])
  const open = rounds.find((r) => r.id === openId) ?? null

  useEffect(() => {
    if (openId === null) writeHash({})
    else if (loaded && !open) setOpenId(null)
  }, [openId, loaded, open])

  function saveLastRound() {
    if (!confirm('Save the board on this phone as a round and clear it?')) return
    saveRound(loadGame())
    saveGame({ ...emptyGame })
    setLiveEmpty(true)
    void refresh()
  }

  function onImport(file: File) {
    void file.text().then((text) => {
      const res = importRound(text)
      if (typeof res === 'string') alert(res)
      else void refresh()
    })
  }

  if (open) {
    return (
      <RoundView
        round={open}
        label={labels.get(open.id) ?? ''}
        onBack={() => setOpenId(null)}
        onSaved={(review) => setRounds((rs) => rs.map((r) => (r.id === open.id ? { ...r, review } : r)))}
      />
    )
  }

  if (openId && !loaded)
    return (
      <div className="review-home">
        <p className="hint">Loading round…</p>
      </div>
    )

  return (
    <div className="review-home">
      <header className="review-head">
        <h1>{MAP_NAME} game review</h1>
        <label className="region-pick">
          map
          <select value={ACTIVE_REGION_ID} onChange={(e) => setActiveRegion(e.target.value)}>
            {REGIONS.map((r) => (
              <option key={r.id} value={r.id}>
                {r.name}
              </option>
            ))}
          </select>
        </label>
      </header>
      <div className="review-actions">
        <button onClick={saveLastRound} disabled={liveEmpty}>
          Save last round
        </button>
        <label className="review-import">
          Import (this phone only)
          <input type="file" accept="application/json,.json" onChange={(e) => e.target.files?.[0] && onImport(e.target.files[0])} />
        </label>
        <button onClick={() => void refresh()}>Refresh</button>
      </div>
      {status && <p className="hint">{status}</p>}
      {rounds.length === 0 && <p className="hint">No saved rounds yet.</p>}
      <ul className="review-rounds">
        {rounds.map((r) => (
          <li key={r.id}>
            <button className="review-open" onClick={() => setOpenId(r.id)}>
              <strong>{labels.get(r.id)}</strong>
              <span className="hint">
                {r.game.questions.length} question{r.game.questions.length === 1 ? '' : 's'}
                {r.remote ? '' : ' · on this phone only'}
              </span>
            </button>
            <div className="qactions">
              <button onClick={() => download(`round-${r.id}.json`, exportRound(r))}>Export</button>
              <button
                onClick={() => {
                  if (!confirm(`Delete ${labels.get(r.id)} for everyone?`)) return
                  void deleteRound(r).then(() => refresh())
                }}
              >
                Delete
              </button>
            </div>
          </li>
        ))}
      </ul>
    </div>
  )
}

// Until the reviewer picks one, a round played on a Saturday or Sunday reviews on
// weekend service; a Weekend the game saved (a holiday) is kept.
function defaultDayType(saved: DayType, date: string): DayType {
  const day = new Date(`${date}T12:00:00Z`).getUTCDay()
  return saved === 'we' || day === 0 || day === 6 ? 'we' : 'wd'
}

function RoundView({
  round,
  label,
  onBack,
  onSaved,
}: {
  round: ReviewRound
  label: string
  onBack: () => void
  onSaved: (r: ReviewSetup) => void
}) {
  const [initial] = useState(() => {
    const h = readHash()
    // a round nobody has set up yet opens on the edit page
    return h.round === round.id ? h : { t: undefined, editing: !round.review }
  })
  const [editing, setEditing] = useState(initial.editing)
  // phones: the Timeline is a bottom sheet over the map
  const [sheetOpen, setSheetOpen] = useState(false)
  const [setup, setSetup] = useState<ReviewSetup>(
    () =>
      round.review ?? {
        excluded: round.game.questions.filter((q) => !q.active || q.vetoed).map((q) => q.id),
      },
  )
  const gameDate = setup.gameDate ?? pacificTime(round.savedAt).date
  // The round as the review sees it, oldest question first: log times corrected
  // in cleanup replace the saved ones (the saved game is never changed).
  const game = useMemo(() => {
    const fixed = setup.loggedAt ?? {}
    const questions = [...round.game.questions, ...(setup.added ?? [])]
      .map((q) => (fixed[q.id] === undefined ? q : { ...q, createdAt: fixed[q.id] }))
      .sort((a, b) => a.createdAt - b.createdAt)
    return { ...round.game, questions, dayType: setup.dayType ?? defaultDayType(round.game.dayType, gameDate) }
  }, [round.game, setup.loggedAt, setup.added, setup.dayType, gameDate])
  const [saveMsg, setSaveMsg] = useState('')
  const [showReach, setShowReach] = useState(false)
  const excluded = useMemo(() => new Set(setup.excluded ?? []), [setup.excluded])
  const base = useMemo(() => STATIONS.filter((s) => s.headwayMin[game.dayType] <= ELIGIBLE_HEADWAY_MIN), [game.dayType])
  const events = useMemo(() => buildTimeline(base, game, excluded, setup.hiderStation), [base, game, excluded, setup.hiderStation])
  const questions = useMemo(() => countedQuestions(game, excluded), [game, excluded])
  const net = useNetwork()
  const curses = useMemo(() => setup.curses ?? [], [setup.curses])
  const liveState = useLiveDay(net, game.questions, setup.startAt, setup.foundAt)
  const live = liveState.status === 'ok' ? liveState.day : null
  const onTrain = useMemo(() => new Set(setup.onTrain ?? []), [setup.onTrain])
  const randomized = useMemo(() => new Set(setup.randomized ?? []), [setup.randomized])
  const leftEarly = useMemo(() => new Set(setup.leftEarly ?? []), [setup.leftEarly])
  const askAt = useMemo(() => askTimes(game.questions, game.gameSize, setup.askedAt), [game.questions, game.gameSize, setup.askedAt])
  const askedFrom = useMemo(() => setup.askedFrom ?? {}, [setup.askedFrom])
  const seekerStart = useMemo(() => {
    const s = STATIONS.find((x) => x.id === setup.startStation)
    const spot = setup.startSpot ?? (s ? { lat: s.lat, lon: s.lon } : null)
    return spot && setup.startAt !== undefined ? { spot, at: setup.startAt } : null
  }, [setup.startAt, setup.startStation, setup.startSpot])
  const travel = useMemo(
    () => (net && net !== 'none' ? travelBetweenQuestions(net, questions, curses, onTrain, askAt, setup.endgameStartAt, randomized, leftEarly, setup.startedAt, live, seekerStart, askedFrom) : new Map<string, Travel>()),
    [net, questions, curses, onTrain, askAt, setup.endgameStartAt, randomized, leftEarly, setup.startedAt, live, seekerStart, askedFrom],
  )
  // Ranking takes seconds, so it waits for Done instead of re-running on each edit.
  const rankInputs = useMemo(
    () => ({ net, questions, travel, base, game, askAt, live, askedFrom }),
    [net, questions, travel, base, game, askAt, live, askedFrom],
  )
  const [rankedFor, setRankedFor] = useState<typeof rankInputs | null>(editing ? null : rankInputs)
  if (!editing && rankedFor !== rankInputs) setRankedFor(rankInputs)
  const ranks = useMemo(() => {
    const r = rankedFor
    return r?.net && r.net !== 'none'
      ? moveRanks(r.net, r.questions, r.travel, (at) => remainingAt(r.base, r.game, r.questions, at), r.askAt, r.live, r.askedFrom, r.game.questions.filter((v) => v.vetoed))
      : new Map<string, MoveRank>()
  }, [rankedFor])
  const cursed = useMemo(
    () => cursedQuestions(questions, curses, askAt, leftEarly, onTrain, setup.startedAt ?? {}, setup.startAt),
    [questions, curses, askAt, leftEarly, onTrain, setup.startedAt, setup.startAt],
  )
  const trips = useMemo(
    () => (net && net !== 'none' ? curseTrips(net, curses, questions, onTrain, live) : new Map<string, CurseTrips>()),
    [net, curses, questions, onTrain, live],
  )
  // Where the hider could have got to (best case): from the exact start spot (or
  // the start station) at game start, one hiding period before the seekers were
  // released, within the cutoff.
  const cutoffMin = setup.cutoffMin ?? REVIEW_CUTOFF_MIN[game.gameSize]
  const reach = useMemo(() => {
    if (!net || net === 'none' || setup.startAt === undefined) return null
    const s = STATIONS.find((x) => x.id === setup.startStation)
    const from = setup.startSpot ?? (s ? { lat: s.lat, lon: s.lon } : null)
    if (!from) return null
    const leave = setup.startAt - SIZE_PARAMS[game.gameSize].hidingPeriodMin * 60_000
    const { tt, sec } = timetables(net, live)(leave)
    return tt ? { leave, ids: hiderReach(tt, from, sec, cutoffMin) } : null
  }, [net, live, setup.startAt, setup.startStation, setup.startSpot, game.gameSize, cutoffMin])
  const reachCount = reach ? base.filter((b) => reach.ids.has(b.id)).length : 0
  const reachToggle = (text: string, className = 'chk') =>
    reach && (
      <label className={className}>
        <input type="checkbox" checked={showReach} onChange={(e) => setShowReach(e.target.checked)} />
        {text}
      </label>
    )
  // Only hand cross-outs before the first question are judged: after that the
  // answers can explain them.
  const firstQuestionAt = game.questions[0]?.createdAt ?? Infinity
  const couldReach = useCallback(
    (ev: TimelineEvent) => ev.kind === 'out' && ev.at < firstQuestionAt && !!reach?.ids.has(ev.stationId),
    [reach, firstQuestionAt],
  )
  const standIn = useMemo(() => {
    if (!net || net === 'none' || !questions.length) return null
    const { date } = pacificTime(questions[0].createdAt)
    const d = serviceDate(net, date)
    return d && d !== date ? d : null
  }, [net, questions])
  const rows = useMemo(
    () =>
      [
        ...(setup.endgameStartAt !== undefined ? [{ at: setup.endgameStartAt, endgame: true as const }] : []),
        ...events.map((ev, i) => ({ at: ev.at, ev, i })),
        ...curses.map((c) => ({ at: c.startAt, curse: c })),
      ]
        .sort((a, b) => a.at - b.at)
        .reduce<Row[]>((out, r) => {
          // consecutive hand cross-outs (or put-backs) collapse into one row
          const prev = out[out.length - 1]
          if ('ev' in r && r.ev.kind !== 'question') {
            if (prev && 'group' in prev && prev.group[0].ev.kind === r.ev.kind) prev.group.push(r)
            else if (prev && 'ev' in prev && prev.ev.kind === r.ev.kind) out[out.length - 1] = { at: prev.at, group: [prev, r] }
            else out.push(r)
          } else out.push(r)
          return out
        }, []),
    [events, curses, setup.endgameStartAt],
  )

  const first = events[0]?.at ?? round.savedAt
  const last = events[events.length - 1]?.at ?? round.savedAt
  const [t, setT] = useState(initial.t ?? last)
  useEffect(() => writeHash({ round: round.id, t: String(t), ...(editing ? { edit: '1' } : {}) }), [round.id, t, editing])
  // Prev/Next stop at every timeline row that can change the count: each
  // question, each run of hand cross-outs (or put-backs) and the endgame
  // start (listed before a question asked at the same moment), not curses.
  const steps = useMemo(
    () =>
      rows.flatMap((r): Step[] => {
        if ('curse' in r) return []
        if ('endgame' in r) return [{ at: r.at, endgame: true }]
        if ('ev' in r) return [{ at: r.ev.at, before: r.ev.before, left: r.ev.left, ev: r.ev, count: 1 }]
        const a = r.group[0].ev
        const z = r.group[r.group.length - 1].ev
        return [{ at: z.at, before: a.before, left: z.left, ev: a, count: r.group.length }]
      }),
    [rows],
  )
  const step = steps.reduce((k, e, i) => (e.at <= t ? i : k), -1)
  const cur = step >= 0 ? steps[step] : null
  // Prev/Next scroll the list so the highlighted row is in view; scrolling by
  // hand afterwards is left alone.
  const panelRef = useRef<HTMLDivElement>(null)
  const follow = useRef(false)
  const go = (i: number) => {
    follow.current = true
    setT(i < 0 ? Math.min(first, steps[0]?.at ?? first) - 1 : steps[Math.min(i, steps.length - 1)].at)
  }
  useEffect(() => {
    if (!follow.current) return
    follow.current = false
    const panel = panelRef.current
    if (!panel) return
    const row = panel.querySelector<HTMLElement>('.review-timeline > .review-on')
    let top = 0
    if (row) {
      const pr = panel.getBoundingClientRect()
      const rr = row.getBoundingClientRect()
      top = panel.scrollTop + rr.top - pr.top - (panel.clientHeight - rr.height) / 2
    }
    panel.scrollTo({ top, behavior: 'smooth' })
  }, [t])
  const remaining = useMemo(() => remainingAt(base, game, questions, t), [base, game, questions, t])
  const eliminated = useMemo(() => {
    const keep = new Set(remaining.map((s) => s.id))
    return base.filter((s) => !keep.has(s.id))
  }, [base, remaining])
  // Past the endgame start the map shows the endgame board, like the game does:
  // one station's hiding zone, with endgame questions shaded inside it (no
  // stripes). The station is the hider's (Setup), else the one the board locked
  // endgame onto, else the only one left.
  const inEndgame = setup.endgameStartAt !== undefined && t >= setup.endgameStartAt
  const endgameStation = useMemo(() => {
    if (!inEndgame) return null
    const id = setup.hiderStation ?? game.endgame ?? (remaining.length === 1 ? remaining[0].id : null)
    return (id && STATIONS.find((s) => s.id === id)) || null
  }, [inEndgame, setup.hiderStation, game.endgame, remaining])
  // the endgame start falls after `at` and the replay has reached it (its row is the current one)
  const endgameSince = (at: number) => setup.endgameStartAt !== undefined && setup.endgameStartAt > at && setup.endgameStartAt <= t
  const records = useMemo(
    () =>
      questions
        .filter((q) => q.createdAt <= t)
        .map((q) => {
          const rec = asActive(q)
          const endgame = setup.endgameStartAt !== undefined && q.createdAt >= setup.endgameStartAt
          return endgame === !!rec.endgame ? rec : { ...rec, endgame }
        }),
    [questions, t, setup.endgameStartAt],
  )
  const manualAt = useMemo(
    () =>
      new Set(
        game.eliminationLog.filter((m) => m.outAt <= t && (m.backAt === undefined || m.backAt > t)).map((m) => m.stationId),
      ),
    [game.eliminationLog, t],
  )
  // "Map: top move" on a ranked question: the stations still possible before it,
  // split by the top move's answer at the hider's station (else the larger side).
  const [altFor, setAltFor] = useState<string | null>(null)
  const [fitKey, setFitKey] = useState(0)
  const curQ = cur && !cur.endgame && cur.ev.kind === 'question' ? cur.ev.record : null
  const alt = useMemo(() => {
    const r = curQ && altFor === curQ.id ? ranks.get(curQ.id) : undefined
    if (!curQ || !r || r.top === r.mine) return null
    const sides = r.top.sides
    let side = setup.hiderStation !== undefined ? sides[setup.hiderStation] : undefined
    if (side === undefined) {
      const count = new Map<number | string | boolean, number>()
      for (const v of Object.values(sides)) count.set(v, (count.get(v) ?? 0) + 1)
      side = [...count].sort((a, b) => b[1] - a[1])[0][0]
    }
    const keep = base.filter((s) => sides[s.id] === side)
    const ids = new Set(keep.map((s) => s.id))
    const tq = r.top.question
    const answer = side === true ? tq?.yes : side === false ? tq?.no : undefined
    const record: QuestionRecord | null =
      tq && answer
        ? { id: `top-move:${curQ.id}`, kind: tq.kind, createdAt: curQ.createdAt, params: { ...tq.params, answer }, eliminates: true, active: true }
        : null
    return { q: curQ, rank: r, remaining: keep, eliminated: base.filter((s) => !ids.has(s.id)), at: r.top.at, record }
  }, [curQ, altFor, ranks, base, setup.hiderStation])
  const pickedPoints = useMemo(() => {
    const pts: { label: string; point: LatLng; color: string }[] = []
    if (setup.hiderStation) {
      const h = STATIONS.find((s) => s.id === setup.hiderStation)
      if (h) pts.push({ label: `Hider: ${h.name}`, point: { lat: h.lat, lon: h.lon }, color: '#d97706' })
    }
    if (alt?.at) pts.push({ label: `Top move: ${alt.rank.top.label} at ${alt.rank.top.where}`, point: alt.at, color: '#7c3aed' })
    return pts
  }, [setup.hiderStation, alt])

  function edit(patch: Partial<ReviewSetup>) {
    setSetup((s) => ({ ...s, ...patch }))
    setSaveMsg('')
  }
  async function save() {
    setSaveMsg('Saving…')
    const ok = await saveSetup(round, setup)
    onSaved(setup)
    setSaveMsg(ok ? 'Saved for everyone.' : round.remote ? "Saved on this phone; couldn't reach the server." : 'Saved on this phone.')
  }
  // Done saves any unsaved edits before going back to the timeline.
  async function done() {
    if (!saveMsg) await save()
    setEditing(false)
  }
  const stationOptions = useMemo(() => [...base].sort((a, b) => a.name.localeCompare(b.name)), [base])

  return (
    <div className="app">
      <header className="topbar">
        <button className="review-back" onClick={onBack}>
          ← Rounds
        </button>
        <div className="brand">{label}</div>
        {!editing && (
          <div className="counts">
            <strong>{alt ? alt.remaining.length : remaining.length}</strong> of {base.length} {alt ? 'after the top move' : `at ${clock(t)}`}
          </div>
        )}
        <button className="review-back review-edit" disabled={saveMsg === 'Saving…'} onClick={() => (editing ? void done() : setEditing(true))}>
          {editing ? 'Done' : 'Edit'}
        </button>
      </header>
      <div className={`body${sheetOpen && !editing ? ' sheet-open' : ''}`}>
        {!editing && (
          <button className="sheet-toggle" onClick={() => setSheetOpen((v) => !v)} aria-label={sheetOpen ? 'Hide timeline' : 'Show timeline'}>
            {sheetOpen ? '▾ Map' : '▴ Timeline'}
          </button>
        )}
        {!editing && (
        <div className="mapwrap">
          <MapView
            viewResetKey={fitKey}
            remaining={endgameStation ? [endgameStation] : alt ? alt.remaining : remaining}
            eliminated={endgameStation ? base.filter((s) => s.id !== endgameStation.id) : alt ? alt.eliminated : eliminated}
            showEliminated
            satellite={false}
            starred={new Set()}
            manualEliminated={manualAt}
            units={game.units}
            onPickLocation={noop}
            onToggleStar={noop}
            onToggleEliminate={noop}
            records={alt ? [...records.filter((q) => q.id !== alt.q.id), ...(alt.record ? [alt.record] : [])] : records}
            preview={null}
            onClearPreview={noop}
            pickedPoints={pickedPoints}
            annotations={[]}
            onAddAnnotation={noop}
            onDeleteAnnotation={noop}
            onUpdateAnnotation={noop}
            onMovePoint={noop}
            onClearAnnotations={noop}
            endgameStation={endgameStation}
            hidingRadiusMi={hidingRadiusMi(game.gameSize, game.zoneCurses)}
            stripes
            focusTarget={null}
            poiFocus={null}
            onStartEndgame={noop}
            onExitEndgame={noop}
            pois={[]}
            stationView="normal"
            dayType={game.dayType}
            readOnly
            reachable={showReach && reach ? reach.ids : undefined}
          />
        </div>
        )}
        <aside className={`sidebar review-side${editing ? ' review-full' : ''}`}>
          {!editing && <button className="sheet-grab" onClick={() => setSheetOpen((v) => !v)} aria-label="Toggle timeline" />}
          {!editing && (
          <div className="review-step">
            <button onClick={() => go(step - 1)} disabled={step < 0}>
              ‹ Prev
            </button>
            <div className="review-now">
              {cur && !cur.endgame ? (
                <>
                  <span className="hint">
                    {step + 1} of {steps.length} · {clock(cur.at)} · {cur.before === cur.left ? `${cur.left} left` : `${cur.before} → ${cur.left} left`}
                  </span>
                  <div>
                    {cur.ev.kind === 'question'
                      ? describeRecord(cur.ev.record, game.units)
                      : `${cur.ev.kind === 'out' ? 'Crossed out' : 'Put back'} ${cur.count > 1 ? `${cur.count} stations` : (NAME.get(cur.ev.stationId) ?? cur.ev.stationId)}`}
                  </div>
                </>
              ) : cur ? (
                <>
                  <span className="hint">
                    {step + 1} of {steps.length} · {clock(cur.at)} · {remaining.length} left
                  </span>
                  <div>Endgame started{endgameStation ? `: ${endgameStation.name}` : ''}</div>
                </>
              ) : (
                <span className="hint">{steps.length ? 'Start, before anything was logged' : 'Nothing logged'}</span>
              )}
            </div>
            <button onClick={() => go(step + 1)} disabled={step >= steps.length - 1}>
              Next ›
            </button>
          </div>
          )}
          {!editing && (
            <div className="panel" ref={panelRef}>
              <Scorecard
                ranks={ranks}
                questions={questions}
                endgameAt={setup.endgameStartAt}
                units={game.units}
                onPick={(id) => {
                  const ev = events.find((e) => e.kind === 'question' && e.record.id === id)
                  if (!ev) return
                  follow.current = true
                  setT(ev.at)
                }}
              />
              {reachToggle(`Ring the ${reachCount} stations the hider could reach in ${cutoffMin} min`, 'chk reach-chk')}
              {standIn && (
                <p className="hint">
                  This game day isn't in the saved timetable, so times use the published schedule for {standIn} (same
                  weekday).
                </p>
              )}
              {liveState.status !== 'ok' && (
                <p className="hint">
                  {liveState.status === 'loading'
                    ? "Loading the recorder's real train times…"
                    : liveState.status === 'error'
                    ? "Couldn't reach the recorder, so train times are the published timetable."
                    : 'The recorder has no train times for this round, so train times are the published timetable.'}
                </p>
              )}
              {events.length === 0 && <p className="hint">Nothing was logged in this round.</p>}
              <ul className="qlist review-timeline">
                {rows.map((r) =>
                  'group' in r ? (
                    <GroupRow
                      key={`g-${r.group[0].i}`}
                      group={r.group}
                      couldReach={couldReach}
                      on={r.group[0].ev.at <= t && (events[r.group[r.group.length - 1].i + 1]?.at ?? Infinity) > t && !endgameSince(r.group[0].ev.at)}
                      onPick={() => setT(r.group[r.group.length - 1].ev.at)}
                    />
                  ) : 'endgame' in r ? (
                    <li key="endgame" className={inEndgame && (events.find((e) => e.at > r.at)?.at ?? Infinity) > t ? 'review-on' : ''} onClick={() => setT(r.at)}>
                      <div className="qtext">
                        <span className="review-time">{clock(r.at)}</span> Endgame started{endgameStation ? `: ${endgameStation.name}` : ''}
                        <span className="tag">endgame</span>
                      </div>
                    </li>
                  ) : 'curse' in r ? (
                    <CurseRow key={`c-${r.curse.id}`} curse={r.curse} trips={trips.get(r.curse.id)} on={r.curse.startAt <= t && r.curse.endAt > t} onPick={() => setT(Math.min(Math.max(r.curse.startAt, first), last))} />
                  ) : (
                    <TimelineRow
                      key={r.i}
                      ev={r.ev}
                      travel={r.ev.kind === 'question' ? travel.get(r.ev.record.id) : undefined}
                      rank={r.ev.kind === 'question' ? ranks.get(r.ev.record.id) : undefined}
                      curse={r.ev.kind === 'question' ? cursed.get(r.ev.record.id) : undefined}
                      endgame={r.ev.kind === 'question' && setup.endgameStartAt !== undefined && r.ev.record.createdAt >= setup.endgameStartAt}
                      randomized={r.ev.kind === 'question' && randomized.has(r.ev.record.id)}
                      reachable={couldReach(r.ev)}
                      units={game.units}
                      on={r.ev.at <= t && (events[r.i + 1]?.at ?? Infinity) > t && !endgameSince(r.ev.at)}
                      onPick={() => setT(r.ev.at)}
                      showAlt={r.ev.kind === 'question' && altFor === r.ev.record.id}
                      askedNear={r.ev.kind === 'question' ? nearName(spotOf(r.ev.record, askedFrom)) : undefined}
                      onShowAlt={(v) => {
                        setAltFor(v && r.ev.kind === 'question' ? r.ev.record.id : null)
                        setFitKey((k) => k + 1)
                      }}
                    />
                  ),
                )}
              </ul>
            </div>
          )}
          {editing && (
            <div className="panel qform">
              <h2 className="review-section">Setup</h2>
              <div className="row">
                <label>Game date</label>
                <input type="date" value={gameDate} onChange={(e) => edit({ gameDate: e.target.value })} />
              </div>
              <div className="row">
                <label>Service</label>
                <div className="seg">
                  <button className={game.dayType === 'wd' ? 'on' : ''} onClick={() => edit({ dayType: 'wd' })}>Weekday</button>
                  <button className={game.dayType === 'we' ? 'on' : ''} onClick={() => edit({ dayType: 'we' })}>Weekend</button>
                </div>
              </div>
              <div className="row">
                <label>Seekers released</label>
                <input type="datetime-local" value={toLocalInput(setup.startAt)} onChange={(e) => edit({ startAt: fromLocalInput(e.target.value) })} />
              </div>
              <div className="row">
                <label>Start station</label>
                <StationSelect value={setup.startStation} options={stationOptions} onChange={(v) => edit({ startStation: v })} />
              </div>
              <div className="row">
                <label>Exact start</label>
                <SpotInput value={setup.startSpot} onChange={(v) => edit({ startSpot: v })} />
              </div>
              <div className="row">
                <label>Hider's station</label>
                <StationSelect value={setup.hiderStation} options={stationOptions} onChange={(v) => edit({ hiderStation: v })} />
              </div>
              <div className="row">
                <label>Hider cutoff (min)</label>
                <input
                  type="number"
                  min={1}
                  value={cutoffMin}
                  onChange={(e) => edit({ cutoffMin: e.target.value ? Number(e.target.value) : undefined })}
                />
              </div>
              <p className="hint">
                {reach
                  ? `Hider could reach ${reachCount} of ${base.length} stations in ${cutoffMin} min, leaving at ${clock(reach.leave)}.`
                  : 'Set seekers released and the start station (or exact start) to check hand cross-outs against where the hider could have got to.'}
              </p>
              {reachToggle('Ring them on the Timeline map')}
              <div className="row">
                <label>Endgame started</label>
                <input type="datetime-local" value={toLocalInput(setup.endgameStartAt)} onChange={(e) => edit({ endgameStartAt: fromLocalInput(e.target.value) })} />
              </div>
              <div className="row">
                <label>Hider found</label>
                <input type="datetime-local" value={toLocalInput(setup.foundAt)} onChange={(e) => edit({ foundAt: fromLocalInput(e.target.value) })} />
              </div>
              <CurseEditor curses={curses} options={stationOptions} defaultAt={first} onChange={(next) => edit({ curses: next })} />
            </div>
          )}
          {editing && (
            <div className="panel">
              <h2 className="review-section">Cleanup</h2>
              <AddQuestion
                game={game}
                date={gameDate}
                options={stationOptions}
                remainingAt={(at) => remainingAt(base, game, questions, at)}
                onAdd={(q) => edit({ added: [...(setup.added ?? []), q] })}
              />
              <ul className="qlist">
                {game.questions.map((q, i) => {
                  const flags: string[] = []
                  if (setup.startAt !== undefined && q.createdAt < setup.startAt) flags.push('before release')
                  const prev = game.questions[i - 1]
                  if (prev && prev.kind === q.kind && q.createdAt - prev.createdAt < 120_000 && JSON.stringify(prev.params) === JSON.stringify(q.params))
                    flags.push('possible duplicate')
                  const added = setup.added?.some((a) => a.id === q.id)
                  if (added) flags.push('added in review')
                  if (q.vetoed) flags.push('vetoed')
                  else if (!q.active) flags.push('disabled in game')
                  return (
                    <li key={q.id}>
                      <div className="review-qhead">
                      <label className="chk">
                        <input
                          type="checkbox"
                          checked={!excluded.has(q.id)}
                          disabled={q.vetoed}
                          onChange={(e) => {
                            const next = new Set(excluded)
                            if (e.target.checked) next.delete(q.id)
                            else next.add(q.id)
                            edit({ excluded: [...next] })
                          }}
                        />
                        {clock(q.createdAt)} · {describeRecord(q, game.units)}
                      </label>
                      {flags.map((f) => (
                        <span key={f} className="tag">
                          {f}
                        </span>
                      ))}
                      </div>
                      <label className="chk review-train">
                        <input
                          type="checkbox"
                          checked={randomized.has(q.id)}
                          onChange={(e) => {
                            const next = new Set(randomized)
                            if (e.target.checked) next.add(q.id)
                            else next.delete(q.id)
                            edit({ randomized: [...next] })
                          }}
                        />
                        randomized by hider
                      </label>
                      {spotOf(q, askedFrom) && (
                        <label className="chk review-train">
                          <input
                            type="checkbox"
                            checked={onTrain.has(q.id)}
                            onChange={(e) => {
                              const next = new Set(onTrain)
                              if (e.target.checked) next.add(q.id)
                              else next.delete(q.id)
                              edit({ onTrain: [...next] })
                            }}
                          />
                          asked on a train
                        </label>
                      )}
                      <label className="chk review-train">
                        <input
                          type="checkbox"
                          checked={leftEarly.has(q.id) || onTrain.has(q.id)}
                          disabled={onTrain.has(q.id)}
                          onChange={(e) => {
                            const next = new Set(leftEarly)
                            if (e.target.checked) next.add(q.id)
                            else next.delete(q.id)
                            edit({ leftEarly: [...next] })
                          }}
                        />
                        left before the answer
                      </label>
                      <div className="qform review-times">
                      {!spotOf(q) && (
                        <AskedFrom
                          value={askedFrom[q.id]}
                          options={stationOptions}
                          onChange={(v) => {
                            const next = { ...askedFrom }
                            if (v) next[q.id] = v
                            else delete next[q.id]
                            edit({ askedFrom: next })
                          }}
                        />
                      )}
                      <div className="row">
                        <label>Logged</label>
                        <input
                          type="time"
                          value={toLocalInput(q.createdAt).slice(11)}
                          onChange={(e) => {
                            const next = { ...setup.loggedAt }
                            const orig = [...round.game.questions, ...(setup.added ?? [])].find((o) => o.id === q.id)?.createdAt ?? q.createdAt
                            const at = e.target.value ? fromLocalInput(`${pacificTime(orig).date}T${e.target.value}`) : undefined
                            if (at === undefined || at === orig) delete next[q.id]
                            else next[q.id] = at
                            edit({ loggedAt: next })
                          }}
                        />
                        {setup.loggedAt?.[q.id] !== undefined && <span className="hint">edited</span>}
                      </div>
                      <div className="row">
                        <label>Asked</label>
                        <input
                          type="time"
                          value={toLocalInput(askAt.get(q.id)).slice(11)}
                          onChange={(e) => {
                            const next = { ...setup.askedAt }
                            const at = e.target.value ? fromLocalInput(`${pacificTime(q.createdAt).date}T${e.target.value}`) : undefined
                            if (at === undefined) delete next[q.id]
                            else next[q.id] = at
                            edit({ askedAt: next })
                          }}
                        />
                        {setup.askedAt?.[q.id] === undefined && q.askedAt === undefined && <span className="hint">assumed</span>}
                      </div>
                      {thermoStart(q) && (
                        <div className="row">
                          <label>Started</label>
                          <input
                            type="time"
                            value={toLocalInput(setup.startedAt?.[q.id]).slice(11)}
                            onChange={(e) => {
                              const next = { ...setup.startedAt }
                              const at = e.target.value ? fromLocalInput(`${pacificTime(q.createdAt).date}T${e.target.value}`) : undefined
                              if (at === undefined) delete next[q.id]
                              else next[q.id] = at
                              edit({ startedAt: next })
                            }}
                          />
                          <span className="hint">at start pin</span>
                        </div>
                      )}
                      </div>
                      {added && (
                        <button type="button" className="review-remove-q" onClick={() => edit({ added: setup.added?.filter((a) => a.id !== q.id) })}>
                          Remove
                        </button>
                      )}
                    </li>
                  )
                })}
              </ul>
            </div>
          )}
          {editing && (
            <div className="review-savebar">
              <button className={`primary${saveMsg ? ' review-saved' : ''}`} disabled={!!saveMsg} onClick={() => void save()}>
                {saveMsg === 'Saving…' ? 'Saving…' : saveMsg ? 'Saved ✓' : 'Save'}
              </button>
              {saveMsg && saveMsg !== 'Saving…' && <span className="hint">{saveMsg}</span>}
            </div>
          )}
        </aside>
      </div>
    </div>
  )
}

// Search box over a scrollable station list: type to narrow it, or scroll and tap.
function StationSelect({ value, options, onChange }: { value?: string; options: Station[]; onChange: (v?: string) => void }) {
  const [q, setQ] = useState('')
  const [open, setOpen] = useState(false)
  const picked = value ? options.find((s) => s.id === value) : undefined
  const shown = useMemo(() => {
    const words = q.toLowerCase().split(/\s+/).filter(Boolean)
    if (!words.length) return options
    const hay = (s: Station) => [s.name, ...s.aka, ...s.lines].join(' ').toLowerCase()
    const first = q.toLowerCase().trim()
    return options
      .filter((s) => words.every((w) => hay(s).includes(w)))
      .sort((a, b) => Number(!a.name.toLowerCase().startsWith(first)) - Number(!b.name.toLowerCase().startsWith(first)))
  }, [q, options])
  if (value && !open)
    return (
      <span className="station-chip">
        <button className="station-chip-name" onClick={() => setOpen(true)}>
          {picked?.name ?? value}
        </button>
        <button className="station-chip-x" aria-label="Clear" onClick={() => onChange(undefined)}>
          ✕
        </button>
      </span>
    )
  return (
    <div className="station-pick">
      <div className="search-input-wrap">
        <input
          type="search"
          className="suspect-search"
          placeholder="Search stations"
          value={q}
          autoFocus={open}
          onFocus={() => setOpen(true)}
          onChange={(e) => {
            setQ(e.target.value)
            setOpen(true)
          }}
        />
        {q && (
          <button className="search-clear" aria-label="Clear search" onClick={() => setQ('')}>
            ✕
          </button>
        )}
      </div>
      {open && (
        <>
          <ul className="station-list">
            {shown.map((s) => (
              <li key={s.id}>
                <button
                  className={s.id === value ? 'on' : ''}
                  onClick={() => {
                    onChange(s.id)
                    setQ('')
                    setOpen(false)
                  }}
                >
                  {s.name}
                  {s.lines.length > 0 && <span className="hint"> {s.lines.slice(0, 3).join(', ')}</span>}
                </button>
              </li>
            ))}
            {shown.length === 0 && <li className="hint">No station matches.</li>}
          </ul>
          <button className="station-done" onClick={() => (setQ(''), setOpen(false))}>
            Cancel
          </button>
        </>
      )}
    </div>
  )
}

type EventRow = { at: number; ev: TimelineEvent; i: number }
type Step = { at: number; endgame: true } | { at: number; endgame?: false; before: number; left: number; ev: TimelineEvent; count: number }
type Row = EventRow | { at: number; curse: ReviewCurse } | { at: number; group: EventRow[] } | { at: number; endgame: true }

function TimelineRow({
  ev,
  travel,
  rank,
  curse,
  endgame,
  randomized,
  reachable,
  units,
  on,
  onPick,
  showAlt,
  onShowAlt,
  askedNear,
}: {
  ev: TimelineEvent
  travel?: Travel
  rank?: MoveRank
  curse?: ReviewCurse
  endgame?: boolean
  randomized?: boolean
  reachable?: boolean
  units: 'imperial' | 'metric'
  on: boolean
  onPick: () => void
  showAlt?: boolean
  onShowAlt?: (show: boolean) => void
  askedNear?: string
}) {
  const wait = travel
    ? Math.max(0, travel.took - travel.fastest) + (travel.ride ? Math.max(0, travel.ride.took - travel.ride.fastest) : 0)
    : 0
  const text =
    ev.kind === 'question'
      ? describeRecord(ev.record, units)
      : `${ev.kind === 'out' ? 'Crossed out' : 'Put back'} ${NAME.get(ev.stationId) ?? ev.stationId}`
  const photo = ev.kind === 'question' && ev.record.kind === 'photo'
  return (
    <li className={on ? 'review-on' : ''} onClick={onPick}>
      <div className="qtext">
        <span className="review-time">{clock(ev.at)}</span> {text}
        {photo && !endgame && <span className="tag">unranked</span>}
        {curse && !endgame && <span className="tag curse">curse time</span>}
        {endgame && <span className="tag">endgame, not ranked</span>}
        {randomized && !endgame && <span className="tag">randomized, not ranked</span>}
        {ev.kind === 'question' && ev.record.curse && <span className="tag curse">curse info</span>}
      </div>
      <div className="qreward">
        {ev.before === ev.left ? `${ev.left} left` : `${ev.before} → ${ev.left} left`}
        {ev.keptHider === false && <span className="tag veto">ruled out hider's station</span>}
        {reachable && <span className="tag veto">hider could reach it</span>}
      </div>
      {travel && (
        <div className="hint">
          Fastest from {travel.afterCurse ? `where ${travel.afterCurse} was cleared` : travel.fromStart ? 'the start' : 'last spot'}
          {travel.ride && ' to the thermometer start'}: {travel.fastest} min ({travel.via}) · took {travel.took} min
          {travel.onBoard.length > 0 && ` · asked on a train, counted from ${travel.onBoard.join(' and ')}`}
          {scheduleMismatch(travel.fastest, travel.took) ? (
            <span className="tag">schedule mismatch, not counted</span>
          ) : (
            travel.fastest > travel.took && ' · beat the estimate, 0 min lost'
          )}
        </div>
      )}
      {rank && (
        <div className="hint review-rank" title={`${rank.bits.toFixed(2)} bits from ${rank.left} stations · ${rank.pace.toFixed(1)} min per mile closer`}>
          Move <strong>#{rank.rank.toLocaleString()}</strong> of {rank.of.toLocaleString()}{rank.rank > 1 && ` (top ${topPercent(rank)})`} · {rank.lost} min lost
          {wait > 0 && ` · ${wait} min before asking`}
          {rank.rank > 1 && rank.top.where && ` · top: ${rank.top.label} at ${rank.top.where}`}
        </div>
      )}
      {rank && on && ev.kind === 'question' && (
        <MoveCompare rank={rank} text={text} from={askedNear ?? 'where asked'} showAlt={showAlt} onShowAlt={onShowAlt} />
      )}
      {travel?.ride && (
        <div className="hint">
          Thermometer ride, fastest: {travel.ride.fastest} min ({travel.ride.via}) · took {travel.ride.took} min
          {scheduleMismatch(travel.ride.fastest, travel.ride.took) ? (
            <span className="tag">schedule mismatch, not counted</span>
          ) : (
            travel.ride.fastest > travel.ride.took && ' · beat the estimate, 0 min lost'
          )}
        </div>
      )}
    </li>
  )
}

// The round at a glance: what the ranked moves cost, and the two to look at first.
function Scorecard({
  ranks,
  questions,
  endgameAt,
  units,
  onPick,
}: {
  ranks: Map<string, MoveRank>
  questions: QuestionRecord[]
  endgameAt?: number
  units: 'imperial' | 'metric'
  onPick: (id: string) => void
}) {
  const score = useMemo(() => roundScore(ranks), [ranks])
  if (!score) return null
  const byId = new Map(questions.map((q) => [q.id, q]))
  const unranked = questions.filter((q) => !q.vetoed && !ranks.has(q.id) && (endgameAt === undefined || q.createdAt < endgameAt)).length
  const sooner = score.questionsSooner
  const move = (label: string, pick: { id: string; rank: MoveRank }, detail: string) => {
    const q = byId.get(pick.id)
    return (
      <button type="button" className="review-score-move" onClick={() => onPick(pick.id)}>
        <span className="hint">{label}</span>
        <span>
          {q ? `${clock(q.createdAt)} · ${describeRecord(q, units)}` : pick.id}
        </span>
        <span className="hint">{detail}</span>
      </button>
    )
  }
  const rankText = (r: MoveRank) => `#${r.rank.toLocaleString()} of ${r.of.toLocaleString()}${r.rank > 1 ? ` (top ${topPercent(r)})` : ''}`
  return (
    <div className="review-score">
      <div className="review-score-head">
        <strong>Round scorecard</strong>
        <span className="hint">
          {score.moves} ranked {score.moves === 1 ? 'move' : 'moves'}
          {unranked > 0 && ` · ${unranked} not ranked`}
        </span>
      </div>
      <div className="review-score-tiles">
        <div title="Minutes behind the top move, summed over the ranked moves">
          <strong>{score.lost} min</strong>
          <span className="hint">lost in total</span>
        </div>
        <div>
          <strong>
            {score.matched} of {score.moves}
          </strong>
          <span className="hint">matched the top move</span>
        </div>
        <div title={`How much sooner the top moves would have narrowed things down, in your questions' average information. Your questions: ${score.bits.toFixed(1)} halvings · top moves: ${score.topBits.toFixed(1)}`}>
          <strong>{sooner >= 0.5 ? `~${sooner < 10 ? sooner.toFixed(1) : Math.round(sooner)}` : '0'}</strong>
          <span className="hint">{sooner >= 0.5 ? 'questions sooner to narrow as far' : 'top moves narrowed no faster'}</span>
        </div>
      </div>
      {move('Highest ranked', score.highest, `${rankText(score.highest.rank)} · ${score.highest.rank.lost} min lost`)}
      {score.costliest &&
        score.costliest.id !== score.highest.id &&
        move(
          'Most minutes lost',
          score.costliest,
          `${score.costliest.rank.lost} min lost · ${rankText(score.costliest.rank)}${score.costliest.rank.top.where ? ` · top: ${score.costliest.rank.top.label} at ${score.costliest.rank.top.where}` : ''}`,
        )}
    </div>
  )
}

// The move they made beside the best-scoring one, each score broken into its parts.
// Share of the moves compared that scored at least as well, as "12%".
function topPercent(r: MoveRank): string {
  const p = (100 * r.rank) / r.of
  return `${p < 1 ? Number(p.toPrecision(1)) : Math.round(p)}%`
}

function MoveCompare({ rank, text, from, showAlt, onShowAlt }: { rank: MoveRank; text: string; from: string; showAlt?: boolean; onShowAlt?: (show: boolean) => void }) {
  const same = rank.top === rank.mine
  const cols = same ? [rank.mine] : [rank.mine, rank.top]
  const min = (v: number) => `${v < 0 ? '−' : ''}${Math.abs(Math.round(v))} min`
  return (
    <div className="review-compare" onClick={(e) => e.stopPropagation()}>
      <table>
        <thead>
          <tr>
            <th />
            <th>Your move</th>
            {!same && <th>Top move</th>}
          </tr>
        </thead>
        <tbody>
          <tr>
            <th>Question</th>
            <td>{text}</td>
            {!same && <td>{rank.top.label}</td>}
          </tr>
          <tr>
            <th>Asked at</th>
            <td>{from}</td>
            {!same && <td>{rank.top.where}</td>}
          </tr>
          <tr>
            <th>Fastest trip</th>
            {cols.map((o, i) => <td key={i}>{min(o.minutes)}</td>)}
          </tr>
          <tr>
            <th>Left after</th>
            {cols.map((o, i) => <td key={i}>~{o.expectLeft.toFixed(1)} of {rank.left}</td>)}
          </tr>
          <tr>
            <th>Info</th>
            {cols.map((o, i) => <td key={i}>{o.bits.toFixed(2)} bits = {min(MINUTES_PER_BIT * o.bits)}</td>)}
          </tr>
          <tr>
            <th>Distance</th>
            {cols.map((o, i) => <td key={i}>{min(-o.away)}</td>)}
          </tr>
          {cols.some((o) => o.veto) && (
            <tr>
              <th>Vetoed earlier</th>
              {cols.map((o, i) => <td key={i}>{o.veto ? min(-o.veto) : '–'}</td>)}
            </tr>
          )}
          <tr>
            <th>Score</th>
            {cols.map((o, i) => <td key={i}><strong>{min(o.score)}</strong></td>)}
          </tr>
        </tbody>
      </table>
      {same ? (
        <div className="hint">No other move scored more than half a minute better.</div>
      ) : (
        <div className="review-compare-btns">
          <div className="seg">
            <button type="button" className={showAlt ? '' : 'on'} onClick={() => onShowAlt?.(false)}>
              Map: your move
            </button>
            <button type="button" className={showAlt ? 'on' : ''} onClick={() => onShowAlt?.(true)}>
              Map: top move
            </button>
          </div>
          {showAlt && <div className="hint">Shows the top move's question and what the hider's answer would have left (the larger side if the hider's station isn't set).</div>}
        </div>
      )}
    </div>
  )
}

function GroupRow({ group, couldReach, on, onPick }: { group: EventRow[]; couldReach: (ev: TimelineEvent) => boolean; on: boolean; onPick: () => void }) {
  const reachable = (g: EventRow) => couldReach(g.ev)
  const over = group.filter(reachable).length
  const a = group[0].ev
  const z = group[group.length - 1].ev
  const verb = a.kind === 'out' ? 'Crossed out' : 'Put back'
  return (
    <li className={on ? 'review-on' : ''}>
      <details className="review-group">
        <summary onClick={onPick}>
          <div className="qtext">
            <span className="review-time">
              {clock(a.at)}
              {clock(z.at) !== clock(a.at) && `–${clock(z.at)}`}
            </span>{' '}
            {verb} {group.length} stations
          </div>
          <div className="qreward">
            {a.before} → {z.left} left
            {group.some((g) => g.ev.keptHider === false) && <span className="tag veto">ruled out hider's station</span>}
            {over > 0 && <span className="tag veto">hider could reach {over}</span>}
          </div>
        </summary>
        <ul>
          {group.map((g) => (
            <li key={g.i}>
              {g.ev.kind !== 'question' && (NAME.get(g.ev.stationId) ?? g.ev.stationId)}
              {g.ev.keptHider === false && <span className="tag veto">hider's station</span>}
              {reachable(g) && <span className="tag veto">hider could reach it</span>}
            </li>
          ))}
        </ul>
      </details>
    </li>
  )
}

function CurseRow({ curse, trips, on, onPick }: { curse: ReviewCurse; trips?: CurseTrips; on: boolean; onPick: () => void }) {
  const listed = trips?.listed
  const hind = trips?.hindsight
  const lost = listed ? Math.max(0, listed.took - listed.fastest) : null
  return (
    <li className={on ? 'review-on' : ''} onClick={onPick}>
      <div className="qtext">
        <span className="review-time">{clock(curse.startAt)}</span> Curse: {curse.name || 'unnamed'}
        <span className="tag curse">curse time</span>
      </div>
      <div className="qreward">
        {clock(curse.startAt)}–{clock(curse.endAt)} · {curseMinutes(curse)} min, not ranked
      </div>
      {listed && (
        <div className="hint">
          Fastest to clear: {listed.fastest} min to {NAME.get(listed.place) ?? listed.place} ({listed.via}) · took {listed.took} min
          {listed && scheduleMismatch(listed.fastest, listed.took) ? <span className="tag">schedule mismatch, not counted</span> : lost ? ` · ${lost} min lost` : ' · no time lost'}
        </div>
      )}
      {hind && (
        <div className="hint">
          Hindsight: {hind.fastest} min to {NAME.get(hind.place) ?? hind.place}
          {listed && hind.fastest < listed.fastest ? ` (${listed.fastest - hind.fastest} min faster, not counted)` : ' (not counted)'}
        </div>
      )}
    </li>
  )
}

function PlaceList({ ids, options, onChange }: { ids: string[]; options: Station[]; onChange: (ids: string[]) => void }) {
  return (
    <div className="review-places">
      {ids.map((id) => (
        <span key={id} className="station-chip">
          <span className="station-chip-name">{NAME.get(id) ?? id}</span>
          <button type="button" className="station-chip-x" aria-label={`Remove ${NAME.get(id) ?? id}`} onClick={() => onChange(ids.filter((x) => x !== id))}>
            ✕
          </button>
        </span>
      ))}
      <StationSelect value={undefined} options={options.filter((s) => !ids.includes(s.id))} onChange={(v) => v && onChange([...ids, v])} />
    </div>
  )
}

// A question the seekers forgot to log, added after the game. It joins the
// review like a logged one (its answer eliminates from its logged time) and is
// kept in the review setup, never the saved game.
function AddQuestion({
  game,
  date,
  options,
  remainingAt,
  onAdd,
}: {
  game: GameState
  date: string
  options: Station[]
  remainingAt: (at: number) => Station[]
  onAdd: (q: QuestionRecord) => void
}) {
  const [open, setOpen] = useState(false)
  const lastLogged = game.questions.reduce((m, q) => Math.max(m, q.createdAt), 0)
  const startValue = lastLogged && pacificTime(lastLogged).date === date ? toLocalInput(lastLogged) : `${date}T12:00`
  const [logged, setLogged] = useState(startValue)
  const [from, setFrom] = useState<string>()
  const [outcome, setOutcome] = useState<string | null>(null)
  const at = logged ? fromLocalInput(logged) : undefined
  const spot = from ? options.find((s) => s.id === from) : undefined
  const counts = useMemo(() => askGroupCounts(game.questions.filter((q) => at === undefined || q.createdAt < at)), [game.questions, at])
  const lines = useMemo(() => {
    const off = linesExcludedOn(game.dayType)
    return [...new Set(options.flatMap((s) => s.lines))].filter((l) => !off.includes(l)).sort((a, b) => a.localeCompare(b))
  }, [options, game.dayType])
  const remaining = useMemo(() => remainingAt(at ?? Infinity), [remainingAt, at])
  if (!open)
    return (
      <button type="button" className="review-add-q" onClick={() => setOpen(true)}>
        Add a question you forgot to log
      </button>
    )
  return (
    <div className="review-add-q-box">
      <div className="qform review-times">
        <div className="row">
          <label>Logged</label>
          <input type="datetime-local" value={logged} onChange={(e) => setLogged(e.target.value)} />
        </div>
        <div className="row">
          <label>Asked from</label>
          <StationSelect value={from} options={options} onChange={setFrom} />
        </div>
      </div>
      <QuestionForm
        lastClick={spot ? { lat: spot.lat, lon: spot.lon } : null}
        lastClickLabel={spot ? `or use ${spot.name}` : 'or pick a station above'}
        units={game.units}
        lines={lines}
        onSubmit={(r) => {
          if (at === undefined) return alert('Set the logged date and time first.')
          onAdd({ ...r, createdAt: at, zoneMi: hidingRadiusMi(game.gameSize) })
          setOpen(false)
          setLogged(startValue)
          setFrom(undefined)
        }}
        onPreview={noop}
        askGroupCounts={counts}
        endgameActive={false}
        endgameStation={null}
        endgameRecords={[]}
        gameSize={game.gameSize}
        dayType={game.dayType}
        remaining={remaining}
        zoneMi={hidingRadiusMi(game.gameSize)}
        outcomeKey={outcome}
        onOutcomeKey={(k) => setOutcome(k)}
        onOutcomePreview={noop}
      />
      <button type="button" className="review-add-q" onClick={() => setOpen(false)}>
        Cancel
      </button>
    </div>
  )
}

// "Tasman", or "near Tasman" when the spot is over 300 m from the closest station.
function nearName(spot: LatLng | null): string | undefined {
  if (!spot) return undefined
  let near: Station | null = null
  let d = Infinity
  for (const s of STATIONS) {
    const m = haversineMeters(spot, s)
    if (m < d) [near, d] = [s, m]
  }
  return near ? (d > 300 ? `near ${near.name}` : near.name) : undefined
}

// Where a question with no logged spot was asked: a station or an exact "lat, lon".
function AskedFrom({ value, options, onChange }: { value?: LatLng; options: Station[]; onChange: (v?: LatLng) => void }) {
  const station = value ? options.find((s) => s.lat === value.lat && s.lon === value.lon) : undefined
  return (
    <div className="row">
      <label>Asked from</label>
      <StationSelect
        value={station?.id}
        options={options}
        onChange={(id) => {
          const s = id ? options.find((o) => o.id === id) : undefined
          onChange(s ? { lat: s.lat, lon: s.lon } : undefined)
        }}
      />
      <SpotInput key={station?.id ?? 'spot'} value={station ? undefined : value} onChange={onChange} />
    </div>
  )
}

// "lat, lon" text box; keeps what's typed until it parses, blank clears it.
function SpotInput({ value, onChange }: { value?: LatLng; onChange: (v?: LatLng) => void }) {
  const [text, setText] = useState(value ? `${value.lat}, ${value.lon}` : '')
  const bad = text.trim() !== '' && !parseSpot(text)
  return (
    <input
      value={text}
      placeholder="lat, lon"
      aria-invalid={bad}
      title={bad ? 'Use "lat, lon", e.g. 37.7749, -122.4194' : undefined}
      onChange={(e) => {
        setText(e.target.value)
        const spot = parseSpot(e.target.value)
        if (spot || !e.target.value.trim()) onChange(spot ?? undefined)
      }}
    />
  )
}

// Curses entered after the game: a window is all that's needed; places are optional.
function CurseEditor({
  curses,
  options,
  defaultAt,
  onChange,
}: {
  curses: ReviewCurse[]
  options: Station[]
  defaultAt: number
  onChange: (next: ReviewCurse[]) => void
}) {
  const addBtn = (
    <button
      type="button"
      onClick={() => onChange([...curses, { id: `curse-${Date.now().toString(36)}`, name: '', startAt: defaultAt, endAt: defaultAt + 15 * 60_000 }])}
    >
      Add curse
    </button>
  )
  const set = (id: string, patch: Partial<ReviewCurse>) => onChange(curses.map((c) => (c.id === id ? { ...c, ...patch } : c)))
  return (
    <div className="review-curses">
      <h3>Curses</h3>
      {curses.map((c, i) => (
        <div key={c.id} className="review-curse">
          <div className="row">
            <label>Curse</label>
            <input value={c.name} placeholder="e.g. Planespotter" onChange={(e) => set(c.id, { name: e.target.value })} />
          </div>
          <div className="row">
            <label>Cast</label>
            <input type="datetime-local" value={toLocalInput(c.startAt)} onChange={(e) => set(c.id, { startAt: fromLocalInput(e.target.value) ?? c.startAt })} />
          </div>
          <div className="row">
            <label>Cleared</label>
            <input type="datetime-local" value={toLocalInput(c.endAt)} onChange={(e) => set(c.id, { endAt: fromLocalInput(e.target.value) ?? c.endAt })} />
          </div>
          <div className="row">
            <label>Cleared at</label>
            <StationSelect value={c.clearStation} options={options} onChange={(v) => set(c.id, { clearStation: v })} />
          </div>
          <div className="row">
            <label>Or exact spot</label>
            <SpotInput value={c.clearSpot} onChange={(v) => set(c.id, { clearSpot: v })} />
          </div>
          <div className="row">
            <label>Seekers were at</label>
            <StationSelect value={c.fromStation} options={options} onChange={(v) => set(c.id, { fromStation: v })} />
          </div>
          <p className="hint">Leave blank to use the last question's spot before the cast.</p>
          <div className="row">
            <label>Could clear at</label>
            <PlaceList ids={c.clearAt ?? []} options={options} onChange={(ids) => set(c.id, { clearAt: ids })} />
          </div>
          <div className="row">
            <label>Hindsight places</label>
            <PlaceList ids={c.hindsightAt ?? []} options={options} onChange={(ids) => set(c.id, { hindsightAt: ids })} />
          </div>
          <div className="review-curse-actions">
            <button type="button" onClick={() => onChange(curses.filter((x) => x.id !== c.id))}>
              Remove curse
            </button>
            {i === curses.length - 1 && addBtn}
          </div>
        </div>
      ))}
      {curses.length === 0 && addBtn}
    </div>
  )
}
