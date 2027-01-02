import "server-only"

import { getAdminData } from "@/lib/admin/admin-data"
import { consolidateBlueprintList } from "@/lib/blueprints/blueprint-list-consolidate"
import { normalizeBlueprintList } from "@/lib/blueprints/blueprint-list-normalize"
import { getDb } from "@/lib/core/db"
import { getPluginStatus } from "@/lib/hotclone/plugin-service"
import { getReadyCatalog } from "@/lib/hotclone/source-service"
import { isLudusRangeRouterVmName } from "@/lib/ludus/ludus-range-router-vm"
import { ludusRequest } from "@/lib/ludus/ludus-client"
import { ludusBlueprintPath } from "@/lib/blueprints/blueprint-api-path"
import { estimateRangeConfigResources } from "@/lib/proxmox/host-capacity"
import { getHostResourcesPayload } from "@/lib/proxmox/host-resources-cache"
import { consolidateNodeResources } from "@/lib/proxmox/proxmox-node-metrics-parse"
import { EXERCISE_HOTCLONE_BLOCKED_MESSAGE, EXERCISE_HOTCLONE_ENABLED } from "@/lib/exercise/hotclone-support"
import { rememberExerciseIdentities } from "@/lib/exercise/identity"
import { controlZoneMessage, holderMessage, knownRangeHolder } from "@/lib/exercise/range-attach"
import { listExerciseScenarios } from "@/lib/exercise/gateway-store"
import {
  EXERCISE_INJECT_TEMPLATES,
  detectControlZoneRanges,
  generateNextRangeId,
  isControlZoneBlueprint,
  isHotcloneRangeId,
  isInternalExerciseSystemUser,
  rankExerciseBlueprints,
  rankExerciseHotcloneSources,
  suggestExerciseName,
  type ExerciseBlueprintOption,
  type ExerciseExistingRangeOption,
  type ExerciseHostResourcesSummary,
  type ExerciseHotcloneOptions,
  type ExerciseScenarioSummary,
  type ExerciseSetupOptions,
  type ExerciseUserOption,
} from "@/lib/exercise/options-helpers"

function blueprintConfigYaml(data: unknown): string {
  if (typeof data === "string") return data
  const result = (data as { result?: unknown } | null | undefined)?.result
  return typeof result === "string" ? result : ""
}

function bytesToGb(bytes: number | null | undefined): number | null {
  if (bytes == null || !Number.isFinite(bytes)) return null
  return bytes / 1024 ** 3
}

async function summarizeHostResources(): Promise<ExerciseHostResourcesSummary | null> {
  try {
    const payload = await getHostResourcesPayload()
    if (!payload) return null
    const cluster = consolidateNodeResources(payload.nodes)
    const diskBytes = payload.summary?.diskBytes ?? cluster.diskBytes
    const maxDiskBytes = payload.summary?.maxDiskBytes ?? cluster.maxDiskBytes
    const totalDiskGb = bytesToGb(maxDiskBytes)
    const usedDiskGb = bytesToGb(diskBytes)
    return {
      capturedAt: payload.capturedAt,
      availableRamGb: bytesToGb(cluster.availableMemBytes),
      totalRamGb: bytesToGb(cluster.maxMemBytes),
      totalCpus: cluster.totalCpus,
      cpuPct: cluster.cpuPct,
      runningVms: payload.summary?.runningVms ?? null,
      totalVms: payload.summary?.totalVms ?? null,
      freeDiskGb: totalDiskGb != null && usedDiskGb != null ? Math.max(0, totalDiskGb - usedDiskGb) : null,
      totalDiskGb,
    }
  } catch {
    return null
  }
}
import { DEFAULT_TRAINING_SCENARIO_YAML, parseScenarioYaml } from "@/lib/exercise/scenario"
import { resolveExerciseLudusApiKey, resolveExerciseProxmoxCredentials } from "@/lib/exercise/service-auth"
import { classifyLudusVmForExercise } from "@/lib/exercise/slot-lifecycle"
import { listExerciseRecords, listExerciseSlots } from "@/lib/exercise/store"

function hotcloneRangeIdSet(): Set<string> {
  try {
    const rows = getDb()
      .prepare("SELECT range_id FROM hotclone_sources")
      .all() as Array<{ range_id: string }>
    return new Set(rows.map((r) => r.range_id.trim().toUpperCase()))
  } catch {
    return new Set()
  }
}

function summarizeScenario(raw: {
  id: string
  slug: string
  name: string
  version: number
  status: string
  description: string
  yamlContent: string
}): ExerciseScenarioSummary {
  try {
    const parsed = parseScenarioYaml(raw.yamlContent)
    return {
      id: raw.id,
      slug: raw.slug,
      name: raw.name,
      version: raw.version,
      status: raw.status,
      description: raw.description || parsed.description,
      blueprint: parsed.blueprint,
      startingScore: parsed.startingScore,
      checkIntervalSeconds: parsed.checkIntervalSeconds,
      effectCount: parsed.effects.length,
      injectCount: parsed.injects.length,
      scoringModel: parsed.scoring.model,
    }
  } catch {
    return {
      id: raw.id,
      slug: raw.slug,
      name: raw.name,
      version: raw.version,
      status: raw.status,
      description: raw.description,
      blueprint: "ryokubaka-ludus-source-meow/training-range",
      startingScore: 100,
      checkIntervalSeconds: 60,
      effectCount: 0,
      injectCount: 0,
    }
  }
}

type ResourceEstimate = NonNullable<ReturnType<typeof estimateRangeConfigResources>>

// Blueprint configs rarely change, and the options are re-read whenever a team's range does.
const BLUEPRINT_ESTIMATE_TTL_MS = 5 * 60_000
const blueprintEstimates = new Map<string, { at: number; estimate: ResourceEstimate }>()

export async function blueprintEstimate(id: string, apiKey: string): Promise<ResourceEstimate | null> {
  const hit = blueprintEstimates.get(id)
  if (hit && Date.now() - hit.at < BLUEPRINT_ESTIMATE_TTL_MS) return hit.estimate
  const cfg = await ludusRequest<unknown>(ludusBlueprintPath(id, "config"), { apiKey })
  const yamlText = blueprintConfigYaml(cfg.data)
  const estimate = yamlText ? estimateRangeConfigResources(yamlText) : null
  if (estimate) blueprintEstimates.set(id, { at: Date.now(), estimate })
  return estimate
}

/**
 * Assemble live autopopulation options for the Exercise Setup Wizard and
 * Slots & Cells management panels from Ludus, Hot Clone, SQLite, and LUX settings.
 */
export async function loadExerciseSetupOptions(opts: {
  isAdmin: boolean
  actorUsername?: string
  fallbackAdminApiKey?: string
  /** A background refresh. It may reuse a recent listing. */
  background?: boolean
}): Promise<ExerciseSetupOptions> {
  const existingExercises = listExerciseRecords()
  const suggestedExerciseName = suggestExerciseName(existingExercises.map((e) => e.name))

  const attachedSlotsByRange = new Map<string, { exerciseId: string; slotName: string }>()
  for (const ex of existingExercises) {
    for (const slot of listExerciseSlots(ex.id)) {
      attachedSlotsByRange.set(slot.rangeId.trim().toUpperCase(), {
        exerciseId: ex.id,
        slotName: `${ex.name} · ${slot.name}`,
      })
    }
  }

  const serviceApiKey = resolveExerciseLudusApiKey(opts.fallbackAdminApiKey)
  let users: ExerciseUserOption[] = []
  let blueprints: ExerciseBlueprintOption[] = []
  let existingRanges: ExerciseExistingRangeOption[] = []
  const usedRangeIds = new Set<string>(attachedSlotsByRange.keys())
  const hcRanges = hotcloneRangeIdSet()

  let hotclone: ExerciseHotcloneOptions = {
    pluginReady: false,
    pluginProblem: null,
    recommendedSourceId: null,
    sources: [],
  }

  if (serviceApiKey) {
    const actorUser = (opts.actorUsername || "admin").trim() || "admin"
    const [adminData, bpRes, hcPlugin, hcCatalog] = await Promise.all([
      // A cached list would still offer ranges that were just deleted.
      getAdminData(serviceApiKey, { bypassCache: opts.isAdmin && !opts.background }).catch(() => null),
      opts.isAdmin
        ? ludusRequest<unknown>("/blueprints", { apiKey: serviceApiKey }).catch(() => ({
            data: null,
            error: "unavailable",
          }))
        : Promise.resolve({ data: null, error: null }),
      opts.isAdmin && EXERCISE_HOTCLONE_ENABLED ? getPluginStatus().catch(() => null) : Promise.resolve(null),
      opts.isAdmin && EXERCISE_HOTCLONE_ENABLED
        ? getReadyCatalog({
            actorUsername: actorUser,
            ownerUsername: actorUser,
            apiKey: serviceApiKey,
            isAdmin: true,
            impersonating: false,
            linuxUser: actorUser,
          }).catch(() => null)
        : Promise.resolve(null),
    ])

    if (adminData) {
      rememberExerciseIdentities(adminData.users)
      users = adminData.users
        .filter((u) => u.userID && !isInternalExerciseSystemUser(u.userID))
        // Exercise control assigns participants. Admins already see everything.
        .filter((u) => opts.isAdmin || (!u.isAdmin && u.userID.trim().toUpperCase() !== "ROOT"))
        .map((u) => {
          const username = u.userID.trim()
          const label = u.name && u.name.trim() && u.name.trim() !== username ? `${u.name.trim()} (${username})` : username
          return {
            username,
            displayName: label,
            isAdmin: Boolean(u.isAdmin),
          }
        })
        .sort((a, b) => {
          if (a.isAdmin !== b.isAdmin) return a.isAdmin ? 1 : -1
          return a.username.localeCompare(b.username)
        })

      if (opts.isAdmin) {
        for (const r of adminData.ranges) {
          const rid = (r.rangeID || "").trim()
          if (!rid) continue
          usedRangeIds.add(rid.toUpperCase())
          if (hcRanges.has(rid.toUpperCase()) || isHotcloneRangeId(rid)) continue
          const attached = attachedSlotsByRange.get(rid.toUpperCase())
          const rawVms = Array.isArray(r.VMs) ? r.VMs : Array.isArray(r.vms) ? r.vms : []
          const vms = rawVms
            .filter((v) => {
              const name = (v.name || v.vmName || "").trim()
              return Boolean(name) && !isLudusRangeRouterVmName(name)
            })
            .map((v) => {
              const name = (v.name || v.vmName || "").trim()
              const rawIp =
                typeof v.ip === "string" && v.ip.trim() && v.ip.trim().toLowerCase() !== "null"
                  ? v.ip.trim()
                  : null
              const info = classifyLudusVmForExercise({ name, ip: rawIp ?? undefined })
              return {
                proxmoxId: Number(v.proxmoxID),
                name,
                ip: rawIp,
                cell: info.cell,
                zone: info.zone,
                roleTag: info.roleTag,
              }
            })
            .filter((v) => Number.isInteger(v.proxmoxId) && v.proxmoxId > 0)

          const holder = knownRangeHolder(adminData, r)
          existingRanges.push({
            attachBlocked: holder ? holderMessage(rid, holder) : null,
            rangeId: rid,
            name: (r.name || rid).trim(),
            rangeNumber: r.rangeNumber ?? 0,
            rangeState: r.rangeState || "UNKNOWN",
            vmCount: vms.length || r.numberOfVMs || 0,
            owner: adminData.ownership[rid] || r.userID || null,
            alreadyAttached: Boolean(attached),
            attachedSlotName: attached?.slotName ?? null,
            vms,
          })
        }
        existingRanges.sort((a, b) => {
          if (a.alreadyAttached !== b.alreadyAttached) return a.alreadyAttached ? 1 : -1
          const aDeployed = a.rangeState === "SUCCESS" || a.vmCount > 0 ? 1 : 0
          const bDeployed = b.rangeState === "SUCCESS" || b.vmCount > 0 ? 1 : 0
          if (aDeployed !== bDeployed) return bDeployed - aDeployed
          return a.rangeId.localeCompare(b.rangeId)
        })
      }
    }

    if (opts.isAdmin && bpRes && bpRes.data) {
      const normalized = consolidateBlueprintList(normalizeBlueprintList(bpRes.data))
      blueprints = rankExerciseBlueprints(
        normalized.map((c) => ({
          id: c.primaryId,
          name: c.displayName,
          description: c.description,
          sourceID: c.blueprint.sourceID,
        })),
      )
      const named = new Set(listExerciseScenarios().map((s) => summarizeScenario(s).blueprint.split("/").pop()))
      blueprints = await Promise.all(
        blueprints.map(async (bp, i) => {
          // Other blueprints are estimated when someone picks one.
          if (!bp.recommended && !isControlZoneBlueprint(bp) && !named.has(bp.id.split("/").pop()) && i > 0) return bp
          try {
            const estimate = await blueprintEstimate(bp.id, serviceApiKey)
            if (!estimate) return bp
            return { ...bp, ramGb: estimate.ramGb, cpus: estimate.cpus, vmCount: estimate.vmCount }
          } catch {
            return bp
          }
        }),
      )
    }

    if (opts.isAdmin && !EXERCISE_HOTCLONE_ENABLED) {
      hotclone = { pluginReady: false, pluginProblem: EXERCISE_HOTCLONE_BLOCKED_MESSAGE, recommendedSourceId: null, sources: [] }
    } else if (opts.isAdmin) {
      const rankedSources = hcCatalog ? rankExerciseHotcloneSources(hcCatalog.items) : []
      const pluginReady = Boolean(hcPlugin?.ready ?? hcCatalog?.pluginReady)
      hotclone = {
        pluginReady,
        pluginProblem: pluginReady
          ? null
          : hcPlugin?.problem || "Hot Clone is not ready on the Ludus host yet.",
        recommendedSourceId: rankedSources[0]?.id ?? null,
        sources: rankedSources,
      }
    }
  }

  let proxmoxServiceCredsReady = false
  let proxmoxServiceError: string | null = null
  try {
    resolveExerciseProxmoxCredentials()
    proxmoxServiceCredsReady = true
  } catch (err) {
    proxmoxServiceError = err instanceof Error ? err.message : "Proxmox service credentials not configured."
  }

  const parsedDefault = parseScenarioYaml(DEFAULT_TRAINING_SCENARIO_YAML)
  const scenarios = listExerciseScenarios().map(summarizeScenario)
  const teamBlueprints = blueprints.filter((b) => !isControlZoneBlueprint(b))
  const recommendedBlueprint = teamBlueprints.find((b) => b.recommended) ?? teamBlueprints[0] ?? null
  const hostResources = opts.isAdmin ? await summarizeHostResources() : null

  // Detect Control Zone blueprint and any existing Control Zone range (dedicated Caldera range
  // without Blue IT VMs, or already linked as an exercise's controlRangeId).
  const { detectedRanges: detectedControlRanges, recommendedRangeId: recommendedControlRangeId } =
    detectControlZoneRanges(
      existingRanges,
      existingExercises.map((ex) => ex.controlRangeId ?? ""),
    )
  for (const range of existingRanges) {
    if (detectedControlRanges.some((c) => c.rangeId === range.rangeId)) range.attachBlocked = controlZoneMessage(range.rangeId)
  }
  const controlZoneBlueprint =
    blueprints.find(isControlZoneBlueprint) ?? null
  const usedRangeIdList = [...usedRangeIds].sort()
  const controlZone = {
    blueprintInstalled: Boolean(controlZoneBlueprint),
    blueprintId: controlZoneBlueprint?.id ?? null,
    detectedRanges: detectedControlRanges,
    recommendedRangeId: recommendedControlRangeId,
    suggestedNewRangeId: generateNextRangeId(usedRangeIdList, "CTRL", 1),
  }

  return {
    suggestedExerciseName,
    recommendedBlueprintId: recommendedBlueprint?.id ?? null,
    users,
    blueprints: teamBlueprints,
    hotclone,
    controlZone,
    existingRanges,
    usedRangeIds: usedRangeIdList,
    scenarios,
    builtInDefaultScenario: {
      name: parsedDefault.name,
      description: parsedDefault.description,
      blueprint: recommendedBlueprint?.id || parsedDefault.blueprint,
      startingScore: parsedDefault.startingScore,
      checkIntervalSeconds: parsedDefault.checkIntervalSeconds,
      effectCount: parsedDefault.effects.length,
      injectCount: parsedDefault.injects.length,
    },
    injectTemplates: EXERCISE_INJECT_TEMPLATES,
    preflight: {
      ludusServiceKeyReady: Boolean(serviceApiKey),
      proxmoxServiceCredsReady,
      proxmoxServiceError,
      trainingBlueprintInstalled: blueprints.some((b) => b.recommended),
      controlZoneReady: recommendedControlRangeId !== null,
      hotcloneReady: hotclone.pluginReady && hotclone.sources.length > 0,
      nonAdminUsersCount: users.filter((u) => !u.isAdmin).length,
    },
    hostResources,
  }
}
