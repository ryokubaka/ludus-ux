/**
 * PocketBase client — server-side only.
 *
 * Ludus is built on top of PocketBase, so the same host:port that serves the
 * Ludus API (LUDUS_URL) also exposes the PocketBase REST API under /api/ paths
 * (no /api/v2 prefix).
 *
 * Authentication: PocketBase superuser.
 *   email:    root@ludus.internal  (hardcoded by Ludus)
 *   password: the root API key as it was when Ludus first created that superuser
 *
 * The saved ROOT API key (Settings, else LUDUS_ROOT_API_KEY) is the current one. Ludus does not update
 * the superuser password when that key changes, so a valid key can still be
 * rejected here.
 *
 * The auth token is cached in process-memory and refreshed after 23 hours (well
 * within the default 30-day PocketBase admin token lifetime).
 *
 * TLS: same host as Ludus — follows LUDUS_TLS_INSECURE / NODE_EXTRA_CA_CERTS (see tls-insecure-env).
 */

import { getSettings } from "@/lib/settings/settings-store"
import { ludusFetch } from "@/lib/ludus/ludus-fetch"
import { notifyInvalidation } from "@/lib/core/process-invalidation"
import type { RangeObject, UserObject, RangeState } from "@/lib/core/types"
import {
  explainPocketBaseAuthFailure,
  warnPocketBaseAuthFailure,
  type PocketBaseAuthAttempt,
} from "@/lib/core/pocketbase-auth-error"

const PB_EMAIL = "root@ludus.internal"

function ludusHttpsFetch(input: string | URL, init?: RequestInit): Promise<Response> {
  const pending = ludusFetch(input, init)
  // PATCH edits a user role, range owner, or range state directly.
  return init?.method === "PATCH" ? pending.finally(() => notifyInvalidation("ludus-write", "*")) : pending
}

/**
 * Escape a value for PocketBase filter string literals, e.g. field = "VALUE".
 * Unescaped `"` or `\` in rangeID/userID breaks the filter parser → HTTP 400.
 */
function escapePbFilterLiteral(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')
}

// Two endpoints to try: PocketBase >= v0.20 uses _superusers, older uses admins.
const AUTH_ENDPOINTS = [
  "/api/collections/_superusers/auth-with-password",
  "/api/admins/auth-with-password",
]

// ── Token cache ───────────────────────────────────────────────────────────────

interface CachedToken {
  token: string
  expiresAt: number
  fingerprint: string
}

let _token: CachedToken | null = null
let _authInFlight: Promise<string | null> | null = null
let _authInFlightFingerprint: string | null = null

function settingsFingerprint(): string {
  const settings = getSettings()
  const base = (settings.ludusUrl ?? "").trim().replace(/\/$/, "")
  const password = settings.rootApiKey ?? ""
  return `${base}\0${password}`
}

async function authenticate(): Promise<string | null> {
  const settings = getSettings()
  const password = settings.rootApiKey
  const attempts: PocketBaseAuthAttempt[] = []
  if (password) {
    const base = settings.ludusUrl.replace(/\/$/, "")
    for (const endpoint of AUTH_ENDPOINTS) {
      try {
        const res = await ludusHttpsFetch(`${base}${endpoint}`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ identity: PB_EMAIL, password }),
          cache: "no-store",
        })
        if (!res.ok) {
          attempts.push({ endpoint, status: res.status })
          continue
        }
        const data = await res.json() as { token?: string }
        if (data.token) return data.token
        attempts.push({ endpoint, status: res.status, error: "response had no token" })
      } catch (err) {
        const cause = err instanceof Error && err.cause instanceof Error ? err.cause.message : ""
        const message = err instanceof Error ? err.message : String(err)
        attempts.push({ endpoint, error: cause || message })
      }
    }
  }

  warnPocketBaseAuthFailure(explainPocketBaseAuthFailure(attempts, Boolean(password)))
  return null
}

async function getToken(): Promise<string | null> {
  const fingerprint = settingsFingerprint()

  // Bust cached token and filter backoff immediately if URL or credentials changed
  if (_token && _token.fingerprint !== fingerprint) {
    _token = null
    _rangesFilterBrokenUntil = 0
  }

  // Return cached token if still fresh (5 min safety buffer)
  if (_token && Date.now() < _token.expiresAt - 5 * 60_000) {
    return _token.token
  }

  // Deduplicate concurrent auth requests for the same settings fingerprint
  if (_authInFlight && _authInFlightFingerprint === fingerprint) {
    return _authInFlight
  }

  const inFlight = authenticate()
    .then((token) => {
      if (token && settingsFingerprint() === fingerprint) {
        // Refresh after 23 h (default token lifetime is 30 days)
        _token = { token, expiresAt: Date.now() + 23 * 60 * 60_000, fingerprint }
      }
      return token
    })
    .finally(() => {
      if (_authInFlight === inFlight) {
        _authInFlight = null
        _authInFlightFingerprint = null
      }
    })

  _authInFlight = inFlight
  _authInFlightFingerprint = fingerprint
  return inFlight
}

/** Invalidate the cached token (e.g. after a 401). */
export function bustPbTokenCache(): void {
  _token = null
}

/**
 * Execute an authenticated PocketBase request, retrying once on HTTP 401
 * after refreshing the PocketBase auth token.
 */
async function pbAuthedFetch(
  url: string,
  init: RequestInit = {},
  tokenOverride?: string,
): Promise<{ res: Response; token: string } | null> {
  let token = tokenOverride ?? (await getToken())
  if (!token) return null

  const doFetch = (tok: string) => {
    const headers = new Headers(init.headers)
    headers.set("Authorization", `Bearer ${tok}`)
    return ludusHttpsFetch(url, { ...init, headers, cache: "no-store" })
  }

  let res = await doFetch(token)
  if (res.status === 401) {
    bustPbTokenCache()
    const refreshed = await getToken()
    if (!refreshed) return { res, token }
    token = refreshed
    res = await doFetch(token)
    if (res.status === 401) bustPbTokenCache()
  }
  return { res, token }
}

// ── Collection fetcher ────────────────────────────────────────────────────────

class PocketBaseHttpError extends Error {
  readonly status: number
  constructor(collection: string, status: number) {
    super(`PocketBase [${collection}] HTTP ${status}`)
    this.name = "PocketBaseHttpError"
    this.status = status
  }
}

interface PbListResponse<T> {
  items?: T[]
  totalItems?: number
  totalPages?: number
}

const MAX_PB_PAGES = 100

async function fetchAll<T>(
  collection: string,
  token: string,
  extra?: Record<string, string>,
): Promise<T[]> {
  const settings = getSettings()
  const base = settings.ludusUrl.replace(/\/$/, "")
  const items: T[] = []
  let activeToken = token
  let page = 1

  while (page <= MAX_PB_PAGES) {
    const url = new URL(`${base}/api/collections/${collection}/records`)
    url.searchParams.set("perPage", "500")
    url.searchParams.set("page", String(page))
    if (extra) {
      for (const [k, v] of Object.entries(extra)) url.searchParams.set(k, v)
    }

    const fetched = await pbAuthedFetch(url.toString(), {}, activeToken)
    if (!fetched) throw new PocketBaseHttpError(collection, 401)
    activeToken = fetched.token
    const res = fetched.res

    if (!res.ok) {
      throw new PocketBaseHttpError(collection, res.status)
    }

    const body = await res.json() as PbListResponse<T>
    const pageItems = Array.isArray(body.items) ? body.items : []
    if (pageItems.length === 0) break
    items.push(...pageItems)
    if (typeof body.totalItems === "number" && items.length >= body.totalItems) break
    if (typeof body.totalPages === "number" && page >= body.totalPages) break
    page++
  }

  return items
}

// ── Field mappers ─────────────────────────────────────────────────────────────
//
// PocketBase stores fields using the names defined in the collection schema.
// Ludus's Go models use camelCase, so we expect camelCase field names.
// Unknown / renamed fields fall through to sensible defaults.

type Row = Record<string, unknown>

function str(r: Row, ...keys: string[]): string {
  for (const k of keys) {
    if (r[k] != null && r[k] !== "") return String(r[k])
  }
  return ""
}

function num(r: Row, ...keys: string[]): number {
  for (const k of keys) {
    const n = Number(r[k])
    if (!isNaN(n) && r[k] != null) return n
  }
  return 0
}

function bool(r: Row, key: string): boolean {
  return Boolean(r[key])
}

function optionalNum(r: Row, ...keys: string[]): number | undefined {
  for (const k of keys) {
    if (r[k] == null || r[k] === "") continue
    const n = Number(r[k])
    if (!isNaN(n)) return n
  }
  return undefined
}

function optionalBool(r: Row, key: string): boolean | undefined {
  const value = r[key]
  if (value === true || value === false) return value
  if (value === 1 || value === "1" || value === "true") return true
  if (value === 0 || value === "0" || value === "false") return false
  return undefined
}

function mapRange(r: Row): RangeObject {
  // rangeID: Ludus stores the human-readable range slug here.
  // For default ranges it equals the userID; named ranges have a distinct value.
  // PocketBase's auto-generated `id` is our last resort.
  const rangeID = str(r, "rangeID", "id")
  const rangeState = str(r, "rangeState")
  const numberOfVMs = optionalNum(r, "numberOfVMs")
  const testingEnabled = optionalBool(r, "testingEnabled")
  const rangeNumber = optionalNum(r, "rangeNumber")

  // Absent persisted fields stay absent. Filling them with NEVER DEPLOYED, 0,
  // or false made a partial PocketBase row look like a real range record.
  return {
    rangeID,
    name: str(r, "name", "rangeID") || rangeID,
    ...(rangeNumber !== undefined ? { rangeNumber } : {}),
    ...(rangeState ? { rangeState: rangeState as RangeState } : {}),
    lastDeployment: str(r, "lastDeployment") || undefined,
    ...(numberOfVMs !== undefined ? { numberOfVMs } : {}),
    ...(testingEnabled !== undefined ? { testingEnabled } : {}),
    description: str(r, "description") || undefined,
    purpose: str(r, "purpose") || undefined,
    VMs: [], // Live Proxmox VM state is not persisted in PocketBase
    userID: str(r, "userID") || undefined,
    allowedDomains: Array.isArray(r.allowedDomains)
      ? (r.allowedDomains as string[])
      : undefined,
    allowedIPs: Array.isArray(r.allowedIPs)
      ? (r.allowedIPs as string[])
      : undefined,
  } as RangeObject
}

function mapUser(u: Row): UserObject {
  return {
    userID: str(u, "userID", "id"),
    name: str(u, "name") || undefined,
    isAdmin: bool(u, "isAdmin"),
    proxmoxUsername: str(u, "proxmoxUsername") || undefined,
    email: str(u, "email") || undefined,
    defaultRangeID: str(u, "defaultRangeID", "rangeID") || undefined,
    dateCreated: str(u, "dateCreated", "created") || undefined,
    dateLastActive: str(u, "dateLastActive", "lastActivity", "updated") || undefined,
    userNumber: num(u, "userNumber") || undefined,
    portforwardingEnabled:
      u.portforwardingEnabled != null ? bool(u, "portforwardingEnabled") : undefined,
  }
}

// ── Single-range and per-user range status ────────────────────────────────────

/**
 * Fetch a single range's status directly from PocketBase by its rangeID.
 *
 * PocketBase is the authoritative store for testingEnabled and rangeState —
 * the Ludus REST API reads from it and may add a caching layer on top.
 * Querying PocketBase directly avoids those delays, making status checks
 * (especially completion detection for testing-mode ops) much more reliable.
 *
 * Returns null when PocketBase is unavailable or the range isn't found.
 * Callers should fall back to the Ludus API on null.
 */
export async function fetchPbRangeStatus(rangeId: string): Promise<RangeObject | null> {
  try {
    if (!rangeId?.trim()) return null

    const settings = getSettings()
    const base = settings.ludusUrl.replace(/\/$/, "")

    const url = new URL(`${base}/api/collections/ranges/records`)
    url.searchParams.set("filter", `rangeID = "${escapePbFilterLiteral(rangeId.trim())}"`)
    url.searchParams.set("perPage", "1")

    const fetched = await pbAuthedFetch(url.toString())
    if (!fetched || !fetched.res.ok) {
      return null
    }

    const body = await fetched.res.json() as { items?: Row[] }
    const record = body.items?.[0]
    if (!record) return null

    return mapRange(record)
  } catch (err) {
    console.warn("[pocketbase] fetchPbRangeStatus failed:", (err as Error).message)
    return null
  }
}

/**
 * Bulk variant of `fetchPbRangeStatus` for the testing-page selector dots.
 * One OR-filtered query instead of one request per range. Returns a map keyed
 * by `rangeID`; missing IDs are simply absent (caller decides the fallback).
 */
export async function fetchPbRangeStatuses(
  rangeIds: readonly string[],
): Promise<Record<string, RangeObject>> {
  const ids = [...new Set(rangeIds.map((id) => id?.trim()).filter((id): id is string => !!id))]
  if (ids.length === 0) return {}

  try {
    const token = await getToken()
    if (!token) return {}

    let rows: Row[]
    const filter = ids.map((id) => `rangeID = "${escapePbFilterLiteral(id)}"`).join(" || ")
    try {
      rows = await fetchAll<Row>("ranges", token, { filter })
    } catch {
      // Some Ludus/PocketBase builds reject compound filters. One full scan is
      // still cheaper than one request per range.
      const all = await fetchAll<Row>("ranges", token)
      const wanted = new Set(ids)
      rows = all.filter((row) => wanted.has(str(row as Row, "rangeID")))
    }

    const byId: Record<string, RangeObject> = {}
    for (const row of rows) {
      const mapped = mapRange(row)
      if (mapped.rangeID) byId[mapped.rangeID] = mapped
    }
    return byId
  } catch (err) {
    console.warn("[pocketbase] fetchPbRangeStatuses failed:", (err as Error).message)
    return {}
  }
}

/**
 * Tracks a short backoff window when the server-side `userID = "…"` filter
 * returns HTTP 400 on this PocketBase/Ludus deployment. Never permanently
 * latched and never triggered by transient 5xx/network failures.
 */
const RANGES_FILTER_BACKOFF_MS = 5 * 60_000
let _rangesFilterBrokenUntil = 0

/**
 * Fetch all ranges owned by a specific Ludus userID from PocketBase.
 *
 * Used to build the range-selector status dots in the Testing page without
 * depending on the Ludus REST API for per-range testingEnabled state.
 *
 * Returns an empty array when PocketBase is unavailable.
 */
export async function fetchPbUserRanges(userId: string): Promise<RangeObject[]> {
  try {
    if (!userId?.trim()) return []
    const token = await getToken()
    if (!token) return []

    const uid = userId.trim()

    // Do NOT pass PocketBase `sort=` here — some Ludus/PB builds omit `rangeNumber`
    // on the schema index or rename fields, which returns HTTP 400 for the whole
    // list request. Sort client-side after mapRange instead.
    let rows: Row[]
    if (Date.now() >= _rangesFilterBrokenUntil) {
      const filterExpr = `userID = "${escapePbFilterLiteral(uid)}"`
      try {
        rows = await fetchAll<Row>("ranges", token, { filter: filterExpr })
      } catch (firstErr) {
        // Only treat HTTP 400 as an unsupported filter schema; transient 5xx /
        // network errors must not latch fallback mode.
        if (!(firstErr instanceof PocketBaseHttpError && firstErr.status === 400)) {
          throw firstErr
        }
        _rangesFilterBrokenUntil = Date.now() + RANGES_FILTER_BACKOFF_MS
        console.log(
          `[pocketbase] ranges filter returned HTTP 400 — using full-scan fallback for ${Math.round(RANGES_FILTER_BACKOFF_MS / 60_000)}m:`,
          firstErr.message,
        )
        const all = await fetchAll<Row>("ranges", token)
        rows = all.filter((row) => str(row as Row, "userID") === uid)
      }
    } else {
      // Filter recently returned HTTP 400; use full scan until backoff expires.
      const all = await fetchAll<Row>("ranges", token)
      rows = all.filter((row) => str(row as Row, "userID") === uid)
    }

    return rows
      .map(mapRange)
      .filter((r) => !!r.rangeID)
      .sort((a, b) => (a.rangeNumber ?? 0) - (b.rangeNumber ?? 0))
  } catch (err) {
    console.warn("[pocketbase] fetchPbUserRanges failed:", (err as Error).message)
    return []
  }
}

/**
 * Overlay PocketBase state for each range by rangeID (one PB read per range).
 * Use when the list query `userID = "…"` fails but single-record fetch works.
 * Ludus GET /range provides the range list; PB remains source of truth for
 * testingEnabled, rangeState, allowedDomains, etc.
 */
export async function enrichRangesWithPbRecords(ranges: RangeObject[]): Promise<RangeObject[]> {
  const ids = ranges.map((r) => r.rangeID?.trim()).filter((id): id is string => !!id)
  const byId = await fetchPbRangeStatuses(ids)
  const merged = ranges.map((r) => {
    if (!r.rangeID?.trim()) return r
    const pb = byId[r.rangeID.trim()]
    return pb ? { ...r, ...pb, rangeID: r.rangeID } : r
  })
  return merged.sort((a, b) => (a.rangeNumber ?? 0) - (b.rangeNumber ?? 0))
}

// ── Public interface ──────────────────────────────────────────────────────────

export interface PbAdminData {
  ranges: RangeObject[]
  users: UserObject[]
}

/**
 * Updates the `isAdmin` flag for a Ludus user directly in PocketBase.
 *
 * Steps:
 *  1. Authenticate to get a PocketBase bearer token.
 *  2. Query the `users` collection by `userID` to get the PocketBase record ID.
 *  3. PATCH that record with `{ isAdmin: <value> }`.
 *
 * Returns an error string on failure, or null on success.
 */
export async function setPbUserAdmin(
  targetUserID: string,
  isAdmin: boolean,
): Promise<string | null> {
  try {
    const settings = getSettings()
    const base = settings.ludusUrl.replace(/\/$/, "")

    // Find the PocketBase record ID for this Ludus userID
    const searchUrl = new URL(`${base}/api/collections/users/records`)
    searchUrl.searchParams.set("filter", `userID = "${escapePbFilterLiteral(targetUserID)}"`)
    searchUrl.searchParams.set("perPage", "1")

    const searchFetched = await pbAuthedFetch(searchUrl.toString())
    if (!searchFetched) return "PocketBase authentication failed — check the ROOT API key in Settings"
    if (!searchFetched.res.ok) {
      return `PocketBase user lookup failed: HTTP ${searchFetched.res.status}`
    }

    const searchBody = await searchFetched.res.json() as { items?: Array<{ id: string }> }
    const record = searchBody.items?.[0]
    if (!record?.id) return `User "${targetUserID}" not found in PocketBase`

    // Patch the isAdmin field
    const patchFetched = await pbAuthedFetch(
      `${base}/api/collections/users/records/${record.id}`,
      {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ isAdmin }),
      },
      searchFetched.token,
    )
    if (!patchFetched) return "PocketBase authentication failed — check the ROOT API key in Settings"

    if (!patchFetched.res.ok) {
      const errBody = await patchFetched.res.json().catch(() => ({})) as { message?: string }
      return `PocketBase PATCH failed: HTTP ${patchFetched.res.status} ${errBody.message ?? ""}`
    }

    return null // success
  } catch (err) {
    return `PocketBase error: ${(err as Error).message}`
  }
}

/**
 * Transfers ownership of a Ludus range to a new user by updating `userID`
 * directly in PocketBase.  The Ludus REST API has no ownership-transfer
 * endpoint (only a sharing/assign endpoint which grants access rather than
 * changing the owner field).
 *
 * Returns an error string on failure, or null on success.
 */
export async function setPbRangeOwner(
  rangeId: string,
  newOwnerUserId: string,
): Promise<string | null> {
  try {
    const settings = getSettings()
    const base = settings.ludusUrl.replace(/\/$/, "")

    // Find the PocketBase record ID for this Ludus rangeID
    const searchUrl = new URL(`${base}/api/collections/ranges/records`)
    searchUrl.searchParams.set("filter", `rangeID = "${escapePbFilterLiteral(rangeId)}"`)
    searchUrl.searchParams.set("perPage", "1")

    const searchFetched = await pbAuthedFetch(searchUrl.toString())
    if (!searchFetched) return "PocketBase authentication failed — check the ROOT API key in Settings"
    if (!searchFetched.res.ok) {
      return `PocketBase range lookup failed: HTTP ${searchFetched.res.status}`
    }

    const searchBody = await searchFetched.res.json() as { items?: Array<{ id: string }> }
    const record = searchBody.items?.[0]
    if (!record?.id) return `Range "${rangeId}" not found in PocketBase`

    // PATCH the userID field to transfer ownership
    const patchFetched = await pbAuthedFetch(
      `${base}/api/collections/ranges/records/${record.id}`,
      {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ userID: newOwnerUserId }),
      },
      searchFetched.token,
    )
    if (!patchFetched) return "PocketBase authentication failed — check the ROOT API key in Settings"

    if (!patchFetched.res.ok) {
      const errBody = await patchFetched.res.json().catch(() => ({})) as { message?: string }
      return `PocketBase PATCH failed: HTTP ${patchFetched.res.status} ${errBody.message ?? ""}`
    }

    return null // success
  } catch (err) {
    return `PocketBase error: ${(err as Error).message}`
  }
}

/**
 * Forces a Ludus range's `rangeState` field directly in PocketBase.
 *
 * Last-resort reconciliation path for the unified abort flow: when Ludus's
 * `/range/abort` returned 2xx (or 5xx) but the deploy goroutine already exited
 * without flipping `rangeState` away from `DEPLOYING`/`WAITING`, LUX used to
 * leave the user to edit the record by hand in the PB admin UI. This helper
 * lets `/api/range/abort` do that write on their behalf.
 *
 * Returns an error string on failure, or null on success.
 */
export async function setPbRangeState(
  rangeId: string,
  state: RangeState,
): Promise<string | null> {
  try {
    const settings = getSettings()
    const base = settings.ludusUrl.replace(/\/$/, "")

    // Find the PocketBase record ID for this Ludus rangeID
    const searchUrl = new URL(`${base}/api/collections/ranges/records`)
    searchUrl.searchParams.set("filter", `rangeID = "${escapePbFilterLiteral(rangeId)}"`)
    searchUrl.searchParams.set("perPage", "1")

    const searchFetched = await pbAuthedFetch(searchUrl.toString())
    if (!searchFetched) return "PocketBase authentication failed — check the ROOT API key in Settings"
    if (!searchFetched.res.ok) {
      return `PocketBase range lookup failed: HTTP ${searchFetched.res.status}`
    }

    const searchBody = await searchFetched.res.json() as { items?: Array<{ id: string }> }
    const record = searchBody.items?.[0]
    if (!record?.id) return `Range "${rangeId}" not found in PocketBase`

    const patchFetched = await pbAuthedFetch(
      `${base}/api/collections/ranges/records/${record.id}`,
      {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ rangeState: state }),
      },
      searchFetched.token,
    )
    if (!patchFetched) return "PocketBase authentication failed — check the ROOT API key in Settings"

    if (!patchFetched.res.ok) {
      const errBody = await patchFetched.res.json().catch(() => ({})) as { message?: string }
      return `PocketBase PATCH failed: HTTP ${patchFetched.res.status} ${errBody.message ?? ""}`
    }

    return null // success
  } catch (err) {
    return `PocketBase error: ${(err as Error).message}`
  }
}

/**
 * Forces a Ludus range's `testingEnabled` flag directly in PocketBase.
 *
 * Last-resort when Ludus testing Ansible finished but PocketBase never flipped
 * (known Ludus/PB sync bug). Same pattern as `setPbRangeState`.
 */
export async function setPbTestingEnabled(
  rangeId: string,
  enabled: boolean,
): Promise<string | null> {
  try {
    const settings = getSettings()
    const base = settings.ludusUrl.replace(/\/$/, "")

    const searchUrl = new URL(`${base}/api/collections/ranges/records`)
    searchUrl.searchParams.set("filter", `rangeID = "${escapePbFilterLiteral(rangeId)}"`)
    searchUrl.searchParams.set("perPage", "1")

    const searchFetched = await pbAuthedFetch(searchUrl.toString())
    if (!searchFetched) return "PocketBase authentication failed — check the ROOT API key in Settings"
    if (!searchFetched.res.ok) {
      return `PocketBase range lookup failed: HTTP ${searchFetched.res.status}`
    }

    const searchBody = await searchFetched.res.json() as { items?: Array<{ id: string }> }
    const record = searchBody.items?.[0]
    if (!record?.id) return `Range "${rangeId}" not found in PocketBase`

    const patchFetched = await pbAuthedFetch(
      `${base}/api/collections/ranges/records/${record.id}`,
      {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ testingEnabled: enabled }),
      },
      searchFetched.token,
    )
    if (!patchFetched) return "PocketBase authentication failed — check the ROOT API key in Settings"

    if (!patchFetched.res.ok) {
      const errBody = await patchFetched.res.json().catch(() => ({})) as { message?: string }
      return `PocketBase PATCH failed: HTTP ${patchFetched.res.status} ${errBody.message ?? ""}`
    }

    return null
  } catch (err) {
    return `PocketBase error: ${(err as Error).message}`
  }
}

/** Whether a `logs` row points at this Ludus user (relation id or userID string). */
function logRowReferencesUser(row: Row, pbUserRecordId: string, ludusUserID: string): boolean {
  const rel = row.user ?? row.owner
  if (typeof rel === "string") return rel === pbUserRecordId
  if (rel && typeof rel === "object" && "id" in rel)
    return String((rel as { id: unknown }).id) === pbUserRecordId
  if (str(row, "userID") === ludusUserID) return true
  return false
}

async function fetchPbUserRecordId(token: string, ludusUserID: string): Promise<{ id: string; token: string } | null> {
  const settings = getSettings()
  const base = settings.ludusUrl.replace(/\/$/, "")
  const searchUrl = new URL(`${base}/api/collections/users/records`)
  searchUrl.searchParams.set("filter", `userID = "${escapePbFilterLiteral(ludusUserID)}"`)
  searchUrl.searchParams.set("perPage", "1")
  const fetched = await pbAuthedFetch(searchUrl.toString(), {}, token)
  if (!fetched || !fetched.res.ok) return null
  const searchBody = await fetched.res.json() as { items?: Array<{ id: string }> }
  const id = searchBody.items?.[0]?.id
  return id ? { id, token: fetched.token } : null
}

export interface DeletePbLogsResult {
  deleted: number
  /** Set when purge failed badly — caller should abort user deletion. */
  error: string | null
}

/**
 * Deletes PocketBase `logs` rows that reference this Ludus user so Ludus can delete
 * the `users` record (Deploy / range log history introduced a required relation).
 *
 * Best-effort when LUDUS_ROOT_API_KEY is unset or the `logs` collection is missing.
 */
export async function deletePbLogsForLudusUser(ludusUserID: string): Promise<DeletePbLogsResult> {
  const uid = ludusUserID.trim()
  if (!uid) return { deleted: 0, error: null }

  try {
    let token = await getToken()
    if (!token) return { deleted: 0, error: null }

    const userRecord = await fetchPbUserRecordId(token, uid)
    if (!userRecord) return { deleted: 0, error: null }
    const pbUserId = userRecord.id
    token = userRecord.token

    const settings = getSettings()
    const base = settings.ludusUrl.replace(/\/$/, "")

    let rows: Row[] = []
    try {
      rows = await fetchAll<Row>("logs", token, {
        filter: `user = "${escapePbFilterLiteral(pbUserId)}"`,
      })
    } catch {
      rows = []
    }

    if (rows.length === 0) {
      try {
        const all = await fetchAll<Row>("logs", token)
        rows = all.filter((row) => logRowReferencesUser(row, pbUserId, uid))
      } catch (err) {
        const msg = (err as Error).message
        if (/HTTP 404/.test(msg)) return { deleted: 0, error: null }
        console.warn("[pocketbase] deletePbLogsForLudusUser list failed:", msg)
        return { deleted: 0, error: null }
      }
    }

    let deleted = 0
    for (const row of rows) {
      const id = row.id != null ? String(row.id) : ""
      if (!id) continue
      const fetched = await pbAuthedFetch(
        `${base}/api/collections/logs/records/${encodeURIComponent(id)}`,
        { method: "DELETE" },
        token,
      )
      if (!fetched) {
        return { deleted, error: `Failed to delete logs/${id}: PocketBase authentication failed` }
      }
      token = fetched.token
      if (fetched.res.ok || fetched.res.status === 404) {
        deleted++
        continue
      }
      const errBody = await fetched.res.json().catch(() => ({})) as { message?: string }
      return {
        deleted,
        error: `Failed to delete logs/${id}: HTTP ${fetched.res.status} ${errBody.message ?? ""}`,
      }
    }

    return { deleted, error: null }
  } catch (err) {
    console.warn("[pocketbase] deletePbLogsForLudusUser:", (err as Error).message)
    return { deleted: 0, error: (err as Error).message }
  }
}

/**
 * Fetches all ranges + users from PocketBase in two parallel requests.
 *
 * Returns null when:
 *  - LUDUS_ROOT_API_KEY is not configured
 *  - Authentication fails (wrong key or PocketBase unreachable)
 *  - Any collection query fails
 *
 * Callers should fall back to the Ludus API on null.
 */
export async function fetchPbAdminData(): Promise<PbAdminData | null> {
  try {
    const token = await getToken()
    if (!token) return null

    const [pbRanges, pbUsers] = await Promise.all([
      fetchAll<Row>("ranges", token),
      fetchAll<Row>("users", token),
    ])

    const ranges = pbRanges
      .map(mapRange)
      .filter((r) => r.rangeID) // discard unmappable records
      .sort((a, b) => (a.rangeNumber ?? 0) - (b.rangeNumber ?? 0))

    const users = pbUsers
      .map(mapUser)
      .filter((u) => u.userID)

    return { ranges, users }
  } catch (err) {
    console.warn("[pocketbase] fetchPbAdminData failed:", (err as Error).message)
    return null
  }
}
