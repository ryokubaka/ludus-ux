import { NextRequest, NextResponse } from "next/server"
import {
  clearSessionImpersonation,
  decryptCookiePayload,
  maybeMigrateSessionCookie,
  readCookieToken,
  resolveSession,
  setSessionCookie,
} from "@/lib/session/session"
import { getSettings } from "@/lib/settings/settings-store"
import { resolveLudusIsAdmin, sessionHasImpersonation } from "@/lib/session/session-admin-check"
import { clearSelectedRangeCookie } from "@/lib/range/selected-range-cookie"

export async function GET(request: NextRequest) {
  const session = await resolveSession(request)
  if (!session) {
    return NextResponse.json({ authenticated: false }, { status: 401 })
  }

  const ludusIsAdmin = await resolveLudusIsAdmin(session)
  const isAdmin = ludusIsAdmin
  const blueprintOperatorUserId = isAdmin
    ? getSettings().blueprintOperatorUserId?.trim() || null
    : null

  const hasImpersonation = sessionHasImpersonation(session)
  const impersonationLudusPrincipal =
    isAdmin && session.impersonationApiKey && session.impersonationUserId?.trim()
      ? session.impersonationUserId
      : null

  const response = NextResponse.json({
    authenticated: true,
    username: session.username,
    isAdmin,
    loginAt: session.loginAt,
    blueprintOperatorUserId,
    impersonationLudusPrincipal,
  })

  if (!isAdmin && hasImpersonation) {
    await clearSessionImpersonation(response, { ...session, isAdmin: false })
    clearSelectedRangeCookie(response)
    return response
  }

  // Written only when it has to change. An ordinary read that answers late must not put an older cookie back.
  if (isAdmin !== session.isAdmin) {
    await setSessionCookie(response, { ...session, isAdmin })
  } else {
    const token = await readCookieToken(request)
    const payload = token ? await decryptCookiePayload(token) : null
    if (payload) await maybeMigrateSessionCookie(response, payload)
  }
  return response
}
