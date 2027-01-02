import { NextRequest, NextResponse } from "next/server"
import { exerciseDisabledResponse } from "@/lib/exercise/enabled"
import { parseJsonBody, requireSession } from "@/lib/session/require-session"
import { resolveExerciseActor } from "@/lib/exercise/actor"
import { canAcknowledgeInject, canManageClockAndInjects, canRescindInjectAck, canSeeInject, memberCanActOnSlot } from "@/lib/exercise/access"
import {
  createExerciseInject,
  getExerciseMember,
  getExerciseRecord,
  listExerciseInjects,
  updateExerciseInjectStatus,
} from "@/lib/exercise/store"
import { injectForTeam, isExerciseInjectAudience } from "@/lib/exercise/types"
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
  if (!actor.isAdmin && !member) {
    return NextResponse.json({ error: "Not assigned to this exercise." }, { status: 403 })
  }
  const staff = canManageClockAndInjects(actor.isAdmin, member?.cell ?? null)
  const visible = listExerciseInjects(id)
    .filter((inj) => canSeeInject(actor.isAdmin, member?.cell ?? null, member?.slotId ?? null, inj))
    .map((inj) => {
      if (!inj.acks) return inj
      if (!staff) return injectForTeam(inj, member?.slotId ?? null)
      return { ...inj, acks: inj.acks.filter((a) => memberCanActOnSlot(actor.isAdmin, member, a.slotId)) }
    })
  return NextResponse.json({ injects: visible })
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
  if (!canManageClockAndInjects(actor.isAdmin, member?.cell ?? null)) {
    return NextResponse.json({ error: "Only white cell, exercise control, or admins can create injects." }, { status: 403 })
  }
  const body = await parseJsonBody<{
    slotId?: unknown
    title?: unknown
    body?: unknown
    audience?: unknown
    offsetMinutes?: unknown
    deliverImmediately?: unknown
  }>(request)

  const audience = isExerciseInjectAudience(body.audience) ? body.audience : "blue"
  const slotId = typeof body.slotId === "string" && body.slotId.trim() ? body.slotId.trim() : null
  if (!memberCanActOnSlot(actor.isAdmin, member, slotId)) {
    return NextResponse.json({ error: "That slot is outside your exercise assignment." }, { status: 403 })
  }
  try {
    const inject = createExerciseInject({
      exerciseId: id,
      slotId,
      title: typeof body.title === "string" ? body.title : "",
      body: typeof body.body === "string" ? body.body : "",
      audience,
      offsetMinutes: body.offsetMinutes == null || body.offsetMinutes === "" ? null : Number(body.offsetMinutes),
      createdBy: actor.username,
      deliverImmediately: body.deliverImmediately === true,
    })
    logLuxRouteAction(request, gate.session, { detail: `exercise=${id} create_inject=${inject.id}` })
    return NextResponse.json({ inject })
  } catch (err) {
    const message = err instanceof Error ? err.message : "Could not create inject."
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
  if (!actor.isAdmin && !member) {
    return NextResponse.json({ error: "Not assigned to this exercise." }, { status: 403 })
  }

  const body = await parseJsonBody<{ injectId?: unknown; action?: unknown; slotId?: unknown }>(request)
  const injectId = typeof body.injectId === "string" ? body.injectId : ""
  const action = body.action
  if (!injectId || (action !== "deliver" && action !== "cancel" && action !== "acknowledge" && action !== "rescind_ack")) {
    return NextResponse.json({ error: "injectId and action (deliver, cancel, acknowledge, rescind_ack) are required." }, { status: 400 })
  }

  if ((action === "deliver" || action === "cancel") && !canManageClockAndInjects(actor.isAdmin, member?.cell ?? null)) {
    return NextResponse.json({ error: "Only white cell, exercise control, or admins can deliver or cancel injects." }, { status: 403 })
  }

  const stored = listExerciseInjects(id).find((inj) => inj.id === injectId)
  if (!stored || !canSeeInject(actor.isAdmin, member?.cell ?? null, member?.slotId ?? null, stored)) {
    return NextResponse.json({ error: "Inject not found." }, { status: 404 })
  }
  const isBlue = !actor.isAdmin && member?.cell === "blue"
  const teamSlotId = stored.acks
    ? isBlue
      ? member.slotId
      : typeof body.slotId === "string" && body.slotId
        ? body.slotId
        : (member?.slotId ?? null)
    : null
  if (action === "rescind_ack" && stored.acks && !memberCanActOnSlot(actor.isAdmin, member, teamSlotId)) {
    return NextResponse.json({ error: "That acknowledgement is outside your exercise assignment." }, { status: 403 })
  }
  const target = injectForTeam(stored, teamSlotId)
  if (action === "acknowledge" && !canAcknowledgeInject(actor.isAdmin, member?.cell ?? null, target)) {
    return NextResponse.json({ error: "Only the notification's recipients can acknowledge it." }, { status: 403 })
  }
  if (action === "rescind_ack" && !canRescindInjectAck(actor.isAdmin, member?.cell ?? null, actor.username, target)) {
    return NextResponse.json({ error: "You cannot rescind this acknowledgement." }, { status: 403 })
  }
  if ((action === "deliver" || action === "cancel") && !memberCanActOnSlot(actor.isAdmin, member, target.slotId)) {
    return NextResponse.json({ error: "That inject is outside your exercise assignment." }, { status: 403 })
  }

  try {
    const updated = updateExerciseInjectStatus(id, injectId, action, actor.username, target, teamSlotId)
    const inject = isBlue
      ? injectForTeam(updated, teamSlotId)
      : updated.acks
        ? { ...updated, acks: updated.acks.filter((a) => memberCanActOnSlot(actor.isAdmin, member, a.slotId)) }
        : updated
    logLuxRouteAction(request, gate.session, { detail: `exercise=${id} inject=${injectId} action=${action}` })
    return NextResponse.json({ inject })
  } catch (err) {
    const message = err instanceof Error ? err.message : "Could not update inject."
    return NextResponse.json({ error: message }, { status: 400 })
  }
}
