import type { GameSize } from './data/questionSets'

export type DayType = 'wd' | 'we'

export interface ServiceFlags {
  served: boolean
  hourly: boolean
}

export interface Station {
  id: string
  name: string
  lat: number
  lon: number
  systems: string[]
  lines: string[]
  aka: string[]
  nameLength: number
  county: string | null
  city: string | null
  // 1st admin division, only on a map that spans more than one (see statesGeo).
  state?: string | null
  elevation: number | null
  airportDist: Record<string, number>
  nearestAirport: string
  service: { wd: ServiceFlags; we: ServiceFlags }
  // longest gap (minutes) between departures across the 07:30–22:00 game day,
  // worst direction, counting the window edges — so a station that closes early
  // scores its gap to 22:00, not its running headway. 999 = no service. A
  // station is a hiding spot on a day type only if this is <= ELIGIBLE_HEADWAY_MIN.
  headwayMin: { wd: number; we: number }
}

export interface LatLng {
  lat: number
  lon: number
}

// A logged question + answer. `kind` selects the predicate used to filter stations.
export type QuestionKind =
  | 'radar'
  | 'thermometer'
  | 'match-county'
  | 'match-city'
  | 'match-airport'
  | 'match-namelength'
  | 'match-line'
  | 'match-poi'
  | 'measure-airport'
  | 'measure-sealevel'
  | 'measure-poi'
  | 'measure-feature'
  | 'measure-zip'
  | 'tentacle'
  | 'tentacle-line'
  // Record-keeping-only subjects (no auto-eliminator): logged for the seeker's
  // notes, never shade or eliminate.
  | 'match-street'
  | 'match-admin1'
  | 'match-admin4'
  | 'match-landmass'
  | 'measure-hsr'
  | 'measure-railstation'
  | 'measure-water'
  | 'temperature'
  | 'inside-floor'
  | 'traffic'
  | 'photo'

export interface QuestionRecord {
  id: string
  kind: QuestionKind
  createdAt: number
  // generic params bag; interpreted per kind
  params: Record<string, unknown>
  note?: string
  // photo questions don't auto-eliminate
  eliminates: boolean
  // whether this record is active in the filter
  active: boolean
  // hider vetoed the question: no answer was given, so it eliminates nothing,
  // and it's out of the game for the rest of the round (the Ask form blocks it).
  vetoed?: boolean
  // info a curse handed the seekers (e.g. a casting cost like "seekers must be
  // 3+ mi from the hider" is a free radar). It eliminates like an answer, but it
  // wasn't a question: the hider draws no cards for it and it doesn't count
  // toward the repeat-question multiplier.
  curse?: boolean
  // asked during the endgame phase (answered from the hider's real position, not
  // the station centre). Still eliminates map-wide like any question, but in
  // endgame its shading is clipped to the hiding zone to sub-divide it. Toggleable
  // after the fact from the history tab.
  endgame?: boolean
  // hiding-zone radius (mi) in force when the question was logged: the hider
  // could have answered from anywhere within it. Absent on older boards.
  zoneMi?: number
  // when the question was asked, if known (createdAt is when it was logged,
  // usually with the answer). The review times moves between asks.
  askedAt?: number
}

// Manual compass / straightedge annotations the seeker draws on the map.
export type DrawTool = 'select' | 'compass' | 'line' | 'bisector' | 'measure' | 'coord'

export interface CircleAnnotation {
  id: string
  type: 'circle'
  lat: number
  lon: number
  radiusMiles: number
  color: string
}

export interface LineAnnotation {
  id: string
  type: 'line' | 'bisector' | 'measure'
  aLat: number
  aLon: number
  bLat: number
  bLon: number
  color: string
}

export type Annotation = CircleAnnotation | LineAnnotation

export type UnitSystem = 'imperial' | 'metric'

// Hider curses that resize the hiding zone. Each Prosperous Home grows the
// current zone by 50%, each Tiny Home halves it; both cards can be duplicated,
// so these are counts, not flags.
export interface ZoneCurses {
  prosperous: number
  tiny: number
}

// One hand cross-out: when the station was ruled out and, if it was put back,
// when. Kept so a postgame review can judge each move on what the seekers
// believed at that time.
export interface EliminationMark {
  stationId: string
  outAt: number
  backAt?: number
}

export interface GameState {
  dayType: DayType
  // the active map's declared size (src/data/region-sizes.json), never inferred
  // from the station count; it sets the station-frequency eligibility rule.
  gameSize: GameSize
  units: UnitSystem
  questions: QuestionRecord[]
  manualEliminated: string[] // station ids eliminated by hand
  eliminationLog: EliminationMark[] // timed history of manualEliminated
  starred: string[] // station ids flagged as suspects
  notes: Record<string, string> // station id -> note
  annotations: Annotation[] // compass / straightedge drawings
  // endgame: the single station the seeker has narrowed to. When set, only this
  // station remains and a hiding-zone circle is drawn around it.
  endgame: string | null
  zoneCurses: ZoneCurses
}
