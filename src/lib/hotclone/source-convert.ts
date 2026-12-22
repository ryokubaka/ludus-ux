/**
 * Convert an existing deployed Blueprint or GOAD range (from any user) into a fresh
 * `HC*` Hot Clone source range owned by the `hotclone` operator user via full clone
 * and guest re-addressing. The user's original range is never modified.
 */
import "server-only"
import { randomUUID } from "node:crypto"
import { getAdminData } from "@/lib/admin/admin-data"
import { fetchPbRangeStatus } from "@/lib/core/pocketbase-client"
import { ludusBlueprintPath } from "@/lib/blueprints/blueprint-api-path"
import { mapWithConcurrency } from "@/lib/core/concurrency"
import { resolveGoadPath } from "@/lib/core/runtime-paths"
import type { GoadInstance, RangeObject } from "@/lib/core/types"
import { applyMemberDomains, buildGoadDirectory, learnGoadDomains } from "@/lib/goad/goad-domain-map"
import {
  getAllInstanceRangesLocal,
  getInstanceIdForRange,
  setInstanceRangeLocal,
} from "@/lib/goad/goad-instance-range-store"
import { invalidateGoadInstanceCache, isGoadConfigured, listGoadInstances, readGoadDomainSources } from "@/lib/goad/goad-ssh"
import { isGoadCatalogName } from "@/lib/goad/goad-wizard-args"
import { callerCanUseBlueprint, type HotcloneCaller } from "@/lib/hotclone/access"
import { evaluateConversionCompatibility } from "@/lib/hotclone/compat"
import {
  HOTCLONE_DEPLOY_TAGS,
  HOTCLONE_MAX_CLONE_VMS,
  HOTCLONE_MEMORY_HEADROOM_MB,
  HOTCLONE_SOURCE_RANGE_ID,
  HOTCLONE_TARGET_RANGE_ID,
  HOTCLONE_VMID_MIN,
} from "@/lib/hotclone/constants"
import { HotcloneError, isHotcloneError } from "@/lib/hotclone/errors"
import { newGoadInstanceId, unregisterGoadClone } from "@/lib/hotclone/goad-workspace"
import {
  HOTCLONE_CLEANUP_OK,
  HOTCLONE_READDRESS_OK,
  linuxReaddressScript,
  windowsReaddressScript,
  windowsStaleNetworkScript,
} from "@/lib/hotclone/guest-scripts"
import {
  findMissingAnsibleRequirementsServer,
  installMissingAnsibleRequirementsServer,
} from "@/lib/ansible/ansible-requirements-server"
import {
  extractConfigRoleRefs,
  roleRefToRequirements,
  type BlueprintRequirement,
} from "@/lib/blueprints/blueprint-dependencies"
import { ensureHotcloneOperator, HOTCLONE_USERNAME } from "@/lib/hotclone/hotclone-operator"
import { hostOps } from "@/lib/hotclone/host-ops"
import { parseCloneOutput } from "@/lib/hotclone/host-parse"
import { emitJobEvent } from "@/lib/hotclone/job-log"
import { finishJob, kickJobs, withHostCloneLock, type HotcloneJobContext } from "@/lib/hotclone/job-runner"
import {
  createRangeForOwner,
  deleteRangeAndWait,
  deployRange,
  getRange,
  getRangeConfigYaml,
  putRangeConfigYaml,
  rangeExists,
  readRangeLogsTail,
  waitRangeSettled,
} from "@/lib/hotclone/ludus-range"
import { buildPlanDraft, rangeBridgeKind } from "@/lib/hotclone/plan"
import { getPluginStatus } from "@/lib/hotclone/plugin-service"
import {
  blueprintMatchesExistingConfig,
  buildTargetRangeConfig,
  cloneMembersFromConfig,
  deriveDnsPlanFromGoadDirectory,
  deriveDnsPlanFromLudusConfig,
  hashConfig,
  isRouterVmName,
  stripRolesFromRangeConfig,
} from "@/lib/hotclone/range-config"
import { hotcloneSourceRangeId } from "@/lib/hotclone/source-range-id"
import {
  getJobInternal,
  getSource,
  getSourceByRangeId,
  insertJob,
  insertSource,
  listAllCloneRangeIds,
  listSources,
  publishSourceExclusive,
  retireSourceForSuccessor,
  saveJobState,
  sortedExtensions,
  sourceMatchKey,
  updateJob,
  updateSource,
} from "@/lib/hotclone/store"
import {
  HOTCLONE_SOURCE_CONVERT_STEPS,
  type HotcloneCompatIssue,
  type HotcloneConversionCandidate,
  type HotcloneConversionCandidateFilter,
  type HotcloneConversionCandidatesResponse,
  type HotcloneConversionPreflightResponse,
  type HotcloneDnsPlan,
  type HotcloneGuestShell,
  type HotcloneHostFacts,
  type HotcloneSourceConvertPayload,
  type HotcloneSourceConvertState,
  type HotcloneSourceConvertStep,
  type HotcloneSourceCreateResponse,
  type HotcloneSourceKind,
} from "@/lib/hotclone/types"
import { reconcilePbAfterFollowOnLudusDeploy } from "@/lib/goad/goad-ludus-reconcile"
import { ludusRequest } from "@/lib/ludus/ludus-client"
import { ensureLudusPlatformAnsibleRequirements } from "@/lib/ludus/ludus-platform-ansible-requirements"
import { isLudusRangeRouterVmName } from "@/lib/ludus/ludus-range-router-vm"
import { routerTemplateBlockMessage } from "@/lib/ludus/ludus-router-template"
import { assertRouterTemplateReady } from "@/lib/ludus/ludus-router-template-assert"
import { ensureRangeDeployHostPatches } from "@/lib/range/range-deploy-host-patches"
import { removeOwnership, setOwnership } from "@/lib/range/range-ownership-store"
import { getSettings } from "@/lib/settings/settings-store"
import { rootPasswordCredsIfSet } from "@/lib/ssh/root-ssh-auth"
import { logAndSafeError } from "@/lib/ui/safe-client-error"

const SOURCE_RANGE_DESCRIPTION = "Managed by LUX. Do not deploy, edit, or delete this range by hand."
const GUEST_CONCURRENCY = 4
const IN_FLIGHT = new Set(["DEPLOYING", "WAITING"])

export const sourceConvertTiming = {
  hostJobPollMs: 5_000,
  busyRetryMs: 10_000,
  busyMaxMs: 10 * 60_000,
  readdressAttempts: 6,
  readdressRetryMs: 20_000,
  gateAttempts: 6,
  gateRetryMs: 10_000,
  guestAgentSettleMs: 5_000,
  guestAgentSettleAttempts: 12,
  cleanupAttempts: 5,
  cleanupRetryMs: 30_000,
  hostWaitMaxMs: 60 * 60_000,
  probeAttempts: 24,
  probeRetryMs: 5_000,
  deployRetryDelayMs: 15_000,
}

export interface ConversionPreflightInput {
  kind: HotcloneSourceKind
  rangeId: string
  blueprintId?: string
  lab?: string
  extensions?: string[]
}

export interface ConversionStartInput extends ConversionPreflightInput {
  label: string
  publish: boolean
  replacesSourceId: string | null
  generation: number
}

interface InternalPreflight {
  response: HotcloneConversionPreflightResponse
  range: RangeObject | null
  configYaml: string | null
  facts: HotcloneHostFacts | null
  dnsPlan: HotcloneDnsPlan
  blueprintYaml: string | null
  goadInstanceId: string | null
  goadLab: string | null
  goadExtensions: string[]
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function isNonBandVmid(vmid: number): boolean {
  return Number.isInteger(vmid) && vmid >= 100 && vmid < HOTCLONE_VMID_MIN
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

function st(ctx: HotcloneJobContext): HotcloneSourceConvertState {
  return (getJobInternal(ctx.job.id)?.state ?? ctx.job.state) as HotcloneSourceConvertState
}

function patchState(ctx: HotcloneJobContext, patch: Partial<HotcloneSourceConvertState>): HotcloneSourceConvertState {
  return saveJobState<HotcloneSourceConvertState>(ctx.job.id, (prev) => ({ ...prev, ...patch }))
}

function checkCancel(ctx: HotcloneJobContext): void {
  if (ctx.cancelled()) throw new HotcloneError("cancelled", "Cancelled.")
}

const TESTING_MODE_CONVERT_REASON = "Testing mode is on for this range. Turn off testing mode before converting."

/** Live testing-mode read. PocketBase is authoritative; Ludus is the fallback. */
async function originalRangeTestingEnabled(rangeId: string, apiKey: string): Promise<boolean> {
  const pb = await fetchPbRangeStatus(rangeId)
  if (pb && typeof pb.testingEnabled === "boolean") return pb.testingEnabled
  const range = await getRange(apiKey, rangeId)
  return range.testingEnabled === true
}

async function assertOriginalRangeNotTesting(rangeId: string, apiKey: string): Promise<void> {
  if (await originalRangeTestingEnabled(rangeId, apiKey)) {
    throw new HotcloneError("source_incompatible", TESTING_MODE_CONVERT_REASON)
  }
}

async function readBlueprintConfig(apiKey: string, blueprintId: string): Promise<string> {
  const res = await ludusRequest<unknown>(ludusBlueprintPath(blueprintId, "config"), { apiKey })
  if (res.error || res.status >= 400) {
    throw new HotcloneError("ludus_error", `Ludus could not read the blueprint config: ${(res.error || `HTTP ${res.status}`).slice(0, 200)}`)
  }
  const data = res.data
  if (typeof data === "string") return data
  if (data && typeof data === "object" && typeof (data as { result?: unknown }).result === "string") {
    return (data as { result: string }).result
  }
  throw new HotcloneError("ludus_error", "Ludus returned no config for that blueprint.")
}

async function newSourceRangeId(apiKey: string, kind: HotcloneSourceKind, lab?: string | null): Promise<string> {
  for (let attempt = 0; attempt < 8; attempt++) {
    const rangeId = hotcloneSourceRangeId(kind, lab)
    if (getSourceByRangeId(rangeId)) continue
    if (await rangeExists(apiKey, rangeId)) continue
    return rangeId
  }
  throw new HotcloneError("target_exists", "Could not find a free HC* range ID for the new source. Try again.")
}

async function listGoadInstancesSafe(): Promise<GoadInstance[]> {
  if (!isGoadConfigured()) return []
  try {
    return await listGoadInstances(rootPasswordCredsIfSet(getSettings()))
  } catch {
    return []
  }
}

async function resolveGoadInstanceForRange(
  rangeId: string,
  rangeNumber: number | null | undefined,
  instances?: GoadInstance[],
): Promise<GoadInstance | null> {
  const list = instances ?? (await listGoadInstancesSafe())
  const localId = getInstanceIdForRange(rangeId)
  if (localId) {
    const found = list.find((i) => i.instanceId === localId)
    if (found) return found
  }
  const byRange = list.find((i) => i.ludusRangeId === rangeId)
  if (byRange) {
    setInstanceRangeLocal(byRange.instanceId, rangeId)
    return byRange
  }
  if (rangeNumber != null) {
    const byIp = list.find((i) => i.ipRange && i.ipRange.split(".")[1] === String(rangeNumber))
    if (byIp) {
      setInstanceRangeLocal(byIp.instanceId, rangeId)
      return byIp
    }
  }
  return null
}

/**
 * Lists all users' ranges in Ludus with fast eligibility reasons for converting into a
 * fresh `HC*` Hot Clone source. Explicitly allows user default ranges and prior Hot Clones.
 */
export async function listConversionCandidates(
  caller: HotcloneCaller,
  opts: { kind?: HotcloneConversionCandidateFilter; lab?: string } = {},
): Promise<HotcloneConversionCandidatesResponse> {
  const filterKind: HotcloneConversionCandidateFilter = opts.kind ?? "all"
  const [adminData, goadInstances] = await Promise.all([
    getAdminData(caller.apiKey),
    listGoadInstancesSafe(),
  ])

  const existingSourceRangeIds = new Set(listSources().map((s) => s.rangeId))
  const priorHotcloneRangeIds = listAllCloneRangeIds()
  const localRangeByInstance = getAllInstanceRangesLocal()
  const goadByRangeId = new Map<string, GoadInstance>()
  const goadByRangeNumber = new Map<number, GoadInstance>()

  for (const inst of goadInstances) {
    const linked = inst.ludusRangeId || localRangeByInstance.get(inst.instanceId)
    if (linked && !goadByRangeId.has(linked)) goadByRangeId.set(linked, inst)
    const oct = Number(inst.ipRange?.split(".")[1])
    if (Number.isInteger(oct) && oct >= 1 && oct <= 255 && !goadByRangeNumber.has(oct)) {
      goadByRangeNumber.set(oct, inst)
    }
  }

  const usersById = new Map(adminData.users.map((u) => [u.userID.toLowerCase(), u]))
  const candidates: HotcloneConversionCandidate[] = []

  for (const range of adminData.ranges) {
    const rangeId = (range.rangeID || "").trim()
    if (!rangeId) continue
    const alreadySource = existingSourceRangeIds.has(rangeId)

    const ownerUserId = (
      adminData.ownership[rangeId] ||
      range.userID ||
      adminData.users.find((u) => u.userID.toLowerCase() === rangeId.toLowerCase())?.userID ||
      ""
    ).trim()
    const userObj = ownerUserId ? usersById.get(ownerUserId.toLowerCase()) : undefined
    const ownerUsername = (userObj?.proxmoxUsername || userObj?.name || ownerUserId || "unknown").trim()
    const isDefaultRange = !!ownerUserId && rangeId.toLowerCase() === ownerUserId.toLowerCase()
    const isPriorHotclone = priorHotcloneRangeIds.has(rangeId)

    const vms = Array.isArray(range.VMs) ? range.VMs : Array.isArray(range.vms) ? range.vms : []
    const nonRouterVms = vms.filter((vm) => !isLudusRangeRouterVmName(vm.name || ""))
    const runningVmCount = nonRouterVms.filter((vm) => vm.poweredOn).length
    const rangeState = String(range.rangeState ?? "").trim().toUpperCase()
    const rangeNumber = Number.isInteger(range.rangeNumber) ? range.rangeNumber : null
    const testingEnabled = range.testingEnabled === true

    const goad =
      goadByRangeId.get(rangeId) ??
      (rangeNumber != null ? goadByRangeNumber.get(rangeNumber) : undefined) ??
      null

    const reasons: string[] = []
    if (alreadySource) {
      reasons.push("This range is already a Hot Clone source.")
    }
    if (rangeState !== "SUCCESS") {
      reasons.push(`Range state is ${rangeState || "unknown"} (must be SUCCESS).`)
    }
    if (testingEnabled) {
      reasons.push("Testing mode is enabled. Disable testing mode first.")
    }
    if (rangeNumber == null || rangeNumber < 1 || rangeNumber > 255) {
      reasons.push(`Range number ${rangeNumber ?? "unknown"} is outside 1-255.`)
    }
    if (nonRouterVms.length === 0) {
      reasons.push("Range has no deployed non-router VMs.")
    } else if (nonRouterVms.length > HOTCLONE_MAX_CLONE_VMS) {
      reasons.push(`Range has ${nonRouterVms.length} VMs (Hot Clone supports at most ${HOTCLONE_MAX_CLONE_VMS}).`)
    }

    if (filterKind === "goad") {
      if (!goad) {
        reasons.push("Not a GOAD range (no linked GOAD workspace).")
      } else if (opts.lab && goad.lab !== opts.lab) {
        reasons.push(`Linked to GOAD lab "${goad.lab}", not "${opts.lab}".`)
      }
    } else if (filterKind === "blueprint") {
      if (goad) {
        reasons.push(`This is a GOAD range (${goad.lab}). Switch to GOAD source to convert it.`)
      }
    } else if (opts.lab && goad && goad.lab !== opts.lab) {
      reasons.push(`Linked to GOAD lab "${goad.lab}", not "${opts.lab}".`)
    }

    const detectedKind: HotcloneSourceKind = goad ? "goad" : "blueprint"

    candidates.push({
      rangeId,
      rangeName: (range.name || rangeId).trim(),
      rangeNumber,
      rangeState,
      testingEnabled,
      ownerUsername,
      ownerUserId,
      isDefaultRange,
      isPriorHotclone,
      detectedKind,
      vmCount: nonRouterVms.length,
      runningVmCount,
      goadInstanceId: goad?.instanceId ?? null,
      goadLab: goad?.lab ?? null,
      goadExtensions: goad ? sortedExtensions(goad.extensions ?? []) : [],
      eligible: reasons.length === 0,
      reasons,
    })
  }

  candidates.sort((a, b) => {
    if (a.eligible !== b.eligible) return a.eligible ? -1 : 1
    return a.rangeId.localeCompare(b.rangeId)
  })
  return { candidates }
}

async function runConversionPreflight(
  caller: HotcloneCaller,
  input: ConversionPreflightInput,
): Promise<InternalPreflight> {
  const rangeId = input.rangeId.trim()
  if (!HOTCLONE_TARGET_RANGE_ID.test(rangeId) && !HOTCLONE_SOURCE_RANGE_ID.test(rangeId)) {
    throw new HotcloneError("target_invalid", "That range ID is not valid.")
  }

  const blockers: HotcloneCompatIssue[] = []
  const warnings: HotcloneCompatIssue[] = []
  const block = (code: string, vm: string | null, message: string) => blockers.push({ code, vm, message })

  if (getSourceByRangeId(rangeId)) {
    block("already_source", null, `Range ${rangeId} is already a Hot Clone source.`)
  }

  // Independent host and Ludus reads. Eligibility still requires every result.
  const [plugin, rangeRead, configRead, factsRead, goadInstances] = await Promise.all([
    getPluginStatus(),
    getRange(caller.apiKey, rangeId).then(
      (value) => ({ ok: true as const, value }),
      (err: unknown) => ({ ok: false as const, err }),
    ),
    getRangeConfigYaml(caller.apiKey, rangeId).then(
      (value) => ({ ok: true as const, value }),
      (err: unknown) => ({ ok: false as const, err }),
    ),
    hostOps.facts(rangeId).then(
      (value) => ({ ok: true as const, value }),
      (err: unknown) => ({ ok: false as const, err }),
    ),
    listGoadInstancesSafe(),
  ])
  if (!plugin.ready) {
    block("plugin_not_ready", null, plugin.problem ?? "The Hot Clone plugin is not ready on the Ludus host.")
  }

  let range: RangeObject | null = null
  if (rangeRead.ok) range = rangeRead.value
  else {
    block("range_not_found", null, isHotcloneError(rangeRead.err) ? rangeRead.err.message : `Range ${rangeId} could not be read from Ludus.`)
  }

  let configYaml: string | null = null
  if (range) {
    if (configRead.ok) configYaml = configRead.value
    else {
      block("config_unreadable", null, isHotcloneError(configRead.err) ? configRead.err.message : `Could not read range-config.yml for ${rangeId}.`)
    }
  }

  let facts: HotcloneHostFacts | null = null
  if (range) {
    if (factsRead.ok) facts = factsRead.value
    else {
      block("host_facts_failed", null, isHotcloneError(factsRead.err) ? factsRead.err.message : `Could not inspect Proxmox pool ${rangeId}.`)
    }
  }

  let blueprintYaml: string | null = null
  let goadInstanceId: string | null = null
  let goadLab: string | null = null
  let goadExtensions: string[] = []
  let dnsPlan: HotcloneDnsPlan = []

  const routerCheckPromise = configYaml
    ? assertRouterTemplateReady(caller.apiKey, { configYaml })
    : Promise.resolve(null)

  if (input.kind === "blueprint") {
    const blueprintId = (input.blueprintId ?? "").trim()
    if (blueprintId) {
      if (!(await callerCanUseBlueprint(caller, blueprintId, { fresh: true }))) {
        block("blueprint_not_found", null, "That blueprint is not in your Ludus account.")
      } else {
        try {
          blueprintYaml = await readBlueprintConfig(caller.apiKey, blueprintId)
        } catch (err) {
          block("blueprint_unreadable", null, isHotcloneError(err) ? err.message : "Could not read the blueprint config.")
        }
      }
    }
    const goad = range ? await resolveGoadInstanceForRange(rangeId, range.rangeNumber, goadInstances) : null
    if (goad) {
      block("goad_range_as_blueprint", null, `Range ${rangeId} is a GOAD range (${goad.lab}). Convert it as a GOAD source instead.`)
    }
    if (blueprintYaml && configYaml) {
      const match = blueprintMatchesExistingConfig(blueprintYaml, configYaml, rangeId)
      if (!match.ok) {
        block("blueprint_mismatch", null, match.reason ?? "This range does not match the selected blueprint.")
      }
    }
    if (configYaml) dnsPlan = deriveDnsPlanFromLudusConfig(configYaml)
  } else {
    if (!isGoadConfigured()) {
      block("goad_not_configured", null, "GOAD is not configured on this LUX server.")
    }
    const goad = range ? await resolveGoadInstanceForRange(rangeId, range.rangeNumber, goadInstances) : null
    if (!goad) {
      block(
        "goad_workspace_missing",
        null,
        `No GOAD workspace is linked to range ${rangeId}. Only deployed GOAD ranges can be converted as GOAD sources.`,
      )
    } else {
      goadInstanceId = goad.instanceId
      goadLab = goad.lab
      goadExtensions = sortedExtensions(goad.extensions ?? [])
      const wantLab = (input.lab ?? "").trim()
      if (wantLab && wantLab !== goad.lab) {
        block("goad_lab_mismatch", null, `Range ${rangeId} is linked to GOAD lab "${goad.lab}", not "${wantLab}".`)
      }
      if (configYaml && goadLab) {
        try {
          const raw = await readGoadDomainSources(goadLab, goadExtensions)
          const learned = learnGoadDomains(
            applyMemberDomains(raw.hosts, raw.joins),
            raw.domains,
            raw.plays,
            raw.inventory,
            raw.groups,
          )
          dnsPlan = deriveDnsPlanFromGoadDirectory(configYaml, buildGoadDirectory(learned.hosts, learned.domains))
        } catch (err) {
          block("goad_dns_failed", null, `Could not read GOAD lab metadata for ${goadLab}: ${errorText(err)}`)
        }
      }
    }
  }

  let targetStorage: string | null = null
  let migratesStorage = false
  let vmCount = 0
  let runningVmCount = 0
  let stoppedVmCount = 0

  if (range && configYaml && facts) {
    const compat = evaluateConversionCompatibility({
      facts,
      configYaml,
      sourceRangeId: rangeId,
      rangeNumber: range.rangeNumber,
      plugin,
      testingEnabled: range.testingEnabled === true,
      rangeState: String(range.rangeState ?? "").trim().toUpperCase(),
      dnsPlan,
    })
    blockers.push(...compat.blockers)
    warnings.push(...compat.warnings)
    targetStorage = compat.targetStorage
    migratesStorage = compat.migratesStorage
    vmCount = compat.vmCount
    runningVmCount = compat.runningVmCount
    stoppedVmCount = compat.stoppedVmCount

    const memberCheck = cloneMembersFromConfig(configYaml, facts, dnsPlan)
    for (const msg of memberCheck.errors) block("config_member", null, msg)

    // Up-front host RAM check so low-memory hosts are caught before creating ranges or cloning disks.
    const memberIds = new Set(memberCheck.members.map((m) => m.sourceVmid))
    const totalRamMb = facts.vms
      .filter((vm) => memberIds.has(vm.vmid))
      .reduce((sum, vm) => sum + (vm.memoryMb || 0), 0)
    const needMb = totalRamMb + HOTCLONE_MEMORY_HEADROOM_MB
    if (totalRamMb > 0 && facts.memAvailableMb < needMb) {
      block(
        "insufficient_memory",
        null,
        `The Ludus host has ${facts.memAvailableMb} MB of free memory. Starting the converted source needs ${needMb} MB (${totalRamMb} MB for VMs + ${HOTCLONE_MEMORY_HEADROOM_MB} MB headroom).`,
      )
    }

    const routerCheck = await routerCheckPromise
    if (routerCheck && !routerCheck.ok) {
      block("router_template_missing", null, routerTemplateBlockMessage(routerCheck))
    }

    const roleRefs = extractConfigRoleRefs(configYaml)
    if (roleRefs.length > 0) {
      const preview = roleRefs.slice(0, 4).join(", ") + (roleRefs.length > 4 ? ", …" : "")
      warnings.push({
        code: "ansible_roles_auto_sync",
        vm: null,
        message: `Config references ${roleRefs.length} Ansible role${roleRefs.length === 1 ? "" : "s"} (${preview}). LUX will automatically sync them to ${HOTCLONE_USERNAME} (or omit custom roles that cannot be installed, since cloned VMs already have them applied).`,
      })
    }
  }

  return {
    response: {
      rangeId,
      kind: input.kind,
      eligible: blockers.length === 0,
      blockers,
      warnings,
      targetStorage,
      migratesStorage,
      vmCount,
      runningVmCount,
      stoppedVmCount,
      goadInstanceId,
      goadLab,
      goadExtensions,
    },
    range,
    configYaml,
    facts,
    dnsPlan,
    blueprintYaml,
    goadInstanceId,
    goadLab,
    goadExtensions,
  }
}

/** `GET /api/hotclone/sources/preflight`. Full server-side eligibility check before conversion. */
export async function preflightSourceConversion(
  caller: HotcloneCaller,
  input: ConversionPreflightInput,
): Promise<HotcloneConversionPreflightResponse> {
  return (await runConversionPreflight(caller, input)).response
}

async function assertPluginReady(): Promise<void> {
  const status = await getPluginStatus()
  if (!status.ready) {
    throw new HotcloneError("plugin_not_installed", status.problem ?? "pve-hotclone is not ready on the Ludus host. Open Settings → Host Tools.")
  }
}

/**
 * Validates eligibility upfront, creates a fresh `HC*` source row + `source_convert` job owned by
 * the `hotclone` operator user, and queues the background full-clone + re-addressing pipeline.
 */
export async function startSourceConversion(
  caller: HotcloneCaller,
  input: ConversionStartInput,
): Promise<HotcloneSourceCreateResponse> {
  await assertPluginReady()
  const preflight = await runConversionPreflight(caller, input)
  if (!preflight.response.eligible || !preflight.range || !preflight.configYaml || !preflight.response.targetStorage) {
    const summary = preflight.response.blockers.map((b) => b.message).join(" ") || "This range cannot be converted to a Hot Clone source."
    throw new HotcloneError("source_incompatible", summary, undefined, {
      blockers: preflight.response.blockers,
    })
  }

  const goadLab = input.kind === "goad" ? (preflight.goadLab ?? (input.lab ?? "").trim()) : null
  const goadExtensions = input.kind === "goad" ? preflight.goadExtensions : []
  if (input.kind === "goad" && (!goadLab || !isGoadCatalogName(goadLab) || goadExtensions.some((e) => !isGoadCatalogName(e)))) {
    throw new HotcloneError("bad_request", "Invalid GOAD lab or extension name.")
  }

  const operator = await ensureHotcloneOperator(caller.apiKey)
  const targetRangeId = await newSourceRangeId(operator.apiKey, input.kind, goadLab)
  const blueprintId = input.kind === "blueprint" ? ((input.blueprintId ?? "").trim() || null) : null
  const matchKey =
    input.kind === "goad"
      ? sourceMatchKey({ kind: "goad", lab: goadLab!, extensions: goadExtensions })
      : blueprintId
        ? sourceMatchKey({ kind: "blueprint", blueprintId })
        : `range:${targetRangeId}`

  const source = insertSource({
    kind: input.kind,
    blueprintId,
    goadLab,
    goadExtensions,
    matchKey,
    label: input.label,
    rangeId: targetRangeId,
    ownerUsername: HOTCLONE_USERNAME,
    ownerUserId: operator.userId,
    status: "deploying",
    published: false,
    replacesSourceId: input.replacesSourceId,
    generation: input.generation,
    contentHash: preflight.blueprintYaml ? hashConfig(preflight.blueprintYaml) : null,
  })

  const payload: HotcloneSourceConvertPayload = {
    kind: input.kind,
    sourceRangeId: preflight.response.rangeId,
    sourceRangeNumber: preflight.range.rangeNumber,
    targetRangeId,
    sourceConfigYaml: preflight.configYaml,
    dnsPlan: preflight.dnsPlan,
    targetStorage: preflight.response.targetStorage,
    operatorLinuxUser: operator.linuxUser,
    blueprintId,
    goadLab,
    goadExtensions,
    sourceGoadInstanceId: preflight.goadInstanceId,
    publish: input.publish,
    replacesSourceId: input.replacesSourceId,
  }

  const job = insertJob({
    kind: "source_convert",
    sourceId: source.id,
    username: HOTCLONE_USERNAME,
    actorUsername: caller.actorUsername,
    targetRangeId,
    payload,
    apiKey: operator.apiKey,
    assignApiKey: caller.apiKey,
    stepTotal: HOTCLONE_SOURCE_CONVERT_STEPS.length,
  })
  kickJobs()
  return { source: getSource(source.id) ?? source, jobId: job.id }
}

// ── Background job & rollback ────────────────────────────────────────────────

type ConvertMember = NonNullable<HotcloneSourceConvertState["members"]>[number]

async function retryWhileBusy<T>(fn: () => Promise<T>, onWait: () => void): Promise<T> {
  const deadline = Date.now() + sourceConvertTiming.busyMaxMs
  for (;;) {
    try {
      return await fn()
    } catch (err) {
      if (isHotcloneError(err) && err.code === "plugin_busy" && Date.now() < deadline) {
        onWait()
        await sleep(sourceConvertTiming.busyRetryMs)
        continue
      }
      throw err
    }
  }
}

async function readFullCloneOutput(hostJobUuid: string): Promise<{ text: string; rc: number | null }> {
  let offset = 0
  let text = ""
  let rc: number | null = null
  for (let i = 0; i < 64; i++) {
    const res = await hostOps.cloneStatus(hostJobUuid, offset)
    rc = res.rc
    text += res.chunk
    offset += Buffer.byteLength(res.chunk, "utf8")
    if (offset >= res.bytes || res.chunk.length === 0) break
  }
  return { text, rc }
}

async function waitForHostJob(hostJobUuid: string): Promise<"done" | "missing" | null> {
  const deadline = Date.now() + sourceConvertTiming.hostWaitMaxMs
  while (Date.now() < deadline) {
    try {
      const res = await hostOps.cloneStatus(hostJobUuid, 0)
      if (res.state === "done" || res.state === "missing") return res.state
    } catch {
      // Transient host hiccup; retry until deadline.
    }
    await sleep(sourceConvertTiming.hostJobPollMs)
  }
  return null
}

async function assertNoSourceAddresses(
  jobUuid: string,
  tgt: string,
  vmids: number[],
  srcOctet: number,
  tgtOctet: number,
): Promise<void> {
  const prefix = srcOctet === tgtOctet ? null : `10.${srcOctet}.`
  let silent: number[] = []
  for (let attempt = 1; attempt <= sourceConvertTiming.gateAttempts; attempt++) {
    const rows = await hostOps.sourceGuestAddresses(jobUuid, tgt, vmids)
    const byVmid = new Map(rows.map((r) => [r.vmid, r]))
    const holding: string[] = []
    silent = []
    for (const vmid of vmids) {
      const row = byVmid.get(vmid)
      if (!row || !row.agentOk) {
        silent.push(vmid)
        continue
      }
      const bad = prefix ? row.ips.filter((ip) => ip.startsWith(prefix)) : []
      if (bad.length > 0) holding.push(`VM ${vmid} (${bad.join(", ")})`)
    }
    if (holding.length === 0 && silent.length === 0) return
    if (attempt < sourceConvertTiming.gateAttempts) {
      await sleep(sourceConvertTiming.gateRetryMs)
      continue
    }
    if (holding.length > 0) {
      throw new HotcloneError(
        "guest_readdress_failed",
        `These converted VMs still hold a source range address: ${holding.join("; ")}. Ludus was not started, so the original range is untouched.`,
      )
    }
  }
  throw new HotcloneError(
    "guest_readdress_failed",
    `The guest agent did not answer on VM ${silent.join(", ")}, so its address could not be checked. Ludus was not started.`,
  )
}

/** qemu-ga can answer one ping and then drop. Require two good reads before guest scripts. */
async function waitForStableGuestAgents(
  jobUuid: string,
  tgt: string,
  vmids: number[],
): Promise<void> {
  let stable = 0
  for (let attempt = 1; attempt <= sourceConvertTiming.guestAgentSettleAttempts; attempt++) {
    const rows = await hostOps.sourceGuestAddresses(jobUuid, tgt, vmids)
    const byVmid = new Map(rows.map((r) => [r.vmid, r]))
    const ready = vmids.every((vmid) => byVmid.get(vmid)?.agentOk === true)
    if (ready) {
      stable += 1
      if (stable >= 2) return
    } else {
      stable = 0
    }
    if (attempt < sourceConvertTiming.guestAgentSettleAttempts) {
      await sleep(sourceConvertTiming.guestAgentSettleMs)
    }
  }
  throw new HotcloneError(
    "guest_readdress_failed",
    "The guest agent did not stay ready on every converted VM. Ludus was not started.",
  )
}

async function runSourceGuestScripts(
  ctx: HotcloneJobContext,
  jobUuid: string,
  tgt: string,
  members: ConvertMember[],
  opts: {
    script: (member: ConvertMember) => { shell: HotcloneGuestShell; text: string }
    marker: string
    attempts: number
    retryMs: number
    failCode: "guest_readdress_failed" | "guest_cleanup_failed"
    what: string
  },
): Promise<void> {
  const failed: string[] = []
  const runOne = async (member: ConvertMember) => {
    const { shell, text } = opts.script(member)
    let last = ""
    for (let attempt = 1; attempt <= opts.attempts; attempt++) {
      try {
        const res = await hostOps.sourceGuestExec(jobUuid, tgt, member.targetVmid, shell, text)
        const out = res.output.trim()
        if (res.exitCode === 0 && out.includes(opts.marker)) {
          ctx.log(`${member.name}: ${opts.what} ok.`)
          return
        }
        last = out || `exit ${res.exitCode}`
      } catch (err) {
        last = errorText(err)
      }
      if (attempt < opts.attempts) {
        ctx.log(`${member.name}: ${opts.what} attempt ${attempt} failed (${last.slice(0, 160)}). Retrying.`)
        await sleep(opts.retryMs)
      }
    }
    failed.push(`${member.name}: ${last.slice(0, 200)}`)
  }

  const dcs = members.filter((m) => m.isDc)
  const rest = members.filter((m) => !m.isDc)
  if (dcs.length > 0) await mapWithConcurrency(dcs, GUEST_CONCURRENCY, runOne)
  if (rest.length > 0) await mapWithConcurrency(rest, GUEST_CONCURRENCY, runOne)

  if (failed.length > 0) {
    throw new HotcloneError(opts.failCode, `${opts.what} failed. ${failed.join("; ")}`)
  }
}

async function runHostSourceClone(
  ctx: HotcloneJobContext,
  payload: HotcloneSourceConvertPayload,
  targetRangeNumber: number,
): Promise<void> {
  const state = st(ctx)
  const tgt = payload.targetRangeId
  let jobUuid = state.hostJobUuid
  let hostOffset = state.hostLogOffset ?? 0
  let logBuf = ""

  if (!jobUuid) {
    const srcFacts = await hostOps.facts(payload.sourceRangeId)
    const { members, errors } = cloneMembersFromConfig(payload.sourceConfigYaml, srcFacts, payload.dnsPlan)
    if (errors.length > 0 || members.length === 0) {
      throw new HotcloneError("clone_failed", errors.join(" ") || "No VMs found in source range config.")
    }
    const { draft, macsBySourceVmid } = buildPlanDraft({
      facts: srcFacts,
      members,
      sourceRangeId: payload.sourceRangeId,
      targetRangeId: tgt,
      srcN: payload.sourceRangeNumber,
      tgtN: targetRangeNumber,
      storageOverride: payload.targetStorage,
    })

    jobUuid = randomUUID()
    patchState(ctx, { hostJobUuid: jobUuid, hostLogOffset: 0 })
    ctx.log(`Starting full clone of ${draft.targets.length} VM(s) from ${payload.sourceRangeId} into ${tgt} on storage ${draft.storage}.`)
    const { vmids } = await hostOps.sourceCloneStart(jobUuid, payload.sourceRangeId, tgt, draft)
    const mappedMembers: ConvertMember[] = draft.targets.map((t, i) => {
      const m = members.find((x) => x.sourceVmid === t.source_vmid)
      return {
        sourceVmid: t.source_vmid,
        targetVmid: vmids[i]!,
        name: t.name,
        os: m?.os ?? "other",
        macs: macsBySourceVmid[t.source_vmid] ?? [],
        isDc: m?.isDc ?? false,
      }
    })
    patchState(ctx, { targetVmids: vmids, members: mappedMembers })
    ctx.log(`Allocated non-band VMIDs ${vmids.join(", ")} in ${tgt}.`)
  } else {
    ctx.log(`Resuming full-clone job ${jobUuid}.`)
  }

  const deadline = Date.now() + sourceConvertTiming.hostWaitMaxMs
  let rc: number | null = null
  for (;;) {
    const res = await hostOps.cloneStatus(jobUuid, hostOffset)
    if (res.chunk) {
      hostOffset += Buffer.byteLength(res.chunk, "utf8")
      patchState(ctx, { hostLogOffset: hostOffset })
      logBuf += res.chunk
      const lines = logBuf.split("\n")
      logBuf = lines.pop() ?? ""
      for (const line of lines) {
        const trimmed = line.trim()
        if (
          trimmed &&
          !trimmed.startsWith("{") &&
          !trimmed.startsWith("}") &&
          !trimmed.startsWith("[") &&
          !trimmed.startsWith("]") &&
          !trimmed.startsWith("\"")
        ) {
          ctx.log(trimmed)
        }
      }
    }
    if (res.state === "done") {
      rc = res.rc
      break
    }
    if (res.state === "missing") {
      throw new HotcloneError("clone_failed", "The host full-clone job disappeared before finishing.")
    }
    if (Date.now() >= deadline) {
      throw new HotcloneError("clone_failed", "The host full-clone job timed out.")
    }
    await sleep(sourceConvertTiming.hostJobPollMs)
  }

  patchState(ctx, { cloneDone: true })
  const full = await readFullCloneOutput(jobUuid)
  const parsed = parseCloneOutput(full.text)
  const failed = (parsed.results ?? []).filter((r) => !r.ok)
  if ((rc ?? full.rc) !== 0 || failed.length > 0) {
    const reason =
      failed.map((r) => `${r.name || r.target_vmid}: ${r.error ?? "failed"}`).join("; ") ||
      parsed.progress.at(-1) ||
      `Full clone exited ${rc ?? full.rc ?? "unknown"}`
    throw new HotcloneError("clone_failed", reason)
  }
  ctx.log(`Full clone finished cleanly for ${st(ctx).targetVmids?.length ?? 0} VM(s).`)
}

export async function rollbackSourceConvert(ctx: HotcloneJobContext, cause: HotcloneError): Promise<void> {
  const jobId = ctx.job.id
  const sourceId = ctx.job.sourceId
  const payload = ctx.job.payload as HotcloneSourceConvertPayload
  const tgt = payload.targetRangeId

  updateJob(jobId, { status: "rolling_back", error: cause.message, errorCode: cause.code })
  emitJobEvent(jobId, { type: "status", status: "rolling_back", error: cause.message, errorCode: cause.code })
  ctx.log(`${cause.code === "cancelled" ? "Cancelled." : `Failed: ${cause.message}`} Cleaning up ${tgt} (original range ${payload.sourceRangeId} is untouched).`)

  const state = st(ctx)
  const left: string[] = []
  const attempt = async (leftover: string, fn: () => Promise<void>) => {
    try {
      await fn()
    } catch (err) {
      left.push(leftover)
      ctx.log(`Rollback could not finish a step (${leftover}): ${errorText(err)}`)
    }
  }

  let vmids = state.targetVmids ?? []
  let hostJobEnded = true
  if (state.hostJobUuid && !state.cloneDone) {
    ctx.log("Waiting for the host full-clone job to finish before cleaning up.")
    const ended = await waitForHostJob(state.hostJobUuid)
    if (ended === null) {
      hostJobEnded = false
      left.push(`host full-clone job ${state.hostJobUuid}`)
    } else if (ended === "done" && vmids.length === 0) {
      try {
        const out = await readFullCloneOutput(state.hostJobUuid)
        vmids = (parseCloneOutput(out.text).results ?? []).filter((r) => r.ok).map((r) => r.target_vmid)
      } catch (err) {
        ctx.log(`Could not read host full-clone output: ${errorText(err)}`)
      }
    }
  }

  const nonBandVmids = vmids.filter(isNonBandVmid)
  if (state.hostJobUuid && nonBandVmids.length > 0 && hostJobEnded) {
    const uuid = state.hostJobUuid
    await attempt(`VMs ${nonBandVmids.join(", ")} in ${tgt}`, async () => {
      await retryWhileBusy(
        () => hostOps.sourceCleanup(uuid, tgt, nonBandVmids),
        () => ctx.log("Host is busy. Retrying source conversion VM cleanup."),
      )
      ctx.log(`Removed partial VMs ${nonBandVmids.join(", ")} from ${tgt}.`)
    })
  } else if (nonBandVmids.length > 0) {
    left.push(`VMs ${nonBandVmids.join(", ")} in ${tgt}`)
  }

  if (state.hostJobUuid && hostJobEnded) {
    try {
      await hostOps.sourceFinalize(state.hostJobUuid, tgt)
    } catch {
      // Best effort seal.
    }
  }

  if (state.goadInstanceId && state.hostJobUuid) {
    const instanceId = state.goadInstanceId
    const uuid = state.hostJobUuid
    await attempt(`GOAD workspace ${instanceId}`, async () => {
      await unregisterGoadClone(instanceId, uuid)
      ctx.log(`Removed cloned GOAD workspace ${instanceId}.`)
    })
  }

  let apiKey: string | null = null
  try {
    apiKey = ctx.apiKey()
  } catch {
    apiKey = null
  }
  if (state.createdRange) {
    if (!apiKey) {
      left.push(`range ${tgt}`)
    } else {
      const key = apiKey
      await attempt(`range ${tgt}`, async () => {
        await deleteRangeAndWait(key, tgt)
        removeOwnership(tgt)
        ctx.log(`Deleted range ${tgt}.`)
      })
    }
  }

  const source = getSource(sourceId)
  if (source && source.status !== "ready") {
    updateSource(sourceId, {
      status: "error",
      statusDetail: left.length > 0 ? `${cause.message} Rollback left: ${left.join("; ")}.` : cause.message,
      goadInstanceId: null,
    })
  }

  if (left.length > 0) {
    finishJob(jobId, "rollback_failed", {
      error: `${cause.message} Rollback left: ${left.join("; ")}.`,
      errorCode: cause.code,
    })
    return
  }

  finishJob(jobId, cause.code === "cancelled" ? "cancelled" : "rolled_back", {
    error: cause.message,
    errorCode: cause.code,
  })
}

const MISSING_ROLE_LOG_RE = /the role ['"]?[^'"]+['"]? was not found|role .* not found|couldn't resolve module\/action/i
const STORAGE_ACL_LOG_RE = /Permission check failed\s*\(\/storage\/([A-Za-z][A-Za-z0-9._-]{0,63}),\s*Datastore\.AllocateSpace\)/i

async function ensureHotcloneStorageAcl(ctx: HotcloneJobContext, storageId?: string): Promise<boolean> {
  try {
    const res = await hostOps.ensureStorageAcl(HOTCLONE_USERNAME, storageId)
    if (res.granted.length > 0) {
      ctx.log(
        `Auto-fixed Proxmox storage permissions for ${HOTCLONE_USERNAME}@pam (granted PVEDatastoreUser / Datastore.AllocateSpace on: ${res.granted.join(", ")}).`,
      )
      return true
    }
    return false
  } catch (err) {
    ctx.log(`Proxmox storage ACL check warning for ${HOTCLONE_USERNAME}@pam: ${errorText(err)}`)
    return false
  }
}

async function ensureHotcloneAnsibleDeps(
  ctx: HotcloneJobContext,
  apiKey: string,
  sourceId: string,
  rangeId: string,
  configText: string,
): Promise<string> {
  try {
    const res = await ensureLudusPlatformAnsibleRequirements(
      apiKey,
      undefined,
      (line) => {
        if (line.includes("Installing") || line.includes("Reinstalling") || line.includes("Failed")) {
          ctx.log(line)
        }
      },
      undefined,
      HOTCLONE_USERNAME,
    )
    if (!res.ok && res.error) {
      ctx.log(`Platform Ansible dependency check warning for ${HOTCLONE_USERNAME}: ${res.error}`)
    }
  } catch (err) {
    ctx.log(`Platform Ansible dependency check warning for ${HOTCLONE_USERNAME}: ${errorText(err)}`)
  }

  const roleRefs = extractConfigRoleRefs(configText)
  if (roleRefs.length === 0) return configText

  const required: BlueprintRequirement[] = []
  const seen = new Set<string>()
  for (const ref of roleRefs) {
    for (const req of roleRefToRequirements(ref)) {
      const key = `${req.kind}:${req.name}`
      if (seen.has(key)) continue
      seen.add(key)
      required.push(req)
    }
  }
  if (required.length === 0) return configText

  let missing: BlueprintRequirement[] = []
  try {
    missing = await findMissingAnsibleRequirementsServer(apiKey, required)
  } catch (err) {
    ctx.log(`Could not inspect ${HOTCLONE_USERNAME} Ansible roles: ${errorText(err)}`)
    return configText
  }
  if (missing.length === 0) return configText

  ctx.log(`Syncing ${missing.length} missing Ansible role/collection item(s) to ${HOTCLONE_USERNAME}: ${missing.map((m) => m.name).join(", ")}.`)
  let installRes: { ok: boolean; installed: string[]; failed: Array<{ name: string; error: string }> }
  try {
    installRes = await installMissingAnsibleRequirementsServer(apiKey, missing, { linuxUser: HOTCLONE_USERNAME })
  } catch (err) {
    installRes = { ok: false, installed: [], failed: missing.map((m) => ({ name: m.name, error: errorText(err) })) }
  }
  if (installRes.installed.length > 0) {
    ctx.log(`Installed for ${HOTCLONE_USERNAME}: ${installRes.installed.join(", ")}.`)
  }
  if (installRes.failed.length === 0) return configText

  // Cloned VMs already have every user-defined role baked into disk, and Hot Clone only runs
  // network,assign-ip,dns-rewrites. Strip custom/private roles that cannot be installed on hotclone.
  const failedNames = new Set(installRes.failed.map((f) => f.name))
  const refsToStrip = new Set(
    roleRefs.filter((ref) =>
      failedNames.has(ref) || roleRefToRequirements(ref).some((req) => failedNames.has(req.name)),
    ),
  )
  const stripped = stripRolesFromRangeConfig(configText, refsToStrip.size > 0 ? refsToStrip : undefined)
  if (stripped.removed.length > 0) {
    await putRangeConfigYaml(apiKey, rangeId, stripped.yaml)
    updateSource(sourceId, { configYaml: stripped.yaml })
    ctx.log(
      `Could not install custom role(s) ${stripped.removed.join(", ")} for ${HOTCLONE_USERNAME}; removed them from ${rangeId}'s range-config.yml because the cloned VMs already have them applied.`,
    )
    return stripped.yaml
  }
  return configText
}

async function captureLudusDeployFailure(
  ctx: HotcloneJobContext,
  apiKey: string,
  rangeId: string,
): Promise<{ lines: string[]; summary: string | null }> {
  const tail = await readRangeLogsTail(apiKey, rangeId)
  if (tail.lines.length > 0) {
    ctx.log(`Last ${tail.lines.length} line(s) of Ludus deploy log for ${rangeId}:`)
    for (const line of tail.lines) ctx.log(`Ludus: ${line}`)
  }
  return tail
}

async function runLudusDeployWithRecovery(
  ctx: HotcloneJobContext,
  opts: {
    apiKey: string
    sourceId: string
    rangeId: string
    tags: string
    configText: string
    storageId?: string
    initialRequestedAt?: number
    onRequestedAt?: (requestedAt: number) => void
  },
): Promise<{ ok: true } | { ok: false; result: string; summary: string | null }> {
  let configText = opts.configText
  let requestedAt = opts.initialRequestedAt

  for (let attempt = 1; attempt <= 2; attempt++) {
    if (!requestedAt) {
      await ensureHotcloneStorageAcl(ctx, opts.storageId)
      configText = await ensureHotcloneAnsibleDeps(ctx, opts.apiKey, opts.sourceId, opts.rangeId, configText)
      await ensureRangeDeployHostPatches({ tags: opts.tags }, { configText })
      requestedAt = (await deployRange(opts.apiKey, opts.rangeId, opts.tags, HOTCLONE_USERNAME)).requestedAt
      opts.onRequestedAt?.(requestedAt)
      ctx.log(attempt === 1 ? `Started Ludus ${opts.tags} on ${opts.rangeId}.` : `Retried Ludus ${opts.tags} on ${opts.rangeId}.`)
    }
    let lastLog = Date.now()
    const result = await waitRangeSettled(opts.apiKey, opts.rangeId, {
      requestedAt,
      onPoll: (rangeState) => {
        if (Date.now() - lastLog >= 60_000) {
          lastLog = Date.now()
          ctx.log(`Range state: ${rangeState}`)
        }
      },
    })
    ctx.log(`Ludus ${opts.tags} deploy ended: ${result}`)
    if (result === "SUCCESS") return { ok: true }

    const tail = await captureLudusDeployFailure(ctx, opts.apiKey, opts.rangeId)
    if (result !== "ERROR" || attempt >= 2) {
      return { ok: false, result, summary: tail.summary }
    }

    // Attempt automatic remediation before failing: grant Proxmox Datastore.AllocateSpace
    // on the denied storage pool, strip unresolved user roles if mentioned, or wait briefly
    // and retry once for transient router/SSH/WinRM startup timing.
    const combinedLog = tail.lines.join("\n")
    const storageMatch = STORAGE_ACL_LOG_RE.exec(combinedLog)
    if (storageMatch?.[1]) {
      const deniedPool = storageMatch[1]
      ctx.log(`Auto-recovery: Proxmox denied Datastore.AllocateSpace on /storage/${deniedPool}; granting PVEDatastoreUser to ${HOTCLONE_USERNAME}@pam and retrying.`)
      await ensureHotcloneStorageAcl(ctx, deniedPool)
      requestedAt = undefined
      continue
    }
    if (MISSING_ROLE_LOG_RE.test(combinedLog)) {
      const stripped = stripRolesFromRangeConfig(configText)
      if (stripped.removed.length > 0) {
        await putRangeConfigYaml(opts.apiKey, opts.rangeId, stripped.yaml)
        updateSource(opts.sourceId, { configYaml: stripped.yaml })
        configText = stripped.yaml
        ctx.log(
          `Auto-recovery: removed unresolved role(s) (${stripped.removed.join(", ")}) from ${opts.rangeId}'s range-config.yml and retrying Ludus ${opts.tags}.`,
        )
        requestedAt = undefined
        continue
      }
    }
    ctx.log(`Auto-recovery: waiting before retrying Ludus ${opts.tags} on ${opts.rangeId}.`)
    await sleep(sourceConvertTiming.deployRetryDelayMs)
    requestedAt = undefined
  }
  return { ok: false, result: "ERROR", summary: null }
}

export async function runSourceConvertJob(
  ctx: HotcloneJobContext,
  runReadiness: (sourceId: string, apiKey: string) => Promise<void>,
): Promise<void> {
  const payload = ctx.job.payload as HotcloneSourceConvertPayload
  const sourceId = ctx.job.sourceId
  const tgt = payload.targetRangeId
  const total = HOTCLONE_SOURCE_CONVERT_STEPS.length
  const step = async (name: HotcloneSourceConvertStep, fn: () => Promise<void>) => {
    checkCancel(ctx)
    const index = HOTCLONE_SOURCE_CONVERT_STEPS.indexOf(name) + 1
    await ctx.step(name, index, total, fn)
  }

  try {
    await assertOriginalRangeNotTesting(payload.sourceRangeId, ctx.apiKey())

    await step("create_range", async () => {
      const apiKey = ctx.apiKey()
      const state = st(ctx)
      let rangeNumber = state.targetRangeNumber
      let userId = state.targetUserId
      if (!state.createdRange) {
        if (state.createRangeStartedAt && (await rangeExists(apiKey, tgt))) {
          const existing = await getRange(apiKey, tgt)
          rangeNumber = existing.rangeNumber
          ctx.log(`Adopting range ${tgt} created before restart (range #${rangeNumber}).`)
        } else {
          patchState(ctx, { createRangeStartedAt: Date.now() })
          const created = await createRangeForOwner({
            apiKey,
            adminApiKey: ctx.assignApiKey(),
            rangeId: tgt,
            name: getSource(sourceId)?.label ?? tgt,
            description: SOURCE_RANGE_DESCRIPTION,
            ownerHint: HOTCLONE_USERNAME,
            assignedBy: ctx.job.actorUsername,
          })
          rangeNumber = created.rangeNumber
          userId = created.userId
          ctx.log(`Created fresh Hot Clone source range ${tgt} (range #${rangeNumber}, owner ${HOTCLONE_USERNAME}).`)
        }
        patchState(ctx, { createdRange: true, targetRangeNumber: rangeNumber, targetUserId: userId })
      }
      if (!rangeNumber || rangeNumber < 1 || rangeNumber > 255) {
        throw new HotcloneError("ludus_error", `Target range ${tgt} got invalid range number ${rangeNumber ?? "unknown"}.`)
      }
      updateSource(sourceId, { rangeNumber, ownerUserId: userId ?? null })
    })

    await step("set_config", async () => {
      const apiKey = ctx.apiKey()
      const tgtOctet = st(ctx).targetRangeNumber
      if (!tgtOctet) throw new HotcloneError("ludus_error", "Missing target range number.")
      const targetYaml = buildTargetRangeConfig({
        sourceConfigYaml: payload.sourceConfigYaml,
        sourceRangeId: payload.sourceRangeId,
        targetRangeId: tgt,
        srcOctet: payload.sourceRangeNumber,
        tgtOctet,
        dnsPlan: payload.dnsPlan,
      })
      await putRangeConfigYaml(apiKey, tgt, targetYaml)
      updateSource(sourceId, { configYaml: targetYaml })
      ctx.log(`Uploaded adapted range-config.yml for ${tgt} (10.${payload.sourceRangeNumber}.x -> 10.${tgtOctet}.x).`)
    })

    await step("probe_target", async () => {
      const apiKey = ctx.apiKey()
      const tgtOctet = st(ctx).targetRangeNumber
      if (!tgtOctet) throw new HotcloneError("ludus_error", "Missing target range number.")
      const srcFacts = await hostOps.facts(payload.sourceRangeId)
      const { members } = cloneMembersFromConfig(payload.sourceConfigYaml, srcFacts, payload.dnsPlan)
      const memberIds = new Set(members.map((m) => m.sourceVmid))
      const memberVms = srcFacts.vms.filter((vm) => memberIds.has(vm.vmid))
      const firstNic = memberVms.find((vm) => vm.nics.length > 0)?.nics[0]
      const bridgeKind = (firstNic && rangeBridgeKind(firstNic.bridge, payload.sourceRangeNumber)) || "vmbr"
      patchState(ctx, { bridgeKind })
      const hasBridge = (p: { bridgeVmbr: boolean; bridgeSdn: boolean }) => (bridgeKind === "sdn" ? p.bridgeSdn : p.bridgeVmbr)
      const hasRouter = (p: { poolVms: Array<{ name: string }> }) =>
        p.poolVms.some((vm) => isRouterVmName(vm.name, null))

      let probe = await hostOps.targetProbe(tgt, tgtOctet)
      for (let attempt = 1; !probe.poolExists && attempt < sourceConvertTiming.probeAttempts; attempt++) {
        checkCancel(ctx)
        await sleep(sourceConvertTiming.probeRetryMs)
        probe = await hostOps.targetProbe(tgt, tgtOctet)
      }
      if (!probe.poolExists) {
        throw new HotcloneError("target_invalid", `Proxmox pool ${tgt} did not appear in time.`)
      }
      const extra = probe.poolVms.filter((vm) => !isRouterVmName(vm.name, null))
      if (extra.length > 0) {
        throw new HotcloneError("target_not_empty", `Target pool ${tgt} already has VMs (${extra.map((vm) => vm.name).join(", ")}).`)
      }
      if (!hasBridge(probe) || !hasRouter(probe)) {
        ctx.log(
          !hasBridge(probe)
            ? "The new source range network is not on the host yet. Asking Ludus to build it."
            : "The new source range has no router VM yet. Asking Ludus to build the network and router.",
        )
        const configText = await getRangeConfigYaml(apiKey, tgt)
        const router = await assertRouterTemplateReady(apiKey, { configYaml: configText })
        if (!router.ok) throw new HotcloneError("ludus_deploy_failed", routerTemplateBlockMessage(router))
        const outcome = await runLudusDeployWithRecovery(ctx, {
          apiKey,
          sourceId,
          rangeId: tgt,
          tags: "network",
          configText,
          storageId: payload.targetStorage,
        })
        if (!outcome.ok) {
          throw new HotcloneError(
            "ludus_deploy_failed",
            `Ludus could not build the network for ${tgt} (${outcome.result}).${outcome.summary ? ` ${outcome.summary}` : ""}`,
          )
        }
        probe = await hostOps.targetProbe(tgt, tgtOctet)
        if (!hasBridge(probe)) {
          throw new HotcloneError("target_invalid", `The network bridge for ${tgt} is still missing on the host.`)
        }
      }
      const totalRamMb = memberVms.reduce((sum, vm) => sum + (vm.memoryMb || 0), 0)
      const needMb = totalRamMb + HOTCLONE_MEMORY_HEADROOM_MB
      if (probe.memAvailableMb < needMb) {
        throw new HotcloneError(
          "insufficient_memory",
          `The Ludus host has ${probe.memAvailableMb} MB of free memory. Starting the converted source needs ${needMb} MB.`,
        )
      }
      ctx.log(`Target pool ${tgt} and network (${bridgeKind}) are ready. Host memory available: ${probe.memAvailableMb} MB.`)
    })

    await step("clone", async () => {
      const tgtOctet = st(ctx).targetRangeNumber
      if (!tgtOctet) throw new HotcloneError("ludus_error", "Missing target range number.")
      await assertOriginalRangeNotTesting(payload.sourceRangeId, ctx.apiKey())
      ctx.log(`Testing mode is off for ${payload.sourceRangeId}.`)
      await withHostCloneLock(ctx.job.id, ctx.log, () => runHostSourceClone(ctx, payload, tgtOctet))
    })

    await step("readdress_guests", async () => {
      const state = st(ctx)
      const tgtOctet = state.targetRangeNumber
      const jobUuid = state.hostJobUuid
      const members = state.members ?? []
      if (!tgtOctet || !jobUuid || members.length === 0) {
        throw new HotcloneError("guest_readdress_failed", "Missing clone metadata for guest re-addressing.")
      }
      if (payload.sourceRangeNumber === tgtOctet) {
        ctx.log(`Source and target share second octet ${tgtOctet}; skipping IP rewrite.`)
        return
      }
      const unsupported = members.filter((m) => m.os !== "linux" && m.os !== "windows")
      if (unsupported.length > 0) {
        throw new HotcloneError("guest_readdress_failed", `No re-address script exists for ${unsupported.map((m) => m.name).join(", ")}.`)
      }
      await waitForStableGuestAgents(jobUuid, tgt, members.map((m) => m.targetVmid))
      await runSourceGuestScripts(ctx, jobUuid, tgt, members, {
        script: (m) =>
          m.os === "linux"
            ? { shell: "sh", text: linuxReaddressScript(payload.sourceRangeNumber, tgtOctet) }
            : { shell: "powershell", text: windowsReaddressScript(payload.sourceRangeNumber, tgtOctet) },
        marker: HOTCLONE_READDRESS_OK,
        attempts: sourceConvertTiming.readdressAttempts,
        retryMs: sourceConvertTiming.readdressRetryMs,
        failCode: "guest_readdress_failed",
        what: "re-address",
      })
      try {
        await assertNoSourceAddresses(jobUuid, tgt, members.map((m) => m.targetVmid), payload.sourceRangeNumber, tgtOctet)
      } catch (err) {
        if (!(err instanceof HotcloneError) || err.code !== "guest_readdress_failed") throw err
        ctx.log("A converted VM still reported a source address. Running re-address again.")
        await waitForStableGuestAgents(jobUuid, tgt, members.map((m) => m.targetVmid))
        await runSourceGuestScripts(ctx, jobUuid, tgt, members, {
          script: (m) =>
            m.os === "linux"
              ? { shell: "sh", text: linuxReaddressScript(payload.sourceRangeNumber, tgtOctet) }
              : { shell: "powershell", text: windowsReaddressScript(payload.sourceRangeNumber, tgtOctet) },
          marker: HOTCLONE_READDRESS_OK,
          attempts: sourceConvertTiming.readdressAttempts,
          retryMs: sourceConvertTiming.readdressRetryMs,
          failCode: "guest_readdress_failed",
          what: "re-address",
        })
        await assertNoSourceAddresses(jobUuid, tgt, members.map((m) => m.targetVmid), payload.sourceRangeNumber, tgtOctet)
      }
      ctx.log(`Every converted VM holds a 10.${tgtOctet}. address.`)
    })

    await step("ludus_network", async () => {
      const apiKey = ctx.apiKey()
      const state = st(ctx)
      const tgtOctet = state.targetRangeNumber
      const jobUuid = state.hostJobUuid
      const members = state.members ?? []
      if (!tgtOctet || !jobUuid || members.length === 0) {
        throw new HotcloneError("ludus_deploy_failed", "Missing clone metadata before Ludus network deploy.")
      }
      let requestedAt = state.ludusDeployRequestedAt
      const configText = await getRangeConfigYaml(apiKey, tgt)
      if (!requestedAt) {
        await assertNoSourceAddresses(jobUuid, tgt, members.map((m) => m.targetVmid), payload.sourceRangeNumber, tgtOctet)
        const rangeState = String((await getRange(apiKey, tgt)).rangeState ?? "").trim().toUpperCase()
        if (IN_FLIGHT.has(rangeState)) {
          requestedAt = Date.now()
          patchState(ctx, { ludusDeployRequestedAt: requestedAt })
          ctx.log("Ludus is already deploying network tags on this range. Waiting for it.")
        } else {
          const router = await assertRouterTemplateReady(apiKey, { configYaml: configText })
          if (!router.ok) throw new HotcloneError("ludus_deploy_failed", routerTemplateBlockMessage(router))
        }
      } else {
        ctx.log("Resuming: waiting for Ludus network deploy.")
      }
      const outcome = await runLudusDeployWithRecovery(ctx, {
        apiKey,
        sourceId,
        rangeId: tgt,
        tags: HOTCLONE_DEPLOY_TAGS,
        configText,
        storageId: payload.targetStorage,
        initialRequestedAt: requestedAt,
        onRequestedAt: (ts) => patchState(ctx, { ludusDeployRequestedAt: ts }),
      })
      if (!outcome.ok) {
        throw new HotcloneError(
          "ludus_deploy_failed",
          `Ludus network deploy for ${tgt} ended ${outcome.result}.${outcome.summary ? ` ${outcome.summary}` : ""}`,
        )
      }
      try {
        await reconcilePbAfterFollowOnLudusDeploy(tgt, apiKey)
      } catch (err) {
        logAndSafeError("hotclone/source-convert-reconcile-pb", err)
      }
    })

    await step("windows_cleanup", async () => {
      const state = st(ctx)
      const tgtOctet = state.targetRangeNumber
      const jobUuid = state.hostJobUuid
      const windows = (state.members ?? []).filter((m) => m.os === "windows")
      if (!tgtOctet || !jobUuid || payload.sourceRangeNumber === tgtOctet || windows.length === 0) return
      await runSourceGuestScripts(ctx, jobUuid, tgt, windows, {
        script: (m) => ({
          shell: "powershell",
          text: windowsStaleNetworkScript(payload.sourceRangeNumber, tgtOctet, { isDc: m.isDc }),
        }),
        marker: HOTCLONE_CLEANUP_OK,
        attempts: sourceConvertTiming.cleanupAttempts,
        retryMs: sourceConvertTiming.cleanupRetryMs,
        failCode: "guest_cleanup_failed",
        what: "Windows network cleanup",
      })
    })

    await step("goad_workspace", async () => {
      if (payload.kind !== "goad") return
      if (!payload.sourceGoadInstanceId) {
        throw new HotcloneError("goad_workspace_failed", "No source GOAD workspace was recorded for conversion.")
      }
      const state = st(ctx)
      const tgtOctet = state.targetRangeNumber
      const jobUuid = state.hostJobUuid
      if (!tgtOctet || !jobUuid) {
        throw new HotcloneError("goad_workspace_failed", "Missing conversion job state for GOAD workspace clone.")
      }
      invalidateGoadInstanceCache()
      const existing = new Set((await listGoadInstancesSafe()).map((i) => i.instanceId))
      let instanceId = state.goadInstanceId
      if (!instanceId) {
        instanceId = newGoadInstanceId(payload.sourceGoadInstanceId, existing)
        patchState(ctx, { goadInstanceId: instanceId })
      }
      if (!existing.has(instanceId)) {
        await hostOps.goadCloneWorkspace({
          goadPath: resolveGoadPath().replace(/\/+$/, ""),
          srcInstance: payload.sourceGoadInstanceId,
          dstInstance: instanceId,
          dstUser: payload.operatorLinuxUser,
          srcRangeId: payload.sourceRangeId,
          dstRangeId: tgt,
          srcOctet: payload.sourceRangeNumber,
          dstOctet: tgtOctet,
          jobUuid,
        })
      }
      setInstanceRangeLocal(instanceId, tgt)
      if (state.targetUserId) setOwnership(tgt, state.targetUserId, ctx.job.actorUsername)
      updateSource(sourceId, { goadInstanceId: instanceId })
      invalidateGoadInstanceCache()
      ctx.log(`Cloned GOAD workspace ${payload.sourceGoadInstanceId} -> ${instanceId} for ${tgt}.`)
    })

    await step("readiness", async () => {
      const apiKey = ctx.apiKey()
      const state = st(ctx)
      const vmids = state.targetVmids ?? []
      if (vmids.length > 0) {
        try {
          await hostOps.setOnboot(vmids)
          ctx.log(`Start on boot is set for ${vmids.length} VM(s).`)
        } catch (err) {
          ctx.log(`Could not set start on boot: ${errorText(err)}`)
        }
      }

      await runReadiness(sourceId, apiKey)
      const checked = getSource(sourceId)
      if (!checked || checked.status !== "ready") {
        const blockers = checked?.compat?.blockers.map((b) => b.message).join(" ")
        throw new HotcloneError(
          "source_incompatible",
          blockers || `Converted source ${tgt} did not pass readiness checks (${checked?.status ?? "unknown"}).`,
        )
      }

      if (payload.replacesSourceId) {
        retireSourceForSuccessor(payload.replacesSourceId, sourceId)
        ctx.log("The previous source is retired.")
      }
      if (payload.publish) publishSourceExclusive(sourceId)

      if (state.hostJobUuid) {
        try {
          await hostOps.sourceFinalize(state.hostJobUuid, tgt)
        } catch (err) {
          ctx.log(`Warning: could not finalize conversion job handle: ${errorText(err)}`)
        }
      }
      ctx.log(`Hot Clone source ${tgt} is ready. Original range ${payload.sourceRangeId} was left untouched.`)
    })
  } catch (err) {
    const cause = isHotcloneError(err) ? err : new HotcloneError("clone_failed", errorText(err))
    await rollbackSourceConvert(ctx, cause)
  }
}
