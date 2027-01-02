import yaml from "js-yaml"
import { buildGuestAgentCheckCommand } from "@/lib/exercise/checks"
import { offsetToYaml } from "@/lib/exercise/clock-format"
import { scoringToYaml, type ScenarioScoring } from "@/lib/exercise/scoring-model"
import { parseScenarioYaml } from "@/lib/exercise/scenario"
import { fillCheckVariants, pickVariants, type ScenarioVariants } from "@/lib/exercise/scenario-variants"
import type {
  ExerciseCatalogItem,
  ExerciseCheckKind,
  ExerciseCheckSpec,
  ExerciseInjectAudience,
} from "@/lib/exercise/types"

/**
 * Browser-safe model behind the visual scenario builder. YAML stays the stored
 * and exported format. The builder edits a `ScenarioDraft` and converts both ways.
 */

export const DEFAULT_SCENARIO_BLUEPRINT = "ryokubaka-ludus-source-meow/training-range"

export const SCENARIO_TARGET_ROLES = [
  "dc",
  "workstation",
  "analyst",
  "velociraptor",
  "hmi",
  "plc",
  "sim",
  "target",
] as const

/** Same limits `parseScenarioYaml` clamps to. */
export const SCENARIO_LIMITS = {
  startingScore: { min: 10, max: 10000 },
  checkIntervalSeconds: { min: 15, max: 3600 },
  points: { min: 0, max: 1000 },
  offsetMinutes: { min: 0, max: 10080 },
  modbusValue: { min: 0, max: 65535 },
  yamlBytes: 262_144,
} as const

export type ScenarioCheckParamKey = "username" | "serviceName" | "filePath" | "taskName"

export interface ScenarioEffectDraft {
  id: string
  label: string
  summary: string
  mitreTactic: string
  mitreTechnique: string
  targetRoles: string[]
  pointsPenalty: number
  pointsRecovery: number
  /** Empty when the effect has no automated check and is graded by hand. */
  checkKind: ExerciseCheckKind | ""
  checkOs: "windows" | "linux"
  /** Which value the check looks for. Empty for Modbus, custom scripts, and no check. */
  checkParamKey: ScenarioCheckParamKey | ""
  checkParamValue: string
  checkModbusRegister: number
  checkModbusBaseline: number
  checkModbusHost: string
  checkModbusPort: number
  /** Script for `custom_powershell` and `custom_sh`. */
  checkCommand: string
  /** Null keeps the grader default (0 means the effect is still active). */
  checkInEffectExitCode: number | null
  calderaAbilityId: string
  calderaAdversaryId: string
  /** `default_params` the check fields above do not cover, kept so a load and save loses nothing. */
  extraParams: Record<string, string>
  targetHost?: string
  calderaHost?: string
  calderaFacts?: Record<string, string>
  checkGroupName?: string
  checkObjective?: ExerciseCheckSpec["objective"]
  offsetMinutes?: number | null
  weight?: number | null
  delivery?: ExerciseCatalogItem["delivery"]
}

export interface ScenarioNotificationDraft {
  id: string
  title: string
  body: string
  audience: ExerciseInjectAudience
  /** Minutes after the exercise clock starts. Null means it is sent by hand. */
  offsetMinutes: number | null
}

export interface ScenarioDraft {
  name: string
  description: string
  blueprint: string
  startingScore: number
  checkIntervalSeconds: number
  effects: ScenarioEffectDraft[]
  notifications: ScenarioNotificationDraft[]
  scoring?: ScenarioScoring
  dayMinutes?: number | null
  /** Per-run names, edited in YAML and kept here. */
  variants?: ScenarioVariants
}

export interface ScenarioCheckKindInfo {
  kind: ExerciseCheckKind
  label: string
  os: "windows" | "linux"
  paramKey: ScenarioCheckParamKey | ""
  paramLabel: string
  placeholder: string
}

export const SCENARIO_CHECK_KINDS: readonly ScenarioCheckKindInfo[] = [
  { kind: "windows_local_user_exists", label: "Windows: local account exists", os: "windows", paramKey: "username", paramLabel: "Username", placeholder: "svc_diag" },
  { kind: "windows_service_stopped", label: "Windows: service is stopped", os: "windows", paramKey: "serviceName", paramLabel: "Service name", placeholder: "Sysmon64" },
  { kind: "windows_file_exists", label: "Windows: file exists", os: "windows", paramKey: "filePath", paramLabel: "File path", placeholder: "C:\\ProgramData\\sysupdate.ps1" },
  { kind: "windows_scheduled_task_exists", label: "Windows: scheduled task exists", os: "windows", paramKey: "taskName", paramLabel: "Scheduled task name", placeholder: "WindowsTelemetrySync" },
  { kind: "windows_adcs_esc1", label: "Windows: vulnerable AD CS template (ESC1)", os: "windows", paramKey: "", paramLabel: "", placeholder: "" },
  { kind: "linux_user_exists", label: "Linux: local account exists", os: "linux", paramKey: "username", paramLabel: "Username", placeholder: "svc_diag" },
  { kind: "linux_service_stopped", label: "Linux: service is stopped", os: "linux", paramKey: "serviceName", paramLabel: "Service name", placeholder: "cron" },
  { kind: "linux_file_exists", label: "Linux: file exists", os: "linux", paramKey: "filePath", paramLabel: "File path", placeholder: "/tmp/sysupdate.sh" },
  { kind: "modbus_register_changed", label: "OT: Modbus register changed", os: "linux", paramKey: "", paramLabel: "Holding register", placeholder: "" },
  { kind: "custom_powershell", label: "Custom PowerShell script", os: "windows", paramKey: "", paramLabel: "PowerShell script", placeholder: "if (Test-Path 'C:\\flag.txt') { exit 0 } else { exit 1 }" },
  { kind: "custom_sh", label: "Custom shell script", os: "linux", paramKey: "", paramLabel: "Shell script", placeholder: "test -e /tmp/flag && exit 0 || exit 1" },
]

export function scenarioCheckKindInfo(kind: ExerciseCheckKind | ""): ScenarioCheckKindInfo | null {
  return SCENARIO_CHECK_KINDS.find((item) => item.kind === kind) ?? null
}

export function isCustomScriptCheck(kind: ExerciseCheckKind | ""): boolean {
  return kind === "custom_powershell" || kind === "custom_sh"
}

export type ScenarioCatalogCategory = "windows" | "linux" | "ot"

export function scenarioCatalogCategory(item: ExerciseCatalogItem): ScenarioCatalogCategory {
  // ATT&CK for ICS technique ids start with T0.
  if (item.check?.kind === "modbus_register_changed" || item.mitreTechnique?.startsWith("T0")) return "ot"
  return item.check?.os === "linux" ? "linux" : "windows"
}

/** Return `base` when it is free, otherwise `base-2`, `base-3`, and so on. */
export function uniqueScenarioId(base: string, existingIds: ReadonlySet<string> = new Set()): string {
  const slug =
    base
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, "-")
      .replace(/^[-_]+|[-_]+$/g, "")
      .slice(0, 64)
  const root = slug.length >= 2 ? slug : "effect"
  if (!existingIds.has(root)) return root
  for (let n = 2; ; n++) {
    const suffix = `-${n}`
    const candidate = `${root.slice(0, 64 - suffix.length)}${suffix}`
    if (!existingIds.has(candidate)) return candidate
  }
}

export function createEmptyScenarioDraft(blueprint?: string): ScenarioDraft {
  return {
    name: "",
    description: "",
    blueprint: blueprint?.trim() || DEFAULT_SCENARIO_BLUEPRINT,
    startingScore: 100,
    checkIntervalSeconds: 60,
    effects: [],
    notifications: [],
  }
}

const MODBUS_PARAM_KEYS = ["modbusHost", "modbusRegister", "expectedBaselineValue"] as const

/** `default_params` keys written from the check fields instead of `extraParams`. */
function checkOwnedParamKeys(kind: ExerciseCheckKind | ""): readonly string[] {
  if (kind === "modbus_register_changed") return MODBUS_PARAM_KEYS
  const key = scenarioCheckKindInfo(kind)?.paramKey
  return key ? [key] : []
}

function firstFiniteInt(values: Array<string | number | undefined>, fallback: number): number {
  for (const value of values) {
    if (value === undefined || value === "") continue
    const n = Number(value)
    if (Number.isFinite(n)) return Math.round(n)
  }
  return fallback
}

function itemToEffectDraft(item: ExerciseCatalogItem, id: string): ScenarioEffectDraft {
  const check = item.check
  const kind = check?.kind ?? ""
  const paramKey = scenarioCheckKindInfo(kind)?.paramKey ?? ""
  // When an effect is queued, `default_params` override the check, so they hold the value in force.
  const params = item.defaultParams ?? {}
  const owned = checkOwnedParamKeys(kind)
  return {
    id,
    label: item.label,
    summary: item.summary,
    mitreTactic: item.mitreTactic ?? "",
    mitreTechnique: item.mitreTechnique ?? "",
    targetRoles: [...(item.targetRoles ?? [])],
    pointsPenalty: item.pointsPenalty,
    pointsRecovery: item.pointsRecovery,
    checkKind: kind,
    checkOs: check?.os ?? "windows",
    checkParamKey: paramKey,
    checkParamValue: paramKey ? params[paramKey] || check?.[paramKey] || "" : "",
    checkModbusRegister: firstFiniteInt([params.modbusRegister, check?.modbusRegister], 2),
    checkModbusBaseline: firstFiniteInt([params.expectedBaselineValue, check?.expectedBaselineValue], 50),
    checkModbusHost: params.modbusHost || check?.modbusHost || "127.0.0.1",
    checkModbusPort: check?.modbusPort ?? 502,
    checkCommand: check?.command ?? "",
    checkInEffectExitCode: check?.inEffectExitCode ?? null,
    calderaAbilityId: item.calderaAbilityId ?? "",
    calderaAdversaryId: item.calderaAdversaryId ?? "",
    extraParams: Object.fromEntries(Object.entries(params).filter(([key]) => !owned.includes(key))),
    ...(item.targetHost ? { targetHost: item.targetHost } : {}),
    ...(item.calderaHost ? { calderaHost: item.calderaHost } : {}),
    ...(item.calderaFacts ? { calderaFacts: { ...item.calderaFacts } } : {}),
    ...(check?.groupName ? { checkGroupName: check.groupName } : {}),
    ...(check?.objective ? { checkObjective: check.objective } : {}),
    ...(item.offsetMinutes != null ? { offsetMinutes: item.offsetMinutes } : {}),
    ...(item.weight != null ? { weight: item.weight } : {}),
    ...(item.delivery ? { delivery: item.delivery } : {}),
  }
}

export function catalogItemToEffectDraft(
  item: ExerciseCatalogItem,
  existingIds?: Set<string>,
): ScenarioEffectDraft {
  return itemToEffectDraft(item, uniqueScenarioId(item.id, existingIds))
}

export function createCustomEffectDraft(existingIds?: Set<string>): ScenarioEffectDraft {
  return catalogItemToEffectDraft(
    {
      id: "custom-effect",
      label: "Custom effect",
      summary: "",
      targetRoles: ["workstation"],
      pointsPenalty: 10,
      pointsRecovery: 5,
      check: { kind: "windows_file_exists", os: "windows" },
    },
    existingIds,
  )
}

/** Switch the check. The entered value stays when the new check reads the same parameter. */
export function effectWithCheckKind(
  effect: ScenarioEffectDraft,
  kind: ExerciseCheckKind | "",
): ScenarioEffectDraft {
  const info = scenarioCheckKindInfo(kind)
  const paramKey = info?.paramKey ?? ""
  const owned = checkOwnedParamKeys(kind)
  return {
    ...effect,
    checkKind: kind,
    checkOs: info?.os ?? effect.checkOs,
    checkParamKey: paramKey,
    checkParamValue: paramKey && paramKey === effect.checkParamKey ? effect.checkParamValue : "",
    checkCommand: kind === effect.checkKind ? effect.checkCommand : "",
    checkInEffectExitCode: kind === effect.checkKind ? effect.checkInEffectExitCode : null,
    extraParams: Object.fromEntries(Object.entries(effect.extraParams).filter(([key]) => !owned.includes(key))),
  }
}

export function effectDraftToCheckSpec(effect: ScenarioEffectDraft): ExerciseCheckSpec | null {
  if (!effect.checkKind) return null
  const spec: ExerciseCheckSpec = { kind: effect.checkKind, os: effect.checkOs }
  if (effect.checkKind === "modbus_register_changed") {
    spec.modbusHost = effect.checkModbusHost.trim() || "127.0.0.1"
    spec.modbusPort = effect.checkModbusPort
    spec.modbusRegister = effect.checkModbusRegister
    spec.expectedBaselineValue = effect.checkModbusBaseline
  } else if (isCustomScriptCheck(effect.checkKind)) {
    if (effect.checkCommand.trim()) spec.command = effect.checkCommand.trim()
  } else if (effect.checkParamKey && effect.checkParamValue.trim()) {
    spec[effect.checkParamKey] = effect.checkParamValue.trim()
  }
  if (effect.checkInEffectExitCode !== null) spec.inEffectExitCode = effect.checkInEffectExitCode
  if (effect.checkParamKey === "username" && effect.checkGroupName?.trim()) spec.groupName = effect.checkGroupName.trim()
  if (effect.checkObjective) spec.objective = effect.checkObjective
  return spec
}

function effectDefaultParams(effect: ScenarioEffectDraft): Record<string, string> {
  const params: Record<string, string> = { ...effect.extraParams }
  if (effect.checkKind === "modbus_register_changed") {
    params.modbusRegister = String(effect.checkModbusRegister)
    params.expectedBaselineValue = String(effect.checkModbusBaseline)
  } else if (effect.checkParamKey && effect.checkParamValue.trim()) {
    params[effect.checkParamKey] = effect.checkParamValue.trim()
  }
  return params
}

function effectToYamlObject(effect: ScenarioEffectDraft, dayMinutes?: number | null): Record<string, unknown> {
  const out: Record<string, unknown> = { id: effect.id, label: effect.label.trim() }
  if (effect.mitreTactic.trim()) out.mitre_tactic = effect.mitreTactic.trim()
  if (effect.mitreTechnique.trim()) out.mitre_technique = effect.mitreTechnique.trim()
  if (effect.summary.trim()) out.summary = effect.summary.trim()
  if (effect.targetRoles.length > 0) out.target_roles = [...effect.targetRoles]
  if (effect.targetHost?.trim()) out.target_host = effect.targetHost.trim()
  const params = effectDefaultParams(effect)
  if (Object.keys(params).length > 0) out.default_params = params
  out.points_penalty = effect.pointsPenalty
  out.points_recovery = effect.pointsRecovery
  if (effect.weight != null) out.weight = effect.weight
  if (effect.offsetMinutes != null) Object.assign(out, offsetToYaml(effect.offsetMinutes, dayMinutes))
  if (effect.delivery) out.delivery = effect.delivery
  const caldera: Record<string, unknown> = {}
  if (effect.calderaAdversaryId.trim()) caldera.adversary_id = effect.calderaAdversaryId.trim()
  if (effect.calderaAbilityId.trim()) caldera.ability_id = effect.calderaAbilityId.trim()
  if (Object.keys(caldera).length > 0) {
    if (effect.calderaHost?.trim()) caldera.host = effect.calderaHost.trim()
    if (effect.calderaFacts) caldera.facts = { ...effect.calderaFacts }
    out.caldera = caldera
  }
  const check = effectDraftToCheckSpec(effect)
  if (check) out.check = check
  return out
}

function notificationToYamlObject(item: ScenarioNotificationDraft, dayMinutes?: number | null): Record<string, unknown> {
  return {
    id: item.id,
    ...(item.offsetMinutes !== null ? offsetToYaml(item.offsetMinutes, dayMinutes) : {}),
    title: item.title.trim(),
    audience: item.audience,
    body: item.body.trim(),
  }
}

/** Write the YAML the server stores. Notifications go under `injects`, the key the server reads. */
export function scenarioDraftToYaml(draft: ScenarioDraft): string {
  const dump = (value: unknown) =>
    yaml.dump(value, { schema: yaml.JSON_SCHEMA, lineWidth: -1, noRefs: true, quotingType: '"' })
  return [
    dump({
      name: draft.name.trim(),
      description: draft.description.trim(),
      blueprint: draft.blueprint.trim() || DEFAULT_SCENARIO_BLUEPRINT,
      scoring: {
        starting_score: draft.startingScore,
        check_interval_seconds: draft.checkIntervalSeconds,
        ...scoringToYaml(draft.scoring).scoring,
      },
      ...(draft.dayMinutes ? { clock: { day_minutes: draft.dayMinutes } } : {}),
      ...(scoringToYaml(draft.scoring).rubric ? { rubric: scoringToYaml(draft.scoring).rubric } : {}),
      ...(draft.variants ? { variants: draft.variants } : {}),
    }),
    dump({ effects: draft.effects.map((e) => effectToYamlObject(e, draft.dayMinutes)) }),
    dump({ injects: draft.notifications.map((n) => notificationToYamlObject(n, draft.dayMinutes)) }),
  ].join("\n")
}

export function yamlToScenarioDraft(
  yamlText: string,
): { ok: true; draft: ScenarioDraft } | { ok: false; error: string } {
  try {
    const parsed = parseScenarioYaml(yamlText)
    const notificationIds = new Set<string>()
    return {
      ok: true,
      draft: {
        name: parsed.name,
        description: parsed.description,
        blueprint: parsed.blueprint,
        startingScore: parsed.startingScore,
        checkIntervalSeconds: parsed.checkIntervalSeconds,
        scoring: parsed.scoring,
        dayMinutes: parsed.dayMinutes,
        ...(parsed.variants ? { variants: parsed.variants } : {}),
        // The parser already rejects bad or repeated effect ids. Keep them as written.
        effects: parsed.effects.map((item) => itemToEffectDraft(item, item.id)),
        notifications: parsed.injects.map((item) => {
          const id = notificationIds.has(item.id) ? uniqueScenarioId(item.id, notificationIds) : item.id
          notificationIds.add(id)
          return { ...item, id }
        }),
      },
    }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : "Could not read the scenario YAML." }
  }
}

export interface ScenarioDraftIssue {
  /** Wizard step that holds the field: 0 details, 1 effects, 2 notifications. */
  step: 0 | 1 | 2
  /** Effect or notification id, when the issue belongs to one. */
  itemId?: string
  message: string
  /** True when the server would refuse the YAML. Otherwise grading would fail at run time. */
  blocksSave: boolean
}

function effectCheckIssue(effect: ScenarioEffectDraft, variants?: ScenarioVariants): string | null {
  const drafted = effectDraftToCheckSpec(effect)
  const spec = drafted && variants ? fillCheckVariants(drafted, pickVariants(variants)) : drafted
  if (!spec) return null
  const info = scenarioCheckKindInfo(spec.kind)
  if (info?.paramKey && !effect.checkParamValue.trim()) return `Enter the ${info.paramLabel.toLowerCase()} the check looks for.`
  if (isCustomScriptCheck(spec.kind) && !effect.checkCommand.trim()) return "Enter the script the check runs."
  try {
    buildGuestAgentCheckCommand(spec)
    return null
  } catch {
    return info?.paramKey
      ? `The ${info.paramLabel.toLowerCase()} has characters or a length the check cannot use.`
      : "The check settings are not valid."
  }
}

export function scenarioDraftIssues(draft: ScenarioDraft): ScenarioDraftIssue[] {
  const issues: ScenarioDraftIssue[] = []
  if (!draft.name.trim()) issues.push({ step: 0, message: "Enter a scenario name.", blocksSave: true })
  for (const effect of draft.effects) {
    if (!effect.label.trim()) {
      issues.push({ step: 1, itemId: effect.id, message: "Enter an effect label.", blocksSave: true })
    }
    const checkIssue = effectCheckIssue(effect, draft.variants)
    if (checkIssue) issues.push({ step: 1, itemId: effect.id, message: checkIssue, blocksSave: false })
  }
  for (const item of draft.notifications) {
    if (!item.title.trim()) {
      issues.push({ step: 2, itemId: item.id, message: "Enter a notification title.", blocksSave: true })
    }
  }
  return issues
}
