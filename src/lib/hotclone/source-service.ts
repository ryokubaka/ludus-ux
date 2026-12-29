/**
 * Source lifecycle: create, readiness, reconciliation, actions, delete, and availability
 * (spec §5.2 to §5.4, §4.1).
 *
 * Sources are managed with the signed-in admin's own Ludus key (§0.2.9). Route
 * handlers pass a `HotcloneCaller` from `requireSourceAdmin`.
 */
import type { RangeObject } from "@/lib/core/types"
import "server-only"
import { bustAdminCache } from "@/lib/admin/admin-data"
import { ludusBlueprintPath } from "@/lib/blueprints/blueprint-api-path"
import { mapWithConcurrency } from "@/lib/core/concurrency"
import { getDb } from "@/lib/core/db"
import { resolveGoadPath } from "@/lib/core/runtime-paths"
import { applyMemberDomains, buildGoadDirectory, learnGoadDomains } from "@/lib/goad/goad-domain-map"
import { getInstanceIdForRange } from "@/lib/goad/goad-instance-range-store"
import { invalidateGoadInstanceCache, isGoadConfigured, readGoadDomainSources, sshExec } from "@/lib/goad/goad-ssh"
import { getLatestTaskForInstance, listTasks, subscribeToTaskStatusEvents } from "@/lib/goad/goad-task-store"
import { isGoadCatalogName } from "@/lib/goad/goad-wizard-args"
import {
  availableSourceView,
  callerCanUseBlueprint,
  callerCanUseGoad,
  listCallerBlueprintIds,
  type HotcloneCaller,
} from "@/lib/hotclone/access"
import { TtlCache } from "@/lib/core/server-cache"
import {
  chooseEfiFileStorage,
  evaluateSourceCompatibility,
  findRawEfiDiskVms,
  hasActiveFileStorage,
  sourceStatusFromReport,
} from "@/lib/hotclone/compat"
import {
  checkHotcloneBlueprintDependencies,
  installHotcloneBlueprintDependencies,
} from "@/lib/hotclone/blueprint-deps"
import { HOTCLONE_SOURCE_RANGE_ID, HOTCLONE_STATUS_TTL_MS } from "@/lib/hotclone/constants"
import { ensureHotcloneOperator, HOTCLONE_USERNAME } from "@/lib/hotclone/hotclone-operator"
import { hotcloneSourceRangeId, sourceKindFromRangeId } from "@/lib/hotclone/source-range-id"
import { assertClaimedRange, deleteClaimedRange, inspectClaimedRange, type RangeClaim } from "@/lib/hotclone/destroy-gate"
import { unregisterGoadClone } from "@/lib/hotclone/goad-workspace"
import { settleRollback } from "@/lib/hotclone/rollback-settle"
import { HotcloneError, isHotcloneError } from "@/lib/hotclone/errors"
import { hostOps } from "@/lib/hotclone/host-ops"
import { kickJobs, registerJobHandler, registerRollbackHandler, type HotcloneJobContext } from "@/lib/hotclone/job-runner"
import {
  rollbackSourceConvert,
  runSourceConvertJob,
  startSourceConversion,
} from "@/lib/hotclone/source-convert"
import {
  captureLudusDeployFailure,
  createOrAdoptRange,
  sleep,
  waitForLudusRangeDeploy,
} from "@/lib/hotclone/clone-pipeline"
import {
  deployRange,
  getRange,
  getRangeConfigYaml,
  isLudusNotFound,
  powerRange,
  putRangeConfigYaml,
  rangeExists,
} from "@/lib/hotclone/ludus-range"
import { getPluginStatus } from "@/lib/hotclone/plugin-service"
import {
  cloneMembersFromConfig,
  deriveDnsPlanFromGoadDirectory,
  deriveDnsPlanFromLudusConfig,
  hashConfig,
  normalizeSourceConfig,
  osKindFromOstype,
  parseHotcloneConfig,
} from "@/lib/hotclone/range-config"
import {
  clearSourceCreation,
  deleteSourceRows,
  findPublishedSources,
  findSourcesByMatchKey,
  getActiveJobForSource,
  getJobInternal,
  getSource,
  getSourceByRangeId,
  getSourceInternal,
  insertJob,
  insertSource,
  listClonesForSource,
  listJobs,
  listSourcesForGoadLab,
  listSourcesInternal,
  listUnresolvedRollbacks,
  markCloneReleased,
  markSourceRangeDeleting,
  markSourceRangeRemoved,
  publishSourceExclusive,
  recordSourceCreation,
  retireSourceForSuccessor,
  saveJobState,
  setDependentCount,
  sortedExtensions,
  sourceMatchKey,
  updateSource,
} from "@/lib/hotclone/store"
import type {
  HotcloneAvailability,
  HotcloneAvailabilityQuery,
  HotcloneCompatIssue,
  HotcloneCompatReport,
  HotcloneDependents,
  HotcloneDnsPlan,
  HotcloneHostFacts,
  HotcloneReadyCatalog,
  HotcloneReadyItem,
  HotcloneReadyVmSummary,
  HotcloneSource,
  HotcloneSourceAction,
  HotcloneSourceActionResponse,
  HotcloneSourceCreatePayload,
  HotcloneSourceCreateRequest,
  HotcloneSourceCreateResponse,
  HotcloneSourceCreateState,
  HotcloneSourceDetailResponse,
  HotcloneSourceInternal,
  HotcloneSourcePatchRequest,
  HotcloneSourceStatus,
} from "@/lib/hotclone/types"
import { ludusRequest } from "@/lib/ludus/ludus-client"
import { ensureLudusPlatformAnsibleRequirements } from "@/lib/ludus/ludus-platform-ansible-requirements"
import { revalidateLudusResource } from "@/lib/ludus/ludus-cache-revalidate"
import { assertRouterTemplateReady } from "@/lib/ludus/ludus-router-template-assert"
import { ensureRangeDeployHostPatches } from "@/lib/range/range-deploy-host-patches"
import { newRangeUid } from "@/lib/range/range-uid"
import { logAndSafeError } from "@/lib/ui/safe-client-error"
import { sameOperator } from "@/lib/users/operator-name"

/** Poll intervals and limits. Tests shorten them. */
export const sourceServiceTiming = {
  factsPollMs: 5_000,
  stopWaitMs: 120_000,
  startWaitMs: 300_000,
  goadNoWorkspaceMs: 15 * 60_000,
}

const SOURCE_RANGE_DESCRIPTION = "Managed by LUX. Do not deploy, edit, or delete this range by hand."
const LABEL_MAX = 80

function notFound(): HotcloneError {
  return new HotcloneError("source_not_found", "That Hot Clone source does not exist.")
}

function requireSource(id: string): HotcloneSourceInternal {
  const source = getSourceInternal(id)
  if (!source) throw notFound()
  return source
}

function cleanLabel(raw: unknown, fallback: string): string {
  if (raw === undefined || raw === null) return fallback
  if (typeof raw !== "string") throw new HotcloneError("bad_request", "The label must be text.")
  const label = raw.trim()
  if (!label) return fallback
  if (label.length > LABEL_MAX || /[\u0000-\u001f\u007f]/.test(label)) {
    throw new HotcloneError("bad_request", `The label must be 1 to ${LABEL_MAX} characters with no control characters.`)
  }
  return label
}

async function assertPluginReady(opts?: { requireFileStorage?: boolean }): Promise<void> {
  let status = null
  try {
    status = await getPluginStatus()
  } catch {
    status = null
  }
  if (!status?.ready) {
    throw new HotcloneError("plugin_not_installed", "pve-hotclone is not ready on the Ludus host. Open Settings → Host Tools.")
  }
  if (
    opts?.requireFileStorage &&
    status.host &&
    Array.isArray(status.host.storage) &&
    status.host.storage.length > 0 &&
    !hasActiveFileStorage(status.host.storage)
  ) {
    throw new HotcloneError(
      "source_incompatible",
      "Hot Clone requires an active file storage (dir, cifs, or nfs) with VM disk images enabled for overlays and EFI disks. Enable Disk image content on a directory storage in Proxmox before building a source.",
    )
  }
}

async function pluginReadySafe(): Promise<boolean> {
  try {
    return (await getPluginStatus()).ready
  } catch {
    return false
  }
}

function sourceVmids(source: { facts: HotcloneHostFacts | null }): number[] {
  return [...new Set((source.facts?.vms ?? []).map((vm) => vm.vmid))].filter((n) => Number.isInteger(n) && n > 0)
}

/**
 * VMIDs that can legitimately have Hot Clone dependents or leftover backing layers.
 * A source that never reached `ready` (`readyAt == null`) cannot have clones, and
 * its recorded `facts` VMIDs may have been rolled back and reused by another range.
 */
function liveSourceVmids(source: { readyAt: number | null; facts: HotcloneHostFacts | null }): number[] {
  if (source.readyAt == null) return []
  return sourceVmids(source)
}

function dependentsError(deps: HotcloneDependents): HotcloneError {
  const ranges = [...new Set(deps.dependents.map((d) => d.pool || d.name))]
  return new HotcloneError(
    "source_has_dependents",
    `Ranges still depend on this source: ${ranges.join(", ")}. Delete them first.`,
    undefined,
    { dependents: deps.dependents },
  )
}

function predecessorFor(replacesSourceId: string | undefined, check: (pred: HotcloneSourceInternal) => boolean): HotcloneSourceInternal | null {
  if (!replacesSourceId) return null
  const pred = getSourceInternal(replacesSourceId)
  if (!pred || !check(pred)) throw new HotcloneError("source_not_found", "The source to rebuild does not exist.")
  if (pred.retiredAt != null) throw new HotcloneError("source_not_ready", "That source is already retired.")
  return pred
}

// ── Create ───────────────────────────────────────────────────────────────────
async function newSourceRangeId(apiKey: string, kind: "blueprint" | "goad", lab?: string | null): Promise<string> {
  for (let attempt = 0; attempt < 8; attempt++) {
    const rangeId = hotcloneSourceRangeId(kind, lab)
    if (getSourceByRangeId(rangeId)) continue
    if (await rangeExists(apiKey, rangeId)) continue
    return rangeId
  }
  throw new HotcloneError("target_exists", "Could not find a free range ID for the source. Try again.")
}

export async function readBlueprintConfig(apiKey: string, blueprintId: string): Promise<string> {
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

/** `POST /api/hotclone/sources`. The route has checked admin and not impersonating. */
export async function createSource(caller: HotcloneCaller, req: HotcloneSourceCreateRequest): Promise<HotcloneSourceCreateResponse> {
  if (req.kind === "blueprint") return createBlueprintSource(caller, req)
  if (req.kind === "goad") return createGoadSource(caller, req)
  throw new HotcloneError("bad_request", "kind must be blueprint or goad.")
}

async function createBlueprintSource(
  caller: HotcloneCaller,
  req: Extract<HotcloneSourceCreateRequest, { kind: "blueprint" }>,
): Promise<HotcloneSourceCreateResponse> {
  const blueprintId = typeof req.blueprintId === "string" ? req.blueprintId.trim() : ""
  const existingRangeId = typeof req.existingRangeId === "string" ? req.existingRangeId.trim() : ""

  if (existingRangeId) {
    if (blueprintId.length > 200) throw new HotcloneError("bad_request", "blueprintId is too long.")
    const label = cleanLabel(req.label, blueprintId || existingRangeId)
    const pred = predecessorFor(
      req.replacesSourceId,
      (p) => p.kind === "blueprint" && (blueprintId ? p.blueprintId === blueprintId : p.id === req.replacesSourceId),
    )
    await assertPluginReady()
    if (blueprintId && !(await callerCanUseBlueprint(caller, blueprintId, { fresh: true }))) {
      throw new HotcloneError("source_not_found", "That blueprint is not in your Ludus account.")
    }
    return startSourceConversion(caller, {
      kind: "blueprint",
      rangeId: existingRangeId,
      ...(blueprintId ? { blueprintId } : {}),
      label,
      publish: req.publish === true,
      replacesSourceId: pred?.id ?? null,
      generation: pred ? pred.generation + 1 : 1,
    })
  }

  if (!blueprintId || blueprintId.length > 200) throw new HotcloneError("bad_request", "blueprintId is required.")
  const label = cleanLabel(req.label, blueprintId)
  const pred = predecessorFor(req.replacesSourceId, (p) => p.kind === "blueprint" && p.blueprintId === blueprintId)

  await assertPluginReady({ requireFileStorage: true })
  if (!(await callerCanUseBlueprint(caller, blueprintId, { fresh: true }))) {
    throw new HotcloneError("source_not_found", "That blueprint is not in your Ludus account.")
  }
  const blueprintYaml = await readBlueprintConfig(caller.apiKey, blueprintId)
  const operator = await ensureHotcloneOperator(caller.apiKey)
  const rangeId = await newSourceRangeId(operator.apiKey, "blueprint")
  const normalized = normalizeSourceConfig(blueprintYaml, rangeId)
  if (normalized.errors.length > 0) {
    throw new HotcloneError("source_incompatible", normalized.errors.join(" "), undefined, { errors: normalized.errors })
  }

  const source = insertSource({
    kind: "blueprint",
    blueprintId,
    matchKey: sourceMatchKey({ kind: "blueprint", blueprintId }),
    label,
    rangeId,
    ownerUsername: HOTCLONE_USERNAME,
    status: "deploying",
    published: false,
    replacesSourceId: pred?.id ?? null,
    generation: pred ? pred.generation + 1 : 1,
    configYaml: normalized.yaml,
    contentHash: hashConfig(blueprintYaml),
  })
  const payload: HotcloneSourceCreatePayload = {
    blueprintId,
    publish: req.publish === true,
    replacesSourceId: pred?.id ?? null,
  }
  const job = insertJob({
    kind: "source_create",
    sourceId: source.id,
    username: HOTCLONE_USERNAME,
    actorUsername: caller.actorUsername,
    payload,
    apiKey: operator.apiKey,
    assignApiKey: caller.apiKey,
    stepTotal: 5,
  })
  kickJobs()
  return { source: getSource(source.id) ?? source, jobId: job.id }
}

async function createGoadSource(
  caller: HotcloneCaller,
  req: Extract<HotcloneSourceCreateRequest, { kind: "goad" }>,
): Promise<HotcloneSourceCreateResponse> {
  const lab = typeof req.lab === "string" ? req.lab.trim() : ""
  const rawExt = Array.isArray(req.extensions) ? req.extensions : []
  if (rawExt.some((e) => typeof e !== "string")) throw new HotcloneError("bad_request", "extensions must be a list of names.")
  const extensions = sortedExtensions(rawExt as string[])
  const existingRangeId = typeof req.existingRangeId === "string" ? req.existingRangeId.trim() : ""
  const rangeId = existingRangeId || (typeof req.rangeId === "string" ? req.rangeId.trim() : "")
  if (existingRangeId) {
    if ((lab && !isGoadCatalogName(lab)) || extensions.some((e) => !isGoadCatalogName(e))) {
      throw new HotcloneError("bad_request", "Invalid GOAD lab or extension name.")
    }
    const label = cleanLabel(req.label, lab ? (extensions.length ? `${lab} + ${extensions.join(", ")}` : lab) : existingRangeId)
    const pred = predecessorFor(req.replacesSourceId, (p) => p.kind === "goad" && (!lab || p.goadLab === lab))
    await assertPluginReady()
    if (!isGoadConfigured()) throw new HotcloneError("bad_request", "GOAD is not configured on this LUX server.")
    return startSourceConversion(caller, {
      kind: "goad",
      rangeId: existingRangeId,
      ...(lab ? { lab } : {}),
      extensions,
      label,
      publish: req.publish === true,
      replacesSourceId: pred?.id ?? null,
      generation: pred ? pred.generation + 1 : 1,
    })
  }
  if (!lab || !isGoadCatalogName(lab) || extensions.some((e) => !isGoadCatalogName(e))) {
    throw new HotcloneError("bad_request", "Invalid GOAD lab or extension name.")
  }
  if (!HOTCLONE_SOURCE_RANGE_ID.test(rangeId)) {
    throw new HotcloneError("target_invalid", "A Hot Clone source range ID is HC followed by six letters or digits.")
  }
  if (sourceKindFromRangeId(rangeId) === "blueprint") {
    // Another LUX that finds this range reads HCBP as "built from a blueprint".
    throw new HotcloneError("target_invalid", "Range IDs that start with HCBP are for blueprint sources. Use another ID for a GOAD source.")
  }
  const label = cleanLabel(req.label, extensions.length ? `${lab} + ${extensions.join(", ")}` : lab)
  const pred = predecessorFor(req.replacesSourceId, (p) => p.kind === "goad" && p.goadLab === lab)

  await assertPluginReady({ requireFileStorage: true })
  if (!isGoadConfigured()) throw new HotcloneError("bad_request", "GOAD is not configured on this LUX server.")
  if (getSourceByRangeId(rangeId)) throw new HotcloneError("target_exists", `A Hot Clone source already uses range ${rangeId}.`)
  await ensureHotcloneOperator(caller.apiKey)

  const source = insertSource({
    kind: "goad",
    goadLab: lab,
    goadExtensions: extensions,
    matchKey: sourceMatchKey({ kind: "goad", lab, extensions }),
    label,
    rangeId,
    ownerUsername: HOTCLONE_USERNAME,
    status: "deploying",
    published: false,
    replacesSourceId: pred?.id ?? null,
    generation: pred ? pred.generation + 1 : 1,
  })
  return { source, jobId: null }
}

// ── Readiness ────────────────────────────────────────────────────────────────
async function goadDnsPlan(source: HotcloneSourceInternal, configYaml: string): Promise<HotcloneDnsPlan> {
  if (!source.goadLab) return []
  const raw = await readGoadDomainSources(source.goadLab, source.goadExtensions)
  const learned = learnGoadDomains(applyMemberDomains(raw.hosts, raw.joins), raw.domains, raw.plays, raw.inventory, raw.groups)
  return deriveDnsPlanFromGoadDirectory(configYaml, buildGoadDirectory(learned.hosts, learned.domains))
}

const KEEP_STATUS_ON_CHECK: ReadonlySet<HotcloneSourceStatus> = new Set(["ready", "stopped", "degraded"])

/**
 * §5.3. Reads the range, its config, and host facts; evaluates compatibility; stores the
 * result. When an unready source (`readyAt == null`) on a ready plugin has raw `efidisk*`
 * volumes on eligible member VMs, converts them to `qcow2` on an active file storage and
 * re-checks. A host or Ludus failure (other than a missing range) restores the previous
 * status and rethrows.
 */
export async function runReadiness(
  sourceId: string,
  apiKey: string,
  opts?: { log?: (line: string) => void },
): Promise<HotcloneSource> {
  const inflight = readinessInflight()
  const existing = inflight.get(sourceId)
  if (existing) return existing
  const promise = runReadinessInner(sourceId, apiKey, opts)
    .then(async (checked) => {
      await markStartOnBoot(sourceId)
      return checked
    })
    .finally(() => {
      if (inflight.get(sourceId) === promise) inflight.delete(sourceId)
    })
  inflight.set(sourceId, promise)
  return promise
}

/**
 * Called right after a check read the source's VMs from the host. Older stored VMIDs may belong
 * to other VMs by now. An added source is another LUX's to manage.
 */
async function markStartOnBoot(sourceId: string): Promise<void> {
  const source = getSourceInternal(sourceId)
  if (!source || source.imported || source.status === "error" || source.status === "deleting") return
  const done = onbootDone()
  const vmids = sourceVmids(source).filter((vmid) => !done.has(`${sourceId}:${vmid}`))
  if (vmids.length === 0) return
  try {
    await hostOps.setOnboot(vmids)
    for (const vmid of vmids) done.add(`${sourceId}:${vmid}`)
  } catch (err) {
    logAndSafeError("hotclone/onboot", err)
  }
}

async function runReadinessInner(
  sourceId: string,
  apiKey: string,
  opts?: { log?: (line: string) => void },
): Promise<HotcloneSource> {
  const source = requireSource(sourceId)
  const previous = source.status
  if (!KEEP_STATUS_ON_CHECK.has(previous)) updateSource(sourceId, { status: "verifying" })
  try {
    let range
    try {
      range = await getRange(apiKey, source.rangeId)
    } catch (err) {
      if (isLudusNotFound(err)) {
        return updateSource(sourceId, {
          status: "error",
          statusDetail: "The Ludus range no longer exists.",
          lastCheckedAt: Date.now(),
        })
      }
      throw err
    }
    const configYaml = await getRangeConfigYaml(apiKey, source.rangeId)
    let facts = await hostOps.facts(source.rangeId)
    const plugin = await getPluginStatus()
    const dnsPlan = source.kind === "goad" ? await goadDnsPlan(source, configYaml) : deriveDnsPlanFromLudusConfig(configYaml)

    let evaluated = evaluateSourceCompatibility({
      facts,
      configYaml,
      sourceRangeId: source.rangeId,
      rangeNumber: range.rangeNumber,
      plugin,
      testingEnabled: range.testingEnabled === true,
      rangeState: String(range.rangeState ?? ""),
    })
    let { members, errors } = cloneMembersFromConfig(configYaml, facts, dnsPlan)

    const efiConvertErrors: HotcloneCompatIssue[] = []
    if (
      source.readyAt == null &&
      plugin.ready &&
      String(range.rangeState ?? "") === "SUCCESS" &&
      range.testingEnabled !== true &&
      typeof hostOps.convertEfiDisk === "function"
    ) {
      const candidateVmids = new Set(members.map((m) => m.sourceVmid))
      const rawEfiVms = findRawEfiDiskVms(facts, candidateVmids)
      let convertedAny = false
      for (const vm of rawEfiVms) {
        const targetStorage = chooseEfiFileStorage(facts.storage, vm.preferredStorage)
        if (!targetStorage) {
          const msg = `Cannot convert \`${vm.name}\` raw EFI disk to qcow2: no active file storage (dir, cifs, or nfs) with VM disk images is available on the host.`
          opts?.log?.(msg)
          efiConvertErrors.push({ code: "efi_storage_missing", vm: vm.name, message: msg })
          continue
        }
        opts?.log?.(`Converting raw EFI disk on ${vm.name} (VMID ${vm.vmid}) to qcow2 on ${targetStorage}…`)
        try {
          const res = await hostOps.convertEfiDisk(source.rangeId, vm.vmid, targetStorage)
          if (res.converted > 0) {
            convertedAny = true
            opts?.log?.(`Converted ${res.converted} EFI disk(s) on ${vm.name} to qcow2 on ${targetStorage}.`)
          }
        } catch (err) {
          const reason = err instanceof Error ? err.message : String(err)
          const msg = `Automatic EFI disk conversion to qcow2 on ${targetStorage} failed for \`${vm.name}\`: ${reason}`
          opts?.log?.(msg)
          efiConvertErrors.push({ code: "efi_convert_failed", vm: vm.name, message: msg })
        }
      }
      if (convertedAny) {
        facts = await hostOps.facts(source.rangeId)
        evaluated = evaluateSourceCompatibility({
          facts,
          configYaml,
          sourceRangeId: source.rangeId,
          rangeNumber: range.rangeNumber,
          plugin,
          testingEnabled: false,
          rangeState: String(range.rangeState ?? ""),
        })
        ;({ members, errors } = cloneMembersFromConfig(configYaml, facts, dnsPlan))
      }
    }

    const resolvedGoadInstanceId =
      source.kind === "goad" ? (source.goadInstanceId ?? getInstanceIdForRange(source.rangeId)) : null
    const goadBlockers =
      source.kind === "goad" && !resolvedGoadInstanceId
        ? [
            {
              code: "goad_workspace_missing",
              vm: null,
              message: "No GOAD workspace is linked to this source range.",
            },
          ]
        : []
    const report: HotcloneCompatReport = {
      blockers: [
        ...efiConvertErrors,
        ...evaluated.blockers,
        ...errors.map((message) => ({ code: "config_member", vm: null, message })),
        ...goadBlockers,
      ],
      warnings: evaluated.warnings,
      ok: efiConvertErrors.length === 0 && evaluated.ok && errors.length === 0 && goadBlockers.length === 0,
    }
    const memberVmids = new Set(members.map((m) => m.sourceVmid))
    const ramMb = facts.vms.filter((vm) => memberVmids.has(vm.vmid)).reduce((sum, vm) => sum + (vm.memoryMb || 0), 0)

    let status = sourceStatusFromReport(report, facts)
    if (report.blockers.length > 0 && status !== "stopped") status = source.readyAt == null ? "error" : "degraded"
    const now = Date.now()
    const updated = updateSource(sourceId, {
      configYaml,
      facts,
      dnsPlan,
      compat: report,
      vmCount: members.length,
      ramMb,
      rangeNumber: range.rangeNumber ?? source.rangeNumber,
      ...(resolvedGoadInstanceId && resolvedGoadInstanceId !== source.goadInstanceId
        ? { goadInstanceId: resolvedGoadInstanceId }
        : {}),
      pluginVersion: plugin.version,
      lastCheckedAt: now,
      status,
      statusDetail: report.blockers[0]?.message ?? null,
      ...(status === "ready" && source.readyAt == null ? { readyAt: now } : {}),
    })
    if (status === "ready" && source.replacesSourceId) {
      const pred = getSource(source.replacesSourceId)
      if (pred && pred.retiredAt == null) {
        retireSourceForSuccessor(source.replacesSourceId, sourceId)
        return getSource(sourceId) ?? updated
      }
    }
    return updated
  } catch (err) {
    if (getSource(sourceId)) updateSource(sourceId, { status: previous, lastCheckedAt: Date.now() })
    throw err
  }
}

// ── GOAD reconciliation (§5.2) ───────────────────────────────────────────────
/**
 * Moves a GOAD source in `deploying` along as its GOAD task runs. With no API key a
 * finished task leaves the source in `verifying` for the next admin GET.
 */
export async function reconcileGoadSource(sourceId: string, apiKey: string | null): Promise<HotcloneSource | null> {
  const source = getSourceInternal(sourceId)
  if (!source || source.kind !== "goad") return source
  if (source.status !== "deploying" && !(source.status === "verifying" && apiKey)) return source

  const instanceId = source.goadInstanceId ?? getInstanceIdForRange(source.rangeId)
  if (instanceId && instanceId !== source.goadInstanceId) updateSource(sourceId, { goadInstanceId: instanceId })

  if (!instanceId) {
    // Conversion copies the GOAD workspace only after clone and guest cleanup.
    // The 15-minute fresh-install watchdog must not mark that in-progress source Failed.
    if (getActiveJobForSource(sourceId)?.kind === "source_convert") {
      return getSource(sourceId)
    }
    const ownerTaskRunning = listTasks().some((t) => t.status === "running" && sameOperator(t.username, source.ownerUsername))
    if (Date.now() - source.createdAt > sourceServiceTiming.goadNoWorkspaceMs && !ownerTaskRunning) {
      return updateSource(sourceId, { status: "error", statusDetail: "No GOAD workspace was created for this range." })
    }
    return getSource(sourceId)
  }

  if (source.status === "verifying") {
    return apiKey ? runReadiness(sourceId, apiKey) : getSource(sourceId)
  }
  const task = getLatestTaskForInstance(instanceId)
  if (!task || task.status === "running") return getSource(sourceId)
  if (task.status === "error" || task.status === "aborted" || (task.status === "completed" && (task.exitCode ?? 0) !== 0)) {
    return updateSource(sourceId, {
      status: "error",
      statusDetail: "The GOAD install failed. Open the instance page, fix it, then choose Recheck.",
    })
  }
  if (task.status === "completed" && (task.exitCode ?? 0) === 0) {
    if (!apiKey) return updateSource(sourceId, { status: "verifying" })
    return runReadiness(sourceId, apiKey)
  }
  return getSource(sourceId)
}

// ── Reconcile (§5.3) ─────────────────────────────────────────────────────────
const RECHECK_STATUSES: ReadonlySet<HotcloneSourceStatus> = new Set(["ready", "stopped", "degraded", "verifying"])

const gs = globalThis as typeof globalThis & {
  __luxHotcloneDepScan?: Map<string, number>
  __luxHotcloneGoadSub?: boolean
  /** `sourceId:vmid` pairs. */
  __luxHotcloneOnbootDone?: Set<string>
  __luxHotcloneReadiness?: Map<string, Promise<HotcloneSource>>
}
function depScans(): Map<string, number> {
  if (!gs.__luxHotcloneDepScan) gs.__luxHotcloneDepScan = new Map()
  return gs.__luxHotcloneDepScan
}
function onbootDone(): Set<string> {
  if (!gs.__luxHotcloneOnbootDone) gs.__luxHotcloneOnbootDone = new Set()
  return gs.__luxHotcloneOnbootDone
}
function readinessInflight(): Map<string, Promise<HotcloneSource>> {
  if (!gs.__luxHotcloneReadiness) gs.__luxHotcloneReadiness = new Map()
  return gs.__luxHotcloneReadiness
}

/** One host scan: live dependent count and `released_at` on clone rows whose VMs are gone. */
async function refreshDependents(source: HotcloneSourceInternal): Promise<void> {
  if (source.readyAt == null) {
    setDependentCount(source.id, 0)
    return
  }
  const vmids = sourceVmids(source)
  if (vmids.length === 0) return
  try {
    const deps = await hostOps.dependents(vmids)
    const live = new Set(deps.dependents.map((d) => d.vmid))
    setDependentCount(source.id, new Set(deps.dependents.map((d) => d.pool || `vm:${d.vmid}`)).size)
    for (const clone of listClonesForSource(source.id)) {
      if (!clone.targetVmids.some((vmid) => live.has(vmid))) markCloneReleased(clone.id)
    }
  } catch (err) {
    logAndSafeError("hotclone/dependents", err)
    setDependentCount(source.id, null)
  }
}

/** The same scan for one source, by ID. */
export async function refreshSourceDependents(id: string): Promise<void> {
  await refreshDependents(requireSource(id))
}

export async function reconcileSources(apiKey: string, opts?: { force?: boolean }): Promise<HotcloneSource[]> {
  const now = Date.now()
  const stale = (at: number | null | undefined) => opts?.force || at == null || now - at >= HOTCLONE_STATUS_TTL_MS
  const sources = listSourcesInternal()

  // Refresh sets start on boot again, in case someone turned it off.
  if (opts?.force) onbootDone().clear()
  const goadDeploying = sources.filter((s) => s.kind === "goad" && s.status === "deploying")
  await mapWithConcurrency(goadDeploying, 3, async (source) => {
    try {
      await reconcileGoadSource(source.id, apiKey)
    } catch (err) {
      logAndSafeError("hotclone/reconcile-goad", err)
    }
  })

  const due = sources.filter(
    (s) => RECHECK_STATUSES.has(s.status) && stale(s.lastCheckedAt) && !getActiveJobForSource(s.id),
  )
  await mapWithConcurrency(due, 3, async (source) => {
    try {
      await runReadiness(source.id, apiKey)
    } catch (err) {
      logAndSafeError("hotclone/readiness", err)
    }
  })

  const scans = depScans()
  const scanDue = listSourcesInternal().filter((s) => s.status !== "deleting" && stale(scans.get(s.id)))
  await mapWithConcurrency(scanDue, 3, async (source) => {
    scans.set(source.id, now)
    await refreshDependents(source)
  })

  return listSourcesInternal().map(publicSource)
}

const reconcileGate = globalThis as typeof globalThis & {
  __luxHotcloneReconcile?: { inflight: Promise<void> | null; at: number }
}

/** How often a plain list load may start a host reconcile. Refresh bypasses this. */
const RECONCILE_GAP_MS = 5 * 60 * 1000

/**
 * Starts a reconcile without making the Hot Clones page wait on host scans.
 * A second call while one is running, or inside the gap, does nothing.
 */
export function scheduleSourceReconcile(apiKey: string): void {
  const gate = reconcileGate.__luxHotcloneReconcile ?? { inflight: null, at: 0 }
  reconcileGate.__luxHotcloneReconcile = gate
  if (gate.inflight) return
  if (Date.now() - gate.at < RECONCILE_GAP_MS) return
  gate.at = Date.now()
  gate.inflight = reconcileSources(apiKey)
    .then(() => undefined)
    .catch((err) => {
      logAndSafeError("hotclone/reconcile", err)
    })
    .finally(() => {
      gate.inflight = null
    })
}

/** Drops the internal columns from a source. */
export function publicSource(source: HotcloneSourceInternal | HotcloneSource): HotcloneSource {
  const { ownerUserId, configYaml, facts, dnsPlan, creation, ...rest } = source as HotcloneSourceInternal
  void ownerUserId
  void configYaml
  void facts
  void dnsPlan
  void creation
  return rest
}

// ── Detail, patch ────────────────────────────────────────────────────────────
export function getSourceDetail(id: string): HotcloneSourceDetailResponse {
  const source = requireSource(id)
  return {
    source: publicSource(source),
    clones: listClonesForSource(id, { includeReleased: true }),
    jobs: listJobs({ sourceId: id, limit: 50 }),
    facts: source.facts,
  }
}

/** Publishing needs `ready` and not retired, and unpublishes the same `match_key` in one transaction. */
export function patchSource(id: string, req: HotcloneSourcePatchRequest): HotcloneSource {
  const source = requireSource(id)
  if (req.label !== undefined) updateSource(id, { label: cleanLabel(req.label, source.label) })
  if (req.published === true) {
    if (source.status !== "ready" || source.retiredAt != null) {
      throw new HotcloneError("source_not_ready", "Only a ready source that is not retired can be published.")
    }
    publishSourceExclusive(id)
  } else if (req.published === false) {
    updateSource(id, { published: false })
  }
  return getSource(id)!
}

// ── Actions (§5.4) ───────────────────────────────────────────────────────────
function assertNoActiveJob(sourceId: string, exceptJobId?: string): void {
  const active = getActiveJobForSource(sourceId)
  if (active && active.id !== exceptJobId) {
    throw new HotcloneError("target_busy", "A Hot Clone job is running for this source. Wait for it to finish.")
  }
}

function memberVmidsOf(source: HotcloneSourceInternal, facts: HotcloneHostFacts): Set<number> {
  if (source.configYaml) {
    const { members } = cloneMembersFromConfig(source.configYaml, facts, source.dnsPlan ?? [])
    if (members.length > 0) return new Set(members.map((m) => m.sourceVmid))
  }
  return new Set(facts.vms.map((vm) => vm.vmid))
}

async function waitForMembers(source: HotcloneSourceInternal, want: "running" | "stopped", maxMs: number): Promise<void> {
  const deadline = Date.now() + maxMs
  while (Date.now() < deadline) {
    try {
      const facts = await hostOps.facts(source.rangeId)
      const members = memberVmidsOf(source, facts)
      if (facts.vms.filter((vm) => members.has(vm.vmid)).every((vm) => vm.status === want)) return
    } catch {
      // Keep polling until the deadline.
    }
    await sleep(sourceServiceTiming.factsPollMs)
  }
}

export async function runSourceAction(
  caller: HotcloneCaller,
  id: string,
  action: HotcloneSourceAction,
): Promise<HotcloneSourceActionResponse> {
  const source = requireSource(id)
  switch (action) {
    case "stop": {
      if (source.status !== "ready" && source.status !== "degraded") {
        throw new HotcloneError("source_not_ready", "Only a ready source, or one that needs attention, can be stopped.")
      }
      assertNoActiveJob(id)
      await powerRange(caller.apiKey, source.rangeId, false)
      await waitForMembers(source, "stopped", sourceServiceTiming.stopWaitMs)
      return { source: await runReadiness(id, caller.apiKey) }
    }
    case "start": {
      if (source.status !== "stopped") throw new HotcloneError("source_not_ready", "Only a stopped source can be started.")
      assertNoActiveJob(id)
      await powerRange(caller.apiKey, source.rangeId, true)
      await waitForMembers(source, "running", sourceServiceTiming.startWaitMs)
      return { source: await runReadiness(id, caller.apiKey) }
    }
    case "recheck": {
      if (source.status === "deleting") throw new HotcloneError("source_not_ready", "This source is being deleted.")
      assertNoActiveJob(id)
      return { source: await runReadiness(id, caller.apiKey) }
    }
    case "heal": {
      if (source.status !== "degraded") throw new HotcloneError("source_not_ready", "Only a source that needs attention can be healed.")
      assertNoActiveJob(id)
      await hostOps.sourceHeal(source.rangeId)
      return { source: await runReadiness(id, caller.apiKey) }
    }
    case "rebuild": {
      if (!["ready", "stopped", "degraded", "error"].includes(source.status) || source.retiredAt != null) {
        throw new HotcloneError("source_not_ready", "This source cannot be rebuilt now.")
      }
      if (source.kind === "goad") return { source: publicSource(source) }
      if (!source.blueprintId) {
        throw new HotcloneError(
          "bad_request",
          "Standalone converted Ludus range sources cannot be rebuilt automatically. Convert the updated range again instead.",
        )
      }
      const created = await createSource(caller, {
        kind: "blueprint",
        blueprintId: source.blueprintId,
        label: source.label,
        replacesSourceId: source.id,
      })
      return { source: getSource(id)!, successor: created.source, jobId: created.jobId ?? undefined }
    }
    default:
      throw new HotcloneError("bad_request", "Unknown action.")
  }
}

// ── Delete (§5.4) ────────────────────────────────────────────────────────────
/** Route half of delete: refuses an active job or live dependents, then queues `source_delete`. */
export async function startSourceDelete(caller: HotcloneCaller, id: string): Promise<{ jobId: string }> {
  const source = requireSource(id)
  assertNoActiveJob(id)
  await assertNoDependents(source)
  const job = insertJob({
    kind: "source_delete",
    sourceId: id,
    username: caller.actorUsername,
    actorUsername: caller.actorUsername,
    payload: {},
    apiKey: caller.apiKey,
    stepTotal: 5,
  })
  kickJobs()
  return { jobId: job.id }
}

type SourceRangeProof =
  | { state: "ours"; claim: RangeClaim }
  /** Ludus answered 404, or LUX itself deleted the range. */
  | { state: "gone"; why: string }
  | { state: "kept"; why: string }

/**
 * Whether the range that holds this source's ID now is the one a LUX job made for it. Decided from
 * the source's write-once creation record, never from the number a later check read. A source
 * without that record (a GOAD install, or one an older LUX built) keeps its range.
 */
async function proveSourceRange(source: HotcloneSourceInternal, apiKey: string): Promise<SourceRangeProof> {
  const made = source.creation
  if (!made) return { state: "kept", why: "LUX has no record that it created this range" }
  if (made.rangeRemovedAt != null) return { state: "gone", why: "the failed build already deleted its range" }
  const claim: RangeClaim = {
    jobId: made.jobId,
    name: made.name,
    // After an unanswered DELETE the ID may hold a new range, so only the marker counts.
    markerSeen: made.rangeDeleteStartedAt != null ? true : made.markerSeen,
    createdNumber: made.rangeNumber,
    createdUserId: made.userId,
  }
  try {
    const seen = await inspectClaimedRange(apiKey, source.rangeId, claim)
    if (seen.identity === "ours") return { state: "ours", claim }
    if (seen.identity === "gone") return { state: "gone", why: "Ludus no longer lists it" }
    return {
      state: "kept",
      why: seen.identity === "other" ? "it is not the range LUX created" : "LUX cannot confirm that it is this source's range",
    }
  } catch (err) {
    const status = (err as { ludusStatus?: number }).ludusStatus
    if (source.readyAt == null && (status === 400 || status === 403)) return { state: "kept", why: "Ludus does not show it to you" }
    throw err
  }
}

async function assertNoDependents(source: HotcloneSourceInternal): Promise<void> {
  const vmids = liveSourceVmids(source)
  if (vmids.length === 0) return
  const deps = await hostOps.dependents(vmids)
  if (deps.dependents.length > 0) throw dependentsError(deps)
}

/** A failed conversion may have left a host clone job that still writes to this source's range. */
async function assertNoHostCloneRuns(rangeId: string): Promise<void> {
  await Promise.all(listUnresolvedRollbacks(rangeId).map(settleRollback))
  if (listUnresolvedRollbacks(rangeId).some((job) => !job.hostJobEnded)) {
    throw new HotcloneError("target_busy", `The host clone job for ${rangeId} may still be running. Try again later.`)
  }
}

async function sourceDeleteJobHandler(ctx: HotcloneJobContext): Promise<void> {
  const total = 5
  const id = ctx.job.sourceId
  try {
    await ctx.step("check_dependents", 1, total, async () => {
      const source = requireSource(id)
      assertNoActiveJob(id, ctx.job.id)
      await assertNoHostCloneRuns(source.rangeId)
      await assertNoDependents(source)
      updateSource(id, { status: "deleting", published: false, statusDetail: null })
      ctx.log(
        source.readyAt == null
          ? `Source ${source.rangeId} was never ready; skipping dependent check.`
          : `No clone depends on ${source.rangeId}.`,
      )
    })
    await ctx.step("delete_range", 2, total, async () => {
      const source = requireSource(id)
      const proof = await proveSourceRange(source, ctx.apiKey())
      if (proof.state !== "ours") {
        ctx.log(
          `Range ${source.rangeId} was not deleted in Ludus: ${proof.why}. Only the source entry in LUX is removed.${
            proof.state === "kept" ? " Check the range in Ludus and delete it there if you no longer need it." : ""
          }`,
        )
        // A range that stays keeps its disks. Its VMs may still read these layers.
        saveJobState<Record<string, unknown>>(ctx.job.id, (s) => ({ ...s, rangeLeft: proof.state === "kept" }))
        return
      }
      ctx.log(`Deleting range ${source.rangeId}.`)
      // Exact names from the config LUX recorded. A name that only contains the range ID proves nothing.
      const config = source.configYaml ? parseHotcloneConfig(source.configYaml, source.rangeId) : null
      const ownNames = new Set([...(config?.vms ?? []).map((vm) => vm.resolvedName), ...(config?.routerName ? [config.routerName] : [])])
      await deleteClaimedRange({
        apiKey: ctx.apiKey(),
        rangeId: source.rangeId,
        claim: proof.claim,
        allowVm: (vm) => ownNames.has(vm.name),
        recheck: () => assertNoDependents(source),
        onDeleting: (started) => markSourceRangeDeleting(id, started),
      })
      markSourceRangeRemoved(id)
      ctx.log(`Range ${source.rangeId} is gone.`)
    })
    await ctx.step("remove_goad_workspace", 3, total, async () => {
      const source = requireSource(id)
      const instanceId = source.creation?.goadInstanceId ?? source.goadInstanceId
      if (source.kind !== "goad" || !instanceId) return
      // After the range: a check that keeps the range must not cost it its workspace.
      const proof = await proveSourceRange(source, ctx.apiKey())
      const jobUuid = source.creation?.hostJobUuid
      if (proof.state === "kept" || !jobUuid || !source.creation?.goadInstanceId) {
        const why = proof.state === "kept" ? proof.why : "LUX has no record that it created this workspace"
        ctx.log(`GOAD workspace ${instanceId} was not removed: ${why}.`)
        return
      }
      // The host removes it only when it carries this conversion's marker.
      await unregisterGoadClone(instanceId, jobUuid)
      ctx.log(`Removed GOAD workspace ${instanceId}.`)
    })
    await ctx.step("collect_layers", 4, total, async () => {
      const vmids = liveSourceVmids(requireSource(id))
      if (vmids.length === 0 || (getJobInternal(ctx.job.id)?.state as { rangeLeft?: boolean })?.rangeLeft) return
      try {
        const gc = await hostOps.sourceGc(vmids)
        ctx.log(`Freed ${gc.freedBytes} bytes in ${gc.removed} files.${gc.skipped.length ? ` Skipped: ${gc.skipped.join(", ")}.` : ""}`)
      } catch (err) {
        ctx.log(`Could not remove the source disk layers: ${err instanceof Error ? err.message : String(err)}`)
      }
    })
    await ctx.step("forget", 5, total, async () => {
      deleteSourceRows(id)
      revalidateLudusResource("ranges")
      bustAdminCache()
    })
  } catch (err) {
    const source = getSource(id)
    if (source && source.status === "deleting") {
      updateSource(id, { status: "error", statusDetail: err instanceof Error ? err.message : String(err) })
    }
    throw err
  }
}

// ── Source create job (§5.2) ─────────────────────────────────────────────────
async function sourceCreateJobHandler(ctx: HotcloneJobContext): Promise<void> {
  const total = 5
  const id = ctx.job.sourceId
  const payload = ctx.job.payload as HotcloneSourceCreatePayload
  const readState = () => (getJobInternal(ctx.job.id)?.state ?? ctx.job.state) as HotcloneSourceCreateState
  const patchCreateState = (patch: Partial<HotcloneSourceCreateState>) => {
    const next = saveJobState<HotcloneSourceCreateState>(ctx.job.id, (s) => ({ ...s, ...patch }))
    ctx.job.state = next
    return next
  }
  /** Throws unless the source's range is still the one this job created. */
  const assertOwnRange = async () => {
    const { rangeId, creation } = requireSource(id)
    await assertClaimedRange(ctx.apiKey(), rangeId, {
      jobId: ctx.job.id,
      name: creation?.name ?? "",
      markerSeen: creation?.markerSeen,
      createdNumber: creation?.rangeNumber,
      createdUserId: creation?.userId,
    })
  }
  try {
    // A restart skips the completed steps, and the range can have changed hands since.
    if (readState().createdRange) await assertOwnRange()
    await ctx.step("create_range", 1, total, async () => {
      const source = requireSource(id)
      const state = readState()
      const name = source.creation?.name ?? `Hot Clone source: ${source.label}`
      const created = await createOrAdoptRange({
        apiKey: ctx.apiKey(),
        jobId: ctx.job.id,
        adminApiKey: ctx.assignApiKey(),
        rangeId: source.rangeId,
        name,
        description: SOURCE_RANGE_DESCRIPTION,
        ownerHint: source.ownerUsername,
        assignedBy: ctx.job.actorUsername,
        state: {
          createRangeStartedAt: state.createRangeStartedAt,
          createdRange: state.createdRange,
          rangeMarkerSeen: state.rangeMarkerSeen,
          targetRangeNumber: source.creation?.rangeNumber,
          targetUserId: source.creation?.userId,
        },
        markCreateStarted: (startedAt) => {
          patchCreateState({ createRangeStartedAt: startedAt, createdRangeName: startedAt == null ? undefined : name })
          if (startedAt == null) clearSourceCreation(id, ctx.job.id)
          else recordSourceCreation(id, ctx.job.id, { name, startedAt })
        },
        log: ctx.log,
      })
      patchCreateState({ createdRange: true, rangeMarkerSeen: created.markerSeen })
      recordSourceCreation(id, ctx.job.id, {
        rangeNumber: created.rangeNumber,
        userId: created.userId,
        markerSeen: created.markerSeen,
      })
      updateSource(id, { rangeNumber: created.rangeNumber, ownerUserId: created.userId ?? source.ownerUserId })
    })
    await ctx.step("set_config", 2, total, async () => {
      const source = requireSource(id)
      if (!source.configYaml) throw new HotcloneError("source_incompatible", "The source has no range config.")
      let configYaml = source.configYaml
      if (source.kind === "blueprint") {
        const depCheck = await checkHotcloneBlueprintDependencies({
          blueprintId: source.blueprintId ?? "",
          adminApiKey: ctx.assignApiKey() || undefined,
          hotcloneApiKey: ctx.apiKey(),
          configYaml,
        })
        const missingTemplates = depCheck.missing.filter((m) => m.kind === "template")
        if (missingTemplates.length > 0) {
          const detail = missingTemplates
            .map((t) => `${t.name} (${t.templateStatus === "unbuilt" ? "not built" : "not added"})`)
            .join(", ")
          ctx.log(`Required Packer template(s) are not ready: ${detail}.`)
          throw new HotcloneError(
            "source_incompatible",
            `Required Packer template(s) are not ready: ${detail}. Add and build them on the Templates page first.`,
          )
        }
        const missingAnsible = depCheck.missing.filter((m) => m.kind !== "template")
        if (missingAnsible.length > 0) {
          ctx.log(
            `Found ${missingAnsible.length} missing Ansible dependency item(s) for ${source.ownerUsername}: ${missingAnsible.map((m) => m.name).join(", ")}. Installing automatically…`,
          )
          const installed = await installHotcloneBlueprintDependencies({
            blueprintId: source.blueprintId,
            configYaml,
            missing: missingAnsible,
            adminApiKey: ctx.assignApiKey() || undefined,
            hotcloneApiKey: ctx.apiKey(),
            hotcloneUserId: source.ownerUserId,
            hotcloneLinuxUser: source.ownerUsername,
            log: ctx.log,
          })
          if (!installed.ok) {
            const summary = installed.failed.map((f) => `${f.name}: ${f.error}`).join("; ")
            throw new HotcloneError(
              "source_incompatible",
              `Could not install required Ansible dependencies for ${source.ownerUsername}: ${summary}`,
            )
          }
          if (installed.rewrittenConfigYaml && installed.rewrittenConfigYaml !== configYaml) {
            configYaml = installed.rewrittenConfigYaml
            updateSource(id, { configYaml })
            ctx.log("Adjusted range config role names to match installed Ansible roles.")
          }
        }
      }
      await putRangeConfigYaml(ctx.apiKey(), source.rangeId, configYaml)
      ctx.log("Saved the range config.")
    })
    await ctx.step("ludus_deploy", 3, total, async () => {
      const source = requireSource(id)
      const apiKey = ctx.apiKey()
      if (readState().deployRequestedAt) {
        ctx.log("Ludus deploy was already started before restart. Waiting for it to finish.")
        return
      }
      const router = await assertRouterTemplateReady(apiKey, { configYaml: source.configYaml ?? undefined })
      if (!router.ok) throw new HotcloneError("ludus_deploy_failed", router.error ?? "The router template is not ready.")
      try {
        const acl = await hostOps.ensureStorageAcl(source.ownerUsername)
        if (acl.granted.length > 0) {
          ctx.log(
            `Auto-fixed Proxmox storage permissions for ${source.ownerUsername}@pam (granted PVEDatastoreUser on: ${acl.granted.join(", ")}).`,
          )
        }
      } catch (err) {
        ctx.log(`Proxmox storage ACL check warning for ${source.ownerUsername}@pam: ${err instanceof Error ? err.message : String(err)}`)
      }
      try {
        const deps = await ensureLudusPlatformAnsibleRequirements(
          apiKey,
          undefined,
          (line) => {
            if (line.includes("Installing") || line.includes("Reinstalling") || line.includes("Failed")) {
              ctx.log(line)
            }
          },
          undefined,
          source.ownerUsername,
        )
        if (!deps.ok && deps.error) {
          ctx.log(`Platform Ansible dependency check warning for ${source.ownerUsername}: ${deps.error}`)
        }
      } catch (err) {
        ctx.log(`Platform Ansible dependency check warning for ${source.ownerUsername}: ${err instanceof Error ? err.message : String(err)}`)
      }
      await ensureRangeDeployHostPatches({}, { configText: source.configYaml })
      await assertOwnRange()
      const { requestedAt } = await deployRange(apiKey, source.rangeId, null, source.ownerUsername)
      patchCreateState({ deployRequestedAt: requestedAt })
      ctx.log("Ludus is deploying the source range. Follow it in Range Logs.")
    })
    await ctx.step("wait_deploy", 4, total, async () => {
      const source = requireSource(id)
      const requestedAt = readState().deployRequestedAt ?? Date.now()
      const result = await waitForLudusRangeDeploy({
        apiKey: ctx.apiKey(),
        rangeId: source.rangeId,
        requestedAt,
        log: ctx.log,
        cancelled: () => ctx.cancelled(),
      })
      ctx.log(`Ludus deploy ended: ${result}`)
      if (result !== "SUCCESS") {
        const { summary } = await captureLudusDeployFailure(ctx.apiKey(), source.rangeId, ctx.log)
        const detail = summary
          ? `Ludus deploy failed: ${summary}`
          : `Ludus deploy failed. Open Range Logs for ${source.rangeId}.`
        updateSource(id, { status: "error", statusDetail: detail })
        throw new HotcloneError(
          "ludus_deploy_failed",
          `Ludus deploy failed (${result}).${summary ? ` ${summary}` : ` Open Range Logs for ${source.rangeId}.`}`,
        )
      }
    })
    await ctx.step("readiness", 5, total, async () => {
      const checked = await runReadiness(id, ctx.apiKey(), { log: ctx.log })
      if (checked.status !== "ready") {
        throw new HotcloneError(
          "source_incompatible",
          checked.statusDetail ? `The source is not ready: ${checked.statusDetail}` : `The source is ${checked.status}.`,
        )
      }
      if (payload.replacesSourceId) {
        retireSourceForSuccessor(payload.replacesSourceId, id)
        ctx.log("The previous source is retired.")
      }
      if (payload.publish) publishSourceExclusive(id)
      const vmids = sourceVmids(requireSource(id))
      try {
        await hostOps.setOnboot(vmids)
        ctx.log(`Start on boot is set for ${vmids.length} VMs.`)
      } catch (err) {
        ctx.log(`Could not set start on boot: ${err instanceof Error ? err.message : String(err)}`)
      }
      ctx.log("The source is ready.")
    })
  } catch (err) {
    const source = getSource(id)
    if (source && source.status !== "error" && source.status !== "ready") {
      updateSource(id, {
        status: "error",
        statusDetail: isHotcloneError(err) ? err.message : "The source build failed. Open the job log.",
      })
    }
    throw err
  }
}

/** Registers the source job handlers and the GOAD task subscription. Idempotent. */
export function registerSourceJobHandlers(): void {
  registerJobHandler("source_create", sourceCreateJobHandler)
  registerJobHandler("source_convert", (ctx) =>
    runSourceConvertJob(ctx, async (sourceId, apiKey) => {
      await runReadiness(sourceId, apiKey)
    }),
  )
  registerRollbackHandler("source_convert", (ctx) =>
    rollbackSourceConvert(
      ctx,
      new HotcloneError(ctx.job.errorCode ?? "clone_failed", ctx.job.error ?? "Source conversion failed."),
    ),
  )
  registerJobHandler("source_delete", sourceDeleteJobHandler)
  if (gs.__luxHotcloneGoadSub) return
  gs.__luxHotcloneGoadSub = true
  subscribeToTaskStatusEvents(() => {
    for (const source of listSourcesInternal()) {
      if (source.kind !== "goad" || source.status !== "deploying") continue
      void reconcileGoadSource(source.id, null).catch((err) => logAndSafeError("hotclone/goad-task-event", err))
    }
  })
}

// ── Availability (§4.1 /available) ───────────────────────────────────────────
const UNUSABLE_REASON: Partial<Record<HotcloneSourceStatus, string>> = {
  deploying: "The Hot Clone for this selection is still being built.",
  verifying: "The Hot Clone for this selection is being checked.",
  stopped: "The Hot Clone for this selection is stopped.",
  degraded: "The Hot Clone for this selection needs attention from an administrator.",
  error: "The Hot Clone for this selection failed to build.",
  deleting: "The Hot Clone for this selection is being deleted.",
}

const blueprintStaleCache = new TtlCache<boolean>(60_000, 128)

async function blueprintStale(caller: HotcloneCaller, source: HotcloneSourceInternal): Promise<boolean> {
  if (source.kind !== "blueprint" || !source.blueprintId || !source.contentHash) return false
  const check = async (): Promise<boolean> => {
    try {
      return hashConfig(await readBlueprintConfig(caller.apiKey, source.blueprintId!)) !== source.contentHash
    } catch {
      return false
    }
  }
  if (process.env.VITEST) return check()
  return blueprintStaleCache.resolve(`${source.blueprintId}:${source.contentHash}`, check)
}

function sameSet(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((v, i) => v === b[i])
}

/**
 * What a deploy screen may offer. Non-admins (and admins impersonating another user)
 * see published sources only. A non-impersonating admin may also use an unpublished
 * ready source.
 */
export async function getAvailability(caller: HotcloneCaller, query: HotcloneAvailabilityQuery): Promise<HotcloneAvailability> {
  const empty: HotcloneAvailability = { pluginReady: false, source: null, reason: null, otherExtensionSets: [] }
  const pluginReady = await pluginReadySafe()
  empty.pluginReady = pluginReady
  const isDirectAdmin = caller.isAdmin && !caller.impersonating

  if (query.kind === "blueprint") {
    if (!isDirectAdmin && !(await callerCanUseBlueprint(caller, query.blueprintId))) return empty
  } else if (!callerCanUseGoad(caller)) {
    return empty
  }

  const matchKey = sourceMatchKey(query)
  const candidates = isDirectAdmin ? findSourcesByMatchKey(matchKey) : findPublishedSources(matchKey)
  const ordered = [...candidates].sort((a, b) => Number(b.published) - Number(a.published))
  const usable = ordered.find((s) => s.status === "ready" && s.retiredAt == null)

  let otherExtensionSets: string[][] = []
  if (query.kind === "goad") {
    const want = sortedExtensions(query.extensions)
    const seen = new Set<string>()
    for (const s of listSourcesForGoadLab(query.lab)) {
      if (s.retiredAt != null || s.status !== "ready") continue
      if (!isDirectAdmin && !s.published) continue
      if (sameSet(s.goadExtensions, want)) continue
      const key = s.goadExtensions.join(",")
      if (seen.has(key)) continue
      seen.add(key)
      otherExtensionSets.push([...s.goadExtensions])
    }
    if (usable && pluginReady) otherExtensionSets = []
  }

  if (!usable) {
    const first = ordered[0]
    return { pluginReady, source: null, reason: first ? (UNUSABLE_REASON[first.status] ?? null) : null, otherExtensionSets }
  }
  if (!pluginReady) {
    return { pluginReady, source: null, reason: "Hot Clone is not available on the Ludus host right now.", otherExtensionSets }
  }
  return {
    pluginReady,
    source: availableSourceView(usable, { stale: await blueprintStale(caller, usable) }),
    reason: null,
    otherExtensionSets: [],
  }
}

function summarizeSourceVms(source: HotcloneSourceInternal): { vms: HotcloneReadyVmSummary[]; vlans: number[] } {
  const factsByName = new Map<string, HotcloneHostFacts["vms"][number]>()
  for (const vm of source.facts?.vms ?? []) {
    factsByName.set(vm.name.toLowerCase(), vm)
  }
  const vlanSet = new Set<number>()
  const vms: HotcloneReadyVmSummary[] = []
  const parsed = source.configYaml ? parseHotcloneConfig(source.configYaml, source.rangeId) : null
  if (parsed && parsed.vms.length > 0) {
    for (const cfg of parsed.vms) {
      const fact = factsByName.get(cfg.resolvedName.toLowerCase())
      if (cfg.vlan != null) vlanSet.add(cfg.vlan)
      const os: "linux" | "windows" | "other" = fact
        ? osKindFromOstype(fact.ostype)
        : cfg.windows
          ? "windows"
          : cfg.linux
            ? "linux"
            : "other"
      vms.push({
        name: cfg.hostname || cfg.resolvedName,
        template: cfg.template || null,
        vlan: cfg.vlan,
        os,
        ramMb: fact?.memoryMb ?? 0,
        cpus: null,
        role: cfg.domainRole !== "none" ? cfg.domainRole : null,
      })
    }
  } else if (source.facts?.vms?.length) {
    for (const vm of source.facts.vms) {
      if (/-router-/i.test(vm.name)) continue
      const tag = vm.nics[0]?.tag ?? null
      if (tag != null) vlanSet.add(tag)
      vms.push({
        name: vm.name.replace(new RegExp(`^${source.rangeId}-`, "i"), ""),
        template: null,
        vlan: tag,
        os: osKindFromOstype(vm.ostype),
        ramMb: vm.memoryMb ?? 0,
        cpus: null,
        role: null,
      })
    }
  }
  return { vms, vlans: [...vlanSet].sort((a, b) => a - b) }
}

/**
 * Fast catalog of every ready Hot Clone source the caller can deploy from.
 * Reads SQLite + cached plugin readiness + at most one cached blueprint-list call
 * for non-admins — zero per-source SSH or Ludus calls.
 */
export async function getReadyCatalog(caller: HotcloneCaller): Promise<HotcloneReadyCatalog> {
  const isDirectAdmin = caller.isAdmin && !caller.impersonating
  const allSources = listSourcesInternal()
  if (isDirectAdmin && caller.apiKey) {
    const pendingGoad = allSources.filter(
      (s) => s.kind === "goad" && s.retiredAt == null && (s.status === "verifying" || s.status === "deploying"),
    )
    if (pendingGoad.length > 0) {
      await mapWithConcurrency(pendingGoad, 3, async (s) => {
        try {
          await reconcileGoadSource(s.id, caller.apiKey)
        } catch {
          // Best effort: never fail the ready catalog on one source's check.
        }
      })
    }
  }
  const pluginReady = await pluginReadySafe()
  const goadOk = callerCanUseGoad(caller)
  const readySources = listSourcesInternal().filter(
    (s) => s.status === "ready" && s.retiredAt == null && (isDirectAdmin || s.published),
  )
  const hasBlueprints = !isDirectAdmin && readySources.some((s) => s.kind === "blueprint" && !!s.blueprintId)
  const allowedBlueprints = hasBlueprints ? await listCallerBlueprintIds(caller) : null

  const items: HotcloneReadyItem[] = []
  for (const s of readySources) {
    if (s.kind === "goad" && !goadOk) continue
    if (s.kind === "blueprint" && !isDirectAdmin) {
      if (s.blueprintId && !allowedBlueprints?.has(s.blueprintId)) continue
    }
    const { vms, vlans } = summarizeSourceVms(s)
    items.push({
      id: s.id,
      kind: s.kind,
      label: s.label,
      blueprintId: s.blueprintId,
      goadLab: s.goadLab,
      goadExtensions: [...s.goadExtensions],
      published: s.published,
      vmCount: s.vmCount || vms.length,
      ramMb: s.ramMb,
      vms,
      vlans,
      readyAt: s.readyAt,
      cloneCount: s.cloneCount,
    })
  }
  items.sort((a, b) => Number(b.published) - Number(a.published) || a.label.localeCompare(b.label))
  return { pluginReady, items }
}
