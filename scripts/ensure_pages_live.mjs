// Waits until GitHub Pages serves the build we just pushed to gh-pages, and
// re-requests the Pages build when it fails.
//
// Pages builds the gh-pages branch itself (legacy "deploy from a branch"). A
// push that lands while a build is running marks that build errored, and once
// the repo passes ~10 builds an hour further builds can error within seconds.
// If the last build of a burst errors, nothing retries it and the site stays
// on an older build. So after publishing we poll the live version.json until
// it carries our build id, asking for a fresh build whenever the latest one
// errored (or finished without our build going live).
//
// Env: GITHUB_TOKEN (contents: write, pages: write), GITHUB_REPOSITORY,
//      VERSION_URL (live version.json), EXPECT_FILE (our dist/version.json),
//      TIMEOUT_MIN (default 30).
import { readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'

export const POLL_MS = 15_000
// Spacing between rebuild requests: builds started too close together fail
// fast, so back off 1, 2, 4, then 5 min.
export const rebuildCooldownMs = (rebuilds) => Math.min(60_000 * 2 ** rebuilds, 300_000)
// A finished build can take a couple of minutes to reach the CDN.
export const PROPAGATION_MS = 180_000

// latest: GET /pages/builds/latest ({status, updated_at}); live: build id now
// served (null if unreachable). Returns 'done' | 'wait' | 'rebuild'.
export function nextStep({ live, expected, latest, now, lastRebuildAt, rebuilds }) {
  if (live === expected) return 'done'
  const status = latest?.status
  if (status === 'queued' || status === 'building') return 'wait'
  if (now - lastRebuildAt < rebuildCooldownMs(rebuilds)) return 'wait'
  if (status === 'errored') return 'rebuild'
  if (status === 'built') {
    const finished = Date.parse(latest.updated_at)
    return now - Math.max(finished, lastRebuildAt) >= PROPAGATION_MS ? 'rebuild' : 'wait'
  }
  return 'wait'
}

// Resolves true once the build is live, false on timeout. `io` is swapped out in tests.
export async function ensureLive(env, io = { fetch, now: Date.now, sleep: (ms) => new Promise((r) => setTimeout(r, ms)), log: console.log }) {
  const { fetch, now: clock, sleep, log } = io
  const { GITHUB_TOKEN: token, GITHUB_REPOSITORY: repo, VERSION_URL: versionUrl } = env
  const expected = JSON.parse(readFileSync(env.EXPECT_FILE ?? 'dist/version.json', 'utf8')).build
  const deadline = clock() + Number(env.TIMEOUT_MIN ?? 30) * 60_000
  const api = async (method, path, body) => {
    const res = await fetch(`https://api.github.com/repos/${repo}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        accept: 'application/vnd.github+json',
        'x-github-api-version': '2022-11-28',
      },
      body: body && JSON.stringify(body),
    })
    const text = await res.text()
    return { ok: res.ok, status: res.status, data: text ? JSON.parse(text) : null }
  }
  const liveBuild = async () => {
    try {
      const res = await fetch(`${versionUrl}?t=${clock()}`, { cache: 'no-store' })
      return res.ok ? (await res.json()).build : null
    } catch {
      return null
    }
  }
  // Prefer the Pages API; fall back to an empty gh-pages commit, which also
  // starts a build (and is what fixed the site by hand before).
  const requestBuild = async () => {
    const req = await api('POST', '/pages/builds')
    if (req.ok) return 'requested via POST /pages/builds'
    const ref = await api('GET', '/git/ref/heads/gh-pages')
    const head = ref.data.object.sha
    const commit = await api('GET', `/git/commits/${head}`)
    const empty = await api('POST', '/git/commits', {
      message: 'Rebuild Pages after failed build',
      tree: commit.data.tree.sha,
      parents: [head],
    })
    const moved = await api('PATCH', '/git/refs/heads/gh-pages', { sha: empty.data.sha, force: false })
    // A rejected fast-forward means someone else just pushed, which starts a build too.
    return moved.ok
      ? `POST /pages/builds -> ${req.status}; pushed empty gh-pages commit ${empty.data.sha.slice(0, 7)}`
      : `POST /pages/builds -> ${req.status}; gh-pages moved under us (${moved.status}), its push starts a build`
  }

  log(`waiting for ${versionUrl} to serve build ${expected}`)
  let rebuilds = 0
  // Our publish push already started a build, so treat it as the first request.
  let lastRebuildAt = clock()
  let lastLine = ''
  for (;;) {
    const live = await liveBuild()
    const latest = (await api('GET', '/pages/builds/latest')).data
    const now = clock()
    const step = nextStep({ live, expected, latest, now, lastRebuildAt, rebuilds })
    const line = `live=${live} latest build ${latest?.commit?.slice(0, 7)} ${latest?.status}` +
      (latest?.error?.message ? ` (${latest.error.message})` : '')
    if (line !== lastLine) log(line)
    lastLine = line
    if (step === 'done') {
      log(`live site serves ${expected}` + (rebuilds ? ` after ${rebuilds} rebuild request(s)` : ''))
      return true
    }
    if (now > deadline) {
      log(`::error::Pages still serves ${live}, not ${expected}, after ${rebuilds} rebuild request(s)`)
      return false
    }
    if (step === 'rebuild') {
      log(`::warning::Pages build ${latest?.status} without serving ${expected}; ${await requestBuild()}`)
      rebuilds++
      lastRebuildAt = clock()
    }
    await sleep(POLL_MS)
  }
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (!(await ensureLive(process.env))) process.exit(1)
}
