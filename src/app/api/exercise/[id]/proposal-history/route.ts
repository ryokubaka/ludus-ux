import { NextRequest, NextResponse } from "next/server"
import { exerciseDisabledResponse } from "@/lib/exercise/enabled"
import { requireSession } from "@/lib/session/require-session"
import { resolveExerciseActor } from "@/lib/exercise/actor"
import { canChooseEffect, memberCanActOnSlot } from "@/lib/exercise/access"
import { exercisesForActor } from "@/lib/exercise/view"
import {
  getExerciseMember,
  getExerciseRecord,
  listExerciseEffects,
  listExerciseVmHistory,
} from "@/lib/exercise/store"
import { proposalHistory } from "@/lib/exercise/proposal-history"

/** Attacks proposed before, across the exercises where this person may propose them. */
export async function GET(request: NextRequest, context: { params: Promise<{ id: string }> }) {
  const gate = await requireSession(request)
  if (!gate.ok) return gate.response
  const disabled = exerciseDisabledResponse()
  if (disabled) return disabled

  const { id } = await context.params
  if (!getExerciseRecord(id)) return NextResponse.json({ error: "Exercise not found" }, { status: 404 })
  const actor = await resolveExerciseActor(gate.session, request)
  const here = actor.isAdmin ? null : getExerciseMember(id, actor.username)
  if (!canChooseEffect(actor.isAdmin, here?.cell ?? null)) {
    return NextResponse.json({ error: "Only red cell or a LUX admin can propose attacks." }, { status: 403 })
  }

  const effects = exercisesForActor(actor).flatMap((exercise) => {
    const member = actor.isAdmin ? null : getExerciseMember(exercise.id, actor.username)
    if (!canChooseEffect(actor.isAdmin, member?.cell ?? null)) return []
    const vmNames = new Map(listExerciseVmHistory(exercise.id).map((vm) => [vm.proxmoxId, vm.name]))
    return listExerciseEffects(exercise.id)
      .filter((fx) => memberCanActOnSlot(actor.isAdmin, member, fx.slotId))
      .map((fx) => ({
        ...fx,
        targetName: fx.targetProxmoxId != null ? (vmNames.get(fx.targetProxmoxId) ?? null) : null,
        exerciseName: exercise.name,
      }))
  })

  return NextResponse.json({ proposals: proposalHistory(effects) })
}
