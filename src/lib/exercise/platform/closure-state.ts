import "server-only"

import { getDb } from "@/lib/core/db"
import type { SlotScoreSummary } from "@/lib/exercise/types"

/** A closed exercise is an archive: its ranges were released and nothing polls it. */
export function isExerciseClosed(exerciseId: string): boolean {
  return !!getDb().prepare("SELECT 1 FROM exercise_closures WHERE exercise_id = ?").get(exerciseId)
}

export function listClosedExerciseIds(): Set<string> {
  const rows = getDb().prepare("SELECT exercise_id FROM exercise_closures").all() as Array<{ exercise_id: string }>
  return new Set(rows.map((r) => r.exercise_id))
}

export function assertExerciseOpen(exerciseId: string): void {
  if (isExerciseClosed(exerciseId)) throw new Error("This exercise is closed and archived.")
}

export function archivedReport(exerciseId: string): { json: string; html: string; markdown: string } | null {
  const row = getDb()
    .prepare("SELECT report_json AS json, report_html AS html, report_markdown AS markdown FROM exercise_closures WHERE exercise_id = ?")
    .get(exerciseId) as { json: string; html: string; markdown: string } | undefined
  return row ?? null
}

export function archivedScoreboard(exerciseId: string): SlotScoreSummary[] | null {
  const row = getDb().prepare("SELECT report_json FROM exercise_closures WHERE exercise_id = ?").get(exerciseId) as
    | { report_json: string }
    | undefined
  return row ? ((JSON.parse(row.report_json) as { scoreboard?: SlotScoreSummary[] }).scoreboard ?? []) : null
}
