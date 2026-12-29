import "server-only"

import { getAdminData } from "@/lib/admin/admin-data"
import { consolidateBlueprintList } from "@/lib/blueprints/blueprint-list-consolidate"
import { normalizeBlueprintList } from "@/lib/blueprints/blueprint-list-normalize"
import { getDb } from "@/lib/core/db"
import { isLudusRangeRouterVmName } from "@/lib/ludus/ludus-range-router-vm"
import { ludusRequest } from "@/lib/ludus/ludus-client"
import { listExerciseScenarios } from "@/lib/exercise/gateway-store"
import {
  EXERCISE_INJECT_TEMPLATES,
  isHotcloneRangeId,
  isInternalExerciseSystemUser,
  rankExerciseBlueprints,
  suggestExerciseName,
  type ExerciseBlueprintOption,
  type ExerciseExistingRangeOption,
  type ExerciseScenarioSummary,
  type ExerciseSetupOptions,
  type ExerciseUserOption,
} from "@/lib/exercise/options-helpers"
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

/**
 * Assemble live autopopulation options for the Exercise Setup Wizard and
 * Slots & Cells management panels from Ludus, SQLite, and LUX settings.
 */
export async function loadExerciseSetupOptions(opts: {
  isAdmin: boolean
  fallbackAdminApiKey?: string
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

  if (serviceApiKey) {
    const [adminData, bpRes] = await Promise.all([
      getAdminData(serviceApiKey).catch(() => null),
      opts.isAdmin
        ? ludusRequest<unknown>("/blueprints", { apiKey: serviceApiKey }).catch(() => ({
            data: null,
            error: "unavailable",
          }))
        : Promise.resolve({ data: null, error: null }),
    ])

    if (adminData) {
      users = adminData.users
        .filter((u) => u.userID && !isInternalExerciseSystemUser(u.userID))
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
          // Put non-admin exercise participants first, then admins alphabetically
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
              const rawIp = typeof v.ip === "string" && v.ip.trim() && v.ip.trim().toLowerCase() !== "null" ? v.ip.trim() : null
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

          existingRanges.push({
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
  const recommendedBlueprint = blueprints.find((b) => b.recommended) ?? blueprints[0] ?? null

  return {
    suggestedExerciseName,
    recommendedBlueprintId: recommendedBlueprint?.id ?? null,
    users,
    blueprints,
    existingRanges,
    usedRangeIds: [...usedRangeIds].sort(),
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
      nonAdminUsersCount: users.filter((u) => !u.isAdmin).length,
    },
  }
}
