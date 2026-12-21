/**
 * /api/admin/deploy-shared-service
 *
 * Dedicated admin endpoint for deploying (POST) or aborting (DELETE) Ludus
 * shared infrastructure services (`nexus` for Nexus Cache, `share` for Ludus
 * File Share).
 *
 * Always uses the admin's own session API key (never an impersonated user's
 * key), resolves a safe idle admin-only execution range (auto-creating
 * `admin-shared` when the admin has none), verifies the exact Packer template
 * and Ansible dependency required by `ludus.yml`, and calls
 * `POST /range/deploy?rangeID=<id>` with `{ tags: service, verbose }`.
 */

import { NextRequest, NextResponse } from "next/server"
import { bustAdminCache } from "@/lib/admin/admin-data"
import {
  assertSharedServiceTemplateReady,
  ensureSharedServiceAnsibleDeps,
  isSharedServiceKind,
  isValidLudusRangeId,
  resolveSharedServiceDeployRange,
} from "@/lib/admin/shared-service-deploy"
import { logInfo, logWarn } from "@/lib/logs/log-safe"
import { revalidateLudusResource } from "@/lib/ludus/ludus-cache-revalidate"
import { ludusRequest } from "@/lib/ludus/ludus-client"
import { logLuxRouteAction } from "@/lib/lux/lux-api-audit"
import { ensureRangeDeployHostPatches } from "@/lib/range/range-deploy-host-patches"
import { finishAdminResponse, requireAdmin } from "@/lib/session/require-admin"
import { getSettings } from "@/lib/settings/settings-store"

export async function POST(request: NextRequest) {
  const admin = await requireAdmin(request)
  if (!admin.ok) return admin.response
  const { session } = admin

  let body: { service?: unknown; rangeId?: unknown }
  try {
    body = await request.json()
  } catch {
    body = {}
  }

  const service = body.service
  const requestedRangeId = typeof body.rangeId === "string" ? body.rangeId.trim() || undefined : undefined

  if (!isSharedServiceKind(service)) {
    return NextResponse.json(
      { error: "service must be 'nexus' or 'share'" },
      { status: 400 },
    )
  }

  // 1. Check the exact Packer template Ludus's `ludus.yml` clones for this service.
  const templateCheck = await assertSharedServiceTemplateReady(service, session.apiKey)
  if (!templateCheck.ok) {
    logLuxRouteAction(request, session, { outcome: "failure", detail: templateCheck.error })
    return NextResponse.json(
      {
        error: templateCheck.error,
        code: "shared_service_template_required",
        template: templateCheck.template,
        reason: templateCheck.reason,
      },
      { status: 409 },
    )
  }

  // 2. Resolve an idle, admin-only execution range (auto-creating `admin-shared` if needed).
  const resolvedRange = await resolveSharedServiceDeployRange({
    apiKey: session.apiKey,
    sessionUsername: session.username,
    service,
    requestedRangeId,
  })
  if (!resolvedRange.ok) {
    logLuxRouteAction(request, session, { outcome: "failure", detail: resolvedRange.error })
    return NextResponse.json(
      {
        error: resolvedRange.error,
        code: resolvedRange.code,
      },
      { status: resolvedRange.status },
    )
  }

  const { rangeId, createdRange, reason: rangeReason, callerLinuxUser } = resolvedRange

  // 3. Ensure required Ansible role/collection is installed for this admin.
  const deps = await ensureSharedServiceAnsibleDeps(service, session.apiKey, callerLinuxUser)
  if (!deps.ok) {
    logLuxRouteAction(request, session, { outcome: "failure", detail: deps.error })
    return NextResponse.json(
      {
        error: deps.error,
        code: "shared_service_ansible_dependency",
      },
      { status: 502 },
    )
  }

  // Ludus expects tags as a comma-separated string — NOT a JSON array.
  const ludusBody = {
    tags: service,
    verbose: getSettings().ludusAnsibleVerbose,
  }

  const patches = await ensureRangeDeployHostPatches(ludusBody, { configText: templateCheck.template })
  if (!patches.ok) {
    logLuxRouteAction(request, session, { outcome: "failure", detail: patches.error })
    return NextResponse.json({ error: patches.error, code: "deploy_host_patch" }, { status: 503 })
  }

  const ludusPath = `/range/deploy?rangeID=${encodeURIComponent(rangeId)}`

  logInfo(
    `[deploy-shared-service] Calling Ludus: POST ${ludusPath} body=${JSON.stringify(ludusBody)} user=${session.username} rangeReason=${rangeReason}`,
  )

  const result = await ludusRequest(ludusPath, {
    method: "POST",
    body: ludusBody,
    apiKey: session.apiKey, // admin's own key — never impersonated
  })

  if (result.error) {
    logWarn(
      `[deploy-shared-service] Ludus returned status=${result.status} error=${result.error}`,
    )
    logLuxRouteAction(request, session, { outcome: "failure", detail: result.error })
    return NextResponse.json(
      {
        error: result.error,
        rangeId,
        createdRange,
        debug: { ludusPath, ludusBody, adminUser: session.username },
      },
      { status: result.status || 500 },
    )
  }

  logInfo(
    `[deploy-shared-service] Started service=${service} rangeId=${rangeId} createdRange=${createdRange} status=${result.status}`,
  )

  bustAdminCache()
  revalidateLudusResource("ranges")
  logLuxRouteAction(request, session, {
    detail: `service=${service} rangeId=${rangeId}${createdRange ? " (created)" : ""}`,
  })

  return finishAdminResponse(
    NextResponse.json({
      ok: true,
      service,
      rangeId,
      createdRange,
      rangeReason,
      template: templateCheck.template,
      installedAnsible: deps.installed,
      debug: {
        ludusPath,
        ludusBody,
        adminUser: session.username,
        ludusResponse: result.data,
      },
    }),
    admin,
  )
}

/**
 * DELETE /api/admin/deploy-shared-service?rangeId=<id>
 *
 * Abort a running shared-service deployment using the admin's own session key.
 */
export async function DELETE(request: NextRequest) {
  const admin = await requireAdmin(request)
  if (!admin.ok) return admin.response
  const { session } = admin

  const rangeId = request.nextUrl.searchParams.get("rangeId")?.trim() ?? ""
  if (!isValidLudusRangeId(rangeId)) {
    return NextResponse.json({ error: "Valid rangeId is required" }, { status: 400 })
  }

  const result = await ludusRequest(`/range/abort?rangeID=${encodeURIComponent(rangeId)}`, {
    method: "POST",
    apiKey: session.apiKey,
  })

  if (result.error) {
    logLuxRouteAction(request, session, { outcome: "failure", detail: `abort rangeId=${rangeId}: ${result.error}` })
    return NextResponse.json(
      { error: result.error },
      { status: result.status || 500 },
    )
  }

  bustAdminCache()
  revalidateLudusResource("ranges")
  logLuxRouteAction(request, session, { detail: `abort rangeId=${rangeId}` })

  return finishAdminResponse(NextResponse.json({ ok: true, rangeId }), admin)
}
