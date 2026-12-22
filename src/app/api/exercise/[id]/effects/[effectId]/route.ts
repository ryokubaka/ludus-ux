import { NextRequest, NextResponse } from "next/server"
import { requireSession, parseJsonBody } from "@/lib/session/require-session"
import { resolveExerciseActor } from "@/lib/exercise/actor"
import { canApproveEffect, canSendEffect } from "@/lib/exercise/access"
import {
  approveAndSendExerciseEffect,
  decideExerciseEffect,
  getExerciseEffect,
  getExerciseMemberCell,
  sendExerciseEffect,
} from "@/lib/exercise/store"

export async function POST(
  request: NextRequest,
  context: { params: Promise<{ id: string; effectId: string }> },
) {
  const gate = await requireSession(request)
  if (!gate.ok) return gate.response
  const { id, effectId } = await context.params
  const effect = getExerciseEffect(effectId)
  if (!effect || effect.exerciseId !== id) {
    return NextResponse.json({ error: "Effect not found" }, { status: 404 })
  }
  const actor = await resolveExerciseActor(gate.session, request)
  const cell = actor.isAdmin ? null : getExerciseMemberCell(id, actor.username)
  const body = await parseJsonBody<{ action?: unknown }>(request)
  const action = typeof body.action === "string" ? body.action : ""

  if (action === "send") {
    if (!canApproveEffect(actor.isAdmin, cell)) {
      return NextResponse.json({ error: "Only white cell or a LUX admin can send an effect." }, { status: 403 })
    }
    if (!canSendEffect(effect.status) && effect.status !== "approved") {
      return NextResponse.json({ error: "An unapproved effect cannot be sent." }, { status: 409 })
    }
    try {
      const sent = sendExerciseEffect(effectId)
      return NextResponse.json({ effect: sent })
    } catch (err) {
      const message = err instanceof Error ? err.message : "Could not send that effect."
      return NextResponse.json({ error: message }, { status: 409 })
    }
  }

  if (action !== "approve" && action !== "reject") {
    return NextResponse.json({ error: "Action must be approve, reject, or send." }, { status: 400 })
  }
  if (!canApproveEffect(actor.isAdmin, cell)) {
    return NextResponse.json({ error: "Only white cell or a LUX admin can approve an effect." }, { status: 403 })
  }

  try {
    if (action === "reject") {
      const rejected = decideExerciseEffect({ effectId, decidedBy: actor.username, decision: "reject" })
      return NextResponse.json({ effect: rejected })
    }
    const sent = approveAndSendExerciseEffect(effectId, actor.username)
    return NextResponse.json({ effect: sent })
  } catch (err) {
    const message = err instanceof Error ? err.message : "Could not decide that effect."
    return NextResponse.json({ error: message }, { status: 409 })
  }
}
