import "server-only"

import { randomUUID } from "crypto"
import { getDb } from "@/lib/core/db"
import { exerciseCatalogItem } from "@/lib/exercise/catalog"
import { canSendEffect } from "@/lib/exercise/access"
import { getExerciseRoeRule } from "@/lib/exercise/roe"
import { parseScenarioYaml } from "@/lib/exercise/scenario"
import {
  decryptSettingsValueAtRest,
  encryptSettingsValueAtRest,
} from "@/lib/settings/settings-value-at-rest"
import {
  isExerciseCalderaTransport,
  isExerciseCell,
  isExerciseGradeStatus,
  isExerciseInjectAudience,
  isExerciseRedOpsMode,
  isExerciseSlotStatus,
  isExerciseStatus,
  isExerciseVmCell,
  isExerciseVmOs,
  isExerciseVmZone,
  normalizeExerciseUsername,
  type ExerciseCalderaTransport,
  type ExerciseCandidateAlert,
  type ExerciseCatalogItem,
  type ExerciseCell,
  type ExerciseCheckRun,
  type ExerciseCheckRunStatus,
  type ExerciseCheckSpec,
  type ExerciseEffect,
  type ExerciseEffectStatus,
  type ExerciseGrade,
  type ExerciseGradeStatus,
  type ExerciseInject,
  type ExerciseInjectAudience,
  type ExerciseInjectStatus,
  type ExerciseMember,
  type ExerciseRecord,
  type ExerciseRedOpsMode,
  type ExerciseRoeViolation,
  type ExerciseRoeViolationStatus,
  type ExerciseSlot,
  type ExerciseSlotStatus,
  type ExerciseStatus,
  type ExerciseVm,
  type ExerciseVmCell,
  type ExerciseVmOs,
  type ExerciseVmZone,
} from "@/lib/exercise/types"

function appSecret(): string {
  return process.env.APP_SECRET || "change-me-in-production-32-chars!!"
}

type ExerciseRow = {
  id: string
  name: string
  description: string
  range_id: string | null
  status: string
  scenario_id: string | null
  starting_score: number
  check_interval_s: number
  clock_running: number
  clock_started_at: number | null
  clock_elapsed_ms: number
  red_ops_mode?: string | null
  control_range_id: string | null
  control_caldera_url: string | null
  control_caldera_api_key_enc: string | null
  control_caldera_transport: string | null
  control_caldera_vm_proxmox_id: number | null
  created_by: string
  created_at: number
  updated_at: number
}

type SlotRow = {
  id: string
  exercise_id: string
  name: string
  range_id: string
  range_number: number | null
  blueprint_id: string
  hotclone_source_id: string | null
  hotclone_job_id: string | null
  clean_snapshot_name: string
  caldera_url: string | null
  caldera_api_key_enc: string | null
  caldera_transport: string
  caldera_vm_proxmox_id: number | null
  testing_enabled: number
  testing_checked_at: number | null
  clean_snapshot_at: number | null
  status: string
  last_error: string | null
  created_at: number
  updated_at: number
}

type MemberRow = {
  exercise_id: string
  username: string
  cell: string
  slot_id: string | null
}

type VmRow = {
  exercise_id: string
  slot_id: string
  range_id: string
  proxmox_id: number
  ludus_id: number | null
  name: string
  ip: string | null
  vlan: number | null
  os: string
  zone: string
  role_tag: string | null
  cell: string
  removed_at: number | null
  removed_reason: string | null
}

type EffectRow = {
  id: string
  exercise_id: string
  slot_id: string | null
  catalog_id: string
  label: string
  mitre_tactic: string | null
  mitre_technique: string | null
  target_proxmox_id: number | null
  params_json: string | null
  check_spec_json: string | null
  caldera_operation_id: string | null
  caldera_link_id: string | null
  caldera_adversary_id: string | null
  caldera_ability_id: string | null
  caldera_agent_paw: string | null
  points_penalty: number
  points_recovery: number
  chosen_by: string
  chosen_at: number
  status: string
  decided_by: string | null
  decided_at: number | null
  sent_by: string | null
  sent_at: number | null
  killed_by: string | null
  killed_at: number | null
  error_message: string | null
}

type GradeRow = {
  id: string
  exercise_id: string
  slot_id: string | null
  effect_id: string
  status: string
  first_in_effect_at: number | null
  blocked_at: number | null
  last_checked_at: number | null
  last_check_source: string
  last_output: string | null
  recorded_by: string
  recorded_at: number
  note: string | null
}

type CheckRunRow = {
  id: string
  exercise_id: string
  slot_id: string
  effect_id: string
  target_proxmox_id: number | null
  checked_at: number
  status: string
  exit_code: number | null
  output_snippet: string | null
  duration_ms: number
  source: string
}

type InjectRow = {
  id: string
  exercise_id: string
  slot_id: string | null
  title: string
  body: string
  audience: string
  offset_minutes: number | null
  status: string
  delivered_at: number | null
  delivered_by: string | null
  acknowledged_by: string | null
  acknowledged_at: number | null
  created_by: string
  created_at: number
}

type AlertRow = {
  id: string
  exercise_id: string
  slot_id: string
  source: string
  severity: string
  title: string
  host: string | null
  details_json: string | null
  observed_at: number
  created_at: number
}

function parseJsonSafe<T>(raw: string | null): T | null {
  if (!raw) return null
  try {
    return JSON.parse(raw) as T
  } catch {
    return null
  }
}

function asExercise(row: ExerciseRow): ExerciseRecord {
  const status: ExerciseStatus = isExerciseStatus(row.status) ? row.status : "draft"
  return {
    id: row.id,
    name: row.name,
    description: row.description || "",
    rangeId: row.range_id || "",
    status,
    scenarioId: row.scenario_id,
    startingScore: row.starting_score ?? 100,
    checkIntervalSeconds: row.check_interval_s ?? 60,
    clockRunning: row.clock_running === 1,
    clockStartedAt: row.clock_started_at,
    clockElapsedMs: row.clock_elapsed_ms ?? 0,
    redOpsMode: isExerciseRedOpsMode(row.red_ops_mode) ? row.red_ops_mode : "caldera",
    controlRangeId: row.control_range_id ?? null,
    controlCalderaUrl: row.control_caldera_url ?? null,
    controlCalderaHasApiKey: !!row.control_caldera_api_key_enc,
    controlCalderaTransport: isExerciseCalderaTransport(row.control_caldera_transport)
      ? row.control_caldera_transport
      : "guest_agent",
    controlCalderaVmProxmoxId: row.control_caldera_vm_proxmox_id ?? null,
    createdBy: row.created_by,
    createdAt: row.created_at,
    updatedAt: row.updated_at ?? row.created_at,
  }
}

function asSlot(row: SlotRow): ExerciseSlot {
  return {
    id: row.id,
    exerciseId: row.exercise_id,
    name: row.name,
    rangeId: row.range_id,
    rangeNumber: row.range_number,
    blueprintId: row.blueprint_id,
    hotcloneSourceId: row.hotclone_source_id ?? null,
    hotcloneJobId: row.hotclone_job_id ?? null,
    cleanSnapshotName: row.clean_snapshot_name,
    calderaUrl: row.caldera_url,
    calderaHasApiKey: !!row.caldera_api_key_enc,
    calderaTransport: isExerciseCalderaTransport(row.caldera_transport) ? row.caldera_transport : "guest_agent",
    calderaVmProxmoxId: row.caldera_vm_proxmox_id,
    testingEnabled: row.testing_enabled === 1,
    testingCheckedAt: row.testing_checked_at ?? null,
    cleanSnapshotAt: row.clean_snapshot_at ?? null,
    status: isExerciseSlotStatus(row.status) ? row.status : "not_deployed",
    lastError: row.last_error,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

function asMember(row: MemberRow): ExerciseMember | null {
  if (!isExerciseCell(row.cell)) return null
  return {
    exerciseId: row.exercise_id,
    username: row.username,
    cell: row.cell,
    slotId: row.slot_id,
  }
}

function asVm(row: VmRow): ExerciseVm | null {
  if (!isExerciseVmCell(row.cell)) return null
  return {
    exerciseId: row.exercise_id,
    slotId: row.slot_id,
    rangeId: row.range_id,
    proxmoxId: row.proxmox_id,
    ludusId: row.ludus_id,
    name: row.name,
    ip: row.ip,
    vlan: row.vlan,
    os: isExerciseVmOs(row.os) ? row.os : "unknown",
    zone: isExerciseVmZone(row.zone) ? row.zone : row.cell === "red" ? "red" : "it",
    roleTag: row.role_tag,
    cell: row.cell,
  }
}

function asEffect(row: EffectRow): ExerciseEffect | null {
  const status = row.status as ExerciseEffectStatus
  if (
    status !== "pending" &&
    status !== "approved" &&
    status !== "rejected" &&
    status !== "sent" &&
    status !== "killed" &&
    status !== "failed"
  ) {
    return null
  }
  return {
    id: row.id,
    exerciseId: row.exercise_id,
    slotId: row.slot_id,
    catalogId: row.catalog_id,
    label: row.label,
    mitreTactic: row.mitre_tactic,
    mitreTechnique: row.mitre_technique,
    targetProxmoxId: row.target_proxmox_id,
    params: parseJsonSafe<Record<string, string>>(row.params_json),
    checkSpec: parseJsonSafe<ExerciseCheckSpec>(row.check_spec_json),
    calderaOperationId: row.caldera_operation_id,
    calderaLinkId: row.caldera_link_id,
    calderaAdversaryId: row.caldera_adversary_id,
    calderaAbilityId: row.caldera_ability_id,
    calderaAgentPaw: row.caldera_agent_paw,
    pointsPenalty: row.points_penalty ?? 10,
    pointsRecovery: row.points_recovery ?? 5,
    chosenBy: row.chosen_by,
    chosenAt: row.chosen_at,
    status,
    decidedBy: row.decided_by,
    decidedAt: row.decided_at,
    sentBy: row.sent_by ?? null,
    sentAt: row.sent_at,
    killedBy: row.killed_by ?? null,
    killedAt: row.killed_at ?? null,
    errorMessage: row.error_message,
  }
}

function asGrade(row: GradeRow): ExerciseGrade | null {
  if (!isExerciseGradeStatus(row.status)) return null
  return {
    id: row.id,
    exerciseId: row.exercise_id,
    slotId: row.slot_id,
    effectId: row.effect_id,
    status: row.status,
    firstInEffectAt: row.first_in_effect_at,
    blockedAt: row.blocked_at,
    lastCheckedAt: row.last_checked_at,
    lastCheckSource: row.last_check_source === "auto" ? "auto" : "manual",
    lastOutput: row.last_output,
    recordedBy: row.recorded_by,
    recordedAt: row.recorded_at,
    note: row.note,
  }
}

function asCheckRun(row: CheckRunRow): ExerciseCheckRun {
  const status: ExerciseCheckRunStatus =
    row.status === "in_effect" || row.status === "blocked" || row.status === "error" ? row.status : "unknown"
  return {
    id: row.id,
    exerciseId: row.exercise_id,
    slotId: row.slot_id,
    effectId: row.effect_id,
    targetProxmoxId: row.target_proxmox_id,
    checkedAt: row.checked_at,
    status,
    exitCode: row.exit_code,
    outputSnippet: row.output_snippet,
    durationMs: row.duration_ms,
    source: row.source === "manual" ? "manual" : "auto",
  }
}

function asInject(row: InjectRow): ExerciseInject {
  const audience: ExerciseInjectAudience = isExerciseInjectAudience(row.audience) ? row.audience : "blue"
  const status: ExerciseInjectStatus =
    row.status === "delivered" || row.status === "cancelled" ? row.status : "scheduled"
  return {
    id: row.id,
    exerciseId: row.exercise_id,
    slotId: row.slot_id,
    title: row.title,
    body: row.body,
    audience,
    offsetMinutes: row.offset_minutes,
    status,
    deliveredAt: row.delivered_at,
    deliveredBy: row.delivered_by,
    acknowledgedBy: row.acknowledged_by,
    acknowledgedAt: row.acknowledged_at,
    createdBy: row.created_by,
    createdAt: row.created_at,
  }
}

function asAlert(row: AlertRow): ExerciseCandidateAlert {
  const sev =
    row.severity === "low" || row.severity === "high" || row.severity === "critical" ? row.severity : "medium"
  return {
    id: row.id,
    exerciseId: row.exercise_id,
    slotId: row.slot_id,
    source: row.source,
    severity: sev,
    title: row.title,
    host: row.host,
    details: parseJsonSafe<Record<string, unknown>>(row.details_json),
    observedAt: row.observed_at,
    createdAt: row.created_at,
  }
}

// ── Exercises ─────────────────────────────────────────────────────────────────

export function listExerciseRecords(): ExerciseRecord[] {
  const rows = getDb().prepare("SELECT * FROM exercises ORDER BY created_at DESC").all() as ExerciseRow[]
  return rows.map(asExercise)
}

export function getExerciseRecord(id: string): ExerciseRecord | null {
  const row = getDb().prepare("SELECT * FROM exercises WHERE id = ?").get(id) as ExerciseRow | undefined
  return row ? asExercise(row) : null
}

/**
 * Look up an exercise by any of its slot range IDs (or legacy range_id).
 */
export function getExerciseRecordByRangeId(rangeId: string): ExerciseRecord | null {
  const id = rangeId.trim()
  if (!id) return null
  const slot = getDb()
    .prepare("SELECT exercise_id FROM exercise_slots WHERE range_id = ?")
    .get(id) as { exercise_id: string } | undefined
  if (slot) return getExerciseRecord(slot.exercise_id)
  const row = getDb().prepare("SELECT * FROM exercises WHERE range_id = ?").get(id) as ExerciseRow | undefined
  return row ? asExercise(row) : null
}

export function listAllExerciseRangeIds(): Set<string> {
  const rows = getDb().prepare("SELECT range_id FROM exercise_slots").all() as Array<{ range_id: string }>
  return new Set(rows.map((r) => r.range_id))
}

function usableScenarioYaml(scenarioId: string): string {
  const row = getDb()
    .prepare("SELECT yaml_content, status FROM exercise_scenarios WHERE id = ?")
    .get(scenarioId) as { yaml_content: string; status: string } | undefined
  if (!row) throw new Error("Scenario not found.")
  if (row.status === "archived") throw new Error("An archived scenario cannot be attached to an exercise.")
  return row.yaml_content
}

export function createExerciseRecord(input: {
  name: string
  description?: string
  /** Optional initial blue-team slot range ID (backward-compatible with v1 API). */
  rangeId?: string
  initialSlotName?: string
  scenarioId?: string | null
  startingScore?: number
  checkIntervalSeconds?: number
  redOpsMode?: ExerciseRedOpsMode
  controlRangeId?: string | null
  createdBy: string
}): ExerciseRecord {
  const name = input.name.trim()
  if (!name) throw new Error("Exercise name is required.")
  const rangeId = (input.rangeId || "").trim()
  if (rangeId && getExerciseSlotByRangeId(rangeId)) {
    throw new Error("That range already belongs to an exercise slot.")
  }

  let startingScore = input.startingScore ?? 100
  let checkIntervalSeconds = input.checkIntervalSeconds ?? 60
  let scenarioInjects: ReturnType<typeof parseScenarioYaml>["injects"] = []
  let scenarioBlueprint = "ryokubaka-ludus-source-meow/training-range"

  if (input.scenarioId) {
    const parsed = parseScenarioYaml(usableScenarioYaml(input.scenarioId))
    if (input.startingScore == null) startingScore = parsed.startingScore
    if (input.checkIntervalSeconds == null) checkIntervalSeconds = parsed.checkIntervalSeconds
    scenarioInjects = parsed.injects
    scenarioBlueprint = parsed.blueprint
  }

  const now = Date.now()
  const redOpsMode: ExerciseRedOpsMode =
    input.redOpsMode && isExerciseRedOpsMode(input.redOpsMode) ? input.redOpsMode : "caldera"
  const controlRangeId = input.controlRangeId?.trim() || null
  const exercise: ExerciseRecord = {
    id: `ex_${randomUUID()}`,
    name,
    description: (input.description || "").trim(),
    rangeId,
    status: "draft",
    scenarioId: input.scenarioId ?? null,
    startingScore: Math.max(10, Math.min(10000, Math.round(startingScore))),
    checkIntervalSeconds: Math.max(15, Math.min(3600, Math.round(checkIntervalSeconds))),
    clockRunning: false,
    clockStartedAt: null,
    clockElapsedMs: 0,
    redOpsMode,
    controlRangeId,
    controlCalderaUrl: null,
    controlCalderaHasApiKey: false,
    controlCalderaTransport: "guest_agent",
    controlCalderaVmProxmoxId: null,
    createdBy: normalizeExerciseUsername(input.createdBy),
    createdAt: now,
    updatedAt: now,
  }

  const db = getDb()
  db.transaction(() => {
    db.prepare(
      `INSERT INTO exercises (
         id, name, description, range_id, status, scenario_id,
         starting_score, check_interval_s, clock_running, clock_started_at, clock_elapsed_ms,
         red_ops_mode, control_range_id,
         created_by, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, NULL, 0, ?, ?, ?, ?, ?)`,
    ).run(
      exercise.id,
      exercise.name,
      exercise.description,
      exercise.rangeId || null,
      exercise.status,
      exercise.scenarioId,
      exercise.startingScore,
      exercise.checkIntervalSeconds,
      exercise.redOpsMode,
      exercise.controlRangeId,
      exercise.createdBy,
      exercise.createdAt,
      exercise.updatedAt,
    )

    if (rangeId) {
      db.prepare(
        `INSERT INTO exercise_slots (
           id, exercise_id, name, range_id, blueprint_id, status, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, 'not_deployed', ?, ?)`,
      ).run(
        `exsl_${randomUUID()}`,
        exercise.id,
        (input.initialSlotName || "Blue Team 1").trim(),
        rangeId,
        scenarioBlueprint,
        now,
        now,
      )
    }

    for (const inj of scenarioInjects) {
      db.prepare(
        `INSERT INTO exercise_injects (
           id, exercise_id, slot_id, title, body, audience, offset_minutes, status, created_by, created_at
         ) VALUES (?, ?, NULL, ?, ?, ?, ?, 'scheduled', ?, ?)`,
      ).run(
        `exin_${randomUUID()}`,
        exercise.id,
        inj.title,
        inj.body,
        inj.audience,
        inj.offsetMinutes,
        exercise.createdBy,
        now,
      )
    }
  })()

  return exercise
}

export function deleteExerciseRecord(id: string): boolean {
  const res = getDb().prepare("DELETE FROM exercises WHERE id = ?").run(id)
  return res.changes > 0
}

export function updateExerciseLifecycle(
  id: string,
  action: "start" | "pause" | "resume" | "end" | "reset_clock",
): ExerciseRecord {
  const current = getExerciseRecord(id)
  if (!current) throw new Error("Exercise not found.")
  const now = Date.now()
  let status = current.status
  let clockRunning = current.clockRunning
  let clockStartedAt = current.clockStartedAt
  let clockElapsedMs = current.clockElapsedMs

  switch (action) {
    case "start":
    case "resume": {
      if (status === "ended" && action === "resume") {
        throw new Error("Ended exercise cannot be resumed; start or reset clock first.")
      }
      status = "running"
      if (!clockRunning) {
        clockRunning = true
        clockStartedAt = now
      }
      break
    }
    case "pause": {
      if (clockRunning && clockStartedAt != null) {
        clockElapsedMs += Math.max(0, now - clockStartedAt)
      }
      clockRunning = false
      clockStartedAt = null
      status = "paused"
      break
    }
    case "end": {
      if (clockRunning && clockStartedAt != null) {
        clockElapsedMs += Math.max(0, now - clockStartedAt)
      }
      clockRunning = false
      clockStartedAt = null
      status = "ended"
      break
    }
    case "reset_clock": {
      clockRunning = false
      clockStartedAt = null
      clockElapsedMs = 0
      status = "draft"
      break
    }
  }

  getDb()
    .prepare(
      `UPDATE exercises
       SET status = ?, clock_running = ?, clock_started_at = ?, clock_elapsed_ms = ?, updated_at = ?
       WHERE id = ?`,
    )
    .run(status, clockRunning ? 1 : 0, clockStartedAt, clockElapsedMs, now, id)
  return getExerciseRecord(id)!
}

export function getExerciseControlCalderaApiKey(exerciseId: string): string | null {
  const row = getDb()
    .prepare("SELECT control_caldera_api_key_enc FROM exercises WHERE id = ?")
    .get(exerciseId) as { control_caldera_api_key_enc: string | null } | undefined
  if (!row?.control_caldera_api_key_enc) return null
  try {
    return decryptSettingsValueAtRest(row.control_caldera_api_key_enc, appSecret()) || null
  } catch {
    return null
  }
}

export function updateExerciseSettings(
  id: string,
  patch: {
    name?: string
    description?: string
    scenarioId?: string | null
    startingScore?: number
    checkIntervalSeconds?: number
    redOpsMode?: ExerciseRedOpsMode
    controlRangeId?: string | null
    controlCalderaUrl?: string | null
    controlCalderaApiKey?: string | null
    controlCalderaTransport?: ExerciseCalderaTransport
    controlCalderaVmProxmoxId?: number | null
  },
): ExerciseRecord {
  const current = getExerciseRecord(id)
  if (!current) throw new Error("Exercise not found.")
  const name = patch.name !== undefined ? patch.name.trim() : current.name
  if (!name) throw new Error("Exercise name is required.")
  const description = patch.description !== undefined ? patch.description.trim() : current.description
  const scenarioId = patch.scenarioId !== undefined ? patch.scenarioId : current.scenarioId
  const scenarioChanged = patch.scenarioId !== undefined && patch.scenarioId !== current.scenarioId
  if (scenarioChanged && current.status === "running") {
    throw new Error("Pause the exercise before changing or detaching the active scenario.")
  }
  if (patch.scenarioId) usableScenarioYaml(patch.scenarioId)
  const startingScore =
    patch.startingScore !== undefined
      ? Math.max(10, Math.min(10000, Math.round(patch.startingScore)))
      : current.startingScore
  const checkIntervalSeconds =
    patch.checkIntervalSeconds !== undefined
      ? Math.max(15, Math.min(3600, Math.round(patch.checkIntervalSeconds)))
      : current.checkIntervalSeconds
  const controlRangeId =
    patch.controlRangeId !== undefined ? patch.controlRangeId?.trim() || null : current.controlRangeId
  // The saved URL, key, and VM belong to the previous range. Another range must
  // not inherit them: Caldera actions would go to the old server.
  const controlRangeChanged =
    (controlRangeId ?? "").toUpperCase() !== (current.controlRangeId ?? "").trim().toUpperCase()
  const row = getDb()
    .prepare("SELECT control_caldera_api_key_enc FROM exercises WHERE id = ?")
    .get(id) as { control_caldera_api_key_enc: string | null }
  let apiKeyEnc = controlRangeChanged ? null : row.control_caldera_api_key_enc
  if (patch.controlCalderaApiKey !== undefined) {
    apiKeyEnc =
      patch.controlCalderaApiKey && patch.controlCalderaApiKey.trim()
        ? encryptSettingsValueAtRest(patch.controlCalderaApiKey.trim(), appSecret())
        : null
  }
  const redOpsMode: ExerciseRedOpsMode =
    patch.redOpsMode !== undefined && isExerciseRedOpsMode(patch.redOpsMode)
      ? patch.redOpsMode
      : current.redOpsMode
  const controlCalderaUrl =
    patch.controlCalderaUrl !== undefined
      ? patch.controlCalderaUrl?.trim() || null
      : controlRangeChanged
        ? null
        : current.controlCalderaUrl
  const controlCalderaTransport =
    patch.controlCalderaTransport !== undefined && isExerciseCalderaTransport(patch.controlCalderaTransport)
      ? patch.controlCalderaTransport
      : current.controlCalderaTransport
  const controlCalderaVmProxmoxId =
    patch.controlCalderaVmProxmoxId !== undefined
      ? patch.controlCalderaVmProxmoxId
      : controlRangeChanged
        ? null
        : current.controlCalderaVmProxmoxId
  getDb()
    .prepare(
      `UPDATE exercises
       SET name = ?, description = ?, scenario_id = ?, starting_score = ?, check_interval_s = ?,
           red_ops_mode = ?, control_range_id = ?, control_caldera_url = ?, control_caldera_api_key_enc = ?,
           control_caldera_transport = ?, control_caldera_vm_proxmox_id = ?, updated_at = ?
       WHERE id = ?`,
    )
    .run(
      name,
      description,
      scenarioId,
      startingScore,
      checkIntervalSeconds,
      redOpsMode,
      controlRangeId,
      controlCalderaUrl,
      apiKeyEnc,
      controlCalderaTransport,
      controlCalderaVmProxmoxId,
      Date.now(),
      id,
    )
  return getExerciseRecord(id)!
}

// ── Slots (1..N Blue Teams) ───────────────────────────────────────────────────

export function listExerciseSlots(exerciseId: string): ExerciseSlot[] {
  const rows = getDb()
    .prepare("SELECT * FROM exercise_slots WHERE exercise_id = ? ORDER BY created_at ASC, name ASC")
    .all(exerciseId) as SlotRow[]
  return rows.map(asSlot)
}

export function getExerciseSlot(slotId: string): ExerciseSlot | null {
  const row = getDb().prepare("SELECT * FROM exercise_slots WHERE id = ?").get(slotId) as SlotRow | undefined
  return row ? asSlot(row) : null
}

export function getExerciseSlotByRangeId(rangeId: string): ExerciseSlot | null {
  const id = rangeId.trim()
  if (!id) return null
  const row = getDb().prepare("SELECT * FROM exercise_slots WHERE range_id = ?").get(id) as SlotRow | undefined
  return row ? asSlot(row) : null
}

/** Server-only: read decrypted Caldera API key for a slot. Never send to browser. */
export function getExerciseSlotCalderaApiKey(slotId: string): string {
  const row = getDb()
    .prepare("SELECT caldera_api_key_enc FROM exercise_slots WHERE id = ?")
    .get(slotId) as { caldera_api_key_enc: string | null } | undefined
  if (!row?.caldera_api_key_enc) return ""
  try {
    return decryptSettingsValueAtRest(row.caldera_api_key_enc, appSecret()).trim()
  } catch {
    return ""
  }
}

export function createExerciseSlot(input: {
  exerciseId: string
  name: string
  rangeId: string
  rangeNumber?: number | null
  blueprintId?: string
  hotcloneSourceId?: string | null
  hotcloneJobId?: string | null
  cleanSnapshotName?: string
  calderaUrl?: string | null
  calderaApiKey?: string | null
  calderaTransport?: ExerciseCalderaTransport
  calderaVmProxmoxId?: number | null
  status?: ExerciseSlotStatus
}): ExerciseSlot {
  if (!getExerciseRecord(input.exerciseId)) throw new Error("Exercise not found.")
  const name = input.name.trim()
  const rangeId = input.rangeId.trim()
  if (!name) throw new Error("Team / slot name is required.")
  if (!rangeId) throw new Error("Range id is required.")
  if (getExerciseSlotByRangeId(rangeId)) throw new Error("That range already belongs to an exercise slot.")

  const now = Date.now()
  const id = `exsl_${randomUUID()}`
  const apiKeyEnc =
    input.calderaApiKey && input.calderaApiKey.trim()
      ? encryptSettingsValueAtRest(input.calderaApiKey.trim(), appSecret())
      : null
  const transport: ExerciseCalderaTransport =
    input.calderaTransport && isExerciseCalderaTransport(input.calderaTransport)
      ? input.calderaTransport
      : "guest_agent"
  const status: ExerciseSlotStatus =
    input.status && isExerciseSlotStatus(input.status) ? input.status : "not_deployed"

  const insert = () => {
    getDb()
      .prepare(
        `INSERT INTO exercise_slots (
           id, exercise_id, name, range_id, range_number, blueprint_id,
           hotclone_source_id, hotclone_job_id, clean_snapshot_name,
           caldera_url, caldera_api_key_enc, caldera_transport, caldera_vm_proxmox_id,
           status, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.exerciseId,
        name,
        rangeId,
        input.rangeNumber ?? null,
        (input.blueprintId || "ryokubaka-ludus-source-meow/training-range").trim(),
        input.hotcloneSourceId?.trim() || null,
        input.hotcloneJobId?.trim() || null,
        (input.cleanSnapshotName || "exercise_clean_snapshot").trim(),
        input.calderaUrl?.trim() || null,
        apiKeyEnc,
        transport,
        input.calderaVmProxmoxId ?? null,
        status,
        now,
        now,
      )

    // Keep legacy exercises.range_id populated with the first slot if blank.
    getDb()
      .prepare("UPDATE exercises SET range_id = COALESCE(NULLIF(range_id, ''), ?), updated_at = ? WHERE id = ?")
      .run(rangeId, now, input.exerciseId)
  }
  getDb().transaction(insert)()

  return getExerciseSlot(id)!
}

export function updateExerciseSlot(
  slotId: string,
  patch: {
    name?: string
    rangeNumber?: number | null
    blueprintId?: string
    hotcloneSourceId?: string | null
    hotcloneJobId?: string | null
    cleanSnapshotName?: string
    calderaUrl?: string | null
    calderaApiKey?: string | null
    calderaTransport?: ExerciseCalderaTransport
    calderaVmProxmoxId?: number | null
    testingEnabled?: boolean
    testingCheckedAt?: number | null
    cleanSnapshotAt?: number | null
    status?: ExerciseSlotStatus
    lastError?: string | null
  },
): ExerciseSlot {
  const existing = getExerciseSlot(slotId)
  if (!existing) throw new Error("Slot not found.")
  const db = getDb()
  const row = db.prepare("SELECT caldera_api_key_enc FROM exercise_slots WHERE id = ?").get(slotId) as {
    caldera_api_key_enc: string | null
  }
  let apiKeyEnc = row.caldera_api_key_enc
  if (patch.calderaApiKey !== undefined) {
    apiKeyEnc =
      patch.calderaApiKey && patch.calderaApiKey.trim()
        ? encryptSettingsValueAtRest(patch.calderaApiKey.trim(), appSecret())
        : null
  }
  db.prepare(
    `UPDATE exercise_slots SET
       name = ?,
       range_number = ?,
       blueprint_id = ?,
       hotclone_source_id = ?,
       hotclone_job_id = ?,
       clean_snapshot_name = ?,
       caldera_url = ?,
       caldera_api_key_enc = ?,
       caldera_transport = ?,
       caldera_vm_proxmox_id = ?,
       testing_enabled = ?,
       testing_checked_at = ?,
       clean_snapshot_at = ?,
       status = ?,
       last_error = ?,
       updated_at = ?
     WHERE id = ?`,
  ).run(
    patch.name !== undefined ? patch.name.trim() || existing.name : existing.name,
    patch.rangeNumber !== undefined ? patch.rangeNumber : existing.rangeNumber,
    patch.blueprintId !== undefined ? patch.blueprintId.trim() || existing.blueprintId : existing.blueprintId,
    patch.hotcloneSourceId !== undefined ? patch.hotcloneSourceId?.trim() || null : existing.hotcloneSourceId,
    patch.hotcloneJobId !== undefined ? patch.hotcloneJobId?.trim() || null : existing.hotcloneJobId,
    patch.cleanSnapshotName !== undefined
      ? patch.cleanSnapshotName.trim() || existing.cleanSnapshotName
      : existing.cleanSnapshotName,
    patch.calderaUrl !== undefined ? patch.calderaUrl?.trim() || null : existing.calderaUrl,
    apiKeyEnc,
    patch.calderaTransport !== undefined && isExerciseCalderaTransport(patch.calderaTransport)
      ? patch.calderaTransport
      : existing.calderaTransport,
    patch.calderaVmProxmoxId !== undefined ? patch.calderaVmProxmoxId : existing.calderaVmProxmoxId,
    patch.testingEnabled !== undefined ? (patch.testingEnabled ? 1 : 0) : existing.testingEnabled ? 1 : 0,
    patch.testingCheckedAt !== undefined ? patch.testingCheckedAt : existing.testingCheckedAt,
    patch.cleanSnapshotAt !== undefined ? patch.cleanSnapshotAt : existing.cleanSnapshotAt,
    patch.status !== undefined && isExerciseSlotStatus(patch.status) ? patch.status : existing.status,
    patch.lastError !== undefined ? patch.lastError : existing.lastError,
    Date.now(),
    slotId,
  )
  return getExerciseSlot(slotId)!
}

export function deleteExerciseSlot(slotId: string): boolean {
  const db = getDb()
  return db.transaction(() => {
    db.prepare("DELETE FROM exercise_members WHERE slot_id = ? AND cell != 'blue'").run(slotId)
    return db.prepare("DELETE FROM exercise_slots WHERE id = ?").run(slotId).changes > 0
  })()
}

// ── Members ───────────────────────────────────────────────────────────────────

export function listExerciseMembers(exerciseId: string): ExerciseMember[] {
  const rows = getDb()
    .prepare("SELECT * FROM exercise_members WHERE exercise_id = ? ORDER BY cell, username")
    .all(exerciseId) as MemberRow[]
  return rows.map(asMember).filter((row): row is ExerciseMember => row !== null)
}

export function getExerciseMember(exerciseId: string, username: string): ExerciseMember | null {
  const row = getDb()
    .prepare("SELECT * FROM exercise_members WHERE exercise_id = ? AND username = ?")
    .get(exerciseId, normalizeExerciseUsername(username)) as MemberRow | undefined
  return row ? asMember(row) : null
}

export function getExerciseMemberCell(exerciseId: string, username: string): ExerciseCell | null {
  return getExerciseMember(exerciseId, username)?.cell ?? null
}

export function listExerciseMembershipsForUser(username: string): ExerciseMember[] {
  const rows = getDb()
    .prepare("SELECT * FROM exercise_members WHERE username = ?")
    .all(normalizeExerciseUsername(username)) as MemberRow[]
  return rows.map(asMember).filter((row): row is ExerciseMember => row !== null)
}

export function setExerciseMember(
  exerciseId: string,
  username: string,
  cell: ExerciseCell,
  slotId?: string | null,
): ExerciseMember {
  const name = normalizeExerciseUsername(username)
  if (!name) throw new Error("Username is required.")
  if (!getExerciseRecord(exerciseId)) throw new Error("Exercise not found.")
  let resolvedSlotId: string | null = slotId?.trim() || null
  if (cell === "blue") {
    if (resolvedSlotId) {
      const slot = getExerciseSlot(resolvedSlotId)
      if (!slot || slot.exerciseId !== exerciseId) {
        throw new Error("Assigned blue-team slot does not belong to this exercise.")
      }
    } else {
      const slots = listExerciseSlots(exerciseId)
      if (slots.length === 1) {
        resolvedSlotId = slots[0]!.id
      } else if (slots.length > 1) {
        throw new Error("Choose a blue-team slot for this blue user.")
      }
    }
  } else {
    // Red, white, and control span all slots by default unless explicitly scoped.
    if (resolvedSlotId) {
      const slot = getExerciseSlot(resolvedSlotId)
      if (!slot || slot.exerciseId !== exerciseId) {
        throw new Error("Selected slot does not belong to this exercise.")
      }
    }
  }
  getDb()
    .prepare(
      `INSERT INTO exercise_members (exercise_id, username, cell, slot_id) VALUES (?, ?, ?, ?)
       ON CONFLICT(exercise_id, username) DO UPDATE SET cell = excluded.cell, slot_id = excluded.slot_id`,
    )
    .run(exerciseId, name, cell, resolvedSlotId)
  return { exerciseId, username: name, cell, slotId: resolvedSlotId }
}

export function removeExerciseMember(exerciseId: string, username: string): void {
  getDb()
    .prepare("DELETE FROM exercise_members WHERE exercise_id = ? AND username = ?")
    .run(exerciseId, normalizeExerciseUsername(username))
}

// ── VMs ───────────────────────────────────────────────────────────────────────

/** VMs that exist on Ludus now. VMs marked removed are left out. */
export function listExerciseVms(exerciseId: string, slotId?: string): ExerciseVm[] {
  const rows = slotId
    ? (getDb()
        .prepare(
          "SELECT * FROM exercise_vms WHERE exercise_id = ? AND slot_id = ? AND removed_at IS NULL ORDER BY zone, name",
        )
        .all(exerciseId, slotId) as VmRow[])
    : (getDb()
        .prepare("SELECT * FROM exercise_vms WHERE exercise_id = ? AND removed_at IS NULL ORDER BY slot_id, zone, name")
        .all(exerciseId) as VmRow[])
  return rows.map(asVm).filter((row): row is ExerciseVm => row !== null)
}

/** Every VM the exercise has had, including deleted ones. For names in reports and effect history only. */
export function listExerciseVmHistory(exerciseId: string): ExerciseVm[] {
  const rows = getDb()
    .prepare("SELECT * FROM exercise_vms WHERE exercise_id = ? ORDER BY slot_id, zone, name")
    .all(exerciseId) as VmRow[]
  return rows.map(asVm).filter((row): row is ExerciseVm => row !== null)
}

/** VMIDs an admin took out of this slot by hand. An automatic sync must not add them back. */
export function listUnmappedExerciseVms(slotId: string): Array<{ proxmoxId: number; name: string }> {
  const rows = getDb()
    .prepare(
      "SELECT proxmox_id, name FROM exercise_vms WHERE slot_id = ? AND removed_at IS NOT NULL AND removed_reason = 'unmapped'",
    )
    .all(slotId) as Array<{ proxmox_id: number; name: string }>
  return rows.map((row) => ({ proxmoxId: row.proxmox_id, name: row.name }))
}

export function getExerciseVmByProxmoxId(proxmoxId: number): ExerciseVm | null {
  const row = getDb()
    .prepare("SELECT * FROM exercise_vms WHERE proxmox_id = ? AND removed_at IS NULL")
    .get(proxmoxId) as VmRow | undefined
  return row ? asVm(row) : null
}

export function getExerciseVmByName(rangeId: string, name: string): ExerciseVm | null {
  const row = getDb()
    .prepare("SELECT * FROM exercise_vms WHERE range_id = ? AND lower(name) = ? AND removed_at IS NULL")
    .get(rangeId.trim(), name.trim().toLowerCase()) as VmRow | undefined
  return row ? asVm(row) : null
}

export function upsertExerciseVm(input: {
  exerciseId: string
  slotId?: string
  proxmoxId: number
  ludusId?: number | null
  name: string
  ip?: string | null
  vlan?: number | null
  os?: ExerciseVmOs
  zone?: ExerciseVmZone
  roleTag?: string | null
  cell: ExerciseVmCell
  /**
   * Set by authoritative Ludus range syncs: allows reclaiming a Proxmox VMID
   * that Proxmox recycled after an older range was deleted (different rangeId
   * and VM name, or an already-ended exercise).
   */
  allowReclaimRecycledVm?: boolean
}): ExerciseVm {
  const exercise = getExerciseRecord(input.exerciseId)
  if (!exercise) throw new Error("Exercise not found.")
  let slot: ExerciseSlot | null = input.slotId ? getExerciseSlot(input.slotId) : null
  if (!slot) {
    const slots = listExerciseSlots(exercise.id)
    if (slots.length === 1) slot = slots[0]!
    else throw new Error("Slot id is required to map a VM.")
  }
  if (slot.exerciseId !== exercise.id) throw new Error("Slot does not belong to this exercise.")

  const name = input.name.trim()
  if (!name) throw new Error("VM name is required.")
  if (!Number.isInteger(input.proxmoxId) || input.proxmoxId <= 0) {
    throw new Error("Proxmox VM id is required.")
  }

  // A removed VM only keeps its VMID for reports. Proxmox may hand that VMID to another VM.
  getDb()
    .prepare("DELETE FROM exercise_vms WHERE proxmox_id = ? AND slot_id != ? AND removed_at IS NOT NULL")
    .run(input.proxmoxId, slot.id)

  // Enforce unique proxmox_id across active exercises/slots, while reclaiming stale
  // rows when Proxmox recycles a VMID after a previous range is deleted.
  const conflict = getExerciseVmByProxmoxId(input.proxmoxId)
  if (conflict && (conflict.exerciseId !== exercise.id || conflict.slotId !== slot.id)) {
    const conflictExercise = getExerciseRecord(conflict.exerciseId)
    const isEnded = conflictExercise?.status === "ended"
    const isRecycledFromDeletedRange =
      conflict.rangeId.trim().toUpperCase() !== slot.rangeId.trim().toUpperCase() &&
      conflict.name.trim().toLowerCase() !== name.toLowerCase()
    if (input.allowReclaimRecycledVm && (isEnded || isRecycledFromDeletedRange)) {
      getDb()
        .prepare("DELETE FROM exercise_vms WHERE slot_id = ? AND proxmox_id = ?")
        .run(conflict.slotId, conflict.proxmoxId)
    } else {
      throw new Error(`Proxmox VM ${input.proxmoxId} is already mapped in another exercise slot.`)
    }
  }

  const os: ExerciseVmOs = input.os && isExerciseVmOs(input.os) ? input.os : "unknown"
  const zone: ExerciseVmZone =
    input.zone && isExerciseVmZone(input.zone) ? input.zone : input.cell === "red" ? "red" : "it"

  getDb()
    .prepare(
      `INSERT INTO exercise_vms
         (exercise_id, slot_id, range_id, proxmox_id, ludus_id, name, ip, vlan, os, zone, role_tag, cell)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(slot_id, proxmox_id) DO UPDATE SET
         ludus_id = excluded.ludus_id,
         name = excluded.name,
         ip = excluded.ip,
         vlan = excluded.vlan,
         os = excluded.os,
         zone = excluded.zone,
         role_tag = excluded.role_tag,
         cell = excluded.cell,
         removed_at = NULL,
         removed_reason = NULL`,
    )
    .run(
      exercise.id,
      slot.id,
      slot.rangeId,
      input.proxmoxId,
      input.ludusId ?? null,
      name,
      input.ip?.trim() || null,
      input.vlan ?? null,
      os,
      zone,
      input.roleTag?.trim() || null,
      input.cell,
    )

  return getExerciseVmByProxmoxId(input.proxmoxId)!
}

/** `unmapped`: an admin took the VM out of the exercise. `gone`: the VM no longer exists on Ludus. */
export function removeExerciseVm(
  exerciseId: string,
  proxmoxId: number,
  reason: "unmapped" | "gone" = "unmapped",
): void {
  getDb()
    .prepare(
      "UPDATE exercise_vms SET removed_at = ?, removed_reason = ? WHERE exercise_id = ? AND proxmox_id = ? AND removed_at IS NULL",
    )
    .run(Date.now(), reason, exerciseId, proxmoxId)
}

// ── Effects ───────────────────────────────────────────────────────────────────

export function getCatalogForExercise(exerciseId: string): readonly ExerciseCatalogItem[] {
  const exercise = getExerciseRecord(exerciseId)
  if (exercise?.scenarioId) {
    const row = getDb()
      .prepare("SELECT yaml_content FROM exercise_scenarios WHERE id = ? AND status != 'archived'")
      .get(exercise.scenarioId) as { yaml_content: string } | undefined
    if (row) {
      try {
        const parsed = parseScenarioYaml(row.yaml_content)
        if (parsed.effects.length > 0) return parsed.effects
      } catch {
        // fall back to built-in catalog
      }
    }
  }
  return []
}

function mergeCheckParams(
  base: ExerciseCheckSpec | undefined,
  params: Record<string, string> | undefined,
): ExerciseCheckSpec | null {
  if (!base) return null
  const out: ExerciseCheckSpec = { ...base }
  if (!params) return out
  if (params.username) out.username = params.username
  if (params.serviceName) out.serviceName = params.serviceName
  if (params.filePath) out.filePath = params.filePath
  if (params.taskName) out.taskName = params.taskName
  if (params.modbusHost) out.modbusHost = params.modbusHost
  if (params.modbusRegister && Number.isFinite(Number(params.modbusRegister))) {
    out.modbusRegister = Math.round(Number(params.modbusRegister))
  }
  if (params.expectedBaselineValue && Number.isFinite(Number(params.expectedBaselineValue))) {
    out.expectedBaselineValue = Math.round(Number(params.expectedBaselineValue))
  }
  return out
}

export function listExerciseEffects(exerciseId: string, slotId?: string): ExerciseEffect[] {
  const rows = slotId
    ? (getDb()
        .prepare("SELECT * FROM exercise_effects WHERE exercise_id = ? AND slot_id = ? ORDER BY chosen_at DESC")
        .all(exerciseId, slotId) as EffectRow[])
    : (getDb()
        .prepare("SELECT * FROM exercise_effects WHERE exercise_id = ? ORDER BY chosen_at DESC")
        .all(exerciseId) as EffectRow[])
  return rows.map(asEffect).filter((row): row is ExerciseEffect => row !== null)
}

export function getExerciseEffect(id: string): ExerciseEffect | null {
  const row = getDb().prepare("SELECT * FROM exercise_effects WHERE id = ?").get(id) as EffectRow | undefined
  return row ? asEffect(row) : null
}

export function chooseExerciseEffect(input: {
  exerciseId: string
  slotId?: string | null
  catalogId: string
  label?: string
  mitreTactic?: string | null
  mitreTechnique?: string | null
  chosenBy: string
  targetProxmoxId?: number | null
  params?: Record<string, string> | null
  checkSpec?: ExerciseCheckSpec | null
  calderaOperationId?: string | null
  calderaLinkId?: string | null
  calderaAdversaryId?: string | null
  calderaAbilityId?: string | null
  calderaAgentPaw?: string | null
  pointsPenalty?: number
  pointsRecovery?: number
}): ExerciseEffect {
  if (!getExerciseRecord(input.exerciseId)) throw new Error("Exercise not found.")
  const scenarioCatalog = getCatalogForExercise(input.exerciseId)
  const item = exerciseCatalogItem(input.catalogId, scenarioCatalog)
  const isCalderaCustom =
    input.catalogId.startsWith("caldera:") || !!input.calderaLinkId || !!input.calderaAbilityId || !!input.calderaAdversaryId
  const isManualCustom = input.catalogId.startsWith("manual:")
  if (!item && !isCalderaCustom && !isManualCustom) throw new Error("Unknown effect.")

  let resolvedSlotId: string | null = input.slotId?.trim() || null
  if (input.targetProxmoxId != null) {
    const vm = getExerciseVmByProxmoxId(input.targetProxmoxId)
    if (!vm || vm.exerciseId !== input.exerciseId) throw new Error("Target VM is not in this exercise.")
    if (vm.cell !== "blue") throw new Error("Red effects target blue-team VMs.")
    if (resolvedSlotId && vm.slotId !== resolvedSlotId) {
      throw new Error("Target VM does not belong to the chosen blue-team slot.")
    }
    resolvedSlotId = vm.slotId
  } else if (!resolvedSlotId) {
    const slots = listExerciseSlots(input.exerciseId)
    if (slots.length === 1) resolvedSlotId = slots[0]!.id
  }

  if (resolvedSlotId) {
    const slot = getExerciseSlot(resolvedSlotId)
    if (!slot || slot.exerciseId !== input.exerciseId) throw new Error("Slot not found in this exercise.")
  }

  const mergedParams = {
    ...(item?.defaultParams ?? {}),
    ...(input.params ?? {}),
  }
  const hasParams = Object.keys(mergedParams).length > 0
  const checkSpec = input.checkSpec ?? mergeCheckParams(item?.check, hasParams ? mergedParams : undefined)

  const effect: ExerciseEffect = {
    id: `exfx_${randomUUID()}`,
    exerciseId: input.exerciseId,
    slotId: resolvedSlotId,
    catalogId: item?.id || input.catalogId.trim(),
    label: (input.label || item?.label || input.catalogId).trim(),
    mitreTactic: input.mitreTactic ?? item?.mitreTactic ?? null,
    mitreTechnique: input.mitreTechnique ?? item?.mitreTechnique ?? null,
    targetProxmoxId: input.targetProxmoxId ?? null,
    params: hasParams ? mergedParams : null,
    checkSpec,
    calderaOperationId: input.calderaOperationId ?? null,
    calderaLinkId: input.calderaLinkId ?? null,
    calderaAdversaryId: input.calderaAdversaryId ?? item?.calderaAdversaryId ?? null,
    calderaAbilityId: input.calderaAbilityId ?? item?.calderaAbilityId ?? null,
    calderaAgentPaw: input.calderaAgentPaw ?? null,
    pointsPenalty: input.pointsPenalty ?? item?.pointsPenalty ?? 10,
    pointsRecovery: input.pointsRecovery ?? item?.pointsRecovery ?? 5,
    chosenBy: normalizeExerciseUsername(input.chosenBy),
    chosenAt: Date.now(),
    status: "pending",
    decidedBy: null,
    decidedAt: null,
    sentBy: null,
    sentAt: null,
    killedBy: null,
    killedAt: null,
    errorMessage: null,
  }

  getDb()
    .prepare(
      `INSERT INTO exercise_effects (
         id, exercise_id, slot_id, catalog_id, label, mitre_tactic, mitre_technique,
         target_proxmox_id, params_json, check_spec_json,
         caldera_operation_id, caldera_link_id, caldera_adversary_id, caldera_ability_id, caldera_agent_paw,
         points_penalty, points_recovery, chosen_by, chosen_at, status
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      effect.id,
      effect.exerciseId,
      effect.slotId,
      effect.catalogId,
      effect.label,
      effect.mitreTactic,
      effect.mitreTechnique,
      effect.targetProxmoxId,
      effect.params ? JSON.stringify(effect.params) : null,
      effect.checkSpec ? JSON.stringify(effect.checkSpec) : null,
      effect.calderaOperationId,
      effect.calderaLinkId,
      effect.calderaAdversaryId,
      effect.calderaAbilityId,
      effect.calderaAgentPaw,
      effect.pointsPenalty,
      effect.pointsRecovery,
      effect.chosenBy,
      effect.chosenAt,
      effect.status,
    )
  return effect
}

export function decideExerciseEffect(input: {
  effectId: string
  decidedBy: string
  decision: "approve" | "reject"
}): ExerciseEffect {
  const effect = getExerciseEffect(input.effectId)
  if (!effect) throw new Error("Effect not found.")
  if (effect.status !== "pending") throw new Error("That effect is no longer pending.")
  const status: ExerciseEffectStatus = input.decision === "approve" ? "approved" : "rejected"
  const decidedAt = Date.now()
  const decidedBy = normalizeExerciseUsername(input.decidedBy)
  getDb()
    .prepare(
      "UPDATE exercise_effects SET status = ?, decided_by = ?, decided_at = ? WHERE id = ? AND status = 'pending'",
    )
    .run(status, decidedBy, decidedAt, effect.id)
  const updated = getExerciseEffect(effect.id)
  if (!updated || updated.status !== status) throw new Error("That effect is no longer pending.")
  return updated
}

export function markExerciseEffectFailed(effectId: string, errorMessage: string): ExerciseEffect {
  getDb()
    .prepare("UPDATE exercise_effects SET status = 'failed', error_message = ? WHERE id = ?")
    .run(errorMessage.slice(0, 500), effectId)
  return getExerciseEffect(effectId)!
}

/**
 * Kill an effect. Pending or approved effects become `killed`. An effect that
 * already landed stays `sent` (keeping its score, checks, and AAR history) and
 * only records the kill note.
 */
export function killExerciseEffect(effectId: string, decidedBy: string, reason?: string): ExerciseEffect {
  const effect = getExerciseEffect(effectId)
  if (!effect) throw new Error("Effect not found.")
  const actor = normalizeExerciseUsername(decidedBy)
  const now = Date.now()
  if (effect.status === "sent") {
    getDb()
      .prepare("UPDATE exercise_effects SET killed_by = ?, killed_at = ?, error_message = ? WHERE id = ?")
      .run(actor, now, reason?.slice(0, 500) ?? "Killed by white cell.", effectId)
    return getExerciseEffect(effectId)!
  }
  getDb()
    .prepare(
      "UPDATE exercise_effects SET status = 'killed', decided_by = COALESCE(decided_by, ?), decided_at = COALESCE(decided_at, ?), killed_by = ?, killed_at = ?, error_message = ? WHERE id = ?",
    )
    .run(actor, now, actor, now, reason?.slice(0, 500) ?? "Killed by white cell.", effectId)
  return getExerciseEffect(effectId)!
}

/**
 * Transition an approved effect to `sent` and seed its initial grading record.
 * Pending and rejected effects are strictly refused.
 */
export function sendExerciseEffect(
  effectId: string,
  meta?: { sentBy?: string | null; calderaOperationId?: string | null; calderaLinkId?: string | null; note?: string },
): ExerciseEffect {
  // A sent effect always has its grade row.
  return getDb().transaction(() => markExerciseEffectSent(effectId, meta))()
}

function markExerciseEffectSent(
  effectId: string,
  meta?: { sentBy?: string | null; calderaOperationId?: string | null; calderaLinkId?: string | null; note?: string },
): ExerciseEffect {
  const effect = getExerciseEffect(effectId)
  if (!effect) throw new Error("Effect not found.")
  if (!canSendEffect(effect.status)) {
    throw new Error("An unapproved effect cannot be sent.")
  }
  const sentAt = Date.now()
  const sentBy = meta?.sentBy ? normalizeExerciseUsername(meta.sentBy) : null
  getDb()
    .prepare(
      `UPDATE exercise_effects
       SET status = 'sent',
           sent_by = COALESCE(?, sent_by),
           sent_at = ?,
           caldera_operation_id = COALESCE(?, caldera_operation_id),
           caldera_link_id = COALESCE(?, caldera_link_id),
           error_message = NULL
       WHERE id = ? AND status = 'approved'`,
    )
    .run(sentBy, sentAt, meta?.calderaOperationId ?? null, meta?.calderaLinkId ?? null, effect.id)
  const sent = getExerciseEffect(effect.id)
  if (!sent || sent.status !== "sent") throw new Error("An unapproved effect cannot be sent.")
  const existing = getExerciseGradeForEffect(effect.id)
  if (!existing) {
    recordExerciseGrade({
      exerciseId: sent.exerciseId,
      slotId: sent.slotId,
      effectId: sent.id,
      status: "in_effect",
      recordedBy: sent.decidedBy || "system",
      source: "manual",
      note: meta?.note || "Recorded when the approved effect was sent.",
    })
  }
  return sent
}

export function approveAndSendExerciseEffect(effectId: string, decidedBy: string): ExerciseEffect {
  decideExerciseEffect({ effectId, decidedBy, decision: "approve" })
  return sendExerciseEffect(effectId)
}

// ── Grades & Check Runs ───────────────────────────────────────────────────────

export function listExerciseGrades(exerciseId: string, slotId?: string): ExerciseGrade[] {
  const rows = slotId
    ? (getDb()
        .prepare("SELECT * FROM exercise_grades WHERE exercise_id = ? AND slot_id = ? ORDER BY recorded_at DESC")
        .all(exerciseId, slotId) as GradeRow[])
    : (getDb()
        .prepare("SELECT * FROM exercise_grades WHERE exercise_id = ? ORDER BY recorded_at DESC")
        .all(exerciseId) as GradeRow[])
  return rows.map(asGrade).filter((row): row is ExerciseGrade => row !== null)
}

export function getExerciseGradeForEffect(effectId: string): ExerciseGrade | null {
  const row = getDb()
    .prepare("SELECT * FROM exercise_grades WHERE effect_id = ?")
    .get(effectId) as GradeRow | undefined
  return row ? asGrade(row) : null
}

export function recordExerciseGrade(input: {
  exerciseId: string
  slotId?: string | null
  effectId: string
  status: ExerciseGradeStatus
  recordedBy: string
  source?: "auto" | "manual"
  output?: string | null
  note?: string | null
}): ExerciseGrade {
  const effect = getExerciseEffect(input.effectId)
  if (!effect || effect.exerciseId !== input.exerciseId) throw new Error("Effect not found.")
  if (effect.status !== "sent") throw new Error("Grading starts after an approved effect is sent.")

  const existing = getExerciseGradeForEffect(input.effectId)
  const now = Date.now()
  const recordedBy = normalizeExerciseUsername(input.recordedBy)
  const source = input.source === "auto" ? "auto" : "manual"
  const note = input.note?.trim() || null
  const output = input.output?.slice(0, 1000) || null
  const slotId = input.slotId ?? effect.slotId

  const firstInEffectAt =
    existing?.firstInEffectAt ?? (input.status === "in_effect" ? now : effect.sentAt ?? now)
  const blockedAt =
    input.status === "blocked" ? (existing?.blockedAt ?? now) : null

  if (existing) {
    getDb()
      .prepare(
        `UPDATE exercise_grades
         SET status = ?, slot_id = COALESCE(?, slot_id), first_in_effect_at = ?, blocked_at = ?,
             last_checked_at = ?, last_check_source = ?, last_output = COALESCE(?, last_output),
             recorded_by = ?, recorded_at = ?, note = COALESCE(?, note)
         WHERE id = ?`,
      )
      .run(
        input.status,
        slotId,
        firstInEffectAt,
        blockedAt,
        now,
        source,
        output,
        recordedBy,
        now,
        note,
        existing.id,
      )
    return getExerciseGradeForEffect(input.effectId)!
  }

  const gradeId = `exgr_${randomUUID()}`
  getDb()
    .prepare(
      `INSERT INTO exercise_grades (
         id, exercise_id, slot_id, effect_id, status,
         first_in_effect_at, blocked_at, last_checked_at, last_check_source, last_output,
         recorded_by, recorded_at, note
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      gradeId,
      input.exerciseId,
      slotId,
      input.effectId,
      input.status,
      firstInEffectAt,
      blockedAt,
      now,
      source,
      output,
      recordedBy,
      now,
      note,
    )
  return getExerciseGradeForEffect(input.effectId)!
}

export function insertExerciseCheckRun(input: {
  exerciseId: string
  slotId: string
  effectId: string
  targetProxmoxId: number | null
  status: ExerciseCheckRunStatus
  exitCode: number | null
  outputSnippet: string | null
  durationMs: number
  source: "auto" | "manual"
}): ExerciseCheckRun {
  const id = `exck_${randomUUID()}`
  const checkedAt = Date.now()
  getDb()
    .prepare(
      `INSERT INTO exercise_check_runs (
         id, exercise_id, slot_id, effect_id, target_proxmox_id,
         checked_at, status, exit_code, output_snippet, duration_ms, source
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      id,
      input.exerciseId,
      input.slotId,
      input.effectId,
      input.targetProxmoxId,
      checkedAt,
      input.status,
      input.exitCode,
      input.outputSnippet?.slice(0, 1000) ?? null,
      Math.max(0, Math.round(input.durationMs)),
      input.source,
    )
  return {
    id,
    exerciseId: input.exerciseId,
    slotId: input.slotId,
    effectId: input.effectId,
    targetProxmoxId: input.targetProxmoxId,
    checkedAt,
    status: input.status,
    exitCode: input.exitCode,
    outputSnippet: input.outputSnippet?.slice(0, 1000) ?? null,
    durationMs: Math.max(0, Math.round(input.durationMs)),
    source: input.source,
  }
}

export function listExerciseCheckRuns(exerciseId: string, limit = 100): ExerciseCheckRun[] {
  const rows = getDb()
    .prepare("SELECT * FROM exercise_check_runs WHERE exercise_id = ? ORDER BY checked_at DESC LIMIT ?")
    .all(exerciseId, Math.max(1, Math.min(500, limit))) as CheckRunRow[]
  return rows.map(asCheckRun)
}

// ── Injects ───────────────────────────────────────────────────────────────────

export function listExerciseInjects(exerciseId: string): ExerciseInject[] {
  const rows = getDb()
    .prepare("SELECT * FROM exercise_injects WHERE exercise_id = ? ORDER BY COALESCE(offset_minutes, 999999) ASC, created_at ASC")
    .all(exerciseId) as InjectRow[]
  return rows.map(asInject)
}

export function createExerciseInject(input: {
  exerciseId: string
  slotId?: string | null
  title: string
  body: string
  audience: ExerciseInjectAudience
  offsetMinutes?: number | null
  createdBy: string
  deliverImmediately?: boolean
}): ExerciseInject {
  if (!getExerciseRecord(input.exerciseId)) throw new Error("Exercise not found.")
  const title = input.title.trim()
  const body = input.body.trim()
  if (!title) throw new Error("Inject title is required.")
  if (!body) throw new Error("Inject body is required.")
  if (input.slotId) {
    const slot = getExerciseSlot(input.slotId)
    if (!slot || slot.exerciseId !== input.exerciseId) throw new Error("Slot not found in this exercise.")
  }
  const now = Date.now()
  const id = `exin_${randomUUID()}`
  const by = normalizeExerciseUsername(input.createdBy)
  const delivered = !!input.deliverImmediately
  getDb()
    .prepare(
      `INSERT INTO exercise_injects (
         id, exercise_id, slot_id, title, body, audience, offset_minutes,
         status, delivered_at, delivered_by, created_by, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      id,
      input.exerciseId,
      input.slotId ?? null,
      title,
      body,
      input.audience,
      input.offsetMinutes ?? null,
      delivered ? "delivered" : "scheduled",
      delivered ? now : null,
      delivered ? by : null,
      by,
      now,
    )
  const row = getDb().prepare("SELECT * FROM exercise_injects WHERE id = ?").get(id) as InjectRow
  return asInject(row)
}

export function updateExerciseInjectStatus(
  exerciseId: string,
  injectId: string,
  action: "deliver" | "cancel" | "acknowledge" | "rescind_ack",
  username: string,
  observedAck?: Pick<ExerciseInject, "acknowledgedBy" | "acknowledgedAt">,
): ExerciseInject {
  const row = getDb().prepare("SELECT * FROM exercise_injects WHERE id = ?").get(injectId) as InjectRow | undefined
  if (!row || row.exercise_id !== exerciseId) throw new Error("Inject not found.")
  const now = Date.now()
  const by = normalizeExerciseUsername(username)
  if (action === "deliver") {
    getDb()
      .prepare(`UPDATE exercise_injects SET status = 'delivered', delivered_at = ?, delivered_by = ?,
                acknowledged_by = NULL, acknowledged_at = NULL WHERE id = ? AND status != 'delivered'`)
      .run(now, by, injectId)
  } else if (action === "cancel") {
    getDb().prepare("UPDATE exercise_injects SET status = 'cancelled' WHERE id = ?").run(injectId)
  } else if (action === "acknowledge") {
    if (row.status !== "delivered") throw new Error("Only delivered injects can be acknowledged.")
    getDb()
      .prepare(`UPDATE exercise_injects SET acknowledged_by = ?, acknowledged_at = ?
                WHERE id = ? AND status = 'delivered' AND acknowledged_at IS NULL`)
      .run(by, now, injectId)
  } else if (action === "rescind_ack") {
    // Clear only the acknowledgement the caller was authorized to rescind.
    const ack = observedAck ?? asInject(row)
    const result = getDb()
      .prepare(`UPDATE exercise_injects SET acknowledged_by = NULL, acknowledged_at = NULL
                WHERE id = ? AND status = 'delivered' AND acknowledged_by = ? AND acknowledged_at = ?`)
      .run(injectId, ack.acknowledgedBy, ack.acknowledgedAt)
    if (!result.changes) throw new Error("Only a current acknowledgement on a delivered inject can be rescinded.")
  }
  const updated = getDb().prepare("SELECT * FROM exercise_injects WHERE id = ?").get(injectId) as InjectRow
  return asInject(updated)
}

// ── Separated Candidate Alerts (never feed red ground truth) ──────────────────

export function listExerciseCandidateAlerts(exerciseId: string, slotId?: string, limit = 100): ExerciseCandidateAlert[] {
  const rows = slotId
    ? (getDb()
        .prepare(
          "SELECT * FROM exercise_candidate_alerts WHERE exercise_id = ? AND slot_id = ? ORDER BY observed_at DESC LIMIT ?",
        )
        .all(exerciseId, slotId, Math.max(1, Math.min(500, limit))) as AlertRow[])
    : (getDb()
        .prepare("SELECT * FROM exercise_candidate_alerts WHERE exercise_id = ? ORDER BY observed_at DESC LIMIT ?")
        .all(exerciseId, Math.max(1, Math.min(500, limit))) as AlertRow[])
  return rows.map(asAlert)
}

export function insertExerciseCandidateAlert(input: {
  exerciseId: string
  slotId: string
  source: string
  severity?: "low" | "medium" | "high" | "critical"
  title: string
  host?: string | null
  details?: Record<string, unknown> | null
  observedAt?: number
}): ExerciseCandidateAlert {
  const slot = getExerciseSlot(input.slotId)
  if (!slot || slot.exerciseId !== input.exerciseId) throw new Error("Slot not found in this exercise.")
  const title = input.title.trim()
  if (!title) throw new Error("Alert title is required.")
  const now = Date.now()
  const id = `exal_${randomUUID()}`
  const severity = input.severity ?? "medium"
  getDb()
    .prepare(
      `INSERT INTO exercise_candidate_alerts
         (id, exercise_id, slot_id, source, severity, title, host, details_json, observed_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      id,
      input.exerciseId,
      input.slotId,
      input.source.trim() || "manual",
      severity,
      title,
      input.host?.trim() || null,
      input.details ? JSON.stringify(input.details) : null,
      input.observedAt ?? now,
      now,
    )
  const row = getDb().prepare("SELECT * FROM exercise_candidate_alerts WHERE id = ?").get(id) as AlertRow
  return asAlert(row)
}

// ── Blue Off-Limit Actions / ROE Violation Review Queue ───────────────────────

type RoeViolationRow = {
  id: string
  exercise_id: string
  slot_id: string | null
  rule_id: string
  label: string
  severity: string
  source: string
  actor_username: string | null
  target_host: string | null
  details: string
  points_penalty: number
  status: string
  playbook_branch_id: string | null
  playbook_branch_applied: number
  branch_inject_id: string | null
  created_by: string
  created_at: number
  reviewed_by: string | null
  reviewed_at: number | null
  review_note: string | null
}

function asRoeViolation(row: RoeViolationRow): ExerciseRoeViolation {
  const sev = row.severity === "critical" || row.severity === "medium" ? row.severity : "high"
  const status: ExerciseRoeViolationStatus =
    row.status === "confirmed" || row.status === "dismissed" ? row.status : "pending_review"
  return {
    id: row.id,
    exerciseId: row.exercise_id,
    slotId: row.slot_id,
    ruleId: row.rule_id,
    label: row.label,
    severity: sev,
    source: row.source === "auto" ? "auto" : "manual",
    actorUsername: row.actor_username,
    targetHost: row.target_host,
    details: row.details,
    pointsPenalty: row.points_penalty,
    status,
    playbookBranchId: row.playbook_branch_id,
    playbookBranchApplied: row.playbook_branch_applied === 1,
    branchInjectId: row.branch_inject_id,
    createdBy: row.created_by,
    createdAt: row.created_at,
    reviewedBy: row.reviewed_by,
    reviewedAt: row.reviewed_at,
    reviewNote: row.review_note,
  }
}

export function listExerciseRoeViolations(
  exerciseId: string,
  slotId?: string,
  limit: number | null = 150,
): ExerciseRoeViolation[] {
  if (limit === null) {
    const rows = slotId
      ? (getDb()
          .prepare(
            "SELECT * FROM exercise_roe_violations WHERE exercise_id = ? AND slot_id = ? ORDER BY created_at DESC",
          )
          .all(exerciseId, slotId) as RoeViolationRow[])
      : (getDb()
          .prepare("SELECT * FROM exercise_roe_violations WHERE exercise_id = ? ORDER BY created_at DESC")
          .all(exerciseId) as RoeViolationRow[])
    return rows.map(asRoeViolation)
  }
  const capped = Math.max(1, Math.min(500, limit))
  const rows = slotId
    ? (getDb()
        .prepare(
          "SELECT * FROM exercise_roe_violations WHERE exercise_id = ? AND slot_id = ? ORDER BY created_at DESC LIMIT ?",
        )
        .all(exerciseId, slotId, capped) as RoeViolationRow[])
    : (getDb()
        .prepare("SELECT * FROM exercise_roe_violations WHERE exercise_id = ? ORDER BY created_at DESC LIMIT ?")
        .all(exerciseId, capped) as RoeViolationRow[])
  return rows.map(asRoeViolation)
}

export function getExerciseRoeViolation(violationId: string): ExerciseRoeViolation | null {
  const row = getDb()
    .prepare("SELECT * FROM exercise_roe_violations WHERE id = ?")
    .get(violationId) as RoeViolationRow | undefined
  return row ? asRoeViolation(row) : null
}

/**
 * Raise a Blue off-limit action / ROE violation into White Cell's review queue.
 * When `dedupeWindowMs` is supplied (for automated LUX guard hooks), an existing
 * pending violation matching `(exerciseId, slotId, ruleId, actorUsername)` within
 * the window is returned instead of inserting duplicate noise.
 */
export function raiseExerciseRoeViolation(input: {
  exerciseId: string
  slotId?: string | null
  ruleId: string
  label?: string
  severity?: "medium" | "high" | "critical"
  source?: "auto" | "manual"
  actorUsername?: string | null
  targetHost?: string | null
  details?: string
  pointsPenalty?: number
  createdBy: string
  dedupeWindowMs?: number
}): ExerciseRoeViolation {
  const ex = getExerciseRecord(input.exerciseId)
  if (!ex) throw new Error("Exercise not found.")
  const slotId = input.slotId?.trim() || null
  if (slotId) {
    const slot = getExerciseSlot(slotId)
    if (!slot || slot.exerciseId !== input.exerciseId) {
      throw new Error("Slot not found in this exercise.")
    }
  }
  const rule = getExerciseRoeRule(input.ruleId)
  const ruleId = (rule?.id || input.ruleId || "custom_roe_violation").trim().slice(0, 64)
  const label = (input.label?.trim() || rule?.label || "Off-limit action").slice(0, 180)
  const severity = input.severity ?? rule?.severity ?? "high"
  const pointsPenalty = Math.max(
    0,
    Math.min(500, Math.round(input.pointsPenalty ?? rule?.defaultPenalty ?? 15)),
  )
  const actorUsername = input.actorUsername ? normalizeExerciseUsername(input.actorUsername) : null
  const targetHost = input.targetHost?.trim().slice(0, 120) || null
  const details = (input.details?.trim() || rule?.description || "").slice(0, 1000)
  const source = input.source === "auto" ? "auto" : "manual"
  const createdBy = normalizeExerciseUsername(input.createdBy) || "system"
  const now = Date.now()

  if (input.dedupeWindowMs && input.dedupeWindowMs > 0) {
    const cutoff = now - input.dedupeWindowMs
    const existing = getDb()
      .prepare(
        `SELECT * FROM exercise_roe_violations
         WHERE exercise_id = ?
           AND COALESCE(slot_id, '') = COALESCE(?, '')
           AND rule_id = ?
           AND COALESCE(actor_username, '') = COALESCE(?, '')
           AND status = 'pending_review'
           AND created_at >= ?
         ORDER BY created_at DESC LIMIT 1`,
      )
      .get(input.exerciseId, slotId, ruleId, actorUsername, cutoff) as RoeViolationRow | undefined
    if (existing) return asRoeViolation(existing)
  }

  const id = `exroe_${randomUUID()}`
  getDb()
    .prepare(
      `INSERT INTO exercise_roe_violations (
         id, exercise_id, slot_id, rule_id, label, severity, source,
         actor_username, target_host, details, points_penalty, status,
         playbook_branch_id, playbook_branch_applied, branch_inject_id,
         created_by, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending_review', ?, 0, NULL, ?, ?)`,
    )
    .run(
      id,
      input.exerciseId,
      slotId,
      ruleId,
      label,
      severity,
      source,
      actorUsername,
      targetHost,
      details,
      pointsPenalty,
      rule?.playbookBranch?.id ?? null,
      createdBy,
      now,
    )
  const row = getDb().prepare("SELECT * FROM exercise_roe_violations WHERE id = ?").get(id) as RoeViolationRow
  return asRoeViolation(row)
}

export function reviewExerciseRoeViolation(input: {
  exerciseId: string
  violationId: string
  decision: "confirm" | "dismiss"
  reviewedBy: string
  pointsPenalty?: number
  reviewNote?: string | null
  queueBranchNotification?: boolean
}): { violation: ExerciseRoeViolation; branchInject: ExerciseInject | null } {
  const existing = getExerciseRoeViolation(input.violationId)
  if (!existing || existing.exerciseId !== input.exerciseId) {
    throw new Error("ROE violation not found.")
  }
  const now = Date.now()
  const reviewer = normalizeExerciseUsername(input.reviewedBy) || "white"
  const penalty =
    input.pointsPenalty != null && Number.isFinite(input.pointsPenalty)
      ? Math.max(0, Math.min(500, Math.round(input.pointsPenalty)))
      : existing.pointsPenalty
  const status: ExerciseRoeViolationStatus = input.decision === "confirm" ? "confirmed" : "dismissed"
  const note = input.reviewNote?.trim().slice(0, 600) || null

  let branchInject: ExerciseInject | null = null
  let branchApplied = existing.playbookBranchApplied
  let branchInjectId = existing.branchInjectId

  if (status === "confirmed" && input.queueBranchNotification && !existing.branchInjectId) {
    const rule = getExerciseRoeRule(existing.ruleId)
    if (rule?.playbookBranch) {
      branchInject = createExerciseInject({
        exerciseId: input.exerciseId,
        slotId: existing.slotId,
        title: rule.playbookBranch.notificationTitle,
        body: rule.playbookBranch.notificationBody,
        audience: "blue",
        offsetMinutes: 0,
        createdBy: reviewer,
        deliverImmediately: false,
      })
      branchApplied = true
      branchInjectId = branchInject.id
    }
  }

  getDb()
    .prepare(
      `UPDATE exercise_roe_violations
       SET status = ?, points_penalty = ?, reviewed_by = ?, reviewed_at = ?, review_note = ?,
           playbook_branch_applied = ?, branch_inject_id = ?
       WHERE id = ?`,
    )
    .run(status, penalty, reviewer, now, note, branchApplied ? 1 : 0, branchInjectId, existing.id)

  const updated = getExerciseRoeViolation(existing.id)!
  return { violation: updated, branchInject }
}
