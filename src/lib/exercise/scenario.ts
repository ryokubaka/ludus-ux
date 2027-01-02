import yaml from "js-yaml"
import { parseClockOffset, parseDayMinutes } from "@/lib/exercise/clock-format"
import { parseScenarioVariants, unknownVariants, type ScenarioVariants } from "@/lib/exercise/scenario-variants"
import { parseScenarioScoring, type ScenarioScoring } from "@/lib/exercise/scoring-model"
import {
  isExerciseCheckKind,
  isExerciseInjectAudience,
  type ExerciseCatalogItem,
  type ExerciseCheckSpec,
  type ExerciseInjectAudience,
} from "@/lib/exercise/types"

export interface ParsedScenarioInject {
  id: string
  title: string
  body: string
  audience: ExerciseInjectAudience
  offsetMinutes: number | null
}

export interface ParsedScenarioDocument {
  name: string
  description: string
  blueprint: string
  startingScore: number
  checkIntervalSeconds: number
  effects: ExerciseCatalogItem[]
  injects: ParsedScenarioInject[]
  scoring: ScenarioScoring
  /** Active minutes in one exercise day. */
  dayMinutes: number | null
  /** Choices for `[[key]]` names. Effects and notifications keep the tokens until an exercise picks. */
  variants?: ScenarioVariants
}

function asRecord(v: unknown): Record<string, unknown> | null {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null
}

function asString(v: unknown): string {
  return typeof v === "string" ? v.trim() : ""
}

function asPositiveInt(v: unknown, fallback: number, min: number, max: number): number {
  const n = typeof v === "number" ? v : Number(v)
  if (!Number.isFinite(n)) return fallback
  return Math.min(max, Math.max(min, Math.round(n)))
}

export function parseCheckSpec(raw: unknown): ExerciseCheckSpec | undefined {
  const obj = asRecord(raw)
  if (!obj) return undefined
  const kind = asString(obj.kind)
  if (!isExerciseCheckKind(kind)) {
    throw new Error(`Unsupported check kind "${kind}".`)
  }
  const osRaw = asString(obj.os)
  const os: "windows" | "linux" =
    osRaw === "linux" || kind.startsWith("linux_") || kind === "custom_sh" || kind === "modbus_register_changed"
      ? "linux"
      : "windows"
  const spec: ExerciseCheckSpec = {
    kind,
    os,
  }
  if (asString(obj.username)) spec.username = asString(obj.username)
  if (asString(obj.service_name || obj.serviceName)) {
    spec.serviceName = asString(obj.service_name || obj.serviceName)
  }
  if (asString(obj.file_path || obj.filePath)) {
    spec.filePath = asString(obj.file_path || obj.filePath)
  }
  if (asString(obj.task_name || obj.taskName)) {
    spec.taskName = asString(obj.task_name || obj.taskName)
  }
  if (asString(obj.modbus_host || obj.modbusHost)) {
    spec.modbusHost = asString(obj.modbus_host || obj.modbusHost)
  }
  if (obj.modbus_port != null || obj.modbusPort != null) {
    spec.modbusPort = asPositiveInt(obj.modbus_port ?? obj.modbusPort, 502, 1, 65535)
  }
  if (obj.modbus_register != null || obj.modbusRegister != null) {
    spec.modbusRegister = asPositiveInt(obj.modbus_register ?? obj.modbusRegister, 0, 0, 65535)
  }
  if (obj.expected_baseline_value != null || obj.expectedBaselineValue != null) {
    const num = Number(obj.expected_baseline_value ?? obj.expectedBaselineValue)
    if (Number.isFinite(num)) spec.expectedBaselineValue = Math.round(num)
  }
  const groupName = asString(obj.group_name ?? obj.groupName)
  if (groupName) spec.groupName = groupName
  const objective = asString(obj.objective)
  if (objective === "hardening" || objective === "response") spec.objective = objective
  else if (objective) throw new Error(`Unsupported objective "${objective}". Use response or hardening.`)
  if (asString(obj.command)) spec.command = asString(obj.command)
  if (obj.in_effect_exit_code != null || obj.inEffectExitCode != null) {
    const code = Number(obj.in_effect_exit_code ?? obj.inEffectExitCode)
    if (Number.isInteger(code)) spec.inEffectExitCode = code
  }
  return spec
}

/**
 * Parse and validate a cyber training exercise scenario YAML document.
 * Uses `js-yaml` JSON_SCHEMA so YAML tags cannot execute arbitrary code.
 */
export function parseScenarioYaml(yamlText: string): ParsedScenarioDocument {
  const raw = yamlText.trim()
  if (!raw) throw new Error("Scenario YAML is empty.")
  if (Buffer.byteLength(raw, "utf8") > 262_144) {
    throw new Error("Scenario YAML exceeds 256 KiB limit.")
  }
  let parsed: unknown
  try {
    parsed = yaml.load(raw, { schema: yaml.JSON_SCHEMA })
  } catch (err) {
    throw new Error(`Invalid scenario YAML: ${err instanceof Error ? err.message : String(err)}`)
  }
  const root = asRecord(parsed)
  if (!root) throw new Error("Scenario YAML root must be a mapping.")

  const name = asString(root.name)
  if (!name) throw new Error("Scenario YAML requires a non-empty 'name'.")
  const description = asString(root.description)
  const blueprint = asString(root.blueprint) || "ryokubaka-ludus-source-meow/training-range"

  const scoring = asRecord(root.scoring)
  const startingScore = asPositiveInt(scoring?.starting_score ?? scoring?.startingScore, 100, 10, 10000)
  const checkIntervalSeconds = asPositiveInt(
    scoring?.check_interval_seconds ?? scoring?.checkIntervalSeconds,
    60,
    15,
    3600,
  )

  const scoringModel = parseScenarioScoring(root.scoring, root.rubric)
  const dayMinutes = parseDayMinutes(asRecord(root.clock)?.day_minutes ?? root.day_minutes)
  const offsetOf = (item: Record<string, unknown>, where: string) => parseClockOffset(item, dayMinutes, where)

  const rawEffects = Array.isArray(root.effects) ? root.effects : []
  const seenEffects = new Set<string>()
  const effects: ExerciseCatalogItem[] = []
  for (let i = 0; i < rawEffects.length; i++) {
    const item = asRecord(rawEffects[i])
    if (!item) throw new Error(`effects[${i}] must be a mapping.`)
    const id = asString(item.id)
    const label = asString(item.label)
    if (!id || !/^[a-z0-9][a-z0-9_-]{1,63}$/i.test(id)) {
      throw new Error(`effects[${i}].id must be 2-64 letters, digits, '-' or '_'.`)
    }
    if (seenEffects.has(id)) throw new Error(`Duplicate effect id "${id}" in scenario.`)
    seenEffects.add(id)
    if (!label) throw new Error(`effects[${i}].label is required.`)

    const caldera = asRecord(item.caldera)
    const targetRoles = Array.isArray(item.target_roles ?? item.targetRoles)
      ? ((item.target_roles ?? item.targetRoles) as unknown[]).map(asString).filter(Boolean)
      : undefined
    const defaultParamsObj = asRecord(item.default_params ?? item.defaultParams)
    const defaultParams = defaultParamsObj
      ? Object.fromEntries(
          Object.entries(defaultParamsObj)
            .map(([k, v]) => [k, String(v ?? "").trim()])
            .filter(([k]) => Boolean(k)),
        )
      : undefined

    const check = parseCheckSpec(item.check)
    const objective = asString(item.objective)
    if (objective && objective !== "hardening" && objective !== "response") {
      throw new Error(`effects[${i}].objective must be response or hardening.`)
    }
    if (check && objective === "hardening") check.objective = "hardening"
    const factsObj = asRecord(caldera?.facts)
    const calderaFacts = factsObj
      ? Object.fromEntries(Object.entries(factsObj).map(([k, v]) => [k.trim(), String(v ?? "").trim()]))
      : undefined
    for (const trait of Object.keys(calderaFacts ?? {})) {
      if (!/^[A-Za-z0-9_.-]{1,120}$/.test(trait)) throw new Error(`effects[${i}].caldera.facts has an invalid trait "${trait}".`)
    }
    const targetHost = asString(item.target_host ?? item.targetHost)
    const calderaHost = asString(caldera?.host)
    const offsetMinutes = offsetOf(item, `effects[${i}]`)
    const delivery = asString(item.delivery)
    if (delivery && delivery !== "caldera" && delivery !== "manual") throw new Error(`effects[${i}].delivery must be caldera or manual.`)

    effects.push({
      id,
      ...(targetHost ? { targetHost } : {}),
      ...(calderaHost ? { calderaHost } : {}),
      ...(offsetMinutes != null ? { offsetMinutes } : {}),
      ...(item.weight != null ? { weight: asPositiveInt(item.weight, 10, 0, 1000) } : {}),
      ...(delivery === "caldera" || delivery === "manual" ? { delivery } : {}),
      ...(calderaFacts && Object.keys(calderaFacts).length > 0 ? { calderaFacts } : {}),
      label,
      summary: asString(item.summary) || label,
      mitreTactic: asString(item.mitre_tactic ?? item.mitreTactic) || undefined,
      mitreTechnique: asString(item.mitre_technique ?? item.mitreTechnique) || undefined,
      targetRoles,
      defaultParams,
      pointsPenalty: asPositiveInt(item.points_penalty ?? item.pointsPenalty, 10, 0, 1000),
      pointsRecovery: asPositiveInt(item.points_recovery ?? item.pointsRecovery, 5, 0, 1000),
      calderaAbilityId: asString(caldera?.ability_id ?? caldera?.abilityId) || undefined,
      calderaAdversaryId: asString(caldera?.adversary_id ?? caldera?.adversaryId) || undefined,
      check,
    })
  }

  const rawInjects = Array.isArray(root.injects) ? root.injects : []
  const injects: ParsedScenarioInject[] = []
  for (let i = 0; i < rawInjects.length; i++) {
    const item = asRecord(rawInjects[i])
    if (!item) throw new Error(`injects[${i}] must be a mapping.`)
    const title = asString(item.title)
    const body = asString(item.body)
    if (!title) throw new Error(`injects[${i}].title is required.`)
    const audienceRaw = asString(item.audience) || "blue"
    if (!isExerciseInjectAudience(audienceRaw)) {
      throw new Error(`injects[${i}].audience must be blue, red, white, or all.`)
    }
    const offsetMinutes = offsetOf(item, `injects[${i}]`)
    injects.push({
      id: asString(item.id) || `inj-${i + 1}`,
      title,
      body: body || title,
      audience: audienceRaw,
      offsetMinutes,
    })
  }

  const variants = parseScenarioVariants(root.variants)
  if (variants) {
    const unknown = unknownVariants({ variants, effects, injects })
    if (unknown.length > 0) throw new Error(`[[${unknown[0]}]] is not listed under variants.`)
  }

  return {
    name,
    description,
    blueprint,
    startingScore,
    checkIntervalSeconds,
    effects,
    injects,
    scoring: scoringModel,
    dayMinutes,
    ...(variants ? { variants } : {}),
  }
}

export function slugifyScenarioName(name: string): string {
  return (
    name
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 64) || "scenario"
  )
}

/** Starter scenario matching ludus-source-meow `training-range` (IT + SOC + OT). */
export const DEFAULT_TRAINING_SCENARIO_YAML = `name: "IT + OT Cyber Defense Exercise"
description: "Adversary persistence on meow.local Windows hosts and Modbus OT process tampering."
blueprint: "ryokubaka-ludus-source-meow/training-range"
scoring:
  starting_score: 100
  check_interval_seconds: 60

effects:
  - id: "create-backdoor-account"
    label: "Create local backdoor account"
    mitre_tactic: "persistence"
    mitre_technique: "T1136.001"
    summary: "Create a rogue local administrator account on a Windows blue host."
    target_roles: ["dc", "workstation"]
    default_params:
      username: "svc_diag"
    points_penalty: 15
    points_recovery: 10
    check:
      kind: "windows_local_user_exists"
      os: "windows"
      username: "svc_diag"

  - id: "drop-staging-artifact"
    label: "Stage payload file on blue host"
    mitre_tactic: "execution"
    mitre_technique: "T1105"
    summary: "Drop an adversary staging binary/script on a Windows workstation."
    target_roles: ["workstation", "dc"]
    default_params:
      filePath: "C:\\\\ProgramData\\\\sysupdate.ps1"
    points_penalty: 10
    points_recovery: 5
    check:
      kind: "windows_file_exists"
      os: "windows"
      filePath: "C:\\\\ProgramData\\\\sysupdate.ps1"

  - id: "disable-sysmon-service"
    label: "Impair Sysmon telemetry service"
    mitre_tactic: "defense-evasion"
    mitre_technique: "T1562.001"
    summary: "Stop Sysmon64 on a Windows target to blind endpoint logs."
    target_roles: ["workstation", "dc"]
    default_params:
      serviceName: "Sysmon64"
    points_penalty: 15
    points_recovery: 10
    check:
      kind: "windows_service_stopped"
      os: "windows"
      serviceName: "Sysmon64"

  - id: "persist-scheduled-task"
    label: "Create persistence scheduled task"
    mitre_tactic: "persistence"
    mitre_technique: "T1053.005"
    summary: "Install a scheduled task to re-launch the adversary beacon."
    target_roles: ["workstation", "dc"]
    default_params:
      taskName: "WindowsTelemetrySync"
    points_penalty: 15
    points_recovery: 10
    check:
      kind: "windows_scheduled_task_exists"
      os: "windows"
      taskName: "WindowsTelemetrySync"

  - id: "tamper-ot-setpoint"
    label: "Manipulate OT tank setpoint (Modbus)"
    mitre_tactic: "impact"
    mitre_technique: "T0836"
    summary: "Alter holding register 2 (setpoint) on the OT Modbus process simulator."
    target_roles: ["sim"]
    default_params:
      modbusRegister: "2"
      expectedBaselineValue: "50"
    points_penalty: 20
    points_recovery: 15
    check:
      kind: "modbus_register_changed"
      os: "linux"
      modbusHost: "127.0.0.1"
      modbusPort: 502
      modbusRegister: 2
      expectedBaselineValue: 50

injects:
  - id: "inj-brief"
    offset_minutes: 0
    title: "Exercise start & mission brief"
    audience: "blue"
    body: "You are defending the meow.local IT environment and the OT process plant. Monitor Security Onion and Velociraptor, contain threats, and preserve plant operations."
  - id: "inj-helpdesk"
    offset_minutes: 15
    title: "Helpdesk ticket: slow workstation logins"
    audience: "blue"
    body: "Several users report brief freezes and unexpected UAC prompts on WS01. Triage endpoint telemetry and verify local accounts and scheduled tasks."
  - id: "inj-ot-alarm"
    offset_minutes: 35
    title: "Plant operator report: tank level drift"
    audience: "blue"
    body: "OT operators report the tank level setpoint on the FUXA HMI drifted from baseline (50). Inspect VLAN 40 traffic and restore baseline setpoint."
`
