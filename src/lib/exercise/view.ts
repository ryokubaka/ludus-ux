import { extraSeatCost } from "@/lib/exercise/platform/manifest-extras"
import { withManifestTargets } from "@/lib/exercise/platform/manifest-cache"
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
  teamAccessStatus,
} from "@/lib/exercise/access"
import { exerciseCapabilities } from "@/lib/exercise/capabilities"
import { listEffectEvents } from "@/lib/exercise/flow-store"
import { getExerciseScenario } from "@/lib/exercise/gateway-store"
import { exerciseDisplayNames } from "@/lib/exercise/identity"
import { exerciseVmPoweredOn, getControlZoneStatus } from "@/lib/exercise/range-presence"
import { computeExerciseScoreboard, ensureExerciseCheckScheduler } from "@/lib/exercise/grading-engine"
import { listRubricScores, listSubmissions } from "@/lib/exercise/submissions"
import { injectTextForTeam } from "@/lib/exercise/team-text"
import {
  getProposableCatalog,
  getExercisePlan,
  getExerciseMember,
  getExerciseRecord,
  getExerciseSlot,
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
  injectForTeam,
  type ExerciseActor,
  type ExerciseCell,
  type ExerciseRecord,
  type ExerciseSlot,
  type ExerciseVm,
} from "@/lib/exercise/types"

/** Blue learns neither the red infrastructure nor the plot, which the description often gives away. */
function blueSafeExercise(exercise: ExerciseRecord, slotId: string | null): ExerciseRecord {
  const own = slotId ? getExerciseSlot(slotId) : null
  return {
    ...exercise,
    rangeId: own?.rangeId ?? "",
    description: "",
    controlRangeId: null,
    controlCalderaUrl: null,
    controlCalderaHasApiKey: false,
    controlCalderaVmProxmoxId: null,
    redFrozenAt: null,
  }
}

/** The legacy range ID is the first team's, which a member of another team should not learn. */
function memberExercise(exercise: ExerciseRecord, member: { cell: ExerciseCell; slotId: string | null }): ExerciseRecord {
  if (member.cell === "blue") return blueSafeExercise(exercise, member.slotId)
  return member.slotId ? { ...exercise, rangeId: getExerciseSlot(member.slotId)?.rangeId ?? "" } : exercise
}

export function exercisesForActor(actor: ExerciseActor): ExerciseRecord[] {
  ensureExerciseCheckScheduler()
  if (actor.isAdmin) return listExerciseRecords()
  const members = new Map(listExerciseMembershipsForUser(actor.username).map((row) => [row.exerciseId, row]))
  return listExerciseRecords()
    .filter((exercise) => members.has(exercise.id))
    .map((exercise) => {
      const member = members.get(exercise.id)!
      return memberExercise(exercise, member)
    })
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
        exerciseStatus: teamAccessStatus(ex.status, slotById.get(vm.slotId)),
        accessPolicy: ex.accessPolicy,
      })
      if (!listDec.allowed) continue
      const consoleDec = decideExerciseVmAccess({
        isAdmin: actor.isAdmin,
        cell,
        vmCell: vm.cell,
        action: "console",
        memberSlotId: member?.slotId ?? null,
        vmSlotId: vm.slotId,
        exerciseStatus: teamAccessStatus(ex.status, slotById.get(vm.slotId)),
        accessPolicy: ex.accessPolicy,
      })
      const powerDec = decideExerciseVmAccess({
        isAdmin: actor.isAdmin,
        cell,
        vmCell: vm.cell,
        action: "power",
        memberSlotId: member?.slotId ?? null,
        vmSlotId: vm.slotId,
        exerciseStatus: teamAccessStatus(ex.status, slotById.get(vm.slotId)),
        accessPolicy: ex.accessPolicy,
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

export type ExerciseSlotSummary = Pick<ExerciseSlot, "id" | "exerciseId" | "name" | "rangeId" | "status" | "deployQueuedAt" | "heldAt" | "holdReason">

function summarizeSlot(slot: ExerciseSlot): ExerciseSlotSummary {
  return { id: slot.id, exerciseId: slot.exerciseId, name: slot.name, rangeId: slot.rangeId, status: slot.status, deployQueuedAt: slot.deployQueuedAt, heldAt: slot.heldAt, holdReason: slot.holdReason }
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
  const slotById = new Map(allSlots.map((s) => [s.id, s]))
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
          exerciseStatus: teamAccessStatus(exercise.status, slotById.get(vm.slotId)),
          accessPolicy: exercise.accessPolicy,
        }).allowed,
    )
    .map((vm) => ({
      ...vm,
      poweredOn: exerciseVmPoweredOn(vm.proxmoxId),
      viewOnly: decideExerciseVmAccess({
        isAdmin: actor.isAdmin,
        cell,
        vmCell: vm.cell,
        action: "console",
        memberSlotId: member?.slotId ?? null,
        vmSlotId: vm.slotId,
        exerciseStatus: teamAccessStatus(exercise.status, slotById.get(vm.slotId)),
        accessPolicy: exercise.accessPolicy,
      }).viewOnly,
      canPower: decideExerciseVmAccess({
        isAdmin: actor.isAdmin,
        cell,
        vmCell: vm.cell,
        action: "power",
        memberSlotId: member?.slotId ?? null,
        vmSlotId: vm.slotId,
        exerciseStatus: teamAccessStatus(exercise.status, slotById.get(vm.slotId)),
        accessPolicy: exercise.accessPolicy,
      }).allowed,
    }))

  const showEffects = canSeeEffects(actor.isAdmin, cell)
  const showGrading = canSeeGrading(actor.isAdmin, cell)
  const showManage = canManageExercise(actor.isAdmin)
  const showControl = canControlExercise(actor.isAdmin, cell)
  const showChoose = canChooseEffect(actor.isAdmin, cell)
  const showApprove = canApproveEffect(actor.isAdmin, cell)

  const scenario = exercise.scenarioId ? getExerciseScenario(exercise.scenarioId) : null
  const activeCatalog = showChoose || showApprove ? getProposableCatalog(exercise.id) : []

  const inScope = (row: { slotId: string | null }) => memberCanActOnSlot(actor.isAdmin, member, row.slotId)
  const visibleInjects = listExerciseInjects(exercise.id)
    .filter((inj) => canSeeInject(actor.isAdmin, cell, member?.slotId ?? null, inj))
    .map((inj) => {
      if (!inj.acks) return inj
      if (!canManageClockAndInjects(actor.isAdmin, cell)) return injectForTeam(inj, member?.slotId ?? null)
      return { ...inj, acks: inj.acks.filter(inScope) }
    })
    .map((inj) => {
      const team = slotById.get(inj.slotId ?? (canManageClockAndInjects(actor.isAdmin, cell) ? "" : (member?.slotId ?? "")))
      if (!team) return inj
      // A placeholder must not reveal a host the reader cannot see.
      const hosts = allVms.filter((vm) => vm.slotId === team.id && (cell !== "blue" || vm.cell === "blue"))
      return injectTextForTeam(inj, team, hosts)
    })

  // History keeps the names of VMs that were deleted since.
  const vmNames = showEffects
    ? new Map(listExerciseVmHistory(exercise.id).map((vm) => [vm.proxmoxId, vm.name]))
    : new Map<number, string>()
  const effects = showEffects
    ? listExerciseEffects(exercise.id)
        .filter(inScope)
        .map((fx) => ({
          ...fx,
          ...(showGrading ? {} : { detectedAt: null }),
          targetName: fx.targetProxmoxId != null ? (vmNames.get(fx.targetProxmoxId) ?? null) : null,
        }))
    : []

  const isBlue = !actor.isAdmin && cell === "blue"
  const allMembers = listExerciseMembers(exercise.id)
  const grades = showGrading ? listExerciseGrades(exercise.id).filter(inScope) : []
  const roeViolations = showGrading ? listExerciseRoeViolations(exercise.id, undefined, 150).filter(inScope) : []
  const plan = getExercisePlan(exercise.id)
  const submissions = showGrading
    ? listSubmissions(exercise.id).filter(inScope)
    : isBlue
      ? listSubmissions(exercise.id).filter(inScope).map((s) => ({ ...s, effectId: null, reviewedBy: null }))
      : []
  const rubricScores = showGrading ? listRubricScores(exercise.id).filter(inScope) : []
  const effectIds = new Set(effects.map((fx) => fx.id))
  const effectEvents = showEffects
    ? listEffectEvents(exercise.id, 200).filter((e) => effectIds.has(e.effectId) && (showGrading || e.kind !== "prevented"))
    : []
  const named = [
    actor.username,
    ...submissions.flatMap((s) => [s.submittedBy, s.reviewedBy]),
    ...rubricScores.map((r) => r.scoredBy),
    ...effectEvents.map((e) => e.actor),
    ...effects.map((fx) => fx.scheduledBy),
    ...(isBlue ? [] : allMembers.map((m) => m.username)),
    ...effects.flatMap((fx) => [fx.chosenBy, fx.decidedBy, fx.sentBy, fx.killedBy]),
    ...visibleInjects.flatMap((inj) => [inj.deliveredBy, inj.acknowledgedBy, ...(inj.acks ?? []).map((a) => a.acknowledgedBy)]),
    ...grades.map((g) => g.recordedBy),
    ...roeViolations.flatMap((v) => [v.actorUsername, v.reviewedBy]),
  ].filter((name): name is string => !!name)
  const displayNames = exerciseDisplayNames(named)

  return {
    exercise: {
      ...(member ? memberExercise(exercise, member) : exercise),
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
    slots: seesSlotInfrastructure
      ? visibleSlots.map((slot) => {
          const extraSeats = extraSeatCost(slot)
          return extraSeats ? { ...slot, extraSeats } : slot
        })
      : visibleSlots.map(summarizeSlot),
    displayNames,
    members: showControl
      ? allMembers.filter(inScope).map((m) => (displayNames[m.username] ? { ...m, displayName: displayNames[m.username] } : m))
      : [],
    vms,
    catalog: showChoose || showApprove ? activeCatalog : [],
    effectTargets:
      showChoose || showApprove
        ? withManifestTargets(allVms.filter((vm) => vm.cell === "blue" && visibleSlotIds.has(vm.slotId)))
            .map((vm) => ({
              ...(vm.targetable !== undefined ? { targetable: vm.targetable, acceptsRoles: vm.acceptsRoles } : {}),
              proxmoxId: vm.proxmoxId,
              slotId: vm.slotId,
              name: vm.name,
              zone: vm.zone,
              roleTag: vm.roleTag,
              os: vm.os,
              hostname: vm.hostname ?? null,
            }))
        : [],
    effects,
    grades,
    scoreboard: showGrading ? computeExerciseScoreboard(exercise.id).filter(inScope) : [],
    checkRuns: showGrading ? listExerciseCheckRuns(exercise.id, 60).filter(inScope) : [],
    injects: visibleInjects,
    candidateAlerts: showGrading ? listExerciseCandidateAlerts(exercise.id, undefined, 50).filter(inScope) : [],
    roeViolations,
    dayMinutes: plan.dayMinutes,
    scoring: showEffects ? (showGrading ? plan.scoring : { ...plan.scoring, rubric: [], rubricWeight: 0 }) : null,
    capabilities: showEffects ? exerciseCapabilities(visibleSlots, allVms.filter((vm) => visibleSlotIds.has(vm.slotId))) : null,
    submissions,
    rubricScores,
    effectEvents,
  }
}
