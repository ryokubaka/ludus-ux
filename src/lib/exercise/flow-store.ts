import "server-only"

import { getDb } from "@/lib/core/db"
import { EFFECT_EVENT_KINDS, type EffectEvent, type EffectEventKind } from "@/lib/exercise/flow-types"
import { assertExerciseOpen } from "@/lib/exercise/platform/closure-state"
import { getExerciseEffect, getExerciseRecord, getExerciseSlot, recordExerciseGrade } from "@/lib/exercise/store"
import { computeExerciseElapsedMs, effectHasAutoCheck, normalizeExerciseUsername, type ExerciseEffect, type ExerciseRecord, type ExerciseSlot } from "@/lib/exercise/types"

const clean = (text: string | null | undefined, max = 500) => text?.trim().slice(0, max) || null

export function recordEffectEvent(fx: Pick<ExerciseEffect, "id" | "exerciseId">, kind: EffectEventKind, actor: string, note?: string | null): void {
  getDb()
    .prepare("INSERT INTO exercise_effect_events (exercise_id, effect_id, kind, actor, note, at) VALUES (?, ?, ?, ?, ?, ?)")
    .run(fx.exerciseId, fx.id, kind, normalizeExerciseUsername(actor), clean(note), Date.now())
}

export function listEffectEvents(exerciseId: string, limit = 500): EffectEvent[] {
  const rows = getDb()
    .prepare("SELECT id, effect_id, kind, actor, note, at FROM exercise_effect_events WHERE exercise_id = ? ORDER BY at DESC, id DESC LIMIT ?")
    .all(exerciseId, limit) as Array<{ id: number; effect_id: string; kind: string; actor: string; note: string | null; at: number }>
  return rows
    .filter((r) => EFFECT_EVENT_KINDS.includes(r.kind as EffectEventKind))
    .map((r) => ({ id: r.id, effectId: r.effect_id, kind: r.kind as EffectEventKind, actor: r.actor, note: r.note, at: r.at }))
}

/** Change one effect and log it together. `sql` must be a guarded UPDATE whose last parameter is the id. */
function transition(fx: ExerciseEffect, kind: EffectEventKind, actor: string, note: string | null | undefined, refused: string, sql: string, ...args: unknown[]): ExerciseEffect {
  assertExerciseOpen(fx.exerciseId)
  const db = getDb()
  db.transaction(() => {
    if (!db.prepare(sql).run(...args, fx.id).changes) throw new Error(refused)
    recordEffectEvent(fx, kind, actor, note)
  })()
  return getExerciseEffect(fx.id)!
}

export function setEffectSchedule(fx: ExerciseEffect, atMs: number | null, actor: string, label?: string): ExerciseEffect {
  return transition(
    fx,
    atMs == null ? "unscheduled" : "scheduled",
    actor,
    label,
    "Only an approved effect can be scheduled.",
    "UPDATE exercise_effects SET scheduled_at_ms = ?, scheduled_by = ?, error_message = NULL WHERE status = 'approved' AND archived_at IS NULL AND id = ?",
    atMs,
    atMs == null ? null : normalizeExerciseUsername(actor),
  )
}

export function dropEffectSchedule(fx: ExerciseEffect, reason: string): void {
  const db = getDb()
  db.transaction(() => {
    db.prepare("UPDATE exercise_effects SET scheduled_at_ms = NULL, scheduled_by = NULL, error_message = COALESCE(error_message, ?) WHERE id = ?").run(reason.slice(0, 500), fx.id)
    recordEffectEvent(fx, "schedule_failed", "scheduler", reason)
  })()
}

/** Runs that came due during a hold or freeze become due now. */
export function catchUpSchedules(exerciseId: string, slotId: string | null): void {
  const exercise = getExerciseRecord(exerciseId)
  if (!exercise) return
  const elapsed = computeExerciseElapsedMs(exercise)
  getDb()
    .prepare(
      `UPDATE exercise_effects SET scheduled_at_ms = ? WHERE exercise_id = ? AND status = 'approved' AND scheduled_at_ms < ?${slotId ? " AND slot_id = ?" : ""}`,
    )
    .run(...[elapsed, exerciseId, elapsed, ...(slotId ? [slotId] : [])])
}

export function markEffectWithdrawn(fx: ExerciseEffect, actor: string, note?: string | null): ExerciseEffect {
  return transition(
    fx,
    "withdrawn",
    actor,
    note,
    "Only an effect that has not run can be withdrawn.",
    "UPDATE exercise_effects SET status = 'withdrawn', scheduled_at_ms = NULL, scheduled_by = NULL, error_message = ? WHERE status IN ('pending', 'approved') AND id = ?",
    clean(note),
  )
}

export function markEffectVoided(fx: ExerciseEffect, actor: string, note: string): ExerciseEffect {
  const reason = clean(note)
  if (!reason) throw new Error("Give a reason for voiding this effect.")
  return transition(
    fx,
    "voided",
    actor,
    reason,
    "Only an effect that ran can be voided.",
    "UPDATE exercise_effects SET status = 'voided', error_message = ? WHERE status = 'sent' AND id = ?",
    reason,
  )
}

/** Reopen a failed effect. `freshOperation` forgets the Caldera operation LUX opened for it. */
export function markEffectRetried(fx: ExerciseEffect, actor: string, freshOperation: boolean): ExerciseEffect {
  const reset = freshOperation ? ", caldera_operation_id = NULL, caldera_link_id = NULL, caldera_link_status = NULL" : ""
  return transition(
    fx,
    "retried",
    actor,
    fx.errorMessage,
    "Only a failed effect can be tried again.",
    `UPDATE exercise_effects SET status = 'approved', error_message = NULL, sent_by = NULL, sending_at = NULL${reset} WHERE status = 'failed' AND id = ?`,
  )
}

export function markEffectPrevented(fx: ExerciseEffect, actor: string, note?: string | null): ExerciseEffect {
  assertExerciseOpen(fx.exerciseId)
  if (fx.status !== "sent") throw new Error("Only an effect that ran can be marked prevented.")
  const db = getDb()
  db.transaction(() => {
    db.prepare("UPDATE exercise_effects SET prevented = 1 WHERE id = ?").run(fx.id)
    recordExerciseGrade({
      exerciseId: fx.exerciseId,
      effectId: fx.id,
      status: "blocked",
      recordedBy: actor,
      source: "manual",
      override: effectHasAutoCheck(fx),
      note: clean(note) ?? "Prevented by blue.",
    })
    recordEffectEvent(fx, "prevented", actor, note)
  })()
  return getExerciseEffect(fx.id)!
}

export function setPauseDetails(exerciseId: string, reason: string | null, resumeAt: number | null): ExerciseRecord {
  getDb()
    .prepare("UPDATE exercises SET pause_reason = ?, pause_resume_at = ?, updated_at = ? WHERE id = ? AND status = 'paused'")
    .run(clean(reason, 300), resumeAt, Date.now(), exerciseId)
  return getExerciseRecord(exerciseId)!
}

export function setRedFrozen(exerciseId: string, frozen: boolean): ExerciseRecord {
  const now = Date.now()
  getDb()
    .prepare(`UPDATE exercises SET red_frozen_at = ${frozen ? "COALESCE(red_frozen_at, ?)" : "?"}, updated_at = ? WHERE id = ?`)
    .run(frozen ? now : null, now, exerciseId)
  return getExerciseRecord(exerciseId)!
}

export function setSlotHold(slotId: string, held: boolean, reason?: string | null): ExerciseSlot {
  const slot = getExerciseSlot(slotId)
  if (!slot) throw new Error("Team not found.")
  const now = Date.now()
  const db = getDb()
  db.transaction(() => {
    if (held) {
      db.prepare("UPDATE exercise_slots SET held_at = COALESCE(held_at, ?), hold_reason = ?, updated_at = ? WHERE id = ?").run(now, clean(reason, 300), now, slotId)
      if (!slot.heldAt) db.prepare("INSERT INTO exercise_pauses (exercise_id, slot_id, paused_at) VALUES (?, ?, ?)").run(slot.exerciseId, slotId, now)
    } else {
      db.prepare("UPDATE exercise_slots SET held_at = NULL, hold_reason = NULL, updated_at = ? WHERE id = ?").run(now, slotId)
      db.prepare("UPDATE exercise_pauses SET resumed_at = ? WHERE exercise_id = ? AND slot_id = ? AND resumed_at IS NULL").run(now, slot.exerciseId, slotId)
    }
  })()
  return getExerciseSlot(slotId)!
}

export function setExerciseClock(exerciseId: string, elapsedMs: number): ExerciseRecord {
  const exercise = getExerciseRecord(exerciseId)
  if (!exercise) throw new Error("Exercise not found.")
  if (exercise.status === "ended") throw new Error("This exercise has ended.")
  if (!Number.isFinite(elapsedMs) || elapsedMs < 0 || elapsedMs > 10080 * 60_000) throw new Error("Enter a clock time within seven days.")
  const now = Date.now()
  getDb()
    .prepare("UPDATE exercises SET clock_elapsed_ms = ?, clock_started_at = ?, updated_at = ? WHERE id = ?")
    .run(Math.round(elapsedMs), exercise.clockRunning ? now : null, now, exerciseId)
  return getExerciseRecord(exerciseId)!
}
