export const EXERCISE_CELLS = ["blue", "red", "white"] as const
export type ExerciseCell = (typeof EXERCISE_CELLS)[number]

export const EXERCISE_VM_CELLS = ["blue", "red"] as const
export type ExerciseVmCell = (typeof EXERCISE_VM_CELLS)[number]

export const EXERCISE_EFFECT_STATUSES = ["pending", "approved", "rejected", "sent"] as const
export type ExerciseEffectStatus = (typeof EXERCISE_EFFECT_STATUSES)[number]

export const EXERCISE_GRADE_STATUSES = ["in_effect", "blocked"] as const
export type ExerciseGradeStatus = (typeof EXERCISE_GRADE_STATUSES)[number]

export type ExerciseActor = {
  username: string
  /** Live Ludus admin who is not impersonating a cell user. */
  isAdmin: boolean
  impersonating: boolean
}

export type ExerciseRecord = {
  id: string
  name: string
  rangeId: string
  createdBy: string
  createdAt: number
}

export type ExerciseMember = {
  exerciseId: string
  username: string
  cell: ExerciseCell
}

export type ExerciseVm = {
  exerciseId: string
  rangeId: string
  proxmoxId: number
  ludusId: number | null
  name: string
  cell: ExerciseVmCell
}

export type ExerciseEffect = {
  id: string
  exerciseId: string
  catalogId: string
  label: string
  targetProxmoxId: number | null
  chosenBy: string
  chosenAt: number
  status: ExerciseEffectStatus
  decidedBy: string | null
  decidedAt: number | null
  sentAt: number | null
}

export type ExerciseGrade = {
  id: string
  exerciseId: string
  effectId: string
  status: ExerciseGradeStatus
  recordedBy: string
  recordedAt: number
  note: string | null
}

export type ExerciseCatalogItem = {
  id: string
  label: string
  summary: string
}

export function isExerciseCell(value: unknown): value is ExerciseCell {
  return value === "blue" || value === "red" || value === "white"
}

export function isExerciseVmCell(value: unknown): value is ExerciseVmCell {
  return value === "blue" || value === "red"
}

export function isExerciseGradeStatus(value: unknown): value is ExerciseGradeStatus {
  return value === "in_effect" || value === "blocked"
}

export function normalizeExerciseUsername(username: string | null | undefined): string {
  return (username || "").trim().toLowerCase()
}
