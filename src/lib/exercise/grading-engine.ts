import "server-only"
import { logWarn } from "@/lib/logs/log-safe"
import { archivedScoreboard, listClosedExerciseIds } from "@/lib/exercise/platform/closure-state"
import { getSettings } from "@/lib/settings/settings-store"

import {
  buildBatchedCheckCommand,
  buildGuestAgentCheckCommand,
  canBatchCheck,
  interpretGuestCheckResult,
  parseBatchedCheckOutput,
  type GuestCheckResult,
} from "@/lib/exercise/checks"
import { computeObjectiveScore, isPrevented } from "@/lib/exercise/objective-score"
import { objectiveWeight, type ScenarioScoring } from "@/lib/exercise/scoring-model"
import type { RubricScore } from "@/lib/exercise/submission-types"
import { listRubricScores } from "@/lib/exercise/submissions"
import { supersededEffectIds } from "@/lib/exercise/superseded-checks"
import { runDueScheduledEffects } from "@/lib/exercise/effect-flow"
import { maintainExerciseEffects } from "@/lib/exercise/effect-actions"
import { exerciseProxmoxAuth } from "@/lib/exercise/proxmox-scope"
import { resolveExerciseProxmoxCredentials } from "@/lib/exercise/service-auth"
import {
  getCatalogForExercise,
  getExerciseEffect,
  getExercisePlan,
  getExerciseGradeForEffect,
  getExerciseRecord,
  getExerciseVmByProxmoxId,
  insertExerciseCheckRun,
  latestExerciseCheckRun,
  listExerciseCheckRuns,
  listExerciseEffects,
  listExerciseGrades,
  listExerciseInjects,
  listExerciseMembers,
  listExercisePauses,
  listExerciseRecords,
  listExerciseRoeViolations,
  listExerciseSlots,
  raiseExerciseRoeViolation,
  recordExerciseGrade,
  touchExerciseGrade,
} from "@/lib/exercise/store"
import {
  checkProvisioningSlots,
  isSlotConfirmedLive,
  refreshExercisePresence,
  refreshExercisePresenceWithin,
} from "@/lib/exercise/range-presence"
import {
  activeDurationMs,
  effectHasAutoCheck,
  normalizeExerciseUsername,
  notificationAckLatencyMs,
  type ExerciseCatalogItem,
  type ExerciseCheckRun,
  type ExerciseEffect,
  type ExerciseGrade,
  type ExerciseInject,
  type ExerciseMember,
  type ExercisePause,
  type ExerciseRecord,
  type ExerciseRoeViolation,
  type ExerciseSlot,
  type ExerciseVm,
  type SlotScoreSummary,
} from "@/lib/exercise/types"
import { proxmoxGuestExec } from "@/lib/proxmox/proxmox-guest-agent"

/**
 * Pure, deterministic per-slot score calculator.
 *
 * Uses ONLY red ground truth (`sent` effects) and out-of-band / white-cell
 * grading records. Blue tools and candidate alerts never feed this score.
 */
export function computeSlotScore(
  exercise: Pick<ExerciseRecord, "startingScore">,
  slot: Pick<ExerciseSlot, "id" | "name" | "rangeId">,
  effects: readonly ExerciseEffect[],
  grades: readonly ExerciseGrade[],
  injects: readonly ExerciseInject[] = [],
  members: readonly Pick<ExerciseMember, "username" | "cell" | "slotId">[] = [],
  roeViolations: readonly ExerciseRoeViolation[] = [],
  clock: {
    pauses?: readonly ExercisePause[]
    now?: number
    scoring?: ScenarioScoring
    catalog?: readonly ExerciseCatalogItem[]
    rubric?: readonly RubricScore[]
  } = {},
): SlotScoreSummary {
  const pauses = (clock.pauses ?? []).filter((p) => !p.slotId || p.slotId === slot.id)
  const sentEffects = effects
    .filter((fx) => fx.status === "sent" && fx.slotId === slot.id)
    .sort((a, b) => (a.sentAt ?? a.chosenAt) - (b.sentAt ?? b.chosenAt))

  const gradeByEffect = new Map(grades.map((g) => [g.effectId, g]))

  let currentScore = exercise.startingScore
  let effectsInEffect = 0
  let effectsInEffectAuto = 0
  let effectsInEffectManual = 0
  let effectsBlocked = 0
  let effectsUnknown = 0
  let effectsAwaiting = 0
  let effectsPrevented = 0
  let checkErrors = 0
  const detections: number[] = []
  const remediationDurations: number[] = []

  type TimelineEvent = {
    timestamp: number
    delta: number
    event: string
    effectId?: string
    status?: "in_effect" | "blocked" | "unknown"
  }
  const events: TimelineEvent[] = []

  const catalogById = new Map((clock.catalog ?? []).map((c) => [c.id, c]))
  // Unscored effects, such as discovery steps, often stay open and would swamp the average.
  const timed = (fx: ExerciseEffect) =>
    clock.scoring?.model === "objectives"
      ? objectiveWeight(fx.catalogId, catalogById.get(fx.catalogId), fx.pointsPenalty) > 0
      : fx.pointsPenalty > 0 || fx.pointsRecovery > 0

  for (const fx of sentEffects) {
    const grade = gradeByEffect.get(fx.id)
    const status = grade?.status ?? "in_effect"
    const sentTs = fx.sentAt ?? fx.chosenAt

    if (grade?.lastError && !grade.override) checkErrors++
    if (fx.detectedAt != null) {
      const from = Math.min(sentTs, grade?.firstInEffectAt ?? sentTs)
      if (fx.detectedAt >= from) detections.push(activeDurationMs(from, fx.detectedAt, pauses))
    }

    if (status === "awaiting") {
      effectsAwaiting++
      continue
    }
    if (grade && isPrevented(fx, grade)) {
      effectsBlocked++
      effectsPrevented++
      events.push({
        timestamp: grade.blockedAt ?? grade.recordedAt,
        delta: +fx.pointsRecovery,
        event: `Prevented${fx.prevented ? "" : " by hardening"}: ${fx.label}`,
        effectId: fx.id,
        status: "blocked",
      })
      continue
    }
    const startTs = grade?.firstInEffectAt ?? sentTs

    // Red action landed on slot -> apply impact penalty
    events.push({
      timestamp: startTs,
      delta: -fx.pointsPenalty,
      event: `Red effect sent: ${fx.label}`,
      effectId: fx.id,
      status: "in_effect",
    })

    if (status === "blocked") {
      effectsBlocked++
      const blockedTs = grade?.blockedAt ?? grade?.recordedAt ?? sentTs
      if (blockedTs >= startTs && timed(fx)) {
        remediationDurations.push(activeDurationMs(startTs, blockedTs, pauses))
      }
      events.push({
        timestamp: blockedTs,
        delta: +fx.pointsRecovery,
        event: `Blocked / remediated: ${fx.label}`,
        effectId: fx.id,
        status: "blocked",
      })
    } else if (status === "unknown") {
      effectsUnknown++
    } else {
      effectsInEffect++
      // An open effect counts at the time it has been open so far.
      if (clock.now != null && clock.now >= startTs && timed(fx)) {
        remediationDurations.push(activeDurationMs(startTs, clock.now, pauses))
      }
      if (effectHasAutoCheck(fx)) {
        effectsInEffectAuto++
      } else {
        effectsInEffectManual++
      }
    }
  }

  const slotRoe = roeViolations.filter((v) => v.slotId === slot.id)
  const confirmedRoe = slotRoe.filter((v) => v.status === "confirmed")
  const pendingRoe = slotRoe.filter((v) => v.status === "pending_review")
  let roePointsDeducted = 0
  for (const v of confirmedRoe) {
    roePointsDeducted += v.pointsPenalty
    events.push({
      timestamp: v.reviewedAt ?? v.createdAt,
      delta: -v.pointsPenalty,
      event: `ROE penalty: ${v.label}${v.playbookBranchApplied && v.playbookBranchId ? ` (${v.playbookBranchId})` : ""}`,
    })
  }

  events.sort((a, b) => a.timestamp - b.timestamp)
  let timeline: SlotScoreSummary["timeline"] = []
  let running = exercise.startingScore
  for (const ev of events) {
    running = Math.max(0, running + ev.delta)
    timeline.push({
      timestamp: ev.timestamp,
      score: running,
      event: ev.event,
      effectId: ev.effectId,
      status: ev.status,
    })
  }
  currentScore = running
  let startingScore = exercise.startingScore
  const objective = clock.scoring?.model === "objectives"
  let objectivesScored: number | undefined
  if (objective) {
    const result = computeObjectiveScore({
      scoring: clock.scoring!.objectives,
      catalog: clock.catalog ?? [],
      effects: sentEffects,
      grades: gradeByEffect,
      penalties: confirmedRoe.map((v) => ({ timestamp: v.reviewedAt ?? v.createdAt, points: v.pointsPenalty, event: `ROE penalty: ${v.label}` })),
      pauses,
    })
    startingScore = 100
    currentScore = result.score
    objectivesScored = result.scored
    timeline = result.timeline
  }

  const criteria = clock.scoring?.rubric ?? []
  const rubricMax = criteria.reduce((sum, c) => sum + c.max, 0)
  const given = (clock.rubric ?? []).filter((r) => r.slotId === slot.id && criteria.some((c) => c.id === r.criterion))
  const rubricScore = given.length > 0 ? given.reduce((sum, r) => sum + r.score, 0) : null
  const rubricWeight = clock.scoring?.rubricWeight ?? 0
  const combinedScore =
    rubricWeight > 0 && rubricMax > 0
      ? Math.round(((Math.min(1, currentScore / startingScore) * (1 - rubricWeight) + ((rubricScore ?? 0) / rubricMax) * rubricWeight) * 1000)) / 10
      : null

  const meanTimeToRemediateMs =
    remediationDurations.length > 0
      ? Math.round(remediationDurations.reduce((sum, v) => sum + v, 0) / remediationDurations.length)
      : null

  const teamResponders = new Set(
    members
      .filter((m) => m.cell === "blue" && m.slotId === slot.id)
      .map((m) => normalizeExerciseUsername(m.username)),
  )
  const notifications = injects.filter(
    (inj) =>
      inj.status === "delivered" &&
      (inj.slotId === null || inj.slotId === slot.id) &&
      (inj.audience === "blue" || inj.audience === "all"),
  )
  const ackFor = (inj: ExerciseInject): { acknowledgedAt: number } | null => {
    const teamAck = inj.acks?.find((a) => a.slotId === slot.id)
    if (teamAck) return teamAck
    return inj.acknowledgedAt != null &&
      inj.acknowledgedBy != null &&
      teamResponders.has(normalizeExerciseUsername(inj.acknowledgedBy))
      ? { acknowledgedAt: inj.acknowledgedAt }
      : null
  }
  const acknowledged = notifications.filter((inj) => ackFor(inj) !== null)
  const pending = notifications.filter((inj) => ackFor(inj) === null)
  const latencies = acknowledged
    .map((inj) => notificationAckLatencyMs({ deliveredAt: inj.deliveredAt, acknowledgedAt: ackFor(inj)!.acknowledgedAt }, pauses))
    .filter((ms) => ms !== null)

  const pendingSince = pending.flatMap((inj) => (inj.deliveredAt == null ? [] : [inj.deliveredAt]))

  return {
    slotId: slot.id,
    slotName: slot.name,
    rangeId: slot.rangeId,
    startingScore,
    currentScore,
    effectsSent: sentEffects.length,
    effectsInEffect,
    effectsInEffectAuto,
    effectsInEffectManual,
    effectsBlocked,
    effectsUnknown,
    effectsAwaiting,
    effectsPrevented,
    checkErrors,
    scoringModel: objective ? "objectives" : "points",
    ...(objectivesScored !== undefined ? { objectivesScored } : {}),
    meanTimeToDetectMs: detections.length ? Math.round(detections.reduce((sum, v) => sum + v, 0) / detections.length) : null,
    rubricScore,
    rubricMax,
    combinedScore,
    meanTimeToRemediateMs,
    notificationsDelivered: notifications.length,
    notificationsAcknowledged: acknowledged.length,
    notificationsPending: pending.length,
    meanTimeToAckMs: latencies.length
      ? Math.round(latencies.reduce((total, ms) => total + ms, 0) / latencies.length)
      : null,
    oldestPendingNotificationAt: pendingSince.length ? Math.min(...pendingSince) : null,
    roePenaltiesApplied: confirmedRoe.length,
    roePointsDeducted,
    roePendingReview: pendingRoe.length,
    timeline,
  }
}

export function computeExerciseScoreboard(exerciseId: string): SlotScoreSummary[] {
  const exercise = getExerciseRecord(exerciseId)
  if (!exercise) return []
  const archived = archivedScoreboard(exerciseId)
  if (archived) return archived
  const slots = listExerciseSlots(exerciseId)
  const effects = listExerciseEffects(exerciseId)
  const grades = listExerciseGrades(exerciseId)
  const injects = listExerciseInjects(exerciseId)
  const members = listExerciseMembers(exerciseId)
  const roeViolations = listExerciseRoeViolations(exerciseId, undefined, null)
  const clock = {
    pauses: listExercisePauses(exerciseId),
    now: Date.now(),
    scoring: getExercisePlan(exerciseId).scoring,
    catalog: getCatalogForExercise(exerciseId),
    rubric: listRubricScores(exerciseId),
  }
  return slots.map((slot) => computeSlotScore(exercise, slot, effects, grades, injects, members, roeViolations, clock))
}

export interface CheckSweepResult {
  exerciseId: string
  checked: number
  inEffect: number
  blocked: number
  errors: number
  /** Checked effects that have not appeared on the target yet. */
  awaiting: number
  /** Total sent effects without an automated guest-agent check (including already graded). */
  skippedManual: number
  /** Manual-only sent effects still in effect and awaiting White Cell grading. */
  manualPendingReview: number
  runs: ExerciseCheckRun[]
}

/** A blocked effect is rechecked this many intervals apart once it has stayed blocked for a while. */
const SETTLED_AFTER_MS = 10 * 60_000
const SETTLED_SLOWDOWN = 10
const MAX_BATCH = 8

type PlannedCheck = { fx: ExerciseEffect; vm: ExerciseVm; argv: string[]; inEffectExitCode: number }

/**
 * Run out-of-band QEMU guest-agent checks for all `sent` effects in an exercise
 * (or a single slot) that have a target VM and check specification.
 */
export async function runExerciseCheckSweep(
  exerciseId: string,
  options?: {
    slotId?: string
    triggeredBy?: string
    source?: "auto" | "manual"
    /** Someone asked for this sweep: check settled effects too and keep every result. */
    force?: boolean
    execOverride?: typeof proxmoxGuestExec
  },
): Promise<CheckSweepResult> {
  const exercise = getExerciseRecord(exerciseId)
  if (!exercise) throw new Error("Exercise not found.")
  const allSentEffects = listExerciseEffects(exerciseId, options?.slotId).filter(
    (fx) => fx.status === "sent" && fx.slotId != null,
  )
  const gradeByEffect = new Map(listExerciseGrades(exerciseId).map((g) => [g.effectId, g]))
  const automatic = (fx: ExerciseEffect) => effectHasAutoCheck(fx) && !gradeByEffect.get(fx.id)?.override
  const manualEffects = allSentEffects.filter((fx) => !automatic(fx))
  const manualPendingReview = manualEffects.filter((fx) => {
    if (gradeByEffect.get(fx.id)?.override) return false
    const status = gradeByEffect.get(fx.id)?.status ?? "in_effect"
    return status === "in_effect"
  }).length
  const source = options?.source ?? "auto"
  const actorName = options?.triggeredBy || "grading-engine"
  const now = Date.now()
  const held = new Set(listExerciseSlots(exerciseId).filter((s) => s.heldAt).map((s) => s.id))
  const superseded = supersededEffectIds(allSentEffects, gradeByEffect)
  const effects = allSentEffects.filter((fx) => {
    if (!automatic(fx) || superseded.has(fx.id)) return false
    if (!options?.force && held.has(fx.slotId!)) return false
    const grade = gradeByEffect.get(fx.id)
    if (options?.force || source !== "auto" || grade?.status !== "blocked" || grade.blockedAt == null || grade.lastCheckedAt == null) return true
    if (now - grade.blockedAt < SETTLED_AFTER_MS) return true
    return now - grade.lastCheckedAt >= exercise.checkIntervalSeconds * 1000 * SETTLED_SLOWDOWN
  })

  const summary: CheckSweepResult = {
    exerciseId,
    checked: 0,
    inEffect: 0,
    blocked: 0,
    errors: 0,
    awaiting: 0,
    skippedManual: manualEffects.length,
    manualPendingReview,
    runs: [],
  }
  if (effects.length === 0) return summary

  // Checks run commands inside a VM, so its VMID must still belong to this exercise.
  if (!options?.execOverride) await refreshExercisePresenceWithin(exerciseId, 8_000)
  const execFn = options?.execOverride ?? proxmoxGuestExec
  const creds = options?.execOverride
    ? { host: "mock", user: "mock", password: "mock" }
    : resolveExerciseProxmoxCredentials()
  const auth = options?.execOverride ? undefined : await exerciseProxmoxAuth(creds)

  function record(fx: ExerciseEffect, vm: ExerciseVm, result: GuestCheckResult, inEffectExitCode: number, durationMs: number) {
    // The team may have been reset, or the grade overridden, while the check ran.
    const current = getExerciseEffect(fx.id)
    const grade = getExerciseGradeForEffect(fx.id)
    if (!current || current.archivedAt || current.status !== "sent" || grade?.override) return
    const { status, snippet } = interpretGuestCheckResult(result, inEffectExitCode)
    summary.checked++

    const previous = source === "auto" && !options?.force ? latestExerciseCheckRun(fx.id) : null
    if (!previous || previous.status !== status || previous.outputSnippet !== snippet) {
      summary.runs.push(
        insertExerciseCheckRun({
          exerciseId,
          slotId: fx.slotId!,
          effectId: fx.id,
          targetProxmoxId: vm.proxmoxId,
          status,
          exitCode: result.exitCode,
          outputSnippet: snippet,
          durationMs,
          source,
        }),
      )
    }

    if (status !== "in_effect" && status !== "blocked") {
      summary.errors++
      touchExerciseGrade(fx.id, { error: snippet })
      if (vm.cell === "blue" && /guest agent is not running/i.test(snippet)) {
        try {
          raiseExerciseRoeViolation({
            exerciseId,
            slotId: fx.slotId,
            ruleId: "guest_agent_tamper",
            source: "auto",
            targetHost: vm.name,
            details: `Out-of-band grading probe on ${vm.name} (VMID ${vm.proxmoxId}) reported: ${snippet}`,
            createdBy: "grading-engine",
            dedupeWindowMs: 15 * 60_000,
          })
        } catch {
          // non-fatal
        }
      }
      return
    }

    if (grade?.status === "awaiting" && status === "blocked" && fx.checkSpec?.objective !== "hardening") {
      summary.awaiting++
      touchExerciseGrade(fx.id, { output: snippet })
      return
    }
    if (status === "in_effect") summary.inEffect++
    else summary.blocked++
    if (grade?.status === status) {
      touchExerciseGrade(fx.id, { output: snippet })
      return
    }
    recordExerciseGrade({
      exerciseId,
      slotId: fx.slotId,
      effectId: fx.id,
      status,
      recordedBy: actorName,
      source,
      output: snippet,
    })
  }

  // Bounded concurrency: up to 4 DIFFERENT VMs in parallel, strictly serialized per VM
  // so multiple checks targeting the same VM never saturate its QEMU guest-agent channel
  // or spawn simultaneous PowerShell instances on a Windows guest.
  const effectsByVm = new Map<number, ExerciseEffect[]>()
  for (const fx of effects) {
    const vmid = fx.targetProxmoxId!
    const list = effectsByVm.get(vmid)
    if (list) list.push(fx)
    else effectsByVm.set(vmid, [fx])
  }
  const vmQueues = Array.from(effectsByVm.values())
  const concurrency = Math.min(4, vmQueues.length)
  let queueIdx = 0

  const exec = (vm: ExerciseVm, argv: string[], os: "windows" | "linux") =>
    withVmGuestExecLock(vm.proxmoxId, () =>
      execFn(creds, vm.proxmoxId, argv, { auth, timeoutMs: os === "windows" ? 45_000 : 20_000 }),
    )

  async function runOne(check: PlannedCheck) {
    const res = await exec(check.vm, check.argv, check.fx.checkSpec!.os)
    record(check.fx, check.vm, res, check.inEffectExitCode, res.durationMs)
  }

  async function runBatch(batch: PlannedCheck[]) {
    if (batch.length === 1) return runOne(batch[0]!)
    const { vm } = batch[0]!
    const os = batch[0]!.fx.checkSpec!.os
    const argv = buildBatchedCheckCommand(os, batch.map((c) => ({ spec: c.fx.checkSpec!, argv: c.argv })))
    const res = await exec(vm, argv, os)
    const share = Math.round(res.durationMs / batch.length)
    const parts = parseBatchedCheckOutput(res, batch.length)
    if (parts) {
      batch.forEach((c, i) => record(c.fx, vm, parts[i]!, c.inEffectExitCode, share))
    } else if (!res.ok && !/timed out/i.test(res.error ?? "")) {
      for (const c of batch) record(c.fx, vm, res, c.inEffectExitCode, share)
    } else {
      for (const c of batch) await runOne(c)
    }
  }

  async function worker() {
    while (queueIdx < vmQueues.length) {
      const vmEffects = vmQueues[queueIdx++]!
      const vm = getExerciseVmByProxmoxId(vmEffects[0]!.targetProxmoxId!)
      if (!vm || vm.exerciseId !== exerciseId) continue
      if (!options?.execOverride && !isSlotConfirmedLive(vm.slotId)) {
        for (const fx of vmEffects) {
          record(fx, vm, { ok: false, exitCode: null, stdout: "", stderr: "", error: "Ludus did not confirm this VM still exists." }, 0, 0)
        }
        continue
      }
      const batchable: Record<"windows" | "linux", PlannedCheck[]> = { windows: [], linux: [] }
      const single: PlannedCheck[] = []
      for (const fx of vmEffects) {
        if (fx.slotId !== vm.slotId) continue
        try {
          const check = { fx, vm, ...buildGuestAgentCheckCommand(fx.checkSpec!) }
          if (canBatchCheck(fx.checkSpec!, check.argv)) batchable[fx.checkSpec!.os].push(check)
          else single.push(check)
        } catch (err) {
          record(fx, vm, { ok: false, exitCode: null, stdout: "", stderr: "", error: err instanceof Error ? err.message : String(err) }, 0, 0)
        }
      }
      for (const list of Object.values(batchable)) {
        for (let i = 0; i < list.length; i += MAX_BATCH) await runBatch(list.slice(i, i + MAX_BATCH))
      }
      for (const check of single) await runOne(check)
    }
  }

  await Promise.all(Array.from({ length: concurrency }, () => worker()))
  return summary
}

// ── Background Check & Inject Scheduler ───────────────────────────────────────

type SchedulerState = {
  timer: ReturnType<typeof setInterval> | null
  lastSweepByExercise: Map<string, number>
  inflight: Set<string>
  vmLocks?: Map<number, Promise<void>>
}

const g = globalThis as typeof globalThis & { __luxExerciseScheduler?: SchedulerState }

function schedulerState(): SchedulerState {
  if (!g.__luxExerciseScheduler) {
    g.__luxExerciseScheduler = {
      timer: null,
      lastSweepByExercise: new Map(),
      inflight: new Set(),
      vmLocks: new Map(),
    }
  }
  if (!g.__luxExerciseScheduler.vmLocks) {
    g.__luxExerciseScheduler.vmLocks = new Map()
  }
  return g.__luxExerciseScheduler
}

/**
 * Serialize QEMU guest-agent checks targeting the same Proxmox VM across both
 * manual and background sweeps so concurrent sweeps cannot pile up PowerShell
 * processes on a single guest.
 */
export async function withVmGuestExecLock<T>(proxmoxId: number, fn: () => Promise<T>): Promise<T> {
  const locks = schedulerState().vmLocks!
  const prev = locks.get(proxmoxId) ?? Promise.resolve()
  let release!: () => void
  const next = new Promise<void>((resolve) => {
    release = resolve
  })
  const tail = prev.then(() => next)
  locks.set(proxmoxId, tail)
  await prev
  try {
    return await fn()
  } finally {
    release()
    if (locks.get(proxmoxId) === tail) {
      locks.delete(proxmoxId)
    }
  }
}

async function schedulerTick(): Promise<void> {
  if (!getSettings().exerciseEnabled) return
  const state = schedulerState()
  const now = Date.now()
  let allExercises: ExerciseRecord[]
  try {
    const closed = listClosedExerciseIds()
    allExercises = listExerciseRecords().filter((ex) => !closed.has(ex.id))
  } catch {
    return
  }

  // Compare every exercise with Ludus, whether or not anyone has it open: deleted ranges and VMs
  // are dropped, and a slot that finished deploying is synced and put into testing mode.
  for (const ex of allExercises) {
    const every = ex.status === "ended" ? 10 * 60_000 : 60_000
    void refreshExercisePresence(ex.id, { maxAgeMs: every })
    if (ex.status !== "ended") checkProvisioningSlots(ex.id)
    const upkeep = `upkeep:${ex.id}`
    if (ex.status !== "ended" && !state.inflight.has(upkeep) && now - (state.lastSweepByExercise.get(upkeep) ?? 0) >= 30_000) {
      state.inflight.add(upkeep)
      state.lastSweepByExercise.set(upkeep, now)
      void maintainExerciseEffects(ex)
        .catch((err) => logWarn(`[exercise-scheduler] upkeep failed for ${ex.id}: ${err instanceof Error ? err.message : String(err)}`))
        .finally(() => state.inflight.delete(upkeep))
    }
  }

  const exercises = allExercises.filter((ex) => ex.status === "running")

  for (const ex of exercises) {
    // Queued notifications (status="scheduled") are NOT auto-delivered; White Cell,
    // Exercise Control, and LUX Admins receive due-time indicators in the UI and
    // explicitly choose when to send (including overriding early or holding late).

    const due = `due:${ex.id}`
    if (!state.inflight.has(due)) {
      state.inflight.add(due)
      void runDueScheduledEffects(ex)
        .catch((err) => logWarn(`[exercise-scheduler] scheduled run failed for ${ex.id}: ${err instanceof Error ? err.message : String(err)}`))
        .finally(() => state.inflight.delete(due))
    }

    // Run out-of-band grading sweep when interval has elapsed.
    const last = state.lastSweepByExercise.get(ex.id) ?? 0
    if (now - last < ex.checkIntervalSeconds * 1000) continue
    if (state.inflight.has(ex.id)) continue
    state.inflight.add(ex.id)
    state.lastSweepByExercise.set(ex.id, now)
    void runExerciseCheckSweep(ex.id, { source: "auto", triggeredBy: "grading-scheduler" })
      .catch((err) => {
        console.warn(`[exercise-scheduler] sweep failed for ${ex.id}:`, err instanceof Error ? err.message : err)
      })
      .finally(() => {
        state.inflight.delete(ex.id)
      })
  }
}

/**
 * Start the background check/inject scheduler once per server process.
 * Safe to call repeatedly from exercise routes.
 */
export function ensureExerciseCheckScheduler(): void {
  if (process.env.NODE_ENV === "test") return
  const state = schedulerState()
  if (state.timer) return
  state.timer = setInterval(() => {
    void schedulerTick()
  }, 15_000)
  if (typeof state.timer.unref === "function") state.timer.unref()
}

export function listRecentCheckRunsForExercise(exerciseId: string, limit = 100): ExerciseCheckRun[] {
  return listExerciseCheckRuns(exerciseId, limit)
}
