import { NextRequest, NextResponse } from "next/server"
import { resolveAdminImpersonationFromRequest } from "@/lib/admin/admin-impersonation-request"
import { ludusRequest } from "@/lib/ludus/ludus-client"
import { getProxyLudusTimeoutMs } from "@/lib/lux/proxy-ludus-timeout"
import { resolveSession } from "@/lib/session/session"
import { liveSessionIsAdmin, refreshRevokedAdminCookie } from "@/lib/session/session-admin-check"
import {
  effectiveUsernameFromRequest,
  logLuxUserAction,
  ludusProxyEvent,
} from "@/lib/lux/lux-api-audit"
import { revalidateAfterLudusProxyMutation } from "@/lib/ludus/ludus-proxy-cache-invalidate"
import {
  ensureAnsibleHomeLayoutAsRoot,
  resolveSessionLinuxUser,
} from "@/lib/ansible/ansible-home-repair"
import { formatAnsibleHomeRepairLogLine } from "@/lib/ludus/ludus-ansible-preflight"
import { shouldRepairAnsibleHomeAfterProxyMutation } from "@/lib/ludus/ludus-proxy-ansible-repair"
import { normalizeLudusProxyPath } from "@/lib/ludus/ludus-blueprint-proxy-path"
import { getSettings } from "@/lib/settings/settings-store"
import {
  assertRouterTemplateReady,
} from "@/lib/ludus/ludus-router-template-assert"
import {
  routerTemplateBlockMessage,
} from "@/lib/ludus/ludus-router-template"
import { ensureRangeDeployHostPatches } from "@/lib/range/range-deploy-host-patches"
import { hotcloneGuardForLudusProxy } from "@/lib/hotclone/guard"
import { resolveExerciseActor } from "@/lib/exercise/actor"
import {
  exerciseGuardForLudusProxy,
  filterExerciseAccessibleRanges,
  filterExerciseRangePayload,
} from "@/lib/exercise/guard"
import { serverTimingHeader } from "@/lib/lux/server-timing"
import {
  mergePartialRangePayloads,
  shouldRetryPartialRangeVms,
} from "@/lib/ludus/ludus-range-partial-retry"
import {
  ensureHubModeForPowerOn,
  lookupRangeNumber,
  releaseRangeVnet,
} from "@/lib/sdn/range-vnet-control"

const MUTATING_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"])

function decodeSegmentTwice(segment: string): string | null {
  let current = segment
  for (let i = 0; i < 2; i++) {
    try {
      const next = decodeURIComponent(current)
      if (next === current) break
      current = next
    } catch {
      return null
    }
  }
  return current
}

function isValidProxySegment(segment: string, allowEncodedSlash: boolean): boolean {
  if (!segment || segment === "." || segment === "..") return false
  if (/[\\\0\r\n?#]/.test(segment)) return false
  if (/%5c|%00|%0d|%0a|%3f|%23/i.test(segment)) return false
  if (!allowEncodedSlash && /%2f/i.test(segment)) return false

  const decoded = decodeSegmentTwice(segment)
  if (decoded === null || !decoded) return false
  if (decoded === "." || decoded === "..") return false
  if (/[\\\0\r\n?#]/.test(decoded)) return false

  if (allowEncodedSlash) {
    const parts = decoded.split("/")
    if (parts.some((p) => !p || p === "." || p === "..")) return false
  } else if (decoded.includes("/")) {
    return false
  }
  return true
}

/**
 * Validate raw pathname + catch-all segments before forwarding to Ludus so callers
 * cannot use dot-segments, encoded traversal, backslashes, double slashes, or an
 * explicit `/api/v2/...` prefix to bypass proxy guards, SDN hooks, or cache invalidation.
 */
function validateAndNormalizeProxyPath(
  request: NextRequest,
  segments: string[],
): { ok: true; path: string } | { ok: false; error: string } {
  const pathname = request.nextUrl.pathname
  const proxyPrefix = "/api/proxy"
  const rawTail = pathname.startsWith(proxyPrefix) ? pathname.slice(proxyPrefix.length) : pathname

  if (/[\\\0\r\n?#]/.test(rawTail) || /%5c|%00|%0d|%0a|%3f|%23/i.test(rawTail)) {
    return { ok: false, error: "Invalid proxy path" }
  }
  if (rawTail.includes("//")) {
    return { ok: false, error: "Invalid proxy path" }
  }

  const isBlueprintsRoute = segments[0]?.toLowerCase() === "blueprints"
  if (rawTail && rawTail !== "/") {
    const trimmedTail = rawTail.startsWith("/") ? rawTail.slice(1) : rawTail
    const rawParts = trimmedTail.endsWith("/") ? trimmedTail.slice(0, -1).split("/") : trimmedTail.split("/")
    for (let i = 0; i < rawParts.length; i++) {
      const allowSlash = isBlueprintsRoute && i > 0
      if (!isValidProxySegment(rawParts[i], allowSlash)) {
        return { ok: false, error: "Invalid proxy path" }
      }
    }
  }

  for (let i = 0; i < segments.length; i++) {
    const allowSlash = isBlueprintsRoute && i > 0
    if (!isValidProxySegment(segments[i], allowSlash)) {
      return { ok: false, error: "Invalid proxy path" }
    }
  }

  // Reject raw /api/v2 prefixes that would bypass path-based proxy guards while
  // ludusRequest skips prepending /api/v2.
  if (
    segments[0]?.toLowerCase() === "api" &&
    (segments.length === 1 || segments[1]?.toLowerCase() === "v2")
  ) {
    return { ok: false, error: "Invalid proxy path" }
  }

  const normalized = normalizeLudusProxyPath(segments)
  const lowerNormalized = normalized.toLowerCase()
  if (
    !normalized.startsWith("/") ||
    normalized.includes("//") ||
    normalized.includes("\\") ||
    /(?:^|\/)\.\.?(?:\/|$)/.test(normalized) ||
    lowerNormalized === "/api/v2" ||
    lowerNormalized.startsWith("/api/v2/")
  ) {
    return { ok: false, error: "Invalid proxy path" }
  }

  return { ok: true, path: normalized }
}

/** Parse the request body for mutating methods; returns undefined for GET/HEAD. */
async function parseRequestBody(request: NextRequest): Promise<unknown> {
  if (!["POST", "PUT", "PATCH", "DELETE"].includes(request.method)) return undefined
  const contentType = request.headers.get("content-type") || ""
  if (contentType.includes("application/json")) {
    return request.json().catch(() => undefined)
  }
  return request.text().catch(() => undefined)
}

/** Inject Settings `ludusAnsibleVerbose` into POST /range/deploy when client omits `verbose`. */
function applyLudusDeployVerbose(path: string, method: string, body: unknown): unknown {
  if (method !== "POST") return body
  const base = path.split("?")[0]
  if (base !== "/range/deploy") return body
  const verbose = getSettings().ludusAnsibleVerbose
  if (body == null || body === "") {
    return { verbose }
  }
  if (typeof body === "object" && !Array.isArray(body)) {
    const obj = body as Record<string, unknown>
    if (typeof obj.verbose === "boolean") return body
    return { ...obj, verbose }
  }
  return body
}

async function handler(
  request: NextRequest,
  { params }: { params: Promise<{ path?: string[] }> }
) {
  const requestStart = performance.now()
  const timings: Record<string, number> = {}
  const mark = (name: string, start: number) => {
    timings[name] = performance.now() - start
  }

  const authStart = performance.now()
  const session = await resolveSession(request)
  mark("auth", authStart)
  if (!session) {
    const response = NextResponse.json({ error: "Not authenticated" }, { status: 401 })
    const header = serverTimingHeader({ ...timings, total: performance.now() - requestStart })
    if (header) response.headers.set("Server-Timing", header)
    return response
  }

  const { path: pathSegments } = await params
  const segments = pathSegments || []
  const normalized = validateAndNormalizeProxyPath(request, segments)
  if (!normalized.ok) {
    const response = NextResponse.json({ error: normalized.error }, { status: 400 })
    const header = serverTimingHeader({ ...timings, total: performance.now() - requestStart })
    if (header) response.headers.set("Server-Timing", header)
    return response
  }
  const path = normalized.path

  const queryString = request.nextUrl.searchParams.toString()
  const fullPath = queryString ? `${path}?${queryString}` : path

  const adminStart = performance.now()
  const isAdmin = await liveSessionIsAdmin(session)
  mark("admin", adminStart)
  const finish = async <T extends NextResponse>(response: T) => {
    const finalized = await refreshRevokedAdminCookie(response, session, isAdmin)
    const header = serverTimingHeader({ ...timings, total: performance.now() - requestStart })
    if (header) finalized.headers.set("Server-Timing", header)
    return finalized
  }

  const useAdmin = request.headers.get("X-Ludus-Admin") === "true"
  if (useAdmin && !isAdmin) {
    return finish(NextResponse.json({ error: "Admin privileges required" }, { status: 403 }))
  }

  const userOverride = isAdmin
    ? request.headers.get("X-Ludus-User") || undefined
    : undefined

  // When an admin is impersonating another user, use the impersonated user's
  // API key so Ludus calls are scoped to that user. Both X-Impersonate-* headers
  // must be present to use the header path — see resolveAdminImpersonationFromRequest.
  const impersonateApiKey = (await resolveAdminImpersonationFromRequest(session, request)).apiKey
  // In Ludus v2, the ROOT API key is only for PocketBase internal operations.
  // All admin API calls (port 8081) use the logged-in admin's own API key.
  // X-Ludus-User (admin fetch-as-user) must use the admin key + X-Impersonate-User,
  // not an active dashboard impersonation vault key.
  const effectiveApiKey =
    userOverride && isAdmin
      ? session.apiKey
      : impersonateApiKey || session.apiKey

  try {
    const bodyStart = performance.now()
    const rawBody = await parseRequestBody(request)
    mark("body", bodyStart)
    const body = applyLudusDeployVerbose(path, request.method, rawBody)

    const preflightStart = performance.now()
    const linuxUser = await resolveSessionLinuxUser(session, request)
    const basePath = path.split("?")[0]
    // A Hot Clone source, or the target of a running Hot Clone deploy, is not changed from here.
    const hotclone = hotcloneGuardForLudusProxy(request.method, basePath, request.nextUrl.searchParams)
    if (!hotclone.allowed) {
      mark("preflight", preflightStart)
      return finish(NextResponse.json({ error: hotclone.error, code: hotclone.code }, { status: hotclone.status }))
    }
    const exerciseActor = await resolveExerciseActor(session, request)
    const exerciseGate = exerciseGuardForLudusProxy(exerciseActor, request.method, basePath, request.nextUrl.searchParams, body)
    if (!exerciseGate.allowed) {
      mark("preflight", preflightStart)
      return finish(NextResponse.json({ error: exerciseGate.error }, { status: exerciseGate.status }))
    }
    if (request.method === "POST" && basePath === "/range/deploy") {
      const router = await assertRouterTemplateReady(effectiveApiKey, {
        userOverride,
      })
      if (!router.ok) {
        mark("preflight", preflightStart)
        return finish(NextResponse.json(
          {
            error: routerTemplateBlockMessage(router),
            code: "router_template_required",
            template: router.template,
            reason: router.reason,
          },
          { status: 409 },
        ))
      }
      const patches = await ensureRangeDeployHostPatches(body, { configText: router.template })
      if (!patches.ok) {
        mark("preflight", preflightStart)
        return finish(NextResponse.json(
          { error: patches.error, code: "deploy_host_patch" },
          { status: 503 },
        ))
      }
    }
    mark("preflight", preflightStart)

    let releasedRangeNumber: number | null = null
    if (request.method === "DELETE" && basePath === "/range") {
      const deletingRangeID = request.nextUrl.searchParams.get("rangeID")?.trim() ?? ""
      if (deletingRangeID && effectiveApiKey) {
        releasedRangeNumber = await lookupRangeNumber(deletingRangeID, effectiveApiKey).catch(() => null)
      }
    }

    const upstreamStart = performance.now()
    const result = await ludusRequest(fullPath, {
      method: request.method,
      body,
      apiKey: effectiveApiKey,
      useAdminEndpoint: useAdmin,
      userOverride,
      timeout: getProxyLudusTimeoutMs(path, request.method),
    })
    mark("upstream", upstreamStart)

    if (result.error) {
      // Annotate connection failures on the admin endpoint with an actionable hint so the
      // user knows why it failed rather than seeing a raw ECONNREFUSED message.
      const isConnectionError = result.status === 0
      const errorMessage =
        useAdmin && isConnectionError
          // Returned as JSON, never rendered as HTML.
          // nosemgrep: javascript.express.security.injection.raw-html-format.raw-html-format
          ? `${result.error} — LUX could not reach the admin API. A default Ludus install listens on 127.0.0.1:8081 only. Set Settings → Admin API URL to https://127.0.0.1:18081 (LUX forwards that to the server over host SSH). Host SSH must succeed. Use https://<ludus-host>:8081 only after the server accepts connections on that address from this container.`
          : result.error
      if (MUTATING_METHODS.has(request.method)) {
        const username = effectiveUsernameFromRequest(request, session)
        const detailParts = [`${request.method} ${fullPath}`]
        if (useAdmin) detailParts.push("admin=1")
        if (userOverride) detailParts.push(`as=${userOverride}`)
        detailParts.push(String(errorMessage).slice(0, 160))
        logLuxUserAction(
          request,
          username,
          ludusProxyEvent(request.method, path),
          detailParts.join(" "),
          "failure",
        )
      }
      return finish(NextResponse.json({ error: errorMessage }, { status: result.status || 500 }))
    }

    if (MUTATING_METHODS.has(request.method)) {
      const username = effectiveUsernameFromRequest(request, session)
      const detailParts = [`${request.method} ${fullPath}`]
      if (useAdmin) detailParts.push("admin=1")
      if (userOverride) detailParts.push(`as=${userOverride}`)
      logLuxUserAction(
        request,
        username,
        ludusProxyEvent(request.method, path),
        detailParts.join(" "),
        "success",
      )
      revalidateAfterLudusProxyMutation(
        request.method,
        path,
        session,
        request.nextUrl.searchParams.get("rangeID") ||
          (body && typeof body === "object" && !Array.isArray(body)
            ? String(
                (body as { rangeID?: unknown; rangeId?: unknown }).rangeID ??
                  (body as { rangeID?: unknown; rangeId?: unknown }).rangeId ??
                  "",
              ).trim()
            : "") ||
          null,
      )
      if (linuxUser && shouldRepairAnsibleHomeAfterProxyMutation(request.method, basePath, body)) {
        await ensureAnsibleHomeLayoutAsRoot(linuxUser, { verify: true })
        console.info(formatAnsibleHomeRepairLogLine(linuxUser))
      }
      const poweredRangeID = request.nextUrl.searchParams.get("rangeID")?.trim() ?? ""
      if (poweredRangeID && request.method === "PUT" && basePath === "/range/poweron" && effectiveApiKey) {
        void ensureHubModeForPowerOn(poweredRangeID, effectiveApiKey).catch((err) => {
          console.error("[range-vnet] hub:", err instanceof Error ? err.message : String(err))
        })
      }
      if (releasedRangeNumber != null) {
        const rangeNumber = releasedRangeNumber
        void releaseRangeVnet(rangeNumber).catch((err) => {
          console.error("[range-vnet] release:", err instanceof Error ? err.message : String(err))
        })
      }
    }

    let payload = result.data
    if (request.method === "GET" && (basePath === "/range" || basePath.startsWith("/range?"))) {
      // Ludus/Proxmox occasionally drops VMs (such as VLAN 99 guests) from a single
      // GET /range snapshot while returning the full numberOfVMs. Perform one quick
      // retry and union-merge before exercise filtering so the dashboard renders all VMs immediately.
      if (shouldRetryPartialRangeVms(payload)) {
        await new Promise((resolve) => setTimeout(resolve, 350))
        const retryResult = await ludusRequest(fullPath, {
          method: request.method,
          apiKey: effectiveApiKey,
          useAdminEndpoint: useAdmin,
          userOverride,
          timeout: Math.min(getProxyLudusTimeoutMs(path, request.method), 10_000),
        }).catch(() => null)
        if (retryResult && !retryResult.error && retryResult.data) {
          payload = mergePartialRangePayloads(payload, retryResult.data)
        }
      }
      const rangeId =
        request.nextUrl.searchParams.get("rangeID")?.trim() ||
        (payload && typeof payload === "object" ? String((payload as { rangeID?: unknown }).rangeID || "") : "")
      if (rangeId) payload = filterExerciseRangePayload(exerciseActor, rangeId, payload)
    }
    if (request.method === "GET" && basePath === "/ranges/accessible") {
      payload = filterExerciseAccessibleRanges(exerciseActor, payload)
    }
    return finish(NextResponse.json(payload, { status: result.status || 200 }))
  } catch (err) {
    // Log full details server-side only; don't leak exception messages to the client.
    console.error("[proxy] Unexpected error:", err instanceof Error ? err.message : String(err))
    if (MUTATING_METHODS.has(request.method)) {
      const username = effectiveUsernameFromRequest(request, session)
      logLuxUserAction(
        request,
        username,
        ludusProxyEvent(request.method, path),
        `${request.method} ${fullPath} internal error`,
        "failure",
      )
    }
    return finish(NextResponse.json({ error: "Internal proxy error" }, { status: 500 }))
  }
}

export const GET = handler
export const POST = handler
export const PUT = handler
export const DELETE = handler
export const PATCH = handler

// Long Ludus calls — see `getProxyLudusTimeoutMs`.
export const maxDuration = 300
