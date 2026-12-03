import { useCallback, useEffect, useState } from 'react'
import type { LatLng } from '../types'

export type GpsStatus = 'idle' | 'locating' | 'error'

export const GPS_AVAILABLE = typeof navigator !== 'undefined' && 'geolocation' in navigator

const GPS_TIMEOUT_MS = 20000
const LIVE_FIX_MAX_AGE_MS = 30000
const ONE_SHOT_HIGH_MS = 10000
const ONE_SHOT_COARSE_MS = 15000

// Latest fix from the map's live locate-me watch, so "Use my location" can reuse
// it instead of waiting on a second request while the watch is running.
let liveFix: (GpsFix & { at: number }) | null = null

function gpsErrorMessage(err: GeolocationPositionError): string {
  if (err.code === err.PERMISSION_DENIED) return 'Location permission denied — allow it in your browser settings.'
  if (err.code === err.TIMEOUT) return 'Timed out getting your location — try again.'
  return 'Couldn’t get your location.'
}

/** One GPS fix for filling a "lat, lon" box (high accuracy, coarse fallback). */
export function useGpsFix() {
  const [status, setStatus] = useState<GpsStatus>('idle')
  const [error, setError] = useState<string | null>(null)

  const locate = useCallback((onFix: (p: LatLng, accuracyM: number) => void) => {
    if (!GPS_AVAILABLE) {
      setStatus('error')
      setError('This browser can’t share your location.')
      return
    }
    if (liveFix && Date.now() - liveFix.at < LIVE_FIX_MAX_AGE_MS) {
      setStatus('idle')
      setError(null)
      onFix(liveFix.p, liveFix.accuracyM)
      return
    }
    setStatus('locating')
    setError(null)
    // Take the first reading from a watch rather than getCurrentPosition: some
    // desktop browsers never answer a one-shot request but do feed a watch. If a
    // high-accuracy reading doesn't arrive, fall back to a coarse, recent one.
    let watchId: number | null = null
    let finished = false
    const stopWatch = () => {
      if (watchId !== null) navigator.geolocation.clearWatch(watchId)
      watchId = null
    }
    const finish = (fn: () => void) => {
      if (finished) return
      finished = true
      clearTimeout(guard)
      stopWatch()
      fn()
    }
    const guard = setTimeout(
      () => finish(() => {
        setStatus('error')
        setError('Timed out getting your location — try again.')
      }),
      ONE_SHOT_HIGH_MS + ONE_SHOT_COARSE_MS + 2000,
    )
    const attempt = (highAccuracy: boolean) => {
      watchId = navigator.geolocation.watchPosition(
        (pos) =>
          finish(() => {
            setStatus('idle')
            onFix({ lat: pos.coords.latitude, lon: pos.coords.longitude }, pos.coords.accuracy)
          }),
        (err) => {
          if (highAccuracy && err.code !== err.PERMISSION_DENIED) {
            stopWatch()
            attempt(false)
            return
          }
          finish(() => {
            setStatus('error')
            setError(gpsErrorMessage(err))
          })
        },
        highAccuracy
          ? { enableHighAccuracy: true, timeout: ONE_SHOT_HIGH_MS, maximumAge: 10000 }
          : { enableHighAccuracy: false, timeout: ONE_SHOT_COARSE_MS, maximumAge: 60000 },
      )
    }
    attempt(true)
  }, [])

  return { status, error, locate }
}

export function formatGpsFix(p: LatLng): string {
  return `${p.lat.toFixed(6)}, ${p.lon.toFixed(6)}`
}

export interface GpsFix {
  p: LatLng
  accuracyM: number
}

/** Live GPS position while `active`; stops watching when it turns off. */
export function useGpsWatch(active: boolean) {
  const [fix, setFix] = useState<GpsFix | null>(null)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    if (!active) {
      setFix(null)
      return
    }
    if (!GPS_AVAILABLE) {
      setError('This browser can’t share your location.')
      return
    }
    setError(null)
    const id = navigator.geolocation.watchPosition(
      (pos) => {
        setError(null)
        const next = { p: { lat: pos.coords.latitude, lon: pos.coords.longitude }, accuracyM: pos.coords.accuracy }
        liveFix = { ...next, at: Date.now() }
        setFix(next)
      },
      (err) => setError(gpsErrorMessage(err)),
      { enableHighAccuracy: true, timeout: GPS_TIMEOUT_MS, maximumAge: 5000 },
    )
    return () => {
      navigator.geolocation.clearWatch(id)
      liveFix = null
    }
  }, [active])

  return { fix, error }
}
