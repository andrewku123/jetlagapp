import { Fragment, useEffect, useMemo, useState } from 'react'
import MapView from './components/MapView'
import QuestionForm from './components/QuestionForm'
import { applyFilters } from './lib/elimination'
import { describeRecord } from './lib/describe'
import { loadGame, saveGame, emptyGame } from './lib/storage'
import { logManualChange } from './lib/eliminationLog'
import { flushUploads, isEmptyBoard, saveRound } from './lib/reviewRounds'
import { encodeElimination, decodeElimination, MAP_NAME } from './lib/shareCode'
import { SYSTEM_COLORS, SYSTEM_ORDER, linesExcludedOn } from './lib/style'
import { ELIGIBLE_HEADWAY_MIN } from './data/questionSets'
import { castCurse, curseMultiplier, defaultHidingRadiusMi, hidingRadiusMi as effectiveRadiusMi, NO_CURSES } from './lib/hidingZone'
import { formatDistance } from './lib/geo'
import { sortAlongLine } from './lib/lineOrder'
import { rewardForKind, askOrdinals, askGroupCounts as countAskGroups, curseUnmarkBlocked, ENDGAME_TAG_ONLY_KINDS } from './data/questions'
import { POI_CATEGORIES, POI_BY_CATEGORY } from './lib/poi'
import type { RenderPoi } from './lib/poi'
import type { AnswerOutcome } from './lib/answerSplit'
import type { Annotation, DayType, GameState, LatLng, QuestionRecord, Station, UnitSystem, ZoneCurses } from './types'
import { stationsData, REGIONS, ACTIVE_REGION_ID, setActiveRegion, SINGLE_AGENCY } from './data/regions'

const STATIONS = stationsData as unknown as Station[]

type Tab = 'ask' | 'history' | 'suspects' | 'poi' | 'legend'
type StationView = 'normal' | 'faded' | 'hidden'

// the agency a station is filed under = the first system in canonical order
const primarySystem = (s: Station) =>
  SYSTEM_ORDER.find((sys) => s.systems.includes(sys)) ?? s.systems[0] ?? '—'

// which agency a line belongs to (line labels are prefixed by their agency)
const agencyOfLine = (line: string) =>
  SYSTEM_ORDER.find((sys) => line.startsWith(sys)) ?? '—'

interface LineGroup {
  line: string
  stations: Station[]
}
interface AgencyGroup {
  agency: string
  count: number // unique stations served by the agency
  lines: LineGroup[]
}

// Group a station list by agency then by line. Interlined stations serve more
// than one line, so a station is listed under EVERY line it serves (it can
// appear in several line groups). The agency count is the number of UNIQUE
// stations on that agency, so it can be smaller than the sum of its lines.
function groupByAgencyLine(list: Station[]): AgencyGroup[] {
  const byAgency = new Map<string, { unique: Set<string>; lines: Map<string, Station[]> }>()
  const ensure = (ag: string) => {
    if (!byAgency.has(ag)) byAgency.set(ag, { unique: new Set(), lines: new Map() })
    return byAgency.get(ag)!
  }
  for (const s of list) {
    if (s.lines.length === 0) {
      const ag = primarySystem(s)
      const e = ensure(ag)
      e.unique.add(s.id)
      if (!e.lines.has('—')) e.lines.set('—', [])
      e.lines.get('—')!.push(s)
      continue
    }
    for (const line of s.lines) {
      const ag = agencyOfLine(line)
      const e = ensure(ag)
      e.unique.add(s.id)
      if (!e.lines.has(line)) e.lines.set(line, [])
      e.lines.get(line)!.push(s)
    }
  }
  const agencyRank = (a: string) => {
    const i = SYSTEM_ORDER.indexOf(a)
    return i < 0 ? SYSTEM_ORDER.length : i
  }
  return [...byAgency.keys()]
    .sort((a, b) => agencyRank(a) - agencyRank(b) || a.localeCompare(b))
    .map((agency) => {
      const { unique, lines: byLine } = byAgency.get(agency)!
      const lines = [...byLine.keys()]
        .sort((a, b) => a.localeCompare(b))
        .map((line) => ({
          line,
          stations:
            line === '—'
              ? byLine.get(line)!.slice().sort((a, b) => a.name.localeCompare(b.name))
              : sortAlongLine(line, byLine.get(line)!),
        }))
      return { agency, count: unique.size, lines }
    })
}

export default function App() {
  const [game, setGame] = useState<GameState>(() => loadGame())
  const [lastClick, setLastClick] = useState<LatLng | null>(null)
  // bumped by Reset: remounts the Ask form (clearing its draft) and refits the map
  const [resetCount, setResetCount] = useState(0)
  const [tab, setTab] = useState<Tab>('ask')
  const [showEliminated, setShowEliminated] = useState(true)
  const [satellite, setSatellite] = useState(false)
  const [stripes, setStripes] = useState(true)
  // on phones the secondary header controls (show-eliminated / satellite / Reset)
  // collapse behind a ⚙ button so the topbar stays one compact row
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [sheetOpen, setSheetOpen] = useState(false)
  const [resetAsk, setResetAsk] = useState(false)
  const [suspectSort, setSuspectSort] = useState<'name' | 'agency'>('agency')
  const [suspectQuery, setSuspectQuery] = useState('')
  const [shareCode, setShareCode] = useState('')
  const [shareMsg, setShareMsg] = useState<string | null>(null)
  const [poiEnabled, setPoiEnabled] = useState<Set<string>>(
    () => new Set(POI_CATEGORIES.map((c) => c.key)),
  )
  // how stations are shown while the POI tab is open (Normal/Faded ~40%/Hidden),
  // so POI dots can stand out
  const [stationView, setStationView] = useState<StationView>('normal')
  const [poiQuery, setPoiQuery] = useState('')
  const [poiFocus, setPoiFocus] = useState<{ lat: number; lon: number; nonce: number } | null>(null)
  // bump nonce so the map re-centers even when the same station is clicked twice
  const [focusTarget, setFocusTarget] = useState<{ station: Station; nonce: number } | null>(null)
  const focusStation = (s: Station) => {
    setFocusTarget({ station: s, nonce: Date.now() })
    setSheetOpen(false) // reveal the map on mobile (bottom sheet)
  }

  useEffect(() => saveGame(game), [game])

  // Tab title tracks the active map (index.html ships a non-generic fallback).
  useEffect(() => {
    document.title = `${MAP_NAME} Hide & Seek`
  }, [])

  // the station view override only applies while on the POI tab; reset it to
  // Normal on leaving so re-opening the tab always starts from Normal
  useEffect(() => {
    if (tab !== 'poi') setStationView('normal')
  }, [tab])

  const update = (patch: Partial<GameState>) => setGame((g) => ({ ...g, ...patch }))
  // every hand cross-out / restore goes through here so it's timed in eliminationLog
  const setManual = (next: string[]) =>
    setGame((g) => ({
      ...g,
      manualEliminated: next,
      eliminationLog: logManualChange(g.eliminationLog, g.manualEliminated, next, Date.now()),
    }))

  useEffect(() => {
    void flushUploads()
  }, [])

  // A station is a valid hiding spot only if it's served at least hourly (the
  // canonical Jet Lag rule, flat across all sizes).
  const base = useMemo(
    () => STATIONS.filter((s) => s.headwayMin[game.dayType] <= ELIGIBLE_HEADWAY_MIN),
    [game.dayType],
  )

  // the single station the seeker has locked endgame onto (if any)
  const endgameStation = useMemo(
    () => (game.endgame ? base.find((s) => s.id === game.endgame) ?? null : null),
    [game.endgame, base],
  )
  // the zone the hider is allowed to be in: the map's default for this game
  // size, resized by any Prosperous / Tiny Home curses in play
  const hidingRadiusMi = effectiveRadiusMi(game.gameSize, game.zoneCurses)

  const { remaining, eliminated } = useMemo(() => {
    if (endgameStation) {
      return {
        remaining: [endgameStation],
        eliminated: base.filter((s) => s.id !== endgameStation.id),
      }
    }
    // Older boards' questions carry no zone of their own: assume the default.
    const res = applyFilters(base, game.questions, defaultHidingRadiusMi(game.gameSize))
    const manual = new Set(game.manualEliminated)
    const remain = res.remaining.filter((s) => !manual.has(s.id))
    const remainIds = new Set(remain.map((s) => s.id))
    const elim = base.filter((s) => !remainIds.has(s.id))
    return { remaining: remain, eliminated: elim }
  }, [base, game.questions, game.manualEliminated, endgameStation, game.gameSize])

  // Answer-split preview from the Ask form: while one answer is picked, the map
  // shows the board as if the hider had given it (Ask tab only). In endgame the
  // board stays on the locked station and the answer shades its hiding zone.
  const endgameRecords = useMemo(
    () => game.questions.filter((q) => q.endgame && q.active && !q.vetoed && q.eliminates),
    [game.questions],
  )
  const [outcomeKey, setOutcomeKey] = useState<string | null>(null)
  const [outcome, setOutcome] = useState<AnswerOutcome | null>(null)
  const preview = tab === 'ask' ? outcome : null
  const mapBoard = useMemo(() => {
    if (!preview) return { remaining, eliminated, records: game.questions }
    if (endgameStation) return { remaining, eliminated, records: [preview.record, ...game.questions] }
    const keepIds = new Set(preview.keep.map((s) => s.id))
    return {
      remaining: preview.keep,
      eliminated: base.filter((s) => !keepIds.has(s.id)),
      records: [preview.record, ...game.questions],
    }
  }, [preview, remaining, eliminated, base, game.questions, endgameStation])

  const lines = useMemo(() => {
    const excluded = linesExcludedOn(game.dayType)
    return uniqSorted(STATIONS.flatMap((s) => s.lines)).filter((l) => !excluded.includes(l))
  }, [game.dayType])

  // Weekday/Weekend only matters when the two days differ for this map — i.e. the
  // eligible-station set changes, or the map has weekday- or weekend-only lines. On SF Muni
  // (all lines run daily, same 131 eligible) it does nothing, so the toggle and
  // the split eligibility line are hidden.
  const dayTypeMatters = useMemo(() => {
    const eligibleIds = (day: DayType) =>
      STATIONS.filter((s) => s.headwayMin[day] <= ELIGIBLE_HEADWAY_MIN)
        .map((s) => s.id)
        .join(',')
    const hasWeekendOnlyDiff = eligibleIds('wd') !== eligibleIds('we')
    const dayOnly = [...linesExcludedOn('wd'), ...linesExcludedOn('we')]
    const hasDayOnlyLines = STATIONS.some((s) => s.lines.some((l) => dayOnly.includes(l)))
    return hasWeekendOnlyDiff || hasDayOnlyLines
  }, [])

  const starredSet = useMemo(() => new Set(game.starred), [game.starred])
  const manualSet = useMemo(() => new Set(game.manualEliminated), [game.manualEliminated])

  // Repeat-question reward: the nth time the SAME question is asked, the hider's
  // reward is multiplied by n. "Same question" = same kind, except radar and
  // thermometer also depend on their distance (a 5mi radar and a 10mi radar are
  // different questions; two 5mi radars are the same). Map each record id -> its
  // 1-based ask ordinal within its group (in ask order).
  const askOrdinal = useMemo(() => askOrdinals(game.questions), [game.questions])

  // Per-group counts of questions already asked, so the Ask form can preview the
  // scaled cost of asking a given question one more time (n = count + 1).
  const askGroupCounts = useMemo(() => countAskGroups(game.questions), [game.questions])

  const pickedPoints = useMemo(() => {
    const pts: { label: string; point: LatLng; color: string }[] = []
    for (const r of game.questions) {
      if (!r.active || r.vetoed) continue
      const desc = describeRecord(r, game.units)
      if (r.kind === 'thermometer') {
        pts.push({ label: `Thermo start — ${desc}`, point: { lat: Number(r.params.fromLat), lon: Number(r.params.fromLon) }, color: '#2563eb' })
        pts.push({ label: `Thermo end — ${desc}`, point: { lat: Number(r.params.toLat), lon: Number(r.params.toLon) }, color: '#7c3aed' })
      }
      // NOTE: measure-airport / match-poi / measure-poi intentionally do NOT add a
      // seeker marker here. Their ask-location dot is drawn by `poiRegions` in
      // MapView (a CircleMarker in the answerPin SVG pane with the rich tap popup).
      // Adding a marker here too would stack a second dot on the exact same spot,
      // and — being in the higher markerPane — it would swallow the click and show
      // only its plain label instead of the question popup.
    }
    if (lastClick) pts.push({ label: 'Last click', point: lastClick, color: '#111' })
    return pts
  }, [game.questions, lastClick, game.units])

  // POIs to draw: every enabled category, name-filtered by the POI search box.
  const pois = useMemo<RenderPoi[]>(() => {
    const q = poiQuery.trim().toLowerCase()
    const out: RenderPoi[] = []
    for (const cat of POI_CATEGORIES) {
      if (!poiEnabled.has(cat.key)) continue
      for (const p of POI_BY_CATEGORY[cat.key]) {
        if (q && !p.name.toLowerCase().includes(q)) continue
        out.push({ ...p, categoryKey: cat.key, label: cat.label, color: cat.color })
      }
    }
    return out
  }, [poiEnabled, poiQuery])

  // Per-category counts after the search filter (shown next to each toggle).
  const poiFilteredCounts = useMemo<Record<string, number>>(() => {
    const q = poiQuery.trim().toLowerCase()
    const m: Record<string, number> = {}
    for (const cat of POI_CATEGORIES) {
      m[cat.key] = q
        ? POI_BY_CATEGORY[cat.key].filter((p) => p.name.toLowerCase().includes(q)).length
        : POI_BY_CATEGORY[cat.key].length
    }
    return m
  }, [poiQuery])

  // Top matches for the POI search box, shown as a click-to-focus dropdown.
  // Searches every category (regardless of toggle) so any place is findable.
  const poiSuggestions = useMemo<RenderPoi[]>(() => {
    const q = poiQuery.trim().toLowerCase()
    if (!q) return []
    const out: RenderPoi[] = []
    for (const cat of POI_CATEGORIES) {
      for (const p of POI_BY_CATEGORY[cat.key]) {
        if (p.name.toLowerCase().includes(q))
          out.push({ ...p, categoryKey: cat.key, label: cat.label, color: cat.color })
      }
    }
    // names that start with the query rank first, then alphabetical
    out.sort((a, b) => {
      const sa = a.name.toLowerCase().startsWith(q) ? 0 : 1
      const sb = b.name.toLowerCase().startsWith(q) ? 0 : 1
      return sa - sb || a.name.localeCompare(b.name)
    })
    return out.slice(0, 5)
  }, [poiQuery])

  // Only overlay POIs while the POI tab is open, so the elimination view stays clean.
  const visiblePois = tab === 'poi' ? pois : []

  function togglePoi(key: string) {
    setPoiEnabled((s) => {
      const n = new Set(s)
      if (n.has(key)) n.delete(key)
      else n.add(key)
      return n
    })
  }

  function addQuestion(r: QuestionRecord) {
    // The hider answers from anywhere in the zone as it stands right now.
    update({ questions: [{ ...r, zoneMi: hidingRadiusMi }, ...game.questions] })
    setTab('history')
    setSheetOpen(true)
  }
  function toggleActive(id: string) {
    update({ questions: game.questions.map((q) => (q.id === id ? { ...q, active: !q.active } : q)) })
  }
  function toggleCurse(id: string) {
    const q = game.questions.find((x) => x.id === id)
    if (q && curseUnmarkBlocked(q)) return
    update({ questions: game.questions.map((q) => (q.id === id ? { ...q, curse: !q.curse } : q)) })
  }
  function toggleEndgame(id: string) {
    update({ questions: game.questions.map((q) => (q.id === id ? { ...q, endgame: !q.endgame } : q)) })
  }
  function deleteQuestion(id: string) {
    update({ questions: game.questions.filter((q) => q.id !== id) })
  }
  function toggleStar(id: string) {
    update({ starred: starredSet.has(id) ? game.starred.filter((x) => x !== id) : [...game.starred, id] })
  }
  function toggleManual(id: string) {
    const set = new Set(game.manualEliminated)
    if (set.has(id)) set.delete(id)
    else set.add(id)
    setManual([...set])
  }
  // Bulk hand-eliminate every station in `ids` (e.g. a whole line). Interlined
  // stations serve several lines, so this eliminates them even if they also sit
  // on a line you haven't ruled out — that's the intent of "rule out this line".
  function eliminateMany(ids: string[]) {
    const set = new Set(game.manualEliminated)
    for (const id of ids) set.add(id)
    setManual([...set])
  }
  // Undo a bulk elimination: only restores stations that were eliminated BY HAND
  // (a station still ruled out by a question stays eliminated).
  function restoreMany(ids: string[]) {
    const drop = new Set(ids)
    setManual(game.manualEliminated.filter((id) => !drop.has(id)))
  }
  // Rounds are played back to back, so Reset asks whether the old one is kept for
  // the postgame review (a real round) or thrown away (testing during hiding time).
  function resetGame() {
    if (isEmptyBoard(game)) setGame({ ...emptyGame })
    else setResetAsk(true)
  }
  function finishReset(save: boolean) {
    setResetAsk(false)
    if (save) {
      saveRound(game)
      void flushUploads()
    }
    setOutcomeKey(null)
    setOutcome(null)
    setLastClick(null)
    setResetCount((n) => n + 1)
    setGame({ ...emptyGame })
  }

  const zoneMultiplier = curseMultiplier(game.zoneCurses)

  const remainingLi = (s: Station) => (
    <li key={s.id} className={starredSet.has(s.id) ? 'starred' : ''}>
      <button className={'star ' + (starredSet.has(s.id) ? 'on' : '')} onClick={() => toggleStar(s.id)}>★</button>
      <span className="dot" style={{ background: SYSTEM_COLORS[s.systems[0]] ?? '#444' }} />
      <button className="sname" onClick={() => focusStation(s)} title="Show on map">{s.name}</button>
      {!SINGLE_AGENCY && <span className="ssys">{s.systems.join('·')}</span>}
      <button className="x" onClick={() => toggleManual(s.id)} title="eliminate">✕</button>
    </li>
  )
  const eliminatedLi = (s: Station) => (
    <li key={s.id} className="elim">
      <span className="star-spacer" />
      <span className="dot" style={{ background: '#9aa0a6' }} />
      <button className="sname" onClick={() => focusStation(s)} title="Show on map">{s.name}</button>
      {!SINGLE_AGENCY && <span className="ssys">{s.systems.join('·')}</span>}
      {manualSet.has(s.id) ? (
        <button className="restore" onClick={() => toggleManual(s.id)} title="restore">↩</button>
      ) : (
        <span className="x-spacer" title="eliminated by a question" />
      )}
    </li>
  )
  const groupedLis = (
    list: Station[],
    row: (s: Station) => JSX.Element,
    lineAction?: 'eliminate' | 'restore',
  ) =>
    groupByAgencyLine(list).map((g) => (
      <Fragment key={g.agency}>
        <li className="sgroup agency">
          <span className="dot" style={{ background: SYSTEM_COLORS[g.agency] ?? '#444' }} />
          {g.agency} ({g.count})
        </li>
        {g.lines.map((l) => {
          const ids = l.stations.map((s) => s.id)
          // restore only makes sense for hand-eliminated stations in this group
          const restorable = l.stations.filter((s) => manualSet.has(s.id)).map((s) => s.id)
          return (
            <Fragment key={l.line}>
              <li className="sgroup line">
                <span className="line-name">{l.line} ({l.stations.length})</span>
                {lineAction === 'eliminate' && (
                  <button
                    className="line-bulk"
                    onClick={() => eliminateMany(ids)}
                    title={`Eliminate all ${ids.length} stations on ${l.line}`}
                  >
                    ✕ all
                  </button>
                )}
                {lineAction === 'restore' && restorable.length > 0 && (
                  <button
                    className="line-bulk restore"
                    onClick={() => restoreMany(restorable)}
                    title={`Restore ${restorable.length} hand-eliminated station${restorable.length > 1 ? 's' : ''} on ${l.line}`}
                  >
                    ↩ all
                  </button>
                )}
              </li>
              {l.stations.map(row)}
            </Fragment>
          )
        })}
      </Fragment>
    ))
  function addAnnotation(a: Annotation) {
    update({ annotations: [...game.annotations, a] })
  }
  function deleteAnnotation(id: string) {
    update({ annotations: game.annotations.filter((a) => a.id !== id) })
  }
  function updateAnnotation(id: string, patch: Partial<Annotation>) {
    update({
      annotations: game.annotations.map((a) => (a.id === id ? ({ ...a, ...patch } as Annotation) : a)),
    })
  }
  // Move every annotation point sitting at exactly `from` to `to`. Snapping
  // copies coords verbatim, so points dropped on the same spot are bit-identical
  // and drag together — a shared point stays shared.
  function movePoint(from: LatLng, to: LatLng) {
    if (from.lat === to.lat && from.lon === to.lon) return
    setGame((g) => ({
      ...g,
      annotations: g.annotations.map((a): Annotation => {
        if (a.type === 'circle') {
          return a.lat === from.lat && a.lon === from.lon ? { ...a, lat: to.lat, lon: to.lon } : a
        }
        let na = a
        if (na.aLat === from.lat && na.aLon === from.lon) na = { ...na, aLat: to.lat, aLon: to.lon }
        if (na.bLat === from.lat && na.bLon === from.lon) na = { ...na, bLat: to.lat, bLon: to.lon }
        return na
      }),
    }))
  }
  function clearAnnotations() {
    update({ annotations: [] })
  }

  return (
    <div className="app">
      <header className="topbar">
        <div className="brand">🕵️ {MAP_NAME} Hide &amp; Seek</div>
        <div className="counts">
          <strong>{remaining.length}</strong> of {base.length} possible
        </div>
        <div className="toggles">
          <button
            className={'settings-toggle' + (settingsOpen ? ' on' : '')}
            aria-label="more settings"
            aria-expanded={settingsOpen}
            onClick={() => setSettingsOpen((v) => !v)}
          >
            ⚙
          </button>
          <div className={'toggles-more' + (settingsOpen ? ' open' : '')}>
            <label className="region-pick">
              map
              <select
                value={ACTIVE_REGION_ID}
                onChange={(e) => setActiveRegion(e.target.value)}
              >
                {REGIONS.map((r) => (
                  <option key={r.id} value={r.id}>
                    {r.name}
                  </option>
                ))}
              </select>
            </label>
            {dayTypeMatters && (
              <DayToggle value={game.dayType} onChange={(d) => update({ dayType: d })} />
            )}
            <UnitsToggle value={game.units} onChange={(u) => update({ units: u })} />
            <label className="chk">
              <input type="checkbox" checked={showEliminated} onChange={(e) => setShowEliminated(e.target.checked)} />
              show eliminated
            </label>
            <label className="chk">
              <input type="checkbox" checked={satellite} onChange={(e) => setSatellite(e.target.checked)} />
              satellite
            </label>
            <label className="chk" title="Striped = the hider couldn't have answered from there, but a station there may still be theirs. Off: shade every answer-time area solid.">
              <input type="checkbox" checked={stripes} onChange={(e) => setStripes(e.target.checked)} />
              uncertainty stripes
            </label>
            <ZoneCurseControl
              curses={game.zoneCurses}
              radiusMi={hidingRadiusMi}
              multiplier={zoneMultiplier}
              units={game.units}
              onCast={(card) => update({ zoneCurses: castCurse(game.zoneCurses, card) })}
              onClear={() => update({ zoneCurses: { ...NO_CURSES } })}
            />
            <button onClick={resetGame}>Reset</button>
          </div>
        </div>
      </header>

      <div className={`body${sheetOpen ? ' sheet-open' : ''}`}>
        <div className="mapwrap">
          <MapView
            remaining={mapBoard.remaining}
            eliminated={mapBoard.eliminated}
            showEliminated={showEliminated}
            satellite={satellite}
            starred={starredSet}
            manualEliminated={manualSet}
            units={game.units}
            onPickLocation={setLastClick}
            onToggleStar={toggleStar}
            onToggleEliminate={toggleManual}
            records={mapBoard.records}
            preview={
              preview
                ? { key: preview.key, label: preview.label, left: preview.keep.length, zoneLeft: preview.zoneLeft }
                : null
            }
            onClearPreview={() => setOutcomeKey(null)}
            pickedPoints={pickedPoints}
            annotations={game.annotations}
            onAddAnnotation={addAnnotation}
            onDeleteAnnotation={deleteAnnotation}
            onUpdateAnnotation={updateAnnotation}
            onMovePoint={movePoint}
            onClearAnnotations={clearAnnotations}
            endgameStation={endgameStation}
            hidingRadiusMi={hidingRadiusMi}
            viewResetKey={resetCount}
            stripes={stripes}
            focusTarget={focusTarget}
            poiFocus={poiFocus}
            onStartEndgame={(id) => update({ endgame: id })}
            onExitEndgame={() => update({ endgame: null })}
            pois={visiblePois}
            stationView={tab === 'poi' ? stationView : 'normal'}
            dayType={game.dayType}
          />
        </div>

        <button
          className="sheet-toggle"
          onClick={() => setSheetOpen((v) => !v)}
          aria-label={sheetOpen ? 'Hide controls' : 'Show controls'}
        >
          {sheetOpen ? '▾ Map' : `▴ Controls · ${remaining.length}`}
        </button>

        <aside className="sidebar">
          <button className="sheet-grab" onClick={() => setSheetOpen((v) => !v)} aria-label="Toggle controls" />
          <nav className="tabs">
            {(['ask', 'history', 'suspects', 'poi', 'legend'] as Tab[]).map((t) => (
              <button key={t} className={tab === t ? 'on' : ''} onClick={() => setTab(t)}>
                {t === 'ask'
                  ? 'Ask'
                  : t === 'history'
                    ? `History (${game.questions.length})`
                    : t === 'suspects'
                      ? `Suspects (${remaining.length})`
                      : t === 'poi'
                        ? 'POI'
                        : 'Legend'}
              </button>
            ))}
          </nav>

          {/* The Ask panel stays mounted (just hidden) on other tabs so the
              current question selection and its params survive a tab switch —
              e.g. leaving "Measuring — Zoo" for POI and back keeps it selected. */}
          <div className="panel" style={tab === 'ask' ? undefined : { display: 'none' }}>
            <p className="hint">Tap 📍 Use my location to fill each seeker location from your phone’s GPS, or paste coordinates (lat, lon). Clicking the map drops a point you can fall back on.</p>
            <QuestionForm
              key={resetCount}
              lastClick={lastClick}
              units={game.units}
              lines={lines}
              onSubmit={(q) => {
                setOutcomeKey(null)
                addQuestion(q)
              }}
              onPreview={setLastClick}
              askGroupCounts={askGroupCounts}
              endgameActive={game.endgame != null}
              endgameStation={endgameStation}
              endgameRecords={endgameRecords}
              gameSize={game.gameSize}
              dayType={game.dayType}
              remaining={remaining}
              zoneMi={hidingRadiusMi}
              outcomeKey={outcomeKey}
              onOutcomeKey={(key, fromRow) => {
                setOutcomeKey(key)
                if (key && fromRow) setSheetOpen(false) // reveal the map on phones
              }}
              onOutcomePreview={setOutcome}
            />
          </div>

          {tab === 'history' && (
            <div className="panel">
              {game.questions.length === 0 && <p className="hint">No questions logged yet.</p>}
              <ul className="qlist">
                {game.questions.map((q) => (
                  <li key={q.id} className={`${q.active ? '' : 'off'}${q.vetoed ? ' vetoed' : ''}`}>
                    <div className="qtext">
                      {describeRecord(q, game.units)}
                      {!q.eliminates && <span className="tag">info</span>}
                      {q.vetoed && <span className="tag veto">vetoed</span>}
                      {q.endgame && <span className="tag endgame">endgame</span>}
                      {q.curse && <span className="tag curse">curse info</span>}
                    </div>
                    {q.curse && !q.vetoed && (
                      <div className="qreward">Hider reward: none (from a curse, not a question)</div>
                    )}
                    {!q.vetoed &&
                      !q.curse &&
                      (() => {
                        const n = askOrdinal.get(q.id) ?? 1
                        return (
                          <div className="qreward">
                            Hider reward: {rewardForKind(q.kind, n)}
                            {n > 1 && (
                              <span className="qreward-mult">
                                {' '}(×{n} — {n}
                                {ordinalSuffix(n)} time asked)
                              </span>
                            )}
                          </div>
                        )
                      })()}
                    {q.note && <div className="qnote">{q.note}</div>}
                    {curseUnmarkBlocked(q) && (
                      <div className="qnote">
                        A↔B is shorter than this thermometer's minimum, so it can only be curse info. If it wasn't from a curse, delete it.
                      </div>
                    )}
                    <div className="qactions">
                      {q.eliminates && !q.vetoed && (
                        <button onClick={() => toggleActive(q.id)}>{q.active ? 'Disable' : 'Enable'}</button>
                      )}
                      {(q.eliminates || ENDGAME_TAG_ONLY_KINDS.has(q.kind)) && (
                        <button
                          className={q.endgame ? 'on' : ''}
                          onClick={() => toggleEndgame(q.id)}
                          title={
                            q.eliminates
                              ? 'Endgame questions still eliminate map-wide (except sea level, a note until unmarked), but their shading is clipped to the hiding zone.'
                              : "Tags it as asked in the endgame. This question doesn't eliminate, so this only labels the history."
                          }
                        >
                          {q.endgame ? 'Unmark endgame' : 'Mark endgame'}
                        </button>
                      )}
                      {!q.vetoed && (
                        <button
                          className={q.curse ? 'on' : ''}
                          onClick={() => toggleCurse(q.id)}
                          disabled={curseUnmarkBlocked(q)}
                          title={
                            curseUnmarkBlocked(q)
                              ? "Too short for a real thermometer, so it can't be unmarked. Delete it instead."
                              : "Curse info came from a curse (e.g. its casting cost), not a question: it eliminates the same, but the hider draws no cards and it doesn't count toward the repeat-question multiplier."
                          }
                        >
                          {q.curse ? 'Unmark curse info' : 'Mark curse info'}
                        </button>
                      )}
                      <button onClick={() => deleteQuestion(q.id)}>Delete</button>
                    </div>
                  </li>
                ))}
              </ul>
            </div>
          )}

          {tab === 'suspects' && (
            <div className="panel">
              <p className="hint">
                {remaining.length} of {base.length} still possible. Click ★ to flag (pins to top), ✕ to eliminate by hand.
              </p>
              <div className="sortbar">
                <label htmlFor="suspect-sort">Sort</label>
                <select
                  id="suspect-sort"
                  value={suspectSort}
                  onChange={(e) => setSuspectSort(e.target.value as 'name' | 'agency')}
                >
                  <option value="name">by name</option>
                  <option value="agency">by line (route order)</option>
                </select>
              </div>
              <div className="searchbar">
                <div className="search-input-wrap">
                  <input
                    type="search"
                    className="suspect-search"
                    placeholder="Search name, line, agency…"
                    value={suspectQuery}
                    onChange={(e) => setSuspectQuery(e.target.value)}
                  />
                  {suspectQuery && (
                    <button className="search-clear" aria-label="Clear search" onClick={() => setSuspectQuery('')}>
                      ✕
                    </button>
                  )}
                </div>
              </div>
              {(() => {
                const q = suspectQuery.trim().toLowerCase()
                const matches = (s: Station) =>
                  !q ||
                  [s.name, ...s.aka, ...s.systems, ...s.lines.map((l) => l.replace(/\s*\([^)]*\)/g, '')), s.city ?? '', s.county ?? '']
                    .join(' ')
                    .toLowerCase()
                    .includes(q)
                const fRemaining = remaining.filter(matches)
                const fEliminated = eliminated.filter(matches)
                if (q && fRemaining.length + fEliminated.length === 0) {
                  return <p className="hint">No stations match “{suspectQuery}”.</p>
                }
                return (
                  <ul className="slist">
                    {suspectSort === 'name' ? (
                      <>
                        {fRemaining
                          .slice()
                          .sort((a, b) => Number(starredSet.has(b.id)) - Number(starredSet.has(a.id)) || a.name.localeCompare(b.name))
                          .map(remainingLi)}
                        {fEliminated.slice().sort((a, b) => a.name.localeCompare(b.name)).map(eliminatedLi)}
                      </>
                    ) : (
                      <>
                        {groupedLis(fRemaining, remainingLi, 'eliminate')}
                        {fEliminated.length > 0 && (
                          <li className="sgroup elimhdr">Eliminated ({fEliminated.length})</li>
                        )}
                        {groupedLis(fEliminated, eliminatedLi, 'restore')}
                      </>
                    )}
                  </ul>
                )
              })()}
            </div>
          )}

          {tab === 'poi' && (
            <div className="panel">
              <p className="hint">
                Reference layer for composing Tentacles / Matching / Measuring questions. Toggle
                categories and search by name; dots show on the map while this tab is open. A place
                counts if it has the Google Maps category icon and ≥5 reviews.
              </p>
              <div className="searchbar">
                <div className="search-input-wrap">
                  <input
                    type="search"
                    className="suspect-search"
                    placeholder="Search POI name…"
                    value={poiQuery}
                    onChange={(e) => setPoiQuery(e.target.value)}
                  />
                  {poiQuery && (
                    <button className="search-clear" aria-label="Clear search" onClick={() => setPoiQuery('')}>
                      ✕
                    </button>
                  )}
                </div>
                {poiSuggestions.length > 0 && (
                  <ul className="poi-suggest">
                    {poiSuggestions.map((p) => (
                      <li key={`${p.categoryKey}:${p.name}:${p.lat},${p.lon}`}>
                        <button
                          type="button"
                          onClick={() => {
                            setPoiEnabled((s) => new Set(s).add(p.categoryKey))
                            setPoiFocus({ lat: p.lat, lon: p.lon, nonce: Date.now() })
                          }}
                        >
                          <span className="dot" style={{ background: p.color }} />
                          <span className="poi-suggest-name">{p.name}</span>
                          <span className="poi-suggest-cat">{p.label}</span>
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
              <div className="poi-actions">
                <button onClick={() => setPoiEnabled(new Set(POI_CATEGORIES.map((c) => c.key)))}>
                  Show all
                </button>
                <button onClick={() => setPoiEnabled(new Set())}>Hide all</button>
                <span className="poi-total">{pois.length} shown</span>
              </div>
              <div className="poi-stations">
                <span className="poi-stations-label">Stations</span>
                <div className="seg">
                  {(['normal', 'faded', 'hidden'] as StationView[]).map((v) => (
                    <button
                      key={v}
                      className={stationView === v ? 'on' : ''}
                      onClick={() => setStationView(v)}
                    >
                      {v === 'normal' ? 'Normal' : v === 'faded' ? 'Faded' : 'Hidden'}
                    </button>
                  ))}
                </div>
              </div>
              <ul className="poi-list">
                {POI_CATEGORIES.map((cat) => (
                  <li key={cat.key}>
                    <label className="poi-row">
                      <input
                        type="checkbox"
                        checked={poiEnabled.has(cat.key)}
                        onChange={() => togglePoi(cat.key)}
                      />
                      <span className="dot" style={{ background: cat.color }} />
                      <span className="poi-name">{cat.label}</span>
                      <span className="poi-count">{poiFilteredCounts[cat.key]}</span>
                    </label>
                  </li>
                ))}
              </ul>
            </div>
          )}

          {tab === 'legend' && (
            <div className="panel legend">
              <h3>About this map</h3>
              <p className="info">
                <span className="info-tag">{MAP_NAME}</span>{' '}
                <span className="info-tag">{game.gameSize}</span> game{' '}
                <span className="info-tag">{STATIONS.length} stations</span>
              </p>
              <h3>Shading</h3>
              <p className="hint">
                Shading shows where the hider could <i>not</i> have been when they answered; they may
                have moved since, but only within their station's hiding zone.
                <b> Solid red:</b> no station centred there can be theirs (darker = ruled out by 2+ questions).
                <b> Stripes:</b> a station there may still be theirs, because its hiding zone reaches somewhere
                the answer allows. Turn stripes off in ⚙ to shade every answer-time area solid.
              </p>
              <h3>Share / load board</h3>
              <details className="share-board" open>
                <summary>Board code</summary>
                <p className="hint">
                  Copy a code of your current eliminations to send to a teammate, or paste one
                  to load theirs. Loading merges into your hand-eliminations — Reset first for an exact copy.
                  A code only loads on the same map ({MAP_NAME}); a code from another city's map is rejected.
                </p>
                <div className="share-row">
                  <button
                    onClick={() => {
                      const code = encodeElimination(eliminated.map((s) => s.id))
                      setShareCode(code)
                      const p = navigator.clipboard?.writeText(code)
                      if (p) p.then(
                        () => setShareMsg('Copied board code to clipboard.'),
                        () => setShareMsg('Code ready below — select and copy it.'),
                      )
                      else setShareMsg('Code ready below — select and copy it.')
                    }}
                  >
                    Copy board code
                  </button>
                  <button
                    onClick={() => {
                      const res = decodeElimination(shareCode)
                      if (!res.ok) {
                        setShareMsg(res.error)
                        return
                      }
                      const set = new Set(game.manualEliminated)
                      for (const id of res.ids) set.add(id)
                      setManual([...set])
                      setShareMsg(`Loaded ${res.ids.length} eliminated station${res.ids.length === 1 ? '' : 's'}.`)
                    }}
                    disabled={!shareCode.trim()}
                  >
                    Load code
                  </button>
                </div>
                <textarea
                  className="share-input"
                  placeholder="Paste a board code here, then press Load…"
                  value={shareCode}
                  onChange={(e) => {
                    setShareCode(e.target.value)
                    setShareMsg(null)
                  }}
                  rows={2}
                />
                {shareMsg && <p className="hint share-msg">{shareMsg}</p>}
              </details>
              <p className="info">
                <strong>Eligibility:</strong> hiders' stations must be served at least once an hour
                (≤{ELIGIBLE_HEADWAY_MIN} min between trains).{' '}
                {dayTypeMatters ? (
                  <>
                    Eligible — weekday{' '}
                    {STATIONS.filter((s) => s.headwayMin.wd <= ELIGIBLE_HEADWAY_MIN).length},{' '}
                    weekend{' '}
                    {STATIONS.filter((s) => s.headwayMin.we <= ELIGIBLE_HEADWAY_MIN).length}{' '}
                    of {STATIONS.length}.
                  </>
                ) : (
                  <>
                    {STATIONS.filter((s) => s.headwayMin.wd <= ELIGIBLE_HEADWAY_MIN).length}{' '}
                    of {STATIONS.length} eligible.
                  </>
                )}
              </p>
              <h3>Satellite imagery</h3>
              <p className="info">
                The <strong>satellite</strong> layer is{' '}
                <a
                  href="https://www.arcgis.com/home/item.html?id=10df2279f9684e4a9f6a7f08febac2a9"
                  target="_blank"
                  rel="noreferrer"
                >
                  Esri World Imagery
                </a>{' '}
                (Maxar / aerial), clipped to the play area — a mosaic, so capture
                dates vary by location. Check any spot with{' '}
                <a href="https://livingatlas.arcgis.com/wayback/" target="_blank" rel="noreferrer">
                  Esri Wayback
                </a>
                .
              </p>
              <h3>Systems</h3>
              {SYSTEM_ORDER.filter((sys) => STATIONS.some((s) => s.systems.includes(sys))).map(
                (sys) => (
                  <div key={sys} className="legrow">
                    <span className="dot" style={{ background: SYSTEM_COLORS[sys] }} />
                    {sys} ({STATIONS.filter((s) => s.systems.includes(sys)).length})
                  </div>
                ),
              )}
              <p className="hint">
                Auto-elimination supports Radar, Thermometer, Matching (county / city / airport / line / name
                length / ZIP / POI category), Measuring (airport / sea level / coastline / ZIP / POI), and
                Tentacles. Photo and Inside questions are logged only.
              </p>
            </div>
          )}
        </aside>
      </div>
      {resetAsk && (
        <div className="reset-ask" role="dialog" aria-modal="true" onClick={() => setResetAsk(false)}>
          <div className="reset-ask-box" onClick={(e) => e.stopPropagation()}>
            <p>
              <strong>Save this round for review?</strong>
            </p>
            <button className="primary" onClick={() => finishReset(true)}>
              Save and reset
            </button>
            <button onClick={() => finishReset(false)}>Don't save, just reset</button>
            <button onClick={() => setResetAsk(false)}>Cancel</button>
          </div>
        </div>
      )}
    </div>
  )
}

function DayToggle({ value, onChange }: { value: DayType; onChange: (d: DayType) => void }) {
  return (
    <div className="seg">
      <button className={value === 'wd' ? 'on' : ''} onClick={() => onChange('wd')}>Weekday</button>
      <button className={value === 'we' ? 'on' : ''} onClick={() => onChange('we')}>Weekend</button>
    </div>
  )
}

function UnitsToggle({ value, onChange }: { value: UnitSystem; onChange: (u: UnitSystem) => void }) {
  return (
    <div className="seg">
      <button className={value === 'imperial' ? 'on' : ''} onClick={() => onChange('imperial')}>mi/ft</button>
      <button className={value === 'metric' ? 'on' : ''} onClick={() => onChange('metric')}>km/m</button>
    </div>
  )
}

// Hider curses that resize the hiding zone. Each press casts one card and takes
// effect immediately (the seeker sees the new zone the moment the hider plays
// it); pressing the same card twice compounds, which is what a duplicated
// Prosperous Home does. ✕ clears them all and goes back to the size default.
function ZoneCurseControl({
  curses,
  radiusMi,
  multiplier,
  units,
  onCast,
  onClear,
}: {
  curses: ZoneCurses
  radiusMi: number
  multiplier: number
  units: UnitSystem
  onCast: (card: keyof ZoneCurses) => void
  onClear: () => void
}) {
  const cast = curses.prosperous + curses.tiny
  return (
    <div className={'zonecurse' + (cast > 0 ? ' on' : '')}>
      <span className="zonecurse-label">
        zone <strong>{formatDistance(radiusMi, units)}</strong>
        {cast > 0 && <em> ×{Number(multiplier.toFixed(4))}</em>}
      </span>
      <button
        title="Curse of the Prosperous Home: hiding zone +50%"
        onClick={() => onCast('prosperous')}
      >
        +50%
      </button>
      <button title="Curse of the Tiny Home: hiding zone −50%" onClick={() => onCast('tiny')}>
        −50%
      </button>
      {cast > 0 && (
        <button className="zonecurse-undo" title="Back to the default zone" onClick={onClear}>
          ✕
        </button>
      )}
    </div>
  )
}

function uniqSorted(arr: string[]): string[] {
  return [...new Set(arr)].sort((a, b) => a.localeCompare(b))
}

function ordinalSuffix(n: number): string {
  const t = n % 100
  if (t >= 11 && t <= 13) return 'th'
  switch (n % 10) {
    case 1:
      return 'st'
    case 2:
      return 'nd'
    case 3:
      return 'rd'
    default:
      return 'th'
  }
}


