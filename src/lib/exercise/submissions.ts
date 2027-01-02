import "server-only"

import { randomUUID } from "crypto"
import { getDb } from "@/lib/core/db"
import { getExerciseEffect, getExercisePlan, getExerciseSlot } from "@/lib/exercise/store"
import {
  isSubmissionKind,
  isSubmissionStatus,
  type ExerciseSubmission,
  type RubricScore,
  type SubmissionKind,
  type SubmissionStatus,
} from "@/lib/exercise/submission-types"
import { normalizeExerciseUsername } from "@/lib/exercise/types"

type Row = {
  id: string
  exercise_id: string
  slot_id: string
  kind: string
  title: string
  body: string
  host: string | null
  submitted_by: string
  submitted_at: number
  effect_id: string | null
  status: string
  reply: string | null
  reviewed_by: string | null
  reviewed_at: number | null
}

const MAX_PER_TEAM = 300

function asSubmission(r: Row): ExerciseSubmission {
  return {
    id: r.id,
    exerciseId: r.exercise_id,
    slotId: r.slot_id,
    kind: isSubmissionKind(r.kind) ? r.kind : "other",
    title: r.title,
    body: r.body,
    host: r.host,
    submittedBy: r.submitted_by,
    submittedAt: r.submitted_at,
    effectId: r.effect_id,
    status: isSubmissionStatus(r.status) ? r.status : "open",
    reply: r.reply,
    reviewedBy: r.reviewed_by,
    reviewedAt: r.reviewed_at,
  }
}

export function listSubmissions(exerciseId: string): ExerciseSubmission[] {
  return (getDb().prepare("SELECT * FROM exercise_submissions WHERE exercise_id = ? ORDER BY submitted_at DESC").all(exerciseId) as Row[]).map(asSubmission)
}

export function getSubmission(id: string): ExerciseSubmission | null {
  const row = getDb().prepare("SELECT * FROM exercise_submissions WHERE id = ?").get(id) as Row | undefined
  return row ? asSubmission(row) : null
}

export function createSubmission(input: {
  exerciseId: string
  slotId: string
  kind: SubmissionKind
  title: string
  body: string
  host?: string | null
  submittedBy: string
}): ExerciseSubmission {
  const slot = getExerciseSlot(input.slotId)
  if (!slot || slot.exerciseId !== input.exerciseId) throw new Error("Team not found.")
  const title = input.title.trim().slice(0, 200)
  const body = input.body.trim()
  if (!title) throw new Error("Enter a title.")
  if (!body) throw new Error("Write the report.")
  if (body.length > 20_000) throw new Error("Keep the report under 20,000 characters.")
  const db = getDb()
  const { n } = db.prepare("SELECT COUNT(*) AS n FROM exercise_submissions WHERE slot_id = ?").get(slot.id) as { n: number }
  if (n >= MAX_PER_TEAM) throw new Error("This team has reached its limit of reports.")
  const id = `exsub_${randomUUID()}`
  db.prepare(
    `INSERT INTO exercise_submissions (id, exercise_id, slot_id, kind, title, body, host, submitted_by, submitted_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(id, input.exerciseId, slot.id, input.kind, title, body, input.host?.trim().slice(0, 120) || null, normalizeExerciseUsername(input.submittedBy), Date.now())
  return getSubmission(id)!
}

/** Detection time is when the earliest report matched to an effect arrived. */
function refreshDetection(effectId: string | null): void {
  if (!effectId) return
  getDb()
    .prepare("UPDATE exercise_effects SET detected_at = (SELECT MIN(submitted_at) FROM exercise_submissions WHERE effect_id = ?) WHERE id = ?")
    .run(effectId, effectId)
}

export function reviewSubmission(input: {
  id: string
  status?: SubmissionStatus
  reply?: string | null
  effectId?: string | null
  reviewedBy: string
}): ExerciseSubmission {
  const sub = getSubmission(input.id)
  if (!sub) throw new Error("Report not found.")
  if (input.effectId) {
    const fx = getExerciseEffect(input.effectId)
    if (!fx || fx.slotId !== sub.slotId || fx.status !== "sent") throw new Error("Choose an attack that ran against this team.")
  }
  const effectId = input.effectId === undefined ? sub.effectId : input.effectId
  const db = getDb()
  db.transaction(() => {
    db.prepare("UPDATE exercise_submissions SET status = ?, reply = ?, effect_id = ?, reviewed_by = ?, reviewed_at = ? WHERE id = ?").run(
      input.status ?? sub.status,
      input.reply === undefined ? sub.reply : input.reply?.trim().slice(0, 4000) || null,
      effectId,
      normalizeExerciseUsername(input.reviewedBy),
      Date.now(),
      sub.id,
    )
    refreshDetection(sub.effectId)
    refreshDetection(effectId)
  })()
  return getSubmission(sub.id)!
}

export function listRubricScores(exerciseId: string): RubricScore[] {
  const rows = getDb().prepare("SELECT * FROM exercise_rubric_scores WHERE exercise_id = ?").all(exerciseId) as Array<{
    slot_id: string
    criterion: string
    score: number
    note: string | null
    scored_by: string
    scored_at: number
  }>
  return rows.map((r) => ({ slotId: r.slot_id, criterion: r.criterion, score: r.score, note: r.note, scoredBy: r.scored_by, scoredAt: r.scored_at }))
}

export function setRubricScore(input: {
  exerciseId: string
  slotId: string
  criterion: string
  score: number | null
  note?: string | null
  scoredBy: string
}): void {
  const slot = getExerciseSlot(input.slotId)
  if (!slot || slot.exerciseId !== input.exerciseId) throw new Error("Team not found.")
  const criterion = getExercisePlan(input.exerciseId).scoring.rubric.find((c) => c.id === input.criterion)
  if (!criterion) throw new Error("Unknown rubric criterion.")
  const db = getDb()
  if (input.score === null) {
    db.prepare("DELETE FROM exercise_rubric_scores WHERE slot_id = ? AND criterion = ?").run(slot.id, criterion.id)
    return
  }
  if (!Number.isFinite(input.score) || input.score < 0 || input.score > criterion.max) {
    throw new Error(`Enter a score from 0 to ${criterion.max}.`)
  }
  db.prepare(
    `INSERT INTO exercise_rubric_scores (exercise_id, slot_id, criterion, score, note, scored_by, scored_at) VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(slot_id, criterion) DO UPDATE SET score = excluded.score, note = excluded.note, scored_by = excluded.scored_by, scored_at = excluded.scored_at`,
  ).run(input.exerciseId, slot.id, criterion.id, input.score, input.note?.trim().slice(0, 1000) || null, normalizeExerciseUsername(input.scoredBy), Date.now())
}
