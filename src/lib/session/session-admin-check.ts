import { NextResponse } from "next/server"
import { ludusRequest } from "@/lib/ludus/ludus-client"
import { ludusCallerFromGetUser } from "@/lib/ludus/ludus-user-from-profile"
import { clearSelectedRangeCookie } from "@/lib/range/selected-range-cookie"
import { setSessionCookie, type ResolvedSession } from "@/lib/session/session-edge"
import { clearSessionImpersonation } from "@/lib/session/session-node"

/** How long a live admin answer is reused for one vault session. */
export const LIVE_ADMIN_CACHE_MS = 60_000
const MAX_ADMIN_CACHE_ENTRIES = 1024

type LiveAdminSession = Pick<ResolvedSession, "isAdmin" | "username"> & {
  sessionId?: string
  apiKey?: string
}

const adminCache = new Map<string, { at: number; isAdmin: boolean }>()

function adminCacheKey(session: Pick<LiveAdminSession, "sessionId" | "username">): string {
  return `${session.sessionId ?? ""}\0${session.username}`
}

function setAdminCacheEntry(key: string, isAdmin: boolean, now = Date.now()): void {
  if (adminCache.size >= MAX_ADMIN_CACHE_ENTRIES && !adminCache.has(key)) {
    const oldest = adminCache.keys().next().value
    if (oldest !== undefined) adminCache.delete(oldest)
  }
  adminCache.set(key, { at: now, isAdmin })
}

/**
 * Resolve current Ludus admin flag for the logged-in user (same logic as login).
 *
 * Fail-closed on revocation/auth/profile errors:
 * - Missing API key -> false
 * - HTTP 4xx (including 401/403/404) -> false
 * - Missing/deleted/mismatched user profile -> false
 * Only transient transport/408/429/5xx errors preserve the existing cookie flag so a brief
 * Ludus hiccup does not unexpectedly flip an active admin session.
 */
export async function resolveLudusIsAdmin(
  session: Pick<ResolvedSession, "apiKey" | "isAdmin" | "username">,
): Promise<boolean> {
  const apiKey = session.apiKey?.trim()
  if (!apiKey) return false
  try {
    const result = await ludusRequest<unknown>("/user", { apiKey })
    // Explicit auth/client rejections (revoked key, forbidden, deleted user) ALWAYS fail closed.
    // 408 and 429 say nothing about the account, so they count as transient below.
    const transient =
      result.status === 0 || result.status >= 500 || result.status === 408 || result.status === 429
    if (result.status >= 400 && !transient) {
      return false
    }
    // Transient network failure (status 0) or upstream 5xx preserves the session flag.
    if (result.error || result.status !== 200) {
      return transient ? session.isAdmin : false
    }
    const profile = ludusCallerFromGetUser(result.data, session.username)
    // Missing or deleted user profile ALWAYS fails closed.
    if (!profile) return false
    return profile.user.isAdmin === true
  } catch {
    return session.isAdmin
  }
}

/**
 * Whether an admin branch may run. A cookie that is not admin skips Ludus.
 * A cookie that is admin is checked, then reused for about a minute per vault
 * session. HTTP 401/403/missing profile fails closed; transient network/5xx
 * failures keep the cookie value.
 */
export async function liveSessionIsAdmin(session: LiveAdminSession): Promise<boolean> {
  if (!session.isAdmin) return false
  const key = adminCacheKey(session)
  const now = Date.now()
  const hit = adminCache.get(key)
  if (hit && now - hit.at < LIVE_ADMIN_CACHE_MS) return hit.isAdmin
  const isAdmin = await resolveLudusIsAdmin({ ...session, apiKey: session.apiKey ?? "" })
  setAdminCacheEntry(key, isAdmin, now)
  return isAdmin
}

/** Synchronous peek at the process-local live admin cache (undefined if absent or expired). */
export function getCachedLiveSessionIsAdmin(
  session: Pick<LiveAdminSession, "sessionId" | "username">,
): boolean | undefined {
  const hit = adminCache.get(adminCacheKey(session))
  if (!hit || Date.now() - hit.at >= LIVE_ADMIN_CACHE_MS) return undefined
  return hit.isAdmin
}

/** Test hook. The cache is process-local and must not leak between cases. */
export function clearLiveAdminCache(): void {
  adminCache.clear()
}

/** True when the session still carries any impersonation metadata or vault key. */
export function sessionHasImpersonation(
  session: Pick<
    ResolvedSession,
    "impersonationUserId" | "impersonationLudusUserId" | "impersonationSshLogin" | "impersonationApiKey"
  >,
): boolean {
  return Boolean(
    session.impersonationUserId?.trim() ||
      session.impersonationLudusUserId?.trim() ||
      session.impersonationSshLogin?.trim() ||
      session.impersonationApiKey?.trim(),
  )
}

/**
 * When Ludus says the cookie's admin flag is stale, rewrite the cookie on the
 * response this request actually returns, and clear any active impersonation state
 * in both the credential vault and session cookie so revoked admins cannot retain it.
 */
export async function refreshRevokedAdminCookie<T extends NextResponse>(
  response: T,
  session: ResolvedSession,
  liveAdmin: boolean,
): Promise<T> {
  if (!liveAdmin && sessionHasImpersonation(session)) {
    await clearSessionImpersonation(response, { ...session, isAdmin: false })
    clearSelectedRangeCookie(response)
  } else if (session.isAdmin && !liveAdmin) {
    await setSessionCookie(response, { ...session, isAdmin: false })
  }
  return response
}
