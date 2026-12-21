import { useState, useEffect } from 'react'
import type { LatLng, QuestionKind, QuestionRecord, Station, UnitSystem, DayType } from '../types'
import { QUESTION_CATALOG, RADAR_OPTIONS, THERMOMETER_OPTIONS, ENDGAME_TAG_ONLY_KINDS, questionGroupKey, scaleCards, thermometerTravelOk } from '../data/questions'
import type { QuestionMeta } from '../data/questions'
import { KM_PER_MILE, FEET_PER_METER, parseLatLng, formatDistance, formatDistanceBound, haversineMiles } from '../lib/geo'
import { QUESTION_POI_CATEGORIES, POI_COUNTS, poiCategoryLabel, poiCategoryLabelPlural, nearestPoi, nearestPoiMiles, TENTACLE_CATEGORIES, tentacleCategory, poisWithinRadius, poiKey, TENTACLE_OUTSIDE, TENTACLE_INSIDE, isTentacleRadarAnswer } from '../lib/poi'
import { metroLinesWithinRadius, metroLineDistanceMiles, METRO_TENTACLE_RADIUS_MI } from '../lib/metroLines'
import { MEASURE_FEATURE_KEYS, AVAILABLE_MEASURE_FEATURE_KEYS, featurePolylines, MEASURE_FEATURE_LABELS, measureFeatureNoun, distanceToFeatureMiles } from '../lib/measureFeatures'
import { nearestAirport } from '../lib/airports'
import { nearestRailStation } from '../lib/railStations'
import { countyAt } from '../lib/counties'
import { stateAt } from '../lib/states'
import { cityAt, inPlayArea, NO_CITY_LABEL } from '../lib/cities'
import { zipAt } from '../lib/zip'
import { useGpsFix, formatGpsFix, GPS_AVAILABLE } from '../lib/gps'
import { usgsGroundElevationM } from '../lib/usgsElevation'
import { PHOTO, type GameSize } from '../data/questionSets'
import { answerOptions, answerOutcomesSliced, endgameZoneOutcomes, worstCaseLeft, zoneLeftLabel, type AnswerOutcome } from '../lib/answerSplit'
import { HAS_AIRPORTS, LOG_ONLY_KINDS, ENDGAME_ELIMINATES_KINDS, MULTI_STATE } from '../data/regions'

interface Props {
  lastClick: LatLng | null
  // text for the button that uses lastClick (the review passes a picked station)
  lastClickLabel?: string
  units: UnitSystem
  lines: string[]
  onSubmit: (r: QuestionRecord) => void
  onPreview: (p: LatLng) => void
  // how many times each question group has already been asked, keyed by
  // questionGroupKey — used to preview the scaled cost of asking once more.
  askGroupCounts: Map<string, number>
  // questionGroupKeys the hider vetoed this round: those questions are out of
  // the game, so the form won't log them again (curse info still can).
  vetoedGroups: Set<string>
  // whether the seeker is currently in the endgame phase (a hiding zone is
  // locked). Used to default the "Endgame question" checkbox on.
  endgameActive: boolean
  // the station endgame is locked onto: the answer-split preview then reports
  // how much of its hiding zone each answer leaves, not stations
  endgameStation: Station | null
  // endgame questions already logged (active, not vetoed): the preview counts
  // what's left of the zone after them
  endgameRecords: QuestionRecord[]
  // current game size — decides which photo cards are askable.
  gameSize: GameSize
  // weekday/weekend — lines that don't run today aren't in play for Metro Lines.
  dayType: DayType
  // stations still possible, and the hiding zone the next answer is given under:
  // the answer-split preview counts what each possible answer would leave.
  remaining: Station[]
  zoneMi: number
  // which answer's survivors the map is previewing (an AnswerOption key)
  outcomeKey: string | null
  // fromRow: the seeker tapped a preview row (vs. changing the form's answer)
  onOutcomeKey: (key: string | null, fromRow?: boolean) => void
  onOutcomePreview: (o: AnswerOutcome | null) => void
}

// Optgroup each POI category falls under in the flattened subject dropdown, so
// the 12 categories read as one scannable list alongside airport/county/etc.
const POI_SUBJECT_GROUP: Record<string, string> = {
  park: 'Natural',
  mountain: 'Natural',
  museum: 'Places of Interest',
  movie_theater: 'Places of Interest',
  golf_course: 'Places of Interest',
  amusement_park: 'Places of Interest',
  zoo: 'Places of Interest',
  aquarium: 'Places of Interest',
  stadium: 'Places of Interest',
  hospital: 'Public Utilities',
  library: 'Public Utilities',
  consulate: 'Public Utilities',
}

// Optgroup a non-POI matching/measuring subject falls under.
const KIND_SUBJECT_GROUP: Partial<Record<QuestionKind, string>> = {
  'match-airport': 'Transit',
  'match-line': 'Transit',
  'match-namelength': 'Transit',
  'match-street': 'Transit',
  'match-admin1': 'Administrative divisions',
  'match-county': 'Administrative divisions',
  'match-city': 'Administrative divisions',
  'match-admin4': 'Administrative divisions',
  'match-landmass': 'Natural',
  'measure-airport': 'Transit',
  'measure-hsr': 'Transit',
  'measure-railstation': 'Transit',
  'measure-sealevel': 'Natural',
  'measure-water': 'Natural',
  'measure-zip': 'Administrative divisions',
  'temperature': 'Natural',
  'inside-floor': 'Indoors',
  'traffic': 'Indoors',
}

// Optgroup each coastline/border feature falls under when measure-feature is
// flattened into the single Question dropdown (same treatment as POI categories).
const FEATURE_SUBJECT_GROUP: Record<string, string> = {
  coastline: 'Natural',
  'county-border': 'Borders',
  'state-border': 'Borders',
  'intl-border': 'Borders',
}

// Dropdown label for a measure-feature: strip the leading article from the
// data label ("a coastline" → "Coastline") and capitalize.
function featureSubjectLabel(key: string): string {
  const raw = (MEASURE_FEATURE_LABELS[key as keyof typeof MEASURE_FEATURE_LABELS] ?? key).replace(/^an? /, '')
  return raw.charAt(0).toUpperCase() + raw.slice(1)
}

// Kinds that have no auto-eliminator — logged for the seeker's notes only. State
// Matching is one of them only where the map can't answer it: on a map spanning a
// state line it asks for a location and eliminates like county Matching.
const MATCH_LOGONLY: QuestionKind[] = [
  'match-street',
  'match-admin4',
  'match-landmass',
  ...(MULTI_STATE ? [] : (['match-admin1'] as QuestionKind[])),
]
const MEASURE_LOGONLY: QuestionKind[] = ['measure-hsr', 'measure-water']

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

function uid(): string {
  return 'q' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6)
}

function fmt(p: LatLng | null): string {
  return p ? `${p.lat.toFixed(4)}, ${p.lon.toFixed(4)}` : '— click map —'
}

// A location picker: manual lat/lon entry or the phone's GPS, with last map click as a fallback.
function CoordPicker({
  label,
  point,
  setPoint,
  lastClick,
  lastLabel = 'or use last map click',
  onPreview,
}: {
  label: string
  point: LatLng | null
  setPoint: (p: LatLng | null) => void
  lastClick: LatLng | null
  lastLabel?: string
  onPreview: (p: LatLng) => void
}) {
  const [text, setText] = useState('')
  const [err, setErr] = useState(false)
  const gps = useGpsFix()
  function apply(raw = text, keepText = false) {
    const p = parseLatLng(raw)
    if (!p) {
      setErr(true)
      return
    }
    setErr(false)
    if (!keepText) setText('')
    setPoint(p)
    onPreview(p)
  }
  return (
    <div className="coordpick">
      <div className="row">
        <label>{label}</label>
        <span className="coord">{fmt(point)}</span>
      </div>
      <div className="row coordin">
        <input
          className={err ? 'err' : ''}
          type="text"
          placeholder="paste lat, lon"
          value={text}
          onChange={(e) => {
            setText(e.target.value)
            setErr(false)
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter') apply()
          }}
        />
        <button onClick={() => apply()}>Set</button>
      </div>
      {GPS_AVAILABLE && (
        <button
          className="usegps"
          disabled={gps.status === 'locating'}
          onClick={() =>
            gps.locate((p) => {
              const t = formatGpsFix(p)
              setText(t)
              apply(t, true)
            })
          }
        >
          {gps.status === 'locating' ? 'Getting location…' : '📍 Use my location'}
        </button>
      )}
      {gps.error && <div className="gps-err">{gps.error}</div>}
      <button
        className="uselast"
        disabled={!lastClick}
        onClick={() => lastClick && setPoint(lastClick)}
      >
        {lastLabel}
      </button>
    </div>
  )
}

const VETOED_MSG =
  'The hider vetoed this question earlier this round, so it is out of the game until the round ends. Curse info for it can still be logged.'

export default function QuestionForm({
  lastClick,
  lastClickLabel,
  units,
  lines,
  onSubmit,
  onPreview,
  askGroupCounts,
  vetoedGroups,
  endgameActive,
  endgameStation,
  endgameRecords,
  gameSize,
  dayType,
  remaining,
  zoneMi,
  outcomeKey,
  onOutcomeKey,
  onOutcomePreview,
}: Props) {
  // photo cards askable in this game size
  const photoCards = PHOTO.filter((c) => c.sizes.includes(gameSize))
  // tentacle categories askable in this game size (Small = none, so the whole
  // Tentacles type is hidden below).
  const tentCats = TENTACLE_CATEGORIES.filter((c) => c.sizes.includes(gameSize))
  const metric = units === 'metric'
  const distUnit = metric ? 'km' : 'mi'
  const elevUnit = metric ? 'm' : 'ft'
  const [kind, setKind] = useState<QuestionKind>('radar')
  const meta = QUESTION_CATALOG.find((q) => q.kind === kind)!
  // A normally-eliminating question the active map can't split on (e.g. county /
  // city Matching on SF Muni — every station shares one value) is demoted to
  // log-only: still logged, but it eliminates and shades nothing.
  // POI questions are per-category: with no in-play POI of that type a Matching or
  // Measuring question has no answer, and with a single one "same as mine?" is
  // always yes (e.g. amusement park on SF Muni: 0 in play). Matching needs >= 2
  // to split; Measuring only breaks with 0 (distances to one POI still vary).
  // (eliminatesEffective is computed below, after poiCat is declared.)
  // category is step 1 (segmented buttons); the kind dropdown (step 2) only shows
  // for categories with more than one question.
  const categories = QUESTION_CATALOG.reduce<QuestionMeta['category'][]>(
    (acc, q) => (acc.includes(q.category) ? acc : [...acc, q.category]),
    [],
  ).filter((c) => c !== 'Tentacles' || tentCats.length > 0)
  const [category, setCategory] = useState<QuestionMeta['category']>(meta.category)
  const kindsInCategory = QUESTION_CATALOG.filter((q) => q.category === category)
  function pickCategory(c: QuestionMeta['category']) {
    setCategory(c)
    const first = QUESTION_CATALOG.find((q) => q.category === c)!
    setKind(first.kind)
    // Entering Tentacles: make sure the chosen category is one askable at this
    // game size (the default museum could be gated out on some sizes).
    if (c === 'Tentacles' && tentCats.length > 0 && !tentCats.some((t) => t.key === tentCat)) {
      setTentCat(tentCats[0].key)
    }
  }
  // strip the "Category — " prefix so the step-2 dropdown is just the specifics
  const subLabel = (label: string) => {
    const i = label.indexOf(' — ')
    return i >= 0 ? label.slice(i + 3) : label
  }
  const capitalize = (s: string) => (s ? s.charAt(0).toUpperCase() + s.slice(1) : s)

  // shared param state
  const [radius, setRadius] = useState<string>('0.5')
  const [customRadius, setCustomRadius] = useState<string>('')
  const [thermo, setThermo] = useState<string>('0.5')
  const [customThermo, setCustomThermo] = useState<string>('')
  const [yesno, setYesno] = useState<'yes' | 'no'>('yes')
  const [hotcold, setHotcold] = useState<'hotter' | 'colder'>('hotter')
  const [closefar, setClosefar] = useState<'closer' | 'further'>('closer')
  const [smalllarge, setSmalllarge] = useState<'smaller' | 'larger'>('smaller')
  const [center, setCenter] = useState<LatLng | null>(null)
  const [ptA, setPtA] = useState<LatLng | null>(null)
  const [ptB, setPtB] = useState<LatLng | null>(null)
  const [value, setValue] = useState<string>('')
  const [poiCat, setPoiCat] = useState<string>(QUESTION_POI_CATEGORIES[0])
  // A POI Matching/Measuring subject the active map can't discriminate on: no
  // in-play POI of that category (both useless) or a single one (Matching only).
  function poiKindDemoted(k: QuestionKind, cat: string): boolean {
    const n = POI_COUNTS[cat] ?? 0
    if (k === 'match-poi') return n <= 1
    if (k === 'measure-poi') return n === 0
    return false
  }
  // A measure-feature subject (coastline / a border) the active map has no
  // in-play geometry for: "anything outside the play area doesn't exist", so it
  // can't be measured. Kept in the dropdown as log-only rather than removed.
  function featureDemoted(f: string): boolean {
    return featurePolylines(f).length === 0
  }
  // tentacle: selected category (a TENTACLE_CATEGORIES key) + chosen in-range POI
  const [tentCat, setTentCat] = useState<string>(TENTACLE_CATEGORIES[0].key)
  const [tentPoi, setTentPoi] = useState<string>('')
  // metro-lines tentacle: chosen in-range line id
  const [tentLine, setTentLine] = useState<string>('')
  const [feature, setFeature] = useState<string>(AVAILABLE_MEASURE_FEATURE_KEYS[0])
  const [num, setNum] = useState<string>('')
  const [photoTitle, setPhotoTitle] = useState<string>(photoCards[0]?.title ?? '')
  const [building, setBuilding] = useState<string>('')
  const [floor, setFloor] = useState<string>('')
  const [floorAns, setFloorAns] = useState<'higher' | 'lower' | 'same' | 'cannot'>('higher')
  const [hilo, setHilo] = useState<'higher' | 'lower'>('higher')
  const [note, setNote] = useState<string>('')
  // Mark this question as asked during the endgame phase. Defaults to whether a
  // hiding zone is currently locked; re-syncs when the seeker enters/exits
  // endgame, but the seeker can override per question before logging.
  const [endgameFlag, setEndgameFlag] = useState<boolean>(endgameActive)
  useEffect(() => setEndgameFlag(endgameActive), [endgameActive])
  // Info a curse revealed (e.g. a casting cost that's effectively a free radar):
  // logged and eliminated like an answer, but not a question, so no cards and no
  // repeat-multiplier bump. Resets after each log.
  const [curseFlag, setCurseFlag] = useState(false)

  // Sea level: a picked location fills the altitude from USGS ground elevation,
  // the same terrain the hider's zone ranges come from.
  const [elevLookup, setElevLookup] = useState<'idle' | 'loading' | 'done' | 'failed'>('idle')
  useEffect(() => {
    if (kind !== 'measure-sealevel' || !center) {
      setElevLookup('idle')
      return
    }
    const ctl = new AbortController()
    setElevLookup('loading')
    usgsGroundElevationM(center, ctl.signal).then((m) => {
      if (ctl.signal.aborted) return
      if (m == null) return setElevLookup('failed')
      setNum(String(Math.round(metric ? m : m * FEET_PER_METER)))
      setElevLookup('done')
    })
    return () => ctl.abort()
  }, [kind, center, metric])

  // Whether logging this question will actually eliminate/shade. A kind is
  // demoted to log-only when the active map can't use it: always-useless kinds
  // (LOG_ONLY_KINDS) never eliminate; endgame-only kinds (ENDGAME_ELIMINATES_KINDS
  // — county/city on a single-value map) eliminate only when marked as an endgame
  // question, where they carve the border-straddling hiding zone. POI subjects
  // demote per-category (no in-play POI of that category).
  const endgameOnlyKind = ENDGAME_ELIMINATES_KINDS.has(kind)
  const endgameTagOnly = ENDGAME_TAG_ONLY_KINDS.has(kind)
  const eliminatesEffective =
    meta.eliminates &&
    !LOG_ONLY_KINDS.has(kind) &&
    !poiKindDemoted(kind, poiCat) &&
    (!endgameOnlyKind || endgameFlag)

  // The thermometer the seeker chose (converted to miles), or NaN if invalid.
  function thermoMiles(): number {
    if (thermo === 'custom') return metric ? Number(customThermo) / KM_PER_MILE : Number(customThermo)
    return Number(thermo)
  }

  // The params the form would log, or the message explaining what is missing.
  function buildParams(vetoed: boolean): Record<string, unknown> | string {
    let params: Record<string, unknown> = {}
    switch (kind) {
      case 'radar': {
        if (!center) return 'Set the radar center (click the map or enter coordinates).'
        const radiusMiles =
          radius === 'custom'
            ? metric
              ? Number(customRadius) / KM_PER_MILE
              : Number(customRadius)
            : Number(radius)
        if (!Number.isFinite(radiusMiles) || radiusMiles <= 0)
          return 'Enter a valid radar radius greater than 0.'
        params = { lat: center.lat, lon: center.lon, radiusMiles, answer: yesno }
        break
      }
      case 'thermometer': {
        if (!ptA || !ptB) return 'Set both start (A) and end (B) points.'
        const tMiles = thermoMiles()
        if (!Number.isFinite(tMiles) || tMiles <= 0)
          return 'Choose which thermometer you used (a travel distance greater than 0).'
        const actualMiles = haversineMiles(ptA, ptB)
        if (!thermometerTravelOk(actualMiles, tMiles, curseFlag && !vetoed))
          return (
            `Start A and end B are only ${formatDistanceBound(actualMiles, units, 'floor')} apart, but a ${formatDistance(tMiles, units)} thermometer needs a travel of at least ${formatDistanceBound(tMiles, units, 'ceil')}. ` +
            `Move A/B farther apart, or pick a shorter thermometer.`
          )
        params = { fromLat: ptA.lat, fromLon: ptA.lon, toLat: ptB.lat, toLon: ptB.lon, thermometerMiles: tMiles, answer: hotcold }
        break
      }
      case 'measure-airport':
      case 'measure-railstation': {
        if (!center) return 'Set your location by clicking the map.'
        params = { fromLat: center.lat, fromLon: center.lon, answer: closefar }
        break
      }
      case 'match-poi': {
        if (!center) return 'Set your location (paste coordinates or click the map).'
        const np = nearestPoi(center, poiCat)
        if (!np) return 'No places of that type are in the play area.'
        params = { poiCat, fromLat: center.lat, fromLon: center.lon, poiName: np.name, answer: yesno }
        break
      }
      case 'measure-poi': {
        if (!center) return 'Set your location (paste coordinates or click the map).'
        if (!Number.isFinite(nearestPoiMiles(center, poiCat)))
          return 'No places of that type are in the play area.'
        params = { poiCat, fromLat: center.lat, fromLon: center.lon, answer: closefar }
        break
      }
      case 'measure-feature': {
        if (!center) return 'Set your location (paste coordinates or click the map).'
        // A feature with no in-play geometry is demoted to log-only (still logged
        // for the seeker's notes, but eliminates nothing) rather than blocked.
        if (!featureDemoted(feature) && !Number.isFinite(distanceToFeatureMiles(center, feature)))
          return 'That feature has no geometry in the play area.'
        params = { feature, fromLat: center.lat, fromLon: center.lon, answer: closefar }
        break
      }
      case 'measure-sealevel': {
        if (num === '') return `Enter your altitude in ${elevUnit}.`
        const meters = metric ? Number(num) : Number(num) / FEET_PER_METER
        params = center
          ? { value: meters, fromLat: center.lat, fromLon: center.lon, answer: closefar }
          : { value: meters, answer: closefar }
        break
      }
      case 'measure-zip': {
        if (!center) return 'Set your location (paste coordinates or click the map).'
        const z = zipAt(center)
        if (!z) return (inPlayArea(center)
          ? 'No ZIP code here.'
          : 'Outside the play area.')
        params = { value: z, fromLat: center.lat, fromLon: center.lon, answer: smalllarge }
        break
      }
      case 'tentacle': {
        if (!center) return 'Set your location (paste coordinates or click the map).'
        const tc = tentacleCategory(tentCat)
        if (!tc) return 'Pick a tentacle subject.'
        const inPlay = poisWithinRadius(center, tentCat, tc.radiusMi)
        if (inPlay.length === 0)
          return `No ${poiCategoryLabelPlural(tentCat)} within ${formatDistance(tc.radiusMi, units)} of here — this question can't be asked from this spot.`
        if (isTentacleRadarAnswer(tentPoi)) {
          // Radar answer: hider revealed only whether they're within the radius.
          params = {
            poiCat: tentCat,
            radiusMi: tc.radiusMi,
            fromLat: center.lat,
            fromLon: center.lon,
            value: tentPoi,
            poiName: `${tentPoi === TENTACLE_INSIDE ? 'within' : 'not within'} ${formatDistance(tc.radiusMi, units)}`,
          }
          break
        }
        if (inPlay.length === 1)
          return `Answer whether the hider is within ${formatDistance(tc.radiusMi, units)} of you.`
        const chosen = inPlay.find((poi) => poiKey(poi) === tentPoi)
        if (!chosen) return 'Pick which in-range place the hider is closest to.'
        params = {
          poiCat: tentCat,
          radiusMi: tc.radiusMi,
          fromLat: center.lat,
          fromLon: center.lon,
          value: poiKey(chosen),
          poiName: chosen.name,
        }
        break
      }
      case 'tentacle-line': {
        if (!center) return 'Set your location (paste coordinates or click the map).'
        const inPlay = metroLinesWithinRadius(center, METRO_TENTACLE_RADIUS_MI, center.lat, dayType)
        if (inPlay.length === 0)
          return `No metro lines within ${formatDistance(METRO_TENTACLE_RADIUS_MI, units)} of here — this question can't be asked from this spot.`
        if (isTentacleRadarAnswer(tentLine)) {
          params = {
            radiusMi: METRO_TENTACLE_RADIUS_MI,
            fromLat: center.lat,
            fromLon: center.lon,
            value: tentLine,
            poiName: `${tentLine === TENTACLE_INSIDE ? 'within' : 'not within'} ${formatDistance(METRO_TENTACLE_RADIUS_MI, units)}`,
            day: dayType,
          }
          break
        }
        if (inPlay.length === 1)
          return `Answer whether the hider is within ${formatDistance(METRO_TENTACLE_RADIUS_MI, units)} of you.`
        const chosen = inPlay.find((l) => l.id === tentLine)
        if (!chosen) return 'Pick which in-range metro line the hider is closest to.'
        params = {
          radiusMi: METRO_TENTACLE_RADIUS_MI,
          fromLat: center.lat,
          fromLon: center.lon,
          value: chosen.id,
          poiName: chosen.label,
          day: dayType,
        }
        break
      }
      case 'match-namelength': {
        if (num === '') return 'Enter your station name length.'
        params = { value: Number(num), answer: yesno }
        break
      }
      case 'match-airport': {
        if (!center) return 'Set your location (paste coordinates or click the map).'
        params = { value: nearestAirport(center).code, fromLat: center.lat, fromLon: center.lon, answer: yesno }
        break
      }
      case 'match-county': {
        if (!center) return 'Set your location (paste coordinates or click the map).'
        const c = countyAt(center)
        if (!c) return 'Outside the play area.'
        params = { value: c, fromLat: center.lat, fromLon: center.lon, answer: yesno }
        break
      }
      case 'match-admin1': {
        // Log-only maps fall through to the shared MATCH_LOGONLY case below.
        if (!MULTI_STATE) {
          params = { description: value.trim() || undefined, answer: yesno }
          break
        }
        if (!center) return 'Set your location (paste coordinates or click the map).'
        const st = stateAt(center)
        if (!st) return 'Outside the play area.'
        params = { value: st, fromLat: center.lat, fromLon: center.lon, answer: yesno }
        break
      }
      case 'match-city': {
        if (!center) return 'Set your location (paste coordinates or click the map).'
        const c = cityAt(center)
        if (!c) return (inPlayArea(center)
          ? "No city here — you're on unincorporated land, so there's no municipality to match."
          : 'Outside the play area.')
        params = { value: c, fromLat: center.lat, fromLon: center.lon, answer: yesno }
        break
      }
      case 'match-line': {
        if (!value) return 'Choose a value.'
        params = { value, answer: yesno }
        break
      }
      case 'match-street':
      case 'match-admin4':
      case 'match-landmass': {
        // Record-keeping only: log the answer (+ optional detail) but eliminate nothing.
        params = { description: value.trim() || undefined, answer: yesno }
        break
      }
      case 'measure-hsr':
      case 'measure-water': {
        params = { description: value.trim() || undefined, answer: closefar }
        break
      }
      case 'inside-floor': {
        if (!building.trim()) return 'Enter the building you are inside.'
        if (!floor.trim()) return 'Enter the floor you are on.'
        params = { building: building.trim(), floor: floor.trim(), answer: floorAns }
        break
      }
      case 'temperature': {
        // Log-only: record the hider's higher/lower answer for reference.
        params = { answer: hilo }
        break
      }
      case 'traffic': {
        // Log-only: record the hider's reported foot-traffic count.
        if (num === '') return "Enter the hider's reported count."
        params = { value: Number(num) }
        break
      }
      case 'photo': {
        if (!photoTitle) return 'Pick which photo you asked for.'
        params = { photoTitle }
        break
      }
    }
    return params
  }

  function submit(vetoed = false) {
    if (blockedByVeto) return alert(VETOED_MSG)
    const built = buildParams(vetoed)
    if (typeof built === 'string') return alert(built)
    const params = built
    // A vetoed question carries no answer (the hider refused to answer), so it
    // eliminates nothing but is still logged.
    if (vetoed) delete params.answer
    onSubmit({
      id: uid(),
      kind,
      createdAt: Date.now(),
      params,
      note: note || undefined,
      eliminates: eliminatesEffective,
      active: true,
      ...(vetoed ? { vetoed: true } : {}),
      ...(endgameFlag ? { endgame: true } : {}),
      ...(curseFlag && !vetoed ? { curse: true } : {}),
    })
    // reset point captures but keep kind
    onOutcomeKey(null)
    setCenter(null); setPtA(null); setPtB(null); setValue(''); setNum(''); setBuilding(''); setFloor(''); setNote(''); setCustomRadius(''); setCustomThermo(''); setTentPoi(''); setTentLine(''); setCurseFlag(false)
  }

  // Preview of the hider's cost if this question were asked now: the nth ask of
  // the same group costs ×n. Radar/thermometer key on the chosen distance, so the
  // preview updates as you change the radius dropdown or set the A/B points.
  const groupKey = ((): string | null => {
    let params: Record<string, unknown> = {}
    if (kind === 'radar') {
      const r =
        radius === 'custom'
          ? metric
            ? Number(customRadius) / KM_PER_MILE
            : Number(customRadius)
          : Number(radius)
      if (!Number.isFinite(r) || r <= 0) return null
      params = { radiusMiles: r }
    } else if (kind === 'thermometer') {
      const t = thermoMiles()
      if (!Number.isFinite(t) || t <= 0) return null
      params = { thermometerMiles: t }
    } else if (kind === 'match-poi' || kind === 'measure-poi') {
      params = { poiCat }
    } else if (kind === 'measure-feature') {
      params = { feature }
    } else if (kind === 'tentacle') {
      params = { poiCat: tentCat }
    } else if (kind === 'photo') {
      params = { photoTitle }
    }
    return questionGroupKey(kind, params)
  })()
  const previewMult = groupKey ? (askGroupCounts.get(groupKey) ?? 0) + 1 : 1
  // A vetoed question is out of the game for the rest of the round; only curse
  // info (not a question) can still be logged for it.
  const blockedByVeto = !curseFlag && groupKey != null && vetoedGroups.has(groupKey)
  const vetoedTag = (k: QuestionKind, params: Record<string, unknown>) =>
    vetoedGroups.has(questionGroupKey(k, params)) ? ' (vetoed)' : ''
  const previewCards = scaleCards(meta.cards, previewMult)

  // Answer-split preview: what each possible answer would leave. Tentacles are
  // set up before the hider picks a place, so their params are built here
  // rather than by buildParams (which wants the chosen answer).
  const splitParams = ((): Record<string, unknown> | null => {
    if (!eliminatesEffective) return null
    // in endgame only endgame-flagged questions shade the hiding zone
    if (endgameActive && (!endgameStation || !endgameFlag)) return null
    if (kind === 'tentacle') {
      const tc = tentacleCategory(tentCat)
      if (!center || !tc) return null
      return { poiCat: tentCat, radiusMi: tc.radiusMi, fromLat: center.lat, fromLon: center.lon }
    }
    if (kind === 'tentacle-line') {
      if (!center) return null
      return { radiusMi: METRO_TENTACLE_RADIUS_MI, fromLat: center.lat, fromLon: center.lon, day: dayType }
    }
    const built = buildParams(false)
    return typeof built === 'string' ? null : built
  })()
  // The seeker's own picked answer doesn't change what the answers are.
  const splitKey = splitParams
    ? `${kind}|${endgameFlag}|${zoneMi}|${endgameStation?.id ?? ''}|${endgameStation ? endgameRecords.map((r) => r.id + ':' + String(r.params.answer)).join(',') : ''}|${JSON.stringify({ ...splitParams, answer: undefined })}`
    : ''
  // Counted in slices off the render path; the last result stays up (dimmed)
  // while a changed question recounts, so an open map preview doesn't blink.
  const [split, setSplit] = useState<{ key: string; stations: Station[]; outcomes: AnswerOutcome[] } | null>(null)
  const [splitDone, setSplitDone] = useState(0)
  useEffect(() => {
    if (!splitParams || remaining.length === 0) {
      setSplit(null)
      return
    }
    const template: Omit<QuestionRecord, 'params'> = {
      id: 'answer-split-preview',
      kind,
      createdAt: 0,
      eliminates: true,
      active: true,
      zoneMi,
      ...(endgameFlag ? { endgame: true } : {}),
    }
    const key = splitKey
    setSplitDone(0)
    if (endgameStation) {
      const options = answerOptions(kind, splitParams)
      const timer = setTimeout(() =>
        setSplit({ key, stations: remaining, outcomes: endgameZoneOutcomes(endgameStation, zoneMi, template, options, endgameRecords) }),
      )
      return () => clearTimeout(timer)
    }
    return answerOutcomesSliced(remaining, template, answerOptions(kind, splitParams), zoneMi, setSplitDone, (outcomes) =>
      setSplit({ key, stations: remaining, outcomes }),
    )
    // splitKey covers kind, params, endgame flag, zone and endgame station
  }, [splitKey, remaining])
  const outcomes = splitParams ? split?.outcomes ?? [] : []
  const splitStale = !!splitParams && (split?.key !== splitKey || split?.stations !== remaining)
  // counts are out of the stations they were counted over
  const splitTotal = split?.stations.length ?? remaining.length
  const shownOutcome = outcomes.find((o) => o.key === outcomeKey) ?? null
  // The previewed answer and the form's answer are one choice: tapping a row
  // picks that answer, and picking another answer moves an open preview to it.
  const formAnswerKey =
    kind === 'tentacle' ? tentPoi : kind === 'tentacle-line' ? tentLine : String(splitParams?.answer ?? '')
  function pickAnswer(key: string) {
    if (kind === 'tentacle') setTentPoi(key)
    else if (kind === 'tentacle-line') setTentLine(key)
    else if (key === 'yes' || key === 'no') setYesno(key)
    else if (key === 'hotter' || key === 'colder') setHotcold(key)
    else if (key === 'closer' || key === 'further') setClosefar(key)
    else if (key === 'smaller' || key === 'larger') setSmalllarge(key)
  }
  useEffect(() => {
    if (outcomeKey && formAnswerKey !== outcomeKey && outcomes.some((o) => o.key === formAnswerKey)) {
      onOutcomeKey(formAnswerKey)
    }
  }, [outcomeKey, formAnswerKey, outcomes, onOutcomeKey])
  useEffect(() => onOutcomePreview(shownOutcome), [shownOutcome, onOutcomePreview])
  const worst = worstCaseLeft(outcomes)
  const zoneMode = !!endgameStation && outcomes.some((o) => o.zoneLeft != null)
  const worstZone = outcomes.reduce((m, o) => Math.max(m, o.zoneLeft ?? 0), 0)
  // with many answers (tentacles), the impossible ones fold into one line
  const listed = outcomes.length > 2 ? outcomes.filter((o) => o.keep.length > 0) : outcomes
  const impossibleCount = outcomes.length - listed.length

  const yesNo = (
    <div className="row">
      <label>Answer</label>
      <div className="seg">
        <button className={yesno === 'yes' ? 'on' : ''} onClick={() => setYesno('yes')}>Yes</button>
        <button className={yesno === 'no' ? 'on' : ''} onClick={() => setYesno('no')}>No</button>
      </div>
    </div>
  )

  const dropdown = (opts: string[]) => (
    <div className="row">
      <label>Your value</label>
      <select value={value} onChange={(e) => setValue(e.target.value)}>
        <option value="">— choose —</option>
        {opts.map((o) => (
          <option key={o} value={o}>{o}</option>
        ))}
      </select>
    </div>
  )

  // Flattened subject dropdown: the two POI kinds (match-poi / measure-poi) and
  // measure-feature each expand into one entry per category/feature, so every
  // subject sits in the single Question dropdown rather than behind a second
  // select. An expanded option encodes its parameter as `${kind}::${value}`.
  interface SubjectOption { value: string; label: string; group: string }
  const subjectOptions: SubjectOption[] = kindsInCategory.flatMap((q) => {
    if (q.kind === 'match-poi' || q.kind === 'measure-poi') {
      return QUESTION_POI_CATEGORIES.map((c) => ({
        value: `${q.kind}::${c}`,
        label: capitalize(poiCategoryLabel(c)) + (poiKindDemoted(q.kind, c) ? ' (log only)' : '') + vetoedTag(q.kind, { poiCat: c }),
        group: POI_SUBJECT_GROUP[c] ?? 'Places of Interest',
      }))
    }
    if (q.kind === 'measure-feature') {
      return MEASURE_FEATURE_KEYS.map((k) => ({
        value: `${q.kind}::${k}`,
        label: featureSubjectLabel(k) + (featureDemoted(k) ? ' (log only)' : '') + vetoedTag(q.kind, { feature: k }),
        group: FEATURE_SUBJECT_GROUP[k] ?? 'Borders',
      }))
    }
    if (q.kind === 'tentacle') {
      return tentCats.map((c) => ({
        value: `${q.kind}::${c.key}`,
        label: `${capitalize(poiCategoryLabelPlural(c.key))} within ${formatDistance(c.radiusMi, units)}${vetoedTag(q.kind, { poiCat: c.key })}`,
        group: `Within ${formatDistance(c.radiusMi, units)}`,
      }))
    }
    // Metro Lines tentacle is a Large-only subject (15 mi).
    if (q.kind === 'tentacle-line') {
      if (gameSize !== 'large') return []
      return [{ value: q.kind, label: `Metro lines within ${formatDistance(METRO_TENTACLE_RADIUS_MI, units)}${vetoedTag(q.kind, {})}`, group: `Within ${formatDistance(METRO_TENTACLE_RADIUS_MI, units)}` }]
    }
    // A normally-eliminating kind the active map can't split on is demoted; mark
    // it so the dropdown reads like the baked-in log-only subjects. County/city
    // that still work in the endgame are tagged "(endgame only)" instead.
    const suffix = q.eliminates && LOG_ONLY_KINDS.has(q.kind)
      ? ' (log only)'
      : q.eliminates && ENDGAME_ELIMINATES_KINDS.has(q.kind)
        ? ' (endgame only)'
        : ''
    return [{ value: q.kind, label: subLabel(q.label) + suffix + vetoedTag(q.kind, {}), group: KIND_SUBJECT_GROUP[q.kind] ?? 'Other' }]
  })
  const subjectValue =
    kind === 'match-poi' || kind === 'measure-poi'
      ? `${kind}::${poiCat}`
      : kind === 'measure-feature'
        ? `${kind}::${feature}`
        : kind === 'tentacle'
          ? `${kind}::${tentCat}`
          : kind
  function pickSubject(v: string) {
    const [k, param] = v.split('::')
    setKind(k as QuestionKind)
    if (param) {
      if (k === 'measure-feature') setFeature(param)
      else if (k === 'tentacle') setTentCat(param)
      else setPoiCat(param)
    }
  }
  const subjectGroups: { group: string; opts: SubjectOption[] }[] = []
  for (const o of subjectOptions) {
    let g = subjectGroups.find((x) => x.group === o.group)
    if (!g) {
      g = { group: o.group, opts: [] }
      subjectGroups.push(g)
    }
    g.opts.push(o)
  }

  // The catalog blurb is generic ("…the chosen coastline / border", "…your
  // nearest place of the chosen type"); once a specific feature / POI subject is
  // picked, name it so the seeker reads exactly what they're measuring/matching.
  const tentRadius = tentacleCategory(tentCat)?.radiusMi ?? 1
  const blurbText =
    kind === 'measure-feature'
      ? `Compared to me, are you closer to or further from the nearest ${measureFeatureNoun(feature)}? Set your location; the app shows your distance to it.`
      : kind === 'measure-poi'
        ? `Compared to me, are you closer to or further from your nearest ${poiCategoryLabel(poiCat)}? Set your location; the app shows your distance to it.`
        : kind === 'match-poi'
          ? `Is your nearest ${poiCategoryLabel(poiCat)} the same as mine? Set your location; the app shows which one it treats as nearest.`
          : kind === 'tentacle'
            ? `Of all the ${poiCategoryLabelPlural(tentCat)} within ${formatDistance(tentRadius, units)} of me, which are you closest to? Set your location; the app lists the in-range ${poiCategoryLabelPlural(tentCat)} — pick the one I answer. ${capitalize(poiCategoryLabelPlural(tentCat))} outside the radius don't count even if they're closer to you.`
            : meta.blurb

  // A normally-eliminating Matching question can be useless on the active map
  // (every station shares one value), in which case it's demoted to log-only
  // (see LOG_ONLY_KINDS). Tell the seeker why so it reads like the other
  // log-only questions instead of promising an elimination it won't do.
  const DEMOTION_NOTE: Partial<Record<QuestionKind, string>> = {
    'match-admin1': 'every station on this map is in the same state',
    'match-county': 'every station on this map is in the same county',
    'match-city': 'every station on this map is in the same city',
    'match-airport': 'there is no airport in the play area on this map',
    'measure-airport': 'there is no airport in the play area on this map',
    'match-line': 'every station on this map is on the same line',
  }
  const demoted = meta.eliminates && !eliminatesEffective
  // POI demotions carry a category-specific reason (none / only one in play).
  const poiDemotionReason =
    (kind === 'match-poi' || kind === 'measure-poi') && poiKindDemoted(kind, poiCat)
      ? (POI_COUNTS[poiCat] ?? 0) === 0
        ? `there is no ${poiCategoryLabel(poiCat)} in the play area on this map`
        : `there is only one ${poiCategoryLabel(poiCat)} in the play area on this map`
      : kind === 'measure-feature' && featureDemoted(feature)
        ? `there is no ${measureFeatureNoun(feature)} in the play area on this map`
        : undefined
  // County/city on a single-value map are useless for regular elimination but
  // still carve the endgame hiding zone at a border, so their note points the
  // seeker to the "Endgame question" checkbox rather than calling them dead.
  const demotionNote = !demoted
    ? ''
    : endgameOnlyKind
      ? ` Log only in the regular game — ${DEMOTION_NOTE[kind] ?? 'every station shares one value'}, so this can't split them. Check "Endgame question" to use it inside a hiding zone that straddles the border.`
      : ` Log only on this map — ${poiDemotionReason ?? DEMOTION_NOTE[kind] ?? 'every station shares one value'}, so this can't eliminate; recorded for your reference.`

  return (
    <div className="qform">
      <div className="row qrow-cat">
        <label>Type</label>
        <div className="seg seg-wrap qcat">
          {categories.map((c) => (
            <button key={c} className={category === c ? 'on' : ''} onClick={() => pickCategory(c)}>{c}</button>
          ))}
        </div>
      </div>
      {subjectOptions.length > 1 && (
        <div className="row">
          <label>Question</label>
          <select value={subjectValue} onChange={(e) => pickSubject(e.target.value)}>
            {subjectGroups.map((g) => (
              <optgroup key={g.group} label={g.group}>
                {g.opts.map((o) => (
                  <option key={o.value} value={o.value}>{o.label}</option>
                ))}
              </optgroup>
            ))}
          </select>
        </div>
      )}
      <p className="blurb">
        {blurbText}{demotionNote}{' '}
        {!blockedByVeto && (
          <span className="cards">
            {curseFlag ? (
              '(curse info: no cards)'
            ) : (
              <>
                ({previewCards}
                {previewMult > 1 && (
                  <span className="cards-mult">
                    {' '}— ×{previewMult}, {previewMult}
                    {ordinalSuffix(previewMult)} time asked
                  </span>
                )}
                )
              </>
            )}
          </span>
        )}
      </p>

      {kind === 'radar' && (
        <>
          <div className="row">
            <label>Radius (mi)</label>
            <select value={radius} onChange={(e) => setRadius(e.target.value)}>
              {RADAR_OPTIONS.map((r) => (
                <option key={r} value={r}>{r}{vetoedTag('radar', { radiusMiles: r })}</option>
              ))}
              <option value="custom">Custom…</option>
            </select>
          </div>
          {radius === 'custom' && (
            <div className="row">
              <label>Custom ({distUnit})</label>
              <input type="number" step="any" min="0" value={customRadius} onChange={(e) => setCustomRadius(e.target.value)} placeholder="e.g. 2.5" />
            </div>
          )}
          <CoordPicker label="Center" point={center} setPoint={setCenter} lastClick={lastClick} lastLabel={lastClickLabel} onPreview={onPreview} />
          {yesNo}
        </>
      )}

      {kind === 'thermometer' && (
        <>
          <div className="row">
            <label>Thermometer ({distUnit})</label>
            <select value={thermo} onChange={(e) => setThermo(e.target.value)}>
              {THERMOMETER_OPTIONS.map((t) => (
                <option key={t} value={t}>{metric ? +(t * KM_PER_MILE).toFixed(2) : t}{vetoedTag('thermometer', { thermometerMiles: t })}</option>
              ))}
              <option value="custom">Custom…</option>
            </select>
          </div>
          {thermo === 'custom' && (
            <div className="row">
              <label>Custom ({distUnit})</label>
              <input type="number" step="any" min="0" value={customThermo} onChange={(e) => setCustomThermo(e.target.value)} placeholder="e.g. 1" />
            </div>
          )}
          <CoordPicker label="Start A" point={ptA} setPoint={setPtA} lastClick={lastClick} lastLabel={lastClickLabel} onPreview={onPreview} />
          <CoordPicker label="End B" point={ptB} setPoint={setPtB} lastClick={lastClick} lastLabel={lastClickLabel} onPreview={onPreview} />
          {ptA && ptB && (() => {
            const actual = haversineMiles(ptA, ptB)
            const chosen = thermoMiles()
            const meets = Number.isFinite(chosen) && chosen > 0 && thermometerTravelOk(actual, chosen)
            const ok = meets || (curseFlag && Number.isFinite(chosen) && chosen > 0)
            return (
              <p className={`blurb poi-readout${ok ? '' : ' warn'}`}>
                A↔B distance: <b>{meets ? formatDistance(actual, units) : formatDistanceBound(actual, units, 'floor')}</b>
                {Number.isFinite(chosen) && chosen > 0 && (
                  <> {meets ? `✓ meets the ${formatDistance(chosen, units)} thermometer` : ok ? '✓ curse info: no minimum travel' : `⚠ must be at least ${formatDistanceBound(chosen, units, 'ceil')}`}</>
                )}
              </p>
            )
          })()}
          <div className="row">
            <label>Result</label>
            <div className="seg">
              <button className={hotcold === 'hotter' ? 'on' : ''} onClick={() => setHotcold('hotter')}>Hotter</button>
              <button className={hotcold === 'colder' ? 'on' : ''} onClick={() => setHotcold('colder')}>Colder</button>
            </div>
          </div>
        </>
      )}

      {kind === 'measure-airport' && (
        <>
          <CoordPicker label="Your location" point={center} setPoint={setCenter} lastClick={lastClick} lastLabel={lastClickLabel} onPreview={onPreview} />
          {center &&
            (HAS_AIRPORTS ? (
              (() => {
                const a = nearestAirport(center)
                return (
                  <p className="blurb poi-readout">
                    Distance to nearest airport (<b>{a.code}</b>): <b>{formatDistance(a.distMiles, units)}</b>
                  </p>
                )
              })()
            ) : (
              <p className="blurb poi-readout">No airport in the play area on this map.</p>
            ))}
          <div className="row">
            <label>Answer</label>
            <div className="seg">
              <button className={closefar === 'closer' ? 'on' : ''} onClick={() => setClosefar('closer')}>Closer</button>
              <button className={closefar === 'further' ? 'on' : ''} onClick={() => setClosefar('further')}>Further</button>
            </div>
          </div>
        </>
      )}

      {kind === 'measure-railstation' && (
        <>
          <CoordPicker label="Your location" point={center} setPoint={setCenter} lastClick={lastClick} lastLabel={lastClickLabel} onPreview={onPreview} />
          {center && (() => {
            const rs = nearestRailStation(center)
            return (
              <p className="blurb poi-readout">
                Distance to nearest rail station (<b>{rs.name}</b>): <b>{formatDistance(rs.distMiles, units)}</b>
              </p>
            )
          })()}
          <p className="blurb">Every station is distance 0, so only a hiding zone reaching well away from all stations can be ruled out; most useful in the endgame.</p>
          <div className="row">
            <label>Answer</label>
            <div className="seg">
              <button className={closefar === 'closer' ? 'on' : ''} onClick={() => setClosefar('closer')}>Closer</button>
              <button className={closefar === 'further' ? 'on' : ''} onClick={() => setClosefar('further')}>Further</button>
            </div>
          </div>
        </>
      )}

      {kind === 'match-airport' && (
        <>
          <CoordPicker label="Your location" point={center} setPoint={setCenter} lastClick={lastClick} lastLabel={lastClickLabel} onPreview={onPreview} />
          {center &&
            (HAS_AIRPORTS ? (
              <p className="blurb poi-readout">
                Your nearest airport: <b>{nearestAirport(center).code}</b> — {formatDistance(nearestAirport(center).distMiles, units)}
              </p>
            ) : (
              <p className="blurb poi-readout">No airport in the play area on this map.</p>
            ))}
          {yesNo}
        </>
      )}

      {kind === 'match-admin1' && MULTI_STATE && (
        <>
          <CoordPicker label="Your location" point={center} setPoint={setCenter} lastClick={lastClick} lastLabel={lastClickLabel} onPreview={onPreview} />
          {center && (() => {
            const st = stateAt(center)
            return (
              <p className="blurb poi-readout">
                {st ? <>Your state: <b>{st}</b></> : 'Outside the play area.'}
              </p>
            )
          })()}
          {yesNo}
        </>
      )}

      {kind === 'match-county' && (
        <>
          <CoordPicker label="Your location" point={center} setPoint={setCenter} lastClick={lastClick} lastLabel={lastClickLabel} onPreview={onPreview} />
          {center && (() => {
            const c = countyAt(center)
            return (
              <p className="blurb poi-readout">
                {c ? <>Your county: <b>{c}</b></> : 'Outside the play area.'}
              </p>
            )
          })()}
          {yesNo}
        </>
      )}

      {(kind === 'match-poi' || kind === 'measure-poi') && (
        <>
          <CoordPicker label="Your location" point={center} setPoint={setCenter} lastClick={lastClick} lastLabel={lastClickLabel} onPreview={onPreview} />
          {center && (() => {
            const np = nearestPoi(center, poiCat)
            const d = nearestPoiMiles(center, poiCat)
            if (!np || !Number.isFinite(d))
              return <p className="blurb poi-readout">No {poiCategoryLabel(poiCat)} in the play area.</p>
            return (
              <p className="blurb poi-readout">
                {kind === 'match-poi' ? (
                  <>Your nearest {poiCategoryLabel(poiCat)}: <b>{np.name}</b> — {formatDistance(d, units)}</>
                ) : (
                  <>Distance to nearest {poiCategoryLabel(poiCat)} (<b>{np.name}</b>): <b>{formatDistance(d, units)}</b></>
                )}
              </p>
            )
          })()}
          {kind === 'match-poi' ? yesNo : (
            <div className="row">
              <label>Answer</label>
              <div className="seg">
                <button className={closefar === 'closer' ? 'on' : ''} onClick={() => setClosefar('closer')}>Closer</button>
                <button className={closefar === 'further' ? 'on' : ''} onClick={() => setClosefar('further')}>Further</button>
              </div>
            </div>
          )}
        </>
      )}

      {kind === 'measure-feature' && (
        <>
          <CoordPicker label="Your location" point={center} setPoint={setCenter} lastClick={lastClick} lastLabel={lastClickLabel} onPreview={onPreview} />
          {center && (() => {
            const d = distanceToFeatureMiles(center, feature)
            if (!Number.isFinite(d))
              return <p className="blurb poi-readout">No {measureFeatureNoun(feature)} in the play area on this map.</p>
            return (
              <p className="blurb poi-readout">
                Distance to nearest {measureFeatureNoun(feature)}: <b>{formatDistance(d, units)}</b>
              </p>
            )
          })()}
          <div className="row">
            <label>Answer</label>
            <div className="seg">
              <button className={closefar === 'closer' ? 'on' : ''} onClick={() => setClosefar('closer')}>Closer</button>
              <button className={closefar === 'further' ? 'on' : ''} onClick={() => setClosefar('further')}>Further</button>
            </div>
          </div>
        </>
      )}

      {kind === 'measure-sealevel' && (
        <>
          <CoordPicker label="Your location" point={center} setPoint={setCenter} lastClick={lastClick} lastLabel={lastClickLabel} onPreview={onPreview} />
          <p className="blurb poi-readout">
            {elevLookup === 'loading'
              ? 'Looking up USGS ground elevation…'
              : elevLookup === 'failed'
                ? 'No USGS elevation here — type the altitude.'
                : elevLookup === 'done'
                  ? 'Filled in from USGS ground elevation at that point.'
                  : 'Pick your location to fill in the USGS ground elevation (both sides should use it, not a phone altimeter).'}
          </p>
          <div className="row">
            <label>Your altitude ({elevUnit})</label>
            <input type="number" value={num} onChange={(e) => setNum(e.target.value)} />
          </div>
          <div className="row">
            <label>Answer</label>
            <div className="seg">
              <button className={closefar === 'closer' ? 'on' : ''} onClick={() => setClosefar('closer')}>Closer to sea level</button>
              <button className={closefar === 'further' ? 'on' : ''} onClick={() => setClosefar('further')}>Further</button>
            </div>
          </div>
        </>
      )}

      {kind === 'measure-zip' && (
        <>
          <CoordPicker label="Your location" point={center} setPoint={setCenter} lastClick={lastClick} lastLabel={lastClickLabel} onPreview={onPreview} />
          {center && (() => {
            const z = zipAt(center)
            return (
              <p className="blurb poi-readout">
                {z
                  ? <>Your ZIP: <b>{z}</b></>
                  : inPlayArea(center)
                    ? <>No ZIP code here.</>
                    : 'Outside the play area.'}
              </p>
            )
          })()}
          <div className="row">
            <label>Answer</label>
            <div className="seg">
              <button className={smalllarge === 'smaller' ? 'on' : ''} onClick={() => setSmalllarge('smaller')}>Smaller</button>
              <button className={smalllarge === 'larger' ? 'on' : ''} onClick={() => setSmalllarge('larger')}>Larger</button>
            </div>
          </div>
        </>
      )}

      {kind === 'tentacle' && (
        <>
          <CoordPicker label="Your location" point={center} setPoint={setCenter} lastClick={lastClick} lastLabel={lastClickLabel} onPreview={onPreview} />
          {center && (() => {
            const tc = tentacleCategory(tentCat)
            if (!tc) return null
            const inPlay = poisWithinRadius(center, tentCat, tc.radiusMi)
              .map((poi) => ({ poi, key: poiKey(poi), d: haversineMiles(center, poi) }))
              .sort((a, b) => a.d - b.d)
            if (inPlay.length === 0)
              return (
                <p className="blurb poi-readout warn">
                  No {poiCategoryLabelPlural(tentCat)} within {formatDistance(tc.radiusMi, units)} of here — this question can't be asked from this spot.
                </p>
              )
            if (inPlay.length === 1)
              // Only one in range → "which are you closest to?" gives nothing, so
              // it becomes a radar: the hider says whether they're within radius.
              return (
                <>
                  <div className="row">
                    <label>Are you within {formatDistance(tc.radiusMi, units)} of the seeker?</label>
                    <div className="seg">
                      <button className={tentPoi === TENTACLE_INSIDE ? 'on' : ''} onClick={() => setTentPoi(TENTACLE_INSIDE)}>Within</button>
                      <button className={tentPoi === TENTACLE_OUTSIDE ? 'on' : ''} onClick={() => setTentPoi(TENTACLE_OUTSIDE)}>Not within</button>
                    </div>
                  </div>
                  <p className="blurb poi-readout">
                    Only one {poiCategoryLabel(tentCat)} in range, so "which are you closest to?" reveals nothing — this acts as a radar of {formatDistance(tc.radiusMi, units)} around you.
                  </p>
                </>
              )
            return (
              <>
                <div className="row">
                  <label>Which is the hider closest to?</label>
                  <select value={tentPoi} onChange={(e) => setTentPoi(e.target.value)}>
                    <option value="">— choose the in-range place —</option>
                    {inPlay.map(({ poi, key, d }) => (
                      <option key={key} value={key}>{poi.name} ({formatDistance(d, units)} from you)</option>
                    ))}
                    <option value={TENTACLE_OUTSIDE}>— not within {formatDistance(tc.radiusMi, units)} of you (radar) —</option>
                  </select>
                </div>
                <p className="blurb poi-readout">
                  {inPlay.length} {poiCategoryLabelPlural(tentCat)} in range. The hider can instead answer "not within {formatDistance(tc.radiusMi, units)}" to eliminate everything within that radius.
                </p>
              </>
            )
          })()}
        </>
      )}

      {kind === 'tentacle-line' && (
        <>
          <CoordPicker label="Your location" point={center} setPoint={setCenter} lastClick={lastClick} lastLabel={lastClickLabel} onPreview={onPreview} />
          {center && (() => {
            const inPlay = metroLinesWithinRadius(center, METRO_TENTACLE_RADIUS_MI, center.lat, dayType)
              .map((line) => ({ line, d: metroLineDistanceMiles(center, line, center.lat) }))
              .sort((a, b) => a.d - b.d)
            if (inPlay.length === 0)
              return (
                <p className="blurb poi-readout warn">
                  No metro lines within {formatDistance(METRO_TENTACLE_RADIUS_MI, units)} of here — this question can't be asked from this spot.
                </p>
              )
            if (inPlay.length === 1)
              return (
                <>
                  <div className="row">
                    <label>Are you within {formatDistance(METRO_TENTACLE_RADIUS_MI, units)} of the seeker?</label>
                    <div className="seg">
                      <button className={tentLine === TENTACLE_INSIDE ? 'on' : ''} onClick={() => setTentLine(TENTACLE_INSIDE)}>Within</button>
                      <button className={tentLine === TENTACLE_OUTSIDE ? 'on' : ''} onClick={() => setTentLine(TENTACLE_OUTSIDE)}>Not within</button>
                    </div>
                  </div>
                  <p className="blurb poi-readout">
                    Only one metro line in range, so "which are you closest to?" reveals nothing — this acts as a radar of {formatDistance(METRO_TENTACLE_RADIUS_MI, units)} around you.
                  </p>
                </>
              )
            return (
              <>
                <div className="row">
                  <label>Which is the hider closest to?</label>
                  <select value={tentLine} onChange={(e) => setTentLine(e.target.value)}>
                    <option value="">— choose the in-range line —</option>
                    {inPlay.map(({ line, d }) => (
                      <option key={line.id} value={line.id}>{line.label} ({formatDistance(d, units)} from you)</option>
                    ))}
                    <option value={TENTACLE_OUTSIDE}>— not within {formatDistance(METRO_TENTACLE_RADIUS_MI, units)} of you (radar) —</option>
                  </select>
                </div>
                <p className="blurb poi-readout">
                  {inPlay.length} metro lines in range. The hider can instead answer "not within {formatDistance(METRO_TENTACLE_RADIUS_MI, units)}" to eliminate everything within that radius.
                </p>
              </>
            )
          })()}
        </>
      )}

      {kind === 'match-city' && (
        <>
          <CoordPicker label="Your location" point={center} setPoint={setCenter} lastClick={lastClick} lastLabel={lastClickLabel} onPreview={onPreview} />
          {center && (() => {
            const c = cityAt(center)
            return (
              <p className="blurb poi-readout">
                {c
                  ? <>Your city: <b>{c}</b></>
                  : inPlayArea(center)
                    ? <>Your city: <b>{NO_CITY_LABEL}</b> (unincorporated land — no municipality to match)</>
                    : 'Outside the play area.'}
              </p>
            )
          })()}
          {yesNo}
        </>
      )}

      {kind === 'match-line' && dropdown(lines)}
      {kind === 'match-line' && yesNo}

      {MATCH_LOGONLY.includes(kind) && (
        <>
          <div className="row">
            <label>Detail (optional)</label>
            <input type="text" value={value} onChange={(e) => setValue(e.target.value)} placeholder="your answer, for your notes" />
          </div>
          {yesNo}
        </>
      )}

      {MEASURE_LOGONLY.includes(kind) && (
        <>
          <div className="row">
            <label>Detail (optional)</label>
            <input type="text" value={value} onChange={(e) => setValue(e.target.value)} placeholder="your answer, for your notes" />
          </div>
          <div className="row">
            <label>Answer</label>
            <div className="seg">
              <button className={closefar === 'closer' ? 'on' : ''} onClick={() => setClosefar('closer')}>Closer</button>
              <button className={closefar === 'further' ? 'on' : ''} onClick={() => setClosefar('further')}>Further</button>
            </div>
          </div>
        </>
      )}

      {kind === 'match-namelength' && (
        <>
          <div className="row">
            <label>Your name length</label>
            <input type="number" value={num} onChange={(e) => setNum(e.target.value)} />
          </div>
          {yesNo}
        </>
      )}

      {kind === 'inside-floor' && (
        <>
          <div className="row">
            <label>Building</label>
            <input type="text" value={building} onChange={(e) => setBuilding(e.target.value)} placeholder="e.g. Salesforce Tower" />
          </div>
          <div className="row">
            <label>Your floor</label>
            <input type="text" value={floor} onChange={(e) => setFloor(e.target.value)} placeholder="e.g. 12 or Ground" />
          </div>
          <div className="row">
            <label>Answer</label>
            <div className="seg seg-wrap">
              <button className={floorAns === 'higher' ? 'on' : ''} onClick={() => setFloorAns('higher')}>Higher</button>
              <button className={floorAns === 'lower' ? 'on' : ''} onClick={() => setFloorAns('lower')}>Lower</button>
              <button className={floorAns === 'same' ? 'on' : ''} onClick={() => setFloorAns('same')}>Same</button>
              <button className={floorAns === 'cannot' ? 'on' : ''} onClick={() => setFloorAns('cannot')}>Can’t answer</button>
            </div>
          </div>
        </>
      )}

      {kind === 'temperature' && (
        <div className="row">
          <label>Answer</label>
          <div className="seg">
            <button className={hilo === 'higher' ? 'on' : ''} onClick={() => setHilo('higher')}>Higher</button>
            <button className={hilo === 'lower' ? 'on' : ''} onClick={() => setHilo('lower')}>Lower</button>
          </div>
        </div>
      )}

      {kind === 'traffic' && (
        <div className="row">
          <label>Hider's count</label>
          <input type="number" value={num} onChange={(e) => setNum(e.target.value)} placeholder="people in 5 min" />
        </div>
      )}

      {kind === 'photo' && (
        <>
          <div className="row">
            <label>Photo</label>
            <select value={photoTitle} onChange={(e) => setPhotoTitle(e.target.value)}>
              {photoCards.map((c) => (
                <option key={c.title} value={c.title}>{c.title}{vetoedTag('photo', { photoTitle: c.title })}</option>
              ))}
            </select>
          </div>
          {(() => {
            const card = photoCards.find((c) => c.title === photoTitle)
            return card ? <p className="blurb poi-readout">{card.requirement}</p> : null
          })()}
        </>
      )}

      {splitParams && remaining.length > 0 && (outcomes.length > 0 || splitStale) && (
        <div className={`split-preview${splitStale ? ' stale' : ''}`}>
          <div className="split-head">
            If the hider answers…{' '}
            <span className="muted">
              {splitStale
                ? endgameStation
                  ? 'counting…'
                  : `counting… ${Math.round((splitDone / remaining.length) * 100)}%`
                : endgameStation
                  ? 'share of the remaining zone each keeps · tap to preview on the map'
                  : `${splitTotal} possible now · tap to preview on the map`}
            </span>
          </div>
          {listed.map((o) => {
            const pct = zoneMode ? (o.zoneLeft ?? 0) * 100 : (o.keep.length / splitTotal) * 100
            const on = o.key === outcomeKey
            return (
              <button
                key={o.key}
                className={`split-row${on ? ' on' : ''}${o.keep.length === 0 ? ' impossible' : ''}`}
                onClick={() => {
                  if (!on) pickAnswer(o.key)
                  onOutcomeKey(on ? null : o.key, true)
                }}
                title={on ? 'Stop previewing' : 'Pick this answer and preview it on the map'}
              >
                <span className="split-label">{o.label}</span>
                <span className="split-bar"><span style={{ width: `${pct}%` }} /></span>
                <span className="split-count">
                  {o.keep.length === 0
                    ? 'impossible'
                    : zoneMode && o.zoneLeft != null
                      ? zoneLeftLabel(o.zoneLeft)
                      : `${o.keep.length} left`}
                </span>
              </button>
            )
          })}
          {impossibleCount > 0 && (
            <div className="split-more muted">+{impossibleCount} other answer{impossibleCount > 1 ? 's' : ''} impossible (0 left)</div>
          )}
          {outcomes.length > 0 && zoneMode && (
            <div className={`split-verdict${worstZone > 0.99 ? ' none' : ''}`}>
              {worstZone > 0.99
                ? 'Splits nothing: one answer keeps all of the remaining zone.'
                : `Worst case keeps ${zoneLeftLabel(worstZone)}.`}
            </div>
          )}
          {outcomes.length > 0 && !zoneMode && (
            <div className={`split-verdict${worst === splitTotal ? ' none' : ''}`}>
              {worst === splitTotal
                ? `Splits nothing: one answer keeps all ${splitTotal}.`
                : `Worst case ${worst} left — cuts at least ${splitTotal - worst} (${Math.round(((splitTotal - worst) / splitTotal) * 100)}%).`}
            </div>
          )}
        </div>
      )}

      <div className="row">
        <label>Note</label>
        <input type="text" value={note} onChange={(e) => setNote(e.target.value)} placeholder="optional" />
      </div>

      {(eliminatesEffective || endgameOnlyKind || endgameTagOnly) && (
        <label
          className="endgame-check"
          title={
            endgameTagOnly
              ? "Tags it as asked in the endgame. This question doesn't eliminate, so this only labels the history."
              : 'Endgame questions still eliminate stations map-wide (except sea level, which is a note until unmarked, since real height is allowed in endgame), but their shading is clipped to the hiding zone to help pinpoint the hider inside it.'
          }
        >
          <input type="checkbox" checked={endgameFlag} onChange={(e) => setEndgameFlag(e.target.checked)} />
          <span className="endgame-text">
            Endgame question
            <span className="muted">{endgameTagOnly ? 'tags it in the history' : 'shading clips to the hiding zone'}</span>
          </span>
        </label>
      )}

      <label
        className="endgame-check curse-check"
        title="Use for info a curse gave you, e.g. a casting cost like “seekers must be 3+ mi away”. It eliminates like a normal answer, but it isn't a question: the hider draws no cards, and asking that question later still pays 1x."
      >
        <input type="checkbox" checked={curseFlag} onChange={(e) => setCurseFlag(e.target.checked)} />
        <span className="endgame-text">
          From a curse
          <span className="muted">not a question: no cards, doesn't count toward repeats</span>
        </span>
      </label>

      {blockedByVeto && <p className="vetoed-note">{VETOED_MSG}</p>}
      <div className="qform-actions">
        <button className="primary" disabled={blockedByVeto} onClick={() => submit(false)}>
          {curseFlag
            ? eliminatesEffective
              ? 'Log curse info & eliminate'
              : 'Log curse info'
            : eliminatesEffective
              ? 'Log question & eliminate'
              : 'Log question'}
        </button>
        {!curseFlag && (
          <button
            className="veto"
            disabled={blockedByVeto}
            onClick={() => submit(true)}
            title="The hider refused to answer. Logs the question (no answer, no elimination); it's then out of the game for the rest of the round."
          >
            Hider vetoed
          </button>
        )}
      </div>
    </div>
  )
}
