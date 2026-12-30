import { NextRequest, NextResponse } from "next/server"
import { exerciseDisabledResponse } from "@/lib/exercise/enabled"
import { parseJsonBody, requireSession } from "@/lib/session/require-session"
import { resolveExerciseActor } from "@/lib/exercise/actor"
import { canSeeGrading, memberCanActOnSlot } from "@/lib/exercise/access"
import {
  getExerciseMember,
  getExerciseRecord,
  insertExerciseCandidateAlert,
  listExerciseCandidateAlerts,
} from "@/lib/exercise/store"
import { logLuxRouteAction } from "@/lib/lux/lux-api-audit"

/**
 * Blue-side candidate alerts (e.g. from Security Onion or Velociraptor).
 * Strictly separated from red ground truth and grading calculations.
 */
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
    return NextResponse.json({ error: "Candidate alerts view is restricted to white cell, control, and admins." }, { status: 403 })
  }
  const slotId = request.nextUrl.searchParams.get("slotId") || undefined
  const alerts = listExerciseCandidateAlerts(id, slotId).filter((a) => memberCanActOnSlot(actor.isAdmin, member, a.slotId))
  return NextResponse.json({ alerts })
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
  if (!canSeeGrading(actor.isAdmin, member?.cell ?? null)) {
    return NextResponse.json({ error: "Only white cell, exercise control, or admins can ingest candidate alerts." }, { status: 403 })
  }
  const body = await parseJsonBody<{
    slotId?: unknown
    source?: unknown
    severity?: unknown
    title?: unknown
    host?: unknown
    details?: unknown
  }>(request)

  const sev =
    body.severity === "low" || body.severity === "high" || body.severity === "critical"
      ? body.severity
      : "medium"
  const slotId = typeof body.slotId === "string" ? body.slotId : ""
  if (!memberCanActOnSlot(actor.isAdmin, member, slotId)) {
    return NextResponse.json({ error: "That slot is outside your exercise assignment." }, { status: 403 })
  }
  try {
    const alert = insertExerciseCandidateAlert({
      exerciseId: id,
      slotId,
      source: typeof body.source === "string" ? body.source : "manual",
      severity: sev,
      title: typeof body.title === "string" ? body.title : "",
      host: typeof body.host === "string" ? body.host : null,
      details:
        body.details && typeof body.details === "object" && !Array.isArray(body.details)
          ? (body.details as Record<string, unknown>)
          : null,
    })
    logLuxRouteAction(request, gate.session, { detail: `exercise=${id} candidate_alert=${alert.id}` })
    return NextResponse.json({ alert })
  } catch (err) {
    const message = err instanceof Error ? err.message : "Could not record candidate alert."
    return NextResponse.json({ error: message }, { status: 400 })
  }
}
