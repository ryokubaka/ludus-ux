export const CPT_CELLS = ["blue", "red", "white"] as const
export type CptCell = (typeof CPT_CELLS)[number]

export const CPT_VM_CELLS = ["blue", "red"] as const
export type CptVmCell = (typeof CPT_VM_CELLS)[number]

export const CPT_EFFECT_STATUSES = ["pending", "approved", "rejected", "sent"] as const
export type CptEffectStatus = (typeof CPT_EFFECT_STATUSES)[number]

export const CPT_GRADE_STATUSES = ["in_effect", "blocked"] as const
export type CptGradeStatus = (typeof CPT_GRADE_STATUSES)[number]

export type CptActor = {
  username: string
  /** Live Ludus admin who is not impersonating a cell user. */
  isAdmin: boolean
  impersonating: boolean
}

export type CptExercise = {
  id: string
  name: string
  rangeId: string
  createdBy: string
  createdAt: number
}

export type CptMember = {
  exerciseId: string
  username: string
  cell: CptCell
}

export type CptVm = {
  exerciseId: string
  rangeId: string
  proxmoxId: number
  ludusId: number | null
  name: string
  cell: CptVmCell
}

export type CptEffect = {
  id: string
  exerciseId: string
  catalogId: string
  label: string
  targetProxmoxId: number | null
  chosenBy: string
  chosenAt: number
  status: CptEffectStatus
  decidedBy: string | null
  decidedAt: number | null
  sentAt: number | null
}

export type CptGrade = {
  id: string
  exerciseId: string
  effectId: string
  status: CptGradeStatus
  recordedBy: string
  recordedAt: number
  note: string | null
}

export type CptCatalogItem = {
  id: string
  label: string
  summary: string
}

export function isCptCell(value: unknown): value is CptCell {
  return value === "blue" || value === "red" || value === "white"
}

export function isCptVmCell(value: unknown): value is CptVmCell {
  return value === "blue" || value === "red"
}

export function isCptGradeStatus(value: unknown): value is CptGradeStatus {
  return value === "in_effect" || value === "blocked"
}

export function normalizeCptUsername(username: string | null | undefined): string {
  return (username || "").trim().toLowerCase()
}
