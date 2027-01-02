import "server-only"

import { getDb } from "@/lib/core/db"
import { invalidateCalderaSlotSnapshotCache } from "@/lib/exercise/caldera-client"
import { stopExerciseCaldera } from "@/lib/exercise/effect-actions"
import { runExerciseCheckSweep } from "@/lib/exercise/grading-engine"
import { isParticipantName } from "@/lib/exercise/platform/access-policy"
import { disableAllExerciseAccounts } from "@/lib/exercise/platform/accounts"
import { isExerciseClosed } from "@/lib/exercise/platform/closure-state"
import { activeExerciseJobs, enqueueExerciseJob, exerciseJobPayload, listExerciseJobs, retryExerciseJob, skipFailedSteps, registerExerciseJob, type JobContext } from "@/lib/exercise/platform/jobs"
import { getSlotPlan, setSlotAnalystSeats } from "@/lib/exercise/platform/slot-plans"
import type { CloseDisposition, ExerciseClosure, ExerciseJob, TeamDebrief } from "@/lib/exercise/platform/types"
import { invalidateExercisePresence } from "@/lib/exercise/range-presence"
import { normalizeLudusRangeVms, readLudusRange } from "@/lib/exercise/range-read"
import { buildExerciseReportData, renderExerciseReportHtml, renderExerciseReportMarkdown } from "@/lib/exercise/report"
import { resolveExerciseLudusApiKey } from "@/lib/exercise/service-auth"
import { cancelQueuedDeploy, forgetSlotConfig, resetExerciseSlotToClean } from "@/lib/exercise/slot-lifecycle"
import {
  createExerciseInject,
  createExerciseRecord,
  createExerciseSlot,
  getExerciseControlCalderaApiKey,
  getExerciseRecord,
  getExerciseSlot,
  getExerciseSlotCalderaApiKey,
  listExerciseInjects,
  listExerciseMembers,
  listExerciseSlots,
  listExerciseVmHistory,
  listExerciseVms,
  listManuallyMappedVmIds,
  listUnmappedExerciseVms,
  setExerciseMember,
  updateExerciseLifecycle,
  updateExerciseSettings,
  updateExerciseSlot,
  upsertExerciseVm,
} from "@/lib/exercise/store"
import type { ExerciseSlot } from "@/lib/exercise/types"
import { hotcloneRangeGuard } from "@/lib/hotclone/guard"
import { deleteRangeAndWait, powerRange } from "@/lib/hotclone/ludus-range"
import { revokeExerciseVncSessions } from "@/lib/proxmox/vnc-token-store"
import { releaseRangeVnet } from "@/lib/sdn/range-vnet-control"

export const BACKGROUND_SNAPSHOT_TIMEOUT_MS = 9 * 60_000

export interface CloseOptions {
  disposition: CloseDisposition
  releaseDebrief: boolean
  debriefNote: string
  disableAccounts: boolean
  ignoreSweepErrors: boolean
  nextName: string
  keepStaff: boolean
}

interface ClosePayload extends CloseOptions {
  teams: Array<{ slotId: string; rangeId: string; rangeNumber: number | null; vmids: number[] }>
}

interface Row {
  archived_at: number
  archived_by: string
  disposition: CloseDisposition
  debrief_json: string
  debrief_note: string
  debrief_released_at: number | null
  next_exercise_id: string | null
}

export function getExerciseClosure(exerciseId: string): ExerciseClosure | null {
  const r = getDb()
    .prepare("SELECT archived_at, archived_by, disposition, debrief_json, debrief_note, debrief_released_at, next_exercise_id FROM exercise_closures WHERE exercise_id = ?")
    .get(exerciseId) as Row | undefined
  if (!r) return null
  return {
    archivedAt: r.archived_at,
    archivedBy: r.archived_by,
    disposition: r.disposition,
    debriefNote: r.debrief_note,
    debriefReleasedAt: r.debrief_released_at,
    nextExerciseId: r.next_exercise_id,
    teams: JSON.parse(r.debrief_json) as TeamDebrief[],
  }
}

export function setDebriefReleased(exerciseId: string, released: boolean, note?: string): ExerciseClosure {
  if (!isExerciseClosed(exerciseId)) throw new Error("Close the exercise before releasing its debrief.")
  getDb()
    .prepare("UPDATE exercise_closures SET debrief_released_at = ?, debrief_note = COALESCE(?, debrief_note) WHERE exercise_id = ?")
    .run(released ? Date.now() : null, note?.slice(0, 5000) ?? null, exerciseId)
  return getExerciseClosure(exerciseId)!
}

function hasVms(slot: ExerciseSlot): boolean {
  return listExerciseVms(slot.exerciseId, slot.id).length > 0
}

export function nextCohortProblem(exerciseId: string): string | null {
  const slots = listExerciseSlots(exerciseId)
  if (slots.length === 0) return "This exercise has no teams."
  const missing = slots.filter((s) => s.cleanSnapshotAt == null || !hasVms(s))
  return missing.length > 0 ? `No clean snapshot to reset to: ${missing.map((s) => s.name).join(", ")}.` : null
}

const TEAM_STEP: Record<CloseDisposition, string | null> = {
  power_off: "Power off",
  destroy: "Destroy",
  next_cohort: "Reset",
  keep: null,
}

export function startCloseExercise(exerciseId: string, opts: CloseOptions, by: string, apiKey?: string): ExerciseJob {
  const exercise = getExerciseRecord(exerciseId)
  if (!exercise) throw new Error("Exercise not found.")
  if (isExerciseClosed(exerciseId)) throw new Error("This exercise is already closed.")
  if (activeExerciseJobs(exerciseId).length > 0) throw new Error("Wait for the running background job to finish, or cancel it.")
  const slots = listExerciseSlots(exerciseId)
  const busy = slots.find((s) => (s.status === "provisioning" && !s.deployQueuedAt) || s.status === "resetting")
  if (busy && opts.disposition !== "keep") throw new Error(`${busy.name} is still ${busy.status === "resetting" ? "resetting" : "deploying"}.`)
  if (opts.disposition === "next_cohort") {
    const problem = nextCohortProblem(exerciseId)
    if (problem) throw new Error(problem)
  }
  const verb = TEAM_STEP[opts.disposition]
  if (verb && !resolveExerciseLudusApiKey(apiKey)) throw new Error("No service or admin Ludus API key is configured.")

  const payload: ClosePayload = {
    ...opts,
    debriefNote: opts.debriefNote.slice(0, 5000),
    nextName: opts.nextName.trim() || `${exercise.name} (next cohort)`,
    teams: slots.map((s) => ({
      slotId: s.id,
      rangeId: s.rangeId,
      rangeNumber: s.rangeNumber,
      vmids: [...listExerciseVms(exerciseId, s.id), ...listUnmappedExerciseVms(s.id)].map((v) => v.proxmoxId),
    })),
  }
  return enqueueExerciseJob({
    exerciseId,
    kind: "close",
    title: `Close ${exercise.name}`,
    payload,
    createdBy: by,
    apiKey,
    steps: [
      { key: "sweep", label: "Final grading sweep" },
      { key: "end", label: "End the exercise" },
      { key: "archive", label: "Archive the report" },
      ...(opts.releaseDebrief ? [{ key: "debrief", label: "Release the debrief" }] : []),
      ...(verb ? slots.map((s) => ({ key: `team:${s.id}`, label: `${verb} ${s.name} (${s.rangeId})` })) : []),
      { key: "release", label: opts.disposition === "next_cohort" ? `Hand ranges to ${payload.nextName}` : "Release the ranges" },
    ],
  })
}

function buildDebriefs(exerciseId: string, data: NonNullable<ReturnType<typeof buildExerciseReportData>>): TeamDebrief[] {
  const vms = new Map(listExerciseVmHistory(exerciseId).map((v) => [v.proxmoxId, v.hostname || v.name]))
  const grades = new Map(data.grades.map((g) => [g.effectId, g]))
  return data.scoreboard.map((s) => ({
    slotId: s.slotId,
    teamName: s.slotName,
    score: s.currentScore,
    startingScore: s.startingScore,
    effectsSent: s.effectsSent,
    effectsBlocked: s.effectsBlocked,
    meanTimeToRemediateMs: s.meanTimeToRemediateMs,
    notificationsDelivered: s.notificationsDelivered,
    notificationsAcknowledged: s.notificationsAcknowledged,
    roePointsDeducted: s.roePointsDeducted,
    percent: s.scoringModel === "objectives" ? (s.combinedScore ?? s.currentScore) : null,
    effects: data.effects
      .filter((fx) => fx.slotId === s.slotId && fx.sentAt != null && (fx.status === "sent" || fx.status === "killed"))
      .sort((a, b) => (a.sentAt ?? 0) - (b.sentAt ?? 0))
      .map((fx) => {
        const g = grades.get(fx.id)
        return {
          label: fx.label,
          tactic: fx.mitreTactic,
          technique: fx.mitreTechnique,
          target: fx.targetProxmoxId != null ? (vms.get(fx.targetProxmoxId) ?? null) : null,
          sentAt: fx.sentAt,
          outcome: fx.prevented ? "prevented" : fx.status === "killed" ? "stopped" : (g?.status ?? "in_effect"),
          blockedAt: g?.blockedAt ?? null,
          note: g?.lastCheckSource === "manual" && g.note !== "Recorded when the approved effect was sent." ? g.note : null,
        }
      }),
  }))
}

function archive(exerciseId: string, by: string, opts: CloseOptions): void {
  if (isExerciseClosed(exerciseId)) return
  const data = buildExerciseReportData(exerciseId)
  const html = renderExerciseReportHtml(exerciseId)
  const md = renderExerciseReportMarkdown(exerciseId)
  if (!data || html == null || md == null) throw new Error("Exercise not found.")
  getDb()
    .prepare(
      `INSERT INTO exercise_closures (exercise_id, archived_at, archived_by, disposition, report_json, report_html, report_markdown, debrief_json, debrief_note)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(exerciseId, Date.now(), by, opts.disposition, JSON.stringify(data), html, md, JSON.stringify(buildDebriefs(exerciseId, data)), opts.debriefNote)
}

async function destroyTeamRange(apiKey: string, team: ClosePayload["teams"][number]): Promise<string> {
  const guard = hotcloneRangeGuard(team.rangeId, "delete_range")
  if (!guard.allowed) throw new Error(guard.error)
  const read = await readLudusRange(apiKey, team.rangeId)
  if (read.state === "unknown") throw new Error(read.error)
  if (read.state === "missing") return "Already gone."
  const number = read.range.rangeNumber
  await deleteRangeAndWait(apiKey, team.rangeId, {
    confirm: async (range) => {
      // Ludus reuses range IDs, so only the range this exercise used is deleted.
      if (team.rangeNumber != null && range.rangeNumber !== team.rangeNumber) {
        throw new Error(`${team.rangeId} is a different range now, so it was left alone.`)
      }
      const known = new Set(team.vmids)
      const foreign = normalizeLudusRangeVms(range).filter((vm) => !known.has(vm.proxmoxId))
      if (foreign.length > 0) throw new Error(`${team.rangeId} holds VMs this exercise never had (${foreign[0]!.name}), so it was left alone.`)
    },
  })
  if (typeof number === "number" && number > 0) await releaseRangeVnet(number).catch(() => null)
  return "Range deleted."
}

/** Free the range IDs and VMIDs. Slot rows stay so members keep their team. */
function releaseRanges(exerciseId: string, payload: ClosePayload, by: string): string | null {
  const db = getDb()
  const exercise = getExerciseRecord(exerciseId)!
  const existing = getExerciseClosure(exerciseId)?.nextExerciseId
  if (existing) return existing
  const next = db.transaction((): string | null => {
    const slots = listExerciseSlots(exerciseId)
    const saved = slots.map((slot) => ({
      slot,
      vms: listExerciseVms(exerciseId, slot.id),
      manual: listManuallyMappedVmIds(slot.id),
      unmapped: listUnmappedExerciseVms(slot.id),
      calderaKey: getExerciseSlotCalderaApiKey(slot.id),
      seats: getSlotPlan(slot.id).analystSeats,
    }))
    const controlKey = getExerciseControlCalderaApiKey(exerciseId)
    const now = Date.now()
    db.prepare("UPDATE exercise_vms SET removed_at = ?, removed_reason = 'gone' WHERE exercise_id = ? AND removed_at IS NULL").run(now, exerciseId)
    db.prepare(
      `UPDATE exercise_slots SET range_id = 'closed:' || id, status = 'not_deployed', deploy_queued_at = NULL, last_error = NULL,
       testing_retry_at = NULL, caldera_api_key_enc = NULL, updated_at = ? WHERE exercise_id = ?`,
    ).run(now, exerciseId)
    db.prepare(
      `UPDATE exercises SET range_id = NULL, control_range_id = NULL, control_caldera_url = NULL, control_caldera_api_key_enc = NULL,
       control_caldera_vm_proxmox_id = NULL WHERE id = ?`,
    ).run(exerciseId)
    if (payload.disposition !== "next_cohort") return null

    const scenario = exercise.scenarioId
      ? (db.prepare("SELECT id FROM exercise_scenarios WHERE id = ? AND status != 'archived'").get(exercise.scenarioId) as { id: string } | undefined)
      : undefined
    const created = createExerciseRecord({
      name: payload.nextName,
      description: exercise.description,
      scenarioId: scenario?.id ?? null,
      startingScore: exercise.startingScore,
      checkIntervalSeconds: exercise.checkIntervalSeconds,
      redOpsMode: exercise.redOpsMode,
      controlRangeId: exercise.controlRangeId,
      createdBy: by,
    })
    updateExerciseSettings(created.id, {
      accessPolicy: exercise.accessPolicy,
      controlCalderaUrl: exercise.controlCalderaUrl,
      controlCalderaApiKey: controlKey,
      controlCalderaTransport: exercise.controlCalderaTransport,
      controlCalderaVmProxmoxId: exercise.controlCalderaVmProxmoxId,
    })
    const moved = new Map<string, string>()
    for (const { slot, vms, manual, unmapped, calderaKey, seats } of saved) {
      const copy = createExerciseSlot({
        exerciseId: created.id,
        name: slot.name,
        rangeId: slot.rangeId,
        rangeNumber: slot.rangeNumber,
        blueprintId: slot.blueprintId,
        hotcloneSourceId: slot.hotcloneSourceId,
        cleanSnapshotName: slot.cleanSnapshotName,
        calderaUrl: slot.calderaUrl,
        calderaApiKey: calderaKey || null,
        calderaTransport: slot.calderaTransport,
        calderaVmProxmoxId: slot.calderaVmProxmoxId,
        status: "ready",
      })
      updateExerciseSlot(copy.id, { cleanSnapshotAt: slot.cleanSnapshotAt, testingEnabled: slot.testingEnabled, testingCheckedAt: slot.testingCheckedAt })
      setSlotAnalystSeats(copy.id, seats)
      for (const vm of vms) upsertExerciseVm({ ...vm, exerciseId: created.id, slotId: copy.id, manualMapping: manual.has(vm.proxmoxId) })
      for (const vm of unmapped) {
        db.prepare(
          `INSERT INTO exercise_vms (exercise_id, slot_id, range_id, proxmox_id, name, cell, removed_at, removed_reason)
           VALUES (?, ?, ?, ?, ?, 'control', ?, 'unmapped')`,
        ).run(created.id, copy.id, slot.rangeId, vm.proxmoxId, vm.name, now)
      }
      moved.set(slot.id, copy.id)
    }
    const custom = new Set(
      (db.prepare("SELECT id FROM exercise_injects WHERE exercise_id = ? AND from_scenario = 0 AND status != 'cancelled'").all(exerciseId) as Array<{ id: string }>).map((r) => r.id),
    )
    for (const inj of listExerciseInjects(exerciseId)) {
      if (!custom.has(inj.id)) continue
      createExerciseInject({
        exerciseId: created.id,
        slotId: inj.slotId ? (moved.get(inj.slotId) ?? null) : null,
        title: inj.title,
        body: inj.body,
        audience: inj.audience,
        offsetMinutes: inj.offsetMinutes,
        createdBy: by,
      })
    }
    if (payload.keepStaff) {
      for (const m of listExerciseMembers(exerciseId)) {
        if (m.cell === "blue" || isParticipantName(m.username)) continue
        setExerciseMember(created.id, m.username, m.cell, m.slotId ? (moved.get(m.slotId) ?? null) : null)
      }
    }
    db.prepare("UPDATE exercise_closures SET next_exercise_id = ? WHERE exercise_id = ?").run(created.id, exerciseId)
    return created.id
  })()
  for (const t of payload.teams) {
    forgetSlotConfig(t.rangeId)
    invalidateCalderaSlotSnapshotCache(t.slotId)
  }
  invalidateCalderaSlotSnapshotCache(exerciseId)
  invalidateExercisePresence(exerciseId)
  return next
}

async function runClose(ctx: JobContext<ClosePayload>): Promise<void> {
  const id = ctx.job.exerciseId
  const p = ctx.payload
  const by = ctx.job.createdBy

  await ctx.step("sweep", async () => {
    try {
      const r = await runExerciseCheckSweep(id, { source: "manual", force: true, triggeredBy: by })
      const detail = `${r.checked} checked, ${r.blocked} blocked, ${r.inEffect} still in effect${r.manualPendingReview ? `, ${r.manualPendingReview} awaiting a manual grade` : ""}.`
      if (r.errors === 0) return { detail, warning: r.manualPendingReview > 0 }
      if (!p.ignoreSweepErrors) throw new Error(`${r.errors} checks failed. Retry, or cancel and close again ignoring sweep errors.`)
      return { detail: `${detail} ${r.errors} checks failed.`, warning: true }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      if (!p.ignoreSweepErrors) throw err
      return { detail: `Sweep skipped: ${msg}`, warning: true }
    }
  })

  await ctx.step("end", async () => {
    if (isExerciseClosed(id)) return
    for (const slot of listExerciseSlots(id)) if (slot.deployQueuedAt) cancelQueuedDeploy(slot)
    if (getExerciseRecord(id)?.status !== "ended") updateExerciseLifecycle(id, "end")
    revokeExerciseVncSessions(id, () => true, "The exercise has ended")
    const problems = await stopExerciseCaldera(id).catch((err: unknown) => [err instanceof Error ? err.message : String(err)])
    if (problems.length > 0) return { detail: `Caldera may still be running: ${problems.slice(0, 3).join("; ")}`, warning: true }
  })

  await ctx.step("archive", async () => archive(id, by, p))
  if (p.releaseDebrief) await ctx.step("debrief", async () => void setDebriefReleased(id, true))

  if (TEAM_STEP[p.disposition]) {
    const apiKey = resolveExerciseLudusApiKey(ctx.apiKey)
    let ok = true
    for (const team of p.teams) {
      const done = await ctx.tryStep(`team:${team.slotId}`, async () => {
        const slot = getExerciseSlot(team.slotId)
        if (!slot || slot.rangeId !== team.rangeId) return { detail: "No longer part of this exercise.", skipped: true }
        if (!apiKey) throw new Error("No Ludus API key is available. Retry the job.")
        if (p.disposition === "destroy") return destroyTeamRange(apiKey, team)
        if (p.disposition === "next_cohort") {
          if (slot.status === "resetting") updateExerciseSlot(slot.id, { status: "error" })
          const r = await resetExerciseSlotToClean(getExerciseSlot(slot.id)!, apiKey, { timeoutMs: BACKGROUND_SNAPSHOT_TIMEOUT_MS, keepHistory: true })
          return r.slot.lastError ? { detail: r.slot.lastError, warning: true } : `Restored ${r.snapshotName}.`
        }
        const read = await readLudusRange(apiKey, team.rangeId)
        if (read.state === "missing") return { detail: "The range is gone.", skipped: true }
        if (read.state === "unknown") throw new Error(read.error)
        await powerRange(apiKey, team.rangeId, false)
        return "Powered off."
      })
      ok &&= done
    }
    if (!ok) return
  }

  await ctx.step("release", async () => {
    const next = releaseRanges(id, p, by)
    if (p.disableAccounts) disableAllExerciseAccounts(id)
    if (next) ctx.setResult({ nextExerciseId: next })
  })
}

export function registerCloseJob(): void {
  registerExerciseJob<ClosePayload>("close", runClose)
}

/** The close job that stopped after archiving. */
function unfinishedCloseJob(exerciseId: string): ExerciseJob | null {
  if (!isExerciseClosed(exerciseId)) return null
  const job = listExerciseJobs(exerciseId, 50).find((j) => j.kind === "close")
  return job && (job.status === "failed" || job.status === "cancelled") ? job : null
}

/** Give up on the teams that failed and release the ranges as they are. */
export function finishCloseWithoutFailedTeams(exerciseId: string, apiKey?: string): ExerciseJob {
  const job = unfinishedCloseJob(exerciseId)
  if (!job || job.status !== "failed") throw new Error("There is no failed close to finish.")
  if (exerciseJobPayload<ClosePayload>(job.id)?.disposition === "next_cohort") {
    throw new Error("Every team must be reset before the next cohort gets its range.")
  }
  skipFailedSteps(job.id)
  return retryExerciseJob(job.id, apiKey)
}
