import "server-only"

import {
  canApproveEffect,
  canChooseEffect,
  canActExerciseWide,
  canControlExercise,
  canKillCaldera,
  canManageClockAndInjects,
  canManageExercise,
  canSeeEffects,
  canSeeGrading,
  canSeeInject,
  canSendApprovedEffect,
  decideExerciseVmAccess,
  memberCanActOnSlot,
} from "@/lib/exercise/access"
import { EXERCISE_EFFECT_CATALOG } from "@/lib/exercise/catalog"
import { getExerciseScenario } from "@/lib/exercise/gateway-store"
import { getControlZoneStatus } from "@/lib/exercise/range-presence"
import { computeExerciseScoreboard, ensureExerciseCheckScheduler } from "@/lib/exercise/grading-engine"
import {
  getCatalogForExercise,
  getExerciseMember,
  getExerciseRecord,
  listExerciseCandidateAlerts,
  listExerciseCheckRuns,
  listExerciseEffects,
  listExerciseGrades,
  listExerciseInjects,
  listExerciseMembers,
  listExerciseMembershipsForUser,
  listExerciseRecords,
  listExerciseRoeViolations,
  listExerciseSlots,
  listExerciseVmHistory,
  listExerciseVms,
} from "@/lib/exercise/store"
import {
  computeExerciseElapsedMs,
  type ExerciseActor,
  type ExerciseCell,
  type ExerciseRecord,
  type ExerciseSlot,
  type ExerciseVm,
} from "@/lib/exercise/types"

/** Blue learns neither the red infrastructure nor the plot, which the description often gives away. */
function blueSafeExercise(exercise: ExerciseRecord): ExerciseRecord {
  return {
    ...exercise,
    description: "",
    controlRangeId: null,
    controlCalderaUrl: null,
    controlCalderaHasApiKey: false,
    controlCalderaVmProxmoxId: null,
  }
}

export function exercisesForActor(actor: ExerciseActor): ExerciseRecord[] {
  ensureExerciseCheckScheduler()
  if (actor.isAdmin) return listExerciseRecords()
  const cells = new Map(listExerciseMembershipsForUser(actor.username).map((row) => [row.exerciseId, row.cell]))
  return listExerciseRecords()
    .filter((exercise) => cells.has(exercise.id))
    .map((exercise) => (cells.get(exercise.id) === "blue" ? blueSafeExercise(exercise) : exercise))
}

/**
 * List all brokered exercise VMs the actor is permitted to open consoles for,
 * across all exercises they belong to (used by `/console` and `/api/exercise/console`).
 */
export function listConsoleVmsForActor(actor: ExerciseActor): Array<
  ExerciseVm & {
    exerciseName: string
    slotName: string
    viewOnly: boolean
    canPower: boolean
  }
> {
  const exercises = exercisesForActor(actor)
  const out: Array<
    ExerciseVm & {
      exerciseName: string
      slotName: string
      viewOnly: boolean
      canPower: boolean
    }
  > = []

  for (const ex of exercises) {
    const member = actor.isAdmin ? null : getExerciseMember(ex.id, actor.username)
    const cell: ExerciseCell | null = member?.cell ?? null
    const slotById = new Map(listExerciseSlots(ex.id).map((s) => [s.id, s]))
    for (const vm of listExerciseVms(ex.id)) {
      const listDec = decideExerciseVmAccess({
        isAdmin: actor.isAdmin,
        cell,
        vmCell: vm.cell,
        action: "list",
        memberSlotId: member?.slotId ?? null,
        vmSlotId: vm.slotId,
        exerciseStatus: ex.status,
      })
      if (!listDec.allowed) continue
      const consoleDec = decideExerciseVmAccess({
        isAdmin: actor.isAdmin,
        cell,
        vmCell: vm.cell,
        action: "console",
        memberSlotId: member?.slotId ?? null,
        vmSlotId: vm.slotId,
        exerciseStatus: ex.status,
      })
      const powerDec = decideExerciseVmAccess({
        isAdmin: actor.isAdmin,
        cell,
        vmCell: vm.cell,
        action: "power",
        memberSlotId: member?.slotId ?? null,
        vmSlotId: vm.slotId,
        exerciseStatus: ex.status,
      })
      out.push({
        ...vm,
        exerciseName: ex.name,
        slotName: slotById.get(vm.slotId)?.name ?? vm.rangeId,
        viewOnly: consoleDec.viewOnly,
        canPower: powerDec.allowed,
      })
    }
  }
  return out
}

export type ExerciseSlotSummary = Pick<ExerciseSlot, "id" | "exerciseId" | "name" | "rangeId" | "status">

function summarizeSlot(slot: ExerciseSlot): ExerciseSlotSummary {
  return { id: slot.id, exerciseId: slot.exerciseId, name: slot.name, rangeId: slot.rangeId, status: slot.status }
}

export function exerciseView(actor: ExerciseActor, exerciseId: string) {
  ensureExerciseCheckScheduler()
  const exercise = getExerciseRecord(exerciseId)
  if (!exercise) return null
  const member = actor.isAdmin ? null : getExerciseMember(exercise.id, actor.username)
  const cell: ExerciseCell | null = member?.cell ?? null
  if (!actor.isAdmin && !cell) return null

  const allSlots = listExerciseSlots(exercise.id)
  const visibleSlots =
    actor.isAdmin || (!member?.slotId && cell !== "blue")
      ? allSlots
      : allSlots.filter((s) => s.id === member?.slotId)
  const visibleSlotIds = new Set(visibleSlots.map((s) => s.id))
  const seesSlotInfrastructure = actor.isAdmin || cell === "white" || cell === "control"

  const allVms = listExerciseVms(exercise.id)
  const vms = allVms
    .filter(
      (vm) =>
        decideExerciseVmAccess({
          isAdmin: actor.isAdmin,
          cell,
          vmCell: vm.cell,
          action: "list",
          memberSlotId: member?.slotId ?? null,
          vmSlotId: vm.slotId,
          exerciseStatus: exercise.status,
        }).allowed,
    )
    .map((vm) => ({
      ...vm,
      viewOnly: decideExerciseVmAccess({
        isAdmin: actor.isAdmin,
        cell,
        vmCell: vm.cell,
        action: "console",
        memberSlotId: member?.slotId ?? null,
        vmSlotId: vm.slotId,
        exerciseStatus: exercise.status,
      }).viewOnly,
      canPower: decideExerciseVmAccess({
        isAdmin: actor.isAdmin,
        cell,
        vmCell: vm.cell,
        action: "power",
        memberSlotId: member?.slotId ?? null,
        vmSlotId: vm.slotId,
        exerciseStatus: exercise.status,
      }).allowed,
    }))

  const showEffects = canSeeEffects(actor.isAdmin, cell)
  const showGrading = canSeeGrading(actor.isAdmin, cell)
  const showManage = canManageExercise(actor.isAdmin)
  const showControl = canControlExercise(actor.isAdmin, cell)
  const showChoose = canChooseEffect(actor.isAdmin, cell)
  const showApprove = canApproveEffect(actor.isAdmin, cell)

  const scenarioCatalog = getCatalogForExercise(exercise.id)
  const scenario = exercise.scenarioId ? getExerciseScenario(exercise.scenarioId) : null
  const activeCatalog = scenarioCatalog.length > 0 ? scenarioCatalog : EXERCISE_EFFECT_CATALOG

  const visibleInjects = listExerciseInjects(exercise.id).filter((inj) =>
    canSeeInject(actor.isAdmin, cell, member?.slotId ?? null, inj),
  )

  const inScope = (row: { slotId: string | null }) => memberCanActOnSlot(actor.isAdmin, member, row.slotId)
  // History keeps the names of VMs that were deleted since.
  const vmNames = showEffects
    ? new Map(listExerciseVmHistory(exercise.id).map((vm) => [vm.proxmoxId, vm.name]))
    : new Map<number, string>()
  const effects = showEffects
    ? listExerciseEffects(exercise.id)
        .filter(inScope)
        .map((fx) => ({
          ...fx,
          targetName: fx.targetProxmoxId != null ? (vmNames.get(fx.targetProxmoxId) ?? null) : null,
        }))
    : []

  const isBlue = !actor.isAdmin && cell === "blue"

  return {
    exercise: {
      ...(isBlue ? blueSafeExercise(exercise) : exercise),
      elapsedMs: computeExerciseElapsedMs(exercise),
    },
    activeScenario: scenario ? {
      id: scenario.id,
      slug: scenario.slug,
      name: scenario.name,
      version: scenario.version,
      status: scenario.status,
      description: isBlue ? "" : scenario.description,
    } : null,
    cell: actor.isAdmin ? ("admin" as const) : cell,
    username: actor.username,
    memberSlotId: member?.slotId ?? null,
    canManage: showManage,
    canControl: showControl,
    canChooseEffect: showChoose,
    canApproveEffect: showApprove,
    canSendApprovedEffect: canSendApprovedEffect(actor.isAdmin, cell),
    canKillCaldera: canKillCaldera(actor.isAdmin, cell),
    canSeeEffects: showEffects,
    canSeeGrading: showGrading,
    canManageClockAndInjects: canManageClockAndInjects(actor.isAdmin, cell),
    canManageClock: canManageClockAndInjects(actor.isAdmin, cell) && canActExerciseWide(actor.isAdmin, member),
    canManageScenarios: showControl && canActExerciseWide(actor.isAdmin, member),
    controlZone:
      seesSlotInfrastructure || cell === "red" ? getControlZoneStatus(exercise.id) : null,
    slots: seesSlotInfrastructure ? visibleSlots : visibleSlots.map(summarizeSlot),
    members: showControl ? listExerciseMembers(exercise.id).filter(inScope) : [],
    vms,
    catalog: showChoose || showApprove ? activeCatalog : [],
    effectTargets:
      showChoose || showApprove
        ? allVms
            .filter((vm) => vm.cell === "blue" && visibleSlotIds.has(vm.slotId))
            .map((vm) => ({
              proxmoxId: vm.proxmoxId,
              slotId: vm.slotId,
              name: vm.name,
              zone: vm.zone,
              roleTag: vm.roleTag,
            }))
        : [],
    effects,
    grades: showGrading ? listExerciseGrades(exercise.id).filter(inScope) : [],
    scoreboard: showGrading ? computeExerciseScoreboard(exercise.id).filter(inScope) : [],
    checkRuns: showGrading ? listExerciseCheckRuns(exercise.id, 60).filter(inScope) : [],
    injects: visibleInjects,
    candidateAlerts: showGrading ? listExerciseCandidateAlerts(exercise.id, undefined, 50).filter(inScope) : [],
    roeViolations: showGrading ? listExerciseRoeViolations(exercise.id, undefined, 150).filter(inScope) : [],
  }
}
