import { useCallback, useEffect, useState } from 'react'
import type { LatLng } from '../types'

export type GpsStatus = 'idle' | 'locating' | 'error'

export const GPS_AVAILABLE = typeof navigator !== 'undefined' && 'geolocation' in navigator

function gpsErrorMessage(err: GeolocationPositionError): string {
  if (err.code === err.PERMISSION_DENIED) return 'Location permission denied — allow it in your browser settings.'
  if (err.code === err.TIMEOUT) return 'Timed out getting your location — try again.'
  return 'Couldn’t get your location.'
}

/** One-shot high-accuracy GPS fix for filling a "lat, lon" box. */
export function useGpsFix() {
  const [status, setStatus] = useState<GpsStatus>('idle')
  const [error, setError] = useState<string | null>(null)

  const locate = useCallback((onFix: (p: LatLng, accuracyM: number) => void) => {
    if (!GPS_AVAILABLE) {
      setStatus('error')
      setError('This browser can’t share your location.')
      return
    }
    setStatus('locating')
    setError(null)
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        setStatus('idle')
        onFix({ lat: pos.coords.latitude, lon: pos.coords.longitude }, pos.coords.accuracy)
      },
      (err) => {
        setStatus('error')
        setError(gpsErrorMessage(err))
      },
      { enableHighAccuracy: true, timeout: 20000, maximumAge: 0 },
    )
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
        setFix({ p: { lat: pos.coords.latitude, lon: pos.coords.longitude }, accuracyM: pos.coords.accuracy })
      },
      (err) => setError(gpsErrorMessage(err)),
      { enableHighAccuracy: true, timeout: 20000, maximumAge: 5000 },
    )
    return () => navigator.geolocation.clearWatch(id)
  }, [active])

  return { fix, error }
}
