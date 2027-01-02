import type {
  ExerciseEffect,
  ExerciseInject,
  ExerciseStatus,
  SlotScoreSummary,
} from "@/lib/exercise/types"

/** The playbook asks blue teams to acknowledge a notification within this long. */
export const ACK_TARGET_MS = 15 * 60_000

export type RunOfShowState = "overdue" | "upcoming" | "sent"

export interface RunOfShowRow {
  inject: ExerciseInject
  state: RunOfShowState
  /** Minutes until the planned time, or past it. Null for a notification with no planned time. */
  minutes: number | null
}

/**
 * The notification plan against the exercise clock: what is late, what is next, what has gone out.
 * Cancelled and unscheduled drafts are left out.
 */
export function runOfShow(
  injects: readonly ExerciseInject[],
  elapsedMs: number,
  status: ExerciseStatus,
): RunOfShowRow[] {
  const elapsedMinutes = elapsedMs / 60_000
  const rows: RunOfShowRow[] = []
  for (const inject of injects) {
    const offset = inject.offsetMinutes
    if (inject.status === "delivered") {
      rows.push({ inject, state: "sent", minutes: null })
    } else if (inject.status === "scheduled" && offset != null) {
      // Nothing is late before the clock has ever started.
      const overdue = status !== "draft" && elapsedMinutes >= offset
      rows.push({
        inject,
        state: overdue ? "overdue" : "upcoming",
        minutes: Math.max(0, overdue ? Math.floor(elapsedMinutes - offset) : Math.ceil(offset - elapsedMinutes)),
      })
    }
  }
  const order: Record<RunOfShowState, number> = { overdue: 0, upcoming: 1, sent: 2 }
  return rows.sort((a, b) => {
    if (a.state !== b.state) return order[a.state] - order[b.state]
    if (a.state === "sent") return (b.inject.deliveredAt ?? 0) - (a.inject.deliveredAt ?? 0)
    return (a.inject.offsetMinutes ?? 0) - (b.inject.offsetMinutes ?? 0)
  })
}

export interface TeamBoardRow {
  score: SlotScoreSummary
  proposalsWaiting: number
  readyToRun: number
  /** How long the oldest unacknowledged notification has waited. */
  unreadForMs: number | null
}

/** One row per blue team, the team that has been silent longest first. */
export function teamBoard(
  scoreboard: readonly SlotScoreSummary[],
  effects: readonly Pick<ExerciseEffect, "slotId" | "status">[],
  now: number,
): TeamBoardRow[] {
  const count = (slotId: string, status: ExerciseEffect["status"]) =>
    effects.filter((fx) => fx.slotId === slotId && fx.status === status).length
  return scoreboard
    .map((score) => ({
      score,
      proposalsWaiting: count(score.slotId, "pending"),
      readyToRun: count(score.slotId, "approved"),
      unreadForMs:
        score.oldestPendingNotificationAt == null
          ? null
          : Math.max(0, now - score.oldestPendingNotificationAt),
    }))
    .sort((a, b) => (b.unreadForMs ?? -1) - (a.unreadForMs ?? -1) || a.score.slotName.localeCompare(b.score.slotName))
}
