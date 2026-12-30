import { NextRequest, NextResponse } from "next/server"
import { exerciseDisabledResponse } from "@/lib/exercise/enabled"
import { parseJsonBody, requireSession } from "@/lib/session/require-session"
import { resolveExerciseActor } from "@/lib/exercise/actor"
import { canChooseEffect, canKillCaldera, canSeeEffects, memberCanActOnSlot } from "@/lib/exercise/access"
import {
  calderaCreateManualOperation,
  calderaKillAllOperations,
  calderaKillOperation,
  calderaListAbilities,
  calderaListAdversaries,
  calderaListAgents,
  calderaListOperations,
} from "@/lib/exercise/caldera-client"
import {
  chooseExerciseEffect,
  getExerciseMember,
  getExerciseSlot,
  killExerciseEffect,
  listExerciseEffects,
} from "@/lib/exercise/store"
import { logLuxRouteAction } from "@/lib/lux/lux-api-audit"

export async function GET(
  request: NextRequest,
  context: { params: Promise<{ id: string; slotId: string }> },
) {
  const gate = await requireSession(request)
  if (!gate.ok) return gate.response
  const disabled = exerciseDisabledResponse()
  if (disabled) return disabled
  const { id, slotId } = await context.params
  const slot = getExerciseSlot(slotId)
  if (!slot || slot.exerciseId !== id) {
    return NextResponse.json({ error: "Slot not found" }, { status: 404 })
  }
  const actor = await resolveExerciseActor(gate.session, request)
  const member = actor.isAdmin ? null : getExerciseMember(id, actor.username)
  const cell = member?.cell ?? null
  if (!canSeeEffects(actor.isAdmin, cell) || !memberCanActOnSlot(actor.isAdmin, member, slotId)) {
    return NextResponse.json({ error: "Caldera is not available to this cell." }, { status: 403 })
  }
  if (!slot.calderaUrl || !slot.calderaHasApiKey) {
    return NextResponse.json({
      configured: false,
      agents: [],
      adversaries: [],
      abilities: [],
      operations: [],
    })
  }

  const [agentsRes, advRes, abRes, opsRes] = await Promise.all([
    calderaListAgents(slot),
    calderaListAdversaries(slot),
    calderaListAbilities(slot),
    calderaListOperations(slot),
  ])

  const firstErr =
    (!agentsRes.ok && agentsRes.error) ||
    (!opsRes.ok && opsRes.error) ||
    (!advRes.ok && advRes.error) ||
    null

  return NextResponse.json({
    configured: true,
    reachable: agentsRes.ok,
    error: firstErr,
    agents: agentsRes.ok && Array.isArray(agentsRes.data) ? agentsRes.data : [],
    adversaries: advRes.ok && Array.isArray(advRes.data) ? advRes.data : [],
    abilities: abRes.ok && Array.isArray(abRes.data) ? abRes.data.slice(0, 200) : [],
    operations: opsRes.ok && Array.isArray(opsRes.data) ? opsRes.data : [],
  })
}

export async function POST(
  request: NextRequest,
  context: { params: Promise<{ id: string; slotId: string }> },
) {
  const gate = await requireSession(request)
  if (!gate.ok) return gate.response
  const disabled = exerciseDisabledResponse()
  if (disabled) return disabled
  const { id, slotId } = await context.params
  const slot = getExerciseSlot(slotId)
  if (!slot || slot.exerciseId !== id) {
    return NextResponse.json({ error: "Slot not found" }, { status: 404 })
  }
  const actor = await resolveExerciseActor(gate.session, request)
  const member = actor.isAdmin ? null : getExerciseMember(id, actor.username)
  const cell = member?.cell ?? null
  if (!memberCanActOnSlot(actor.isAdmin, member, slotId)) {
    return NextResponse.json({ error: "That slot is outside your exercise assignment." }, { status: 403 })
  }
  const body = await parseJsonBody<{
    action?: unknown
    operationId?: unknown
    adversaryId?: unknown
    name?: unknown
    group?: unknown
  }>(request)
  const action = typeof body.action === "string" ? body.action : ""

  if (action === "kill" || action === "kill_all") {
    if (!canKillCaldera(actor.isAdmin, cell)) {
      return NextResponse.json({ error: "Only white cell, exercise control, or admins can kill Caldera operations." }, { status: 403 })
    }
    if (action === "kill" && typeof body.operationId === "string" && body.operationId.trim()) {
      const res = await calderaKillOperation(slot, body.operationId.trim())
      for (const fx of listExerciseEffects(id, slotId)) {
        if (fx.calderaOperationId === body.operationId.trim() && (fx.status === "pending" || fx.status === "approved")) {
          killExerciseEffect(fx.id, actor.username, "Caldera operation killed by white cell.")
        }
      }
      logLuxRouteAction(request, gate.session, { detail: `slot=${slotId} caldera kill op=${body.operationId}` })
      if (!res.ok) return NextResponse.json({ error: res.error || "Kill failed" }, { status: 502 })
      return NextResponse.json({ ok: true, operation: res.data })
    }
    const res = await calderaKillAllOperations(slot)
    for (const fx of listExerciseEffects(id, slotId)) {
      if (fx.status === "pending" || fx.status === "approved") {
        killExerciseEffect(fx.id, actor.username, "All Caldera operations killed by white cell.")
      }
    }
    logLuxRouteAction(request, gate.session, { detail: `slot=${slotId} caldera kill_all count=${res.killed.length}` })
    return NextResponse.json(res, { status: res.ok ? 200 : 502 })
  }

  if (action === "start_manual_operation") {
    if (!canChooseEffect(actor.isAdmin, cell)) {
      return NextResponse.json({ error: "Only red cell or admins can start a manual-mode Caldera operation." }, { status: 403 })
    }
    const adversaryId = typeof body.adversaryId === "string" ? body.adversaryId.trim() : ""
    if (!adversaryId) {
      return NextResponse.json({ error: "adversaryId is required." }, { status: 400 })
    }
    const opName =
      typeof body.name === "string" && body.name.trim()
        ? body.name.trim()
        : `LUX-${slot.rangeId}-${Date.now().toString(36)}`
    const created = await calderaCreateManualOperation(slot, {
      name: opName,
      adversaryId,
      group: typeof body.group === "string" ? body.group.trim() : "",
    })
    if (!created.ok || !created.data) {
      return NextResponse.json({ error: created.error || "Could not start manual Caldera operation." }, { status: 502 })
    }
    logLuxRouteAction(request, gate.session, { detail: `slot=${slotId} caldera manual_op=${created.data.id}` })
    return NextResponse.json({ operation: created.data })
  }

  if (action === "sync_pending_links") {
    if (!canSeeEffects(actor.isAdmin, cell)) {
      return NextResponse.json({ error: "Not permitted." }, { status: 403 })
    }
    const ops = await calderaListOperations(slot)
    if (!ops.ok || !Array.isArray(ops.data)) {
      return NextResponse.json({ error: ops.error || "Could not fetch Caldera operations." }, { status: 502 })
    }
    const existingLinks = new Set(
      listExerciseEffects(id, slotId)
        .map((fx) => fx.calderaLinkId)
        .filter((x): x is string => Boolean(x)),
    )
    const imported = []
    for (const op of ops.data) {
      if (op.state !== "running") continue
      for (const link of op.chain || []) {
        // Status -1 in Caldera = paused / waiting for manual approval!
        if (link.status !== -1 || existingLinks.has(link.id)) continue
        const fx = chooseExerciseEffect({
          exerciseId: id,
          slotId,
          catalogId: `caldera:${link.ability?.ability_id || link.id}`,
          label: link.ability?.name || `Caldera link ${link.id.slice(0, 8)}`,
          mitreTactic: link.ability?.tactic || null,
          mitreTechnique: link.ability?.technique_id || null,
          chosenBy: actor.username,
          calderaOperationId: op.id,
          calderaLinkId: link.id,
          calderaAbilityId: link.ability?.ability_id || null,
          calderaAgentPaw: link.paw || null,
        })
        imported.push(fx)
      }
    }
    return NextResponse.json({ imported })
  }

  return NextResponse.json(
    { error: "Action must be start_manual_operation, sync_pending_links, kill, or kill_all." },
    { status: 400 },
  )
}
