import "server-only"

import { getDb } from "@/lib/core/db"
import type { PostCloneStatus, SlotPlan } from "@/lib/exercise/platform/types"

interface Row {
  slot_id: string
  analyst_seats: number
  deploy_started_at: number | null
  post_clone_status: PostCloneStatus | null
  post_clone_error: string | null
  post_clone_job_id: string | null
}

function row(slotId: string): Row | undefined {
  return getDb().prepare("SELECT * FROM exercise_slot_plans WHERE slot_id = ?").get(slotId) as Row | undefined
}

function write(slotId: string, values: Partial<Row>): void {
  const db = getDb()
  db.prepare("INSERT OR IGNORE INTO exercise_slot_plans (slot_id) VALUES (?)").run(slotId)
  const keys = Object.keys(values) as Array<keyof Row>
  db.prepare(`UPDATE exercise_slot_plans SET ${keys.map((k) => `${k} = ?`).join(", ")} WHERE slot_id = ?`).run(
    ...keys.map((k) => values[k] ?? null),
    slotId,
  )
}

export function getSlotPlan(slotId: string): SlotPlan & { postCloneJobId: string | null } {
  const r = row(slotId)
  return {
    slotId,
    analystSeats: r?.analyst_seats ?? 1,
    postClone: r?.post_clone_status ?? null,
    postCloneError: r?.post_clone_error ?? null,
    postCloneJobId: r?.post_clone_job_id ?? null,
  }
}

export function setSlotAnalystSeats(slotId: string, seats: number): void {
  if (!Number.isInteger(seats) || seats < 1 || seats > 50) throw new Error("Analyst seats must be a whole number of at least 1.")
  write(slotId, { analyst_seats: seats })
}

export function setPostClone(slotId: string, status: PostCloneStatus | null, error: string | null = null, jobId?: string | null): void {
  write(slotId, {
    post_clone_status: status,
    post_clone_error: error?.slice(0, 500) ?? null,
    ...(jobId !== undefined ? { post_clone_job_id: jobId } : {}),
  })
}

/** A clone whose services still point at the source range. */
export function postCloneOutstanding(slotId: string): boolean {
  const status = row(slotId)?.post_clone_status
  return !!status && status !== "done"
}

export function assertPostCloneDone(slotId: string): void {
  if (postCloneOutstanding(slotId)) {
    throw new Error("This cloned range has not finished its post-clone setup. Finish or retry that step first.")
  }
}

export function recordDeployStart(slotId: string, at = Date.now()): void {
  write(slotId, { deploy_started_at: at })
}

type Starter = (slotId: string, apiKey: string) => void
const g = globalThis as typeof globalThis & { __luxPostCloneStarter?: Starter }

/** The job runner registers this, which keeps slot lifecycle code free of a circular import. */
export function registerPostCloneStarter(starter: Starter): void {
  g.__luxPostCloneStarter = starter
}

export function startPostClone(slotId: string, apiKey: string): void {
  g.__luxPostCloneStarter?.(slotId, apiKey)
}

type IngressHook = (exerciseId: string, teamRangeId: string, apiKey: string) => Promise<void>
const h = globalThis as typeof globalThis & { __luxIngressHook?: IngressHook }

export function registerIngressHook(hook: IngressHook): void {
  h.__luxIngressHook = hook
}

export async function admitTeamToControlZone(exerciseId: string, teamRangeId: string, apiKey: string): Promise<void> {
  await h.__luxIngressHook?.(exerciseId, teamRangeId, apiKey)
}
