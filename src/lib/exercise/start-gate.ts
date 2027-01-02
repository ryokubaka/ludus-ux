import "server-only"

import { runExercisePreflight } from "@/lib/exercise/preflight"
import type { PreflightResult } from "@/lib/exercise/preflight-types"
import { sharedRead } from "@/lib/exercise/shared-read"
import { getExerciseRecord } from "@/lib/exercise/store"
import type { ExerciseRecord } from "@/lib/exercise/types"

/** How long a passed check stands in for a new one at start. */
const PASSED_TTL_MS = 2 * 60_000
// On globalThis so the preflight and clock routes share it.
const g = globalThis as typeof globalThis & { __luxReadiness?: { runs: ReturnType<typeof sharedRead<PreflightResult>>; passed: Map<string, number> } }
const { runs, passed } = (g.__luxReadiness ??= { runs: sharedRead<PreflightResult>(10_000), passed: new Map() })

export async function checkReadiness(exerciseId: string, adminKey?: string): Promise<PreflightResult> {
  const result = await runs.get(exerciseId, () => runExercisePreflight(exerciseId, { adminKey }))
  if (result.failures === 0) passed.set(exerciseId, result.checkedAt)
  else passed.delete(exerciseId)
  return result
}

export type StartDecision =
  | { ok: true; override?: string }
  | { ok: false; status: 409 | 503; error: string; preflight?: PreflightResult }

/** Whether a clock action may go ahead. Starting needs a passed readiness check or a stated override. */
export async function checkStartGate(
  exercise: Pick<ExerciseRecord, "id" | "status">,
  action: string,
  override: unknown,
  adminKey?: string,
): Promise<StartDecision> {
  // Pausing and then resuming would skip the check.
  if (action === "pause" && (exercise.status === "draft" || exercise.status === "ended")) {
    return { ok: false, status: 409, error: "Only a running exercise can be paused." }
  }
  if (action !== "start" && action !== "resume") return { ok: true }
  if (exercise.status === "running" || exercise.status === "paused") return { ok: true }
  if (action === "resume" && exercise.status === "ended") return { ok: true }

  const reason = typeof override === "string" ? override.trim().slice(0, 300) : ""
  if (reason) return { ok: true, override: reason }
  if (Date.now() - (passed.get(exercise.id) ?? 0) < PASSED_TTL_MS) {
    passed.delete(exercise.id)
    return { ok: true }
  }
  let preflight: PreflightResult
  try {
    preflight = await checkReadiness(exercise.id, adminKey)
  } catch (err) {
    return { ok: false, status: 503, error: `The readiness check could not finish. ${err instanceof Error ? err.message : String(err)}` }
  }
  passed.delete(exercise.id)
  if (getExerciseRecord(exercise.id)?.status !== exercise.status) return { ok: false, status: 409, error: "The exercise changed during the readiness check." }
  if (preflight.failures === 0) return { ok: true }
  const first = preflight.items.find((i) => i.level === "fail")
  return {
    ok: false,
    status: 409,
    error: `The readiness check found ${preflight.failures} problem${preflight.failures === 1 ? "" : "s"}. ${first ? `${first.area}: ${first.message} ` : ""}Fix ${preflight.failures === 1 ? "it" : "them"} or give a preflightOverride reason.`,
    preflight,
  }
}
