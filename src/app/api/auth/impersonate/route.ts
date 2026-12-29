/**
 * /api/auth/impersonate
 *
 * Manages impersonation state: metadata in the slim session cookie,
 * target API key in the server-side credential vault.
 */

import { NextRequest, NextResponse } from "next/server"
import { markRouteDynamic } from "@/lib/core/mark-route-dynamic"
import {
  clearSessionImpersonation,
  resolveSession,
  updateSessionImpersonation,
} from "@/lib/session/session"
import { ludusRequest } from "@/lib/ludus/ludus-client"
import { ludusCallerFromGetUser } from "@/lib/ludus/ludus-user-from-profile"
import { finishAdminResponse, requireAdmin } from "@/lib/session/require-admin"
import {
  liveSessionIsAdmin,
  refreshRevokedAdminCookie,
  sessionHasImpersonation,
} from "@/lib/session/session-admin-check"
import { clientIpFromRequest } from "@/lib/session/security-audit-log"
import { logAppEvent } from "@/lib/logs/app-log"
import { clearSelectedRangeCookie } from "@/lib/range/selected-range-cookie"
import { ensureHotcloneOperator } from "@/lib/hotclone/hotclone-operator"
import { isHotcloneError } from "@/lib/hotclone/errors"
import { logAndSafeError } from "@/lib/ui/safe-client-error"

export async function GET(request: NextRequest) {
  await markRouteDynamic()
  const session = await resolveSession(request)
  if (!session) {
    return NextResponse.json({ error: "Not authenticated" }, { status: 401 })
  }
  const isAdmin = await liveSessionIsAdmin(session)
  const impersonating =
    isAdmin && !!(session.impersonationUserId?.trim() && session.impersonationApiKey?.trim())
  const response = NextResponse.json({
    impersonating,
    username: impersonating ? session.impersonationUserId! : null,
    ludusUserId: impersonating ? session.impersonationLudusUserId ?? null : null,
    sshLogin: impersonating ? session.impersonationSshLogin ?? null : null,
  })
  return refreshRevokedAdminCookie(response, session, isAdmin)
}

export async function POST(request: NextRequest) {
  await markRouteDynamic()
  const admin = await requireAdmin(request)
  if (!admin.ok) {
    if (admin.response.status === 403) {
      const revokedSession = await resolveSession(request)
      if (revokedSession && sessionHasImpersonation(revokedSession)) {
        await clearSessionImpersonation(admin.response, { ...revokedSession, isAdmin: false })
        clearSelectedRangeCookie(admin.response)
      }
    }
    return admin.response
  }
  const { session } = admin

  let body: {
    apiKey?: string
    ludusPrincipal?: string
    ludusUserId?: string
    sshLogin?: string
    username?: string
    /** Switch the admin session to the dedicated hotclone Ludus user. The key stays on the server. */
    asHotclone?: boolean
  }
  try {
    body = await request.json()
  } catch {
    body = {}
  }

  if (body.asHotclone === true) {
    let operator
    try {
      operator = await ensureHotcloneOperator(session.apiKey)
    } catch (err) {
      const message = isHotcloneError(err) ? err.message : "Could not use the hotclone user"
      return NextResponse.json({ error: message }, { status: 400 })
    }
    const response = NextResponse.json({ ok: true, username: operator.userId })
    clearSelectedRangeCookie(response)
    let updated: Awaited<ReturnType<typeof updateSessionImpersonation>>
    try {
      updated = await updateSessionImpersonation(response, session, {
        impersonationApiKey: operator.apiKey,
        impersonationUserId: operator.userId,
        impersonationLudusUserId: operator.userId,
        impersonationSshLogin: operator.linuxUser,
      })
    } catch (err) {
      return NextResponse.json(
        { error: logAndSafeError("auth/impersonate", err, "Failed to start impersonation") },
        { status: 500 },
      )
    }
    logAppEvent("impersonate_start", `Managing as ${operator.userId}`, {
      username: session.username,
      ip: clientIpFromRequest(request),
      outcome: "success",
    })
    // Keep the impersonation fields: a stale-cookie refresh must not overwrite
    // the session that was just written.
    return finishAdminResponse(response, admin, updated)
  }

  if (!body.apiKey) {
    return NextResponse.json({ error: "apiKey required" }, { status: 400 })
  }

  const ludusPrincipal = (body.ludusPrincipal ?? body.username)?.trim() || ""
  if (!ludusPrincipal) {
    return NextResponse.json(
      { error: "ludusPrincipal or username required" },
      { status: 400 },
    )
  }

  const ludusUserId = (body.ludusUserId ?? body.username)?.trim() || ludusPrincipal
  const sshLogin = (body.sshLogin ?? body.username)?.trim() || ludusPrincipal

  const ludusResult = await ludusRequest<unknown>("/user", { apiKey: body.apiKey })
  if (ludusResult.error || ludusResult.status !== 200) {
    logAppEvent("impersonate_start", "Invalid apiKey for impersonation", {
      username: session.username,
      ip: clientIpFromRequest(request),
      outcome: "failure",
    })
    return NextResponse.json({ error: "API key is invalid" }, { status: 400 })
  }
  const profile = ludusCallerFromGetUser(ludusResult.data, ludusPrincipal)
  if (!profile) {
    return NextResponse.json({ error: "Could not resolve Ludus user for apiKey" }, { status: 400 })
  }
  const fields = profile.user
  const resolvedPrincipal = (fields.name ?? "").trim() || fields.userID
  const resolvedSsh = (fields.proxmoxUsername ?? "").trim() || sshLogin
  if (
    resolvedPrincipal.toLowerCase() !== ludusPrincipal.toLowerCase() &&
    (fields.userID ?? "").trim().toLowerCase() !== ludusPrincipal.toLowerCase()
  ) {
    logAppEvent("impersonate_start", "apiKey does not match ludusPrincipal", {
      username: session.username,
      ip: clientIpFromRequest(request),
      outcome: "failure",
    })
    return NextResponse.json({ error: "API key does not match the selected user" }, { status: 400 })
  }

  const response = NextResponse.json({ ok: true })
  clearSelectedRangeCookie(response)
  let updated: Awaited<ReturnType<typeof updateSessionImpersonation>>
  try {
    updated = await updateSessionImpersonation(response, session, {
      impersonationApiKey: body.apiKey,
      impersonationUserId: ludusPrincipal,
      impersonationLudusUserId: ludusUserId || fields.userID,
      impersonationSshLogin: resolvedSsh || sshLogin,
    })
  } catch (err) {
    logAppEvent("impersonate_start", "Failed to persist impersonation credentials", {
      username: session.username,
      ip: clientIpFromRequest(request),
      outcome: "failure",
    })
    return NextResponse.json(
      { error: logAndSafeError("auth/impersonate", err, "Failed to start impersonation") },
      { status: 500 },
    )
  }
  logAppEvent("impersonate_start", `Managing as ${ludusPrincipal}`, {
    username: session.username,
    ip: clientIpFromRequest(request),
    outcome: "success",
  })
  return finishAdminResponse(response, admin, updated)
}

export async function DELETE(request: NextRequest) {
  await markRouteDynamic()
  const session = await resolveSession(request)
  if (!session) {
    return NextResponse.json({ error: "Not authenticated" }, { status: 401 })
  }

  const response = NextResponse.json({ ok: true })
  clearSelectedRangeCookie(response)
  await clearSessionImpersonation(response, session)
  logAppEvent("impersonate_stop", "Impersonation ended", {
    username: session.username,
    ip: clientIpFromRequest(request),
    outcome: "success",
  })
  return response
}
