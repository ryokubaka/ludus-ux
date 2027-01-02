import type { ScenarioScoring } from "@/lib/exercise/scoring-model"

export const EXERCISE_CELLS = ["blue", "red", "white", "control"] as const
export type ExerciseCell = (typeof EXERCISE_CELLS)[number]

export const EXERCISE_VM_CELLS = ["blue", "red", "control"] as const
export type ExerciseVmCell = (typeof EXERCISE_VM_CELLS)[number]

export const EXERCISE_VM_ZONES = ["red", "it", "soc", "ot", "inet"] as const
export type ExerciseVmZone = (typeof EXERCISE_VM_ZONES)[number]

export const EXERCISE_VM_OS = ["windows", "linux", "unknown"] as const
export type ExerciseVmOs = (typeof EXERCISE_VM_OS)[number]

export const EXERCISE_STATUSES = ["draft", "running", "paused", "ended"] as const
export type ExerciseStatus = (typeof EXERCISE_STATUSES)[number]

/** `not_deployed`: the range does not exist on Ludus, or it has no VMs. */
export const EXERCISE_SLOT_STATUSES = ["not_deployed", "provisioning", "ready", "running", "resetting", "error"] as const
export type ExerciseSlotStatus = (typeof EXERCISE_SLOT_STATUSES)[number]

export const EXERCISE_CALDERA_TRANSPORTS = ["direct", "ssh_tunnel", "guest_agent"] as const
export type ExerciseCalderaTransport = (typeof EXERCISE_CALDERA_TRANSPORTS)[number]

/** When blue members may use their VMs. A pause always cuts them off. */
export const EXERCISE_ACCESS_POLICIES = ["always", "running_only"] as const
export type ExerciseAccessPolicy = (typeof EXERCISE_ACCESS_POLICIES)[number]

export const EXERCISE_RED_OPS_MODES = ["caldera", "manual"] as const
export type ExerciseRedOpsMode = (typeof EXERCISE_RED_OPS_MODES)[number]

export const EXERCISE_EFFECT_STATUSES = [
  "pending",
  "approved",
  "sending",
  "withdrawn",
  "voided",
  "rejected",
  "sent",
  "killed",
  "failed",
] as const
export type ExerciseEffectStatus = (typeof EXERCISE_EFFECT_STATUSES)[number]

/** `awaiting`: sent, but no check has seen the effect yet. It costs and earns nothing. */
export const EXERCISE_GRADE_STATUSES = ["awaiting", "in_effect", "blocked", "unknown"] as const
export type ExerciseGradeStatus = (typeof EXERCISE_GRADE_STATUSES)[number]

export const EXERCISE_CHECK_RUN_STATUSES = ["in_effect", "blocked", "unknown", "error"] as const
export type ExerciseCheckRunStatus = (typeof EXERCISE_CHECK_RUN_STATUSES)[number]

export const EXERCISE_SCENARIO_STATUSES = ["draft", "in_review", "approved", "archived"] as const
export type ExerciseScenarioStatus = (typeof EXERCISE_SCENARIO_STATUSES)[number]

export const EXERCISE_INJECT_AUDIENCES = ["blue", "red", "white", "all"] as const
export type ExerciseInjectAudience = (typeof EXERCISE_INJECT_AUDIENCES)[number]

export const EXERCISE_INJECT_STATUSES = ["scheduled", "delivered", "cancelled"] as const
export type ExerciseInjectStatus = (typeof EXERCISE_INJECT_STATUSES)[number]

export const EXERCISE_GATEWAY_STATUSES = ["active", "unplugged"] as const
export type ExerciseGatewayStatus = (typeof EXERCISE_GATEWAY_STATUSES)[number]

export const EXERCISE_GATEWAY_KINDS = ["scenario", "inject", "ability"] as const
export type ExerciseGatewayKind = (typeof EXERCISE_GATEWAY_KINDS)[number]

export const EXERCISE_CHECK_KINDS = [
  "windows_local_user_exists",
  "windows_service_stopped",
  "windows_file_exists",
  "windows_scheduled_task_exists",
  "windows_adcs_esc1",
  "linux_user_exists",
  "linux_service_stopped",
  "linux_file_exists",
  "modbus_register_changed",
  "custom_powershell",
  "custom_sh",
] as const
export type ExerciseCheckKind = (typeof EXERCISE_CHECK_KINDS)[number]

export type ExerciseCheckSpec = {
  kind: ExerciseCheckKind
  os: "windows" | "linux"
  /** Safe typed parameters depending on `kind`. */
  username?: string
  serviceName?: string
  filePath?: string
  taskName?: string
  modbusHost?: string
  modbusPort?: number
  modbusRegister?: number
  expectedBaselineValue?: number
  /** Admin/scenario-authored script for custom_* kinds. */
  command?: string
  /** Exit code that indicates the red effect is still active (default 0). */
  inEffectExitCode?: number
  /** Group whose membership is the effect. Leaving the group counts as contained. */
  groupName?: string
  /** `hardening`: a weakness seeded before play. If it is already fixed when sent, the team prevented it. */
  objective?: "response" | "hardening"
}

export type ExerciseActor = {
  username: string
  /** Live Ludus admin who is not impersonating a cell user. */
  isAdmin: boolean
  impersonating: boolean
}

export type ExerciseRecord = {
  id: string
  name: string
  description: string
  /** Legacy first-slot rangeId for convenience; authoritative list is `exercise_slots`. */
  rangeId: string
  status: ExerciseStatus
  scenarioId: string | null
  startingScore: number
  checkIntervalSeconds: number
  clockRunning: boolean
  clockStartedAt: number | null
  clockElapsedMs: number
  redOpsMode: ExerciseRedOpsMode
  accessPolicy?: ExerciseAccessPolicy
  pauseReason?: string | null
  /** When staff expect to resume. */
  pauseResumeAt?: number | null
  /** Set while red may not run anything and blue keeps working. */
  redFrozenAt?: number | null
  controlRangeId: string | null
  controlCalderaUrl: string | null
  controlCalderaHasApiKey: boolean
  controlCalderaTransport: ExerciseCalderaTransport
  controlCalderaVmProxmoxId: number | null
  createdBy: string
  createdAt: number
  updatedAt: number
}

/**
 * What Ludus last said about the exercise's shared Caldera server.
 * `custom`: a typed-in URL with no range, so there is no range to check.
 */
export type ControlZoneState =
  | "none"
  | "custom"
  | "unknown"
  | "missing"
  | "not_deployed"
  | "deploying"
  | "failed"
  | "no_caldera"
  | "stopped"
  | "ready"

export type ControlZoneStatus = {
  rangeId: string | null
  state: ControlZoneState
  /** When Ludus last answered. Null before the first check. */
  checkedAt: number | null
}

export type ExerciseSlot = {
  id: string
  exerciseId: string
  name: string
  rangeId: string
  rangeNumber: number | null
  blueprintId: string
  hotcloneSourceId: string | null
  hotcloneJobId: string | null
  cleanSnapshotName: string
  calderaUrl: string | null
  calderaHasApiKey: boolean
  calderaTransport: ExerciseCalderaTransport
  calderaVmProxmoxId: number | null
  testingEnabled: boolean
  testingCheckedAt: number | null
  /** When the clean snapshot was last taken. Cleared when the range is redeployed or deleted. */
  cleanSnapshotAt: number | null
  status: ExerciseSlotStatus
  lastError: string | null
  /** Set while the deploy waits for the shared Control Zone. */
  deployQueuedAt?: number | null
  /** Cost of analyst seats beyond the stock blueprint. Staff view only. */
  extraSeats?: { vms: number; ramGb: number; cpus: number }
  /** Set while this one team is held. */
  heldAt?: number | null
  holdReason?: string | null
  createdAt: number
  updatedAt: number
}

export type ExerciseMember = {
  exerciseId: string
  username: string
  cell: ExerciseCell
  /** Required for blue cell members (scopes them to one blue team slot); null for red/white/control. */
  slotId: string | null
}

export type ExerciseVm = {
  exerciseId: string
  slotId: string
  rangeId: string
  proxmoxId: number
  ludusId: number | null
  name: string
  ip: string | null
  vlan: number | null
  os: ExerciseVmOs
  zone: ExerciseVmZone
  roleTag: string | null
  cell: ExerciseVmCell
  /** Guest hostname from the range config. */
  hostname?: string | null
}

export type ExerciseEffect = {
  id: string
  exerciseId: string
  slotId: string | null
  catalogId: string
  label: string
  mitreTactic: string | null
  mitreTechnique: string | null
  targetProxmoxId: number | null
  params: Record<string, string> | null
  checkSpec: ExerciseCheckSpec | null
  calderaOperationId: string | null
  calderaLinkId: string | null
  calderaAdversaryId: string | null
  calderaAbilityId: string | null
  calderaAgentPaw: string | null
  pointsPenalty: number
  pointsRecovery: number
  chosenBy: string
  chosenAt: number
  status: ExerciseEffectStatus
  decidedBy: string | null
  decidedAt: number | null
  sentBy: string | null
  sentAt: number | null
  killedBy: string | null
  killedAt: number | null
  errorMessage: string | null
  /** What Caldera will run, read from Caldera when proposed. */
  calderaCommand?: string | null
  calderaHost?: string | null
  calderaFacts?: Record<string, string> | null
  /** Last Caldera link status seen after sending. */
  calderaLinkStatus?: number | null
  decisionNote?: string | null
  /** Set when the team's range was reset. Archived effects no longer count. */
  archivedAt?: number | null
  /** Exercise clock time at which LUX runs this approved effect. */
  scheduledAtMs?: number | null
  scheduledBy?: string | null
  /** Shared by effects proposed together for several teams. */
  waveId?: string | null
  /** White cell recorded that blue prevented it. */
  prevented?: boolean
  detectedAt?: number | null
}

export type ExerciseGrade = {
  id: string
  exerciseId: string
  slotId: string | null
  effectId: string
  status: ExerciseGradeStatus
  firstInEffectAt: number | null
  blockedAt: number | null
  lastCheckedAt: number | null
  lastCheckSource: "auto" | "manual"
  lastOutput: string | null
  recordedBy: string
  recordedAt: number
  note: string | null
  /** A person set this grade. Automatic checks leave it alone. */
  override?: boolean
  lastError?: string | null
}

export type ExerciseCheckRun = {
  id: string
  exerciseId: string
  slotId: string
  effectId: string
  targetProxmoxId: number | null
  checkedAt: number
  status: ExerciseCheckRunStatus
  exitCode: number | null
  outputSnippet: string | null
  durationMs: number
  source: "auto" | "manual"
}

export type ExerciseScenarioRecord = {
  id: string
  slug: string
  name: string
  version: number
  status: ExerciseScenarioStatus
  description: string
  yamlContent: string
  createdBy: string
  reviewedBy: string | null
  reviewedAt: number | null
  createdAt: number
  updatedAt: number
}

export type ExerciseInjectAck = { slotId: string; acknowledgedBy: string; acknowledgedAt: number }

export type ExerciseInject = {
  id: string
  exerciseId: string
  slotId: string | null
  title: string
  body: string
  audience: ExerciseInjectAudience
  offsetMinutes: number | null
  status: ExerciseInjectStatus
  deliveredAt: number | null
  deliveredBy: string | null
  acknowledgedBy: string | null
  acknowledgedAt: number | null
  /** Per-team acknowledgements of an exercise-wide notification. */
  acks?: ExerciseInjectAck[]
  createdBy: string
  createdAt: number
}

export type ExerciseGateway = {
  id: string
  name: string
  status: ExerciseGatewayStatus
  maxProposalsPerHour: number
  maxPayloadBytes: number
  allowedKinds: ExerciseGatewayKind[]
  lastSeenAt: number | null
  createdBy: string
  createdAt: number
  unpluggedAt: number | null
  unpluggedBy: string | null
}

export type ExerciseGatewayWork = {
  id: string
  gatewayId: string
  exerciseId: string | null
  kind: string
  title: string
  payload: Record<string, unknown>
  status: "queued" | "pulled" | "completed" | "cancelled"
  createdBy: string
  createdAt: number
  pulledAt: number | null
  completedAt: number | null
}

export type ExerciseGatewayProposal = {
  id: string
  gatewayId: string
  exerciseId: string | null
  kind: ExerciseGatewayKind
  title: string
  summary: string
  payloadText: string
  status: "pending" | "accepted" | "rejected"
  submittedAt: number
  decidedBy: string | null
  decidedAt: number | null
  decisionNote: string | null
}

export type ExerciseCandidateAlert = {
  id: string
  exerciseId: string
  slotId: string
  source: string
  severity: "low" | "medium" | "high" | "critical"
  title: string
  host: string | null
  details: Record<string, unknown> | null
  observedAt: number
  createdAt: number
}

export type ExerciseCatalogItem = {
  id: string
  label: string
  summary: string
  mitreTactic?: string
  mitreTechnique?: string
  targetRoles?: string[]
  /** One host this effect is written for, such as `ws02`. */
  targetHost?: string
  defaultParams?: Record<string, string>
  paramLabels?: Record<string, string>
  pointsPenalty: number
  pointsRecovery: number
  calderaAbilityId?: string
  calderaAdversaryId?: string
  /** Host whose agent runs the ability when it differs from the checked host. */
  calderaHost?: string
  /** Caldera fact trait -> value. `{param}` inserts an effect parameter. */
  calderaFacts?: Record<string, string>
  check?: ExerciseCheckSpec
  /** Planned exercise clock time. */
  offsetMinutes?: number
  /** Weight under objective scoring. Defaults to `pointsPenalty`. */
  weight?: number
  /** `manual`: red carries it out by hand even in a Caldera exercise. */
  delivery?: "caldera" | "manual"
}

export type ExercisePlan = { scoring: ScenarioScoring; dayMinutes: number | null }

export type ExerciseRoeViolationStatus = "pending_review" | "confirmed" | "dismissed"

export type ExerciseRoeViolation = {
  id: string
  exerciseId: string
  slotId: string | null
  ruleId: string
  label: string
  severity: "medium" | "high" | "critical"
  source: "auto" | "manual"
  actorUsername: string | null
  targetHost: string | null
  details: string
  pointsPenalty: number
  status: ExerciseRoeViolationStatus
  playbookBranchId: string | null
  playbookBranchApplied: boolean
  branchInjectId: string | null
  createdBy: string
  createdAt: number
  reviewedBy: string | null
  reviewedAt: number | null
  reviewNote: string | null
}

export type SlotScoreSummary = {
  slotId: string
  slotName: string
  rangeId: string
  startingScore: number
  currentScore: number
  effectsSent: number
  effectsInEffect: number
  /** Sent effects still in effect that have an automated QEMU guest-agent check. */
  effectsInEffectAuto: number
  /** Sent effects still in effect that have NO automated check and require manual White Cell grading. */
  effectsInEffectManual: number
  effectsBlocked: number
  effectsUnknown: number
  effectsAwaiting?: number
  effectsPrevented?: number
  checkErrors?: number
  scoringModel?: "points" | "objectives"
  /** Objective scoring: how many objectives count so far. */
  objectivesScored?: number
  meanTimeToDetectMs?: number | null
  rubricScore?: number | null
  rubricMax?: number
  /** Technical and rubric scores blended by the scenario's rubric weight, 0..100. */
  combinedScore?: number | null
  meanTimeToRemediateMs: number | null
  notificationsDelivered: number
  notificationsAcknowledged: number
  notificationsPending: number
  meanTimeToAckMs: number | null
  /** When the longest-unanswered notification reached this team. */
  oldestPendingNotificationAt: number | null
  roePenaltiesApplied: number
  roePointsDeducted: number
  roePendingReview: number
  timeline: Array<{
    timestamp: number
    score: number
    event: string
    effectId?: string
    status?: ExerciseGradeStatus
  }>
}

export function isExerciseCell(value: unknown): value is ExerciseCell {
  return value === "blue" || value === "red" || value === "white" || value === "control"
}

export function isExerciseVmCell(value: unknown): value is ExerciseVmCell {
  return value === "blue" || value === "red" || value === "control"
}

export function isExerciseVmZone(value: unknown): value is ExerciseVmZone {
  return value === "red" || value === "it" || value === "soc" || value === "ot" || value === "inet"
}

export function isExerciseVmOs(value: unknown): value is ExerciseVmOs {
  return value === "windows" || value === "linux" || value === "unknown"
}

export function isExerciseStatus(value: unknown): value is ExerciseStatus {
  return value === "draft" || value === "running" || value === "paused" || value === "ended"
}

export function isExerciseSlotStatus(value: unknown): value is ExerciseSlotStatus {
  return (
    value === "not_deployed" ||
    value === "provisioning" ||
    value === "ready" ||
    value === "running" ||
    value === "resetting" ||
    value === "error"
  )
}

export function isExerciseCalderaTransport(value: unknown): value is ExerciseCalderaTransport {
  return value === "direct" || value === "ssh_tunnel" || value === "guest_agent"
}

export function isExerciseAccessPolicy(value: unknown): value is ExerciseAccessPolicy {
  return value === "always" || value === "running_only"
}

export function isExerciseRedOpsMode(value: unknown): value is ExerciseRedOpsMode {
  return value === "caldera" || value === "manual"
}

export function isExerciseGradeStatus(value: unknown): value is ExerciseGradeStatus {
  return value === "awaiting" || value === "in_effect" || value === "blocked" || value === "unknown"
}

export function isExerciseScenarioStatus(value: unknown): value is ExerciseScenarioStatus {
  return value === "draft" || value === "in_review" || value === "approved" || value === "archived"
}

export function isExerciseInjectAudience(value: unknown): value is ExerciseInjectAudience {
  return value === "blue" || value === "red" || value === "white" || value === "all"
}

export function isExerciseGatewayKind(value: unknown): value is ExerciseGatewayKind {
  return value === "scenario" || value === "inject" || value === "ability"
}

export function isExerciseCheckKind(value: unknown): value is ExerciseCheckKind {
  return (EXERCISE_CHECK_KINDS as readonly string[]).includes(String(value))
}

export function normalizeExerciseUsername(username: string | null | undefined): string {
  return (username || "").trim().toLowerCase()
}

export type ExercisePause = { pausedAt: number; resumedAt: number | null; slotId?: string | null }

/** Time between two moments, leaving out the time the exercise was paused. */
export function activeDurationMs(from: number, to: number, pauses: readonly ExercisePause[] = []): number {
  let total = Math.max(0, to - from)
  // A team hold can overlap an exercise pause, so overlapping spans count once.
  let covered = from
  for (const pause of [...pauses].sort((a, b) => a.pausedAt - b.pausedAt)) {
    const start = Math.max(covered, pause.pausedAt)
    const end = Math.min(to, pause.resumedAt ?? to)
    if (end > start) {
      total -= end - start
      covered = end
    }
  }
  return Math.max(0, total)
}

/** An exercise-wide notification as one team sees it. */
export function injectForTeam(inject: ExerciseInject, slotId: string | null): ExerciseInject {
  if (!inject.acks) return inject
  const ack = inject.acks.find((a) => a.slotId === slotId)
  return { ...inject, acks: undefined, acknowledgedBy: ack?.acknowledgedBy ?? null, acknowledgedAt: ack?.acknowledgedAt ?? null }
}

/** Whether everyone a notification went to has read it. */
export function isInjectAcknowledged(inject: Pick<ExerciseInject, "acknowledgedBy" | "acks">, teamCount: number): boolean {
  if (inject.acks) return teamCount > 0 && inject.acks.length >= teamCount
  return Boolean(inject.acknowledgedBy)
}

export function notificationAckLatencyMs(
  { deliveredAt, acknowledgedAt }: Pick<ExerciseInject, "deliveredAt" | "acknowledgedAt">,
  pauses: readonly ExercisePause[] = [],
): number | null {
  if (deliveredAt == null || acknowledgedAt == null || acknowledgedAt < deliveredAt) return null
  return activeDurationMs(deliveredAt, acknowledgedAt, pauses)
}

/** Whether LUX runs this effect through Caldera when it is sent. */
export function effectUsesCaldera(
  effect: Pick<ExerciseEffect, "calderaAbilityId" | "calderaAdversaryId" | "calderaLinkId">,
): boolean {
  return Boolean(effect.calderaAbilityId || effect.calderaAdversaryId || effect.calderaLinkId)
}

export function effectHasAutoCheck(effect: Pick<ExerciseEffect, "checkSpec" | "targetProxmoxId">): boolean {
  return effect.checkSpec != null && effect.targetProxmoxId != null
}

/** Plain words for a Caldera link status. */
export function calderaLinkOutcome(status: number | null | undefined): { label: string; done: boolean; failed: boolean } {
  if (status === 0) return { label: "Ran in Caldera", done: true, failed: false }
  if (status === -2) return { label: "Discarded in Caldera", done: true, failed: true }
  if (status === 124) return { label: "Timed out in Caldera", done: true, failed: true }
  if (status === -4) return { label: "Agent not trusted", done: true, failed: true }
  if (status === -5) return { label: "Skipped in Caldera", done: true, failed: true }
  if (status != null && status > 0) return { label: "Failed in Caldera", done: true, failed: true }
  if (status === -1) return { label: "Held in Caldera", done: false, failed: false }
  return { label: "Queued in Caldera", done: false, failed: false }
}

export function computeExerciseElapsedMs(
  exercise: Pick<ExerciseRecord, "clockRunning" | "clockStartedAt" | "clockElapsedMs">,
  now = Date.now(),
): number {
  if (exercise.clockRunning && exercise.clockStartedAt != null) {
    return Math.max(0, exercise.clockElapsedMs + Math.max(0, now - exercise.clockStartedAt))
  }
  return Math.max(0, exercise.clockElapsedMs)
}

/** Why an effect cannot be proposed or approved now. Proposals may be prepared before the start. */
export function effectProposalBlock(exercise: Pick<ExerciseRecord, "status">): string | null {
  return exercise.status === "ended" ? "This exercise has ended." : null
}

/** Why an effect cannot run now. */
export function effectSendBlock(
  exercise: Pick<ExerciseRecord, "status" | "redFrozenAt">,
  slot?: Pick<ExerciseSlot, "heldAt"> | null,
): string | null {
  if (exercise.status === "running") {
    if (exercise.redFrozenAt) return "Red activity is frozen. Wait until it is released."
    return slot?.heldAt ? "This team is on hold." : null
  }
  if (exercise.status === "ended") return "This exercise has ended."
  return exercise.status === "paused" ? "The exercise is paused. Resume it first." : "Start the exercise first."
}

export function effectIsDelivery(effect: Pick<ExerciseEffect, "catalogId">): boolean {
  return effect.catalogId.startsWith("delivery:")
}

/** Whether LUX carries the effect out. Otherwise red does it by hand and LUX only records it. */
export function effectExecutes(effect: Pick<ExerciseEffect, "catalogId" | "calderaAbilityId" | "calderaAdversaryId" | "calderaLinkId">): boolean {
  return effectUsesCaldera(effect) || effectIsDelivery(effect)
}

/** Whether stopping does anything: cancels an unsent effect or halts Caldera work still under way. */
export function effectCanStop(
  effect: Pick<ExerciseEffect, "status" | "killedAt" | "calderaOperationId" | "calderaLinkId" | "calderaLinkStatus">,
): boolean {
  if (effect.status === "approved" || effect.status === "sending") return true
  if (effect.status !== "sent" || effect.killedAt || !effect.calderaOperationId) return false
  return !effect.calderaLinkId || !calderaLinkOutcome(effect.calderaLinkStatus).done
}

/** One sentence on what an effect costs and returns. */
export function effectScoringText(effect: {
  pointsPenalty: number
  pointsRecovery: number
  autoChecked: boolean
  hardening?: boolean
  /** Objective scoring weight. Zero means the effect is not scored. */
  objectiveWeight?: number
}): string {
  if (effect.objectiveWeight !== undefined) {
    return effect.objectiveWeight > 0
      ? `Scored objective, weight ${effect.objectiveWeight}. Blue earns full credit for preventing it and less the longer recovery takes.`
      : "Not scored."
  }
  const cost = effect.autoChecked
    ? `Blue loses ${effect.pointsPenalty} points once a check sees it`
    : `Blue loses ${effect.pointsPenalty} points as soon as it is recorded`
  const back = `and gets ${effect.pointsRecovery} back for recovering.`
  return effect.hardening
    ? `${cost}, ${back} If blue fixed it beforehand, blue earns ${effect.pointsRecovery} and loses nothing.`
    : `${cost}, ${back}`
}
