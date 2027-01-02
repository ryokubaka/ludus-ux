import { NextRequest, NextResponse } from "next/server"
import { exerciseDisabledResponse } from "@/lib/exercise/enabled"
import { requireSession, parseJsonBody } from "@/lib/session/require-session"
import { resolveExerciseActor } from "@/lib/exercise/actor"
import { canChooseEffect, canSeeEffects, canSeeGrading, memberCanActOnSlot } from "@/lib/exercise/access"
import { proposeExerciseEffect } from "@/lib/exercise/effect-actions"
import {
  getExerciseMember,
  getExerciseRecord,
  listExerciseEffects,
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
  if (!canSeeEffects(actor.isAdmin, member?.cell ?? null)) {
    return NextResponse.json({ error: "Effects are not available to this cell." }, { status: 403 })
  }
  const slotId = request.nextUrl.searchParams.get("slotId") || undefined
  const grading = canSeeGrading(actor.isAdmin, member?.cell ?? null)
  const effects = listExerciseEffects(id, slotId)
    .filter((fx) => memberCanActOnSlot(actor.isAdmin, member, fx.slotId))
    .map((fx) => (grading ? fx : { ...fx, detectedAt: null }))
  return NextResponse.json({ effects })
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
  if (!canChooseEffect(actor.isAdmin, member?.cell ?? null)) {
    return NextResponse.json({ error: "Only red cell or LUX admins can choose an effect." }, { status: 403 })
  }

  const body = await parseJsonBody<{
    slotId?: unknown
    catalogId?: unknown
    label?: unknown
    mitreTactic?: unknown
    mitreTechnique?: unknown
    targetProxmoxId?: unknown
    params?: unknown
    calderaOperationId?: unknown
    calderaLinkId?: unknown
    calderaAdversaryId?: unknown
    calderaAbilityId?: unknown
    calderaAgentPaw?: unknown
    byHand?: unknown
  }>(request)

  const params =
    body.params && typeof body.params === "object" && !Array.isArray(body.params)
      ? Object.fromEntries(
          Object.entries(body.params as Record<string, unknown>)
            .map(([k, v]) => [k, String(v ?? "").trim()])
            .filter(([k, v]) => Boolean(k) && Boolean(v)),
        )
      : null

  const requestedSlotId = typeof body.slotId === "string" && body.slotId.trim() ? body.slotId.trim() : null
  if (member?.slotId && requestedSlotId && requestedSlotId !== member.slotId) {
    return NextResponse.json({ error: "That slot is outside your exercise assignment." }, { status: 403 })
  }

  const catalogId = typeof body.catalogId === "string" ? body.catalogId : ""
  const text = (value: unknown, max = 200) => (typeof value === "string" ? value.trim().slice(0, max) || null : null)

  try {
    const effect = await proposeExerciseEffect({
      exerciseId: id,
      slotId: member?.slotId ?? requestedSlotId,
      catalogId,
      label: text(body.label) ?? undefined,
      mitreTactic: text(body.mitreTactic, 120),
      mitreTechnique: text(body.mitreTechnique, 120),
      chosenBy: actor.username,
      targetProxmoxId:
        body.targetProxmoxId == null || body.targetProxmoxId === ""
          ? null
          : Number(body.targetProxmoxId),
      params,
      calderaOperationId: text(body.calderaOperationId),
      calderaLinkId: text(body.calderaLinkId),
      calderaAdversaryId: text(body.calderaAdversaryId),
      calderaAbilityId: text(body.calderaAbilityId),
      calderaAgentPaw: text(body.calderaAgentPaw),
      byHand: body.byHand === true,
    })
    logLuxRouteAction(request, gate.session, {
      detail: `exercise=${id} choose_effect=${effect.id} catalog=${effect.catalogId}`,
    })
    return NextResponse.json({ effect })
  } catch (err) {
    const message = err instanceof Error ? err.message : "Could not record that effect."
    return NextResponse.json({ error: message }, { status: 400 })
  }
}
