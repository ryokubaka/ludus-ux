import "server-only"

import { randomUUID } from "crypto"
import { getDb } from "@/lib/core/db"
import { exerciseCatalogItem } from "@/lib/exercise/catalog"
import { canSendEffect } from "@/lib/exercise/access"
import {
  isExerciseCell,
  isExerciseGradeStatus,
  isExerciseVmCell,
  normalizeExerciseUsername,
  type ExerciseCell,
  type ExerciseEffect,
  type ExerciseEffectStatus,
  type ExerciseRecord,
  type ExerciseGrade,
  type ExerciseGradeStatus,
  type ExerciseMember,
  type ExerciseVm,
  type ExerciseVmCell,
} from "@/lib/exercise/types"

type ExerciseRow = {
  id: string
  name: string
  range_id: string
  created_by: string
  created_at: number
}

type MemberRow = { exercise_id: string; username: string; cell: string }
type VmRow = {
  exercise_id: string
  range_id: string
  proxmox_id: number
  ludus_id: number | null
  name: string
  cell: string
}
type EffectRow = {
  id: string
  exercise_id: string
  catalog_id: string
  label: string
  target_proxmox_id: number | null
  chosen_by: string
  chosen_at: number
  status: string
  decided_by: string | null
  decided_at: number | null
  sent_at: number | null
}
type GradeRow = {
  id: string
  exercise_id: string
  effect_id: string
  status: string
  recorded_by: string
  recorded_at: number
  note: string | null
}

function asExercise(row: ExerciseRow): ExerciseRecord {
  return {
    id: row.id,
    name: row.name,
    rangeId: row.range_id,
    createdBy: row.created_by,
    createdAt: row.created_at,
  }
}

function asMember(row: MemberRow): ExerciseMember | null {
  if (!isExerciseCell(row.cell)) return null
  return { exerciseId: row.exercise_id, username: row.username, cell: row.cell }
}

function asVm(row: VmRow): ExerciseVm | null {
  if (!isExerciseVmCell(row.cell)) return null
  return {
    exerciseId: row.exercise_id,
    rangeId: row.range_id,
    proxmoxId: row.proxmox_id,
    ludusId: row.ludus_id,
    name: row.name,
    cell: row.cell,
  }
}

function asEffect(row: EffectRow): ExerciseEffect | null {
  const status = row.status as ExerciseEffectStatus
  if (status !== "pending" && status !== "approved" && status !== "rejected" && status !== "sent") return null
  return {
    id: row.id,
    exerciseId: row.exercise_id,
    catalogId: row.catalog_id,
    label: row.label,
    targetProxmoxId: row.target_proxmox_id,
    chosenBy: row.chosen_by,
    chosenAt: row.chosen_at,
    status,
    decidedBy: row.decided_by,
    decidedAt: row.decided_at,
    sentAt: row.sent_at,
  }
}

function asGrade(row: GradeRow): ExerciseGrade | null {
  if (!isExerciseGradeStatus(row.status)) return null
  return {
    id: row.id,
    exerciseId: row.exercise_id,
    effectId: row.effect_id,
    status: row.status,
    recordedBy: row.recorded_by,
    recordedAt: row.recorded_at,
    note: row.note,
  }
}

export function listExerciseRecords(): ExerciseRecord[] {
  const rows = getDb().prepare("SELECT * FROM exercises ORDER BY created_at DESC").all() as ExerciseRow[]
  return rows.map(asExercise)
}

export function getExerciseRecord(id: string): ExerciseRecord | null {
  const row = getDb().prepare("SELECT * FROM exercises WHERE id = ?").get(id) as ExerciseRow | undefined
  return row ? asExercise(row) : null
}

export function getExerciseRecordByRangeId(rangeId: string): ExerciseRecord | null {
  const id = rangeId.trim()
  if (!id) return null
  const row = getDb().prepare("SELECT * FROM exercises WHERE range_id = ?").get(id) as ExerciseRow | undefined
  return row ? asExercise(row) : null
}

export function createExerciseRecord(input: { name: string; rangeId: string; createdBy: string }): ExerciseRecord {
  const name = input.name.trim()
  const rangeId = input.rangeId.trim()
  if (!name) throw new Error("Exercise name is required.")
  if (!rangeId) throw new Error("Range id is required.")
  if (getExerciseRecordByRangeId(rangeId)) throw new Error("That range already belongs to an exercise.")
  const exercise: ExerciseRecord = {
    id: `ex_${randomUUID()}`,
    name,
    rangeId,
    createdBy: normalizeExerciseUsername(input.createdBy),
    createdAt: Date.now(),
  }
  getDb()
    .prepare(
      "INSERT INTO exercises (id, name, range_id, created_by, created_at) VALUES (?, ?, ?, ?, ?)",
    )
    .run(exercise.id, exercise.name, exercise.rangeId, exercise.createdBy, exercise.createdAt)
  return exercise
}

export function listExerciseMembers(exerciseId: string): ExerciseMember[] {
  const rows = getDb()
    .prepare("SELECT * FROM exercise_members WHERE exercise_id = ? ORDER BY username")
    .all(exerciseId) as MemberRow[]
  return rows.map(asMember).filter((row): row is ExerciseMember => row !== null)
}

export function getExerciseMemberCell(exerciseId: string, username: string): ExerciseCell | null {
  const row = getDb()
    .prepare("SELECT cell FROM exercise_members WHERE exercise_id = ? AND username = ?")
    .get(exerciseId, normalizeExerciseUsername(username)) as { cell: string } | undefined
  return row && isExerciseCell(row.cell) ? row.cell : null
}

export function listExerciseMembershipsForUser(username: string): ExerciseMember[] {
  const rows = getDb()
    .prepare("SELECT * FROM exercise_members WHERE username = ?")
    .all(normalizeExerciseUsername(username)) as MemberRow[]
  return rows.map(asMember).filter((row): row is ExerciseMember => row !== null)
}

export function setExerciseMember(exerciseId: string, username: string, cell: ExerciseCell): ExerciseMember {
  const name = normalizeExerciseUsername(username)
  if (!name) throw new Error("Username is required.")
  if (!getExerciseRecord(exerciseId)) throw new Error("Exercise not found.")
  getDb()
    .prepare(
      `INSERT INTO exercise_members (exercise_id, username, cell) VALUES (?, ?, ?)
       ON CONFLICT(exercise_id, username) DO UPDATE SET cell = excluded.cell`,
    )
    .run(exerciseId, name, cell)
  return { exerciseId, username: name, cell }
}

export function removeExerciseMember(exerciseId: string, username: string): void {
  getDb()
    .prepare("DELETE FROM exercise_members WHERE exercise_id = ? AND username = ?")
    .run(exerciseId, normalizeExerciseUsername(username))
}

export function listExerciseVms(exerciseId: string): ExerciseVm[] {
  const rows = getDb()
    .prepare("SELECT * FROM exercise_vms WHERE exercise_id = ? ORDER BY name")
    .all(exerciseId) as VmRow[]
  return rows.map(asVm).filter((row): row is ExerciseVm => row !== null)
}

export function getExerciseVmByProxmoxId(proxmoxId: number): ExerciseVm | null {
  const row = getDb().prepare("SELECT * FROM exercise_vms WHERE proxmox_id = ?").get(proxmoxId) as VmRow | undefined
  return row ? asVm(row) : null
}

export function getExerciseVmByName(rangeId: string, name: string): ExerciseVm | null {
  const row = getDb()
    .prepare("SELECT * FROM exercise_vms WHERE range_id = ? AND lower(name) = ?")
    .get(rangeId.trim(), name.trim().toLowerCase()) as VmRow | undefined
  return row ? asVm(row) : null
}

export function upsertExerciseVm(input: {
  exerciseId: string
  proxmoxId: number
  ludusId?: number | null
  name: string
  cell: ExerciseVmCell
}): ExerciseVm {
  const exercise = getExerciseRecord(input.exerciseId)
  if (!exercise) throw new Error("Exercise not found.")
  const name = input.name.trim()
  if (!name) throw new Error("VM name is required.")
  if (!Number.isInteger(input.proxmoxId) || input.proxmoxId <= 0) throw new Error("Proxmox VM id is required.")
  getDb()
    .prepare(
      `INSERT INTO exercise_vms (exercise_id, range_id, proxmox_id, ludus_id, name, cell)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(exercise_id, proxmox_id) DO UPDATE SET
         ludus_id = excluded.ludus_id,
         name = excluded.name,
         cell = excluded.cell`,
    )
    .run(
      exercise.id,
      exercise.rangeId,
      input.proxmoxId,
      input.ludusId ?? null,
      name,
      input.cell,
    )
  return {
    exerciseId: exercise.id,
    rangeId: exercise.rangeId,
    proxmoxId: input.proxmoxId,
    ludusId: input.ludusId ?? null,
    name,
    cell: input.cell,
  }
}

export function removeExerciseVm(exerciseId: string, proxmoxId: number): void {
  getDb().prepare("DELETE FROM exercise_vms WHERE exercise_id = ? AND proxmox_id = ?").run(exerciseId, proxmoxId)
}

export function listExerciseEffects(exerciseId: string): ExerciseEffect[] {
  const rows = getDb()
    .prepare("SELECT * FROM exercise_effects WHERE exercise_id = ? ORDER BY chosen_at DESC")
    .all(exerciseId) as EffectRow[]
  return rows.map(asEffect).filter((row): row is ExerciseEffect => row !== null)
}

export function getExerciseEffect(id: string): ExerciseEffect | null {
  const row = getDb().prepare("SELECT * FROM exercise_effects WHERE id = ?").get(id) as EffectRow | undefined
  return row ? asEffect(row) : null
}

export function chooseExerciseEffect(input: {
  exerciseId: string
  catalogId: string
  chosenBy: string
  targetProxmoxId?: number | null
}): ExerciseEffect {
  if (!getExerciseRecord(input.exerciseId)) throw new Error("Exercise not found.")
  const item = exerciseCatalogItem(input.catalogId)
  if (!item) throw new Error("Unknown effect.")
  if (input.targetProxmoxId != null) {
    const vm = getExerciseVmByProxmoxId(input.targetProxmoxId)
    if (!vm || vm.exerciseId !== input.exerciseId) throw new Error("Target VM is not in this exercise.")
    if (vm.cell !== "blue") throw new Error("Red effects target blue-team VMs.")
  }
  const effect: ExerciseEffect = {
    id: `exfx_${randomUUID()}`,
    exerciseId: input.exerciseId,
    catalogId: item.id,
    label: item.label,
    targetProxmoxId: input.targetProxmoxId ?? null,
    chosenBy: normalizeExerciseUsername(input.chosenBy),
    chosenAt: Date.now(),
    status: "pending",
    decidedBy: null,
    decidedAt: null,
    sentAt: null,
  }
  getDb()
    .prepare(
      `INSERT INTO exercise_effects (
         id, exercise_id, catalog_id, label, target_proxmox_id, chosen_by, chosen_at, status
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      effect.id,
      effect.exerciseId,
      effect.catalogId,
      effect.label,
      effect.targetProxmoxId,
      effect.chosenBy,
      effect.chosenAt,
      effect.status,
    )
  return effect
}

export function decideExerciseEffect(input: {
  effectId: string
  decidedBy: string
  decision: "approve" | "reject"
}): ExerciseEffect {
  const effect = getExerciseEffect(input.effectId)
  if (!effect) throw new Error("Effect not found.")
  if (effect.status !== "pending") throw new Error("That effect is no longer pending.")
  const status: ExerciseEffectStatus = input.decision === "approve" ? "approved" : "rejected"
  const decidedAt = Date.now()
  const decidedBy = normalizeExerciseUsername(input.decidedBy)
  getDb()
    .prepare("UPDATE exercise_effects SET status = ?, decided_by = ?, decided_at = ? WHERE id = ? AND status = 'pending'")
    .run(status, decidedBy, decidedAt, effect.id)
  const updated = getExerciseEffect(effect.id)
  if (!updated || updated.status !== status) throw new Error("That effect is no longer pending.")
  return updated
}

/**
 * Record that an approved effect was sent. This slice does not run Caldera,
 * Ansible, or a guest command. A pending or rejected effect is refused.
 */
export function sendExerciseEffect(effectId: string): ExerciseEffect {
  const effect = getExerciseEffect(effectId)
  if (!effect) throw new Error("Effect not found.")
  if (!canSendEffect(effect.status)) {
    throw new Error("An unapproved effect cannot be sent.")
  }
  const sentAt = Date.now()
  getDb()
    .prepare("UPDATE exercise_effects SET status = 'sent', sent_at = ? WHERE id = ? AND status = 'approved'")
    .run(sentAt, effect.id)
  const sent = getExerciseEffect(effect.id)
  if (!sent || sent.status !== "sent") throw new Error("An unapproved effect cannot be sent.")
  const existing = getExerciseGradeForEffect(effect.id)
  if (!existing) {
    recordExerciseGrade({
      exerciseId: sent.exerciseId,
      effectId: sent.id,
      status: "in_effect",
      recordedBy: sent.decidedBy || "system",
      note: "Recorded when the approved effect was sent.",
    })
  }
  return sent
}

export function approveAndSendExerciseEffect(effectId: string, decidedBy: string): ExerciseEffect {
  decideExerciseEffect({ effectId, decidedBy, decision: "approve" })
  return sendExerciseEffect(effectId)
}

export function listExerciseGrades(exerciseId: string): ExerciseGrade[] {
  const rows = getDb()
    .prepare("SELECT * FROM exercise_grades WHERE exercise_id = ? ORDER BY recorded_at DESC")
    .all(exerciseId) as GradeRow[]
  return rows.map(asGrade).filter((row): row is ExerciseGrade => row !== null)
}

export function getExerciseGradeForEffect(effectId: string): ExerciseGrade | null {
  const row = getDb().prepare("SELECT * FROM exercise_grades WHERE effect_id = ?").get(effectId) as GradeRow | undefined
  return row ? asGrade(row) : null
}

export function recordExerciseGrade(input: {
  exerciseId: string
  effectId: string
  status: ExerciseGradeStatus
  recordedBy: string
  note?: string | null
}): ExerciseGrade {
  const effect = getExerciseEffect(input.effectId)
  if (!effect || effect.exerciseId !== input.exerciseId) throw new Error("Effect not found.")
  if (effect.status !== "sent") throw new Error("Grading starts after an approved effect is sent.")
  const existing = getExerciseGradeForEffect(input.effectId)
  const recordedAt = Date.now()
  const recordedBy = normalizeExerciseUsername(input.recordedBy)
  const note = input.note?.trim() || null
  if (existing) {
    getDb()
      .prepare("UPDATE exercise_grades SET status = ?, recorded_by = ?, recorded_at = ?, note = ? WHERE id = ?")
      .run(input.status, recordedBy, recordedAt, note, existing.id)
    return { ...existing, status: input.status, recordedBy, recordedAt, note }
  }
  const grade: ExerciseGrade = {
    id: `exgr_${randomUUID()}`,
    exerciseId: input.exerciseId,
    effectId: input.effectId,
    status: input.status,
    recordedBy,
    recordedAt,
    note,
  }
  getDb()
    .prepare(
      `INSERT INTO exercise_grades (id, exercise_id, effect_id, status, recorded_by, recorded_at, note)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(grade.id, grade.exerciseId, grade.effectId, grade.status, grade.recordedBy, grade.recordedAt, grade.note)
  return grade
}
