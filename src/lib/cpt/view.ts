import "server-only"

import {
  canApproveEffect,
  canChooseEffect,
  canManageExercise,
  canSeeEffects,
  canSeeGrading,
  decideCptVmAccess,
} from "@/lib/cpt/access"
import { CPT_EFFECT_CATALOG } from "@/lib/cpt/catalog"
import {
  getCptExercise,
  getCptMemberCell,
  listCptEffects,
  listCptExercises,
  listCptGrades,
  listCptMembers,
  listCptMembershipsForUser,
  listCptVms,
} from "@/lib/cpt/store"
import type { CptActor, CptCell, CptExercise } from "@/lib/cpt/types"

export function cptExercisesForActor(actor: CptActor): CptExercise[] {
  if (actor.isAdmin) return listCptExercises()
  const ids = new Set(listCptMembershipsForUser(actor.username).map((row) => row.exerciseId))
  return listCptExercises().filter((exercise) => ids.has(exercise.id))
}

export function cptExerciseView(actor: CptActor, exerciseId: string) {
  const exercise = getCptExercise(exerciseId)
  if (!exercise) return null
  const cell: CptCell | null = actor.isAdmin ? null : getCptMemberCell(exercise.id, actor.username)
  if (!actor.isAdmin && !cell) return null

  const vms = listCptVms(exercise.id).filter((vm) =>
    decideCptVmAccess({
      isAdmin: actor.isAdmin,
      cell,
      vmCell: vm.cell,
      action: "list",
    }).allowed,
  ).map((vm) => ({
    ...vm,
    viewOnly: decideCptVmAccess({
      isAdmin: actor.isAdmin,
      cell,
      vmCell: vm.cell,
      action: "console",
    }).viewOnly,
    canPower: decideCptVmAccess({
      isAdmin: actor.isAdmin,
      cell,
      vmCell: vm.cell,
      action: "power",
    }).allowed,
  }))

  return {
    exercise,
    cell: actor.isAdmin ? "admin" : cell,
    canManage: canManageExercise(actor.isAdmin),
    canChooseEffect: canChooseEffect(actor.isAdmin, cell),
    canApproveEffect: canApproveEffect(actor.isAdmin, cell),
    canSeeEffects: canSeeEffects(actor.isAdmin, cell),
    canSeeGrading: canSeeGrading(actor.isAdmin, cell),
    members: actor.isAdmin ? listCptMembers(exercise.id) : [],
    vms,
    catalog: canChooseEffect(actor.isAdmin, cell) || canApproveEffect(actor.isAdmin, cell) ? CPT_EFFECT_CATALOG : [],
    effectTargets: canChooseEffect(actor.isAdmin, cell)
      ? listCptVms(exercise.id).filter((vm) => vm.cell === "blue").map((vm) => ({ proxmoxId: vm.proxmoxId, name: vm.name }))
      : [],
    effects: canSeeEffects(actor.isAdmin, cell) ? listCptEffects(exercise.id) : [],
    grades: canSeeGrading(actor.isAdmin, cell) ? listCptGrades(exercise.id) : [],
  }
}
