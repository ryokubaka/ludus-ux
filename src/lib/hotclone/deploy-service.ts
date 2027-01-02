/**
 * Deploy from a Hot Clone: preflight, the eleven job steps, and rollback (spec §5.5).
 *
 * Rule from §0.5 (H9): no Ludus run starts on the target range while a clone in it
 * reports a source-range address. Step `readdress_guests` moves every clone through
 * the QEMU guest agent, and step `ludus_network` checks again before it calls Ludus.
 */
import "server-only"
import { randomUUID } from "node:crypto"
import { bustAdminCache } from "@/lib/admin/admin-data"
import { mapWithConcurrency } from "@/lib/core/concurrency"
import { checkRateLimit } from "@/lib/core/rate-limit"
import { isGoadCatalogName } from "@/lib/goad/goad-wizard-args"
import { reconcilePbAfterFollowOnLudusDeploy } from "@/lib/goad/goad-ludus-reconcile"
import { invalidateGoadInstanceCache } from "@/lib/goad/goad-ssh"
import { assertSourceUsableBy, type HotcloneCaller } from "@/lib/hotclone/access"
import {
  assertNoSourceAddresses as assertNoSourceAddressesShared,
  captureLudusDeployFailure,
  createOrAdoptRange,
  errorText,
  followHostClone,
  isInHotcloneBand,
  mapAllocatedCloneMembers,
  probeResumedHostClone,
  readFullCloneOutput,
  readdressScriptForMember,
  rollbackHostClone,
  retryWhileBusy as retryWhileBusyShared,
  rollbackCreatedRange,
  runGuestScriptsOrdered,
  sleep,
  waitForLudusRangeDeploy,
} from "@/lib/hotclone/clone-pipeline"
import { evaluateSourceCompatibility } from "@/lib/hotclone/compat"
import {
  HOTCLONE_DEPLOY_TAGS,
  HOTCLONE_MEMORY_HEADROOM_MB,
  HOTCLONE_SOURCE_RANGE_ID,
  HOTCLONE_TARGET_RANGE_ID,
} from "@/lib/hotclone/constants"
import { assertClaimedRange, destroyGateTiming, probeTarget, rangeClaimFromState } from "@/lib/hotclone/destroy-gate"
import { HotcloneError, isHotcloneError } from "@/lib/hotclone/errors"
import { chooseGoadCloneInstanceId, registerGoadClone, unregisterGoadClone } from "@/lib/hotclone/goad-workspace"
import {
  HOTCLONE_CLEANUP_OK,
  HOTCLONE_READDRESS_OK,
  windowsStaleNetworkScript,
} from "@/lib/hotclone/guest-scripts"
import { hostOps } from "@/lib/hotclone/host-ops"
import { parseCloneOutput } from "@/lib/hotclone/host-parse"
import { emitJobEvent } from "@/lib/hotclone/job-log"
import {
  finishJob,
  kickJobs,
  registerJobHandler,
  registerRollbackHandler,
  withHostCloneLock,
  type HotcloneJobContext,
  type HotcloneJobHandler,
} from "@/lib/hotclone/job-runner"
import {
  deleteRangeVmsAndWait,
  deployRange,
  getRange,
  getRangeConfigYaml,
  isLudusNotFound,
  putRangeConfigYaml,
  rangeExists,
} from "@/lib/hotclone/ludus-range"
import { buildPlanDraft, rangeBridgeKind } from "@/lib/hotclone/plan"
import { getPluginStatus } from "@/lib/hotclone/plugin-service"
import { buildTargetRangeConfig, cloneMembersFromConfig, configRouterName, isRouterVmName } from "@/lib/hotclone/range-config"
import { settleRollback } from "@/lib/hotclone/rollback-settle"
import {
  getCloneByTargetRange,
  getJobInternal,
  getSourceByRangeId,
  getSourceInternal,
  insertClone,
  insertJob,
  listUnresolvedRollbacks,
  markCloneReleased,
  recordSourceCloned,
  saveJobState,
  updateJob,
  updateSource,
} from "@/lib/hotclone/store"
import { verifyOwnedTargetRange } from "@/lib/hotclone/target-ranges"
import {
  HOTCLONE_DEPLOY_STEPS,
  type HotcloneCloneMember,
  type HotcloneDeployPayload,
  type HotcloneDeployRequest,
  type HotcloneDeployResponse,
  type HotcloneDeployState,
  type HotcloneDeployStep,
  type HotcloneEntryPoint,
  type HotcloneHostFacts,
  type HotcloneSourceInternal,
} from "@/lib/hotclone/types"
import { writeAppLog } from "@/lib/logs/app-log"
import { revalidateLudusResource } from "@/lib/ludus/ludus-cache-revalidate"
import { routerTemplateBlockMessage } from "@/lib/ludus/ludus-router-template"
import { assertRouterTemplateReady } from "@/lib/ludus/ludus-router-template-assert"
import { ensureRangeDeployHostPatches } from "@/lib/range/range-deploy-host-patches"
import { ipv4Octet } from "@/lib/range/sync-ip-prefix"
import { logAndSafeError } from "@/lib/ui/safe-client-error"

/** Poll intervals, attempt counts, and limits. Tests shorten them. */
export const deployServiceTiming = {
  clonePollMs: 1_000,
  /** The clone step gives up after this long (it may queue behind another clone on the host). */
  cloneMaxMs: 60 * 60_000,
  /** Consecutive failed status reads before the clone step fails. */
  clonePollErrorLimit: 30,
  /** Rollback waits this long for a host clone job to end. It never stops the unit. */
  hostJobWaitMs: 15 * 60_000,
  hostJobPollMs: 5_000,
  /** `plugin_busy` from cleanup or heal: retry interval and limit. */
  busyRetryMs: 10_000,
  busyMaxMs: 10 * 60_000,
  rebootWaitSeconds: 300,
  readdressAttempts: 3,
  readdressRetryMs: 10_000,
  /** The address gate retries a silent guest agent this many times. It never passes a source address. */
  gateAttempts: 3,
  gateRetryMs: 10_000,
  cleanupAttempts: 5,
  cleanupRetryMs: 30_000,
  verifyMaxMs: 120_000,
  verifyPollMs: 5_000,
}

const STEP_TOTAL = HOTCLONE_DEPLOY_STEPS.length
const RATE_LIMIT = 6
const RATE_WINDOW_MS = 10 * 60_000
const NETWORK_RULES_MAX_BYTES = 64 * 1024
const ENTRY_POINTS: ReadonlySet<HotcloneEntryPoint> = new Set([
  "blueprints",
  "range-new",
  "goad-new",
  "range-builder",
  "admin",
  "hotclone-ready",
  "exercise",
])
const EXISTING_RANGE_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/
const IN_FLIGHT = new Set(["DEPLOYING", "WAITING"])
const GUEST_CONCURRENCY = 3

function toHotcloneError(err: unknown): HotcloneError {
  if (isHotcloneError(err)) return err
  return new HotcloneError("host_op_failed", logAndSafeError("hotclone/deploy", err, "The deploy failed on the server."))
}

function octetOf(rangeNumber: unknown): number | null {
  const text = ipv4Octet(typeof rangeNumber === "number" ? rangeNumber : null)
  const n = text == null ? NaN : Number(text)
  return Number.isInteger(n) && n >= 1 && n <= 255 ? n : null
}

// ── Preflight (POST /api/hotclone/deploys) ───────────────────────────────────
function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

/** Body shape of `POST /api/hotclone/deploys`. Throws `bad_request` or `target_invalid`. */
export function parseDeployRequest(body: unknown): HotcloneDeployRequest {
  if (!isPlainObject(body)) throw new HotcloneError("bad_request", "The request body must be a JSON object.")
  const sourceId = typeof body.sourceId === "string" ? body.sourceId.trim() : ""
  if (!/^hcs_[A-Za-z0-9_]{8,40}$/.test(sourceId)) throw new HotcloneError("bad_request", "sourceId is required.")
  const entry = body.entry as HotcloneEntryPoint
  if (typeof entry !== "string" || !ENTRY_POINTS.has(entry)) throw new HotcloneError("bad_request", "entry is not a known deploy screen.")

  const rawTarget = body.target
  if (!isPlainObject(rawTarget)) throw new HotcloneError("bad_request", "target is required.")
  const rangeId = typeof rawTarget.rangeId === "string" ? rawTarget.rangeId.trim() : ""
  let target: HotcloneDeployRequest["target"]
  if (rawTarget.mode === "new") {
    if (!HOTCLONE_TARGET_RANGE_ID.test(rangeId) || HOTCLONE_SOURCE_RANGE_ID.test(rangeId)) {
      throw new HotcloneError(
        "target_invalid",
        "A range ID starts with a letter and has 2 to 32 letters, digits, hyphens, or underscores. IDs like HC1A2B3C are kept for Hot Clone sources.",
      )
    }
    const name = typeof rawTarget.name === "string" ? rawTarget.name.trim() : ""
    if (!name || name.length > 64 || /[\u0000-\u001f\u007f]/.test(name)) {
      throw new HotcloneError("target_invalid", "The range name must be 1 to 64 characters with no control characters.")
    }
    let description: string | undefined
    if (rawTarget.description !== undefined && rawTarget.description !== null) {
      if (typeof rawTarget.description !== "string" || rawTarget.description.length > 500 || /[\u0000-\u0008\u000b-\u001f\u007f]/.test(rawTarget.description)) {
        throw new HotcloneError("target_invalid", "The range description must be text of at most 500 characters.")
      }
      description = rawTarget.description.trim() || undefined
    }
    target = { mode: "new", rangeId, name, ...(description ? { description } : {}) }
  } else if (rawTarget.mode === "existing") {
    if (!EXISTING_RANGE_ID.test(rangeId)) throw new HotcloneError("target_invalid", "That range ID is not valid.")
    target = { mode: "existing", rangeId }
  } else {
    throw new HotcloneError("bad_request", "target.mode must be new or existing.")
  }

  let networkRules: Record<string, unknown> | undefined
  if (body.networkRules !== undefined && body.networkRules !== null) {
    if (!isPlainObject(body.networkRules)) throw new HotcloneError("bad_request", "networkRules must be an object.")
    if (Buffer.byteLength(JSON.stringify(body.networkRules), "utf8") > NETWORK_RULES_MAX_BYTES) {
      throw new HotcloneError("bad_request", "networkRules is larger than 64 KiB.")
    }
    if (body.networkRules.rules !== undefined) {
      if (!Array.isArray(body.networkRules.rules) || body.networkRules.rules.some((r) => !isPlainObject(r))) {
        throw new HotcloneError("bad_request", "networkRules.rules must be a list of rule objects.")
      }
    }
    for (const key of ["inter_vlan_default", "external_default", "wireguard_vlan_default"] as const) {
      const val = body.networkRules[key]
      if (val !== undefined && (typeof val !== "string" || !/^(ACCEPT|REJECT|DROP)$/i.test(val.trim()))) {
        throw new HotcloneError("bad_request", `networkRules.${key} must be ACCEPT, REJECT, or DROP.`)
      }
    }
    if (body.networkRules.always_blocked_networks !== undefined) {
      if (
        !Array.isArray(body.networkRules.always_blocked_networks) ||
        body.networkRules.always_blocked_networks.some((v) => typeof v !== "string")
      ) {
        throw new HotcloneError("bad_request", "networkRules.always_blocked_networks must be a list of strings.")
      }
    }
    networkRules = body.networkRules
  }
  let extraGoadExtensions: string[] | undefined
  if (body.extraGoadExtensions !== undefined && body.extraGoadExtensions !== null) {
    if (!Array.isArray(body.extraGoadExtensions) || body.extraGoadExtensions.length > 20) {
      throw new HotcloneError("bad_request", "extraGoadExtensions must be a list of up to 20 extension names.")
    }
    const clean: string[] = []
    for (const raw of body.extraGoadExtensions) {
      if (typeof raw !== "string" || !isGoadCatalogName(raw.trim())) {
        throw new HotcloneError("bad_request", "extraGoadExtensions contains an invalid extension name.")
      }
      const name = raw.trim()
      if (!clean.includes(name)) clean.push(name)
    }
    if (clean.length > 0) extraGoadExtensions = clean
  }
  return {
    sourceId,
    target,
    entry,
    ...(networkRules ? { networkRules } : {}),
    ...(extraGoadExtensions ? { extraGoadExtensions } : {}),
  }
}

async function assertPluginReadyForDeploy(): Promise<void> {
  let status: Awaited<ReturnType<typeof getPluginStatus>> | null = null
  try {
    status = await getPluginStatus()
  } catch {
    status = null
  }
  if (status?.ready) return
  if (status?.installed && status.needsRepair) {
    throw new HotcloneError("plugin_needs_repair", "Hot Clone on the Ludus host needs a repair. Ask an administrator.")
  }
  throw new HotcloneError("plugin_not_installed", "Hot Clone is not available on the Ludus host right now.")
}

/**
 * `POST /api/hotclone/deploys`: every check that can answer at once, then a queued job.
 * Host operations for the job run with LUX's privileged account only after these pass.
 */
export async function startHotcloneDeploy(caller: HotcloneCaller, req: HotcloneDeployRequest): Promise<HotcloneDeployResponse> {
  const limit = checkRateLimit(`hotclone-deploy:${caller.ownerUsername.toLowerCase()}`, RATE_LIMIT, RATE_WINDOW_MS)
  if (!limit.allowed) {
    throw new HotcloneError("bad_request", `Too many Hot Clone deploys. Try again in ${limit.retryAfterSec ?? 60} seconds.`, 429)
  }
  const request = parseDeployRequest(req)

  const source = getSourceInternal(request.sourceId)
  if (!source) throw new HotcloneError("source_not_found", "That Hot Clone source does not exist.")
  await assertSourceUsableBy(caller, source)
  if (!source.published && !(caller.isAdmin && !caller.impersonating)) {
    throw new HotcloneError("source_not_published", "That Hot Clone source is not published.")
  }
  if (source.status !== "ready" || source.retiredAt != null) {
    throw new HotcloneError("source_not_ready", "That Hot Clone source is not ready. Use the standard deploy, or try again later.")
  }
  if (octetOf(source.rangeNumber) == null || !source.configYaml) {
    throw new HotcloneError("source_not_ready", "That Hot Clone source needs a recheck by an administrator.")
  }
  await assertPluginReadyForDeploy()

  const rangeId = request.target.rangeId
  if (getSourceByRangeId(rangeId)) {
    throw new HotcloneError("target_invalid", `${rangeId} is a Hot Clone source and cannot be a deploy target.`)
  }
  await Promise.all(listUnresolvedRollbacks(rangeId).map(settleRollback))
  if (listUnresolvedRollbacks(rangeId).some((job) => !job.hostJobEnded)) {
    throw new HotcloneError(
      "target_busy",
      `The rollback of an earlier Hot Clone job for ${rangeId} failed, and its clone job on the Ludus host may still be running. Try again later.`,
    )
  }
  if (request.target.mode === "new") {
    if (await rangeExists(caller.apiKey, rangeId)) {
      throw new HotcloneError("target_exists", `Range ${rangeId} already exists. Pick another range ID.`)
    }
  } else {
    const range = await verifyOwnedTargetRange(caller, rangeId)
    const state = String(range.rangeState ?? "").trim().toUpperCase()
    if (IN_FLIGHT.has(state) || state === "DESTROYING") {
      throw new HotcloneError("target_busy", `Range ${rangeId} is busy (${state}). Wait for it to finish.`)
    }
    if (range.testingEnabled === true) {
      throw new HotcloneError("target_busy", `Range ${rangeId} is in testing mode. Stop testing mode before overwriting it.`)
    }
  }

  const payload: HotcloneDeployPayload = { request, linuxUser: caller.linuxUser, impersonating: caller.impersonating }
  const job = insertJob({
    kind: "deploy",
    sourceId: source.id,
    username: caller.ownerUsername,
    actorUsername: caller.actorUsername,
    targetRangeId: rangeId,
    payload,
    apiKey: caller.apiKey,
    stepTotal: STEP_TOTAL,
  })
  writeAppLog({
    category: "app",
    event: "hotclone_deploy_start",
    username: caller.actorUsername,
    outcome: "success",
    detail: `job=${job.id} source=${source.id} target=${rangeId} mode=${request.target.mode} entry=${request.entry} owner=${caller.ownerUsername}`,
  })
  registerDeployJobHandlers()
  kickJobs()
  return { jobId: job.id, sourceId: source.id, targetRangeId: rangeId }
}

// ── Job state helpers ────────────────────────────────────────────────────────
function st(ctx: HotcloneJobContext): HotcloneDeployState {
  return ctx.job.state as HotcloneDeployState
}

function patchState(ctx: HotcloneJobContext, patch: Partial<HotcloneDeployState>): HotcloneDeployState {
  const next = saveJobState<HotcloneDeployState>(ctx.job.id, (state) => ({ ...state, ...patch }))
  ctx.job.state = next
  return next
}

/** The user who asked for the deploy, from the job. Never an admin here: ownership must be direct. */
function callerOfJob(ctx: HotcloneJobContext): HotcloneCaller {
  const payload = ctx.job.payload as HotcloneDeployPayload
  return {
    actorUsername: ctx.job.actorUsername,
    ownerUsername: ctx.job.username,
    apiKey: ctx.apiKey(),
    isAdmin: false,
    impersonating: payload.impersonating,
    linuxUser: payload.linuxUser,
  }
}

function requireSource(ctx: HotcloneJobContext): HotcloneSourceInternal {
  const source = getSourceInternal(ctx.job.sourceId)
  if (!source) throw new HotcloneError("source_not_found", "The Hot Clone source of this job no longer exists.")
  return source
}

function requireConfig(source: HotcloneSourceInternal): string {
  if (!source.configYaml) throw new HotcloneError("source_not_ready", "The source has no stored range config. Run Recheck on the source.")
  return source.configYaml
}

interface Octets { srcOctet: number; tgtOctet: number; srcN: number; tgtN: number }

function requireOctets(ctx: HotcloneJobContext, source: HotcloneSourceInternal): Octets {
  const tgtN = st(ctx).targetRangeNumber
  const srcOctet = octetOf(source.rangeNumber)
  const tgtOctet = octetOf(tgtN)
  if (srcOctet == null) throw new HotcloneError("source_not_ready", "The source range number is not usable as an IPv4 octet.")
  if (tgtOctet == null) {
    throw new HotcloneError("target_invalid", `Range number ${String(tgtN)} is above 255. Hot Clone needs a range number from 1 to 255.`)
  }
  return { srcOctet, tgtOctet, srcN: source.rangeNumber as number, tgtN: tgtN as number }
}

function targetConfig(ctx: HotcloneJobContext, source: HotcloneSourceInternal, o: Octets): string {
  const { request } = ctx.job.payload as HotcloneDeployPayload
  try {
    return buildTargetRangeConfig({
      sourceConfigYaml: requireConfig(source),
      sourceRangeId: source.rangeId,
      targetRangeId: request.target.rangeId,
      srcOctet: o.srcOctet,
      tgtOctet: o.tgtOctet,
      dnsPlan: source.dnsPlan ?? [],
      networkRules: request.networkRules,
    })
  } catch (err) {
    if (isHotcloneError(err)) throw err
    throw new HotcloneError("target_invalid", `Could not build the target range config: ${errorText(err)}`)
  }
}

/** Retries `fn` while the host answers `plugin_busy` (a `lux-hotclone-*` unit is still winding down). */
async function retryWhileBusy<T>(fn: () => Promise<T>, onWait?: () => void): Promise<T> {
  return retryWhileBusyShared(fn, {
    retryMs: deployServiceTiming.busyRetryMs,
    maxMs: deployServiceTiming.busyMaxMs,
    onWait,
    notifyOnce: true,
  })
}

function memberVmidSet(source: HotcloneSourceInternal, facts: HotcloneHostFacts): Set<number> {
  if (source.configYaml) {
    const { members } = cloneMembersFromConfig(source.configYaml, facts, source.dnsPlan ?? [])
    if (members.length > 0) return new Set(members.map((m) => m.sourceVmid))
  }
  return new Set(facts.vms.filter((vm) => !isRouterVmName(vm.name, null)).map((vm) => vm.vmid))
}

/**
 * After every clone attempt: a source member that is not running is resumed, and
 * the source is marked `degraded` when one still is not. Readiness itself needs the
 * owner's Ludus key, so the next admin visit to Hot Clones rechecks the source.
 */
async function checkSourceHealth(log: (line: string) => void, source: HotcloneSourceInternal): Promise<void> {
  const notRunning = async () => {
    const facts = await hostOps.facts(source.rangeId)
    const members = memberVmidSet(source, facts)
    return facts.vms.filter((vm) => members.has(vm.vmid) && vm.status !== "running")
  }
  let bad = await notRunning()
  if (bad.length === 0) return
  log(`Source VMs not running after the clone: ${bad.map((vm) => vm.name).join(", ")}. Resuming them.`)
  await retryWhileBusy(() => hostOps.sourceHeal(source.rangeId))
  bad = await notRunning()
  if (bad.length === 0) {
    log("Every source VM is running again.")
    return
  }
  const names = bad.map((vm) => vm.name).join(", ")
  updateSource(source.id, {
    status: "degraded",
    statusDetail: `${names} is not running after a Hot Clone. Choose Heal or Recheck.`,
    lastCheckedAt: null,
  })
  log(`Source VMs still not running: ${names}. The source is marked as needing attention.`)
}

// ── Guest steps ──────────────────────────────────────────────────────────────
type Member = NonNullable<HotcloneDeployState["members"]>[number]

function requireMembers(ctx: HotcloneJobContext): Member[] {
  const members = st(ctx).members
  if (!members || members.length === 0) throw new HotcloneError("clone_failed", "The job has no record of the cloned VMs.")
  return members
}

/**
 * The gate of §0.5 (H9). Throws `guest_readdress_failed` unless every clone's guest
 * agent answers and none reports a `10.<srcOctet>.` address. A silent agent is asked
 * again a few times; a source address fails at once.
 */
async function assertNoSourceAddresses(tgt: string, vmids: number[], srcOctet: number, tgtOctet: number): Promise<void> {
  return assertNoSourceAddressesShared({
    fetchAddresses: () => hostOps.guestAddresses(tgt, vmids),
    vmids,
    srcOctet,
    tgtOctet,
    attempts: deployServiceTiming.gateAttempts,
    retryMs: deployServiceTiming.gateRetryMs,
    retryOnSourceAddress: false,
    subjectLabel: "clones",
    sourceLabel: "source range",
  })
}

// ── Clone step ───────────────────────────────────────────────────────────────
async function runCloneStep(ctx: HotcloneJobContext, source: HotcloneSourceInternal, o: Octets, prepared: Prepared | null): Promise<void> {
  const { request } = ctx.job.payload as HotcloneDeployPayload
  const tgt = request.target.rangeId
  let uuid = st(ctx).hostJobUuid

  const follow = (jobUuid: string) =>
    followHostClone({
      uuid: jobUuid,
      initialOffset: st(ctx).hostLogOffset ?? 0,
      onOffset: (nextOffset) => patchState(ctx, { hostLogOffset: nextOffset }),
      log: (line) => ctx.log(line),
      pollMs: deployServiceTiming.clonePollMs,
      maxMs: deployServiceTiming.cloneMaxMs,
      pollErrorLimit: deployServiceTiming.clonePollErrorLimit,
      timeoutMessage: "The host clone job did not finish in time. Rollback waits for it before it removes anything.",
    })

  try {
    if (uuid) {
      // A restart found a host job on record. Poll it; never start a second clone beside it.
      const action = await probeResumedHostClone({
        uuid,
        offset: st(ctx).hostLogOffset ?? 0,
        hasRecordedVmids: (st(ctx).targetVmids?.length ?? 0) > 0,
      })
      if (action === "restart_fresh") {
        ctx.log("The clone had not started before the restart. Starting it now.")
        uuid = undefined
        patchState(ctx, { hostJobUuid: undefined, hostLogOffset: 0 })
      } else if (action === "abandon_unrecorded") {
        // The host job exists but LUX never recorded its VMIDs. Let it end, then remove what it made.
        await follow(uuid)
        throw new HotcloneError("clone_failed", "LUX restarted while the clone was starting. The clone is removed; start the deploy again.")
      } else {
        ctx.log("Resuming: following the clone that is already running on the host.")
      }
    }

    if (!uuid) {
      const prep = prepared ?? (await prepareClone(ctx, source, { degradeOnBlocker: false }))
      let plan: ReturnType<typeof buildPlanDraft>
      try {
        plan = buildPlanDraft({
          facts: prep.facts,
          members: prep.members,
          sourceRangeId: source.rangeId,
          targetRangeId: tgt,
          srcN: o.srcN,
          tgtN: o.tgtN,
        })
      } catch (err) {
        throw new HotcloneError("clone_failed", `Could not plan the clone: ${errorText(err)}`)
      }
      uuid = randomUUID()
      // Saved before the call: a restart after this line polls this job instead of cloning twice.
      patchState(ctx, { hostJobUuid: uuid, hostLogOffset: 0, cloneDone: false })
      const started = await hostOps.cloneStart(uuid, source.rangeId, tgt, plan.draft)
      const members = mapAllocatedCloneMembers(plan.draft, prep.members, plan.macsBySourceVmid, started.vmids)
      patchState(ctx, { targetVmids: started.vmids, members })
      ctx.log(`Cloning ${members.length} running VMs into ${tgt} (VMIDs ${started.vmids.join(", ")}).`)
    }

    await follow(uuid)
    const out = await readFullCloneOutput(uuid)
    const { results, progress } = parseCloneOutput(out.text)
    const failedResult = results?.find((r) => !r.ok)
    if (out.rc !== 0 || !results || failedResult) {
      const detail = failedResult?.error || failedResult?.name || progress[progress.length - 1] || `exit ${String(out.rc)}`
      throw new HotcloneError("clone_failed", `The clone failed and pve-hotclone removed its partial VMs: ${String(detail).slice(0, 400)}`)
    }
    for (const r of results) {
      const t = r.timings
      ctx.log(`VM ${r.source_vmid} → ${r.target_vmid} ${r.name}: paused ${t?.pause_ms ?? "?"} ms, ready in ${r.elapsed_ms} ms.`)
    }
    patchState(ctx, { cloneDone: true })
    recordSourceCloned(source.id)
  } finally {
    // In either case the source VMs must be running again (§8.5).
    if (st(ctx).hostJobUuid) {
      try {
        await checkSourceHealth((line) => ctx.log(line), source)
      } catch (err) {
        ctx.log(`Could not check the source VMs after the clone: ${errorText(err)}`)
      }
    }
  }
}

interface Prepared { facts: HotcloneHostFacts; members: HotcloneCloneMember[] }

/** Live source facts and compatibility, inside the host clone lock. A blocker fails with `source_not_ready`. */
async function prepareClone(
  ctx: HotcloneJobContext,
  source: HotcloneSourceInternal,
  opts: { degradeOnBlocker: boolean },
): Promise<Prepared> {
  const configYaml = requireConfig(source)
  const facts = await hostOps.facts(source.rangeId)
  const plugin = await getPluginStatus()
  // The deploying user's key cannot read the admin's source range, so the Ludus-side
  // fields are taken as they were at readiness. The mutation guard keeps a ready source
  // from being redeployed or put in testing mode, and testing snapshots show up in facts.
  const report = evaluateSourceCompatibility({
    facts,
    configYaml,
    sourceRangeId: source.rangeId,
    rangeNumber: source.rangeNumber as number,
    plugin,
    testingEnabled: false,
    rangeState: "SUCCESS",
    dnsPlan: source.dnsPlan ?? [],
  })
  const { members, errors } = cloneMembersFromConfig(configYaml, facts, source.dnsPlan ?? [])
  const blockers = [...report.blockers.map((b) => b.message), ...errors]
  if (blockers.length > 0 || members.length === 0) {
    const detail = blockers[0] ?? "The source has no VM to clone."
    if (opts.degradeOnBlocker && !report.blockers.every((b) => b.code === "plugin_not_ready")) {
      updateSource(source.id, { status: "degraded", statusDetail: detail, lastCheckedAt: null })
    }
    throw new HotcloneError("source_not_ready", `The Hot Clone source cannot be cloned right now: ${detail}`)
  }
  return { facts, members }
}

async function readConfigOrNull(apiKey: string, rangeId: string): Promise<string | null> {
  try {
    return await getRangeConfigYaml(apiKey, rangeId)
  } catch (err) {
    if (isLudusNotFound(err)) return null
    throw new HotcloneError("ludus_deploy_failed", `Could not read the config of range ${rangeId}: ${errorText(err)}`)
  }
}

const sameConfig = (a: string | null | undefined, b: string | null | undefined) => (a ?? "").trim() === (b ?? "").trim()

/** Ludus may be starting up again together with LUX, so a failed read is tried again. */
async function readWithRetry<T>(read: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await read()
    } catch (err) {
      // Ludus may be starting up again together with LUX.
      if (attempt >= destroyGateTiming.readAttempts) throw err
      await sleep(destroyGateTiming.readRetryMs)
    }
  }
}

/** The user's key may still reach a range that was given away, so ownership is read again before a write. */
async function assertStillOwnTarget(ctx: HotcloneJobContext, tgt: string): Promise<void> {
  const now = await readWithRetry(() => verifyOwnedTargetRange(callerOfJob(ctx), tgt))
  if (now.rangeNumber !== st(ctx).targetRangeNumber) {
    throw new HotcloneError("target_exists", `Range ${tgt} was replaced after this job started.`)
  }
}

/**
 * Before VMs are deleted, cloned, or deployed. A config other than the one this job installed means
 * the owner took the range for something else, for example while LUX was down.
 */
async function assertTargetUnchanged(ctx: HotcloneJobContext, tgt: string, installed: string): Promise<void> {
  const current = await readWithRetry(() => readConfigOrNull(ctx.apiKey(), tgt))
  if (!sameConfig(current, installed)) {
    throw new HotcloneError("target_exists", `The config of range ${tgt} changed after this job started. Its VMs were left alone.`)
  }
  await assertStillOwnTarget(ctx, tgt)
}

/** Records what the upload replaces, and what it installs, before an existing range's config changes. */
async function prepareExistingConfigUpload(ctx: HotcloneJobContext, tgt: string, yaml: string): Promise<void> {
  const current = await readConfigOrNull(ctx.apiKey(), tgt)
  const { installedConfigYaml, prevConfigYaml } = st(ctx)
  if (installedConfigYaml === undefined) {
    if (!sameConfig(current, prevConfigYaml)) {
      throw new HotcloneError("target_exists", `The config of range ${tgt} changed after this job started. It was left alone.`)
    }
    patchState(ctx, { prevConfigYaml: current, installedConfigYaml: yaml })
  } else if (!sameConfig(current, installedConfigYaml) && !sameConfig(current, prevConfigYaml)) {
    throw new HotcloneError("target_exists", `The config of range ${tgt} changed after this job started. It was left alone.`)
  }
  await assertStillOwnTarget(ctx, tgt)
}

/** The router name in the config this job uploads. Null when it cannot be worked out. */
function targetRouterName(ctx: HotcloneJobContext, source: HotcloneSourceInternal | null, tgt: string): string | null {
  try {
    return source ? configRouterName(targetConfig(ctx, source, requireOctets(ctx, source)), tgt) : null
  } catch {
    return null
  }
}

// ── Steps ────────────────────────────────────────────────────────────────────
async function runDeploySteps(ctx: HotcloneJobContext): Promise<void> {
  const payload = ctx.job.payload as HotcloneDeployPayload
  const request = payload.request
  const tgt = request.target.rangeId
  const index = (name: HotcloneDeployStep) => HOTCLONE_DEPLOY_STEPS.indexOf(name) + 1
  const step = (name: HotcloneDeployStep, fn: () => Promise<void>) => ctx.step(name, index(name), STEP_TOTAL, fn)
  const source = requireSource(ctx)

  // A restart skips the completed steps, and the range can have changed hands since.
  if (request.target.mode === "new" && st(ctx).createdRange) {
    await assertClaimedRange(ctx.apiKey(), tgt, rangeClaimFromState(ctx.job.id, st(ctx), request.target.name))
  }

  const checkExistingTarget = async () => {
    if (request.target.mode === "existing" && st(ctx).targetRangeNumber != null) await assertStillOwnTarget(ctx, tgt)
  }
  await checkExistingTarget()
  const checkBeforeChange = async () => {
    if (request.target.mode !== "existing") return
    // A job from an older LUX did not record what it installed.
    await assertTargetUnchanged(ctx, tgt, st(ctx).installedConfigYaml ?? targetConfig(ctx, source, requireOctets(ctx, source)))
  }

  await step("create_range", async () => {
    const apiKey = ctx.apiKey()
    if (request.target.mode === "new") {
      const name = st(ctx).createdRangeName ?? request.target.name
      const created = await createOrAdoptRange({
        apiKey,
        jobId: ctx.job.id,
        rangeId: tgt,
        name,
        description: request.target.description,
        ownerHint: ctx.job.username,
        assignedBy: ctx.job.actorUsername,
        state: st(ctx),
        markCreateStarted: (startedAt) => {
          patchState(ctx, { createRangeStartedAt: startedAt, createdRangeName: startedAt == null ? undefined : name })
        },
        log: (line) => ctx.log(line),
      })
      patchState(ctx, {
        createdRange: true,
        targetRangeNumber: created.rangeNumber,
        rangeMarkerSeen: created.markerSeen,
        ...(created.userId ? { targetUserId: created.userId } : {}),
      })
    } else {
      let prev: string | null = null
      try {
        prev = await getRangeConfigYaml(apiKey, tgt)
      } catch (err) {
        if (isLudusNotFound(err)) {
          prev = null
        } else {
          throw new HotcloneError(
            "ludus_deploy_failed",
            `Could not read the existing config of range ${tgt} before modifying it: ${errorText(err)}`,
          )
        }
      }
      const range = await getRange(apiKey, tgt)
      patchState(ctx, { prevConfigYaml: prev, targetRangeNumber: range.rangeNumber })
      ctx.log(`Using range ${tgt} (range number ${range.rangeNumber}).`)
    }
    const o = requireOctets(ctx, source)
    if (o.srcOctet === o.tgtOctet) throw new HotcloneError("target_invalid", "The target range has the same range number as the source.")
    revalidateLudusResource("ranges")
    bustAdminCache()
  })

  await step("set_config", async () => {
    const yaml = targetConfig(ctx, source, requireOctets(ctx, source))
    if (request.target.mode === "existing") await prepareExistingConfigUpload(ctx, tgt, yaml)
    await putRangeConfigYaml(ctx.apiKey(), tgt, yaml)
    ctx.log("Saved the range config.")
  })

  await step("probe_target", async () => {
    const o = requireOctets(ctx, source)
    const members = source.facts ? memberVmidSet(source, source.facts) : new Set<number>()
    const firstNic = (source.facts?.vms ?? []).find((vm) => members.has(vm.vmid) && vm.nics.length > 0)?.nics[0]
    const bridgeKind = (firstNic && rangeBridgeKind(firstNic.bridge, o.srcN)) || "vmbr"
    patchState(ctx, { bridgeKind })
    const hasBridge = (p: { bridgeVmbr: boolean; bridgeSdn: boolean }) => (bridgeKind === "sdn" ? p.bridgeSdn : p.bridgeVmbr)

    let probe = await probeTarget(tgt, o.tgtN)
    if (!probe.poolExists) throw new HotcloneError("target_invalid", `The Proxmox pool for ${tgt} does not exist.`)
    let extra = probe.poolVms.filter((vm) => !isRouterVmName(vm.name, null))
    if (extra.length > 0) {
      if (request.target.mode !== "existing") {
        throw new HotcloneError("target_not_empty", `Range ${tgt} already has VMs (${extra.map((vm) => vm.name).join(", ")}).`)
      }
      ctx.log(
        `Existing range ${tgt} has ${extra.length} VM(s) (${extra.map((vm) => vm.name).join(", ")}). Destroying existing VMs before cloning.`,
      )
      await checkBeforeChange()
      const prevClone = getCloneByTargetRange(tgt)
      if (prevClone && prevClone.releasedAt == null) markCloneReleased(prevClone.id)
      let lastTeardownLog = Date.now()
      await deleteRangeVmsAndWait(ctx.apiKey(), tgt, {
        // The user confirmed the overwrite of a range they owned then. It must be that range now.
        confirm: checkBeforeChange,
        onPoll: (remaining, rangeState) => {
          if (Date.now() - lastTeardownLog >= 30_000) {
            lastTeardownLog = Date.now()
            ctx.log(`Waiting for ${remaining} existing VM(s) in ${tgt} to be destroyed (state: ${rangeState || "unknown"}).`)
          }
        },
      })
      probe = await probeTarget(tgt, o.tgtN)
      if (!probe.poolExists) throw new HotcloneError("target_invalid", `The Proxmox pool for ${tgt} does not exist.`)
      extra = probe.poolVms.filter((vm) => !isRouterVmName(vm.name, null))
      const leftoverBand = extra.filter((vm) => isInHotcloneBand(vm.vmid)).map((vm) => vm.vmid)
      if (leftoverBand.length > 0) {
        ctx.log(`Cleaning up remaining Hot Clone VM(s) in ${tgt} (${leftoverBand.join(", ")}).`)
        await retryWhileBusy(
          async () => {
            const members = (await probeTarget(tgt, o.tgtN)).poolVms.filter((vm) => !isRouterVmName(vm.name, null))
            await hostOps.cleanup(tgt, members.map((vm) => vm.vmid).filter((vmid) => leftoverBand.includes(vmid)))
          },
          () => ctx.log("The host is busy. Retrying cleanup of previous Hot Clone VMs."),
        )
        probe = await probeTarget(tgt, o.tgtN)
        if (!probe.poolExists) throw new HotcloneError("target_invalid", `The Proxmox pool for ${tgt} does not exist.`)
        extra = probe.poolVms.filter((vm) => !isRouterVmName(vm.name, null))
      }
      if (extra.length > 0) {
        throw new HotcloneError(
          "target_not_empty",
          `Could not remove existing VMs in range ${tgt} (${extra.map((vm) => vm.name).join(", ")}).`,
        )
      }
      ctx.log(`Existing VMs in ${tgt} destroyed.`)
    }
    if (!hasBridge(probe)) {
      // No clone exists yet, so a Ludus run on the target is safe here.
      ctx.log("The range network is not on the host yet. Asking Ludus to build it.")
      const apiKey = ctx.apiKey()
      const configText = targetConfig(ctx, source, o)
      const router = await assertRouterTemplateReady(apiKey, { configYaml: configText })
      if (!router.ok) throw new HotcloneError("ludus_deploy_failed", routerTemplateBlockMessage(router))
      await ensureRangeDeployHostPatches({ tags: "network" }, { configText })
      await checkBeforeChange()
      const { requestedAt } = await deployRange(apiKey, tgt, "network", ctx.job.username)
      const result = await waitForLudusRangeDeploy({ apiKey, rangeId: tgt, requestedAt, log: (line) => ctx.log(line) })
      if (result !== "SUCCESS") {
        const { summary } = await captureLudusDeployFailure(apiKey, tgt, (line) => ctx.log(line))
        throw new HotcloneError(
          "ludus_deploy_failed",
          `Ludus could not build the range network (${result}).${summary ? ` ${summary}` : ""}`,
        )
      }
      probe = await probeTarget(tgt, o.tgtN)
      if (!hasBridge(probe)) throw new HotcloneError("target_invalid", `The network bridge for ${tgt} is still missing on the host.`)
    }
    const need = source.ramMb + HOTCLONE_MEMORY_HEADROOM_MB
    if (probe.memAvailableMb < need) {
      throw new HotcloneError(
        "insufficient_memory",
        `The Ludus host has ${probe.memAvailableMb} MB of free memory. This Hot Clone needs ${need} MB.`,
      )
    }
    ctx.log(`Target network is ready. Host memory available: ${probe.memAvailableMb} MB.`)
  })

  // Steps 4 and 5 hold the process-wide clone lock: one clone at a time per host (§0.2.6).
  const done = st(ctx).completedSteps ?? []
  if (!done.includes("clone")) {
    await withHostCloneLock(ctx.job.id, (line) => ctx.log(line), async () => {
      let prepared: Prepared | null = null
      await step("acquire_source", async () => {
        prepared = await prepareClone(ctx, source, { degradeOnBlocker: true })
        ctx.log(`Source ${source.label}: ${prepared.members.length} VMs to clone.`)
      })
      await step("clone", async () => {
        await checkBeforeChange()
        await runCloneStep(ctx, source, requireOctets(ctx, source), prepared)
      })
    })
  } else {
    await step("acquire_source", async () => {})
    await step("clone", async () => {})
  }

  await step("reboot_linux", async () => {
    const linux = requireMembers(ctx).filter((m) => m.os === "linux")
    if (linux.length === 0) {
      ctx.log("No Linux VM to reboot.")
      return
    }
    const failed: string[] = []
    await mapWithConcurrency(linux, GUEST_CONCURRENCY, async (member) => {
      const want = member.macs.map((mac) => mac.toLowerCase())
      let last = ""
      for (let attempt = 1; attempt <= 2; attempt++) {
        const res = await hostOps.guestReboot(tgt, member.targetVmid, deployServiceTiming.rebootWaitSeconds)
        const have = new Set(res.macs.map((mac) => mac.toLowerCase()))
        if (res.agentOk && want.every((mac) => have.has(mac))) {
          ctx.log(`${member.name}: rebooted and using its new network address (MAC).`)
          return
        }
        last = res.agentOk ? `guest MACs ${res.macs.join(", ") || "none"}, expected ${want.join(", ")}` : "the guest agent did not answer"
        ctx.log(`${member.name}: reboot ${attempt} of 2 did not apply the new MAC (${last}).`)
      }
      failed.push(`${member.name}: ${last}`)
    })
    if (failed.length > 0) throw new HotcloneError("guest_mac_mismatch", `A Linux clone did not take its new MAC. ${failed.join("; ")}`)
  })

  await step("readdress_guests", async () => {
    const o = requireOctets(ctx, source)
    if (o.srcOctet === o.tgtOctet) return
    const members = requireMembers(ctx)
    const unsupported = members.filter((m) => m.os !== "linux" && m.os !== "windows")
    if (unsupported.length > 0) {
      throw new HotcloneError("guest_readdress_failed", `No re-address script exists for ${unsupported.map((m) => m.name).join(", ")}.`)
    }
    await runGuestScriptsOrdered<Member>({
      members,
      concurrency: GUEST_CONCURRENCY,
      exec: (m, shell, text) => hostOps.guestExec(tgt, m.targetVmid, shell, text),
      script: (m) => readdressScriptForMember(m, o.srcOctet, o.tgtOctet),
      marker: HOTCLONE_READDRESS_OK,
      attempts: deployServiceTiming.readdressAttempts,
      retryMs: deployServiceTiming.readdressRetryMs,
      failCode: "guest_readdress_failed",
      what: "re-address",
      log: (line) => ctx.log(line),
    })
    await assertNoSourceAddresses(tgt, members.map((m) => m.targetVmid), o.srcOctet, o.tgtOctet)
    ctx.log(`Every clone holds a 10.${o.tgtOctet}. address.`)
  })

  await step("ludus_network", async () => {
    const o = requireOctets(ctx, source)
    const apiKey = ctx.apiKey()
    let requestedAt = st(ctx).ludusDeployRequestedAt
    if (!requestedAt) {
      await checkBeforeChange()
      // Gate first, on the first run and on a resumed one (§0.5, H9).
      await assertNoSourceAddresses(tgt, requireMembers(ctx).map((m) => m.targetVmid), o.srcOctet, o.tgtOctet)
      const range =
        request.target.mode === "new"
          ? await assertClaimedRange(apiKey, tgt, rangeClaimFromState(ctx.job.id, st(ctx), request.target.name))
          : await getRange(apiKey, tgt)
      if (range.rangeNumber !== o.tgtN) {
        throw new HotcloneError("target_exists", `Range ${tgt} was replaced after this job started. Ludus was not started on it.`)
      }
      const state = String(range.rangeState ?? "").trim().toUpperCase()
      if (IN_FLIGHT.has(state)) {
        // A restart hit between the Ludus request and the state save. That run is this job's.
        requestedAt = Date.now()
        ctx.log("Ludus is already deploying this range. Waiting for it.")
      } else {
        const configText = targetConfig(ctx, source, o)
        const router = await assertRouterTemplateReady(apiKey, { configYaml: configText })
        if (!router.ok) throw new HotcloneError("ludus_deploy_failed", routerTemplateBlockMessage(router))
        await ensureRangeDeployHostPatches({ tags: HOTCLONE_DEPLOY_TAGS }, { configText })
        await checkBeforeChange()
        requestedAt = (await deployRange(apiKey, tgt, HOTCLONE_DEPLOY_TAGS, ctx.job.username)).requestedAt
        ctx.log("Ludus is configuring the network. Follow it in Range Logs.")
      }
      patchState(ctx, { ludusDeployRequestedAt: requestedAt })
    } else {
      ctx.log("Resuming: waiting for the Ludus network deploy.")
    }
    const result = await waitForLudusRangeDeploy({
      apiKey,
      rangeId: tgt,
      requestedAt,
      log: (line) => ctx.log(line),
    })
    ctx.log(`Ludus network deploy ended: ${result}`)
    if (result !== "SUCCESS") {
      const { summary } = await captureLudusDeployFailure(apiKey, tgt, (line) => ctx.log(line))
      throw new HotcloneError(
        "ludus_deploy_failed",
        `The Ludus network deploy for ${tgt} ended ${result}.${summary ? ` ${summary}` : ""}`,
      )
    }
    try {
      await reconcilePbAfterFollowOnLudusDeploy(tgt, apiKey)
    } catch (err) {
      logAndSafeError("hotclone/reconcile-pb", err)
    }
  })

  await step("windows_cleanup", async () => {
    const o = requireOctets(ctx, source)
    const windows = requireMembers(ctx).filter((m) => m.os === "windows")
    if (o.srcOctet === o.tgtOctet || windows.length === 0) return
    await runGuestScriptsOrdered<Member>({
      members: windows,
      concurrency: GUEST_CONCURRENCY,
      exec: (m, shell, text) => hostOps.guestExec(tgt, m.targetVmid, shell, text),
      script: (m) => ({ shell: "powershell", text: windowsStaleNetworkScript(o.srcOctet, o.tgtOctet, { isDc: m.isDc }) }),
      marker: HOTCLONE_CLEANUP_OK,
      attempts: deployServiceTiming.cleanupAttempts,
      retryMs: deployServiceTiming.cleanupRetryMs,
      failCode: "guest_cleanup_failed",
      what: "Windows network cleanup",
      log: (line) => ctx.log(line),
    })
  })

  await step("goad_workspace", async () => {
    if (source.kind !== "goad") return
    const o = requireOctets(ctx, source)
    const jobUuid = st(ctx).hostJobUuid
    if (!jobUuid) throw new HotcloneError("goad_workspace_failed", "The job has no clone ID for the workspace marker.")
    let instanceId = st(ctx).goadInstanceId
    if (!instanceId) {
      instanceId = await chooseGoadCloneInstanceId(source)
      // Saved before the copy, so rollback and a resumed job know which workspace is this job's.
      patchState(ctx, { goadInstanceId: instanceId })
    }
    await registerGoadClone({
      source,
      targetRangeId: tgt,
      srcOctet: o.srcOctet,
      tgtOctet: o.tgtOctet,
      targetLinuxUser: payload.linuxUser,
      targetUserId: st(ctx).targetUserId,
      actor: ctx.job.actorUsername,
      jobUuid,
      instanceId,
    })
    ctx.log(`GOAD instance ${instanceId} is linked to ${tgt}.`)
  })

  await step("verify", async () => {
    const apiKey = ctx.apiKey()
    const members = requireMembers(ctx)
    const deadline = Date.now() + deployServiceTiming.verifyMaxMs
    let listed = 0
    let rangeState = ""
    for (;;) {
      try {
        const range = await getRange(apiKey, tgt)
        listed = range.VMs.length
        rangeState = String(range.rangeState ?? "").trim().toUpperCase()
        if (rangeState === "SUCCESS" && listed >= members.length + 1) break
      } catch (err) {
        rangeState = errorText(err)
      }
      if (Date.now() >= deadline) {
        ctx.log(`Warning: Ludus lists ${listed} of ${members.length + 1} VMs for ${tgt} (state ${rangeState || "unknown"}). The dashboard catches up on its next refresh.`)
        break
      }
      await sleep(deployServiceTiming.verifyPollMs)
    }
    const facts = await hostOps.facts(tgt)
    const status = new Map(facts.vms.map((vm) => [vm.vmid, vm.status]))
    const down = members.filter((m) => status.get(m.targetVmid) !== "running")
    if (down.length > 0) {
      throw new HotcloneError("clone_failed", `These cloned VMs are not running: ${down.map((m) => m.name).join(", ")}.`)
    }
    try {
      await hostOps.setOnboot(members.map((member) => member.targetVmid))
      ctx.log("Start on boot is set for the cloned VMs.")
    } catch (err) {
      ctx.log(`Could not set start on boot: ${errorText(err)}`)
    }
    insertClone({
      sourceId: source.id,
      jobId: ctx.job.id,
      targetRangeId: tgt,
      targetRangeNumber: st(ctx).targetRangeNumber ?? null,
      targetVmids: members.map((m) => m.targetVmid),
      ownerUsername: ctx.job.username,
      goadInstanceId: st(ctx).goadInstanceId ?? null,
    })
    revalidateLudusResource("ranges")
    bustAdminCache()
    if (source.kind === "goad") invalidateGoadInstanceCache()
    const clonedInstanceId = st(ctx).goadInstanceId
    const extraExts =
      source.kind === "goad" && clonedInstanceId
        ? (payload.request.extraGoadExtensions ?? []).filter((e) => !source.goadExtensions.includes(e))
        : []
    if (extraExts.length > 0 && clonedInstanceId) {
      try {
        const [{ streamGoadCommand }, { createTask, appendLine, completeTask, getTask }, { goadLogShowsFailure }, { registerCleanup, deregisterCleanup }] =
          await Promise.all([
            import("@/lib/goad/goad-ssh"),
            import("@/lib/goad/goad-task-store"),
            import("@/lib/goad/goad-task-outcome"),
            import("@/lib/core/task-cleanup-registry"),
          ])
        const replParts = [`use ${clonedInstanceId}`, ...extraExts.map((ext) => `install_extension ${ext}`), "exit"]
        const args = `--repl "${replParts.join("; ")}"`
        const taskId = createTask(args, clonedInstanceId, payload.linuxUser, apiKey)
        ctx.log(`Queued GOAD extension install (${extraExts.join(", ")}) as task ${taskId}. Open the GOAD instance to follow progress.`)
        void streamGoadCommand(
          args,
          apiKey,
          (line) => { appendLine(taskId, line) },
          (code) => {
            deregisterCleanup(taskId)
            const logText = (getTask(taskId)?.lines ?? []).join("\n")
            const failed = goadLogShowsFailure(logText)
            const cur = getTask(taskId)?.status
            if (failed) completeTask(taskId, code === 0 ? 1 : code, "error")
            else if (cur === "running") completeTask(taskId, code, code === 0 ? "completed" : "error")
          },
          (err) => {
            deregisterCleanup(taskId)
            completeTask(taskId, -1, "error")
            appendLine(taskId, `[ERROR] ${err.message}`)
          },
          undefined,
          // payload.linuxUser was verified by startHotcloneDeploy as the target range owner;
          // the background job has no user SSH password so it runs via host SSH as that owner.
          { username: payload.linuxUser, apiKey },
          payload.linuxUser,
          tgt,
          undefined,
          undefined,
          undefined,
          true,
        ).then((cleanupFn) => {
          registerCleanup(taskId, cleanupFn)
        }).catch((err) => {
          deregisterCleanup(taskId)
          completeTask(taskId, -1, "error")
          ctx.log(`Could not start extra extension install: ${errorText(err)}`)
        })
      } catch (err) {
        ctx.log(`Range ${tgt} is ready, but extra extensions could not be started automatically: ${errorText(err)}`)
      }
    }
    if (payload.request.entry === "exercise") {
      try {
        const [{ getExerciseSlotByRangeId }, { ensureExerciseSlotTestingMode }] = await Promise.all([
          import("@/lib/exercise/store"),
          import("@/lib/exercise/slot-lifecycle"),
        ])
        const exSlot = getExerciseSlotByRangeId(tgt)
        const { postCloneOutstanding } = await import("@/lib/exercise/platform/slot-plans")
        if (exSlot && postCloneOutstanding(exSlot.id)) {
          ctx.log(`Testing mode on ${tgt} starts after the exercise post-clone setup.`)
        } else if (exSlot) {
          ctx.log(`Enabling Ludus testing mode (blocking external Internet) on exercise range ${tgt}…`)
          const tRes = await ensureExerciseSlotTestingMode(exSlot, apiKey)
          if (tRes.ok) {
            ctx.log(
              tRes.alreadyEnabled
                ? `Testing mode is already active on ${tgt}.`
                : `Testing mode enabled on ${tgt} (external Internet blocked).`,
            )
          } else {
            ctx.log(`Warning: range ${tgt} deployed, but testing mode could not start automatically: ${tRes.error || "unknown error"}`)
          }
        }
      } catch (err) {
        ctx.log(`Warning: automatic testing mode check failed for ${tgt}: ${errorText(err)}`)
      }
    }
    ctx.log(`Range ${tgt} is ready.`)
    writeAppLog({
      category: "app",
      event: "hotclone_deploy_done",
      username: ctx.job.actorUsername,
      outcome: "success",
      detail: `job=${ctx.job.id} source=${source.id} target=${tgt} vms=${members.length}`,
    })
  })
}

/** Job handler for `deploy`. A failure or a cancel at a step boundary runs `rollbackDeploy`. */
export const deployJobHandler: HotcloneJobHandler = async (ctx) => {
  try {
    await runDeploySteps(ctx)
  } catch (err) {
    await rollbackDeploy(ctx, toHotcloneError(err))
  }
}

// ── Rollback ─────────────────────────────────────────────────────────────────
/**
 * Removes what the job created (§5.5 "Rollback"). Every action is idempotent and reads
 * only the stored job state, so a restart can run it again. A failing action is logged
 * and the rest still run. Ends the job as `rolled_back`, `cancelled`, or `rollback_failed`.
 */
export async function rollbackDeploy(ctx: HotcloneJobContext, cause: HotcloneError): Promise<void> {
  const jobId = ctx.job.id
  const payload = ctx.job.payload as HotcloneDeployPayload
  const target = payload.request.target
  const tgt = target.rangeId
  updateJob(jobId, { status: "rolling_back", error: cause.message, errorCode: cause.code })
  emitJobEvent(jobId, { type: "status", status: "rolling_back", error: cause.message, errorCode: cause.code })
  ctx.log(`${cause.code === "cancelled" ? "Cancelled." : `Failed: ${cause.message}`} Removing what this job created.`)

  const state = (getJobInternal(jobId)?.state ?? ctx.job.state) as HotcloneDeployState
  const source = getSourceInternal(ctx.job.sourceId)
  const left: string[] = []
  const attempt = async (leftover: string, fn: () => Promise<void>) => {
    try {
      await fn()
    } catch (err) {
      left.push(leftover)
      ctx.log(`Rollback could not finish a step (${leftover}): ${errorText(err)}`)
    }
  }

  // 1 & 2. The atomic clone is never interrupted. Wait for it, then remove the VMs it made.
  const { hostJobEnded, vmsLeft } = await rollbackHostClone({
    hostJobUuid: state.hostJobUuid,
    cloneDone: state.cloneDone,
    rangeId: tgt,
    recordedVmids: state.targetVmids,
    members: state.members ?? [],
    waitOpts: { maxMs: deployServiceTiming.hostJobWaitMs, pollMs: deployServiceTiming.hostJobPollMs },
    busyOpts: { retryMs: deployServiceTiming.busyRetryMs, maxMs: deployServiceTiming.busyMaxMs },
    cleanupVmids: (vmids) => hostOps.cleanup(tgt, vmids),
    log: (line) => ctx.log(line),
    attempt,
    recordLeft: (item) => left.push(item),
  })

  // Guards read this after the job ends as `rollback_failed`.
  if (state.hostJobUuid) {
    saveJobState<HotcloneDeployState>(jobId, (s) => ({
      ...s,
      ...(hostJobEnded ? { hostJobEndedAt: s.hostJobEndedAt ?? Date.now() } : {}),
      ...(vmsLeft ? { rollbackVms: vmsLeft } : {}),
    }))
  }

  // 3. GOAD workspace, only the one this job's marker names.
  if (state.goadInstanceId && state.hostJobUuid) {
    const instanceId = state.goadInstanceId
    const uuid = state.hostJobUuid
    if (!hostJobEnded) {
      left.push(`GOAD workspace ${instanceId}`)
    } else {
      await attempt(`GOAD workspace ${instanceId}`, async () => {
        await unregisterGoadClone(instanceId, uuid)
        ctx.log(`Removed GOAD workspace ${instanceId}.`)
      })
    }
  }

  // 4 and 5 need the Ludus key.
  let apiKey: string | null = null
  try {
    apiKey = ctx.apiKey()
  } catch {
    apiKey = null
  }
  const prevConfig = typeof state.prevConfigYaml === "string" && state.prevConfigYaml.trim() ? state.prevConfigYaml : null
  const handledCreatedRange = await rollbackCreatedRange({
    rangeId: tgt,
    claim: rangeClaimFromState(jobId, state, target.mode === "new" ? target.name : ""),
    createdRange: state.createdRange,
    createRangeStartedAt: state.createRangeStartedAt,
    rangeRemovedAt: state.rangeRemovedAt,
    routerName: targetRouterName(ctx, source, tgt),
    onDeleting: (started) =>
      saveJobState<HotcloneDeployState>(jobId, (s) => ({ ...s, rangeDeleteStartedAt: started ? Date.now() : undefined })),
    hostJobEnded,
    apiKey,
    log: (line) => ctx.log(line),
    attempt,
    recordLeft: (item) => left.push(item),
    onRemoved: () => saveJobState<HotcloneDeployState>(jobId, (s) => ({ ...s, rangeRemovedAt: Date.now() })),
  })
  // Without a recorded upload the range still has its own config, unless an older LUX uploaded one.
  const uploaded = state.installedConfigYaml !== undefined || (state.completedSteps ?? []).includes("set_config")
  if (!handledCreatedRange && target.mode === "existing" && prevConfig && uploaded) {
    if (!hostJobEnded) {
      left.push(`the previous config of range ${tgt}`)
      ctx.log(`The host clone job may still be running, so the config of ${tgt} was not restored.`)
    } else if (!apiKey) {
      left.push(`the previous config of range ${tgt}`)
      ctx.log(`The Ludus key for this job is gone, so the config of ${tgt} was not restored.`)
    } else {
      const key = apiKey
      await attempt(`the previous config of range ${tgt}`, async () => {
        const current = await readConfigOrNull(key, tgt)
        if (sameConfig(current, prevConfig)) return
        if (state.installedConfigYaml === undefined || !sameConfig(current, state.installedConfigYaml)) {
          throw new HotcloneError("target_exists", `The config of ${tgt} is not the one this job uploaded, so it was left alone.`)
        }
        await assertStillOwnTarget(ctx, tgt)
        await putRangeConfigYaml(key, tgt, prevConfig)
        ctx.log(`Restored the previous config of ${tgt}.`)
      })
    }
  }

  // 6. Source health.
  if (state.hostJobUuid && source && hostJobEnded) {
    try {
      await checkSourceHealth((line) => ctx.log(line), source)
    } catch (err) {
      ctx.log(`Could not check the source VMs: ${errorText(err)}`)
    }
  }

  // 7.
  revalidateLudusResource("ranges")
  bustAdminCache()

  if (left.length > 0) {
    const error = `${cause.message} Still on the host: ${left.join("; ")}.`
    writeAppLog({
      category: "app",
      level: "warn",
      event: "hotclone_rollback_failed",
      username: ctx.job.actorUsername,
      outcome: "failure",
      detail: `job=${jobId} target=${tgt} left=${left.join("; ")}`,
    })
    ctx.log(`Cleanup is incomplete. Still on the host: ${left.join("; ")}.`)
    finishJob(jobId, "rollback_failed", { error, errorCode: cause.code })
    return
  }
  writeAppLog({
    category: "app",
    event: cause.code === "cancelled" ? "hotclone_deploy_cancelled" : "hotclone_deploy_failed",
    username: ctx.job.actorUsername,
    outcome: "failure",
    detail: `job=${jobId} target=${tgt} code=${cause.code}`,
  })
  ctx.log("Everything this job created is removed.")
  if (cause.code === "cancelled") {
    finishJob(jobId, "cancelled", { error: "Cancelled. Everything this job created was removed.", errorCode: "cancelled" })
  } else {
    finishJob(jobId, "rolled_back", { error: cause.message, errorCode: cause.code })
  }
}

/** Rollback for a job that a restart found in `rolling_back`. The stored error is the cause. */
export const deployRollbackHandler: HotcloneJobHandler = async (ctx) => {
  await rollbackDeploy(
    ctx,
    new HotcloneError(ctx.job.errorCode ?? "host_op_failed", ctx.job.error ?? "The deploy failed before LUX restarted."),
  )
}

/** Registers the deploy handler and its rollback. Idempotent. Call before `resumeHotcloneJobs()`. */
export function registerDeployJobHandlers(): void {
  registerJobHandler("deploy", deployJobHandler)
  registerRollbackHandler("deploy", deployRollbackHandler)
}
