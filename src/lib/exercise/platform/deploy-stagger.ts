import "server-only"

import { getDb } from "@/lib/core/db"

/** A deploy that has shown no change for this long no longer holds a place. */
const STALE_MS = 12 * 60 * 60_000

function setting(name: string, fallback: number): number {
  const raw = process.env[name]?.trim()
  const value = raw ? Number(raw) : NaN
  return Number.isFinite(value) && value >= 0 ? value : fallback
}

/** Team deploys that may run at once across all exercises. 0 removes the limit. */
export function maxParallelDeploys(): number {
  return Math.floor(setting("LUX_EXERCISE_MAX_PARALLEL_DEPLOYS", 2))
}

export function deployGapMs(): number {
  return setting("LUX_EXERCISE_DEPLOY_GAP_SECONDS", 60) * 1000
}

/** Why this team's deploy should wait for other team deploys, or null when it may start. */
export function deployStaggerHold(slotId: string, now = Date.now()): string | null {
  const db = getDb()
  const limit = maxParallelDeploys()
  if (limit > 0) {
    const { n } = db
      .prepare(
        `SELECT COUNT(*) AS n FROM exercise_slots s JOIN exercises e ON e.id = s.exercise_id
         WHERE s.id != ? AND s.status = 'provisioning' AND s.deploy_queued_at IS NULL AND s.updated_at > ? AND e.status != 'ended'`,
      )
      .get(slotId, now - STALE_MS) as { n: number }
    if (n >= limit) return `${n} team ${n === 1 ? "deploy is" : "deploys are"} already running.`
  }
  const gap = deployGapMs()
  if (gap > 0) {
    const { at } = db
      .prepare("SELECT MAX(deploy_started_at) AS at FROM exercise_slot_plans WHERE slot_id != ?")
      .get(slotId) as { at: number | null }
    if (at != null && now - at < gap) return "Another team deploy started moments ago."
  }
  return null
}
