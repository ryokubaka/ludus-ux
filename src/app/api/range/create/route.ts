import { NextRequest, NextResponse } from "next/server"
import { logAndSafeError } from "@/lib/ui/safe-client-error"
import { resolveSession } from "@/lib/session/session"
import { resolveAdminImpersonationFromRequest } from "@/lib/admin/admin-impersonation-request"
import { bustAdminCache } from "@/lib/admin/admin-data"
import { revalidateLudusResource } from "@/lib/ludus/ludus-cache-revalidate"
import { ludusRequest, ludusRangeCreateApiKey } from "@/lib/ludus/ludus-client"
import { ludusCallerFromGetUser } from "@/lib/ludus/ludus-user-from-profile"
import { getSettings } from "@/lib/settings/settings-store"
import { ensureHotcloneOperator, HOTCLONE_USERNAME } from "@/lib/hotclone/hotclone-operator"
import { setOwnership } from "@/lib/range/range-ownership-store"
import { liveSessionIsAdmin } from "@/lib/session/session-admin-check"
import { clientIpFromRequest } from "@/lib/session/security-audit-log"
import { logAppEvent } from "@/lib/logs/app-log"

type CreateRangeBody = {
  rangeID: string
  name: string
  description?: string
  purpose?: string
  userID?: string[]
  [key: string]: unknown
}


/**
 * POST /api/range/create
 *
 * Resolves PocketBase Ludus userID via GET /user (same as [List user details](https://api-docs.ludus.cloud/list-user-details-24251971e0)),
 * forwards that to Ludus `/ranges/create` + assign — never trusts a login name as `userID`.
 */
export async function POST(request: NextRequest) {
  const session = await resolveSession(request)
  if (!session) {
    return NextResponse.json({ error: "Not authenticated" }, { status: 401 })
  }

  const body = await request.json().catch(() => null)
  if (!body?.rangeID || !body?.name) {
    return NextResponse.json({ error: "rangeID and name are required" }, { status: 400 })
  }

  const { apiKey: impersonateKey, ludusPrincipal } = await resolveAdminImpersonationFromRequest(session, request)
  let effectiveApiKey = impersonateKey || session.apiKey
  /** Ludus `name` / login hint when GET /user returns multiple rows. */
  let hint = ((impersonateKey ? ludusPrincipal : null) || session.username).trim()
  const isHotcloneOwner = body.owner === "hotclone"
  if (isHotcloneOwner) {
    if (!(await liveSessionIsAdmin(session))) {
      return NextResponse.json({ error: "Admin access required" }, { status: 403 })
    }
    try {
      const operator = await ensureHotcloneOperator(session.apiKey)
      effectiveApiKey = operator.apiKey
      hint = HOTCLONE_USERNAME
    } catch (err) {
      return NextResponse.json(
        { error: logAndSafeError("range/create", err, "Could not use the hotclone user") },
        { status: 502 },
      )
    }
    delete body.owner
  }

  const { rootApiKey } = getSettings()
  const createRangeApiKey = ludusRangeCreateApiKey(effectiveApiKey, rootApiKey)
  if (!createRangeApiKey) {
    return NextResponse.json(
      {
        error:
          "No Ludus API key for range creation — log in with your Ludus API key, or set ROOT in Settings / `LUDUS_ROOT_API_KEY` for headless use.",
      },
      { status: 500 },
    )
  }

  const who = await ludusRequest<unknown>("/user", { apiKey: effectiveApiKey })
  if (who.error || who.status !== 200) {
    return NextResponse.json(
      { error: who.error || `GET /user failed (HTTP ${who.status})` },
      { status: who.status > 0 ? who.status : 503 },
    )
  }

  const caller = ludusCallerFromGetUser(who.data, hint)
  if (!caller?.userId) {
    return NextResponse.json(
      {
        error:
          "Could not read your Ludus userID from GET /user — if you use an admin key, impersonate so LUX matches the right profile.",
      },
      { status: 422 },
    )
  }

  const pbId = caller.userId
  /** Always authoritative — client `userID` is ignored except optional extra alphanumeric ids merged below. */
  const userIDs = new Set<string>([pbId])
  const extra = Array.isArray(body.userID) ? body.userID : []
  for (const raw of extra) {
    if (typeof raw !== "string") continue
    const t = raw.trim()
    if (!t || t.toLowerCase() === pbId.toLowerCase()) continue
    if (/^[A-Za-z0-9]{1,20}$/.test(t)) userIDs.add(t)
  }

  try {
    const createRes = await ludusRequest<Record<string, unknown>>(`/ranges/create`, {
      method: "POST",
      apiKey: createRangeApiKey,
      useAdminEndpoint: true,
      body: { ...(body as CreateRangeBody), userID: [...userIDs] },
    })

    if (createRes.error) {
      return NextResponse.json(
        { error: createRes.error },
        { status: createRes.status > 0 ? createRes.status : 500 },
      )
    }

    const data = createRes.data

    // `/ranges/assign/{userID}/{rangeID}` is admin-only on port 8080. When
    // creating a range for a non-admin owner (such as `hotclone` or an
    // impersonated user), call assign with the admin key rather than the
    // non-admin target key so Ludus grants access instead of returning 403.
    const primaryAssignKey =
      isHotcloneOwner || (impersonateKey && session.isAdmin)
        ? session.apiKey
        : effectiveApiKey
    let assignRes = await ludusRequest(
      `/ranges/assign/${encodeURIComponent(pbId)}/${encodeURIComponent(body.rangeID)}`,
      { method: "POST", apiKey: primaryAssignKey },
    )
    let alreadyOwned =
      typeof assignRes.error === "string" &&
      assignRes.error.toLowerCase().includes("already has access")
    if (assignRes.error && !alreadyOwned && rootApiKey?.trim() && rootApiKey.trim() !== primaryAssignKey) {
      assignRes = await ludusRequest(
        `/ranges/assign/${encodeURIComponent(pbId)}/${encodeURIComponent(body.rangeID)}`,
        { method: "POST", apiKey: rootApiKey.trim() },
      )
      alreadyOwned =
        typeof assignRes.error === "string" &&
        assignRes.error.toLowerCase().includes("already has access")
    }

    if (assignRes.error && !alreadyOwned) {
      // `/ranges/create` already grants the `userID` list access. A failed
      // assign must not drop the ownership row that the dashboard relies on.
      console.warn(
        `[range/create] assign ${body.rangeID} to ${pbId} failed: ${assignRes.error.slice(0, 200)}`,
      )
    }
    setOwnership(body.rangeID, pbId, session.username)
    bustAdminCache()
    revalidateLudusResource("ranges")

    logAppEvent("range_create", `rangeID=${body.rangeID}`, {
      username: session.username,
      ip: clientIpFromRequest(request),
      outcome: "success",
    })

    return NextResponse.json(data ?? {}, { status: createRes.status || 200 })
  } catch (err) {
    return NextResponse.json(
      { error: logAndSafeError("range/create", err, "Connection failed") },
      { status: 500 },
    )
  }
}
