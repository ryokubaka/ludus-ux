/**
 * POST /api/range/abort — unified abort for Ludus ranges (with or without GOAD).
 *
 * Replaces the old `/api/range/force-state` split-brain design. One request
 * handles three concerns so the user never has to chase the state themselves:
 *
 *   1. Kill any in-flight GOAD SSH/ansible task for this range so it stops
 *      pushing work at Ludus the moment the user clicks Abort.
 *   2. Ask Ludus to abort the deployment (user key, then admin/root fallback).
 *   3. Poll `rangeState` for up to 10 s. If Ludus's deploy goroutine has
 *      already exited without flipping state away from `DEPLOYING`/`WAITING`,
 *      write `rangeState = ABORTED` directly to PocketBase as a last resort.
 *      This eliminates the "I always have to mark it ERROR manually" pain
 *      point from the old flow.
 *
 * Body: {
 *   rangeId: string
 *   goadInstanceId?: string   // optional — kill any running task for this instance
 *   goadTaskId?: string       // optional — kill this specific task (takes precedence)
 *   apiKey?: string           // optional — effective (possibly impersonated) key
 * }
 *
 * Response (always 200 unless the PB admin token itself is misconfigured):
 *   {
 *     success: true,
 *     goadKilled: string[],       // ids of tasks the cleanup registry killed
 *     goadMarkedAborted: string[],// ids we flipped to "aborted" in SQLite
 *     ludusAborted: boolean,      // Ludus /range/abort returned 2xx
 *     method: "user-abort" | "admin-abort" | "none"
 *     pbForced: boolean,          // we PATCHed PocketBase rangeState directly
 *     finalState?: string         // last Ludus rangeState we observed
 *   }
 */

import { NextRequest, NextResponse } from "next/server"
import { resolveSession } from "@/lib/session/session"
import { denyExerciseRangeIfNeeded } from "@/lib/exercise/guard"
import {
  effectiveImpersonatedOperatorUsername,
  resolveAdminImpersonationFromRequest,
} from "@/lib/admin/admin-impersonation-request"
import { liveSessionIsAdmin, refreshRevokedAdminCookie } from "@/lib/session/session-admin-check"
import { ludusRequest } from "@/lib/ludus/ludus-client"
import { getSettings } from "@/lib/settings/settings-store"
import { invokeCleanup } from "@/lib/core/task-cleanup-registry"
import { abortTask, getRunningTasksForInstance, getTask } from "@/lib/goad/goad-task-store"
import { canAccessGoadTask } from "@/lib/goad/goad-task-api"
import { assertGoadInstanceAccess } from "@/lib/goad/goad-instance-access"
import { getInstanceRangeLocal } from "@/lib/goad/goad-instance-range-store"
import { sameOperator } from "@/lib/users/operator-name"
import { setPbRangeState } from "@/lib/core/pocketbase-client"
import type { RangeObject } from "@/lib/core/types"
import { logLuxRouteAction } from "@/lib/lux/lux-api-audit"
import { callerCanAccessRange } from "@/lib/session/range-access"


/** Terminal Ludus range states — reaching any of these means the abort landed. */
const TERMINAL_STATES = new Set([
  "ABORTED",
  "ERROR",
  "SUCCESS",
  "DESTROYED",
  "NEVER DEPLOYED",
])

const POLL_INTERVAL_MS = 1_000
const POLL_BUDGET_MS = 10_000

async function tryAbort(
  rangeId: string,
  apiKey: string,
  useAdmin: boolean,
): Promise<boolean> {
  try {
    const result = await ludusRequest(
      `/range/abort?rangeID=${encodeURIComponent(rangeId)}`,
      { method: "POST", apiKey, useAdminEndpoint: useAdmin, timeout: 120_000 },
    )
    return result.status >= 200 && result.status < 300
  } catch {
    return false
  }
}

async function readRangeState(
  rangeId: string,
  apiKey: string,
): Promise<string | null> {
  try {
    const res = await ludusRequest<RangeObject>(
      `/range?rangeID=${encodeURIComponent(rangeId)}`,
      { method: "GET", apiKey },
    )
    if (res.status < 200 || res.status >= 300) return null
    return (res.data?.rangeState || "").toString().toUpperCase() || null
  } catch {
    return null
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

export async function POST(request: NextRequest) {
  const session = await resolveSession(request)
  if (!session) {
    return NextResponse.json({ error: "Not authenticated" }, { status: 401 })
  }

  let body: {
    rangeId?: string
    goadInstanceId?: string
    goadTaskId?: string
    apiKey?: string
  }
  try {
    body = await request.json()
  } catch {
    body = {}
  }

  const rangeId = typeof body.rangeId === "string" ? body.rangeId.trim() : ""
  const goadInstanceId = typeof body.goadInstanceId === "string" ? body.goadInstanceId.trim() : ""
  const goadTaskId = typeof body.goadTaskId === "string" ? body.goadTaskId.trim() : ""
  const bodyApiKey = typeof body.apiKey === "string" ? body.apiKey.trim() : ""
  if (!rangeId) {
    return NextResponse.json({ error: "rangeId required" }, { status: 400 })
  }
  const exerciseDenied = await denyExerciseRangeIfNeeded(session, request, rangeId, true)
  if (exerciseDenied) return exerciseDenied

  const isAdmin = await liveSessionIsAdmin(session)

  // Resolve effective API key — cookie-backed impersonation takes precedence.
  // Non-admins may never substitute an arbitrary apiKey from the request body.
  const { apiKey: impersonateApiKey } = await resolveAdminImpersonationFromRequest(session, request)
  const effectiveApiKey = impersonateApiKey || (isAdmin && bodyApiKey ? bodyApiKey : "") || session.apiKey

  // Verify the caller owns/can access this range (or is a live admin) before
  // killing GOAD tasks, invoking root admin abort, or mutating PocketBase.
  if (!isAdmin) {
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

  // ── 1. Kill any in-flight GOAD task for this range ────────────────────────
  // Verify GOAD task / instance ownership before killing anything.
  const goadKilled: string[] = []
  const goadMarkedAborted: string[] = []

  const taskIdsToKill: string[] = []
  const callerOperator = await effectiveImpersonatedOperatorUsername(session, request)

  if (!isAdmin && goadInstanceId) {
    const denied = await assertGoadInstanceAccess(session, request, goadInstanceId)
    if (denied) {
      logLuxRouteAction(request, session, {
        outcome: "failure",
        detail: `rangeId=${rangeId} goadInstanceId=${goadInstanceId} forbidden`,
      })
      return refreshRevokedAdminCookie(denied, session, isAdmin)
    }
    const linkedRange = getInstanceRangeLocal(goadInstanceId)
    if (linkedRange && linkedRange !== rangeId) {
      logLuxRouteAction(request, session, {
        outcome: "failure",
        detail: `rangeId=${rangeId} goadInstanceId=${goadInstanceId} range mismatch`,
      })
      return refreshRevokedAdminCookie(
        NextResponse.json({ error: "GOAD instance does not belong to this range" }, { status: 403 }),
        session,
        isAdmin,
      )
    }
  }

  if (goadTaskId) {
    if (isAdmin) {
      taskIdsToKill.push(goadTaskId)
    } else {
      const task = getTask(goadTaskId)
      // A task LUX no longer has a record of has nothing to kill. The range abort
      // still runs: a stale id from an open tab must not block it.
      if (task) {
        const ownerAllowed = task.username
          ? sameOperator(task.username, callerOperator) && (await canAccessGoadTask(session, request, task))
          : Boolean(task.instanceId && !(await assertGoadInstanceAccess(session, request, task.instanceId)))
        if (!ownerAllowed) {
          logLuxRouteAction(request, session, {
            outcome: "failure",
            detail: `rangeId=${rangeId} goadTaskId=${goadTaskId} forbidden`,
          })
          return refreshRevokedAdminCookie(
            NextResponse.json({ error: "Forbidden" }, { status: 403 }),
            session,
            isAdmin,
          )
        }
        if (goadInstanceId && task.instanceId && task.instanceId !== goadInstanceId) {
          return refreshRevokedAdminCookie(
            NextResponse.json({ error: "GOAD task does not match instance" }, { status: 403 }),
            session,
            isAdmin,
          )
        }
        if (task.instanceId) {
          const taskLinkedRange = getInstanceRangeLocal(task.instanceId)
          if (taskLinkedRange && taskLinkedRange !== rangeId) {
            return refreshRevokedAdminCookie(
              NextResponse.json({ error: "GOAD task does not belong to this range" }, { status: 403 }),
              session,
              isAdmin,
            )
          }
        }
        taskIdsToKill.push(goadTaskId)
      }
    }
  } else if (goadInstanceId) {
    for (const t of getRunningTasksForInstance(goadInstanceId)) {
      if (isAdmin) {
        taskIdsToKill.push(t.id)
      } else if (
        (t.username ? sameOperator(t.username, callerOperator) : true) &&
        (await canAccessGoadTask(session, request, t))
      ) {
        taskIdsToKill.push(t.id)
      }
    }
  }

  for (const id of taskIdsToKill) {
    try {
      if (invokeCleanup(id)) goadKilled.push(id)
      // abortTask is idempotent: it's a no-op if the task already reached a
      // terminal state, so safe to call even when invokeCleanup returned false.
      abortTask(id)
      goadMarkedAborted.push(id)
    } catch {
      // Keep going — we still want Ludus abort + PB reconcile to run.
    }
  }

  // ── 2. Ask Ludus to abort ────────────────────────────────────────────────
  let ludusAborted = false
  let method: "user-abort" | "admin-abort" | "none" = "none"

  if (await tryAbort(rangeId, effectiveApiKey, false)) {
    ludusAborted = true
    method = "user-abort"
  } else {
    const settings = getSettings()
    if (settings.rootApiKey && (await tryAbort(rangeId, settings.rootApiKey, true))) {
      ludusAborted = true
      method = "admin-abort"
    }
  }

  // ── 3. Poll rangeState + reconcile via PocketBase if stuck ───────────────
  // Even when Ludus accepted the abort (2xx), its deploy goroutine sometimes
  // finishes its own teardown before flipping the state, so we always poll.
  let finalState: string | null = await readRangeState(rangeId, effectiveApiKey)
  const deadline = Date.now() + POLL_BUDGET_MS
  while (
    finalState &&
    !TERMINAL_STATES.has(finalState) &&
    Date.now() < deadline
  ) {
    await sleep(POLL_INTERVAL_MS)
    finalState = await readRangeState(rangeId, effectiveApiKey)
  }

  let pbForced = false
  let pbError: string | null = null
  if (!finalState || !TERMINAL_STATES.has(finalState)) {
    // Either we couldn't read state at all (Ludus unreachable) or it's still
    // DEPLOYING/WAITING. Write ABORTED directly to PB so the user doesn't have
    // to dig into the admin console to unblock themselves.
    pbError = await setPbRangeState(rangeId, "ABORTED")
    if (!pbError) {
      pbForced = true
      finalState = "ABORTED"
    }
  }

  if (!ludusAborted && !pbForced) {
    // Rare case: Ludus refused abort AND PocketBase write failed. Surface the
    // reason so the UI can toast something actionable.
    logLuxRouteAction(request, session, {
      outcome: "failure",
      detail: pbError || "Unable to abort the range via Ludus or PocketBase.",
    })
    return refreshRevokedAdminCookie(
      NextResponse.json(
        {
          success: false,
          goadKilled,
          goadMarkedAborted,
          ludusAborted,
          method,
          pbForced,
          finalState,
          error: pbError || "Unable to abort the range via Ludus or PocketBase.",
        },
        { status: 502 },
      ),
      session,
      isAdmin,
    )
  }

  logLuxRouteAction(request, session, { detail: `rangeId=${rangeId} method=${method}` })
  return refreshRevokedAdminCookie(
    NextResponse.json({
      success: true,
      goadKilled,
      goadMarkedAborted,
      ludusAborted,
      method,
      pbForced,
      finalState,
    }),
    session,
    isAdmin,
  )
}
