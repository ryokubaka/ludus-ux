/**
 * POST /api/goad/instances/set-range
 *
 * Writes a rangeId to the .goad_range_id tracking file for one or more GOAD
 * instance workspaces. Called after a new-instance deploy completes to link
 * the newly created instance(s) with the pre-created dedicated Ludus range.
 * An admin chowns the workspace to its owner before the range file is written,
 * once a host-account GOAD process is no longer writing that directory.
 * The SQLite mapping is written first so the dashboard can show the GOAD box
 * while GOAD is still installing. The host file is written when the workspace
 * is idle; a deferred write leaves the mapping in place.
 *
 * Body: { rangeId: string; instanceIds: string[] }
 */

import { NextRequest, NextResponse } from "next/server"
import { resolveSession } from "@/lib/session/session"
import { resolveAdminImpersonationFromRequest } from "@/lib/admin/admin-impersonation-request"
import { liveSessionIsAdmin, refreshRevokedAdminCookie } from "@/lib/session/session-admin-check"
import { parseJsonBody } from "@/lib/session/require-session"
import {
  setRangeHostProcessActive,
  shouldDeferHostWorkspaceChown,
} from "@/lib/goad/goad-deploy-link"
import { chownGoadInstance, listGoadInstances, sshExecAsWorkspaceUser, workspaceOwnerLinuxUser, writeGoadRangeId } from "@/lib/goad/goad-ssh"
import { setInstanceRangeLocal } from "@/lib/goad/goad-instance-range-store"
import { getSourceByGoadInstance, getSourceByRangeId, updateSource } from "@/lib/hotclone/store"
import { logLuxRouteAction } from "@/lib/lux/lux-api-audit"
import { assertGoadInstanceAccess } from "@/lib/goad/goad-instance-access"
import { effectivePrivilegedSshUser } from "@/lib/ssh/root-ssh-preflight"
import { getSettings } from "@/lib/settings/settings-store"
import { callerCanAccessRange } from "@/lib/session/range-access"

export async function POST(request: NextRequest) {
  const session = await resolveSession(request)
  if (!session) {
    return NextResponse.json({ error: "Not authenticated" }, { status: 401 })
  }

  const body = await parseJsonBody<{ rangeId?: string; instanceIds?: string[] }>(request)

  const rangeId = typeof body.rangeId === "string" ? body.rangeId.trim() : ""
  const instanceIds = Array.isArray(body.instanceIds)
    ? body.instanceIds.filter((id): id is string => typeof id === "string" && id.trim().length > 0).map((id) => id.trim())
    : []
  if (!rangeId || instanceIds.length === 0) {
    return NextResponse.json({ error: "rangeId and instanceIds are required" }, { status: 400 })
  }

  const isAdmin = await liveSessionIsAdmin(session)
  const source = getSourceByRangeId(rangeId)

  // Non-admins may never associate instances with or overwrite a Hot Clone source range.
  if (source && !isAdmin) {
    logLuxRouteAction(request, session, {
      outcome: "failure",
      detail: `rangeId=${rangeId} hotclone source forbidden`,
    })
    return refreshRevokedAdminCookie(
      NextResponse.json(
        { error: "Only administrators may modify Hot Clone source range associations" },
        { status: 403 },
      ),
      session,
      isAdmin,
    )
  }

  // Verify the caller owns/can access the target range (or is a live admin).
  if (!isAdmin) {
    const imp = await resolveAdminImpersonationFromRequest(session, request)
    const effectiveApiKey = imp.apiKey || session.apiKey
    const accessible = await callerCanAccessRange(rangeId, effectiveApiKey)
    if (!accessible) {
      logLuxRouteAction(request, session, {
        outcome: "failure",
        detail: `rangeId=${rangeId} forbidden`,
      })
      return refreshRevokedAdminCookie(
        NextResponse.json({ error: "Range not accessible" }, { status: 403 }),
        session,
        isAdmin,
      )
    }
  }

  const userCreds =
    session.sshPassword && session.username
      ? { username: session.username, password: session.sshPassword }
      : undefined
  const runAsOwner = (command: string) =>
    sshExecAsWorkspaceUser(request, session, command, userCreds)
  const owner = await workspaceOwnerLinuxUser(session, request)
  const hostUser = effectivePrivilegedSshUser(getSettings().proxmoxSshUser)
  const owners = new Map<string, string>()
  if (instanceIds.some((id) => setRangeHostProcessActive(id))) {
    try {
      const listed = await listGoadInstances()
      for (const inst of listed) owners.set(inst.instanceId, inst.ownerUserId?.trim() ?? "")
    } catch {
      owners.clear()
    }
  }

  const results: { instanceId: string; ok: boolean; deferred?: boolean; error?: string }[] = []

  for (const instanceId of instanceIds) {
    // Non-admins may not reassign a GOAD instance that belongs to a Hot Clone source.
    if (!isAdmin && getSourceByGoadInstance(instanceId)) {
      results.push({ instanceId, ok: false, error: "Forbidden" })
      continue
    }

    // The wizard sends this alongside link-instance right after GOAD creates the
    // workspace, so a workspace no task has claimed yet is allowed.
    if (await assertGoadInstanceAccess(session, request, instanceId, { allowUnclaimed: true })) {
      results.push({ instanceId, ok: false, error: "Forbidden" })
      continue
    }

    // Persist the mapping before any host write. The dashboard and GOAD source
    // reconciliation read this row while the install is still running, and it
    // survives a restart that loses the in-memory polling.
    setInstanceRangeLocal(instanceId, rangeId)
    if (isAdmin && source && source.goadInstanceId !== instanceId) {
      try {
        updateSource(source.id, { goadInstanceId: instanceId })
      } catch (err) {
        console.warn("[set-range] could not update the GOAD source:", (err as Error).message)
      }
    }

    const hostProcessActive = setRangeHostProcessActive(instanceId)
    if (
      shouldDeferHostWorkspaceChown({
        directoryOwner: owners.get(instanceId) ?? "",
        targetUser: owner ?? "",
        hostUser,
        hostProcessActive,
      })
    ) {
      results.push({ instanceId, ok: true, deferred: true, error: "GOAD is still writing this workspace" })
      continue
    }
    try {
      if (isAdmin && owner && owner.toLowerCase() !== "root") {
        try {
          await chownGoadInstance(instanceId, owner)
        } catch (err) {
          console.warn("[set-range] chown failed; the range file may still be writable:", (err as Error).message)
        }
      }
      await writeGoadRangeId(instanceId, rangeId, runAsOwner)
      results.push({ instanceId, ok: true })
    } catch (err) {
      // The SQLite mapping is already saved, so the dashboard still works.
      results.push({ instanceId, ok: true, deferred: true, error: (err as Error).message })
    }
  }

  const allOk = results.every((r) => r.ok)
  logLuxRouteAction(request, session, {
    outcome: allOk ? "success" : "failure",
    detail: `rangeId=${rangeId} instances=${instanceIds.length}`,
  })
  return refreshRevokedAdminCookie(
    NextResponse.json({ ok: allOk, results }, { status: allOk ? 200 : 207 }),
    session,
    isAdmin,
  )
}
