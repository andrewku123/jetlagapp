import { Fragment, useCallback, useEffect, useMemo, useRef, useState, type MutableRefObject } from 'react'
import {
  MapContainer,
  CircleMarker,
  Circle,
  Polyline,
  Polygon,
  Popup,
  Tooltip,
  GeoJSON,
  useMapEvents,
  useMap,
  Marker,
} from 'react-leaflet'
import L from 'leaflet'
import '@maplibre/maplibre-gl-leaflet'
import type { StyleSpecification, SymbolLayerSpecification } from 'maplibre-gl'
import type { Feature, Geometry } from 'geojson'
import type { Annotation, LatLng, QuestionRecord, Station, DrawTool, UnitSystem, DayType } from '../types'
import type { RenderPoi } from '../lib/poi'
import { nearestPoi, poiCategoryLabel, POI_BY_CATEGORY, poiKey } from '../lib/poi'
import { nearestAirport } from '../lib/airports'
import {
  poiEliminatedRegion,
  endgameClippedRegion,
  type LatLngMultiPolygon,
  shadeSplit,
  composeShading,
  type ShadeSplit,
} from '../lib/questionRegions'
import { recordZoneMi } from '../lib/elimination'
import { cityAt, NO_CITY_LABEL } from '../lib/cities'
import { fitTarget, zoneBoxMeters, MAP_MAX_ZOOM, type FitTarget } from '../lib/mapFit'
import { describeRecord } from '../lib/describe'
import { stationColor, isMultiSystem, linesExcludedOn } from '../lib/style'
import { bisectorPolyline, bisectorHalfPlane, circlePolygon, haversineMiles, formatDistance, formatElevation, parseLatLng } from '../lib/geo'
import { RADAR_OPTIONS } from '../data/questions'
import { useGpsFix, useGpsWatch, formatGpsFix, GPS_AVAILABLE, type GpsFix } from '../lib/gps'
import { zoneLeftLabel } from '../lib/answerSplit'
import { playAreaData, transitLinesData as transitData, MAP_CENTER, MAP_ZOOM } from '../data/regions'

// Touch devices have no fine pointer, so the small station dots are hard to tap.
// We keep the dots their original visual size but, on a coarse pointer, lay a
// larger fully-transparent CircleMarker over each one as an invisible tap target
// (the marker's radius is also its Leaflet hit area). Desktop is unchanged.
const COARSE_POINTER =
  typeof window !== 'undefined' &&
  typeof window.matchMedia === 'function' &&
  window.matchMedia('(pointer: coarse)').matches
// transparent options shared by every invisible station tap target
const HIT_OPTS = { stroke: false, fill: true, fillColor: '#000', fillOpacity: 0 }

// In-play play area: the union of transit-served city/town/CDP polygons (see
// scripts/build_play_area.py — a place qualifies if any part is within a hiding
// zone of an eligible station, or it is a transit-enclosed enclave). Used for
// the satellite-imagery clip, tile culling, and the out-of-play dimming mask.
const IN_PLAY_FEATURES = (
  playAreaData as unknown as GeoJSON.FeatureCollection
).features

// Bounding box of the play area; used as a cheap first-pass filter on satellite
// imagery tile requests (out-of-play tiles never load → much faster).
const PLAY_BOUNDS = L.geoJSON({
  type: 'FeatureCollection',
  features: IN_PLAY_FEATURES,
} as GeoJSON.FeatureCollection).getBounds()

// --- satellite-to-play-area clipping ----------------------------------------
// The satellite imagery is restricted to the *actual* in-play city polygons
// (not just their bounding box) in two ways: tiles that don't intersect a city
// are never requested (perf), and the layer's pane is clipped with an SVG
// clip-path so imagery only shows inside the cities (visual). Rings below are
// GeoJSON [lng, lat] order.
type Ring = number[][]
type Poly = Ring[] // [outer, ...holes]
function featureRings(f: Feature): Ring[] {
  const g = f.geometry
  if (g.type === 'Polygon') return g.coordinates as Ring[]
  if (g.type === 'MultiPolygon') return (g.coordinates as Ring[][]).flat()
  return []
}
function featurePolys(f: Feature): Poly[] {
  const g = f.geometry
  if (g.type === 'Polygon') return [g.coordinates as Poly]
  if (g.type === 'MultiPolygon') return g.coordinates as Poly[]
  return []
}
const PLAY_RINGS: Ring[] = IN_PLAY_FEATURES.flatMap(featureRings)
const PLAY_POLYS: Poly[] = IN_PLAY_FEATURES.flatMap(featurePolys)

// Every ring of every in-play place (outer rings AND interior holes), as Leaflet
// [lat, lng] — used as the holes of a world-sized polygon that dims everything
// outside the play area. Interior holes (a deleted place ringed by kept
// neighbours, e.g. Moraga inside Orinda/Lafayette) are included so the even-odd
// fill rule re-dims them: world(depth 1, dim) → place outer(2, in play) → hole(3,
// dim again).
const PLAY_RINGS_LATLNG: [number, number][][] = PLAY_RINGS.map((ring) =>
  ring.map(([lng, lat]) => [lat, lng] as [number, number]),
)

function pointInRing(lng: number, lat: number, ring: Ring): boolean {
  let inside = false
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i]
    const [xj, yj] = ring[j]
    if (
      yi > lat !== yj > lat &&
      lng < ((xj - xi) * (lat - yi)) / (yj - yi) + xi
    )
      inside = !inside
  }
  return inside
}
function pointInPoly(lng: number, lat: number, poly: Poly): boolean {
  if (!pointInRing(lng, lat, poly[0])) return false
  for (let h = 1; h < poly.length; h++)
    if (pointInRing(lng, lat, poly[h])) return false // inside a hole
  return true
}
// Does an axis-aligned lat/lng box intersect any in-play county polygon? Used to
// cull tiles. Biased permissive (tests box corners/centre inside a county, and
// county vertices inside the box) so we never drop a tile the play area needs.
function boxIntersectsPlay(b: L.LatLngBounds): boolean {
  const w = b.getWest(), e = b.getEast(), s = b.getSouth(), n = b.getNorth()
  const probes: [number, number][] = [
    [w, s], [w, n], [e, s], [e, n], [(w + e) / 2, (s + n) / 2],
  ]
  for (const [lng, lat] of probes)
    for (const poly of PLAY_POLYS) if (pointInPoly(lng, lat, poly)) return true
  for (const ring of PLAY_RINGS)
    for (const [lng, lat] of ring)
      if (lng >= w && lng <= e && lat >= s && lat <= n) return true
  return false
}

type GridInternals = {
  _isValidTile(coords: L.Coords): boolean
  _tileCoordsToBounds(coords: L.Coords): L.LatLngBounds
}
const gridProto = L.GridLayer.prototype as unknown as GridInternals

// TileLayer that only requests tiles intersecting the in-play counties.
const SatelliteTileLayer = L.TileLayer.extend({
  _isValidTile(this: GridInternals, coords: L.Coords): boolean {
    if (!gridProto._isValidTile.call(this, coords)) return false
    return boxIntersectsPlay(this._tileCoordsToBounds(coords).pad(0.3))
  },
})
type SatelliteTileLayerCtor = new (
  url: string,
  opts: L.TileLayerOptions,
) => L.TileLayer
const SATELLITE_URL =
  'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}'

// Base map. OpenFreeMap's Positron style: OpenStreetMap vector tiles, keyless
// and unmetered, and the same pale palette the colored transit lines and station
// dots are drawn against. Vector means labels stay crisp at every zoom.
const BASE_STYLE_URL = 'https://tiles.openfreemap.org/styles/positron'
const BASE_ATTRIBUTION =
  '&copy; <a href="https://openfreemap.org">OpenFreeMap</a> &copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors'

// Positron draws roads twice: a grey "subtle" line at low zoom, replaced by a
// white casing+fill once the road is worth showing. The grey pass reads as
// clutter under the transit lines, so it is dropped and minor streets are held
// back until they can be drawn white too.
const GREY_ROAD_LAYERS = new Set([
  'highway_major_subtle',
  'highway_motorway_subtle',
  'highway_path',
])
const MINOR_ROAD_LAYER = 'highway_minor'
const MINOR_ROAD_WHITE_ZOOM = 14

// Labels drawn on top of the satellite imagery, so the names the imagery covers
// stay readable. Built from the basemap's own style with every non-text layer
// stripped out: street and place *names* with no road geometry at all (the Esri
// raster label service used to be the only keyless option, but its road labels
// come welded to salmon road casings that shout over the transit lines).
// Text is inverted to white-on-dark since it now sits over imagery.
type MaplibreGLOptions = Parameters<typeof L.maplibreGL>[0] & L.LayerOptions

async function fetchBaseStyle(): Promise<StyleSpecification> {
  const style = await fetchStyle()
  return {
    ...style,
    layers: style.layers
      .filter((l) => !GREY_ROAD_LAYERS.has(l.id))
      .map((l) =>
        l.id === MINOR_ROAD_LAYER && l.type === 'line'
          ? {
              ...l,
              minzoom: MINOR_ROAD_WHITE_ZOOM,
              paint: { ...l.paint, 'line-color': '#ffffff' },
            }
          : l,
      ),
  }
}

async function fetchStyle(): Promise<StyleSpecification> {
  const res = await fetch(BASE_STYLE_URL)
  return (await res.json()) as StyleSpecification
}

async function fetchSatelliteLabelStyle(): Promise<StyleSpecification> {
  const style = await fetchStyle()
  return {
    ...style,
    layers: style.layers
      .filter((l): l is SymbolLayerSpecification => l.type === 'symbol')
      .map((l) => ({
        ...l,
        paint: {
          ...l.paint,
          'text-color': '#ffffff',
          'text-halo-color': 'rgba(0,0,0,0.8)',
          'text-halo-width': 1.4,
        },
      })),
  }
}

// Vector basemap, rendered by MapLibre into a canvas Leaflet keeps in sync.
function BaseLayer() {
  const map = useMap()
  useEffect(() => {
    // MapLibre draws its own attribution inside the layer's pane, which would
    // sit on top of Leaflet's; credit the sources in Leaflet's control instead.
    let layer: L.MaplibreGL | null = null
    let disposed = false
    void fetchBaseStyle().then((style) => {
      if (disposed) return
      layer = L.maplibreGL({ style, attributionControl: false })
      layer.addTo(map)
    })
    map.attributionControl?.addAttribution(BASE_ATTRIBUTION)
    return () => {
      disposed = true
      map.attributionControl?.removeAttribution(BASE_ATTRIBUTION)
      if (layer) map.removeLayer(layer)
    }
  }, [map])
  return null
}

interface TransitWay {
  type: 'Feature'
  properties: { system: string; colors: string[]; name?: string }
  geometry:
    | { type: 'LineString'; coordinates: number[][] }
    | { type: 'MultiLineString'; coordinates: number[][][] }
}
const TRANSIT_WAYS = (transitData as unknown as { features: TransitWay[] }).features

// one line per physical track, drawn in the first color that runs on it; a
// named weekday- or weekend-only line is left off on the days it doesn't count
const transitFor = (day: DayType): GeoJSON.FeatureCollection => {
  const excluded = linesExcludedOn(day)
  return {
    type: 'FeatureCollection',
    features: TRANSIT_WAYS.filter((w) => !(w.properties.name && excluded.includes(w.properties.name))).map(
      (w) => ({
        type: 'Feature',
        properties: { color: w.properties.colors[0] },
        geometry: w.geometry,
      }),
    ) as Feature[],
  }
}
const TRANSIT: Record<DayType, GeoJSON.FeatureCollection> = { wd: transitFor('wd'), we: transitFor('we') }

function transitStyle(feature?: Feature<Geometry, { color: string }>) {
  return { color: feature?.properties.color ?? '#666', weight: 2.5, opacity: 0.95, interactive: false }
}

// BART line labels carry a "(start–end)" suffix; drop it for the station popup
const fmtLine = (l: string) => (l.startsWith('BART ') ? l.replace(/\s*\(.*\)\s*$/, '') : l)

const abbrevName = (s: string) =>
  s
    .replace(/\bStreet\b/g, 'St')
    .replace(/\bAvenue\b/g, 'Ave')
    .replace(/\bBoulevard\b/g, 'Blvd')
    .replace(/\bDrive\b/g, 'Dr')

// Alternate stop names (other-direction pole / official name) worth showing in
// the popup so a stop you'd find under that name on a map isn't "missing".
// Skip the primary name and its spelled-out duplicate.
const altNames = (st: Station): string[] => {
  const seen = new Set([abbrevName(st.name).toLowerCase()])
  const out: string[] = []
  for (const a of st.aka) {
    const ab = abbrevName(a)
    const key = ab.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push(ab)
  }
  return out
}

interface Props {
  remaining: Station[]
  eliminated: Station[]
  showEliminated: boolean
  satellite: boolean
  starred: Set<string>
  manualEliminated: Set<string>
  units: UnitSystem
  onPickLocation: (p: LatLng) => void
  onToggleStar: (id: string) => void
  onToggleEliminate: (id: string) => void
  records: QuestionRecord[]
  // an Ask-form answer being previewed: the board shows it as if answered
  // (zoneLeft: endgame only, share of the remaining hiding zone the answer keeps)
  preview: { key: string; label: string; left: number; zoneLeft?: number } | null
  onClearPreview: () => void
  pickedPoints: { label: string; point: LatLng; color: string }[]
  annotations: Annotation[]
  onAddAnnotation: (a: Annotation) => void
  onDeleteAnnotation: (id: string) => void
  onUpdateAnnotation: (id: string, patch: Partial<Annotation>) => void
  onMovePoint: (from: LatLng, to: LatLng) => void
  onClearAnnotations: () => void
  endgameStation: Station | null
  hidingRadiusMi: number
  stripes: boolean
  focusTarget: { station: Station; nonce: number } | null
  poiFocus: { lat: number; lon: number; nonce: number } | null
  onStartEndgame: (id: string) => void
  onExitEndgame: () => void
  pois: RenderPoi[]
  stationView: 'normal' | 'faded' | 'hidden'
  dayType: DayType
  // review page: no drawing tools or station actions
  readOnly?: boolean
  // review page: station ids ringed as reachable by the hider
  reachable?: Set<string>
  // changing it refits the map to the remaining stations, as on first load
  viewResetKey: number
}

const REACH_RING = { color: '#111827', weight: 2, fill: false }

// length each side of the midpoint that a drawn line / bisector is extended (mi)
const LINE_LENGTH_MI = 60

// question kinds shaded through poiEliminatedRegion (radar/thermometer are drawn inline)
const POI_SHADED_KINDS = new Set<string>([
  'match-poi', 'measure-poi', 'measure-feature', 'match-airport', 'measure-airport',
  'match-admin1', 'match-county', 'match-city', 'measure-zip', 'tentacle', 'tentacle-line',
  'measure-railstation',
])

// hatched fill for the uncertainty band (pattern defined by StripeRenderer)
const STRIPE_PATTERN_ID = 'jl-uncertainty-stripes'
const STRIPE_FILL = {
  stroke: false,
  weight: 0,
  fillColor: `url(#${STRIPE_PATTERN_ID})`,
  fillOpacity: 1,
  interactive: false,
} as const

// translucent shading for the area a question has eliminated
const ELIM_FILL = {
  color: '#cf222e',
  weight: 0,
  fillColor: '#cf222e',
  fillOpacity: 0.12,
  interactive: false,
} as const

// a near-world outer ring; eliminated-outside-circle is this minus the circle hole
const WORLD_RING: [number, number][] = [
  [-85, -179.9],
  [-85, 179.9],
  [85, 179.9],
  [85, -179.9],
]

// out-of-play dimming fill for the world-minus-cities mask
const DIM_FILL = {
  stroke: false,
  weight: 0,
  fillColor: '#6b7280',
  fillOpacity: 0.35,
  interactive: false,
  fillRule: 'evenodd',
} as const

// outline for the edge of an eliminated area (same look as the radar circle
// outline) so every shaded question shows a crisp boundary line, not just a fill
const ELIM_OUTLINE = { color: '#3730a3', weight: 1, fill: false, interactive: false } as const

// A ring is the off-screen world box (the outer ring of a "complement" shaded
// region, e.g. eliminate-everything-outside-X). Its edge shouldn't be outlined —
// only the meaningful inner boundary (the X hole) should get the line.
function isWorldRing(ring: [number, number][]): boolean {
  return ring.length > 0 && ring.every(([lat, lon]) => Math.abs(lat) >= 84 && Math.abs(lon) >= 179)
}

// Draws the boundary line of an eliminated region (any shaded question), skipping
// the off-screen world-box ring so complement regions only outline their real
// edge. Mirrors the radar/thermometer outline for POI/measure/feature/matching.
function RegionOutline({ region }: { region: LatLngMultiPolygon }) {
  return (
    <>
      {region.flatMap((poly, pi) =>
        poly
          .map((ring, ri) => ({ ring, ri }))
          .filter(({ ring }) => !isWorldRing(ring))
          .map(({ ring, ri }) => (
            <Polygon key={`${pi}-${ri}`} positions={ring} pathOptions={ELIM_OUTLINE} />
          )),
      )}
    </>
  )
}

const DRAW_COLORS = ['#e8590c', '#1971c2', '#2f9e44', '#9c36b5', '#0c0c0c']

function inAnnotationControl(t: HTMLElement | null | undefined): boolean {
  return !!(t?.closest?.('.leaflet-popup') || t?.closest?.('.leaflet-marker-icon'))
}

// snap radius in screen pixels (zoom-aware): a click/pointer within this many
// pixels of an existing drawn point reuses that exact point.
const SNAP_PX = 14

function MapClicks({
  onClick,
  onHover,
  snapPoints,
}: {
  onClick: (p: LatLng) => void
  onHover: (idx: number | null) => void
  snapPoints: LatLng[]
}) {
  // A click on a popup control (e.g. the Delete button) can re-fire as a map
  // click; by then React may have already removed the popup from the DOM, so
  // checking the click target is unreliable. Record at mousedown/touchstart
  // (capture phase, before any React state update) whether the press began on
  // a popup or marker handle, and suppress the next map click if so.
  const suppressRef = useRef(false)
  useEffect(() => {
    const onDown = (e: Event) => {
      suppressRef.current = inAnnotationControl(e.target as HTMLElement | null)
    }
    document.addEventListener('mousedown', onDown, true)
    document.addEventListener('touchstart', onDown, true)
    return () => {
      document.removeEventListener('mousedown', onDown, true)
      document.removeEventListener('touchstart', onDown, true)
    }
  }, [])
  const map = useMap()
  // nearest snap point to a container-pixel position, or -1 if none within range
  const nearest = (cp: L.Point): number => {
    let best = -1
    let bestD = Infinity
    snapPoints.forEach((sp, i) => {
      const d = cp.distanceTo(map.latLngToContainerPoint([sp.lat, sp.lon]))
      if (d < bestD) {
        bestD = d
        best = i
      }
    })
    return bestD <= SNAP_PX ? best : -1
  }
  useMapEvents({
    click(e) {
      const target = e.originalEvent?.target as HTMLElement | null
      if (suppressRef.current || inAnnotationControl(target)) {
        suppressRef.current = false
        return
      }
      // snap to an existing drawn point if the click lands within ~14px of one,
      // so you can reuse points across tools instead of re-clicking them
      const idx = nearest(e.containerPoint)
      const p: LatLng = idx >= 0 ? snapPoints[idx] : { lat: e.latlng.lat, lon: e.latlng.lng }
      onHover(null)
      onClick(p)
    },
    // highlight the point the next click would snap onto as the pointer nears it.
    // Skip while a mouse button is held: a hover state change re-renders the map,
    // and a re-render mid-drag resets the dragged handle to its prop position and
    // cancels the drag (react-leaflet calls setLatLng on every render).
    mousemove(e) {
      if ((e.originalEvent as MouseEvent | undefined)?.buttons) return
      const idx = snapPoints.length ? nearest(e.containerPoint) : -1
      onHover(idx === -1 ? null : idx)
    },
    mouseout() {
      onHover(null)
    },
  })
  return null
}

// Fits the view to the live area: once on first load (to the remaining
// stations), and again whenever endgame locks onto a station (to its
// hiding-zone circle), and to a previewed answer's survivors. Manual zoom/pan
// afterwards is left untouched.
function MapFit({
  remaining,
  endgame,
  radiusMi,
  previewKey,
  resetKey,
}: {
  remaining: Station[]
  endgame: Station | null
  radiusMi: number
  previewKey: string | null
  resetKey: number
}) {
  const map = useMap()
  const didInit = useRef(false)
  const lastReset = useRef(resetKey)
  const lastEndgame = useRef<string | null>(null)
  const lastPreview = useRef<string | null>(null)
  const lastPreviewFit = useRef('')
  // the map follows a previewed answer's survivors (refitting as the question is
  // edited) until the seeker pans or zooms it themselves; tapping an answer
  // resumes following
  const following = useRef(false)
  const fitting = useRef(false)
  const fitPreview = useCallback(
    (stations: Station[]) => {
      lastPreviewFit.current = stations.map((s) => s.id).join(',')
      const target = fitTarget(stations, null, radiusMi)
      if (!target) return
      fitting.current = true
      applyFit(map, target)
      // a fit that doesn't move the map fires no moveend
      window.setTimeout(() => (fitting.current = false), 800)
    },
    [map, radiusMi],
  )
  useMapEvents({
    dragstart() {
      following.current = false
    },
    movestart() {
      if (!fitting.current) following.current = false
    },
    zoomstart() {
      if (!fitting.current) following.current = false
    },
    moveend() {
      fitting.current = false
    },
  })
  useEffect(() => {
    if (previewKey !== lastPreview.current) {
      lastPreview.current = previewKey
      following.current = !!previewKey && !endgame
      if (following.current) fitPreview(remaining)
      return
    }
    if (!previewKey || endgame || !following.current) return
    if (remaining.map((s) => s.id).join(',') !== lastPreviewFit.current) fitPreview(remaining)
  }, [previewKey, remaining, endgame, fitPreview])
  useEffect(() => {
    if (resetKey !== lastReset.current) {
      lastReset.current = resetKey
      didInit.current = false
    }
    if (didInit.current) return
    const target = fitTarget(remaining, endgame, radiusMi)
    if (!target) return
    didInit.current = true
    lastEndgame.current = endgame?.id ?? null
    applyFit(map, target)
  }, [map, remaining, endgame, radiusMi, resetKey])
  useEffect(() => {
    const id = endgame?.id ?? null
    if (id === lastEndgame.current) return
    lastEndgame.current = id
    if (!endgame) return
    applyFit(map, { kind: 'zone', lat: endgame.lat, lon: endgame.lon, sizeM: zoneBoxMeters(radiusMi) })
  }, [map, endgame, radiusMi])
  return null
}

function applyFit(map: L.Map, target: FitTarget): void {
  if (target.kind === 'zone') {
    map.fitBounds(L.latLng(target.lat, target.lon).toBounds(target.sizeM))
  } else {
    map.fitBounds(L.latLngBounds(target.points).pad(0.12))
  }
}

// Re-centers the map on a station picked from the Suspects list. Uses the same
// bounds endgame would fit to, but one zoom level out (~2x less zoomed in) so
// you see the station in context rather than fully locked on.
function MapFocus({
  target,
  radiusMi,
}: {
  target: { station: Station; nonce: number } | null
  radiusMi: number
}) {
  const map = useMap()
  const lastNonce = useRef<number>(0)
  useEffect(() => {
    if (!target || target.nonce === lastNonce.current) return
    lastNonce.current = target.nonce
    const { station } = target
    const b = L.latLng(station.lat, station.lon).toBounds(zoneBoxMeters(radiusMi))
    const endgameZoom = map.getBoundsZoom(b)
    const zoom = Math.max(map.getMinZoom(), endgameZoom - 1)
    map.flyTo([station.lat, station.lon], zoom, { duration: 0.6 })
  }, [map, target, radiusMi])
  return null
}

// Re-centers the map on a POI picked from the POI tab's search suggestions.
function MapFocusPoi({ target }: { target: { lat: number; lon: number; nonce: number } | null }) {
  const map = useMap()
  const lastNonce = useRef<number>(0)
  useEffect(() => {
    if (!target || target.nonce === lastNonce.current) return
    lastNonce.current = target.nonce
    const zoom = Math.max(map.getZoom(), 14)
    map.flyTo([target.lat, target.lon], zoom, { duration: 0.6 })
  }, [map, target])
  return null
}

// Leaflet focuses the map container on every mousedown (for arrow-key panning),
// which makes the browser draw its keyboard focus ring on a plain click. Tag
// pointer-driven focus so CSS can hide the ring; Tab focus still shows it.
function MapPointerFocus() {
  const map = useMap()
  useEffect(() => {
    const el = map.getContainer()
    const onPointerDown = () => el.classList.add('pointer-focused')
    const onBlur = () => el.classList.remove('pointer-focused')
    el.addEventListener('pointerdown', onPointerDown)
    el.addEventListener('blur', onBlur)
    return () => {
      el.removeEventListener('pointerdown', onPointerDown)
      el.removeEventListener('blur', onBlur)
    }
  }, [map])
  return null
}

// Exposes the live Leaflet map instance to the parent via a ref, so popup
// action buttons can call map.closePopup() after acting.
function MapRefCapture({ mapRef }: { mapRef: MutableRefObject<L.Map | null> }) {
  const map = useMap()
  mapRef.current = map
  return null
}

// iOS clips the whole layer away when a clip-path points at an SVG <clipPath>
// (`url(#id)`) — the imagery loads and is then invisible — so the mask is a CSS
// `path()` wherever that is supported, and only falls back to the SVG reference
// on browsers without it.
const SUPPORTS_CSS_PATH =
  typeof CSS !== 'undefined' &&
  typeof CSS.supports === 'function' &&
  CSS.supports('clip-path', 'path(evenodd, "M0 0Z")')

// Satellite imagery clipped to the in-play county polygons. Lives in its own
// pane so a clip-path (rebuilt on every view change) can mask it to the county
// shapes; the pane is `leaflet-zoom-hide` so the clip never lags behind during
// the zoom animation (it reappears, re-clipped, on zoomend).
let satClipSeq = 0
function SatelliteLayer() {
  const map = useMap()
  useEffect(() => {
    const paneName = 'satellite'
    const labelPaneName = 'satelliteLabels'
    const makePane = (name: string, z: string) => {
      let p = map.getPane(name)
      if (!p) {
        p = map.createPane(name)
        p.style.zIndex = z
        p.classList.add('leaflet-zoom-hide')
      }
      return p
    }
    // above base tiles (200), below overlays (400); the labels need a pane of
    // their own because MapLibre's canvas is transform-positioned, which traps
    // it in its own stacking context underneath the imagery tiles.
    const pane = makePane(paneName, '250')
    const labelPane = makePane(labelPaneName, '251')

    let svg: SVGSVGElement | null = null
    let path: SVGPathElement | null = null
    if (!SUPPORTS_CSS_PATH) {
      const clipId = `sat-clip-${satClipSeq++}`
      const svgNS = 'http://www.w3.org/2000/svg'
      svg = document.createElementNS(svgNS, 'svg')
      svg.setAttribute('width', '0')
      svg.setAttribute('height', '0')
      svg.style.position = 'absolute'
      const clip = document.createElementNS(svgNS, 'clipPath')
      clip.setAttribute('id', clipId)
      clip.setAttribute('clipPathUnits', 'userSpaceOnUse')
      path = document.createElementNS(svgNS, 'path')
      path.setAttribute('clip-rule', 'evenodd')
      clip.appendChild(path)
      const defs = document.createElementNS(svgNS, 'defs')
      defs.appendChild(clip)
      svg.appendChild(defs)
      map.getContainer().appendChild(svg)
      pane.style.clipPath = `url(#${clipId})`
      labelPane.style.clipPath = `url(#${clipId})`
    }

    const layer = new (SatelliteTileLayer as SatelliteTileLayerCtor)(
      SATELLITE_URL,
      {
        attribution: 'Imagery &copy; Esri, Maxar, Earthstar Geographics',
        bounds: PLAY_BOUNDS,
        maxZoom: 20,
        pane: paneName,
      },
    )
    layer.addTo(map)

    // Names over the imagery, clipped like it so they stop at the play-area
    // edge where the basemap's own labels take over again.
    let labelLayer: L.MaplibreGL | null = null
    let disposed = false
    void fetchSatelliteLabelStyle().then((style) => {
      if (disposed) return
      // the plugin's types omit the Leaflet layer options it also accepts
      const opts: MaplibreGLOptions = {
        style,
        attributionControl: false,
        pane: labelPaneName,
      }
      labelLayer = L.maplibreGL(opts)
      labelLayer.addTo(map)
    })

    const updateClip = () => {
      let d = ''
      for (const ring of PLAY_RINGS) {
        for (let i = 0; i < ring.length; i++) {
          const p = map.latLngToLayerPoint([ring[i][1], ring[i][0]])
          d += `${i === 0 ? 'M' : 'L'}${p.x.toFixed(1)} ${p.y.toFixed(1)}`
        }
        d += 'Z'
      }
      if (path) path.setAttribute('d', d)
      else {
        const clip = `path(evenodd, "${d}")`
        pane.style.clipPath = clip
        labelPane.style.clipPath = clip
      }
    }
    updateClip()
    map.on('viewreset zoomend moveend resize', updateClip)

    return () => {
      disposed = true
      map.off('viewreset zoomend moveend resize', updateClip)
      map.removeLayer(layer)
      if (labelLayer) map.removeLayer(labelLayer)
      pane.style.clipPath = ''
      labelPane.style.clipPath = ''
      svg?.remove()
    }
  }, [map])
  return null
}

const pin = (color: string) =>
  L.divIcon({
    className: 'seeker-pin',
    html: `<div style="background:${color}" class="seeker-pin-dot"></div>`,
    iconSize: [16, 16],
    iconAnchor: [8, 8],
  })

const handleIcon = (color: string, big = false) => {
  const s = big ? 18 : 14
  return L.divIcon({
    className: 'drag-handle',
    html: `<div style="background:${color}" class="drag-handle-dot"></div>`,
    iconSize: [s, s],
    iconAnchor: [s / 2, s / 2],
  })
}

function RadiusEditPopup({
  value,
  onChange,
  onDelete,
}: {
  value: number
  onChange: (v: number) => void
  onDelete: () => void
}) {
  const [custom, setCustom] = useState(!RADAR_OPTIONS.includes(value))
  return (
    <div className="popup">
      <label>
        radius
        <select
          value={custom ? 'custom' : String(value)}
          onChange={(e) => {
            if (e.target.value === 'custom') setCustom(true)
            else {
              setCustom(false)
              onChange(Number(e.target.value))
            }
          }}
        >
          {RADAR_OPTIONS.map((r) => (
            <option key={r} value={r}>{r} mi</option>
          ))}
          <option value="custom">Custom…</option>
        </select>
      </label>
      {custom && (
        <input
          className="popup-input"
          type="number"
          min={0}
          step="any"
          value={value}
          onChange={(e) => onChange(Number(e.target.value))}
        />
      )}
      <button onClick={onDelete}>Delete</button>
    </div>
  )
}

function MeasureEditPopup({ onDelete }: { onDelete: () => void }) {
  return (
    <div className="popup">
      <button onClick={onDelete}>Delete</button>
    </div>
  )
}

const rid = () => Math.random().toString(36).slice(2, 9)

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!,
  )
}

// Reference POI overlay. Drawn imperatively onto a single shared canvas rather
// than as React components: there can be thousands of POIs, so a declarative
// CircleMarker per point would be far too heavy. The POI canvas lives in its own
// pane (z 410) *below* the station pane (z 450). Stations render as SVG (sparse
// hit targets whose pane container is click-through), so a station wins the click
// where it overlaps a POI (its popup opens even with the POI tab open) while a
// POI still takes the click where no station covers it. A POI hidden under a
// station is surfaced by the POI tab's Stations Faded/Hidden toggle. Only mounted
// while the POI tab is open; POIs are only interactive (popups) in select mode.
function PoiLayer({ pois, interactive }: { pois: RenderPoi[]; interactive: boolean }) {
  const map = useMap()
  const groupRef = useRef<L.LayerGroup | null>(null)
  const rendererRef = useRef<L.Canvas | null>(null)

  useEffect(() => {
    const paneName = 'poi'
    let pane = map.getPane(paneName)
    if (!pane) {
      pane = map.createPane(paneName)
      // above the overlay pane (400) the county/transit canvas lives in, below the
      // station pane (450), so POIs stay clickable but a station always wins overlap
      pane.style.zIndex = '410'
    }
    const renderer = L.canvas({ padding: 0.5, pane: paneName })
    const group = L.layerGroup([]).addTo(map)
    rendererRef.current = renderer
    groupRef.current = group
    return () => {
      group.remove()
      renderer.remove()
      groupRef.current = null
      rendererRef.current = null
    }
  }, [map])

  useEffect(() => {
    const group = groupRef.current
    const renderer = rendererRef.current
    if (!group || !renderer) return
    group.clearLayers()
    for (const p of pois) {
      const marker = L.circleMarker([p.lat, p.lon], {
        renderer,
        radius: 4,
        color: '#fff',
        weight: 1,
        fillColor: p.color,
        fillOpacity: 0.9,
        interactive,
        bubblingMouseEvents: false,
      })
      if (interactive) {
        const maps = `https://www.google.com/maps/search/?api=1&query=${p.lat},${p.lon}`
        marker.bindPopup(
          `<div class="popup"><strong>${escapeHtml(p.name)}</strong>` +
            `<div class="muted">${escapeHtml(p.label)}</div>` +
            `<a href="${maps}" target="_blank" rel="noreferrer">Open in Google Maps</a></div>`,
        )
      }
      group.addLayer(marker)
    }
  }, [pois, interactive])

  return null
}

// SVG renderer for the striped uncertainty band (the canvas renderer can't fill
// with a pattern), plus the hatch pattern it references. Click-through pane.
function StripeRenderer({ onChange }: { onChange: (r: L.SVG | null) => void }) {
  const map = useMap()
  useEffect(() => {
    const paneName = 'uncertaintyStripes'
    let pane = map.getPane(paneName)
    if (!pane) {
      pane = map.createPane(paneName)
      pane.style.zIndex = '399' // just under the overlay pane (400) holding the solid fills
      pane.style.pointerEvents = 'none'
    }
    const ns = 'http://www.w3.org/2000/svg'
    const defs = document.createElementNS(ns, 'svg')
    defs.setAttribute('width', '0')
    defs.setAttribute('height', '0')
    defs.setAttribute('aria-hidden', 'true')
    defs.style.position = 'absolute'
    defs.innerHTML =
      `<defs><pattern id="${STRIPE_PATTERN_ID}" patternUnits="userSpaceOnUse" width="7" height="7" patternTransform="rotate(45)">` +
      '<line x1="0" y1="0" x2="0" y2="7" stroke="#cf222e" stroke-width="2" stroke-opacity="0.38"/></pattern></defs>'
    document.body.appendChild(defs)
    const renderer = L.svg({ padding: 0.5, pane: paneName }).addTo(map)
    onChange(renderer)
    return () => {
      renderer.remove()
      defs.remove()
      onChange(null)
    }
  }, [map, onChange])
  return null
}

// Dedicated SVG renderer for the station markers, in a pane above the POI canvas.
// SVG (rather than the map's default canvas) is what lets a click that misses a
// station fall through to the POI layer below: an SVG renderer's pane container is
// click-through and only the individual circle <path>s are hit targets, whereas a
// canvas is one opaque element that would swallow every click in its area.
function StationRenderer({ onChange }: { onChange: (r: L.SVG | null) => void }) {
  const map = useMap()
  useEffect(() => {
    const paneName = 'stations'
    let pane = map.getPane(paneName)
    if (!pane) {
      pane = map.createPane(paneName)
      pane.style.zIndex = '450' // above POI (410)/overlay (400), below markerPane (600)
    }
    const renderer = L.svg({ padding: 0.5, pane: paneName }).addTo(map)
    onChange(renderer)
    return () => {
      renderer.remove()
      onChange(null)
    }
  }, [map, onChange])
  return null
}

// Dedicated SVG renderer for the tappable answer/seeker dots (which question is
// this?), in a pane just above the station pane (450). Placing it above stations
// means an answer dot that lands on top of a station — e.g. the "nearest airport"
// dot sitting on the OAK Airport station — wins the click instead of the station
// swallowing it. It MUST be SVG, not the map's default canvas: the map uses
// preferCanvas, so without an explicit SVG renderer the pin would fall back to a
// canvas that blankets the whole pane and would then swallow every click over the
// map (see StationRenderer). SVG keeps the pane click-through except the pin path.
function AnswerPinRenderer({ onChange }: { onChange: (r: L.SVG | null) => void }) {
  const map = useMap()
  useEffect(() => {
    const paneName = 'answerPin'
    let pane = map.getPane(paneName)
    if (!pane) {
      pane = map.createPane(paneName)
      pane.style.zIndex = '500' // above stations (450), below markerPane (600)
    }
    const renderer = L.svg({ padding: 0.5, pane: paneName }).addTo(map)
    onChange(renderer)
    return () => {
      renderer.remove()
      onChange(null)
    }
  }, [map, onChange])
  return null
}

// Dedicated pane for the transient coord read-out dot + its label. Placed above
// markerPane (600) and tooltipPane (650) — Leaflet auto-stacks marker layers by
// latitude within a shared pane, so a station dot or a measure endpoint/label at
// the same spot could otherwise cover the exact point you clicked to read. Kept
// below popupPane (700).
function CoordPane() {
  const map = useMap()
  useEffect(() => {
    const name = 'coordDot'
    let pane = map.getPane(name)
    if (!pane) {
      pane = map.createPane(name)
      pane.style.zIndex = '690'
    }
    // The dot is a purely visual read-out (no clicks/popup), so the whole pane
    // must be click-through. Otherwise the canvas renderer Leaflet lazily creates
    // for a vector in this pane is one opaque element that blankets the map and,
    // sitting above the station pane (z 450), swallows every station/POI/map click
    // — and it lingers after leaving the coord tool, so clicks stay dead until a
    // page refresh.
    pane.style.pointerEvents = 'none'
  }, [map])
  return null
}

// Your live GPS position: a blue dot with a faint accuracy circle, in its own
// click-through pane above stations. Centers the map on the first fix after
// the locate button is turned on.
const LOCATE_ICON = L.divIcon({
  className: 'locate-dot',
  html: '<span class="locate-dot-halo"></span><span class="locate-dot-core"></span>',
  iconSize: [22, 22],
  iconAnchor: [11, 11],
})

function LocateMe({ fix }: { fix: GpsFix | null }) {
  const map = useMap()
  const centered = useRef(false)
  useEffect(() => {
    const name = 'locateDot'
    let pane = map.getPane(name)
    if (!pane) {
      pane = map.createPane(name)
      pane.style.zIndex = '680'
    }
    pane.style.pointerEvents = 'none'
  }, [map])
  useEffect(() => {
    if (!fix) {
      centered.current = false
      return
    }
    if (centered.current) return
    centered.current = true
    map.setView([fix.p.lat, fix.p.lon], Math.max(map.getZoom(), 15))
  }, [fix, map])
  if (!fix) return null
  const center: [number, number] = [fix.p.lat, fix.p.lon]
  return (
    <>
      <Circle
        center={center}
        radius={fix.accuracyM}
        pane="locateDot"
        interactive={false}
        pathOptions={{ color: '#1a73e8', weight: 1, opacity: 0.4, fillColor: '#1a73e8', fillOpacity: 0.12 }}
      />
      <Marker position={center} icon={LOCATE_ICON} pane="locateDot" interactive={false} keyboard={false} />
    </>
  )
}

// Dims or hides the station pane while the POI tab is open so POI dots stand out.
// 'faded' keeps stations clickable as faint context; 'hidden' also drops their
// hit-testing so only POIs respond. Resets to full opacity otherwise.
function StationView({ mode }: { mode: 'normal' | 'faded' | 'hidden' }) {
  const map = useMap()
  useEffect(() => {
    const pane = map.getPane('stations')
    if (!pane) return
    pane.style.transition = 'opacity 0.2s ease'
    pane.style.opacity = mode === 'faded' ? '0.4' : '1'
    // 'hidden' must use display:none, not pointer-events:none — Leaflet's SVG
    // paths carry `pointer-events: auto` (`.leaflet-interactive`), which overrides
    // a pane-level `pointer-events: none`, so stations would stay clickable.
    // display:none removes the whole subtree from both rendering and hit-testing.
    pane.style.display = mode === 'hidden' ? 'none' : ''
    return () => {
      pane.style.opacity = '1'
      pane.style.display = ''
    }
  }, [map, mode])
  return null
}

// Transit lines drawn into a dedicated pane that fades in once mounted. As a
// vector overlay they paint a beat after the base tiles, so without this they
// "pop" in abruptly on load; the pane starts transparent and CSS-transitions to
// full opacity. Pane sits above the dim mask (overlayPane 400) and below POIs
// (410), matching the previous draw order.
function TransitLines({ dayType }: { dayType: DayType }) {
  const map = useMap()
  const [pane, setPane] = useState<string | null>(null)
  useEffect(() => {
    const name = 'transit'
    let p = map.getPane(name)
    if (!p) {
      p = map.createPane(name)
      p.style.zIndex = '405'
    }
    p.style.transition = 'opacity 0.4s ease-in'
    p.style.opacity = '0'
    setPane(name)
    const id = window.setTimeout(() => {
      const pp = map.getPane(name)
      if (pp) pp.style.opacity = '1'
    }, 60)
    return () => window.clearTimeout(id)
  }, [map])
  if (!pane) return null
  // keyed by day: react-leaflet's GeoJSON doesn't redraw when `data` changes
  return <GeoJSON key={dayType} data={TRANSIT[dayType]} style={transitStyle as never} interactive={false} pane={pane} />
}

export default function MapView({
  remaining,
  eliminated,
  showEliminated,
  satellite,
  starred,
  manualEliminated,
  units,
  onPickLocation,
  onToggleStar,
  onToggleEliminate,
  records,
  preview,
  onClearPreview,
  pickedPoints,
  annotations,
  onAddAnnotation,
  onDeleteAnnotation,
  onUpdateAnnotation,
  onMovePoint,
  onClearAnnotations,
  endgameStation,
  hidingRadiusMi,
  stripes,
  focusTarget,
  poiFocus,
  onStartEndgame,
  onExitEndgame,
  pois,
  stationView,
  dayType,
  readOnly = false,
  reachable,
  viewResetKey,
}: Props) {
  const [tool, setTool] = useState<DrawTool>('select')
  // the toolbar collapses to a single 🧰 button so it barely covers the map while
  // panning / searching / eliminating; tapping it opens the tools, closing it
  // drops back to select (pan) mode
  const [toolbarOpen, setToolbarOpen] = useState(false)
  // live map instance, captured from inside <MapContainer>, so popup action
  // buttons can close their own popup after acting (e.g. entering endgame)
  const mapInstanceRef = useRef<L.Map | null>(null)
  const closePopup = () => mapInstanceRef.current?.closePopup()
  // stations are only clickable in select mode; in draw modes clicks pass
  // through to the map so you can snap a point/endpoint onto a station
  const selectMode = tool === 'select'
  const [radiusMi, setRadiusMi] = useState(1)
  const [compassCustom, setCompassCustom] = useState(false)
  const [color, setColor] = useState(DRAW_COLORS[0])
  // first click of a two-point line / bisector
  const [pending, setPending] = useState<LatLng | null>(null)
  // collapsible "enter coordinates" box for placing points without clicking
  const [showCoordEntry, setShowCoordEntry] = useState(false)
  const [coordText, setCoordText] = useState('')
  // second coordinate field for two-point tools (line / bisector / measure), so
  // both endpoints can be entered at once instead of one-then-the-other
  const [coordTextB, setCoordTextB] = useState('')
  const gps = useGpsFix()
  const [locating, setLocating] = useState(false)
  const live = useGpsWatch(locating)
  const [coordError, setCoordError] = useState(false)
  // coordinate read-out tool: a transient dot + copied coords, no annotation
  const [coordPin, setCoordPin] = useState<LatLng | null>(null)
  const [coordCopied, setCoordCopied] = useState(false)
  // index (into snapPoints) of the existing point the next click would snap onto,
  // enlarged so you can see what you're about to reuse; null when none in range
  const [snapHover, setSnapHover] = useState<number | null>(null)
  // a point that was just snapped onto, briefly enlarged so the snap reads on
  // touch (where there's no hover); cleared after a short pulse
  const [snapPulse, setSnapPulse] = useState<LatLng | null>(null)
  // thermometer A/B/answer labels show for ~5s only for a NEWLY-added thermometer
  // (per record id), then hide — adding a new one must not re-show existing ones.
  // Each id gets its own self-clearing timeout; we deliberately don't bulk-clear
  // timers in a cleanup, since StrictMode's mount/unmount/mount would then drop a
  // timer the seen-guard won't reschedule, leaving labels stuck on.
  const [labelThermoIds, setLabelThermoIds] = useState<string[]>([])
  const seenThermoIds = useRef<Set<string>>(new Set())
  useEffect(() => {
    const activeIds = records
      .filter((r) => r.active && !r.vetoed && r.eliminates && r.kind === 'thermometer')
      .map((r) => r.id)
    const newIds = activeIds.filter((id) => !seenThermoIds.current.has(id))
    if (newIds.length === 0) return
    newIds.forEach((id) => seenThermoIds.current.add(id))
    setLabelThermoIds((cur) => Array.from(new Set([...cur, ...newIds])))
    newIds.forEach((id) => {
      window.setTimeout(() => {
        setLabelThermoIds((cur) => cur.filter((x) => x !== id))
      }, 5000)
    })
  }, [records])
  // Shaded eliminated regions for POI Matching/Measuring, mirroring radar &
  // thermometer. These are expensive (Voronoi cell / union of disks), so memoize
  // per active record; the key changes only when a poi question is added/removed
  // or its answer/location/category changes.
  const poiRegions = useMemo(() => {
    // `desc` (the human question text) is shown in a tap popup so mobile users —
    // who have no hover tooltip — can tell which question an answer dot belongs to.
    type Pin = { lat: number; lon: number; label: string }
    type ShadeRegion = { id: string; region: LatLngMultiPolygon; pin: Pin | null; desc: string }
    const isShaded = (k: string) => POI_SHADED_KINDS.has(k)
    const rs = records.filter(
      (r) => r.active && !r.vetoed && r.eliminates && isShaded(r.kind),
    )
    return rs
      .map((r): ShadeRegion | null => {
        const region = poiEliminatedRegion(r)
        if (!region) return null
        const seeker = { lat: Number(r.params.fromLat), lon: Number(r.params.fromLon) }
        const hasSeeker = Number.isFinite(seeker.lat) && Number.isFinite(seeker.lon)
        let pin: Pin | null = null
        if (r.kind === 'tentacle') {
          // Tentacles are the hider's reveal (their nearest POI), not a question
          // the seeker measured from a location — so the meaningful dot is the
          // hider's answer POI, not an ask-location.
          const cat = String(r.params.poiCat)
          const key = String(r.params.value ?? '')
          const ans = (POI_BY_CATEGORY[cat] ?? []).find((poi) => poiKey(poi) === key)
          if (ans) pin = { lat: ans.lat, lon: ans.lon, label: `hider's nearest ${poiCategoryLabel(cat)}: ${ans.name}` }
        } else if (hasSeeker) {
          // Every seeker-asked question drops its dot at the ask location (where it
          // was measured from), NOT at the answer airport/POI/coastline point. This
          // keeps the dot where the seeker actually stood, and stops two questions
          // about the same POI (e.g. a matching-zoo + a measuring-zoo) from piling
          // their dots on top of that one POI. The answer detail still shows in the
          // tap popup below.
          let label = 'asked from here'
          if (r.kind === 'match-airport' || r.kind === 'measure-airport') {
            label = `your nearest airport: ${nearestAirport(seeker).code}`
          } else if (r.kind === 'match-poi' || r.kind === 'measure-poi') {
            const cat = String(r.params.poiCat)
            const np = nearestPoi(seeker, cat)
            if (np) label = `your nearest ${poiCategoryLabel(cat)}: ${np.name}`
          }
          pin = { lat: seeker.lat, lon: seeker.lon, label }
        }
        return { id: r.id, region, pin, desc: describeRecord(r, units) }
      })
      .filter((x): x is ShadeRegion => x != null)
  }, [
    units,
    records
      .filter((r) =>
        r.kind === 'match-poi' || r.kind === 'measure-poi' || r.kind === 'measure-feature' ||
        r.kind === 'match-airport' || r.kind === 'measure-airport' ||
        r.kind === 'match-admin1' || r.kind === 'match-county' ||
        r.kind === 'match-city' || r.kind === 'measure-zip' || r.kind === 'tentacle' || r.kind === 'tentacle-line' ||
        r.kind === 'measure-railstation',
      )
      .map((r) => `${r.id}:${r.active}:${r.vetoed}:${r.eliminates}:${r.params.poiCat ?? ''}:${r.params.feature ?? ''}:${r.params.value ?? ''}:${r.params.radiusMi ?? ''}:${r.params.fromLat}:${r.params.fromLon}:${r.params.answer}`)
      .join('|'),
  ])

  // In endgame, the board collapses to one station + its hiding zone. Endgame-
  // flagged questions (answered from the hider's real position) sub-divide that
  // zone: each question's eliminated area is clipped to the zone circle and
  // shaded, so the remaining clear area is where the hider can still be. Non-
  // endgame questions are hidden (they were answered at the station centre).
  const endgameRegions = useMemo(() => {
    if (!endgameStation) return []
    const center = { lat: endgameStation.lat, lon: endgameStation.lon }
    return records
      .filter((r) => r.endgame && r.active && !r.vetoed && r.eliminates)
      .map((r) => ({ id: r.id, region: endgameClippedRegion(r, center, hidingRadiusMi) }))
      .filter((x): x is { id: string; region: LatLngMultiPolygon } => x.region != null)
  }, [
    endgameStation,
    hidingRadiusMi,
    records
      .filter((r) => r.endgame && r.active && !r.vetoed && r.eliminates)
      .map((r) => `${r.id}:${r.kind}:${r.params.poiCat ?? ''}:${r.params.feature ?? ''}:${r.params.value ?? ''}:${r.params.lat ?? ''}:${r.params.lon ?? ''}:${r.params.radiusMiles ?? ''}:${r.params.fromLat ?? ''}:${r.params.fromLon ?? ''}:${r.params.toLat ?? ''}:${r.params.toLon ?? ''}:${r.params.answer}`)
      .join('|'),
  ])
  // Stripes mode: per-question solid fills (overlaps darken) and one stripe layer
  // (every question's uncertainty band minus every solid). Map-wide only.
  const stripeShading = useMemo(() => {
    if (!stripes || endgameStation) return null
    const splits = records
      .filter((r) => r.active && !r.vetoed && r.eliminates &&
        (r.kind === 'radar' || r.kind === 'thermometer' || POI_SHADED_KINDS.has(r.kind)))
      .map((r) => shadeSplit(r, recordZoneMi(r, hidingRadiusMi)))
      .filter((x): x is ShadeSplit => x != null)
    return composeShading(splits)
  }, [stripes, endgameStation, hidingRadiusMi, records])
  const [stripeRenderer, setStripeRenderer] = useState<L.SVG | null>(null)
  // measure polylines by id, so the distance label can open the line's edit
  // popup (the label tooltip isn't the popup's source by default)
  const measureLineRefs = useRef<Record<string, L.Polyline>>({})
  // true while a handle is being dragged: suppress snap-hover state updates so the
  // map's mousemove doesn't re-render mid-drag (a re-render resets the dragged
  // marker back to its prop position, fighting/cancelling the drag)
  const draggingRef = useRef(false)
  const setHover = (idx: number | null) => {
    if (!draggingRef.current) setSnapHover(idx)
  }
  // shared SVG renderer for the station markers (see StationRenderer); kept in
  // state so the markers only mount once the renderer/pane exist
  const [stationRenderer, setStationRenderer] = useState<L.SVG | null>(null)
  // separate SVG renderer for the answer/seeker pins, in a pane above the stations
  const [answerPinRenderer, setAnswerPinRenderer] = useState<L.SVG | null>(null)

  function readCoord(p: LatLng) {
    setCoordPin(p)
    const text = `${p.lat.toFixed(6)}, ${p.lon.toFixed(6)}`
    navigator.clipboard?.writeText(text).then(
      () => {
        setCoordCopied(true)
        window.setTimeout(() => setCoordCopied(false), 1200)
      },
      () => setCoordCopied(false),
    )
  }

  function addCoordPoint() {
    const p = parseLatLng(coordText)
    if (!p) {
      setCoordError(true)
      return
    }
    setCoordError(false)
    setCoordText('')
    handleClick(p)
  }

  // two-point tools: place an endpoint from each filled field. With both filled,
  // build the line/bisector/measure directly (A→B); with one filled, fall back to
  // the click flow (sets/uses `pending`) so map-click + typed point still mix.
  function addCoordPair() {
    const a = coordText.trim() ? parseLatLng(coordText) : null
    const b = coordTextB.trim() ? parseLatLng(coordTextB) : null
    if ((coordText.trim() && !a) || (coordTextB.trim() && !b) || (!a && !b)) {
      setCoordError(true)
      return
    }
    setCoordError(false)
    if (a && b) {
      const type = tool === 'bisector' ? 'bisector' : tool === 'measure' ? 'measure' : 'line'
      onAddAnnotation({
        id: rid(),
        type,
        aLat: a.lat,
        aLon: a.lon,
        bLat: b.lat,
        bLon: b.lon,
        color,
      })
      setPending(null)
    } else {
      handleClick((a ?? b) as LatLng)
    }
    setCoordText('')
    setCoordTextB('')
  }

  function handleClick(p: LatLng) {
    if (tool === 'select') {
      onPickLocation(p)
      return
    }
    // if this click reused an existing point, briefly enlarge it so the snap is
    // visible even on touch (no hover); exact-coord match means it was snapped
    const snapped = snapPoints.find((sp) => sp.lat === p.lat && sp.lon === p.lon)
    if (snapped) {
      setSnapPulse(snapped)
      window.setTimeout(() => setSnapPulse((cur) => (cur === snapped ? null : cur)), 450)
    }
    if (tool === 'compass') {
      onAddAnnotation({ id: rid(), type: 'circle', lat: p.lat, lon: p.lon, radiusMiles: radiusMi, color })
      return
    }
    if (tool === 'coord') {
      readCoord(p)
      return
    }
    // line / bisector / measure: collect two points
    if (!pending) {
      setPending(p)
    } else {
      const type = tool === 'bisector' ? 'bisector' : tool === 'measure' ? 'measure' : 'line'
      onAddAnnotation({
        id: rid(),
        type,
        aLat: pending.lat,
        aLon: pending.lon,
        bLat: p.lat,
        bLon: p.lon,
        color,
      })
      setPending(null)
    }
  }

  function selectTool(t: DrawTool) {
    setTool(t)
    setPending(null)
    setCoordPin(null)
    setCoordCopied(false)
    setCoordText('')
    setCoordTextB('')
    setCoordError(false)
  }

  // points already drawn that a new click can snap onto (reuse across tools):
  // compass centers + every line/bisector/measure endpoint, plus the in-progress
  // first point. Only offered while a drawing tool is active.
  const snapPoints: LatLng[] = selectMode
    ? []
    : [
        ...annotations.flatMap((a) =>
          a.type === 'circle'
            ? // with the compass active, a click on a center opens its edit bar
              // rather than snap-adding a concentric ring (use the coordinate
              // box for that), so don't offer circle centers as snap targets
              tool === 'compass'
              ? []
              : [{ lat: a.lat, lon: a.lon }]
            : [
                { lat: a.aLat, lon: a.aLon },
                { lat: a.bLat, lon: a.bLon },
              ],
        ),
        ...(pending ? [pending] : []),
      ]

  // Popup content for a station, shared between the visible dot and (on touch)
  // the invisible larger tap target laid over it.
  const elimPopup = (st: Station) => (
    <Popup>
      <div className="popup">
        <strong>{st.name}</strong>
        <div className="muted">{st.systems.join(' · ')}</div>
        <div className="muted">Eliminated.</div>
        {!readOnly && <div className="popup-actions">
          <button onClick={() => onToggleStar(st.id)}>{starred.has(st.id) ? '★ Unstar' : '☆ Star'}</button>
          {manualEliminated.has(st.id) && (
            <button onClick={() => { onToggleEliminate(st.id); closePopup() }}>↩ Restore</button>
          )}
        </div>}
      </div>
    </Popup>
  )
  const remainPopup = (st: Station, star: boolean) => (
    <Popup>
      <div className="popup">
        <strong>{st.name}</strong>
        {altNames(st).length > 0 && (
          <div className="muted">also: {altNames(st).join(' · ')}</div>
        )}
        <div>{st.systems.join(' · ')}{isMultiSystem(st) ? ' (shared)' : ''}</div>
        {st.lines.length > 0 && <div className="muted">{st.lines.map(fmtLine).join(', ')}</div>}
        <div className="muted">
          {cityAt(st) ?? NO_CITY_LABEL}, {st.county ?? '?'} Co. · {st.nameLength} chars
          {st.elevation != null ? ` · ${formatElevation(st.elevation, units)}` : ''}
        </div>
        {!readOnly && <div className="popup-actions">
          <button onClick={() => onToggleStar(st.id)}>{star ? '★ Unstar' : '☆ Star'}</button>
          <button onClick={() => { onToggleEliminate(st.id); closePopup() }}>✕ Eliminate</button>
          {endgameStation?.id === st.id ? (
            <button onClick={() => { onExitEndgame(); closePopup() }}>↩ Exit endgame</button>
          ) : (
            <button onClick={() => { onStartEndgame(st.id); closePopup() }}>🎯 Endgame here</button>
          )}
        </div>}
      </div>
    </Popup>
  )

  return (
    <>
      {!readOnly && (
      <div className={'draw-toolbar' + (toolbarOpen ? ' open' : '')}>
        <button
          className={'draw-toggle' + (toolbarOpen ? ' on' : '')}
          onClick={() => {
            setToolbarOpen((v) => {
              const next = !v
              if (!next) selectTool('select')
              return next
            })
          }}
          data-tip={toolbarOpen ? 'Close tools' : 'Drawing tools'}
          aria-label="toggle drawing tools"
        >
          🧰
        </button>
        {toolbarOpen && (
        <div className="draw-tools-row">
          <div className="draw-tools">
            {(['select', 'compass', 'line', 'bisector', 'measure', 'coord'] as DrawTool[]).map((t) => (
              <button
                key={t}
                className={tool === t ? 'on' : ''}
                onClick={() => selectTool(t)}
                data-tip={t === 'select' ? 'Select' : t === 'compass' ? 'Compass' : t === 'line' ? 'Line' : t === 'bisector' ? 'Perpendicular bisector' : t === 'measure' ? 'Measure' : 'Coordinates'}
                aria-label={t}
              >
                {t === 'select' ? '✋' : t === 'compass' ? '⊙' : t === 'line' ? '／' : t === 'bisector' ? '⊥' : t === 'measure' ? '📏' : '📍'}
              </button>
            ))}
          </div>
          {/* swatches sit vertically in the empty space next to the tool column
             (only for tools that draw a colored shape) to save vertical room */}
          {tool !== 'select' && tool !== 'coord' && (
            <div className="draw-colors">
              {DRAW_COLORS.map((c) => (
                <button
                  key={c}
                  className={'swatch' + (color === c ? ' on' : '')}
                  style={{ background: c }}
                  onClick={() => setColor(c)}
                  aria-label={`color ${c}`}
                />
              ))}
            </div>
          )}
        </div>
        )}
        {toolbarOpen && tool === 'compass' && (
          <label className="draw-radius">
            radius
            <select
              value={compassCustom ? 'custom' : String(radiusMi)}
              onChange={(e) => {
                if (e.target.value === 'custom') {
                  setCompassCustom(true)
                } else {
                  setCompassCustom(false)
                  setRadiusMi(Number(e.target.value))
                }
              }}
            >
              {RADAR_OPTIONS.map((r) => (
                <option key={r} value={r}>{r} mi</option>
              ))}
              <option value="custom">Custom…</option>
            </select>
            {compassCustom && (
              <input
                type="number"
                min={0}
                step="any"
                className="draw-radius-input"
                value={radiusMi}
                onChange={(e) => setRadiusMi(Number(e.target.value))}
              />
            )}
          </label>
        )}
        {tool === 'coord' && (
          <div className="draw-coord-readout">
            {coordPin ? (
              <>
                <span className="cr-val">{coordPin.lat.toFixed(6)}, {coordPin.lon.toFixed(6)}</span>
                <button
                  className="cr-copy"
                  onClick={() => readCoord(coordPin)}
                >
                  {coordCopied ? 'Copied ✓' : 'Copy'}
                </button>
              </>
            ) : (
              <span className="cr-hint">Click map to copy coords.</span>
            )}
          </div>
        )}
        {tool !== 'select' && tool !== 'coord' && (
          <div className="draw-coords">
            <button
              className="draw-coords-toggle"
              onClick={() => setShowCoordEntry((v) => !v)}
            >
              {showCoordEntry ? '▾' : '▸'} enter coordinates
            </button>
            {showCoordEntry &&
              (tool === 'line' || tool === 'bisector' || tool === 'measure' ? (
                <div className="draw-coords-body two">
                  <input
                    className={'draw-coords-input' + (coordError ? ' err' : '')}
                    placeholder="A: lat, lon"
                    value={coordText}
                    onChange={(e) => {
                      setCoordText(e.target.value)
                      setCoordError(false)
                    }}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') addCoordPair()
                    }}
                  />
                  <input
                    className={'draw-coords-input' + (coordError ? ' err' : '')}
                    placeholder="B: lat, lon"
                    value={coordTextB}
                    onChange={(e) => {
                      setCoordTextB(e.target.value)
                      setCoordError(false)
                    }}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') addCoordPair()
                    }}
                  />
                  <button onClick={addCoordPair}>Add</button>
                </div>
              ) : (
                <div className="draw-coords-body">
                  <input
                    className={'draw-coords-input' + (coordError ? ' err' : '')}
                    placeholder="lat, lon"
                    value={coordText}
                    onChange={(e) => {
                      setCoordText(e.target.value)
                      setCoordError(false)
                    }}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') addCoordPoint()
                    }}
                  />
                  <button onClick={addCoordPoint}>{tool === 'compass' ? 'Draw' : 'Add'}</button>
                </div>
              ))}
            {showCoordEntry && GPS_AVAILABLE && (
              <button
                className="draw-coords-gps"
                disabled={gps.status === 'locating'}
                onClick={() =>
                  gps.locate((p) => {
                    const t = formatGpsFix(p)
                    setCoordError(false)
                    const twoPoint = tool === 'line' || tool === 'bisector' || tool === 'measure'
                    if (twoPoint && coordText.trim()) setCoordTextB(t)
                    else setCoordText(t)
                  })
                }
              >
                {gps.status === 'locating' ? 'Getting location…' : '📍 Use my location'}
              </button>
            )}
            {gps.error && <div className="draw-coords-err">{gps.error}</div>}
            {coordError && <div className="draw-coords-err">Couldn’t read those coordinates.</div>}
          </div>
        )}
        {toolbarOpen && (annotations.length > 0 || pending) && (
          <div className={'draw-actions' + (tool !== 'select' ? ' open' : '')}>
            <button
              className="draw-undo"
              data-tip="Undo"
              aria-label="Undo"
              onClick={() => {
                if (pending) {
                  setPending(null)
                } else if (annotations.length > 0) {
                  onDeleteAnnotation(annotations[annotations.length - 1].id)
                }
              }}
            >
              ↩
            </button>
            {annotations.length > 0 && (
              <button
                className="draw-clear"
                data-tip={`Clear all (${annotations.length})`}
                aria-label={`Clear all (${annotations.length})`}
                onClick={onClearAnnotations}
              >
                🗑️
              </button>
            )}
          </div>
        )}
      </div>
      )}

      {(endgameStation || preview) && (
        <div className="map-banners">
          {endgameStation && (
            <div className="endgame-banner">
              <span>
                <b>Endgame:</b> {endgameStation.name}
              </span>
              {!readOnly && <button onClick={onExitEndgame}>Exit</button>}
            </div>
          )}
          {preview && (
            <div className="endgame-banner preview-banner">
              <span>
                <b>Preview:</b> if “{preview.label}”,{' '}
                {preview.left === 0
                  ? 'impossible'
                  : endgameStation && preview.zoneLeft != null
                    ? `keeps ${zoneLeftLabel(preview.zoneLeft)}`
                    : `${preview.left} left`}
              </span>
              <button onClick={onClearPreview}>Clear</button>
            </div>
          )}
        </div>
      )}

      {GPS_AVAILABLE && (
        <button
          className={'locate-btn' + (locating ? ' on' : '')}
          onClick={() => setLocating((v) => !v)}
          aria-label={locating ? 'Stop showing my location' : 'Show my location'}
          title={locating ? 'Stop showing my location' : 'Show my location'}
        >
          ◎
        </button>
      )}
      {locating && live.error && <div className="locate-err">{live.error}</div>}

      <MapContainer
        center={MAP_CENTER}
        zoom={MAP_ZOOM}
        maxZoom={MAP_MAX_ZOOM}
        className="map"
        preferCanvas
      >
        <BaseLayer />
        {satellite && <SatelliteLayer />}
        <MapRefCapture mapRef={mapInstanceRef} />
        <MapPointerFocus />
        <MapClicks onClick={handleClick} onHover={setHover} snapPoints={snapPoints} />
        <MapFit
          remaining={remaining}
          endgame={endgameStation}
          radiusMi={hidingRadiusMi}
          previewKey={preview ? preview.key : null}
          resetKey={viewResetKey}
        />
        <MapFocus target={focusTarget} radiusMi={hidingRadiusMi} />
        <MapFocusPoi target={poiFocus} />
        <StationRenderer onChange={setStationRenderer} />
        <AnswerPinRenderer onChange={setAnswerPinRenderer} />
        <CoordPane />
        {locating && <LocateMe fix={live.fix} />}
        <StationView mode={stationView} />
        {pois.length > 0 && <PoiLayer pois={pois} interactive={selectMode} />}

        {/* dim everything outside the play area: a world-sized polygon with
            each in-play place punched out as a hole. */}
        <Polygon
          positions={[WORLD_RING, ...PLAY_RINGS_LATLNG]}
          pathOptions={DIM_FILL}
          interactive={false}
        />
        <TransitLines dayType={dayType} />

        {/* endgame: shade the ELIMINATED area outside the hiding zone (same as
            radar/thermometer); the circle outline marks the zone, left clear. */}
        {endgameStation && (() => {
          const zoneRing = circlePolygon(
            { lat: endgameStation.lat, lon: endgameStation.lon },
            hidingRadiusMi,
          ).map((p) => [p.lat, p.lon] as [number, number])
          return (
            <Fragment>
              <Polygon positions={[WORLD_RING, zoneRing]} pathOptions={ELIM_FILL} />
              {/* zone outline from the same ring as the shading hole */}
              <Polygon
                positions={[zoneRing]}
                interactive={false}
                pathOptions={{ color: '#16a34a', weight: 2, fill: false }}
              />
            </Fragment>
          )
        })()}

        {showEliminated &&
          stationRenderer &&
          eliminated.map((st) => {
            // On touch, the visible dot is non-interactive and an invisible
            // larger CircleMarker over it (radius 15) is the real tap target.
            const dot = (interactive: boolean, key: string) => (
              <CircleMarker
                key={key}
                center={[st.lat, st.lon]}
                radius={5}
                interactive={interactive}
                bubblingMouseEvents={false}
                eventHandlers={{ popupopen: (e) => e.popup.setLatLng([st.lat, st.lon]) }}
                renderer={stationRenderer ?? undefined}
                pathOptions={{ color: '#9aa0a6', weight: 1, fillColor: '#9aa0a6', fillOpacity: 0.55 }}
              >
                {interactive && elimPopup(st)}
              </CircleMarker>
            )
            if (!COARSE_POINTER) return dot(selectMode, st.id + (selectMode ? '-s' : '-d'))
            return (
              <Fragment key={st.id + (selectMode ? '-s' : '-d')}>
                {dot(false, st.id + '-v')}
                <CircleMarker
                  center={[st.lat, st.lon]}
                  radius={15}
                  interactive={selectMode}
                  bubblingMouseEvents={false}
                  eventHandlers={{ popupopen: (e) => e.popup.setLatLng([st.lat, st.lon]) }}
                  renderer={stationRenderer ?? undefined}
                  pathOptions={HIT_OPTS}
                >
                  {elimPopup(st)}
                </CircleMarker>
              </Fragment>
            )
          })}

        {stationRenderer &&
          remaining.map((st) => {
          const c = stationColor(st)
          const star = starred.has(st.id)
          const dot = (interactive: boolean, key: string) => (
            <CircleMarker
              key={key}
              center={[st.lat, st.lon]}
              radius={star ? 11 : 6}
              interactive={interactive}
              bubblingMouseEvents={false}
              eventHandlers={{ popupopen: (e) => e.popup.setLatLng([st.lat, st.lon]) }}
              renderer={stationRenderer ?? undefined}
              pathOptions={{
                color: star ? '#b8860b' : c,
                weight: star ? 3 : 1.5,
                fillColor: star ? '#f5b301' : c,
                fillOpacity: 0.9,
              }}
            >
              {interactive && remainPopup(st, star)}
            </CircleMarker>
          )
          if (!COARSE_POINTER) return dot(selectMode, st.id + (selectMode ? '-s' : '-d'))
          return (
            <Fragment key={st.id + (selectMode ? '-s' : '-d')}>
              {dot(false, st.id + '-v')}
              <CircleMarker
                center={[st.lat, st.lon]}
                radius={Math.max((star ? 11 : 6) + 8, 16)}
                interactive={selectMode}
                bubblingMouseEvents={false}
                eventHandlers={{ popupopen: (e) => e.popup.setLatLng([st.lat, st.lon]) }}
                renderer={stationRenderer ?? undefined}
                pathOptions={HIT_OPTS}
              >
                {remainPopup(st, star)}
              </CircleMarker>
            </Fragment>
          )
        })}

        {reachable &&
          stationRenderer &&
          [...remaining, ...(showEliminated ? eliminated : [])]
            .filter((st) => reachable.has(st.id))
            .map((st) => (
              <CircleMarker
                key={`reach-${st.id}`}
                center={[st.lat, st.lon]}
                radius={10}
                interactive={false}
                renderer={stationRenderer ?? undefined}
                pathOptions={REACH_RING}
              />
            ))}

        <StripeRenderer onChange={setStripeRenderer} />
        {/* stripes mode: solid = no station centred here can be the hider's
            (overlapping solids darken); stripes = the hider couldn't have answered
            from here, but a station here can still be theirs. */}
        {stripeShading?.solids.map((region, qi) =>
          region.map((poly, i) => (
            <Polygon key={`solid-${qi}-${i}`} positions={poly} pathOptions={ELIM_FILL} />
          )),
        )}
        {stripeShading && stripeRenderer && stripeShading.stripes.map((poly, i) => (
          <Polygon key={`stripe-${i}`} positions={poly} renderer={stripeRenderer} pathOptions={STRIPE_FILL} />
        ))}

        {/* radar: shade the ELIMINATED area. YES (within X) eliminates outside
            the circle; NO eliminates inside it. The circle outline always shows
            the radius. Suppressed in endgame (only zone-clipped shading shows). */}
        {!endgameStation && records
          .filter((r) => r.active && !r.vetoed && r.eliminates && r.kind === 'radar')
          .map((r) => {
            const center = { lat: Number(r.params.lat), lon: Number(r.params.lon) }
            const radiusMiles = Number(r.params.radiusMiles)
            const ring = circlePolygon(center, radiusMiles).map(
              (p) => [p.lat, p.lon] as [number, number],
            )
            const yes = r.params.answer === 'yes'
            return (
              <Fragment key={r.id}>
                {!stripeShading && (
                  <Polygon
                    positions={yes ? [WORLD_RING, ring] : [ring]}
                    pathOptions={ELIM_FILL}
                  />
                )}
                {/* outline built from the same ring as the shading, so the edge
                    of the shaded area sits exactly on the drawn circle */}
                <Polygon
                  positions={[ring]}
                  interactive={false}
                  pathOptions={{ color: '#3730a3', weight: 1, fill: false }}
                />
                {/* tappable centre dot: radar has no marker otherwise, so on
                    mobile there'd be no way to see which question this is. Gated on
                    the renderer so it mounts into the SVG answerPin pane (not the
                    default canvas), same as the station markers. */}
                {answerPinRenderer && (
                <CircleMarker
                  center={[center.lat, center.lon]}
                  radius={6}
                  renderer={answerPinRenderer}
                  bubblingMouseEvents={false}
                  pathOptions={{ color: '#3730a3', weight: 2, fillColor: '#fff', fillOpacity: 1 }}
                >
                  <Popup>
                    <div className="answer-popup">
                      <strong>{describeRecord(r, units)}</strong>
                      <div className="answer-popup-sub">radar centre</div>
                    </div>
                  </Popup>
                </CircleMarker>
                )}
              </Fragment>
            )
          })}

        {/* thermometer boundary: perpendicular bisector of the from→to segment.
            The hotter half-plane is the side toward `to`. Suppressed in endgame. */}
        {!endgameStation && records
          .filter((r) => r.active && !r.vetoed && r.eliminates && r.kind === 'thermometer')
          .map((r) => {
            const from = { lat: Number(r.params.fromLat), lon: Number(r.params.fromLon) }
            const to = { lat: Number(r.params.toLat), lon: Number(r.params.toLon) }
            const ends = bisectorPolyline(from, to, LINE_LENGTH_MI)
            const hotter = r.params.answer === 'hotter'
            const hotSide = hotter ? to : from
            // mark the hotter (kept) half-plane: a point between the boundary
            // midpoint and the hot endpoint, so it sits clear of the A/B pins
            const mid = { lat: (from.lat + to.lat) / 2, lon: (from.lon + to.lon) / 2 }
            const hotMark = {
              lat: mid.lat + 0.4 * (hotSide.lat - mid.lat),
              lon: mid.lon + 0.4 * (hotSide.lon - mid.lon),
            }
            // shade the colder (eliminated) half-plane: a wide band built from
            // the boundary edge extended far, then pushed toward the cold side.
            const coldSide = hotter ? from : to
            const coldBand = bisectorHalfPlane(from, to, coldSide, 300).map(
              (p) => [p.lat, p.lon] as [number, number],
            )
            return (
              <Fragment key={r.id}>
                {!stripeShading && <Polygon positions={coldBand} pathOptions={ELIM_FILL} />}
                <Polyline
                  positions={ends.map((p) => [p.lat, p.lon]) as [number, number][]}
                  interactive={false}
                  pathOptions={{ color: '#7c3aed', weight: 2.5, dashArray: '6 4' }}
                />
                {/* the A→B move the seeker made, so the kept side is unambiguous */}
                <Polyline
                  positions={[[from.lat, from.lon], [to.lat, to.lon]]}
                  interactive={false}
                  pathOptions={{ color: '#6b7280', weight: 1.5, dashArray: '2 3' }}
                />
                <CircleMarker
                  center={[from.lat, from.lon]}
                  radius={5}
                  interactive={false}
                  pathOptions={{ color: '#1971c2', weight: 2, fillColor: '#fff', fillOpacity: 1 }}
                >
                  {labelThermoIds.includes(r.id) && (
                    <Tooltip permanent direction="top" offset={[0, -6]}>
                      A (start)
                    </Tooltip>
                  )}
                </CircleMarker>
                <CircleMarker
                  center={[to.lat, to.lon]}
                  radius={5}
                  interactive={false}
                  pathOptions={{ color: '#1971c2', weight: 2, fillColor: '#1971c2', fillOpacity: 1 }}
                >
                  {labelThermoIds.includes(r.id) && (
                    <Tooltip permanent direction="top" offset={[0, -6]}>
                      B (end)
                    </Tooltip>
                  )}
                </CircleMarker>
                <CircleMarker
                  center={[hotMark.lat, hotMark.lon]}
                  radius={6}
                  interactive={false}
                  pathOptions={{ color: '#cf222e', weight: 2, fillColor: '#cf222e', fillOpacity: 0.85 }}
                >
                  {labelThermoIds.includes(r.id) && (
                    <Tooltip permanent direction="top" offset={[0, -6]}>
                      {hotter ? 'hotter (kept)' : 'colder → kept'}
                    </Tooltip>
                  )}
                </CircleMarker>
              </Fragment>
            )
          })}

        {/* POI Matching / Measuring: shade the eliminated area (precomputed &
            memoized in `poiRegions`). Matching shades outside/inside the seeker's
            nearest-POI Voronoi cell; Measuring shades the union of your-distance
            circles (or its complement). A pin marks the seeker's nearest place.
            Suppressed in endgame (only zone-clipped shading shows). */}
        {!endgameStation && poiRegions.map((pr) => (
          <Fragment key={pr.id}>
            {!stripeShading && pr.region.map((poly, i) => (
              <Polygon key={i} positions={poly} pathOptions={ELIM_FILL} />
            ))}
            {/* boundary line, like the radar circle outline */}
            <RegionOutline region={pr.region} />
            {pr.pin && answerPinRenderer && (
              <CircleMarker
                center={[pr.pin.lat, pr.pin.lon]}
                radius={6}
                renderer={answerPinRenderer}
                bubblingMouseEvents={false}
                pathOptions={{ color: '#3730a3', weight: 2, fillColor: '#fff', fillOpacity: 1 }}
              >
                {/* tap popup only (no hover tooltip) — tap/click the dot to see
                    which question it is; works the same on desktop and mobile */}
                <Popup>
                  <div className="answer-popup">
                    <strong>{pr.desc}</strong>
                    <div className="answer-popup-sub">{pr.pin.label}</div>
                  </div>
                </Popup>
              </CircleMarker>
            )}
          </Fragment>
        ))}

        {/* Endgame: shade each endgame-flagged question's eliminated area,
            clipped to the hiding zone, so the clear part of the zone is where the
            hider can still be. Drawn over the zone-outside shading. */}
        {endgameRegions.map((er) => (
          <Fragment key={er.id}>
            {er.region.map((poly, i) => (
              <Polygon key={i} positions={poly} pathOptions={ELIM_FILL} />
            ))}
          </Fragment>
        ))}

        {/* endgame: keep each endgame question's boundary line visible (radar
            circle / thermometer bisector) so you can see the edge relative to the
            zone, even though the shading is clipped to the zone. */}
        {endgameStation &&
          records
            .filter((r) => r.endgame && r.active && !r.vetoed && r.eliminates)
            .map((r) => {
              if (r.kind === 'radar') {
                const center = { lat: Number(r.params.lat), lon: Number(r.params.lon) }
                const ring = circlePolygon(center, Number(r.params.radiusMiles)).map(
                  (p) => [p.lat, p.lon] as [number, number],
                )
                return (
                  <Polygon
                    key={r.id + '-outline'}
                    positions={[ring]}
                    interactive={false}
                    pathOptions={{ color: '#3730a3', weight: 1, fill: false }}
                  />
                )
              }
              if (r.kind === 'thermometer') {
                const from = { lat: Number(r.params.fromLat), lon: Number(r.params.fromLon) }
                const to = { lat: Number(r.params.toLat), lon: Number(r.params.toLon) }
                const ends = bisectorPolyline(from, to, LINE_LENGTH_MI)
                return (
                  <Polyline
                    key={r.id + '-outline'}
                    positions={ends.map((p) => [p.lat, p.lon]) as [number, number][]}
                    interactive={false}
                    pathOptions={{ color: '#7c3aed', weight: 2.5, dashArray: '6 4' }}
                  />
                )
              }
              // POI / measure / feature / matching / tentacle / rail-station:
              // outline the full (unclipped) eliminated boundary, like the radar
              // circle stays whole in endgame.
              const region = poiEliminatedRegion(r)
              return region ? <RegionOutline key={r.id + '-outline'} region={region} /> : null
            })}

        {/* manual compass / straightedge annotations */}
        {annotations.map((a) => {
          if (a.type === 'circle') {
            return (
              <Fragment key={a.id}>
                <Circle
                  center={[a.lat, a.lon]}
                  radius={a.radiusMiles * 1609.344}
                  interactive={false}
                  pathOptions={{ color: a.color, weight: 2, fillOpacity: 0.05 }}
                />
                {/* radius spoke: center → east edge, labelled at the spoke midpoint.
                    The label is anchored to a marker at the midpoint (not the
                    polyline) so it re-positions when the radius is edited. Index
                    n/4 of the 128-point ring is bearing 90° (due east). */}
                {(() => {
                  const edge = circlePolygon({ lat: a.lat, lon: a.lon }, a.radiusMiles)[32]
                  const mid = circlePolygon({ lat: a.lat, lon: a.lon }, a.radiusMiles / 2)[32]
                  return (
                    <>
                      <Polyline
                        positions={[
                          [a.lat, a.lon],
                          [edge.lat, edge.lon],
                        ]}
                        interactive={false}
                        pathOptions={{ color: a.color, weight: 1.5, dashArray: '4 4' }}
                      />
                      <CircleMarker
                        center={[mid.lat, mid.lon]}
                        radius={1}
                        interactive={false}
                        pathOptions={{ opacity: 0, fillOpacity: 0 }}
                      >
                        <Tooltip permanent direction="center" className="measure-label">
                          {formatDistance(a.radiusMiles, units)}
                        </Tooltip>
                      </CircleMarker>
                    </>
                  )
                })()}
                <Marker
                  key={`${a.id}-center-${selectMode}-${tool === 'compass'}`}
                  position={[a.lat, a.lon]}
                  draggable={selectMode}
                  interactive={selectMode || tool === 'compass'}
                  icon={handleIcon(a.color, true)}
                  eventHandlers={{
                    // set the no-rerender guard on press, BEFORE any movement: the
                    // map's mousemove (which updates snap-hover state) fires during
                    // the initial drag threshold, and a re-render then would reset
                    // the marker to its prop position and cancel the drag
                    mousedown: () => {
                      draggingRef.current = true
                    },
                    click: (e) => {
                      draggingRef.current = false
                      // select or compass tool: open this circle's edit bar.
                      // other tools: reuse the center as a point for that tool.
                      if (selectMode || tool === 'compass') {
                        const mk = e.target as L.Marker
                        mk.openPopup()
                        return
                      }
                      handleClick({ lat: a.lat, lon: a.lon })
                    },
                    dragend: (e) => {
                      draggingRef.current = false
                      setSnapHover(null)
                      const ll = (e.target as L.Marker).getLatLng()
                      onMovePoint({ lat: a.lat, lon: a.lon }, { lat: ll.lat, lon: ll.lng })
                    },
                  }}
                >
                  {(selectMode || tool === 'compass') && (
                    <Popup>
                      <RadiusEditPopup
                        value={a.radiusMiles}
                        onChange={(v) => onUpdateAnnotation(a.id, { radiusMiles: v })}
                        onDelete={() => onDeleteAnnotation(a.id)}
                      />
                    </Popup>
                  )}
                </Marker>
              </Fragment>
            )
          }
          const endpoints =
            a.type === 'bisector'
              ? bisectorPolyline({ lat: a.aLat, lon: a.aLon }, { lat: a.bLat, lon: a.bLon }, LINE_LENGTH_MI)
              : [
                  { lat: a.aLat, lon: a.aLon },
                  { lat: a.bLat, lon: a.bLon },
                ]
          const miles =
            a.type === 'measure'
              ? haversineMiles({ lat: a.aLat, lon: a.aLon }, { lat: a.bLat, lon: a.bLon })
              : null
          const label =
            a.type === 'bisector'
              ? 'Perpendicular bisector'
              : a.type === 'measure'
                ? formatDistance(miles!, units)
                : 'Straightedge line'
          return (
            <Fragment key={a.id}>
              {a.type === 'bisector' && (
                <Polyline
                  key={`bcon-${a.id}-${a.aLat.toFixed(5)}-${a.aLon.toFixed(5)}-${a.bLat.toFixed(5)}-${a.bLon.toFixed(5)}`}
                  positions={[[a.aLat, a.aLon], [a.bLat, a.bLon]]}
                  interactive={false}
                  pathOptions={{ color: '#6b7280', weight: 1.5, dashArray: '2 4' }}
                >
                  <Tooltip permanent direction="center" className="measure-label">
                    {formatDistance(haversineMiles({ lat: a.aLat, lon: a.aLon }, { lat: a.bLat, lon: a.bLon }), units)}
                  </Tooltip>
                </Polyline>
              )}
              <Polyline
                key={`${a.id}-${a.aLat.toFixed(5)}-${a.aLon.toFixed(5)}-${a.bLat.toFixed(5)}-${a.bLon.toFixed(5)}`}
                ref={(el) => {
                  if (el) measureLineRefs.current[a.id] = el as unknown as L.Polyline
                  else delete measureLineRefs.current[a.id]
                }}
                positions={endpoints.map((p) => [p.lat, p.lon]) as [number, number][]}
                interactive={selectMode && a.type === 'measure'}
                pathOptions={{ color: a.color, weight: 2, dashArray: a.type === 'bisector' ? '6 4' : a.type === 'measure' ? '2 6' : undefined }}
              >
                {a.type === 'measure' && (
                  <Tooltip
                    key={`tip-${selectMode}`}
                    permanent
                    direction="center"
                    className={selectMode ? 'measure-label measure-label-click' : 'measure-label'}
                    interactive={selectMode}
                    eventHandlers={
                      selectMode
                        ? {
                            // clicking the distance label opens the same edit
                            // popup as clicking the line body (deferred a tick so
                            // Leaflet's close-on-click doesn't swallow it)
                            click: () => {
                              const ln = measureLineRefs.current[a.id]
                              if (ln) setTimeout(() => ln.openPopup(), 0)
                            },
                          }
                        : undefined
                    }
                  >
                    {label}
                  </Tooltip>
                )}
                {selectMode && a.type === 'measure' && (
                  <Popup>
                    <MeasureEditPopup onDelete={() => onDeleteAnnotation(a.id)} />
                  </Popup>
                )}
              </Polyline>
              {(['a', 'b'] as const).map((k) => (
                <Marker
                  key={`${a.id}${k}-${selectMode}`}
                  position={[k === 'a' ? a.aLat : a.bLat, k === 'a' ? a.aLon : a.bLon]}
                  draggable={selectMode}
                  interactive={selectMode}
                  icon={handleIcon(a.color)}
                  eventHandlers={{
                    mousedown: () => {
                      draggingRef.current = true
                    },
                    click: (e) => {
                      draggingRef.current = false
                      // in select mode a measure endpoint opens its edit
                      // popup (same as clicking the line body); while a
                      // drawing tool is active the click reuses the point
                      if (selectMode) {
                        if (a.type === 'measure') {
                          const mk = e.target as L.Marker
                          setTimeout(() => mk.openPopup(), 0)
                        }
                        return
                      }
                      handleClick({
                        lat: k === 'a' ? a.aLat : a.bLat,
                        lon: k === 'a' ? a.aLon : a.bLon,
                      })
                    },
                    dragend: (e) => {
                      draggingRef.current = false
                      setSnapHover(null)
                      const ll = (e.target as L.Marker).getLatLng()
                      const old =
                        k === 'a' ? { lat: a.aLat, lon: a.aLon } : { lat: a.bLat, lon: a.bLon }
                      onMovePoint(old, { lat: ll.lat, lon: ll.lng })
                    },
                  }}
                >
                  {selectMode && a.type === 'measure' && (
                    <Popup>
                      <MeasureEditPopup onDelete={() => onDeleteAnnotation(a.id)} />
                    </Popup>
                  )}
                </Marker>
              ))}
            </Fragment>
          )
        })}

        {/* reusable snap targets: existing drawn points, clickable to reuse. the
            one the next click would snap onto (hover) or that was just snapped
            onto (pulse) is enlarged + highlighted so the snap is obvious */}
        {!selectMode &&
          snapPoints.map((sp, i) => {
            const active = i === snapHover || (!!snapPulse && sp.lat === snapPulse.lat && sp.lon === snapPulse.lon)
            return (
              <CircleMarker
                key={`snap-${i}`}
                center={[sp.lat, sp.lon]}
                radius={active ? 11 : 6}
                interactive={false}
                pathOptions={
                  active
                    ? { color, weight: 2, opacity: 1, fillColor: color, fillOpacity: 0.45 }
                    : { color: '#111', weight: 1, opacity: 0.5, fillColor: '#fff', fillOpacity: 0.4 }
                }
              />
            )
          })}

        {/* endpoints clicked for line/bisector are shown via the pending marker */}
        {pending && (
          <CircleMarker
            center={[pending.lat, pending.lon]}
            radius={5}
            pathOptions={{ color, weight: 2, fillColor: '#fff', fillOpacity: 1 }}
          />
        )}

        {pickedPoints.map((pp, i) => (
          <Marker key={i} position={[pp.point.lat, pp.point.lon]} icon={pin(pp.color)}>
            <Popup>{pp.label}</Popup>
          </Marker>
        ))}

        {/* transient coordinate-tool dot: shows the lat/lon, no annotation kept.
            Rendered in the dedicated coordDot pane (z 690) so the dot + label sit
            ABOVE the station dots (station pane z 450), any annotation shape, and
            the marker/tooltip panes (measure endpoints z 600, measure labels
            z 650) — otherwise something covers exactly the point you clicked to
            read. */}
        {tool === 'coord' && coordPin && (
          <CircleMarker
            center={[coordPin.lat, coordPin.lon]}
            radius={5}
            pane="coordDot"
            interactive={false}
            pathOptions={{ color: '#111', weight: 2, fillColor: '#fff', fillOpacity: 1 }}
          >
            <Tooltip permanent direction="top" offset={[0, -6]} pane="coordDot">
              {coordPin.lat.toFixed(6)}, {coordPin.lon.toFixed(6)}
              {coordCopied ? ' ✓' : ''}
            </Tooltip>
          </CircleMarker>
        )}
      </MapContainer>
    </>
  )
}
