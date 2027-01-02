import { NextRequest, NextResponse } from "next/server"
import { exerciseDisabledResponse } from "@/lib/exercise/enabled"
import { requireSession, parseJsonBody } from "@/lib/session/require-session"
import { resolveExerciseActor } from "@/lib/exercise/actor"
import {
  canApproveEffect,
  canKillCaldera,
  canSendApprovedEffect,
  canSendEffect,
  memberCanActOnSlot,
} from "@/lib/exercise/access"
import {
  calderaDecideLink,
  calderaKillOperation,
  dispatchApprovedEffectToCaldera,
  invalidateCalderaSlotSnapshotCache,
  resolveCalderaTargetForSlot,
} from "@/lib/exercise/caldera-client"
import {
  decideExerciseEffect,
  getExerciseEffect,
  getExerciseMember,
  getExerciseRecord,
  getExerciseSlot,
  killExerciseEffect,
  markExerciseEffectFailed,
  sendExerciseEffect,
} from "@/lib/exercise/store"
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
  const body = await parseJsonBody<{ action?: unknown }>(request)
  const action = typeof body.action === "string" ? body.action : ""
  const exercise = getExerciseRecord(id)
  const isManualRed = exercise?.redOpsMode === "manual"
  const slot = effect.slotId ? getExerciseSlot(effect.slotId) : null

  if (action === "kill") {
    if (!canKillCaldera(actor.isAdmin, cell)) {
      return NextResponse.json({ error: "Only white cell, exercise control, or admins can kill an effect." }, { status: 403 })
    }
    let warning: string | undefined
    if (slot && effect.calderaOperationId && resolveCalderaTargetForSlot(slot)) {
      const stopped = await calderaKillOperation(slot, effect.calderaOperationId).catch((err: unknown) => ({
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      }))
      if (!stopped.ok) {
        console.warn(`[exercise] Caldera did not stop ${effect.calderaOperationId}: ${stopped.error}`)
        warning = `Caldera did not stop the operation: ${stopped.error || "no reason given"}`
      }
      invalidateCalderaSlotSnapshotCache(slot.id)
      invalidateCalderaSlotSnapshotCache(id)
    }
    const killed = killExerciseEffect(
      effectId,
      actor.username,
      isManualRed ? "Marked ended by white cell." : "Killed by white cell.",
    )
    logLuxRouteAction(request, gate.session, { detail: `exercise=${id} kill_effect=${effectId}` })
    return NextResponse.json({ effect: killed, warning })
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
    try {
      const dispatch = isManualRed
        ? { dispatchedViaCaldera: false, calderaOperationId: null, calderaLinkId: null, error: null }
        : await dispatchApprovedEffectToCaldera(effect, slot)
      if (dispatch.error) {
        const failed = markExerciseEffectFailed(effectId, dispatch.error)
        return NextResponse.json({ effect: failed, error: dispatch.error }, { status: 502 })
      }
      const sent = sendExerciseEffect(effectId, {
        sentBy: actor.username,
        calderaOperationId: dispatch.calderaOperationId,
        calderaLinkId: dispatch.calderaLinkId,
        note: isManualRed
          ? "Manual Red Cell objective logged as executed."
          : dispatch.dispatchedViaCaldera
            ? "Approved effect dispatched to Caldera."
            : "Approved effect recorded as sent.",
      })
      if (slot && dispatch.dispatchedViaCaldera) {
        invalidateCalderaSlotSnapshotCache(slot.id)
        invalidateCalderaSlotSnapshotCache(id)
      }
      logLuxRouteAction(request, gate.session, {
        detail: `exercise=${id} send_effect=${effectId} caldera=${dispatch.dispatchedViaCaldera}`,
      })
      return NextResponse.json({ effect: sent, dispatchedViaCaldera: dispatch.dispatchedViaCaldera })
    } catch (err) {
      const message = err instanceof Error ? err.message : "Could not send that effect."
      return NextResponse.json({ error: message }, { status: 409 })
    }
  }

  if (action !== "approve" && action !== "reject") {
    return NextResponse.json({ error: "Action must be approve, reject, send, or kill." }, { status: 400 })
  }
  if (!canApproveEffect(actor.isAdmin, cell)) {
    return NextResponse.json({ error: "Only white cell, exercise control, or admins can decide an effect." }, { status: 403 })
  }

  try {
    if (action === "reject") {
      if (slot && effect.calderaOperationId && effect.calderaLinkId && resolveCalderaTargetForSlot(slot)) {
        const discarded = await calderaDecideLink(slot, effect.calderaOperationId, effect.calderaLinkId, "discard").catch(
          (err: unknown) => ({ ok: false, error: err instanceof Error ? err.message : String(err) }),
        )
        if (!discarded.ok) console.warn(`[exercise] Caldera did not discard a rejected step: ${discarded.error}`)
        invalidateCalderaSlotSnapshotCache(slot.id)
        invalidateCalderaSlotSnapshotCache(id)
      }
      const rejected = decideExerciseEffect({ effectId, decidedBy: actor.username, decision: "reject" })
      logLuxRouteAction(request, gate.session, { detail: `exercise=${id} reject_effect=${effectId}` })
      return NextResponse.json({ effect: rejected })
    }

    // Strict 2-stage workflow: approval ONLY transitions pending -> approved.
    // Red cell (or an admin) then explicitly sends/executes the approved effect.
    const approved = decideExerciseEffect({ effectId, decidedBy: actor.username, decision: "approve" })
    logLuxRouteAction(request, gate.session, { detail: `exercise=${id} approve_effect=${effectId}` })
    return NextResponse.json({ effect: approved })
  } catch (err) {
    const message = err instanceof Error ? err.message : "Could not decide that effect."
    return NextResponse.json({ error: message }, { status: 409 })
  }
}
