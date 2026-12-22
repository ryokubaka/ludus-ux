import "server-only"

import { randomUUID } from "crypto"
import { getDb } from "@/lib/core/db"
import { cptCatalogItem } from "@/lib/cpt/catalog"
import { canSendEffect } from "@/lib/cpt/access"
import {
  isCptCell,
  isCptGradeStatus,
  isCptVmCell,
  normalizeCptUsername,
  type CptCell,
  type CptEffect,
  type CptEffectStatus,
  type CptExercise,
  type CptGrade,
  type CptGradeStatus,
  type CptMember,
  type CptVm,
  type CptVmCell,
} from "@/lib/cpt/types"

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

function asExercise(row: ExerciseRow): CptExercise {
  return {
    id: row.id,
    name: row.name,
    rangeId: row.range_id,
    createdBy: row.created_by,
    createdAt: row.created_at,
  }
}

function asMember(row: MemberRow): CptMember | null {
  if (!isCptCell(row.cell)) return null
  return { exerciseId: row.exercise_id, username: row.username, cell: row.cell }
}

function asVm(row: VmRow): CptVm | null {
  if (!isCptVmCell(row.cell)) return null
  return {
    exerciseId: row.exercise_id,
    rangeId: row.range_id,
    proxmoxId: row.proxmox_id,
    ludusId: row.ludus_id,
    name: row.name,
    cell: row.cell,
  }
}

function asEffect(row: EffectRow): CptEffect | null {
  const status = row.status as CptEffectStatus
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

function asGrade(row: GradeRow): CptGrade | null {
  if (!isCptGradeStatus(row.status)) return null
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

export function listCptExercises(): CptExercise[] {
  const rows = getDb().prepare("SELECT * FROM cpt_exercises ORDER BY created_at DESC").all() as ExerciseRow[]
  return rows.map(asExercise)
}

export function getCptExercise(id: string): CptExercise | null {
  const row = getDb().prepare("SELECT * FROM cpt_exercises WHERE id = ?").get(id) as ExerciseRow | undefined
  return row ? asExercise(row) : null
}

export function getCptExerciseByRangeId(rangeId: string): CptExercise | null {
  const id = rangeId.trim()
  if (!id) return null
  const row = getDb().prepare("SELECT * FROM cpt_exercises WHERE range_id = ?").get(id) as ExerciseRow | undefined
  return row ? asExercise(row) : null
}

export function createCptExercise(input: { name: string; rangeId: string; createdBy: string }): CptExercise {
  const name = input.name.trim()
  const rangeId = input.rangeId.trim()
  if (!name) throw new Error("Exercise name is required.")
  if (!rangeId) throw new Error("Range id is required.")
  if (getCptExerciseByRangeId(rangeId)) throw new Error("That range already belongs to an exercise.")
  const exercise: CptExercise = {
    id: `cpt_${randomUUID()}`,
    name,
    rangeId,
    createdBy: normalizeCptUsername(input.createdBy),
    createdAt: Date.now(),
  }
  getDb()
    .prepare(
      "INSERT INTO cpt_exercises (id, name, range_id, created_by, created_at) VALUES (?, ?, ?, ?, ?)",
    )
    .run(exercise.id, exercise.name, exercise.rangeId, exercise.createdBy, exercise.createdAt)
  return exercise
}

export function listCptMembers(exerciseId: string): CptMember[] {
  const rows = getDb()
    .prepare("SELECT * FROM cpt_members WHERE exercise_id = ? ORDER BY username")
    .all(exerciseId) as MemberRow[]
  return rows.map(asMember).filter((row): row is CptMember => row !== null)
}

export function getCptMemberCell(exerciseId: string, username: string): CptCell | null {
  const row = getDb()
    .prepare("SELECT cell FROM cpt_members WHERE exercise_id = ? AND username = ?")
    .get(exerciseId, normalizeCptUsername(username)) as { cell: string } | undefined
  return row && isCptCell(row.cell) ? row.cell : null
}

export function listCptMembershipsForUser(username: string): CptMember[] {
  const rows = getDb()
    .prepare("SELECT * FROM cpt_members WHERE username = ?")
    .all(normalizeCptUsername(username)) as MemberRow[]
  return rows.map(asMember).filter((row): row is CptMember => row !== null)
}

export function setCptMember(exerciseId: string, username: string, cell: CptCell): CptMember {
  const name = normalizeCptUsername(username)
  if (!name) throw new Error("Username is required.")
  if (!getCptExercise(exerciseId)) throw new Error("Exercise not found.")
  getDb()
    .prepare(
      `INSERT INTO cpt_members (exercise_id, username, cell) VALUES (?, ?, ?)
       ON CONFLICT(exercise_id, username) DO UPDATE SET cell = excluded.cell`,
    )
    .run(exerciseId, name, cell)
  return { exerciseId, username: name, cell }
}

export function removeCptMember(exerciseId: string, username: string): void {
  getDb()
    .prepare("DELETE FROM cpt_members WHERE exercise_id = ? AND username = ?")
    .run(exerciseId, normalizeCptUsername(username))
}

export function listCptVms(exerciseId: string): CptVm[] {
  const rows = getDb()
    .prepare("SELECT * FROM cpt_vms WHERE exercise_id = ? ORDER BY name")
    .all(exerciseId) as VmRow[]
  return rows.map(asVm).filter((row): row is CptVm => row !== null)
}

export function getCptVmByProxmoxId(proxmoxId: number): CptVm | null {
  const row = getDb().prepare("SELECT * FROM cpt_vms WHERE proxmox_id = ?").get(proxmoxId) as VmRow | undefined
  return row ? asVm(row) : null
}

export function getCptVmByName(rangeId: string, name: string): CptVm | null {
  const row = getDb()
    .prepare("SELECT * FROM cpt_vms WHERE range_id = ? AND lower(name) = ?")
    .get(rangeId.trim(), name.trim().toLowerCase()) as VmRow | undefined
  return row ? asVm(row) : null
}

export function upsertCptVm(input: {
  exerciseId: string
  proxmoxId: number
  ludusId?: number | null
  name: string
  cell: CptVmCell
}): CptVm {
  const exercise = getCptExercise(input.exerciseId)
  if (!exercise) throw new Error("Exercise not found.")
  const name = input.name.trim()
  if (!name) throw new Error("VM name is required.")
  if (!Number.isInteger(input.proxmoxId) || input.proxmoxId <= 0) throw new Error("Proxmox VM id is required.")
  getDb()
    .prepare(
      `INSERT INTO cpt_vms (exercise_id, range_id, proxmox_id, ludus_id, name, cell)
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

export function removeCptVm(exerciseId: string, proxmoxId: number): void {
  getDb().prepare("DELETE FROM cpt_vms WHERE exercise_id = ? AND proxmox_id = ?").run(exerciseId, proxmoxId)
}

export function listCptEffects(exerciseId: string): CptEffect[] {
  const rows = getDb()
    .prepare("SELECT * FROM cpt_effects WHERE exercise_id = ? ORDER BY chosen_at DESC")
    .all(exerciseId) as EffectRow[]
  return rows.map(asEffect).filter((row): row is CptEffect => row !== null)
}

export function getCptEffect(id: string): CptEffect | null {
  const row = getDb().prepare("SELECT * FROM cpt_effects WHERE id = ?").get(id) as EffectRow | undefined
  return row ? asEffect(row) : null
}

export function chooseCptEffect(input: {
  exerciseId: string
  catalogId: string
  chosenBy: string
  targetProxmoxId?: number | null
}): CptEffect {
  if (!getCptExercise(input.exerciseId)) throw new Error("Exercise not found.")
  const item = cptCatalogItem(input.catalogId)
  if (!item) throw new Error("Unknown effect.")
  if (input.targetProxmoxId != null) {
    const vm = getCptVmByProxmoxId(input.targetProxmoxId)
    if (!vm || vm.exerciseId !== input.exerciseId) throw new Error("Target VM is not in this exercise.")
    if (vm.cell !== "blue") throw new Error("Red effects target blue-team VMs.")
  }
  const effect: CptEffect = {
    id: `cptfx_${randomUUID()}`,
    exerciseId: input.exerciseId,
    catalogId: item.id,
    label: item.label,
    targetProxmoxId: input.targetProxmoxId ?? null,
    chosenBy: normalizeCptUsername(input.chosenBy),
    chosenAt: Date.now(),
    status: "pending",
    decidedBy: null,
    decidedAt: null,
    sentAt: null,
  }
  getDb()
    .prepare(
      `INSERT INTO cpt_effects (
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

export function decideCptEffect(input: {
  effectId: string
  decidedBy: string
  decision: "approve" | "reject"
}): CptEffect {
  const effect = getCptEffect(input.effectId)
  if (!effect) throw new Error("Effect not found.")
  if (effect.status !== "pending") throw new Error("That effect is no longer pending.")
  const status: CptEffectStatus = input.decision === "approve" ? "approved" : "rejected"
  const decidedAt = Date.now()
  const decidedBy = normalizeCptUsername(input.decidedBy)
  getDb()
    .prepare("UPDATE cpt_effects SET status = ?, decided_by = ?, decided_at = ? WHERE id = ? AND status = 'pending'")
    .run(status, decidedBy, decidedAt, effect.id)
  const updated = getCptEffect(effect.id)
  if (!updated || updated.status !== status) throw new Error("That effect is no longer pending.")
  return updated
}

/**
 * Record that an approved effect was sent. This slice does not run Caldera,
 * Ansible, or a guest command. A pending or rejected effect is refused.
 */
export function sendCptEffect(effectId: string): CptEffect {
  const effect = getCptEffect(effectId)
  if (!effect) throw new Error("Effect not found.")
  if (!canSendEffect(effect.status)) {
    throw new Error("An unapproved effect cannot be sent.")
  }
  const sentAt = Date.now()
  getDb()
    .prepare("UPDATE cpt_effects SET status = 'sent', sent_at = ? WHERE id = ? AND status = 'approved'")
    .run(sentAt, effect.id)
  const sent = getCptEffect(effect.id)
  if (!sent || sent.status !== "sent") throw new Error("An unapproved effect cannot be sent.")
  const existing = getCptGradeForEffect(effect.id)
  if (!existing) {
    recordCptGrade({
      exerciseId: sent.exerciseId,
      effectId: sent.id,
      status: "in_effect",
      recordedBy: sent.decidedBy || "system",
      note: "Recorded when the approved effect was sent.",
    })
  }
  return sent
}

export function approveAndSendCptEffect(effectId: string, decidedBy: string): CptEffect {
  decideCptEffect({ effectId, decidedBy, decision: "approve" })
  return sendCptEffect(effectId)
}

export function listCptGrades(exerciseId: string): CptGrade[] {
  const rows = getDb()
    .prepare("SELECT * FROM cpt_grades WHERE exercise_id = ? ORDER BY recorded_at DESC")
    .all(exerciseId) as GradeRow[]
  return rows.map(asGrade).filter((row): row is CptGrade => row !== null)
}

export function getCptGradeForEffect(effectId: string): CptGrade | null {
  const row = getDb().prepare("SELECT * FROM cpt_grades WHERE effect_id = ?").get(effectId) as GradeRow | undefined
  return row ? asGrade(row) : null
}

export function recordCptGrade(input: {
  exerciseId: string
  effectId: string
  status: CptGradeStatus
  recordedBy: string
  note?: string | null
}): CptGrade {
  const effect = getCptEffect(input.effectId)
  if (!effect || effect.exerciseId !== input.exerciseId) throw new Error("Effect not found.")
  if (effect.status !== "sent") throw new Error("Grading starts after an approved effect is sent.")
  const existing = getCptGradeForEffect(input.effectId)
  const recordedAt = Date.now()
  const recordedBy = normalizeCptUsername(input.recordedBy)
  const note = input.note?.trim() || null
  if (existing) {
    getDb()
      .prepare("UPDATE cpt_grades SET status = ?, recorded_by = ?, recorded_at = ?, note = ? WHERE id = ?")
      .run(input.status, recordedBy, recordedAt, note, existing.id)
    return { ...existing, status: input.status, recordedBy, recordedAt, note }
  }
  const grade: CptGrade = {
    id: `cptgr_${randomUUID()}`,
    exerciseId: input.exerciseId,
    effectId: input.effectId,
    status: input.status,
    recordedBy,
    recordedAt,
    note,
  }
  getDb()
    .prepare(
      `INSERT INTO cpt_grades (id, exercise_id, effect_id, status, recorded_by, recorded_at, note)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(grade.id, grade.exerciseId, grade.effectId, grade.status, grade.recordedBy, grade.recordedAt, grade.note)
  return grade
}
