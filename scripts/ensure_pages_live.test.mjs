import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { ensureLive, nextStep, PROPAGATION_MS, rebuildCooldownMs } from './ensure_pages_live.mjs'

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

// A fake Pages: a gh-pages push or POST /pages/builds queues a build that runs
// for BUILD_MS and then serves its build id, unless `fail` says it errors.
function fakePages({ live, expected, fail, postStatus = 201 }) {
  const BUILD_MS = 60_000
  let t = Date.parse('2026-12-03T15:18:19Z')
  let head = 'a7c6116'
  const builds = []
  const calls = []
  const startBuild = () => {
    const n = builds.length
    builds.push({ commit: head, created: t, errors: fail(n) })
  }
  startBuild() // the build our publish push started
  const view = (b) => {
    const done = t >= b.created + (b.errors ? 4_000 : BUILD_MS)
    const status = !done ? 'building' : b.errors ? 'errored' : 'built'
    return {
      commit: b.commit,
      status,
      updated_at: new Date(done ? b.created + (b.errors ? 4_000 : BUILD_MS) : b.created).toISOString(),
      error: { message: status === 'errored' ? 'Page build failed.' : null },
    }
  }
  const json = (status, body) => ({ ok: status < 300, status, json: async () => body, text: async () => JSON.stringify(body) })
  const fetch = async (url, init = {}) => {
    const method = init.method ?? 'GET'
    const path = url.replace(/^https:\/\/api\.github\.com\/repos\/[^/]+\/[^/]+/, '')
    calls.push(`${method} ${path.replace(/\?.*/, '')}`)
    if (url.includes('version.json')) {
      const lastBuilt = builds.filter((b) => !b.errors && t >= b.created + BUILD_MS).length
      return json(200, { build: lastBuilt ? expected : live })
    }
    if (path === '/pages/builds/latest') return json(200, view(builds[builds.length - 1]))
    if (method === 'POST' && path === '/pages/builds') {
      if (postStatus < 300) startBuild()
      return json(postStatus, {})
    }
    if (path === '/git/ref/heads/gh-pages') return json(200, { object: { sha: head } })
    if (path.startsWith('/git/commits/')) return json(200, { tree: { sha: 'tree1' } })
    if (method === 'POST' && path === '/git/commits') return json(201, { sha: 'e000001' })
    if (method === 'PATCH' && path === '/git/refs/heads/gh-pages') {
      head = JSON.parse(init.body).sha
      startBuild()
      return json(200, {})
    }
    throw new Error(`unexpected ${method} ${url}`)
  }
  const logs = []
  const io = { fetch, now: () => t, sleep: async (ms) => { t += ms }, log: (l) => logs.push(l) }
  return { io, logs, calls, builds }
}

describe('ensureLive', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pages-'))
  const EXPECT_FILE = join(dir, 'version.json')
  writeFileSync(EXPECT_FILE, JSON.stringify({ build: '54ff4ae' }))
  const env = { GITHUB_TOKEN: 't', GITHUB_REPOSITORY: 'andrewku123/jetlagapp', VERSION_URL: 'https://x.github.io/jetlagapp/version.json', EXPECT_FILE, TIMEOUT_MIN: '30' }

  it('replays 2026-12-03 15:18: the deploy build errors, a rebuild request gets the merge live', async () => {
    const pages = fakePages({ live: 'd20f5ff', expected: '54ff4ae', fail: (n) => n === 0 })
    expect(await ensureLive(env, pages.io)).toBe(true)
    expect(pages.calls.filter((c) => c === 'POST /pages/builds')).toHaveLength(1)
    expect(pages.logs.join('\n')).toMatch(/errored \(Page build failed\.\)[\s\S]*requested via POST[\s\S]*live site serves 54ff4ae after 1 rebuild/)
  })

  it('falls back to an empty gh-pages commit when POST /pages/builds is refused', async () => {
    const pages = fakePages({ live: 'd20f5ff', expected: '54ff4ae', fail: (n) => n === 0, postStatus: 403 })
    expect(await ensureLive(env, pages.io)).toBe(true)
    expect(pages.calls).toContain('PATCH /git/refs/heads/gh-pages')
    expect(pages.builds.map((b) => b.commit)).toEqual(['a7c6116', 'e000001'])
  })

  it('keeps retrying with backoff through repeated failures', async () => {
    const pages = fakePages({ live: 'd20f5ff', expected: '54ff4ae', fail: (n) => n < 3 })
    expect(await ensureLive(env, pages.io)).toBe(true)
    expect(pages.builds).toHaveLength(4)
  })

  it('fails the job when the build never goes live', async () => {
    const pages = fakePages({ live: 'd20f5ff', expected: '54ff4ae', fail: () => true })
    expect(await ensureLive({ ...env, TIMEOUT_MIN: '20' }, pages.io)).toBe(false)
    // 1, 2, 4, 5, 5, ... min apart: a handful of requests, not one per poll.
    expect(pages.builds.length).toBeLessThanOrEqual(7)
    expect(pages.logs.at(-1)).toMatch(/::error::Pages still serves d20f5ff/)
  })
})
