import { suggestEffectTarget, type EffectTargetVm } from "@/lib/exercise/effect-targets"
import type { ControlZoneStatus, ExerciseCatalogItem, ExerciseInjectAudience } from "@/lib/exercise/types"

export interface ExerciseBlueprintOption {
  id: string
  name: string
  description: string
  sourceId: string | null
  recommended: boolean
  ramGb?: number
  cpus?: number
  vmCount?: number
}

export interface ExerciseHostResourcesSummary {
  capturedAt: number
  availableRamGb: number | null
  totalRamGb: number | null
  totalCpus: number | null
  cpuPct: number | null
  runningVms: number | null
  totalVms: number | null
  freeDiskGb: number | null
  totalDiskGb: number | null
}

export interface ExerciseHotcloneSourceOption {
  id: string
  kind: "blueprint" | "goad"
  label: string
  blueprintId: string | null
  goadLab: string | null
  goadExtensions: string[]
  vmCount: number
  ramMb: number
  published: boolean
  recommended: boolean
}

export interface ExerciseHotcloneOptions {
  pluginReady: boolean
  pluginProblem: string | null
  recommendedSourceId: string | null
  sources: ExerciseHotcloneSourceOption[]
}

export interface ExerciseUserOption {
  username: string
  displayName: string
  isAdmin: boolean
}

export interface ExerciseExistingRangeVmOption {
  proxmoxId: number
  name: string
  ip: string | null
  cell: "blue" | "red" | "control"
  zone: string
  roleTag: string | null
}

export interface ExerciseExistingRangeOption {
  rangeId: string
  name: string
  rangeNumber: number
  rangeState: string
  vmCount: number
  owner: string | null
  alreadyAttached: boolean
  attachedSlotName: string | null
  /** Why this range cannot be a team's range. */
  attachBlocked?: string | null
  vms: ExerciseExistingRangeVmOption[]
}

export function isAttachableRange(range: Pick<ExerciseExistingRangeOption, "alreadyAttached" | "attachBlocked">): boolean {
  return !range.alreadyAttached && !range.attachBlocked
}

export interface ExerciseScenarioSummary {
  id: string
  slug: string
  name: string
  version: number
  status: string
  description: string
  blueprint: string
  startingScore: number
  checkIntervalSeconds: number
  effectCount: number
  injectCount: number
  scoringModel?: "points" | "objectives"
}

export function isControlZoneBlueprint(bp: { id: string; name?: string }): boolean {
  return /control-zone/i.test(bp.id) || /control zone/i.test(bp.name ?? "")
}

/** The installed blueprint a scenario names. The source prefix may differ between installs. */
export function matchScenarioBlueprint<T extends { id: string }>(blueprints: readonly T[], wanted: string | null | undefined): T | null {
  const id = (wanted || "").trim().toLowerCase()
  if (!id) return null
  const tail = (v: string) => v.toLowerCase().split("/").pop()
  return blueprints.find((b) => b.id.toLowerCase() === id) ?? blueprints.find((b) => tail(b.id) === tail(id)) ?? null
}

export interface ExerciseInjectTemplate {
  id: string
  label: string
  title: string
  audience: ExerciseInjectAudience
  body: string
}

export interface ExerciseControlZoneRangeOption {
  rangeId: string
  name: string
  rangeNumber: number
  rangeState: string
  calderaVmProxmoxId: number | null
  calderaUrl: string | null
  /** Deployed with a Caldera VM. Only a ready range is recommended. */
  ready: boolean
}

export interface ExerciseControlZoneOptions {
  blueprintInstalled: boolean
  blueprintId: string | null
  detectedRanges: ExerciseControlZoneRangeOption[]
  recommendedRangeId: string | null
  suggestedNewRangeId: string
}

export interface ExercisePreflightStatus {
  ludusServiceKeyReady: boolean
  proxmoxServiceCredsReady: boolean
  proxmoxServiceError: string | null
  trainingBlueprintInstalled: boolean
  controlZoneReady: boolean
  hotcloneReady: boolean
  nonAdminUsersCount: number
}

export interface ExerciseSetupOptions {
  suggestedExerciseName: string
  recommendedBlueprintId: string | null
  users: ExerciseUserOption[]
  blueprints: ExerciseBlueprintOption[]
  hotclone: ExerciseHotcloneOptions
  controlZone: ExerciseControlZoneOptions
  existingRanges: ExerciseExistingRangeOption[]
  usedRangeIds: string[]
  scenarios: ExerciseScenarioSummary[]
  builtInDefaultScenario: {
    name: string
    description: string
    blueprint: string
    startingScore: number
    checkIntervalSeconds: number
    effectCount: number
    injectCount: number
  }
  injectTemplates: ExerciseInjectTemplate[]
  preflight: ExercisePreflightStatus
  hostResources?: ExerciseHostResourcesSummary | null
}

export const EXERCISE_INJECT_TEMPLATES: ExerciseInjectTemplate[] = [
  {
    id: "siem-escalation",
    label: "SIEM Alert Escalation",
    title: "SOC Escalation — Suspicious Host Activity",
    audience: "blue",
    body: "Operations reports unusual administrative authentication and process execution on the Windows domain segment. Triage alerts in Security Onion / Velociraptor, confirm scope, and contain any unauthorized access.",
  },
  {
    id: "ot-anomaly",
    label: "OT Operator Anomaly Report",
    title: "Plant Operator Report — Process Setpoint Drift",
    audience: "blue",
    body: "A plant operator noticed unexpected setpoint behavior on the OT control loop. Investigate HMI and PLC communications without taking the process offline unnecessarily.",
  },
  {
    id: "exec-sitrep",
    label: "Executive SITREP Request",
    title: "Leadership Request — 15-Minute Situation Report",
    audience: "blue",
    body: "Mission leadership requests a concise situation report within 15 minutes covering confirmed affected hosts, active containment actions, and current operational impact.",
  },
  {
    id: "red-window-open",
    label: "Red Cell Operations Window",
    title: "Phase Transition — Red Operations Authorized",
    audience: "red",
    body: "Exercise Control authorizes the next adversary phase. Queue target effects in LUX for White Cell approval prior to execution.",
  },
  {
    id: "all-pause-notice",
    label: "All-Hands Safety / Comms Check",
    title: "Exercise Control — Communications & Scope Check",
    audience: "all",
    body: "All cells: verify console access, confirm team communications channels are active, and acknowledge this inject when ready to proceed.",
  },
]

const INTERNAL_SERVICE_USERNAMES = new Set(["hotclone"])

export function isInternalExerciseSystemUser(username: string): boolean {
  return INTERNAL_SERVICE_USERNAMES.has(username.trim().toLowerCase())
}

export function isHotcloneRangeId(rangeId: string): boolean {
  return /^HC[A-Z0-9]{4,}$/i.test(rangeId.trim())
}

/**
 * Score how well an installed Ludus blueprint matches a cyber exercise training range.
 * Higher score sorts first; >= 50 marks the blueprint as `recommended`.
 */
export function scoreExerciseBlueprint(bp: { id: string; name?: string; description?: string }): number {
  const id = bp.id.toLowerCase()
  const name = (bp.name || "").toLowerCase()
  const desc = (bp.description || "").toLowerCase()
  let score = 0
  if (id.endsWith("/training-range") || id === "training-range") score += 100
  if (id.includes("training-range") || id.includes("exercise-range")) score += 60
  if (name.includes("cyber training") || name.includes("training exercise") || name.includes("cyber exercise")) score += 50
  if (name.includes("training") || name.includes("exercise")) score += 25
  if (desc.includes("caldera") || desc.includes("blue team") || desc.includes("ot")) score += 15
  return score
}

export function rankExerciseBlueprints(
  items: Array<{ id: string; name?: string; description?: string; sourceID?: string }>,
): ExerciseBlueprintOption[] {
  const scored = items
    .filter((item) => item.id && item.id.trim().length > 0)
    .map((item) => {
      const score = scoreExerciseBlueprint(item)
      return {
        score,
        option: {
          id: item.id.trim(),
          name: (item.name || item.id).trim(),
          description: (item.description || "").trim(),
          sourceId: item.sourceID?.trim() || null,
          recommended: score >= 50,
        },
      }
    })
  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score
    return a.option.name.localeCompare(b.option.name)
  })
  // The same blueprint from two sources reads identically in a list, so name the source.
  const uses = new Map<string, number>()
  for (const { option } of scored) uses.set(option.name, (uses.get(option.name) ?? 0) + 1)
  return scored.map(({ option }) =>
    uses.get(option.name)! > 1
      ? { ...option, name: `${option.name} · ${option.sourceId ?? option.id.split("/")[0]}` }
      : option,
  )
}

/**
 * Rank ready Hot Clone sources so sources built from a training/exercise
 * blueprint appear first, followed by published sources alphabetically.
 */
export function rankExerciseHotcloneSources(
  items: Array<{
    id: string
    kind: "blueprint" | "goad"
    label: string
    blueprintId: string | null
    goadLab: string | null
    goadExtensions: string[]
    vmCount: number
    ramMb: number
    published: boolean
  }>,
): ExerciseHotcloneSourceOption[] {
  const scored = items
    .filter((item) => item.id && item.id.trim().length > 0)
    .map((item) => {
      const bpScore =
        item.kind === "blueprint"
          ? scoreExerciseBlueprint({ id: item.blueprintId || "", name: item.label })
          : 0
      const score = bpScore + (item.published ? 10 : 0)
      return {
        score,
        option: {
          id: item.id.trim(),
          kind: item.kind,
          label: item.label.trim() || item.id.trim(),
          blueprintId: item.blueprintId,
          goadLab: item.goadLab,
          goadExtensions: [...item.goadExtensions],
          vmCount: item.vmCount,
          ramMb: item.ramMb,
          published: item.published,
          recommended: bpScore >= 50,
        },
      }
    })
  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score
    return a.option.label.localeCompare(b.option.label)
  })
  return scored.map((entry) => entry.option)
}

function sameRangeId(a: string | null | undefined, b: string | null | undefined): boolean {
  return (a ?? "").trim().toUpperCase() === (b ?? "").trim().toUpperCase()
}

/** A Control Zone can serve Caldera only once Ludus finished deploying it and its Caldera VM is known. */
export function isControlZoneRangeReady(range: {
  rangeState: string
  calderaVmProxmoxId: number | null
  calderaUrl: string | null
}): boolean {
  const state = range.rangeState.trim().toUpperCase()
  const deployed = state === "SUCCESS" || state === "TESTING"
  return deployed && (range.calderaVmProxmoxId != null || Boolean(range.calderaUrl))
}

/**
 * Pick Control Zone ranges out of the Ludus range list: linked to an exercise,
 * hosting Caldera without blue VMs, or named as one. Ranges that are deploying
 * or failed stay in the list with their state, after the ready ones, and are
 * never recommended.
 */
export function detectControlZoneRanges(
  ranges: ReadonlyArray<Pick<ExerciseExistingRangeOption, "rangeId" | "name" | "rangeNumber" | "rangeState" | "vms">>,
  linkedControlRangeIds: Iterable<string>,
): { detectedRanges: ExerciseControlZoneRangeOption[]; recommendedRangeId: string | null } {
  const linked = new Set([...linkedControlRangeIds].map((id) => id.trim().toUpperCase()).filter(Boolean))
  const detectedRanges: ExerciseControlZoneRangeOption[] = []
  for (const r of ranges) {
    const calderaVm = r.vms.find((v) => v.roleTag === "caldera" || /caldera/i.test(v.name))
    const hasBlueVm = r.vms.some((v) => v.cell === "blue")
    const looksLikeControl =
      linked.has(r.rangeId.toUpperCase()) ||
      (Boolean(calderaVm) && !hasBlueVm) ||
      /^CTRL\d*$/i.test(r.rangeId) ||
      /control[-_\s]?zone/i.test(r.name)
    if (!looksLikeControl) continue
    const range = {
      rangeId: r.rangeId,
      name: r.name,
      rangeNumber: r.rangeNumber,
      rangeState: r.rangeState,
      calderaVmProxmoxId: calderaVm?.proxmoxId ?? null,
      calderaUrl: calderaVm?.ip ? `http://${calderaVm.ip}:8888` : null,
    }
    detectedRanges.push({ ...range, ready: isControlZoneRangeReady(range) })
  }
  detectedRanges.sort((a, b) => {
    if (a.ready !== b.ready) return a.ready ? -1 : 1
    return a.rangeId.localeCompare(b.rangeId)
  })
  return { detectedRanges, recommendedRangeId: detectedRanges.find((r) => r.ready)?.rangeId ?? null }
}

export function findControlZoneRange(
  detectedRanges: readonly ExerciseControlZoneRangeOption[] | undefined,
  rangeId: string | null | undefined,
): ExerciseControlZoneRangeOption | null {
  if (!rangeId?.trim()) return null
  return detectedRanges?.find((r) => sameRangeId(r.rangeId, rangeId)) ?? null
}

/**
 * Whether the exercise can use its shared Caldera server, from the last Ludus check. A saved URL
 * alone proves nothing: it outlives the range it pointed at.
 */
export function isExerciseControlZoneReady(status: Pick<ControlZoneStatus, "state"> | null | undefined): boolean {
  return status?.state === "ready" || status?.state === "custom"
}

export type ControlZoneSetupState = "ready" | "deploying" | "required"

/**
 * Control Zone state shown in the setup wizard. A selected range decides it, so
 * a zone that is still deploying is not reported ready because another one is.
 */
export function controlZoneSetupState(input: {
  detectedRanges: readonly ExerciseControlZoneRangeOption[]
  selectedRangeId: string
  /** Range whose deploy was started from this wizard. */
  startedRangeId: string | null
  deployRequestPending: boolean
}): ControlZoneSetupState {
  if (input.deployRequestPending) return "deploying"
  if (!input.selectedRangeId.trim()) return input.detectedRanges.some((r) => r.ready) ? "ready" : "required"
  const selected = findControlZoneRange(input.detectedRanges, input.selectedRangeId)
  if (selected?.ready) return "ready"
  const state = selected?.rangeState.trim().toUpperCase() ?? ""
  if (state === "DEPLOYING" || state === "WAITING") return "deploying"
  if (state === "ERROR" || state === "ABORTED" || state === "DESTROYING") return "required"
  return sameRangeId(input.startedRangeId, input.selectedRangeId) ? "deploying" : "required"
}

/**
 * Generate a collision-free Ludus range ID (`EX1`, `EX2`, ...) respecting
 * all existing Ludus ranges and already-assigned exercise slots.
 */
export function generateNextRangeId(
  usedRangeIds: Iterable<string>,
  prefix = "EX",
  startNumber = 1,
): string {
  const normalizedPrefix =
    prefix
      .toUpperCase()
      .replace(/[^A-Z0-9]/g, "")
      .slice(0, 6) || "EX"
  const taken = new Set<string>()
  for (const id of usedRangeIds) {
    const clean = id.trim().toUpperCase()
    if (clean) taken.add(clean)
  }
  let n = Math.max(1, startNumber)
  while (n < 10_000) {
    const candidate = `${normalizedPrefix}${n}`
    if (!taken.has(candidate)) return candidate
    n++
  }
  return `${normalizedPrefix}${Date.now().toString(36).slice(-4).toUpperCase()}`
}

/**
 * Generate `count` distinct, collision-free range IDs in one pass.
 */
export function generateRangeIdBatch(
  count: number,
  usedRangeIds: Iterable<string>,
  prefix = "EX",
): string[] {
  const taken = new Set<string>()
  for (const id of usedRangeIds) {
    const clean = id.trim().toUpperCase()
    if (clean) taken.add(clean)
  }
  const out: string[] = []
  let cursor = 1
  for (let i = 0; i < count; i++) {
    const next = generateNextRangeId(taken, prefix, cursor)
    out.push(next)
    taken.add(next.toUpperCase())
    const suffixNum = Number(next.replace(/^[A-Z]+/, ""))
    cursor = Number.isFinite(suffixNum) && suffixNum >= cursor ? suffixNum + 1 : cursor + 1
  }
  return out
}

/**
 * Suggest a clean, non-colliding exercise name for the current month/year.
 */
export function suggestExerciseName(existingNames: Iterable<string>, now = new Date()): string {
  const taken = new Set<string>()
  for (const n of existingNames) {
    const clean = n.trim().toLowerCase()
    if (clean) taken.add(clean)
  }
  const month = now.toLocaleString("en-US", { month: "short", timeZone: "UTC" })
  const year = now.getUTCFullYear()
  const base = `Cyber Exercise — ${month} ${year}`
  if (!taken.has(base.toLowerCase())) return base
  for (let i = 2; i < 100; i++) {
    const candidate = `Cyber Exercise #${i} — ${month} ${year}`
    if (!taken.has(candidate.toLowerCase())) return candidate
  }
  return `Cyber Exercise — ${year}-${String(now.getUTCMonth() + 1).padStart(2, "0")}-${String(now.getUTCDate()).padStart(2, "0")}`
}

/**
 * Pick the best default Blue Team target VM for a catalog effect based on `targetRoles`.
 */
export function pickDefaultTargetVmId(effect: ExerciseCatalogItem | null, targets: EffectTargetVm[]): number | null {
  if (targets.length === 0) return null
  if (!effect) return targets[0]!.proxmoxId
  return suggestEffectTarget(effect, targets)?.proxmoxId ?? null
}

/** Target choice before the operator picks one: suggest a VM that fits the effect. */
export const AUTO_TARGET_VM = "__auto__"

/**
 * Turn the target dropdown choice into the VM ID to submit. `""` is an explicit
 * "Slot-wide / unspecified" and is kept. Auto, or a VM outside the current
 * slot, falls back to the suggested target.
 */
export function resolveTargetVmSelection(
  selection: string,
  effect: ExerciseCatalogItem | null,
  targets: EffectTargetVm[],
): string {
  if (selection === "") return ""
  if (targets.some((t) => String(t.proxmoxId) === selection)) return selection
  const suggested = pickDefaultTargetVmId(effect, targets)
  return suggested != null ? String(suggested) : ""
}
