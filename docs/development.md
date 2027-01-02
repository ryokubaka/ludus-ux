# Development

```bash
npm install
npm run dev
# http://localhost:3000
```

Local dev does **not** use Compose nginx; unset **`TRUST_PROXY_TLS`** / **`DISABLE_HTTPS`** or set **`DISABLE_HTTPS=false`** so cookies match plain HTTP. The **Docker Compose** stack uses **`DISABLE_HTTPS=true`** + **`TRUST_PROXY_TLS=true`** with nginx on **:443** instead.

## Unit tests

`npm run test:unit` gives every test file its own temporary `DATA_DIR`, so the suite never opens `./data`. In a container, still leave `./data`, `./ssh`, and `.env` out of the mount when LUX runs from the same checkout.

Run the suite through **`bash scripts/ci/unit.sh`** (vitest + eslint + tsc, the same command CI runs). On a host with no Node on PATH, a Windows host, or a Windows `node_modules`, it re-execs in a **glibc** `node:24-trixie-slim` container (`scripts/ci/unit.Dockerfile`) with its own `node_modules` volume, so it does a fresh `npm ci` and never reuses a platform-mismatched install. Force it with `LUX_UNIT_DOCKER=1`, or keep it on this machine's Node with `LUX_UNIT_DOCKER=0`.

Do **not** run vitest inside the Alpine **app** image (`ludus-ux*:latest`, musl) against a host-built `node_modules`: the host's `better-sqlite3` is a glibc binary, so any SQLite-touching test dies with `Error loading shared library ld-linux-x86-64.so.2`. Use `scripts/ci/unit.sh` (which picks a glibc image) or any glibc `node:24-*` image with `git`, `python3`, and `gnupg` present for the lux-host/ssh tests.

## E2E (Playwright)

With the stack up and HTTPS (e.g. `docker compose up`, `https://localhost`), install browsers once: `npx playwright install` (Linux/WSL: `npx playwright install-deps chromium` if the runner errors on missing `.so` libraries).

```bash
# Optional: PLAYWRIGHT_BASE_URL=https://localhost
# If login stops at Ludus API key: E2E_LUDUS_API_KEY='...'
# If Chromium is missing locally: PW_CHANNEL=chrome npm run test:e2e
npm run test:e2e
npm run test:perf
```

`test:perf` runs [`e2e/perf-refresh.spec.ts`](../e2e/perf-refresh.spec.ts) and attaches `perf-metrics.json` for branch-to-branch comparison (`node e2e/scripts/compare-perf.mjs before.json after.json`).

Config file: [`config/playwright.config.ts`](../config/playwright.config.ts).

Authenticated specs need `E2E_ADMIN_USER` and `E2E_ADMIN_PASSWORD` in the environment or in a gitignored `.security-gate.env`; there are no defaults. `E2E_IMPERSONATE_USER` defaults to `testuser`. **Unauthenticated** specs (`e2e/health.spec.ts`, `auth-gate`, `login-ui`, `goad-task-acl`) only need the app reachable. **Authenticated** specs (`navigation`, `logout`, `impersonation`, `goad-instance-tabs`, `goad-instance-deploy`) need valid SSH login and at least one GOAD instance when testing instance tabs; impersonation may need `E2E_LUDUS_API_KEY`. Shared helpers: `e2e/helpers/auth.ts`, `e2e/helpers/goad.ts`. WSL notes: [`playwright.yaml`](playwright.yaml).

## Editing lux-host

`scripts/lux-host/lux-host` is a generated file. Edit the parts in `scripts/lux-host/src/`, then rebuild it:

```bash
bash scripts/lux-host/build.sh
```

The script joins the parts in file name order. It stops on a syntax error, a repeated operation name, or a call to a helper that is not defined. Raise `LUX_HOST_VERSION` in the same change so installed hosts pick up the new script. Commit the parts and the generated file together. CI runs `bash scripts/lux-host/build.sh --check`, which fails when they differ, and then ShellCheck.

## CI

The checks that gate `main` on GitHub and GitLab, and how to run them locally, are in [Security testing](security-testing.md).

Opening a pull request or merge request sets the title to `vX.Y.Z - Feature, feature, and feature` and the description to a **Summary** list taken from that version's section in `CHANGELOG.md`. A branch named `vX.Y.Z` uses `## [X.Y.Z]`. Otherwise the job uses `## Unreleased`, then the newest versioned section. Later pushes refresh the description while it contains `<!-- lux-pr-summary -->`. Delete that comment to keep a hand-edited title and description. GitHub runs `.github/workflows/pr-summary.yml`. GitLab runs the `mr-summary` job, which needs a masked, unprotected CI/CD variable `GITLAB_TOKEN` (project access token, Maintainer role, `api` scope).

The security checklist under that summary is ticked by the `security-checklist` job. A box is checked when the test for that item passed. The live box is checked when that suite passed, or when the pipeline has no live job and no `security-gate/live` result.

Merging to `main` tags `vX.Y.Z` and publishes that changelog section. GitHub uses `.github/workflows/release.yml`. GitLab uses the `publish-release` job and the same `GITLAB_TOKEN`.
