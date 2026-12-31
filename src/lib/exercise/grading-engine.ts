import "server-only"
import { getSettings } from "@/lib/settings/settings-store"

import { buildGuestAgentCheckCommand, interpretGuestCheckResult } from "@/lib/exercise/checks"
import { resolveExerciseProxmoxCredentials } from "@/lib/exercise/service-auth"
import {
  getExerciseRecord,
  getExerciseVmByProxmoxId,
  insertExerciseCheckRun,
  listExerciseCheckRuns,
  listExerciseEffects,
  listExerciseGrades,
  listExerciseInjects,
  listExerciseMembers,
  listExerciseRecords,
  listExerciseRoeViolations,
  listExerciseSlots,
  raiseExerciseRoeViolation,
  recordExerciseGrade,
} from "@/lib/exercise/store"
import { syncSlotVmsFromLudus } from "@/lib/exercise/slot-lifecycle"
import {
  normalizeExerciseUsername,
  notificationAckLatencyMs,
  type ExerciseCheckRun,
  type ExerciseEffect,
  type ExerciseGrade,
  type ExerciseInject,
  type ExerciseMember,
  type ExerciseRecord,
  type ExerciseRoeViolation,
  type ExerciseSlot,
  type SlotScoreSummary,
} from "@/lib/exercise/types"
import { proxmoxGuestExec } from "@/lib/proxmox/proxmox-guest-agent"
import { proxmoxLogin } from "@/lib/proxmox/proxmox-http"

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
): SlotScoreSummary {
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
  const remediationDurations: number[] = []

  type TimelineEvent = {
    timestamp: number
    delta: number
    event: string
    effectId?: string
    status?: "in_effect" | "blocked" | "unknown"
  }
  const events: TimelineEvent[] = []

  for (const fx of sentEffects) {
    const grade = gradeByEffect.get(fx.id)
    const status = grade?.status ?? "in_effect"
    const sentTs = fx.sentAt ?? fx.chosenAt

    // Red action landed on slot -> apply impact penalty
    events.push({
      timestamp: sentTs,
      delta: -fx.pointsPenalty,
      event: `Red effect sent: ${fx.label}`,
      effectId: fx.id,
      status: "in_effect",
    })

    if (status === "blocked") {
      effectsBlocked++
      const blockedTs = grade?.blockedAt ?? grade?.recordedAt ?? sentTs
      const startTs = grade?.firstInEffectAt ?? sentTs
      if (blockedTs >= startTs) {
        remediationDurations.push(blockedTs - startTs)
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
      if (fx.checkSpec != null && fx.targetProxmoxId != null) {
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
  const timeline: SlotScoreSummary["timeline"] = []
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

  const meanTimeToRemediateMs =
    remediationDurations.length > 0
      ? Math.round(remediationDurations.reduce((sum, v) => sum + v, 0) / remediationDurations.length)
      : null

  const teamResponders = new Set(
    members
      .filter((m) => m.cell === "blue" && m.slotId === slot.id)
      .map((m) => normalizeExerciseUsername(m.username)),
  )
  const anyBlueResponders = new Set(
    members
      .filter((m) => m.cell === "blue")
      .map((m) => normalizeExerciseUsername(m.username)),
  )
  const notifications = injects.filter(
    (inj) =>
      inj.status === "delivered" &&
      (inj.slotId === null || inj.slotId === slot.id) &&
      (inj.audience === "blue" || inj.audience === "all"),
  )
  const acknowledged = notifications.filter(
    (inj) =>
      inj.acknowledgedAt != null &&
      inj.acknowledgedBy != null &&
      teamResponders.has(normalizeExerciseUsername(inj.acknowledgedBy)),
  )
  // Exercise-wide (slotId === null) notifications share a single acknowledgement
  // record. Once any Blue team acknowledges a shared notification, other teams
  // cannot answer it separately so it is no longer counted as pending for them;
  // non-Blue acknowledgements (e.g. White Cell) do not clear Blue pending counts.
  const pending = notifications.filter((inj) => {
    const ackedBy = inj.acknowledgedBy ? normalizeExerciseUsername(inj.acknowledgedBy) : null
    if (inj.slotId === null) {
      return !(inj.acknowledgedAt != null && ackedBy != null && anyBlueResponders.has(ackedBy))
    }
    return !(inj.acknowledgedAt != null && ackedBy != null && teamResponders.has(ackedBy))
  })
  const latencies = acknowledged.map(notificationAckLatencyMs).filter((ms) => ms !== null)

  return {
    slotId: slot.id,
    slotName: slot.name,
    rangeId: slot.rangeId,
    startingScore: exercise.startingScore,
    currentScore,
    effectsSent: sentEffects.length,
    effectsInEffect,
    effectsInEffectAuto,
    effectsInEffectManual,
    effectsBlocked,
    effectsUnknown,
    meanTimeToRemediateMs,
    notificationsDelivered: notifications.length,
    notificationsAcknowledged: acknowledged.length,
    notificationsPending: pending.length,
    meanTimeToAckMs: latencies.length
      ? Math.round(latencies.reduce((total, ms) => total + ms, 0) / latencies.length)
      : null,
    roePenaltiesApplied: confirmedRoe.length,
    roePointsDeducted,
    roePendingReview: pendingRoe.length,
    timeline,
  }
}

export function computeExerciseScoreboard(exerciseId: string): SlotScoreSummary[] {
  const exercise = getExerciseRecord(exerciseId)
  if (!exercise) return []
  const slots = listExerciseSlots(exerciseId)
  const effects = listExerciseEffects(exerciseId)
  const grades = listExerciseGrades(exerciseId)
  const injects = listExerciseInjects(exerciseId)
  const members = listExerciseMembers(exerciseId)
  const roeViolations = listExerciseRoeViolations(exerciseId, undefined, null)
  return slots.map((slot) => computeSlotScore(exercise, slot, effects, grades, injects, members, roeViolations))
}

export interface CheckSweepResult {
  exerciseId: string
  checked: number
  inEffect: number
  blocked: number
  errors: number
  /** Total sent effects without an automated guest-agent check (including already graded). */
  skippedManual: number
  /** Manual-only sent effects still in effect and awaiting White Cell grading. */
  manualPendingReview: number
  runs: ExerciseCheckRun[]
}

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
    execOverride?: typeof proxmoxGuestExec
  },
): Promise<CheckSweepResult> {
  const exercise = getExerciseRecord(exerciseId)
  if (!exercise) throw new Error("Exercise not found.")
  const allSentEffects = listExerciseEffects(exerciseId, options?.slotId).filter(
    (fx) => fx.status === "sent" && fx.slotId != null,
  )
  const effects = allSentEffects.filter(
    (fx) => fx.targetProxmoxId != null && fx.checkSpec != null,
  )
  const manualEffects = allSentEffects.filter(
    (fx) => fx.targetProxmoxId == null || fx.checkSpec == null,
  )
  const gradeByEffect = new Map(listExerciseGrades(exerciseId).map((g) => [g.effectId, g]))
  const manualPendingReview = manualEffects.filter((fx) => {
    const status = gradeByEffect.get(fx.id)?.status ?? "in_effect"
    return status === "in_effect"
  }).length
  const skippedManual = manualEffects.length

  const summary: CheckSweepResult = {
    exerciseId,
    checked: 0,
    inEffect: 0,
    blocked: 0,
    errors: 0,
    skippedManual,
    manualPendingReview,
    runs: [],
  }
  if (effects.length === 0) return summary

  const execFn = options?.execOverride ?? proxmoxGuestExec
  const creds = options?.execOverride
    ? { host: "mock", user: "mock", password: "mock" }
    : resolveExerciseProxmoxCredentials()
  const auth = options?.execOverride ? undefined : await proxmoxLogin(creds.host, creds.user, creds.password)
  const source = options?.source ?? "auto"
  const actorName = options?.triggeredBy || "grading-engine"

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

  async function worker() {
    while (queueIdx < vmQueues.length) {
      const vmEffects = vmQueues[queueIdx++]!
      for (const fx of vmEffects) {
        const vm = getExerciseVmByProxmoxId(fx.targetProxmoxId!)
        if (!vm || !fx.checkSpec || !fx.slotId) continue
        let argv: string[]
        let inEffectExitCode: number
        try {
          const built = buildGuestAgentCheckCommand(fx.checkSpec)
          argv = built.argv
          inEffectExitCode = built.inEffectExitCode
        } catch (err) {
          const run = insertExerciseCheckRun({
            exerciseId,
            slotId: fx.slotId,
            effectId: fx.id,
            targetProxmoxId: vm.proxmoxId,
            status: "error",
            exitCode: null,
            outputSnippet: err instanceof Error ? err.message : String(err),
            durationMs: 0,
            source,
          })
          summary.checked++
          summary.errors++
          summary.runs.push(run)
          continue
        }

        const timeoutMs = fx.checkSpec.os === "windows" ? 45_000 : 20_000
        const res = await withVmGuestExecLock(vm.proxmoxId, () =>
          execFn(creds, vm.proxmoxId, argv, { auth, timeoutMs }),
        )
        const interpreted = interpretGuestCheckResult(res, inEffectExitCode)
        const run = insertExerciseCheckRun({
          exerciseId,
          slotId: fx.slotId,
          effectId: fx.id,
          targetProxmoxId: vm.proxmoxId,
          status: interpreted.status,
          exitCode: res.exitCode,
          outputSnippet: interpreted.snippet,
          durationMs: res.durationMs,
          source,
        })
        summary.checked++
        summary.runs.push(run)

        if (interpreted.status === "in_effect" || interpreted.status === "blocked") {
          if (interpreted.status === "in_effect") summary.inEffect++
          else summary.blocked++
          recordExerciseGrade({
            exerciseId,
            slotId: fx.slotId,
            effectId: fx.id,
            status: interpreted.status,
            recordedBy: actorName,
            source,
            output: interpreted.snippet,
          })
        } else {
          summary.errors++
          if (vm.cell === "blue" && /guest agent is not running/i.test(interpreted.snippet)) {
            try {
              raiseExerciseRoeViolation({
                exerciseId,
                slotId: fx.slotId,
                ruleId: "guest_agent_tamper",
                source: "auto",
                targetHost: vm.name,
                details: `Out-of-band grading probe on ${vm.name} (VMID ${vm.proxmoxId}) reported: ${interpreted.snippet}`,
                createdBy: "grading-engine",
                dedupeWindowMs: 15 * 60_000,
              })
            } catch {
              // non-fatal
            }
          }
        }
      }
    }
  }

  await Promise.all(Array.from({ length: concurrency }, () => worker()))
  return summary
}

// ── Background Check & Inject Scheduler ───────────────────────────────────────

type SchedulerState = {
  timer: ReturnType<typeof setInterval> | null
  lastSweepByExercise: Map<string, number>
  lastProvisionCheckBySlot?: Map<string, number>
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
async function withVmGuestExecLock<T>(proxmoxId: number, fn: () => Promise<T>): Promise<T> {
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
  if (!state.lastProvisionCheckBySlot) state.lastProvisionCheckBySlot = new Map()
  const now = Date.now()
  let allExercises: ExerciseRecord[]
  try {
    allExercises = listExerciseRecords()
  } catch {
    return
  }

  // Watch provisioning blue-team slots (even while the exercise is still in draft):
  // as soon as Ludus reports SUCCESS, sync VMs and automatically place the range into
  // Ludus testing mode (no external Internet).
  for (const ex of allExercises) {
    if (ex.status === "ended") continue
    let slots: ExerciseSlot[]
    try {
      slots = listExerciseSlots(ex.id)
    } catch {
      continue
    }
    for (const slot of slots) {
      if (slot.status !== "provisioning") continue
      const lockKey = `slot:${slot.id}`
      const lastCheck = state.lastProvisionCheckBySlot.get(slot.id) ?? 0
      if (now - lastCheck < 30_000 || state.inflight.has(lockKey)) continue
      state.inflight.add(lockKey)
      state.lastProvisionCheckBySlot.set(slot.id, now)
      void syncSlotVmsFromLudus(slot, undefined, { autoEnableTesting: true })
        .catch(() => null)
        .finally(() => {
          state.inflight.delete(lockKey)
        })
    }
  }

  const exercises = allExercises.filter((ex) => ex.status === "running")

  for (const ex of exercises) {
    // Queued notifications (status="scheduled") are NOT auto-delivered; White Cell,
    // Exercise Control, and LUX Admins receive due-time indicators in the UI and
    // explicitly choose when to send (including overriding early or holding late).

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
