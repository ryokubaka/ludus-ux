import { NextRequest, NextResponse } from "next/server"
import { exerciseDisabledResponse } from "@/lib/exercise/enabled"
import { requireSession, parseJsonBody } from "@/lib/session/require-session"
import { finishAdminResponse, requireAdmin } from "@/lib/session/require-admin"
import { resolveExerciseActor } from "@/lib/exercise/actor"
import { canActExerciseWide, canControlExercise, canManageClockAndInjects } from "@/lib/exercise/access"
import {
  deleteExerciseRecord,
  getExerciseMember,
  getExerciseRecord,
  getExerciseSlotByRangeIdIgnoringCase,
  updateExerciseLifecycle,
  updateExerciseSettings,
} from "@/lib/exercise/store"
import { assertExerciseOpen } from "@/lib/exercise/platform/closure-state"
import { checkStartGate } from "@/lib/exercise/start-gate"
import { setPauseDetails } from "@/lib/exercise/flow-store"
import { discoverControlRangeCaldera } from "@/lib/exercise/slot-lifecycle"
import { invalidateCalderaSlotSnapshotCache } from "@/lib/exercise/caldera-client"
import { holdExerciseCaldera, releaseExerciseCaldera, stopExerciseCaldera } from "@/lib/exercise/effect-actions"
import {
  checkProvisioningSlots,
  invalidateExercisePresence,
  refreshExercisePresenceWithin,
} from "@/lib/exercise/range-presence"
import { isExerciseAccessPolicy, isExerciseCalderaTransport, isExerciseRedOpsMode } from "@/lib/exercise/types"
import { exerciseView } from "@/lib/exercise/view"
import { exerciseViewResponse } from "@/lib/exercise/view-etag"
import { revokeExerciseCellVncSessions, revokeExerciseVncSessions } from "@/lib/proxmox/vnc-token-store"
import { logLuxRouteAction } from "@/lib/lux/lux-api-audit"

export async function GET(
  request: NextRequest,
  context: { params: Promise<{ id: string }> },
) {
  const gate = await requireSession(request)
  if (!gate.ok) return gate.response
  const disabled = exerciseDisabledResponse()
  if (disabled) return disabled
  const { id } = await context.params
  const actor = await resolveExerciseActor(gate.session, request)
  const fallbackAdminKey = actor.isAdmin ? gate.session.apiKey : undefined
  await refreshExercisePresenceWithin(id, 4_000, { fallbackAdminKey })
  checkProvisioningSlots(id, fallbackAdminKey)
  const view = exerciseView(actor, id)
  if (!view) return NextResponse.json({ error: "Exercise not found" }, { status: 404 })
  return exerciseViewResponse(request, view)
}

export async function PATCH(
  request: NextRequest,
  context: { params: Promise<{ id: string }> },
) {
  const gate = await requireSession(request)
  if (!gate.ok) return gate.response
  const disabled = exerciseDisabledResponse()
  if (disabled) return disabled
  const { id } = await context.params
  if (!getExerciseRecord(id)) {
    return NextResponse.json({ error: "Exercise not found" }, { status: 404 })
  }
  const actor = await resolveExerciseActor(gate.session, request)
  const member = actor.isAdmin ? null : getExerciseMember(id, actor.username)
  const cell = member?.cell ?? null
  const exerciseWide = canActExerciseWide(actor.isAdmin, member)
  const body = await parseJsonBody<{
    clockAction?: unknown
    preflightOverride?: unknown
    pauseReason?: unknown
    pauseResumeAt?: unknown
    name?: unknown
    description?: unknown
    scenarioId?: unknown
    startingScore?: unknown
    checkIntervalSeconds?: unknown
    redOpsMode?: unknown
    accessPolicy?: unknown
    controlRangeId?: unknown
    controlCalderaUrl?: unknown
    controlCalderaApiKey?: unknown
    controlCalderaTransport?: unknown
    controlCalderaVmProxmoxId?: unknown
    discoverControlCaldera?: unknown
  }>(request)

  try {
    if (typeof body.clockAction === "string") {
      if (!canManageClockAndInjects(actor.isAdmin, cell) || !exerciseWide) {
        return NextResponse.json({ error: "Only white cell, exercise control, or admins can control the clock." }, { status: 403 })
      }
      const action = body.clockAction
      if (action !== "start" && action !== "pause" && action !== "resume" && action !== "end" && action !== "reset_clock") {
        return NextResponse.json({ error: "clockAction must be start, pause, resume, end, or reset_clock." }, { status: 400 })
      }
      const before = getExerciseRecord(id)!
      assertExerciseOpen(id)
      const ready = await checkStartGate(before, action, body.preflightOverride, actor.isAdmin ? gate.session.apiKey : undefined)
      if (!ready.ok) return NextResponse.json({ error: ready.error, preflight: ready.preflight }, { status: ready.status })
      let exercise = updateExerciseLifecycle(id, action)
      if (ready.override) {
        logLuxRouteAction(request, gate.session, { detail: `exercise=${id} started despite readiness check: ${ready.override}` })
      }
      if (action === "pause" && (body.pauseReason !== undefined || body.pauseResumeAt !== undefined)) {
        exercise = setPauseDetails(
          id,
          typeof body.pauseReason === "string" ? body.pauseReason : null,
          typeof body.pauseResumeAt === "number" && Number.isFinite(body.pauseResumeAt) ? body.pauseResumeAt : null,
        )
      }
      let disconnectedBlueConsoles = 0
      const cutOff = exercise.status !== "running" && (action === "pause" || exercise.accessPolicy === "running_only")
      if (cutOff) {
        const revoked = revokeExerciseCellVncSessions(
          id,
          "blue",
          action === "pause" ? "Exercise paused (PAUSEX) — Blue team VM access suspended" : "The exercise is not running",
        )
        disconnectedBlueConsoles = revoked.closedConnections
        logLuxRouteAction(request, gate.session, {
          detail: `exercise=${id} clockAction=${action} disconnectedBlueConsoles=${revoked.closedConnections} revokedTokens=${revoked.revokedTokens}`,
        })
      } else {
        logLuxRouteAction(request, gate.session, { detail: `exercise=${id} clockAction=${action}` })
      }
      let problems: string[] = []
      if (exercise.redOpsMode === "caldera" && before.status !== exercise.status) {
        const follow =
          exercise.status === "paused" ? holdExerciseCaldera : exercise.status === "running" ? releaseExerciseCaldera : stopExerciseCaldera
        problems = await follow(id).catch((err: unknown) => [err instanceof Error ? err.message : String(err)])
      }
      const warning = problems.length > 0 ? `Caldera did not follow the clock. ${problems.slice(0, 3).join("; ")}` : undefined
      return NextResponse.json({ exercise, disconnectedBlueConsoles, warning })
    }

    if (!canControlExercise(actor.isAdmin, cell) || !exerciseWide) {
      return NextResponse.json({ error: "Only exercise control or LUX admins can update exercise settings." }, { status: 403 })
    }
    const touchesControlRange =
      body.controlRangeId !== undefined ||
      body.controlCalderaUrl !== undefined ||
      body.controlCalderaApiKey !== undefined ||
      body.controlCalderaTransport !== undefined ||
      body.controlCalderaVmProxmoxId !== undefined ||
      body.discoverControlCaldera === true

    if (touchesControlRange && !actor.isAdmin) {
      return NextResponse.json(
        { error: "Only LUX admins can configure the shared Control Zone Caldera connection." },
        { status: 403 },
      )
    }

    if (typeof body.controlRangeId === "string" && getExerciseSlotByRangeIdIgnoringCase(body.controlRangeId)) {
      return NextResponse.json({ error: "That range belongs to an exercise team and cannot be the Control Zone." }, { status: 400 })
    }

    let discovered: Awaited<ReturnType<typeof discoverControlRangeCaldera>> | null = null
    if (body.discoverControlCaldera === true) {
      const targetRangeId =
        typeof body.controlRangeId === "string" && body.controlRangeId.trim()
          ? body.controlRangeId.trim()
          : getExerciseRecord(id)?.controlRangeId || ""
      if (!targetRangeId) {
        return NextResponse.json({ error: "Select a Control Zone range first." }, { status: 400 })
      }
      discovered = await discoverControlRangeCaldera(targetRangeId, gate.session.apiKey)
      if (!discovered.found) {
        return NextResponse.json(
          { error: `No Caldera VM found in range "${targetRangeId}". Deploy training-control-zone first.` },
          { status: 404 },
        )
      }
    }

    const exercise = updateExerciseSettings(id, {
      name: typeof body.name === "string" ? body.name : undefined,
      description: typeof body.description === "string" ? body.description : undefined,
      scenarioId:
        body.scenarioId === null
          ? null
          : typeof body.scenarioId === "string"
            ? body.scenarioId.trim() || null
            : undefined,
      startingScore: body.startingScore != null ? Number(body.startingScore) : undefined,
      checkIntervalSeconds: body.checkIntervalSeconds != null ? Number(body.checkIntervalSeconds) : undefined,
      redOpsMode: isExerciseRedOpsMode(body.redOpsMode) ? body.redOpsMode : undefined,
      accessPolicy: isExerciseAccessPolicy(body.accessPolicy) ? body.accessPolicy : undefined,
      controlRangeId:
        body.controlRangeId === null
          ? null
          : typeof body.controlRangeId === "string"
            ? body.controlRangeId.trim() || null
            : undefined,
      controlCalderaUrl:
        discovered?.calderaUrl
          ? discovered.calderaUrl
          : body.controlCalderaUrl === null
            ? null
            : typeof body.controlCalderaUrl === "string"
              ? body.controlCalderaUrl.trim() || null
              : undefined,
      controlCalderaApiKey:
        discovered?.calderaApiKey
          ? discovered.calderaApiKey
          : body.controlCalderaApiKey === null
            ? null
            : typeof body.controlCalderaApiKey === "string" && body.controlCalderaApiKey.trim()
              ? body.controlCalderaApiKey.trim()
              : undefined,
      controlCalderaTransport: isExerciseCalderaTransport(body.controlCalderaTransport)
        ? body.controlCalderaTransport
        : undefined,
      controlCalderaVmProxmoxId:
        discovered?.calderaVmProxmoxId != null
          ? discovered.calderaVmProxmoxId
          : body.controlCalderaVmProxmoxId === null
            ? null
            : body.controlCalderaVmProxmoxId != null && body.controlCalderaVmProxmoxId !== ""
              ? Number(body.controlCalderaVmProxmoxId)
              : undefined,
    })
    if (exercise.accessPolicy === "running_only" && exercise.status !== "running") {
      revokeExerciseCellVncSessions(id, "blue", "The exercise is not running")
    }
    if (touchesControlRange) {
      invalidateCalderaSlotSnapshotCache(id)
      invalidateExercisePresence(id)
    }
    logLuxRouteAction(request, gate.session, { detail: `exercise=${id} updated` })
    return NextResponse.json({ exercise, discovered })
  } catch (err) {
    const message = err instanceof Error ? err.message : "Could not update exercise."
    return NextResponse.json({ error: message }, { status: 400 })
  }
}

export async function DELETE(
  request: NextRequest,
  context: { params: Promise<{ id: string }> },
) {
  const admin = await requireAdmin(request)
  if (!admin.ok) return admin.response
  const disabled = exerciseDisabledResponse()
  if (disabled) return finishAdminResponse(disabled, admin)
  const { id } = await context.params
  await stopExerciseCaldera(id).catch(() => null)
  const deleted = deleteExerciseRecord(id)
  if (!deleted) {
    return finishAdminResponse(NextResponse.json({ error: "Exercise not found" }, { status: 404 }), admin)
  }
  revokeExerciseVncSessions(id, () => true, "The exercise was deleted")
  invalidateExercisePresence(id)
  logLuxRouteAction(request, admin.session, { detail: `exercise=${id} deleted` })
  return finishAdminResponse(NextResponse.json({ ok: true }), admin)
}
