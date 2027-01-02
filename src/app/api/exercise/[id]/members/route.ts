import { NextRequest, NextResponse } from "next/server"
import { exerciseDisabledResponse } from "@/lib/exercise/enabled"
import { parseJsonBody, requireSession } from "@/lib/session/require-session"
import { resolveExerciseActor } from "@/lib/exercise/actor"
import { canControlExercise, memberCanActOnSlot } from "@/lib/exercise/access"
import { canonicalExerciseUsername } from "@/lib/exercise/identity"
import { isExerciseCell } from "@/lib/exercise/types"
import {
  getExerciseMember,
  getExerciseRecord,
  removeExerciseMember,
  setExerciseMember,
} from "@/lib/exercise/store"
import { revokeExerciseVncSessions } from "@/lib/proxmox/vnc-token-store"
import { logLuxRouteAction } from "@/lib/lux/lux-api-audit"

export async function POST(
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
  const actorMember = actor.isAdmin ? null : getExerciseMember(id, actor.username)
  if (!canControlExercise(actor.isAdmin, actorMember?.cell ?? null)) {
    return NextResponse.json({ error: "Only exercise control or LUX admins can assign users." }, { status: 403 })
  }

  const body = await parseJsonBody<{ username?: unknown; cell?: unknown; slotId?: unknown }>(request)
  const username = typeof body.username === "string" ? canonicalExerciseUsername(body.username) : ""
  if (!isExerciseCell(body.cell)) {
    return NextResponse.json({ error: "Cell must be blue, red, white, or control." }, { status: 400 })
  }
  const slotId = typeof body.slotId === "string" && body.slotId.trim() ? body.slotId.trim() : null
  const existing = getExerciseMember(id, username)
  if (
    !memberCanActOnSlot(actor.isAdmin, actorMember, slotId) ||
    (existing && !memberCanActOnSlot(actor.isAdmin, actorMember, existing.slotId))
  ) {
    return NextResponse.json({ error: "You can only assign members within your own slot." }, { status: 403 })
  }
  try {
    const member = setExerciseMember(id, username, body.cell, slotId)
    if (existing && (existing.cell !== member.cell || existing.slotId !== member.slotId)) {
      revokeExerciseVncSessions(id, (s) => s.exerciseUser === member.username, "Your exercise assignment changed")
    }
    logLuxRouteAction(request, gate.session, {
      detail: `exercise=${id} member=${member.username} cell=${member.cell} slot=${member.slotId ?? "all"}`,
    })
    return NextResponse.json({ member })
  } catch (err) {
    const message = err instanceof Error ? err.message : "Could not assign that user."
    return NextResponse.json({ error: message }, { status: 400 })
  }
}

export async function DELETE(
  request: NextRequest,
  context: { params: Promise<{ id: string }> },
) {
  const gate = await requireSession(request)
  if (!gate.ok) return gate.response
  const disabled = exerciseDisabledResponse()
  if (disabled) return disabled
  const { id } = await context.params
  const actor = await resolveExerciseActor(gate.session, request)
  const actorMember = actor.isAdmin ? null : getExerciseMember(id, actor.username)
  if (!canControlExercise(actor.isAdmin, actorMember?.cell ?? null)) {
    return NextResponse.json({ error: "Only exercise control or LUX admins can remove users." }, { status: 403 })
  }
  const username = request.nextUrl.searchParams.get("username") || ""
  const existing = getExerciseMember(id, username)
  if (existing && !memberCanActOnSlot(actor.isAdmin, actorMember, existing.slotId)) {
    return NextResponse.json({ error: "You can only remove members within your own slot." }, { status: 403 })
  }
  removeExerciseMember(id, username)
  if (existing) revokeExerciseVncSessions(id, (s) => s.exerciseUser === existing.username, "You were removed from the exercise")
  logLuxRouteAction(request, gate.session, { detail: `exercise=${id} remove_member=${username}` })
  return NextResponse.json({ ok: true })
}
