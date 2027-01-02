import { NextRequest, NextResponse } from "next/server"
import { exerciseDisabledResponse } from "@/lib/exercise/enabled"
import { parseJsonBody, requireSession } from "@/lib/session/require-session"
import { resolveExerciseActor } from "@/lib/exercise/actor"
import { canChooseEffect, canKillCaldera, canSeeEffects, memberCanActOnSlot } from "@/lib/exercise/access"
import {
  calderaCreateManualOperation,
  calderaFetchSlotSnapshot,
  calderaGetLinkResult,
  calderaGetSlotOperation,
  calderaKillAllOperations,
  calderaKillOperation,
  calderaListOperations,
  calderaSlotAgentGroup,
  invalidateCalderaSlotSnapshotCache,
  resolveCalderaTargetForSlot,
} from "@/lib/exercise/caldera-client"
import {
  importCalderaLink,
  syncCalderaOutcomes,
} from "@/lib/exercise/effect-actions"
import {
  getExerciseMember,
  getExerciseRecord,
  getExerciseSlot,
  killExerciseEffect,
  listCalderaHolds,
  listExerciseEffects,
} from "@/lib/exercise/store"
import { effectProposalBlock, effectSendBlock } from "@/lib/exercise/types"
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
  const target = resolveCalderaTargetForSlot(slot)
  if (!target) {
    return NextResponse.json({
      configured: false,
      source: null,
      calderaUrl: null,
      calderaVmProxmoxId: null,
      slotAgentGroup: calderaSlotAgentGroup(slot),
      agents: [],
      adversaries: [],
      abilities: [],
      operations: [],
    })
  }

  const bypassCache = request.nextUrl.searchParams.get("fresh") === "1"
  const snapshot = await calderaFetchSlotSnapshot(slot, { bypassCache })
  if (snapshot.reachable) syncCalderaOutcomes(slot, snapshot.operations)

  return NextResponse.json({
    configured: true,
    source: target.source,
    calderaUrl: target.url,
    calderaVmProxmoxId: target.vmProxmoxId,
    slotAgentGroup: calderaSlotAgentGroup(slot),
    reachable: snapshot.reachable,
    error: snapshot.error,
    agents: snapshot.agents,
    adversaries: snapshot.adversaries,
    abilities: snapshot.abilities,
    operations: snapshot.operations,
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
  if (!resolveCalderaTargetForSlot(slot)) {
    return NextResponse.json(
      { error: "Caldera is not configured for this slot, or the exercise uses Manual Red mode." },
      { status: 409 },
    )
  }
  const body = await parseJsonBody<{
    action?: unknown
    operationId?: unknown
    linkId?: unknown
    adversaryId?: unknown
    name?: unknown
    group?: unknown
    targetPaws?: unknown
  }>(request)
  const action = typeof body.action === "string" ? body.action : ""
  const exercise = getExerciseRecord(id)!
  const blocked =
    action === "start_manual_operation"
      ? effectSendBlock(exercise, slot)
      : action === "import_link" || action === "sync_pending_links"
        ? effectProposalBlock(exercise)
        : null
  if (blocked && canSeeEffects(actor.isAdmin, cell)) {
    return NextResponse.json({ error: blocked }, { status: 409 })
  }
  // Steps already queued, including those held by a pause or archived by a reset.
  const knownLinks = () =>
    new Set([
      ...listExerciseEffects(id, slotId, { includeArchived: true }).flatMap((fx) => (fx.calderaLinkId ? [fx.calderaLinkId] : [])),
      ...listCalderaHolds(id).flatMap((h) => (h.linkId ? [h.linkId] : [])),
    ])

  if (action === "link_result") {
    if (!canSeeEffects(actor.isAdmin, cell)) {
      return NextResponse.json({ error: "Not permitted." }, { status: 403 })
    }
    const operationId = typeof body.operationId === "string" ? body.operationId.trim() : ""
    const linkId = typeof body.linkId === "string" ? body.linkId.trim() : ""
    if (!operationId || !linkId) {
      return NextResponse.json({ error: "operationId and linkId are required." }, { status: 400 })
    }
    const result = await calderaGetLinkResult(slot, operationId, linkId)
    if (!result.ok) {
      return NextResponse.json({ error: result.error || "Could not read Caldera link output." }, { status: 502 })
    }
    return NextResponse.json({
      stdout: result.stdout,
      stderr: result.stderr,
      exitCode: result.exitCode,
      raw: result.raw,
    })
  }

  if (action === "import_link") {
    if (!canChooseEffect(actor.isAdmin, cell)) {
      return NextResponse.json({ error: "Only red cell or admins can queue Caldera steps for approval." }, { status: 403 })
    }
    const operationId = typeof body.operationId === "string" ? body.operationId.trim() : ""
    const linkId = typeof body.linkId === "string" ? body.linkId.trim() : ""
    if (!operationId || !linkId) {
      return NextResponse.json({ error: "operationId and linkId are required." }, { status: 400 })
    }
    const existing = listExerciseEffects(id, slotId).find((fx) => fx.calderaLinkId === linkId)
    if (existing) {
      return NextResponse.json({ effect: existing, alreadyImported: true })
    }
    const read = await calderaGetSlotOperation(slot, operationId)
    if (!read.ok && read.status !== 403 && read.status !== 404) {
      return NextResponse.json({ error: read.error || "Could not fetch the Caldera operation." }, { status: 502 })
    }
    const op = read.ok ? read.data : undefined
    const link = op?.chain?.find((l) => l.id === linkId)
    if (!op || !link) {
      return NextResponse.json({ error: "Caldera operation link not found." }, { status: 404 })
    }
    if (link.status !== -1 || op.state !== "running" || knownLinks().has(link.id)) {
      return NextResponse.json({ error: "That Caldera step is not waiting for approval." }, { status: 409 })
    }
    const fx = importCalderaLink(slot, op, link, actor.username)
    logLuxRouteAction(request, gate.session, { detail: `slot=${slotId} import_link=${link.id}` })
    return NextResponse.json({ effect: fx, alreadyImported: false })
  }

  if (action === "kill" || action === "kill_all") {
    if (!canKillCaldera(actor.isAdmin, cell)) {
      return NextResponse.json({ error: "Only white cell, exercise control, or admins can kill Caldera operations." }, { status: 403 })
    }
    if (action === "kill" && typeof body.operationId === "string" && body.operationId.trim()) {
      const res = await calderaKillOperation(slot, body.operationId.trim())
      invalidateCalderaSlotSnapshotCache(slotId)
      invalidateCalderaSlotSnapshotCache(id)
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
    invalidateCalderaSlotSnapshotCache(slotId)
    invalidateCalderaSlotSnapshotCache(id)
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
    invalidateCalderaSlotSnapshotCache(slotId)
    logLuxRouteAction(request, gate.session, { detail: `slot=${slotId} caldera manual_op=${created.data.id}` })

    // Wait briefly for Caldera's planner to queue the first paused step(s) (`status === -1`),
    // then auto-import them into LUX's White Cell approval queue so operators see them immediately.
    await new Promise((resolve) => setTimeout(resolve, 1200))
    const targetPawSet = Array.isArray(body.targetPaws)
      ? new Set(body.targetPaws.filter((p): p is string => typeof p === "string" && p.trim().length > 0))
      : null
    const imported = []
    const opsAfter = await calderaGetSlotOperation(slot, created.data.id)
    if (opsAfter.ok && opsAfter.data) {
      const existingLinks = knownLinks()
      for (const link of opsAfter.data.chain || []) {
        if (link.status !== -1 || existingLinks.has(link.id)) continue
        if (targetPawSet && targetPawSet.size > 0 && link.paw && !targetPawSet.has(link.paw)) continue
        imported.push(importCalderaLink(slot, opsAfter.data, link, actor.username))
      }
    }
    invalidateCalderaSlotSnapshotCache(slotId)
    invalidateCalderaSlotSnapshotCache(id)
    return NextResponse.json({ operation: created.data, imported })
  }

  if (action === "sync_pending_links") {
    if (!canSeeEffects(actor.isAdmin, cell)) {
      return NextResponse.json({ error: "Not permitted." }, { status: 403 })
    }
    const ops = await calderaListOperations(slot)
    if (!ops.ok || !Array.isArray(ops.data)) {
      return NextResponse.json({ error: ops.error || "Could not fetch Caldera operations." }, { status: 502 })
    }
    const existingLinks = knownLinks()
    const imported = []
    for (const op of ops.data) {
      if (op.state !== "running") continue
      // Status -1 in Caldera = paused / waiting for manual approval.
      const fresh = (op.chain || []).filter((link) => link.status === -1 && !existingLinks.has(link.id))
      if (fresh.length === 0) continue
      // The list may carry shortened commands. Approval binds to the full one.
      const full = await calderaGetSlotOperation(slot, op.id)
      for (const link of full.data?.chain || []) {
        if (link.status !== -1 || existingLinks.has(link.id)) continue
        imported.push(importCalderaLink(slot, full.data!, link, actor.username))
      }
    }
    return NextResponse.json({ imported })
  }

  return NextResponse.json(
    { error: "Action must be start_manual_operation, sync_pending_links, import_link, link_result, kill, or kill_all." },
    { status: 400 },
  )
}
