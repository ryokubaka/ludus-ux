/** Shapes shared by the server and the browser. */

export type ExerciseJobKind = "slots" | "close" | "post_clone" | "ingress"
export type ExerciseJobStatus = "queued" | "running" | "succeeded" | "failed" | "cancelled"
export type ExerciseJobStepStatus = "pending" | "running" | "done" | "failed" | "skipped"

export interface ExerciseJobStep {
  key: string
  label: string
  status: ExerciseJobStepStatus
  detail?: string
  warning?: boolean
  startedAt?: number
}

export interface ExerciseJob {
  id: string
  exerciseId: string
  kind: ExerciseJobKind
  title: string
  status: ExerciseJobStatus
  steps: ExerciseJobStep[]
  result: Record<string, unknown> | null
  error: string | null
  cancelRequested: boolean
  createdBy: string
  createdAt: number
  startedAt: number | null
  endedAt: number | null
}

export function isJobActive(job: Pick<ExerciseJob, "status">): boolean {
  return job.status === "queued" || job.status === "running"
}

export const SLOT_JOB_ACTIONS = ["provision", "clean_snapshot", "reset", "sync_vms", "enable_testing"] as const
export type SlotJobAction = (typeof SLOT_JOB_ACTIONS)[number]

export const CLOSE_DISPOSITIONS = ["power_off", "destroy", "next_cohort", "keep"] as const
export type CloseDisposition = (typeof CLOSE_DISPOSITIONS)[number]

export interface TeamDebrief {
  slotId: string
  teamName: string
  score: number
  startingScore: number
  effectsSent: number
  effectsBlocked: number
  meanTimeToRemediateMs: number | null
  notificationsDelivered: number
  notificationsAcknowledged: number
  roePointsDeducted: number
  /** 0..100 under objective scoring. */
  percent?: number | null
  effects: Array<{
    label: string
    tactic: string | null
    technique: string | null
    target: string | null
    sentAt: number | null
    outcome: string
    blockedAt: number | null
    note: string | null
  }>
}

export interface ExerciseClosure {
  archivedAt: number
  archivedBy: string
  disposition: CloseDisposition
  debriefNote: string
  debriefReleasedAt: number | null
  nextExerciseId: string | null
  teams: TeamDebrief[]
}

export interface CloseView {
  closure: ExerciseClosure | null
  /** Why `next_cohort` is unavailable. Staff only. */
  nextCohortProblem?: string | null
}

export type PostCloneStatus = "pending" | "running" | "done" | "failed"

export interface SlotPlan {
  slotId: string
  analystSeats: number
  postClone: PostCloneStatus | null
  postCloneError: string | null
}

export interface ManifestSummary {
  blueprintId: string
  blueprint: string
  version: string
  kind: "team_range" | "control_zone"
  resources: { vms: number; ramGb: number; cpus: number }
  seats: { min: number; max: number; default: number; ramGb: number; cpus: number } | null
  hotclone: { supported: boolean; roles: string[]; warnings: string[] } | null
  markers: Array<{ key: string; abilityId: string; name: string; technique: string | null; runFrom: string | null; checks: string[] }>
  vms: Array<{ name: string; cell: string; zone: string; role: string; targetable: boolean }>
}

export interface ManifestLookup {
  blueprintId: string
  manifest: ManifestSummary | null
  problem: string | null
}

export interface HotcloneSourceCheck {
  sourceId: string
  blueprintId: string | null
  problem: string | null
  warnings: string[]
  seats: number
}

export interface IngressView {
  available: boolean
  restricted: boolean
  sources: string[]
  teamSources: string[]
  /** Why it cannot be changed now. */
  blocked: string | null
}

export interface AccountView {
  id: string
  exerciseId: string
  username: string
  displayName: string
  cell: "blue" | "red" | "white" | null
  slotId: string | null
  expiresAt: number
  status: "active" | "expired" | "disabled" | "locked" | "unassigned"
  lastLoginAt: number | null
  createdAt: number
}

export interface CredentialView {
  username: string
  displayName: string
  password: string
  cell: "blue" | "red" | "white"
  slotName: string | null
  expiresAt: number
}

export interface SeatCost {
  vms: number
  ramGb: number
  cpus: number
}

/** Capacity for several copies of one range plus each team's extra seats. Uneven teams are summed. */
export function capacityWithSeats(
  base: { ramGb: number; cpus?: number; vmCount?: number },
  extras: ReadonlyArray<SeatCost | undefined>,
): { requiredRamGb: number; requiredCpus?: number; vmCount?: number; multiplier: number } {
  const n = extras.length
  const add = (key: keyof SeatCost) => extras.map((e) => e?.[key] ?? 0)
  const even = (["vms", "ramGb", "cpus"] as const).every((k) => new Set(add(k)).size <= 1)
  const total = (value: number, key: keyof SeatCost) => (even ? value + (add(key)[0] ?? 0) : value * n + add(key).reduce((a, b) => a + b, 0))
  return {
    requiredRamGb: total(base.ramGb, "ramGb"),
    requiredCpus: base.cpus != null ? total(base.cpus, "cpus") : undefined,
    vmCount: base.vmCount != null ? total(base.vmCount, "vms") : undefined,
    multiplier: even ? n : 1,
  }
}
