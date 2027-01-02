import { NextRequest, NextResponse } from "next/server"
import { exerciseDisabledResponse } from "@/lib/exercise/enabled"
import { requireSession, parseJsonBody } from "@/lib/session/require-session"
import { resolveExerciseActor } from "@/lib/exercise/actor"
import {
  canApproveEffect,
  canChooseEffect,
  canKillCaldera,
  canSendApprovedEffect,
  canSendEffect,
  memberCanActOnSlot,
} from "@/lib/exercise/access"
import {
  discardRejectedLink,
  sendApprovedExerciseEffect,
  stopExerciseEffect,
} from "@/lib/exercise/effect-actions"
import { retryEffect, scheduleEffect, voidEffect, withdrawEffect } from "@/lib/exercise/effect-flow"
import { markEffectPrevented } from "@/lib/exercise/flow-store"
import { decideExerciseEffect, getExerciseEffect, getExerciseMember, getExerciseRecord } from "@/lib/exercise/store"
import { effectProposalBlock } from "@/lib/exercise/types"
import { logLuxRouteAction } from "@/lib/lux/lux-api-audit"

export async function POST(
  request: NextRequest,
  context: { params: Promise<{ id: string; effectId: string }> },
) {
  const gate = await requireSession(request)
  if (!gate.ok) return gate.response
  const disabled = exerciseDisabledResponse()
  if (disabled) return disabled
  const { id, effectId } = await context.params
  const effect = getExerciseEffect(effectId)
  if (!effect || effect.exerciseId !== id) {
    return NextResponse.json({ error: "Effect not found" }, { status: 404 })
  }
  const actor = await resolveExerciseActor(gate.session, request)
  const member = actor.isAdmin ? null : getExerciseMember(id, actor.username)
  const cell = member?.cell ?? null
  if (!memberCanActOnSlot(actor.isAdmin, member, effect.slotId)) {
    return NextResponse.json({ error: "That effect is outside your exercise assignment." }, { status: 403 })
  }
  const body = await parseJsonBody<{ action?: unknown; note?: unknown; atMs?: unknown }>(request)
  const action = typeof body.action === "string" ? body.action : ""
  const note = typeof body.note === "string" ? body.note : null
  const exercise = getExerciseRecord(id)
  if (!exercise) return NextResponse.json({ error: "Exercise not found" }, { status: 404 })
  if (effect.archivedAt) {
    return NextResponse.json({ error: "That effect was archived when the team range was reset." }, { status: 409 })
  }

  if (action === "kill") {
    if (!canKillCaldera(actor.isAdmin, cell)) {
      return NextResponse.json({ error: "Only white cell, exercise control, or admins can kill an effect." }, { status: 403 })
    }
    if (["rejected", "killed", "failed", "withdrawn", "voided"].includes(effect.status)) {
      return NextResponse.json({ error: "That effect is already closed." }, { status: 409 })
    }
    const stopped = await stopExerciseEffect(
      effect,
      actor.username,
      exercise.redOpsMode === "manual" ? "Marked ended by white cell." : "Killed by white cell.",
    )
    logLuxRouteAction(request, gate.session, { detail: `exercise=${id} kill_effect=${effectId}` })
    return NextResponse.json(stopped)
  }

  if (action === "send") {
    if (!canSendApprovedEffect(actor.isAdmin, cell)) {
      return NextResponse.json(
        { error: "Only red cell or LUX admins can execute an approved effect. White cell approves only." },
        { status: 403 },
      )
    }
    if (!canSendEffect(effect.status)) {
      return NextResponse.json({ error: "An unapproved effect cannot be sent." }, { status: 409 })
    }
    const outcome = await sendApprovedExerciseEffect(effectId, actor.username)
    if (!outcome.ok) {
      return NextResponse.json({ effect: outcome.effect, error: outcome.error }, { status: outcome.status })
    }
    logLuxRouteAction(request, gate.session, {
      detail: `exercise=${id} send_effect=${effectId} caldera=${outcome.dispatchedViaCaldera}`,
    })
    return NextResponse.json({ effect: outcome.effect, dispatchedViaCaldera: outcome.dispatchedViaCaldera })
  }

  const by = actor.username
  const flowActions: Record<string, [boolean, () => unknown]> = {
    withdraw: [canChooseEffect(actor.isAdmin, cell), async () => ({ effect: await withdrawEffect(effect, by, note) })],
    retry: [canChooseEffect(actor.isAdmin, cell) || canApproveEffect(actor.isAdmin, cell), async () => ({ effect: await retryEffect(effect, by) })],
    schedule: [canSendApprovedEffect(actor.isAdmin, cell), () => ({ effect: scheduleEffect(effect, body.atMs == null ? null : Number(body.atMs), by) })],
    void: [canApproveEffect(actor.isAdmin, cell), () => voidEffect(effect, by, note ?? "")],
    prevent: [canApproveEffect(actor.isAdmin, cell), () => ({ effect: markEffectPrevented(effect, by, note) })],
  }
  if (Object.hasOwn(flowActions, action)) {
    const [allowed, run] = flowActions[action]!
    if (!allowed) return NextResponse.json({ error: "Your cell cannot do that." }, { status: 403 })
    try {
      const result = await run()
      logLuxRouteAction(request, gate.session, { detail: `exercise=${id} ${action}_effect=${effectId}` })
      return NextResponse.json(result)
    } catch (err) {
      return NextResponse.json({ error: err instanceof Error ? err.message : "Could not apply that action." }, { status: 409 })
    }
  }

  if (action !== "approve" && action !== "reject") {
    return NextResponse.json({ error: "Action must be approve, reject, send, kill, withdraw, retry, schedule, void, or prevent." }, { status: 400 })
  }
  if (!canApproveEffect(actor.isAdmin, cell)) {
    return NextResponse.json({ error: "Only white cell, exercise control, or admins can decide an effect." }, { status: 403 })
  }
  const blocked = action === "approve" ? effectProposalBlock(exercise) : null
  if (blocked) return NextResponse.json({ error: blocked }, { status: 409 })

  try {
    // Strict 2-stage workflow: approval ONLY transitions pending -> approved.
    // Red cell (or an admin) then explicitly sends/executes the approved effect.
    const decided = decideExerciseEffect({ effectId, decidedBy: actor.username, decision: action, note })
    if (action === "reject") await discardRejectedLink(decided)
    logLuxRouteAction(request, gate.session, { detail: `exercise=${id} ${action}_effect=${effectId}` })
    return NextResponse.json({ effect: decided })
  } catch (err) {
    const message = err instanceof Error ? err.message : "Could not decide that effect."
    return NextResponse.json({ error: message }, { status: 409 })
  }
}
