import { NextRequest, NextResponse } from "next/server"
import { exerciseDisabledResponse } from "@/lib/exercise/enabled"
import { parseJsonBody, requireSession } from "@/lib/session/require-session"
import { resolveExerciseActor } from "@/lib/exercise/actor"
import { decideExerciseVmAccess } from "@/lib/exercise/access"
import { brokerExerciseVmPower } from "@/lib/exercise/slot-lifecycle"
import { getExerciseMember, getExerciseSlot, getExerciseVmByProxmoxId } from "@/lib/exercise/store"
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

  const vm = getExerciseVmByProxmoxId(proxmoxId)
  if (!vm || vm.exerciseId !== id) {
    return NextResponse.json({ error: "VM not found in this exercise." }, { status: 404 })
  }

  const actor = await resolveExerciseActor(gate.session, request)
  const member = actor.isAdmin ? null : getExerciseMember(id, actor.username)
  const decision = decideExerciseVmAccess({
    isAdmin: actor.isAdmin,
    cell: member?.cell ?? null,
    vmCell: vm.cell,
    action: "power",
    memberSlotId: member?.slotId ?? null,
    vmSlotId: vm.slotId,
  })
  if (!decision.allowed) {
    return NextResponse.json({ error: "Your cell cannot change power on this VM." }, { status: 403 })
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
  logLuxRouteAction(request, gate.session, {
    outcome: result.ok ? "success" : "failure",
    detail: `exercise=${id} vm=${proxmoxId} power=${action}${result.error ? ` err=${result.error.slice(0, 100)}` : ""}`,
  })
  if (!result.ok) {
    return NextResponse.json({ error: result.error || "VM power action failed." }, { status: 502 })
  }
  return NextResponse.json({ ok: true, proxmoxId, action })
}
