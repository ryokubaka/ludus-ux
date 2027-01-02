import { NextRequest, NextResponse } from "next/server"
import { exerciseDisabledResponse } from "@/lib/exercise/enabled"
import { parseJsonBody, requireSession } from "@/lib/session/require-session"
import { resolveExerciseActor } from "@/lib/exercise/actor"
import { canRecordGrade, canSeeGrading, memberCanActOnSlot } from "@/lib/exercise/access"
import {
  getExerciseMember,
  getExerciseRecord,
  getExerciseRoeViolation,
  listExerciseRoeViolations,
  raiseExerciseRoeViolation,
  reviewExerciseRoeViolation,
} from "@/lib/exercise/store"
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
  if (!getExerciseRecord(id)) return NextResponse.json({ error: "Exercise not found" }, { status: 404 })
  const actor = await resolveExerciseActor(gate.session, request)
  const member = actor.isAdmin ? null : getExerciseMember(id, actor.username)
  if (!canSeeGrading(actor.isAdmin, member?.cell ?? null)) {
    return NextResponse.json({ error: "ROE violation review is restricted to white cell, control, and admins." }, { status: 403 })
  }
  const slotId = request.nextUrl.searchParams.get("slotId") || undefined
  const violations = listExerciseRoeViolations(id, slotId).filter((v) =>
    memberCanActOnSlot(actor.isAdmin, member, v.slotId),
  )
  return NextResponse.json({ violations })
}

export async function POST(
  request: NextRequest,
  context: { params: Promise<{ id: string }> },
) {
  const gate = await requireSession(request)
  if (!gate.ok) return gate.response
  const disabled = exerciseDisabledResponse()
  if (disabled) return disabled
  const { id } = await context.params
  if (!getExerciseRecord(id)) return NextResponse.json({ error: "Exercise not found" }, { status: 404 })
  const actor = await resolveExerciseActor(gate.session, request)
  const member = actor.isAdmin ? null : getExerciseMember(id, actor.username)
  const cell = member?.cell ?? null
  // White, Control, Red, and Admins may flag an observed Blue off-limit action for White Cell review.
  if (!actor.isAdmin && cell !== "white" && cell !== "control" && cell !== "red") {
    return NextResponse.json({ error: "Only white cell, red cell, exercise control, or admins can raise an ROE violation." }, { status: 403 })
  }

  const body = await parseJsonBody<{
    slotId?: unknown
    ruleId?: unknown
    label?: unknown
    severity?: unknown
    actorUsername?: unknown
    targetHost?: unknown
    details?: unknown
    pointsPenalty?: unknown
  }>(request)

  const slotId = typeof body.slotId === "string" && body.slotId.trim() ? body.slotId.trim() : null
  if (!memberCanActOnSlot(actor.isAdmin, member, slotId)) {
    return NextResponse.json({ error: "That slot is outside your exercise assignment." }, { status: 403 })
  }
  const ruleId = typeof body.ruleId === "string" && body.ruleId.trim() ? body.ruleId.trim() : "custom_roe_violation"
  const severity =
    body.severity === "critical" || body.severity === "high" || body.severity === "medium"
      ? body.severity
      : undefined

  try {
    const violation = raiseExerciseRoeViolation({
      exerciseId: id,
      slotId,
      ruleId,
      label: typeof body.label === "string" ? body.label : undefined,
      severity,
      source: "manual",
      actorUsername: typeof body.actorUsername === "string" ? body.actorUsername : null,
      targetHost: typeof body.targetHost === "string" ? body.targetHost : null,
      details: typeof body.details === "string" ? body.details : undefined,
      pointsPenalty:
        body.pointsPenalty != null && body.pointsPenalty !== "" ? Number(body.pointsPenalty) : undefined,
      createdBy: actor.username,
    })
    logLuxRouteAction(request, gate.session, {
      detail: `exercise=${id} raise_roe=${violation.id} rule=${violation.ruleId}`,
    })
    return NextResponse.json({ violation })
  } catch (err) {
    const message = err instanceof Error ? err.message : "Could not record ROE violation."
    return NextResponse.json({ error: message }, { status: 400 })
  }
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
  if (!getExerciseRecord(id)) return NextResponse.json({ error: "Exercise not found" }, { status: 404 })
  const actor = await resolveExerciseActor(gate.session, request)
  const member = actor.isAdmin ? null : getExerciseMember(id, actor.username)
  if (!canRecordGrade(actor.isAdmin, member?.cell ?? null)) {
    return NextResponse.json({ error: "Only white cell, exercise control, or admins can review ROE violations." }, { status: 403 })
  }

  const body = await parseJsonBody<{
    violationId?: unknown
    decision?: unknown
    pointsPenalty?: unknown
    reviewNote?: unknown
    queueBranchNotification?: unknown
  }>(request)

  const violationId = typeof body.violationId === "string" ? body.violationId.trim() : ""
  const decision = body.decision === "confirm" || body.decision === "dismiss" ? body.decision : null
  if (!violationId || !decision) {
    return NextResponse.json({ error: "violationId and decision (confirm or dismiss) are required." }, { status: 400 })
  }
  const existing = getExerciseRoeViolation(violationId)
  if (!existing || existing.exerciseId !== id) {
    return NextResponse.json({ error: "ROE violation not found." }, { status: 404 })
  }
  if (!memberCanActOnSlot(actor.isAdmin, member, existing.slotId)) {
    return NextResponse.json({ error: "That ROE violation is outside your exercise assignment." }, { status: 403 })
  }

  try {
    const result = reviewExerciseRoeViolation({
      exerciseId: id,
      violationId,
      decision,
      reviewedBy: actor.username,
      pointsPenalty:
        body.pointsPenalty != null && body.pointsPenalty !== "" ? Number(body.pointsPenalty) : undefined,
      reviewNote: typeof body.reviewNote === "string" ? body.reviewNote : null,
      queueBranchNotification: body.queueBranchNotification === true,
    })
    logLuxRouteAction(request, gate.session, {
      detail: `exercise=${id} review_roe=${violationId} decision=${decision} penalty=${result.violation.pointsPenalty} branch=${result.violation.playbookBranchApplied}`,
    })
    return NextResponse.json(result)
  } catch (err) {
    const message = err instanceof Error ? err.message : "Could not review ROE violation."
    return NextResponse.json({ error: message }, { status: 400 })
  }
}
