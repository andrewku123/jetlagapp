---
name: deploy-hideandseek
description: Build and deploy the Hide & Seek seeker tool as a static site (GitHub Pages by default). Use when asked to publish, deploy, or host the app.
---

# Deploy the app (static site)

It's a Vite + React static SPA — any static host works. GitHub Pages is wired up
out of the box.

## GitHub Pages (default, automatic)

A workflow at `.github/workflows/deploy.yml` runs **lint → test → build** on every
push to `main`/`master` and publishes `dist/` to the `gh-pages` branch (a failing
lint or test blocks the deploy). It sets the Vite `base` to `/<repo-name>/`
automatically via the `BASE` env var. Pages is set to **"Deploy from a branch"**
(`gh-pages`, `/`), so GitHub runs its own Pages build after every gh-pages push.

### Failed Pages builds ("Page build failed.")
Pages builds fail when another gh-pages push lands mid-build (that build is
marked errored the second the next one starts) and, past ~10 builds an hour,
new builds can error within seconds. Nothing retries them, so the live site can
stay on an old build. Both workflows therefore end with
`node scripts/ensure_pages_live.mjs`: it polls the live `version.json` until it
carries the build id from `dist/version.json`, and when the latest build errored
(or finished without our build going live) it re-requests one
(`POST /pages/builds`, falling back to an empty gh-pages commit), backing off
1 → 2 → 4 → 5 min. The job fails if the site isn't serving the build within
`TIMEOUT_MIN` (30 for main, 20 for previews). So a green "Deploy to GitHub
Pages" / "deploy-preview" run means that build is live.
Logic tests: `npx vitest run scripts/ensure_pages_live.test.mjs`.

## PR previews (per-branch)
Pushing a `devin/*` branch with an open PR triggers a **"Deploy PR previews"**
Action (on `pull_request`) that publishes to
`https://<owner>.github.io/<repo>/pr-preview/pr-<N>/`. Each PR has its own
concurrency group (`gh-pages-preview-<branch>`) and main deploys have theirs, so
previews no longer cancel each other or a main deploy. If a run still shows
`completed/cancelled`:
- Confirm its deploy actually finished with the Actions API, e.g.
  `GET /repos/<owner>/<repo>/actions/runs?branch=<branch>` and check the latest
  "Deploy PR previews" run is `completed/success` for your HEAD sha (not
  `cancelled`). If it was cancelled, push an empty/no-op commit or re-push to
  re-trigger.
- GitHub Pages caches aggressively; after a successful deploy a hard refresh
  (Cmd-Shift-R) may still be needed to see the change.

## The base-path detail (important)
`vite.config.ts` uses `base: process.env.BASE ?? '/'`. For a **project page**
(`owner.github.io/repo/`) the base **must** be `/repo/` or assets 404. The
workflow handles this; for manual builds do:
```bash
BASE=/<repo>/ npm run build      # project page
npm run build                    # root domain / user page / custom domain
```

## Manual / other hosts
```bash
npm ci
npm run build         # or BASE=/<repo>/ npm run build for a subpath
# deploy the dist/ folder:
#   Netlify:   netlify deploy --prod --dir=dist     (publish dir = dist, base = /)
#   Cloudflare Pages / Vercel: framework = Vite, output dir = dist, build = npm run build
#   any static server: serve dist/ at the chosen base path
```
For SPA hosts, no rewrite rules are needed (the app has no client-side routes).

## PWA note
The app ships a web manifest (`public/manifest.webmanifest`) + Apple meta tags,
so once served over HTTPS it is installable ("Add to Home Screen") on iOS/Android
and runs full-screen. No service worker is bundled; add `vite-plugin-pwa` if you
want offline caching.

## Verify after deploy
Open the live URL on desktop and a phone: map renders, station markers load, the
weekday/weekend + "≥hourly only" toggles change the count, and the mobile
controls bottom-sheet opens via the floating button.
