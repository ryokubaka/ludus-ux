export const SUBMISSION_KINDS = ["incident", "sitrep", "request", "other"] as const
export type SubmissionKind = (typeof SUBMISSION_KINDS)[number]

export const SUBMISSION_KIND_LABEL: Record<SubmissionKind, string> = {
  incident: "Incident report",
  sitrep: "Situation report",
  request: "Coordination request",
  other: "Other",
}

export const SUBMISSION_STATUSES = ["open", "accepted", "needs_work", "approved", "denied"] as const
export type SubmissionStatus = (typeof SUBMISSION_STATUSES)[number]

export const SUBMISSION_STATUS_LABEL: Record<SubmissionStatus, string> = {
  open: "Waiting for review",
  accepted: "Accepted",
  needs_work: "Needs more work",
  approved: "Approved",
  denied: "Denied",
}

export interface ExerciseSubmission {
  id: string
  exerciseId: string
  slotId: string
  kind: SubmissionKind
  title: string
  body: string
  host: string | null
  submittedBy: string
  submittedAt: number
  /** The effect white cell matched this report to. Never shown to blue. */
  effectId: string | null
  status: SubmissionStatus
  reply: string | null
  reviewedBy: string | null
  reviewedAt: number | null
}

export interface RubricScore {
  slotId: string
  criterion: string
  score: number
  note: string | null
  scoredBy: string
  scoredAt: number
}

export const isSubmissionKind = (v: unknown): v is SubmissionKind => SUBMISSION_KINDS.includes(v as SubmissionKind)
export const isSubmissionStatus = (v: unknown): v is SubmissionStatus => SUBMISSION_STATUSES.includes(v as SubmissionStatus)
