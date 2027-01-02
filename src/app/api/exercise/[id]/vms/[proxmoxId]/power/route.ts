import { NextRequest, NextResponse } from "next/server"
import { exerciseDisabledResponse } from "@/lib/exercise/enabled"
import { parseJsonBody, requireSession } from "@/lib/session/require-session"
import { resolveExerciseActor } from "@/lib/exercise/actor"
import { decideExerciseVmAccess, isBlueAccessClosed, isBlueAccessPaused, teamAccessStatus } from "@/lib/exercise/access"
import { EXERCISE_CLOSED_BLUE_DENY_MESSAGE, EXERCISE_PAUSED_BLUE_DENY_MESSAGE, EXERCISE_UNCONFIRMED_VM_MESSAGE } from "@/lib/exercise/guard"
import { getLiveExerciseVm, isSlotConfirmedLive } from "@/lib/exercise/range-presence"
import { brokerExerciseVmPower } from "@/lib/exercise/slot-lifecycle"
import {
  getExerciseMember,
  getExerciseRecord,
  getExerciseSlot,
  raiseExerciseRoeViolation,
} from "@/lib/exercise/store"
import { logLuxRouteAction } from "@/lib/lux/lux-api-audit"

export async function POST(
  request: NextRequest,
  context: { params: Promise<{ id: string; proxmoxId: string }> },
) {
  const gate = await requireSession(request)
  if (!gate.ok) return gate.response
  const disabled = exerciseDisabledResponse()
  if (disabled) return disabled
  const { id, proxmoxId: rawId } = await context.params
  const proxmoxId = Number(rawId)
  if (!Number.isInteger(proxmoxId) || proxmoxId <= 0) {
    return NextResponse.json({ error: "Invalid proxmoxId." }, { status: 400 })
  }

  const actor = await resolveExerciseActor(gate.session, request)
  const vm = await getLiveExerciseVm(proxmoxId, actor.isAdmin ? gate.session.apiKey : undefined)
  if (!vm || vm.exerciseId !== id) {
    return NextResponse.json({ error: "VM not found in this exercise." }, { status: 404 })
  }

  const member = actor.isAdmin ? null : getExerciseMember(id, actor.username)
  const exercise = getExerciseRecord(id)
  const exerciseStatus = teamAccessStatus(exercise?.status, getExerciseSlot(vm.slotId))
  const accessPolicy = exercise?.accessPolicy ?? null
  if (isBlueAccessClosed(actor.isAdmin, member?.cell ?? null, exerciseStatus, accessPolicy)) {
    return NextResponse.json({ error: EXERCISE_CLOSED_BLUE_DENY_MESSAGE }, { status: 403 })
  }
  if (isBlueAccessPaused(actor.isAdmin, member?.cell ?? null, exerciseStatus)) {
    try {
      raiseExerciseRoeViolation({
        exerciseId: id,
        slotId: member?.slotId ?? vm.slotId,
        ruleId: "pausex_access_attempt",
        source: "auto",
        actorUsername: actor.username,
        targetHost: vm.name,
        details: `Attempted VM power control on ${vm.name} (VMID ${proxmoxId}) while exercise is paused (PAUSEX).`,
        createdBy: "lux-guard",
        dedupeWindowMs: 5 * 60_000,
      })
    } catch {
      // non-fatal
    }
    return NextResponse.json({ error: EXERCISE_PAUSED_BLUE_DENY_MESSAGE }, { status: 403 })
  }
  const decision = decideExerciseVmAccess({
    isAdmin: actor.isAdmin,
    cell: member?.cell ?? null,
    vmCell: vm.cell,
    action: "power",
    memberSlotId: member?.slotId ?? null,
    vmSlotId: vm.slotId,
    exerciseStatus,
    accessPolicy,
  })
  if (!decision.allowed) {
    return NextResponse.json({ error: "Your cell cannot change power on this VM." }, { status: 403 })
  }

  if (!actor.isAdmin && !isSlotConfirmedLive(vm.slotId)) {
    return NextResponse.json({ error: EXERCISE_UNCONFIRMED_VM_MESSAGE }, { status: 503 })
  }

  const slot = getExerciseSlot(vm.slotId)
  if (!slot) {
    return NextResponse.json({ error: "Slot not found." }, { status: 404 })
  }

  const body = await parseJsonBody<{ action?: unknown }>(request)
  const action = body.action
  if (action !== "start" && action !== "stop" && action !== "shutdown" && action !== "reset") {
    return NextResponse.json({ error: "action must be start, stop, shutdown, or reset." }, { status: 400 })
  }

  const result = await brokerExerciseVmPower(slot, vm, action, actor.isAdmin ? gate.session.apiKey : undefined)
  if (result.ok && !actor.isAdmin && member?.cell === "blue" && action !== "start") {
    const isOt = vm.zone === "ot" || vm.roleTag === "plc" || vm.roleTag === "sim" || vm.roleTag === "hmi"
    const isCore = vm.roleTag === "dc" || vm.roleTag === "so"
    if (isOt || isCore) {
      try {
        raiseExerciseRoeViolation({
          exerciseId: id,
          slotId: vm.slotId,
          ruleId: isOt ? "unauthorized_ot_reboot" : "core_infra_disruption",
          source: "auto",
          actorUsername: actor.username,
          targetHost: vm.name,
          details: `Blue member "${actor.username}" issued VM power "${action}" on ${vm.name} (${vm.zone.toUpperCase()} / ${vm.roleTag ?? "host"}). Review whether Plant Ops / White Cell coordination occurred.`,
          createdBy: "lux-guard",
          dedupeWindowMs: 5 * 60_000,
        })
      } catch {
        // non-fatal
      }
    }
  }
  logLuxRouteAction(request, gate.session, {
    outcome: result.ok ? "success" : "failure",
    detail: `exercise=${id} vm=${proxmoxId} power=${action}${result.error ? ` err=${result.error.slice(0, 100)}` : ""}`,
  })
  if (!result.ok) {
    return NextResponse.json({ error: result.error || "VM power action failed." }, { status: 502 })
  }
  return NextResponse.json({ ok: true, proxmoxId, action })
}
