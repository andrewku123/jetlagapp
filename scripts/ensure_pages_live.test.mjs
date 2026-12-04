import { describe, expect, it } from 'vitest'
import { nextStep, PROPAGATION_MS, rebuildCooldownMs } from './ensure_pages_live.mjs'

const T = Date.parse('2026-12-03T15:18:23Z')
const base = { expected: '54ff4ae', live: 'd20f5ff', now: T, lastRebuildAt: T - 10 * 60_000, rebuilds: 0 }

describe('nextStep', () => {
  it('is done once the live version.json has our build', () => {
    expect(nextStep({ ...base, live: '54ff4ae', latest: { status: 'errored' } })).toBe('done')
  })

  it('waits while a build is queued or running', () => {
    expect(nextStep({ ...base, latest: { status: 'building' } })).toBe('wait')
    expect(nextStep({ ...base, latest: { status: 'queued' } })).toBe('wait')
  })

  // 2026-12-03 15:18: the #127 merge's deploy (a7c6116) errored after 4 s and the
  // site kept serving d20f5ff until a manual empty commit.
  it('re-requests the build when the last one errored', () => {
    expect(nextStep({ ...base, latest: { status: 'errored', updated_at: '2026-12-03T15:18:23Z' } })).toBe('rebuild')
  })

  it('spaces rebuild requests out with backoff', () => {
    const latest = { status: 'errored' }
    expect(nextStep({ ...base, latest, lastRebuildAt: T - 30_000 })).toBe('wait')
    expect(nextStep({ ...base, latest, lastRebuildAt: T - 61_000 })).toBe('rebuild')
    expect(nextStep({ ...base, latest, rebuilds: 2, lastRebuildAt: T - 61_000 })).toBe('wait')
    expect(rebuildCooldownMs(2)).toBe(240_000)
    expect(rebuildCooldownMs(9)).toBe(300_000)
  })

  it('gives a finished build time to reach the CDN before rebuilding', () => {
    const latest = { status: 'built', updated_at: new Date(T - 60_000).toISOString() }
    expect(nextStep({ ...base, latest })).toBe('wait')
    const old = { status: 'built', updated_at: new Date(T - PROPAGATION_MS).toISOString() }
    expect(nextStep({ ...base, latest: old })).toBe('rebuild')
  })

  it('counts our own publish push as the first request (no rebuild in the first minute)', () => {
    const stale = { status: 'errored', updated_at: '2026-12-03T14:00:00Z' }
    expect(nextStep({ ...base, latest: stale, lastRebuildAt: T - 5_000 })).toBe('wait')
  })
})
