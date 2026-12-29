/**
 * Deploy from a Hot Clone: preflight, the eleven steps, rollback, cancel, and restart resume.
 * Host, Ludus, and GOAD calls are mocked. The store, job runner, job log, and the pure
 * planning modules (plan, range-config, compat, guest-scripts) are real.
 */
import { mkdtempSync, rmSync } from "fs"
import os from "os"
import path from "path"
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest"
import type { HotcloneHostFacts, HotclonePlanDraft, HotcloneVmFacts } from "@/lib/hotclone/types"

const SRC = "HC1A2B3C"
const SRC_N = 26
const TGT = "LAB7"
const TGT_N = 28
const KEY = "deploy-test-api-key-123456"
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

const m = vi.hoisted(() => ({
  calls: [] as string[],
  targetConfigYaml: "previous: config\n",
  onDeploy: null as null | (() => void),
  fail: {} as Record<string, unknown>,
  plugin: { ready: true, installed: true, needsRepair: false, version: "0.1.0", problem: null as string | null },
  usable: true,
  rangeExists: false,
  neverCreated: false,
  rangeNumber: 28,
  settle: "SUCCESS" as string,
  targetRange: {
    rangeNumber: 28,
    rangeState: "SUCCESS",
    testingEnabled: false,
    VMs: [] as Array<{ name: string }>,
    description: "",
    numberOfVMs: 0 as number | undefined,
  },
  keepProbeVmsAfterDelete: false,
  dropBridgeOnDelete: false,
  verifyVmCount: 3,
  sourceVmStatus: {} as Record<number, string>,
  targetVmStatus: "running",
  sourceSnapshots: [] as string[],
  probe: { poolExists: true, poolVms: [] as Array<{ name: string; vmid: number }>, bridgeVmbr: true, bridgeSdn: false, memAvailableMb: 64000, node: "ludus", poolRead: "ok" as "ok" | "failed", otherMembers: 0 },
  draft: null as HotclonePlanDraft | null,
  cloneUuids: [] as string[],
  cloneVmids: [800001, 800002],
  cloneRc: 0 as number | null,
  cloneOk: true,
  cloneRunningPolls: 1,
  cloneMissing: false,
  cloneStatusError: 0,
  onClonePoll: null as null | ((n: number) => void),
  clonePolls: 0,
  macMismatch: 0,
  readdressExit: 0,
  cleanupExit: 0,
  /** Queue of address sets per `guestAddresses` call. Empty → target addresses. */
  addressScript: [] as Array<"target" | "source" | "silent">,
  cleanupBusy: 0,
  jobKept: [] as Array<{ vmid: number; reason: string }>,
  helperOutdated: false,
  targetFactVms: null as HotcloneVmFacts[] | null,
  healBusy: 0,
  appLog: [] as Array<{ event: string; level?: string }>,
}))

function nic(bridge: string, mac: string, tag: number | null = 10) {
  return { index: 0, model: "virtio", bridge, tag, mac, extraOptions: [] }
}
function disk() {
  return { key: "virtio0", volume: "local:100/vm-100-disk-0.qcow2", storage: "local", format: "qcow2" as const, cdrom: false, sizeBytes: 1, backingDepth: 2 }
}
function vm(vmid: number, name: string, ostype: string, over: Partial<HotcloneVmFacts> = {}): HotcloneVmFacts {
  return {
    vmid, name, status: "running", template: false, lock: null, ostype, agentEnabled: true, memoryMb: 4096,
    description: `{ "groups": ["${SRC}", "${SRC}_x", ] }`, nics: [nic(`vmbr${1000 + SRC_N}`, `BC:24:11:00:00:${String(vmid).slice(-2)}`)],
    disks: [disk()], snapshots: [], ...over,
  }
}
function sourceFacts(): HotcloneHostFacts {
  const status = (id: number) => (m.sourceVmStatus[id] ?? "running") as HotcloneVmFacts["status"]
  return {
    node: "ludus", rangeId: SRC, pool: SRC,
    vms: [
      vm(100, `${SRC}-router-debian13-x64`, "l26", { nics: [nic("vmbr1000", "BC:24:11:00:00:AA", null)] }),
      vm(101, `${SRC}-DC01`, "win10", { status: status(101), snapshots: m.sourceSnapshots }),
      vm(103, `${SRC}-elk`, "l26", { status: status(103) }),
    ],
    storage: [{ name: "local", type: "dir", path: "/var/lib/vz", active: true, snapshotCapable: true, supported: true }],
    memAvailableMb: 64000, collectedAt: 1,
  }
}
function targetFacts(rangeId: string): HotcloneHostFacts {
  return {
    node: "ludus", rangeId, pool: rangeId,
    vms: m.targetFactVms ?? m.cloneVmids.map((vmid, i) => vm(vmid, `${rangeId}-vm${i}`, "l26", { status: m.targetVmStatus as HotcloneVmFacts["status"] })),
    storage: [], memAvailableMb: 64000, collectedAt: 1,
  }
}

const CONFIG = `
ludus:
  - { vm_name: "${SRC}-DC01", hostname: DC01, template: win2022-server-x64-template, vlan: 10, ip_last_octet: 10, windows: { sysprep: false }, domain: { fqdn: a.local, role: primary-dc } }
  - { vm_name: "${SRC}-elk", hostname: elk, template: debian-12-x64-server-template, vlan: 10, ip_last_octet: 50, linux: true }
router:
  vm_name: "${SRC}-router-debian13-x64"
  hostname: router
`

function boom(name: string): void {
  const f = m.fail[name]
  if (f) throw f
}

function cloneFile(): string {
  const results = (m.draft?.targets ?? []).map((t, i) => ({
    target_vmid: m.cloneVmids[i], source_vmid: t.source_vmid, name: t.name, ok: m.cloneOk, elapsed_ms: 5700,
    error: m.cloneOk ? null : "migration failed: blockdev error",
    timings: { pause_ms: 8, freeze_ms: 1, migrate_ms: 2900, ready_ms: 5700 },
  }))
  return `  freeze 101,103\n  101 -> ${m.cloneVmids[0]} pause=8ms\n${JSON.stringify(results, null, 2)}\n`
}

vi.mock("@/lib/hotclone/host-ops", () => ({
  hostOps: {
    facts: vi.fn(async (rangeId: string) => {
      m.calls.push(`facts:${rangeId}`)
      boom(`facts:${rangeId}`)
      return rangeId === SRC ? sourceFacts() : targetFacts(rangeId)
    }),
    targetProbe: vi.fn(async (rangeId: string) => {
      m.calls.push(`targetProbe:${rangeId}`)
      return m.probe
    }),
    cloneStart: vi.fn(async (uuid: string, src: string, tgt: string, draft: HotclonePlanDraft) => {
      m.calls.push(`cloneStart:${src}>${tgt}`)
      m.cloneUuids.push(uuid)
      m.draft = draft
      boom("cloneStart")
      return { vmids: m.cloneVmids.slice(0, draft.targets.length) }
    }),
    cloneStatus: vi.fn(async (uuid: string, offset: number) => {
      m.calls.push(`cloneStatus:${offset}`)
      m.clonePolls++
      m.onClonePoll?.(m.clonePolls)
      if (m.cloneStatusError > 0) {
        m.cloneStatusError--
        throw new Error("ssh: connection reset")
      }
      if (m.cloneMissing) return { state: "missing", rc: null, bytes: 0, chunk: "" }
      if (m.cloneRunningPolls > 0) {
        m.cloneRunningPolls--
        return { state: "running", rc: null, bytes: 0, chunk: "" }
      }
      const file = cloneFile()
      return { state: "done", rc: m.cloneRc, bytes: file.length, chunk: file.slice(offset) }
    }),
    setOnboot: vi.fn(async () => {}),
    cleanup: vi.fn(async (rangeId: string, vmids: number[]) => {
      m.calls.push(`cleanup:${rangeId}:${vmids.join(",")}`)
      if (m.cleanupBusy > 0) {
        m.cleanupBusy--
        const { HotcloneError } = await import("@/lib/hotclone/errors")
        throw new HotcloneError("plugin_busy", "busy")
      }
      boom("cleanup")
      const set = new Set(vmids)
      m.probe = { ...m.probe, poolVms: m.probe.poolVms.filter((v) => !set.has(v.vmid)) }
    }),
    jobCleanup: vi.fn(async (_uuid: string, rangeId: string) => {
      const { HotcloneError } = await import("@/lib/hotclone/errors")
      if (m.helperOutdated) throw new HotcloneError("helper_outdated", "old helper")
      const kept = new Set(m.jobKept.map((v) => v.vmid))
      const vmids = m.cloneVmids.filter((v) => !kept.has(v))
      m.calls.push(`cleanup:${rangeId}:${vmids.join(",")}`)
      if (m.cleanupBusy > 0) {
        m.cleanupBusy--
        throw new HotcloneError("plugin_busy", "busy")
      }
      boom("cleanup")
      return { removed: vmids, kept: m.jobKept }
    }),
    guestReboot: vi.fn(async (_r: string, vmid: number) => {
      m.calls.push(`guestReboot:${vmid}`)
      const at = m.cloneVmids.indexOf(vmid)
      const macs = (m.draft?.targets[at]?.net ?? []).map((n) => n.mac.toLowerCase())
      if (m.macMismatch > 0) {
        m.macMismatch--
        return { method: "reboot", agentOk: true, macs: ["bc:24:11:00:00:03"] }
      }
      return { method: "reboot", agentOk: true, macs }
    }),
    guestExec: vi.fn(async (_r: string, vmid: number, shell: string, script: string) => {
      const kind = script.includes("LUX_HOTCLONE_CLEANUP_OK") ? "cleanup" : "readdress"
      m.calls.push(`guestExec:${kind}:${vmid}:${shell}`)
      if (kind === "readdress" && m.readdressExit) return { exitCode: m.readdressExit, output: "lux-hotclone: cannot list addresses" }
      if (kind === "cleanup" && m.cleanupExit) return { exitCode: m.cleanupExit, output: "no target address yet" }
      return { exitCode: 0, output: kind === "cleanup" ? "LUX_HOTCLONE_CLEANUP_OK" : "LUX_HOTCLONE_READDRESS_OK" }
    }),
    guestAddresses: vi.fn(async (_r: string, vmids: number[]) => {
      const mode = m.addressScript.shift() ?? "target"
      m.calls.push(`guestAddresses:${mode}`)
      return vmids.map((vmid, i) => ({
        vmid,
        agentOk: mode !== "silent",
        ips: mode === "silent" ? [] : [mode === "source" && i === 0 ? `10.${SRC_N}.10.10` : `10.${TGT_N}.10.${10 + i}`],
      }))
    }),
    sourceHeal: vi.fn(async (rangeId: string) => {
      m.calls.push(`sourceHeal:${rangeId}`)
      if (m.healBusy > 0) {
        m.healBusy--
        const { HotcloneError } = await import("@/lib/hotclone/errors")
        throw new HotcloneError("plugin_busy", "busy")
      }
      return []
    }),
  },
}))
vi.mock("@/lib/hotclone/ludus-range", () => ({
  createRangeForOwner: vi.fn(async (args: { rangeId: string; ownerHint: string; description?: string }) => {
    m.calls.push(`createRange:${args.rangeId}:${args.ownerHint}`)
    boom("createRange")
    m.rangeExists = true
    m.targetRange = { ...m.targetRange, rangeNumber: m.rangeNumber, description: args.description ?? "" }
    return { userId: "U1", rangeNumber: m.rangeNumber }
  }),
  getRange: vi.fn(async (_k: string, rangeId: string) => {
    m.calls.push(`getRange:${rangeId}`)
    boom("getRange")
    if (m.neverCreated) throw Object.assign(new Error("not found"), { notFound: true })
    const done = m.calls.some((c) => c.startsWith("wait:"))
    return {
      ...m.targetRange,
      VMs: done ? Array.from({ length: m.verifyVmCount }, (_, i) => ({ name: `vm${i}` })) : m.targetRange.VMs,
    }
  }),
  rangeExists: vi.fn(async () => m.rangeExists),
  isLudusNotFound: (err: unknown) => Boolean((err as { notFound?: boolean })?.notFound),
  getRangeConfigYaml: vi.fn(async () => {
    boom("getRangeConfigYaml")
    return m.targetConfigYaml
  }),
  putRangeConfigYaml: vi.fn(async (_k: string, rangeId: string, yaml: string) => {
    m.calls.push(yaml === "previous: config\n" ? `restoreConfig:${rangeId}` : `putConfig:${rangeId}`)
    boom("putConfig")
    m.targetConfigYaml = yaml
  }),
  deployRange: vi.fn(async (_k: string, rangeId: string, tags: string | null) => {
    m.calls.push(`deploy:${rangeId}:${tags}`)
    m.onDeploy?.()
    boom("deploy")
    if (tags === "network") {
      m.probe = { ...m.probe, bridgeVmbr: true }
    }
    return { requestedAt: 1000 }
  }),
  waitRangeSettled: vi.fn(async (_k: string, rangeId: string) => {
    m.calls.push(`wait:${rangeId}`)
    return m.settle
  }),
  readRangeLogsTail: vi.fn(async () => ({ lines: [], summary: null })),
  deleteRangeAndWait: vi.fn(async (_k: string, rangeId: string, opts: { confirm: (range: unknown) => Promise<void> }) => {
    await opts.confirm(m.targetRange)
    m.calls.push(`deleteRange:${rangeId}`)
    boom("deleteRange")
  }),
  deleteRangeVmsAndWait: vi.fn(async (_k: string, rangeId: string, opts: { confirm: (range: unknown) => Promise<void> }) => {
    await opts.confirm(m.targetRange)
    m.calls.push(`deleteRangeVms:${rangeId}`)
    boom("deleteRangeVms")
    if (!m.keepProbeVmsAfterDelete) {
      m.probe = {
        ...m.probe,
        poolVms: m.probe.poolVms.filter((v) => /-router-/i.test(v.name)),
        ...(m.dropBridgeOnDelete ? { bridgeVmbr: false, bridgeSdn: false } : {}),
      }
    }
  }),
}))
vi.mock("@/lib/hotclone/target-ranges", () => ({
  verifyOwnedTargetRange: vi.fn(async (caller: { ownerUsername: string }, rangeId: string) => {
    m.calls.push(`verifyTarget:${caller.ownerUsername}:${rangeId}`)
    boom("verifyOwnedTargetRange")
    try {
      boom("getRange")
    } catch {
      const { HotcloneError } = await import("@/lib/hotclone/errors")
      throw new HotcloneError("target_invalid", `Range ${rangeId} does not exist or is not yours.`, 404)
    }
    return m.targetRange
  }),
}))
vi.mock("@/lib/hotclone/plugin-service", () => ({ getPluginStatus: vi.fn(async () => m.plugin) }))
vi.mock("@/lib/hotclone/access", () => ({
  assertSourceUsableBy: vi.fn(async () => {
    if (!m.usable) {
      const { HotcloneError } = await import("@/lib/hotclone/errors")
      throw new HotcloneError("source_not_found", "That Hot Clone source does not exist.")
    }
  }),
}))
vi.mock("@/lib/hotclone/goad-workspace", () => ({
  chooseGoadCloneInstanceId: vi.fn(async () => "7be04d-goad-mini-ludus"),
  registerGoadClone: vi.fn(async (args: { instanceId: string; targetRangeId: string; targetLinuxUser: string; jobUuid: string }) => {
    m.calls.push(`registerGoad:${args.instanceId}:${args.targetRangeId}:${args.targetLinuxUser}`)
    boom("registerGoad")
    return { instanceId: args.instanceId }
  }),
  unregisterGoadClone: vi.fn(async (instanceId: string, uuid: string) => {
    m.calls.push(`unregisterGoad:${instanceId}:${UUID_RE.test(uuid) ? "uuid" : uuid}`)
    boom("unregisterGoad")
  }),
}))
vi.mock("@/lib/goad/goad-ssh", () => ({
  invalidateGoadInstanceCache: vi.fn(),
  streamGoadCommand: vi.fn(async () => () => {}),
}))
vi.mock("@/lib/goad/goad-ludus-reconcile", () => ({
  reconcilePbAfterFollowOnLudusDeploy: vi.fn(async (rangeId: string) => {
    m.calls.push(`reconcilePb:${rangeId}`)
    return { patched: false, detail: "" }
  }),
}))
vi.mock("@/lib/ludus/ludus-router-template-assert", () => ({ assertRouterTemplateReady: vi.fn(async () => ({ ok: true })) }))
vi.mock("@/lib/ludus/ludus-router-template", () => ({ routerTemplateBlockMessage: () => "router template missing" }))
vi.mock("@/lib/range/range-deploy-host-patches", () => ({
  ensureRangeDeployHostPatches: vi.fn(async (body: { tags?: string }) => {
    m.calls.push(`hostPatches:${body.tags ?? ""}`)
    return { ok: true }
  }),
}))
vi.mock("@/lib/range/range-ownership-store", () => ({ removeOwnership: vi.fn(), setOwnership: vi.fn() }))
vi.mock("@/lib/admin/admin-data", () => ({ bustAdminCache: vi.fn() }))
vi.mock("@/lib/ludus/ludus-cache-revalidate", () => ({ revalidateLudusResource: vi.fn() }))
vi.mock("@/lib/logs/app-log", () => ({
  writeAppLog: vi.fn((row: { event: string; level?: string }) => {
    m.appLog.push({ event: row.event, level: row.level })
  }),
}))

import { resetRateLimit } from "@/lib/core/rate-limit"
import { destroyGateTiming } from "@/lib/hotclone/destroy-gate"
import { resetDbForTests } from "@/lib/core/db"
import type { HotcloneCaller } from "@/lib/hotclone/access"
import {
  deployServiceTiming,
  parseDeployRequest,
  registerDeployJobHandlers,
  startHotcloneDeploy,
} from "@/lib/hotclone/deploy-service"
import { HotcloneError } from "@/lib/hotclone/errors"
import { readJobLines, resetJobLogStateForTests } from "@/lib/hotclone/job-log"
import { cancelJob, kickJobs, resetJobRunnerForTests, resumeActiveJobs, waitForRunningJobs } from "@/lib/hotclone/job-runner"
import { deriveDnsPlanFromLudusConfig } from "@/lib/hotclone/range-config"
import {
  getCloneByTargetRange,
  getJob,
  getJobInternal,
  getSource,
  insertJob,
  insertSource,
  saveJobState,
  updateJob,
  updateSource,
} from "@/lib/hotclone/store"
import {
  HOTCLONE_DEPLOY_STEPS,
  type HotcloneDeployRequest,
  type HotcloneDeployState,
  type HotcloneDeployStep,
} from "@/lib/hotclone/types"

const prevData = process.env.DATA_DIR
const dirs: string[] = []

const bob: HotcloneCaller = { actorUsername: "bob", ownerUsername: "bob", apiKey: KEY, isAdmin: false, impersonating: false, linuxUser: "bob" }
const admin: HotcloneCaller = { actorUsername: "admin", ownerUsername: "admin", apiKey: KEY, isAdmin: true, impersonating: false, linuxUser: "admin" }

beforeEach(() => {
  destroyGateTiming.readRetryMs = 1
  m.targetConfigYaml = "previous: config\n"
  m.onDeploy = null
  resetDbForTests()
  resetJobLogStateForTests()
  resetJobRunnerForTests()
  resetRateLimit()
  const dir = mkdtempSync(path.join(os.tmpdir(), "lux-hotclone-deploy-"))
  dirs.push(dir)
  process.env.DATA_DIR = dir
  Object.assign(m, {
    calls: [], fail: {}, usable: true, rangeExists: false, neverCreated: false, rangeNumber: TGT_N, settle: "SUCCESS", verifyVmCount: 3,
    sourceVmStatus: {}, targetVmStatus: "running", sourceSnapshots: [], draft: null, cloneUuids: [], cloneVmids: [800001, 800002],
    cloneRc: 0, cloneOk: true, cloneRunningPolls: 1, cloneMissing: false, cloneStatusError: 0, onClonePoll: null, clonePolls: 0,
    macMismatch: 0, readdressExit: 0, cleanupExit: 0, addressScript: [], cleanupBusy: 0, jobKept: [], helperOutdated: false, targetFactVms: null, healBusy: 0, appLog: [],
  })
  m.plugin = { ready: true, installed: true, needsRepair: false, version: "0.1.0", problem: null }
  m.targetRange = { rangeNumber: TGT_N, rangeState: "SUCCESS", testingEnabled: false, VMs: [], numberOfVMs: 0, description: "" }
  m.keepProbeVmsAfterDelete = false
  m.dropBridgeOnDelete = false
  m.probe = { poolExists: true, poolVms: [], bridgeVmbr: true, bridgeSdn: false, memAvailableMb: 64000, node: "ludus", poolRead: "ok", otherMembers: 0 }
  Object.assign(deployServiceTiming, {
    clonePollMs: 1, cloneMaxMs: 5_000, clonePollErrorLimit: 3, hostJobWaitMs: 2_000, hostJobPollMs: 1, busyRetryMs: 1, busyMaxMs: 2_000,
    readdressAttempts: 2, readdressRetryMs: 1, gateAttempts: 2, gateRetryMs: 1, cleanupAttempts: 2, cleanupRetryMs: 1,
    verifyMaxMs: 20, verifyPollMs: 1,
  })
  registerDeployJobHandlers()
})

afterAll(() => {
  resetDbForTests()
  if (prevData === undefined) delete process.env.DATA_DIR
  else process.env.DATA_DIR = prevData
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
})

function makeSource(kind: "blueprint" | "goad" = "blueprint", over: { published?: boolean; status?: "ready" | "stopped" } = {}) {
  const s = insertSource({
    kind,
    blueprintId: kind === "blueprint" ? "bp-1" : null,
    goadLab: kind === "goad" ? "GOAD-Mini" : null,
    goadInstanceId: kind === "goad" ? "a3f1c2-goad-mini-ludus" : null,
    matchKey: kind === "blueprint" ? "blueprint:bp-1" : "goad:GOAD-Mini|",
    label: kind === "blueprint" ? "bp-1" : "GOAD-Mini",
    rangeId: SRC,
    rangeNumber: SRC_N,
    ownerUsername: "admin",
    status: "ready",
    configYaml: CONFIG,
  })
  updateSource(s.id, {
    facts: sourceFacts(),
    dnsPlan: deriveDnsPlanFromLudusConfig(CONFIG),
    ramMb: 8192,
    vmCount: 2,
    readyAt: 1,
    published: over.published ?? true,
    status: over.status ?? "ready",
  })
  return s.id
}

function newRequest(sourceId: string, over: Partial<HotcloneDeployRequest> = {}): HotcloneDeployRequest {
  return { sourceId, target: { mode: "new", rangeId: TGT, name: "Lab seven" }, entry: "blueprints", ...over }
}

async function deploy(sourceId: string, caller: HotcloneCaller = bob, over: Partial<HotcloneDeployRequest> = {}) {
  const started = await startHotcloneDeploy(caller, newRequest(sourceId, over))
  await waitForRunningJobs()
  return getJob(started.jobId)!
}

/** The calls that change something, in order, without the read-only polls. */
function milestones(): string[] {
  return m.calls.filter((c) => !/^(cloneStatus|getRange|verifyTarget|facts:HC|hostPatches|reconcilePb)/.test(c))
}
function rollbackCalls(): string[] {
  return m.calls.filter((c) => /^(cleanup:|unregisterGoad:|deleteRange:|restoreConfig:|sourceHeal:)/.test(c))
}
function indexOfCall(prefix: string): number {
  return m.calls.findIndex((c) => c.startsWith(prefix))
}

const STEPS_BEFORE = (step: HotcloneDeployStep) => HOTCLONE_DEPLOY_STEPS.slice(0, HOTCLONE_DEPLOY_STEPS.indexOf(step))

/** A job a restart would find: `running`, with the state a run reaches before `step`. */
function resumableJob(sourceId: string, step: HotcloneDeployStep, opts: { apiKey?: string | null; state?: Partial<HotcloneDeployState>; mode?: "new" | "existing" } = {}) {
  const job = insertJob({
    kind: "deploy",
    sourceId,
    username: "bob",
    actorUsername: "bob",
    targetRangeId: TGT,
    payload: {
      request: opts.mode === "existing" ? newRequest(sourceId, { target: { mode: "existing", rangeId: TGT } }) : newRequest(sourceId),
      linuxUser: "bob",
      impersonating: false,
    },
    apiKey: opts.apiKey === undefined ? KEY : opts.apiKey,
    stepTotal: 11,
  })
  const afterClone = HOTCLONE_DEPLOY_STEPS.indexOf(step) > HOTCLONE_DEPLOY_STEPS.indexOf("clone")
  m.draft = {
    version: 1, node: "ludus", storage: "local",
    targets: [
      { source_vmid: 101, name: `${TGT}-DC01`, description: "", net: [{ model: "virtio", bridge: "vmbr1028", tag: 10, mac: "BC:24:11:AA:00:01" }] },
      { source_vmid: 103, name: `${TGT}-elk`, description: "", net: [{ model: "virtio", bridge: "vmbr1028", tag: 10, mac: "BC:24:11:AA:00:02" }] },
    ],
  }
  const state: HotcloneDeployState = {
    createdRange: true,
    targetRangeNumber: TGT_N,
    targetUserId: "U1",
    completedSteps: STEPS_BEFORE(step),
    ...(afterClone
      ? {
          hostJobUuid: "11111111-2222-4333-8444-555555555555",
          cloneDone: true,
          targetVmids: [800001, 800002],
          members: [
            { sourceVmid: 101, targetVmid: 800001, name: `${TGT}-DC01`, os: "windows", macs: ["BC:24:11:AA:00:01"], isDc: true },
            { sourceVmid: 103, targetVmid: 800002, name: `${TGT}-elk`, os: "linux", macs: ["BC:24:11:AA:00:02"], isDc: false },
          ],
        }
      : {}),
    ...opts.state,
  }
  saveJobState<HotcloneDeployState>(job.id, () => state)
  m.rangeExists = true
  m.targetRange = { ...m.targetRange, description: `[lux-job:${job.id}]` }
  updateJob(job.id, { status: "running", startedAt: 1 })
  return job.id
}

async function resume(): Promise<void> {
  resumeActiveJobs()
  await waitForRunningJobs()
}

describe("parseDeployRequest", () => {
  const ok = { sourceId: "hcs_aaaaaaaaaaaa", target: { mode: "new", rangeId: "LAB7", name: "Lab" }, entry: "blueprints" }
  it("accepts new and existing targets and keeps networkRules", () => {
    expect(parseDeployRequest(ok)).toEqual(ok)
    expect(parseDeployRequest({ ...ok, target: { mode: "existing", rangeId: "bob-range_1" }, networkRules: { rules: [] } })).toEqual({
      sourceId: ok.sourceId, target: { mode: "existing", rangeId: "bob-range_1" }, entry: "blueprints", networkRules: { rules: [] },
    })
  })
  it.each([
    ["no body", null, "bad_request"],
    ["bad sourceId", { ...ok, sourceId: "../etc" }, "bad_request"],
    ["unknown entry", { ...ok, entry: "elsewhere" }, "bad_request"],
    ["unknown mode", { ...ok, target: { mode: "adopt", rangeId: "LAB7" } }, "bad_request"],
    ["source-shaped range ID", { ...ok, target: { mode: "new", rangeId: "HC1A2B3C", name: "x" } }, "target_invalid"],
    ["range ID starting with a digit", { ...ok, target: { mode: "new", rangeId: "7LAB", name: "x" } }, "target_invalid"],
    ["empty name", { ...ok, target: { mode: "new", rangeId: "LAB7", name: " " } }, "target_invalid"],
    ["control character in name", { ...ok, target: { mode: "new", rangeId: "LAB7", name: "a\u0007b" } }, "target_invalid"],
    ["existing range ID with a slash", { ...ok, target: { mode: "existing", rangeId: "a/b" } }, "target_invalid"],
    ["networkRules array", { ...ok, networkRules: [] }, "bad_request"],
    ["networkRules over 64 KiB", { ...ok, networkRules: { blob: "x".repeat(70_000) } }, "bad_request"],
  ])("rejects %s", (_name, body, code) => {
    expect(() => parseDeployRequest(body)).toThrowError(expect.objectContaining({ code }))
  })
})

describe("startHotcloneDeploy preflight", () => {
  const expectCode = async (p: Promise<unknown>, code: string) => {
    await expect(p).rejects.toMatchObject({ code })
    expect(m.calls.filter((c) => /^(createRange|cloneStart|deploy)/.test(c))).toEqual([])
  }

  it("answers source_not_found for a missing source and for one the caller may not use", async () => {
    await expectCode(startHotcloneDeploy(bob, newRequest("hcs_zzzzzzzzzzzz")), "source_not_found")
    const id = makeSource()
    m.usable = false
    await expectCode(startHotcloneDeploy(bob, newRequest(id)), "source_not_found")
  })

  it("refuses an unpublished source for a non-admin or impersonating admin and takes it for a direct admin", async () => {
    const id = makeSource("blueprint", { published: false })
    await expectCode(startHotcloneDeploy(bob, newRequest(id)), "source_not_published")
    const impAdmin: HotcloneCaller = {
      actorUsername: "admin",
      ownerUsername: "bob",
      apiKey: KEY,
      isAdmin: true,
      impersonating: true,
      linuxUser: "bob",
    }
    await expectCode(startHotcloneDeploy(impAdmin, newRequest(id)), "source_not_published")
    const started = await startHotcloneDeploy(admin, newRequest(id))
    await waitForRunningJobs()
    expect(getJob(started.jobId)!.status).toBe("succeeded")
  })

  it("refuses a source that is not ready, a retired one, and a plugin that is not ready", async () => {
    const stopped = makeSource("blueprint", { status: "stopped" })
    await expectCode(startHotcloneDeploy(bob, newRequest(stopped)), "source_not_ready")
    updateSource(stopped, { status: "ready", retiredAt: 5 })
    await expectCode(startHotcloneDeploy(bob, newRequest(stopped)), "source_not_ready")
    updateSource(stopped, { retiredAt: null })
    m.plugin = { ...m.plugin, ready: false }
    await expectCode(startHotcloneDeploy(bob, newRequest(stopped)), "plugin_not_installed")
    m.plugin = { ...m.plugin, ready: false, needsRepair: true }
    await expectCode(startHotcloneDeploy(bob, newRequest(stopped)), "plugin_needs_repair")
  })

  it("refuses a new target that exists, a source range as target, busy/testing existing targets, and unowned ranges", async () => {
    const id = makeSource()
    m.rangeExists = true
    await expectCode(startHotcloneDeploy(bob, newRequest(id)), "target_exists")
    m.rangeExists = false
  m.neverCreated = false
    await expectCode(startHotcloneDeploy(bob, newRequest(id, { target: { mode: "existing", rangeId: SRC } })), "target_invalid")
    m.targetRange = { ...m.targetRange, VMs: [], numberOfVMs: 0, rangeState: "DEPLOYING" }
    await expectCode(startHotcloneDeploy(bob, newRequest(id, { target: { mode: "existing", rangeId: TGT } })), "target_busy")
    m.targetRange = { ...m.targetRange, VMs: [], numberOfVMs: 0, rangeState: "SUCCESS", testingEnabled: true }
    await expectCode(startHotcloneDeploy(bob, newRequest(id, { target: { mode: "existing", rangeId: TGT } })), "target_busy")
    m.targetRange = { ...m.targetRange, testingEnabled: false }
    m.fail.verifyOwnedTargetRange = new HotcloneError("target_invalid", `Range ${TGT} does not exist or is not yours.`, 404)
    await expectCode(startHotcloneDeploy(admin, newRequest(id, { target: { mode: "existing", rangeId: TGT } })), "target_invalid")
    delete m.fail.verifyOwnedTargetRange
    m.fail.getRange = new HotcloneError("ludus_error", "404")
    await expectCode(startHotcloneDeploy(bob, newRequest(id, { target: { mode: "existing", rangeId: TGT } })), "target_invalid")
  })

  it("takes an existing range that holds only its router", async () => {
    const id = makeSource()
    m.targetRange = { ...m.targetRange, VMs: [{ name: "LAB7-router-debian13-x64" }], numberOfVMs: 1 }
    m.probe = { ...m.probe, poolVms: [{ name: "LAB7-router-debian13-x64", vmid: 300 }] }
    const job = await deploy(id, bob, { target: { mode: "existing", rangeId: TGT } })
    expect(job.status).toBe("succeeded")
    expect(m.calls.some((c) => c.startsWith("createRange"))).toBe(false)
    expect(m.calls.some((c) => c.startsWith("deleteRangeVms"))).toBe(false)
  })

  it("overwrites a non-empty existing range owned by the caller by tearing down existing VMs first", async () => {
    const id = makeSource()
    m.targetRange = {
      ...m.targetRange,
      VMs: [{ name: `${TGT}-router-debian13-x64` }, { name: `${TGT}-old-ws1` }],
      numberOfVMs: 2,
    }
    m.probe = {
      ...m.probe,
      poolVms: [
        { name: `${TGT}-router-debian13-x64`, vmid: 300 },
        { name: `${TGT}-old-ws1`, vmid: 301 },
      ],
    }
    m.dropBridgeOnDelete = true
    const job = await deploy(id, bob, { target: { mode: "existing", rangeId: TGT } })
    expect(job.status).toBe("succeeded")
    expect(m.calls).toContain(`verifyTarget:bob:${TGT}`)
    expect(m.calls).toContain(`deleteRangeVms:${TGT}`)
    expect(m.calls).toContain(`deploy:${TGT}:network`)
    expect(indexOfCall(`deleteRangeVms:${TGT}`)).toBeLessThan(indexOfCall(`cloneStart:`))
    expect(m.calls.some((c) => c.startsWith("createRange"))).toBe(false)
  })

  it("cleans up leftover Hot Clone band VMs in an existing range after Ludus VM teardown", async () => {
    const id = makeSource()
    m.targetRange = { ...m.targetRange, VMs: [{ name: `${TGT}-prev-hc` }], numberOfVMs: 1 }
    m.probe = { ...m.probe, poolVms: [{ name: `${TGT}-prev-hc`, vmid: 800099 }] }
    m.keepProbeVmsAfterDelete = true
    const job = await deploy(id, bob, { target: { mode: "existing", rangeId: TGT } })
    expect(job.status).toBe("succeeded")
    expect(m.calls).toContain(`deleteRangeVms:${TGT}`)
    expect(m.calls).toContain(`cleanup:${TGT}:800099`)
    expect(indexOfCall(`cleanup:${TGT}:800099`)).toBeLessThan(indexOfCall(`cloneStart:`))
  })

  it.each([
    ["the range has another number", () => { m.targetRange = { ...m.targetRange, rangeNumber: 77 } }],
    ["the user no longer owns it", () => { m.fail.verifyOwnedTargetRange = new HotcloneError("target_invalid", "not yours") }],
  ])("keeps the VMs of an existing range when, at the delete, %s", async (_why, change) => {
    m.probe = { ...m.probe, poolVms: [{ name: `${TGT}-old-ws1`, vmid: 301 }] }
    const { hostOps } = await import("@/lib/hotclone/host-ops")
    vi.mocked(hostOps.targetProbe).mockImplementationOnce(async () => {
      const seen = m.probe
      change()
      return seen
    })
    const job = await deploy(makeSource(), bob, { target: { mode: "existing", rangeId: TGT } })
    expect(job.step).toBe("probe_target")
    expect(m.calls.some((c) => c.startsWith("deleteRangeVms:") || c.startsWith("cleanup:") || c.startsWith("cloneStart"))).toBe(false)
    if (m.targetRange.rangeNumber === 77) expect(rollbackCalls()).toEqual([])
  })

  it("does not clone into a pool the host could not read", async () => {
    m.probe = { ...m.probe, poolRead: "failed" }
    const job = await deploy(makeSource())
    expect(job).toMatchObject({ step: "probe_target", errorCode: "host_op_failed", status: "rollback_failed" })
    expect(m.calls.some((c) => c.startsWith("cloneStart") || c.startsWith("deleteRange"))).toBe(false)
  })

  it("fails with target_not_empty and restores config if non-band VMs remain after teardown on an existing range", async () => {
    const id = makeSource()
    m.targetRange = { ...m.targetRange, VMs: [{ name: `${TGT}-stuck` }], numberOfVMs: 1 }
    m.probe = { ...m.probe, poolVms: [{ name: `${TGT}-stuck`, vmid: 305 }] }
    m.keepProbeVmsAfterDelete = true
    const job = await deploy(id, bob, { target: { mode: "existing", rangeId: TGT } })
    expect(job).toMatchObject({ status: "rolled_back", errorCode: "target_not_empty", step: "probe_target" })
    expect(rollbackCalls()).toEqual([`restoreConfig:${TGT}`])
  })

  it("answers target_busy for a second active job on the same range", async () => {
    const id = makeSource()
    m.cloneRunningPolls = 50
    // The range is not created yet when the second request checks it.
    const { rangeExists } = await import("@/lib/hotclone/ludus-range")
    vi.mocked(rangeExists).mockResolvedValueOnce(false).mockResolvedValueOnce(false)
    const first = await startHotcloneDeploy(bob, newRequest(id))
    await expect(startHotcloneDeploy(bob, newRequest(id))).rejects.toMatchObject({ code: "target_busy" })
    await waitForRunningJobs()
    expect(getJob(first.jobId)!.status).toBe("succeeded")
  })

  it("limits a user to six deploys in ten minutes", async () => {
    for (let i = 0; i < 6; i++) {
      await expect(startHotcloneDeploy(bob, newRequest("hcs_zzzzzzzzzzzz"))).rejects.toMatchObject({ code: "source_not_found" })
    }
    await expect(startHotcloneDeploy(bob, newRequest("hcs_zzzzzzzzzzzz"))).rejects.toMatchObject({ httpStatus: 429 })
  })

  it("stores the job for the effective owner with no key in payload or state", async () => {
    const id = makeSource()
    const alice: HotcloneCaller = { actorUsername: "admin", ownerUsername: "alice", apiKey: KEY, isAdmin: true, impersonating: true, linuxUser: "alice" }
    const started = await startHotcloneDeploy(alice, newRequest(id))
    const stored = getJobInternal(started.jobId)!
    expect(stored).toMatchObject({ username: "alice", actorUsername: "admin", targetRangeId: TGT, stepTotal: 11 })
    expect(JSON.stringify([stored.payload, stored.state])).not.toContain(KEY)
    await waitForRunningJobs()
    expect(m.calls).toContain(`createRange:${TGT}:alice`)
  })
})

describe("deploy job: happy paths", () => {
  it("runs the eleven steps in order for a blueprint source", async () => {
    const id = makeSource()
    const job = await deploy(id)
    expect(job).toMatchObject({ status: "succeeded", error: null, goadInstanceId: null })
    expect((getJobInternal(job.id)!.state as HotcloneDeployState).completedSteps).toEqual([...HOTCLONE_DEPLOY_STEPS])
    expect(milestones()).toEqual([
      `createRange:${TGT}:bob`,
      `putConfig:${TGT}`,
      `targetProbe:${TGT}`,
      `cloneStart:${SRC}>${TGT}`,
      "guestReboot:800002",
      "guestExec:readdress:800001:powershell",
      "guestExec:readdress:800002:sh",
      "guestAddresses:target",
      "guestAddresses:target",
      `deploy:${TGT}:network,assign-ip,dns-rewrites`,
      `wait:${TGT}`,
      "guestExec:cleanup:800001:powershell",
      `facts:${TGT}`,
    ])
    // The plan: target names, the target bridge, fresh MACs, rewritten descriptions.
    expect(m.draft!.targets.map((t) => t.name)).toEqual([`${TGT}-DC01`, `${TGT}-elk`])
    expect(m.draft!.targets.every((t) => t.net[0]!.bridge === "vmbr1028" && /^BC:24:11/.test(t.net[0]!.mac))).toBe(true)
    expect(m.draft!.targets[0]!.description).toBe(`{ "groups": ["${TGT}", "${TGT}_x", ] }`)
    expect(UUID_RE.test(m.cloneUuids[0]!)).toBe(true)
    // The source is checked after the clone and counted.
    expect(m.calls.filter((c) => c === `facts:${SRC}`).length).toBeGreaterThanOrEqual(2)
    expect(getSource(id)).toMatchObject({ cloneCount: 1, status: "ready" })
    expect(getCloneByTargetRange(TGT)).toMatchObject({ sourceId: id, jobId: job.id, targetVmids: [800001, 800002], ownerUsername: "bob", targetRangeNumber: TGT_N, goadInstanceId: null })
    expect(m.calls.some((c) => c.startsWith("registerGoad"))).toBe(false)
    expect(rollbackCalls()).toEqual([])
    // The key is gone once the job is terminal, and never reached the log.
    expect(getJobInternal(job.id)!.apiKey).toBeNull()
    const lines = readJobLines(job.id).join("\n")
    expect(lines).not.toContain(KEY)
    expect(lines).toContain("101 -> 800001 pause=8ms")
    expect(lines).not.toContain('"target_vmid"')
    expect(lines).toContain('[STEP] {"step":"verify","index":11,"total":11,"state":"done"}')
  })

  it("registers the GOAD workspace between the Windows cleanup and verify for a GOAD source", async () => {
    const id = makeSource("goad")
    const job = await deploy(id, bob, { entry: "goad-new" })
    expect(job).toMatchObject({ status: "succeeded", goadInstanceId: "7be04d-goad-mini-ludus" })
    const calls = milestones()
    expect(calls.slice(-3)).toEqual([
      "guestExec:cleanup:800001:powershell",
      `registerGoad:7be04d-goad-mini-ludus:${TGT}:bob`,
      `facts:${TGT}`,
    ])
    expect(getCloneByTargetRange(TGT)!.goadInstanceId).toBe("7be04d-goad-mini-ludus")
  })

  it("only warns when Ludus lists fewer VMs than expected", async () => {
    m.verifyVmCount = 1
    const job = await deploy(makeSource())
    expect(job.status).toBe("succeeded")
    expect(readJobLines(job.id).join("\n")).toContain("Warning: Ludus lists 1 of 3 VMs")
  })
})

describe("deploy job: a failure at each step runs the rollback for the state reached", () => {
  const CLEAN = `cleanup:${TGT}:800001,800002`
  const DEL = `deleteRange:${TGT}`
  const UNREG = "unregisterGoad:7be04d-goad-mini-ludus:uuid"
  const cases: Array<{ step: HotcloneDeployStep; kind?: "goad"; inject: () => void; code: string; rollback: string[]; waitsForHost?: boolean }> = [
    { step: "create_range", inject: () => { m.neverCreated = true; m.fail.createRange = new HotcloneError("ludus_error", "Ludus could not create the range") }, code: "ludus_error", rollback: [] },
    { step: "create_range", inject: () => (m.rangeNumber = 300), code: "target_invalid", rollback: [DEL] },
    { step: "set_config", inject: () => (m.fail.putConfig = new HotcloneError("ludus_error", "Ludus could not save the config")), code: "ludus_error", rollback: [DEL] },
    { step: "probe_target", inject: () => (m.probe = { ...m.probe, memAvailableMb: 8192 + 2047 }), code: "insufficient_memory", rollback: [DEL] },
    { step: "acquire_source", inject: () => (m.sourceSnapshots = ["before-test"]), code: "source_not_ready", rollback: [DEL] },
    { step: "clone", inject: () => { m.cloneOk = false; m.cloneRc = 4 }, code: "clone_failed", rollback: [CLEAN, DEL], waitsForHost: true },
    // The helper refused the plan, so no host job exists: the status op answers `missing`.
    { step: "clone", inject: () => { m.fail.cloneStart = new HotcloneError("host_op_failed", "lux-host hotclone-clone-start failed (exit 2)"); m.cloneMissing = true }, code: "host_op_failed", rollback: [DEL], waitsForHost: true },
    { step: "reboot_linux", inject: () => (m.macMismatch = 2), code: "guest_mac_mismatch", rollback: [CLEAN, DEL] },
    { step: "readdress_guests", inject: () => (m.readdressExit = 1), code: "guest_readdress_failed", rollback: [CLEAN, DEL] },
    { step: "ludus_network", inject: () => (m.settle = "ERROR"), code: "ludus_deploy_failed", rollback: [CLEAN, DEL] },
    { step: "windows_cleanup", inject: () => (m.cleanupExit = 1), code: "guest_cleanup_failed", rollback: [CLEAN, DEL] },
    { step: "goad_workspace", kind: "goad", inject: () => (m.fail.registerGoad = new HotcloneError("goad_workspace_failed", "copy failed")), code: "goad_workspace_failed", rollback: [CLEAN, UNREG, DEL] },
    { step: "verify", kind: "goad", inject: () => (m.targetVmStatus = "stopped"), code: "clone_failed", rollback: [CLEAN, UNREG, DEL] },
  ]

  it("covers every step", () => {
    expect(new Set(cases.map((c) => c.step))).toEqual(new Set(HOTCLONE_DEPLOY_STEPS))
  })

  it.each(cases)("$step ($code)", async (c) => {
    const id = makeSource(c.kind ?? "blueprint")
    c.inject()
    const job = await deploy(id)
    expect(job).toMatchObject({ status: "rolled_back", errorCode: c.code, step: c.step })
    expect(rollbackCalls()).toEqual(c.rollback)
    const state = getJobInternal(job.id)!.state as HotcloneDeployState
    expect(state.completedSteps ?? []).toEqual(STEPS_BEFORE(c.step))
    const lines = readJobLines(job.id).join("\n")
    expect(lines.includes("Waiting for the host clone job to end.")).toBe(Boolean(c.waitsForHost))
    expect(lines).toContain(`[STATUS] {"status":"rolling_back"`)
    expect(lines).toContain("[EXIT] rolled_back")
    expect(getCloneByTargetRange(TGT)).toBeNull()
    expect(getJobInternal(job.id)!.apiKey).toBeNull()
    if (c.step === "acquire_source") {
      expect(getSource(id)!.status).toBe("degraded")
      expect(m.calls.some((x) => x.startsWith("cloneStart"))).toBe(false)
    }
    if (HOTCLONE_DEPLOY_STEPS.indexOf(c.step) <= HOTCLONE_DEPLOY_STEPS.indexOf("readdress_guests")) {
      expect(m.calls.some((x) => x.startsWith("deploy:"))).toBe(false)
    }
  })

  it("restores the previous config of an existing range and keeps the range", async () => {
    const id = makeSource()
    m.settle = "ERROR"
    const job = await deploy(id, bob, { target: { mode: "existing", rangeId: TGT } })
    expect(job).toMatchObject({ status: "rolled_back", errorCode: "ludus_deploy_failed" })
    expect(rollbackCalls()).toEqual([`cleanup:${TGT}:800001,800002`, `restoreConfig:${TGT}`])
  })

  it("leaves a config alone that someone changed after this job uploaded its own", async () => {
    m.onDeploy = () => { m.targetConfigYaml = "edited: true\n" }
    m.settle = "ERROR"
    const job = await deploy(makeSource(), bob, { target: { mode: "existing", rangeId: TGT } })
    expect(job.status).toBe("rollback_failed")
    expect(job.error).toContain(`the previous config of range ${TGT}`)
    expect(m.targetConfigYaml).toBe("edited: true\n")
  })

  it.each([
    ["the user no longer owns it", () => { m.fail.verifyOwnedTargetRange = new HotcloneError("target_invalid", "not yours") }],
    ["it has another number", () => { m.targetRange = { ...m.targetRange, rangeNumber: 77 } }],
    ["its config was edited after the upload started", () => { m.targetConfigYaml = "edited: true\n" }],
  ])("a resumed job does not write to an existing range when %s", async (_why, change) => {
    resumableJob(makeSource(), "set_config", {
      mode: "existing",
      state: { createdRange: undefined, prevConfigYaml: "previous: config\n", installedConfigYaml: "installed: config\n" },
    })
    change()
    const before = m.targetConfigYaml
    await resume()
    expect(m.calls.some((c) => c.startsWith("putConfig:") || c.startsWith("restoreConfig:"))).toBe(false)
    expect(m.targetConfigYaml).toBe(before)
  })

  it.each(["probe_target", "clone", "reboot_linux", "ludus_network"] as const)("a job resumed at %s stops when the existing range was given away", async (at) => {
    resumableJob(makeSource(), at, { mode: "existing", state: { createdRange: undefined, prevConfigYaml: "previous: config\n", installedConfigYaml: "x: 1\n" } })
    m.targetConfigYaml = "x: 1\n"
    m.fail.verifyOwnedTargetRange = new HotcloneError("target_invalid", "not yours")
    await resume()
    expect(m.calls.some((c) => /^(cloneStart|deploy:|restoreConfig:|putConfig:|deleteRange)/.test(c))).toBe(false)
  })

  it.each(["probe_target", "clone", "ludus_network"] as const)("a job resumed at %s stops when the owner put another lab in the range", async (at) => {
    const jobId = resumableJob(makeSource(), at, { mode: "existing", state: { createdRange: undefined, prevConfigYaml: "previous: config\n", installedConfigYaml: "x: 1\n" } })
    m.targetConfigYaml = "new: lab\n"
    if (at === "probe_target") m.probe = { ...m.probe, poolVms: [{ vmid: 234, name: `${TGT}-newlab` }] as typeof m.probe.poolVms }
    await resume()
    expect(m.calls.some((c) => /^(cloneStart|deploy:|restoreConfig:|putConfig:|deleteRange|deleteVms)/.test(c))).toBe(false)
    expect(m.calls.some((c) => c.includes("234"))).toBe(false)
    expect(m.targetConfigYaml).toBe("new: lab\n")
    expect(getJob(jobId)!.error).toContain("changed after this job started")
  })

  it("a job resumed at probe_target goes on when its own config is still there", async () => {
    const jobId = resumableJob(makeSource(), "probe_target", { mode: "existing", state: { createdRange: undefined, prevConfigYaml: "previous: config\n", installedConfigYaml: "x: 1\n" } })
    m.targetConfigYaml = "x: 1\n"
    await resume()
    expect(getJob(jobId)!.status).toBe("succeeded")
  })

  it("a job resumed before its upload does not replace an edit made since it read the config", async () => {
    resumableJob(makeSource(), "set_config", { mode: "existing", state: { createdRange: undefined, prevConfigYaml: "previous: config\n" } })
    m.targetConfigYaml = "edited: true\n"
    await resume()
    expect(m.targetConfigYaml).toBe("edited: true\n")
  })

  it("does not restore the config of a range that was given away", async () => {
    m.onDeploy = () => { m.fail.verifyOwnedTargetRange = new HotcloneError("target_invalid", "not yours") }
    m.settle = "ERROR"
    const job = await deploy(makeSource(), bob, { target: { mode: "existing", rangeId: TGT } })
    expect(job.status).toBe("rollback_failed")
    expect(rollbackCalls().some((c) => c.startsWith("restoreConfig:"))).toBe(false)
  })

  it("a rollback resumed after it deleted the range leaves the new range with that ID alone", async () => {
    const jobId = resumableJob(makeSource(), "ludus_network", { state: { rangeRemovedAt: 5, rangeMarkerSeen: false, createdRangeName: "Lab 7" } })
    updateJob(jobId, { status: "rolling_back", error: "x", errorCode: "ludus_deploy_failed" })
    await resume()
    expect(m.calls.some((c) => c.startsWith("deleteRange:"))).toBe(false)
  })

  it("keeps going when one rollback action fails and ends rollback_failed naming what is left", async () => {
    const id = makeSource("goad")
    m.targetVmStatus = "stopped"
    m.fail.cleanup = new HotcloneError("host_op_failed", "hotclone cleanup could not destroy VM 800002.")
    m.fail.deleteRange = new HotcloneError("ludus_error", "Ludus could not delete LAB7")
    const job = await deploy(id)
    expect(job).toMatchObject({ status: "rollback_failed", errorCode: "clone_failed" })
    expect(job.error).toContain("VMs 800001, 800002 on the Ludus host")
    expect(job.error).toContain(`range ${TGT}`)
    expect(rollbackCalls()).toEqual([`cleanup:${TGT}:800001,800002`, "unregisterGoad:7be04d-goad-mini-ludus:uuid", `deleteRange:${TGT}`])
    expect(m.appLog).toContainEqual({ event: "hotclone_rollback_failed", level: "warn" })
  })

  it("leaves the new range when its pool holds a VM the job did not make", async () => {
    m.probe = { ...m.probe, poolVms: [{ name: `${TGT}-ws1`, vmid: 300 }] }
    const job = await deploy(makeSource())
    expect(job).toMatchObject({ status: "rollback_failed", errorCode: "target_not_empty" })
    expect(job.error).toContain(`${TGT}-ws1 (300)`)
    expect(rollbackCalls()).toEqual([])
  })

  it("names a VM that reused a VMID of the job and does not remove it", async () => {
    m.settle = "ERROR"
    m.jobKept = [{ vmid: 800002, reason: "its name is not the one this job set" }]
    const job = await deploy(makeSource())
    expect(job.status).toBe("rollback_failed")
    expect(job.error).toContain("VM 800002")
    expect(m.calls).toContain(`cleanup:${TGT}:800001`)
  })

  it("never deletes a range that replaced the one the job created", async () => {
    const jobId = resumableJob(makeSource(), "ludus_network", { state: { rangeMarkerSeen: true } })
    m.settle = "ERROR"
    m.targetRange = { ...m.targetRange, description: "someone else's lab" }
    await resume()
    expect(getJob(jobId)!.status).toBe("rollback_failed")
    expect(getJob(jobId)!.error).toContain(`range ${TGT}`)
    expect(m.calls.some((c) => c.startsWith("deleteRange:"))).toBe(false)
  })

  it("does not resume past completed steps in a range it cannot prove", async () => {
    const jobId = resumableJob(makeSource(), "ludus_network", { state: { rangeMarkerSeen: false, createdRangeName: "Lab 7" } })
    m.targetRange = { ...m.targetRange, description: "" }
    await resume()
    expect(getJob(jobId)).toMatchObject({ status: "rollback_failed", errorCode: "target_exists" })
    expect(m.calls.some((c) => /^(deploy:|deleteRange:|guest)/.test(c))).toBe(false)
    // The job's own VMs are proven by the host plan, so they still go.
    expect(m.calls).toContain(`cleanup:${TGT}:800001,800002`)
  })

  it("records what the rollback left, and a new deploy waits until the host job is over", async () => {
    m.settle = "ERROR"
    m.jobKept = [{ vmid: 800002, reason: "its name is not the one this job set" }]
    const id = makeSource()
    const job = await deploy(id)
    const state = getJobInternal(job.id)!.state as HotcloneDeployState
    expect(state.hostJobEndedAt).toBeTypeOf("number")
    expect(state.rollbackVms).toEqual([{ vmid: 800002, name: expect.stringContaining(TGT) }])
    saveJobState<HotcloneDeployState>(job.id, (s) => ({ ...s, hostJobEndedAt: undefined }))
    m.cloneStatusError = 1
    await expect(deploy(id)).rejects.toMatchObject({ code: "target_busy" })
  })

  it("retries the cleanup while the host answers plugin_busy", async () => {
    const id = makeSource()
    m.settle = "ERROR"
    m.cleanupBusy = 3
    const job = await deploy(id)
    expect(job.status).toBe("rolled_back")
    expect(m.calls.filter((c) => c.startsWith("cleanup:")).length).toBe(4)
  })

  it("with an older helper, removes only the VMs whose name and MACs match the job record", async () => {
    const id = makeSource()
    const jobId = resumableJob(id, "ludus_network")
    m.settle = "ERROR"
    m.helperOutdated = true
    m.targetFactVms = [
      vm(800001, `${TGT}-DC01`, "win10", { nics: [nic("vmbr1028", "BC:24:11:AA:00:01")] }),
      vm(800002, `${TGT}-elk`, "l26", { nics: [nic("vmbr1028", "BC:24:11:FF:FF:FF")] }),
      vm(800009, `${TGT}-other`, "l26"),
    ]
    await resume()
    expect(getJob(jobId)!.status).toBe("rollback_failed")
    expect(getJob(jobId)!.error).toContain("VM 800002")
    expect(m.calls.filter((c) => c.startsWith("cleanup:"))).toEqual([`cleanup:${TGT}:800001`])
  })
})

describe("deploy job: the address gate before Ludus (H9)", () => {
  it("does not call Ludus when a clone reports a source address at the gate", async () => {
    const id = makeSource()
    m.addressScript = ["target", "source"]
    const job = await deploy(id)
    expect(job).toMatchObject({ status: "rolled_back", errorCode: "guest_readdress_failed", step: "ludus_network" })
    expect(job.error).toContain(`10.${SRC_N}.10.10`)
    expect(m.calls.some((c) => c.startsWith("deploy:"))).toBe(false)
    expect(rollbackCalls()).toEqual([`cleanup:${TGT}:800001,800002`, `deleteRange:${TGT}`])
  })

  it("does not call Ludus when a guest agent stays silent, and asks again before giving up", async () => {
    const id = makeSource()
    m.addressScript = ["target", "silent", "silent"]
    const job = await deploy(id)
    expect(job).toMatchObject({ status: "rolled_back", errorCode: "guest_readdress_failed", step: "ludus_network" })
    expect(m.calls.filter((c) => c === "guestAddresses:silent").length).toBe(2)
    expect(m.calls.some((c) => c.startsWith("deploy:"))).toBe(false)
  })

  it("passes once a silent agent answers", async () => {
    const id = makeSource()
    m.addressScript = ["target", "silent"]
    expect((await deploy(id)).status).toBe("succeeded")
  })

  it("fails the re-address step itself when a source address is left after the scripts", async () => {
    const id = makeSource()
    m.addressScript = ["source"]
    const job = await deploy(id)
    expect(job).toMatchObject({ status: "rolled_back", errorCode: "guest_readdress_failed", step: "readdress_guests" })
    expect(m.calls.some((c) => c.startsWith("deploy:"))).toBe(false)
  })

  it.each(["source", "silent"] as const)("runs the gate again on a resumed job (%s)", async (mode) => {
    const id = makeSource()
    const jobId = resumableJob(id, "ludus_network")
    m.addressScript = [mode, mode]
    await resume()
    expect(getJob(jobId)).toMatchObject({ status: "rolled_back", errorCode: "guest_readdress_failed" })
    expect(m.calls.some((c) => c.startsWith("deploy:"))).toBe(false)
    expect(indexOfCall("guestAddresses")).toBeGreaterThanOrEqual(0)
  })

  it("on a resumed job with a clean gate, calls Ludus once and finishes", async () => {
    const id = makeSource()
    const jobId = resumableJob(id, "ludus_network")
    await resume()
    expect(getJob(jobId)!.status).toBe("succeeded")
    expect(indexOfCall("guestAddresses:target")).toBeLessThan(indexOfCall("deploy:"))
    expect(m.calls.filter((c) => c.startsWith("deploy:")).length).toBe(1)
    expect(m.calls.some((c) => c.startsWith("cloneStart") || c.startsWith("createRange"))).toBe(false)
  })

  it("waits for a Ludus deploy that was requested before the restart instead of starting another", async () => {
    const id = makeSource()
    const jobId = resumableJob(id, "ludus_network", { state: { ludusDeployRequestedAt: 1234 } })
    await resume()
    expect(getJob(jobId)!.status).toBe("succeeded")
    expect(m.calls.some((c) => c.startsWith("deploy:"))).toBe(false)
    expect(m.calls).toContain(`wait:${TGT}`)
  })

  it("adopts a Ludus deploy already in flight when the request was sent but not recorded", async () => {
    const id = makeSource()
    const jobId = resumableJob(id, "ludus_network")
    m.targetRange = { ...m.targetRange, rangeState: "DEPLOYING" }
    await resume()
    expect(m.calls.some((c) => c.startsWith("deploy:"))).toBe(false)
    expect(m.calls).toContain(`wait:${TGT}`)
    expect((getJobInternal(jobId)!.state as HotcloneDeployState).ludusDeployRequestedAt).toBeGreaterThan(0)
  })
})

describe("deploy job: cancel", () => {
  it("lets a clone in flight finish, then removes the clones and ends cancelled", async () => {
    const id = makeSource()
    m.cloneRunningPolls = 6
    let jobId = ""
    m.onClonePoll = (n) => {
      if (n === 2) cancelJob(jobId)
    }
    const started = await startHotcloneDeploy(bob, newRequest(id))
    jobId = started.jobId
    await waitForRunningJobs()
    const job = getJob(jobId)!
    expect(job).toMatchObject({ status: "cancelled", errorCode: "cancelled", cancelRequested: true })
    // The host job was followed to its end after the cancel: more polls than the two before it.
    expect(m.clonePolls).toBeGreaterThan(6)
    const state = getJobInternal(jobId)!.state as HotcloneDeployState
    expect(state.cloneDone).toBe(true)
    expect(state.completedSteps).toContain("clone")
    // Nothing after the clone ran, and the cleanup came after the host job was done.
    expect(m.calls.some((c) => c.startsWith("guestReboot") || c.startsWith("deploy:"))).toBe(false)
    expect(rollbackCalls()).toEqual([`cleanup:${TGT}:800001,800002`, `deleteRange:${TGT}`])
    const lastPoll = m.calls.lastIndexOf(m.calls.filter((c) => c.startsWith("cloneStatus")).pop()!)
    expect(lastPoll).toBeLessThan(indexOfCall("cleanup:"))
  })

  it("rollback waits for a host job that is still running before it removes anything", async () => {
    const id = makeSource()
    // A rolling_back job whose clone never reported done.
    const jobId = resumableJob(id, "clone", {
      state: { hostJobUuid: "11111111-2222-4333-8444-555555555555", targetVmids: [800001, 800002], cloneDone: false },
    })
    updateJob(jobId, { status: "rolling_back", error: "The job was cancelled.", errorCode: "cancelled" })
    m.cloneRunningPolls = 5
    await resume()
    expect(getJob(jobId)!.status).toBe("cancelled")
    const polls = m.calls.filter((c) => c.startsWith("cloneStatus")).length
    expect(polls).toBeGreaterThanOrEqual(6)
    expect(m.calls.slice(0, polls).every((c) => c.startsWith("cloneStatus"))).toBe(true)
    expect(rollbackCalls()).toEqual([`cleanup:${TGT}:800001,800002`, `deleteRange:${TGT}`])
  })

  it("leaves the clones in place and says so when the host job never ends", async () => {
    const id = makeSource()
    const jobId = resumableJob(id, "clone", {
      state: { hostJobUuid: "11111111-2222-4333-8444-555555555555", targetVmids: [800001, 800002], cloneDone: false },
    })
    updateJob(jobId, { status: "rolling_back", error: "boom", errorCode: "clone_failed" })
    m.cloneRunningPolls = 1_000_000
    deployServiceTiming.hostJobWaitMs = 20
    await resume()
    const job = getJob(jobId)!
    expect(job.status).toBe("rollback_failed")
    expect(job.error).toContain("still running")
    expect(job.error).toContain(`range ${TGT}`)
    // The host job may still write to the range: no VM, range, or config change.
    expect(rollbackCalls()).toEqual([])
  })

  it("does not restore the config of an existing range while the host job may still run", async () => {
    const jobId = resumableJob(makeSource(), "clone", {
      mode: "existing",
      state: { createdRange: false, prevConfigYaml: "previous: config\n", hostJobUuid: "11111111-2222-4333-8444-555555555555", cloneDone: false },
    })
    updateJob(jobId, { status: "rolling_back", error: "boom", errorCode: "clone_failed" })
    m.cloneRunningPolls = 1_000_000
    deployServiceTiming.hostJobWaitMs = 20
    await resume()
    expect(getJob(jobId)!.status).toBe("rollback_failed")
    expect(getJob(jobId)!.error).toContain("previous config")
    expect(rollbackCalls()).toEqual([])
  })

  it("removes the VMs of the host job when cloneStart never answered", async () => {
    const id = makeSource()
    const jobId = resumableJob(id, "clone", { state: { hostJobUuid: "11111111-2222-4333-8444-555555555555", cloneDone: false } })
    updateJob(jobId, { status: "rolling_back", error: "lux-host hotclone-clone-start did not finish", errorCode: "host_timeout" })
    await resume()
    expect(getJob(jobId)).toMatchObject({ status: "rolled_back", errorCode: "host_timeout" })
    expect(rollbackCalls()).toEqual([`cleanup:${TGT}:800001,800002`, `deleteRange:${TGT}`])
  })
})

describe("deploy job: restart resume", () => {
  it("polls the recorded host job instead of starting a second clone", async () => {
    const id = makeSource()
    const jobId = resumableJob(id, "clone", {
      state: {
        hostJobUuid: "11111111-2222-4333-8444-555555555555",
        hostLogOffset: 10,
        cloneDone: false,
        targetVmids: [800001, 800002],
        members: [
          { sourceVmid: 101, targetVmid: 800001, name: `${TGT}-DC01`, os: "windows", macs: ["BC:24:11:AA:00:01"], isDc: true },
          { sourceVmid: 103, targetVmid: 800002, name: `${TGT}-elk`, os: "linux", macs: ["BC:24:11:AA:00:02"], isDc: false },
        ],
      },
    })
    await resume()
    expect(getJob(jobId)!.status).toBe("succeeded")
    expect(m.calls.some((c) => c.startsWith("cloneStart") || c.startsWith("createRange") || c.startsWith("putConfig"))).toBe(false)
    expect(m.calls.find((c) => c.startsWith("cloneStatus"))).toBe("cloneStatus:10")
    expect((getJobInternal(jobId)!.state as HotcloneDeployState).cloneDone).toBe(true)
  })

  it("starts the clone with a new UUID when the recorded host job never started", async () => {
    const id = makeSource()
    const stale = "11111111-2222-4333-8444-555555555555"
    const jobId = resumableJob(id, "clone", { state: { hostJobUuid: stale } })
    m.cloneMissing = true
    m.onClonePoll = (n) => {
      if (n === 1) queueMicrotask(() => (m.cloneMissing = false))
    }
    await resume()
    expect(getJob(jobId)!.status).toBe("succeeded")
    expect(m.cloneUuids.length).toBe(1)
    expect(m.cloneUuids[0]).not.toBe(stale)
  })

  it("removes nothing it cannot match when the host job is gone after its VMIDs were recorded", async () => {
    const id = makeSource()
    const jobId = resumableJob(id, "clone", {
      state: { hostJobUuid: "11111111-2222-4333-8444-555555555555", targetVmids: [800001, 800002], cloneDone: false },
    })
    m.cloneMissing = true
    await resume()
    expect(getJob(jobId)).toMatchObject({ status: "rollback_failed", errorCode: "clone_failed" })
    expect(getJob(jobId)!.error).toContain("800001, 800002")
    expect(m.calls.some((c) => c.startsWith("cloneStart"))).toBe(false)
    expect(rollbackCalls()).toEqual([`deleteRange:${TGT}`])
  })

  it("adopts a range a restart left half-created instead of failing on target_exists", async () => {
    const id = makeSource()
    const jobId = resumableJob(id, "create_range", { state: { createdRange: false, createRangeStartedAt: 5, targetRangeNumber: undefined } })
    m.rangeExists = true
    await resume()
    expect(getJob(jobId)!.status).toBe("succeeded")
    expect(m.calls.some((c) => c.startsWith("createRange"))).toBe(false)
    expect((getJobInternal(jobId)!.state as HotcloneDeployState).createdRange).toBe(true)
  })

  it("does not re-create a range when restart occurred after createdRange was saved but before completedSteps persisted", async () => {
    const id = makeSource()
    const jobId = resumableJob(id, "create_range", { state: { createdRange: true, createRangeStartedAt: 5, targetRangeNumber: TGT_N } })
    await resume()
    expect(getJob(jobId)!.status).toBe("succeeded")
    expect(m.calls.some((c) => c.startsWith("createRange"))).toBe(false)
  })

  it("deletes a half-created range during rollback when createRangeStartedAt is set and the range exists in Ludus", async () => {
    const id = makeSource()
    const jobId = resumableJob(id, "create_range", { state: { createdRange: false, createRangeStartedAt: 5, targetRangeNumber: undefined } })
    updateJob(jobId, { status: "rolling_back", error: "assign failed", errorCode: "ludus_error" })
    m.rangeExists = true
    await resume()
    expect(getJob(jobId)).toMatchObject({ status: "rolled_back", errorCode: "ludus_error" })
    expect(rollbackCalls()).toEqual([`deleteRange:${TGT}`])
  })

  it("ends rollback_failed naming the range when the stored API key is gone", async () => {
    const id = makeSource()
    const jobId = resumableJob(id, "ludus_network", { apiKey: null })
    await resume()
    const job = getJob(jobId)!
    expect(job).toMatchObject({ status: "rollback_failed", errorCode: "api_key_unavailable" })
    expect(job.error).toContain(`range ${TGT}`)
    // Host cleanup needs no key and still ran. Ludus was never called.
    expect(rollbackCalls()).toEqual([`cleanup:${TGT}:800001,800002`])
    expect(m.calls.some((c) => c.startsWith("deploy:") || c.startsWith("deleteRange"))).toBe(false)
  })

  it("re-runs the rollback of a job found in rolling_back", async () => {
    const id = makeSource("goad")
    const jobId = resumableJob(id, "verify", { state: { goadInstanceId: "7be04d-goad-mini-ludus" } })
    updateJob(jobId, { status: "rolling_back", error: "These cloned VMs are not running: LAB7-elk.", errorCode: "clone_failed" })
    await resume()
    expect(getJob(jobId)).toMatchObject({ status: "rolled_back", errorCode: "clone_failed", error: "These cloned VMs are not running: LAB7-elk." })
    expect(rollbackCalls()).toEqual([`cleanup:${TGT}:800001,800002`, "unregisterGoad:7be04d-goad-mini-ludus:uuid", `deleteRange:${TGT}`])
  })
})

describe("deploy job: source safety after a clone", () => {
  it("resumes a paused source VM, retrying while the host is busy", async () => {
    const id = makeSource()
    m.sourceVmStatus = { 103: "paused" }
    m.healBusy = 2
    m.onClonePoll = () => undefined
    const hostOps = (await import("@/lib/hotclone/host-ops")).hostOps
    vi.mocked(hostOps.sourceHeal).mockImplementationOnce(async () => {
      m.calls.push(`sourceHeal:${SRC}`)
      m.sourceVmStatus = {}
      return []
    })
    // The compatibility check in acquire_source sees the paused VM first, so pause it only after the clone starts.
    m.sourceVmStatus = {}
    vi.mocked(hostOps.cloneStart).mockImplementationOnce(async (uuid, _s, _t, draft) => {
      m.calls.push(`cloneStart:${SRC}>${TGT}`)
      m.cloneUuids.push(uuid)
      m.draft = draft
      m.sourceVmStatus = { 103: "paused" }
      return { vmids: [800001, 800002] }
    })
    const job = await deploy(id)
    expect(job.status).toBe("succeeded")
    expect(m.calls.filter((c) => c === `sourceHeal:${SRC}`).length).toBe(1)
    expect(getSource(id)!.status).toBe("ready")
    expect(readJobLines(job.id).join("\n")).toContain("Every source VM is running again.")
  })

  it("marks the source degraded when a VM stays paused after heal", async () => {
    const id = makeSource()
    const hostOps = (await import("@/lib/hotclone/host-ops")).hostOps
    vi.mocked(hostOps.cloneStart).mockImplementationOnce(async (uuid, _s, _t, draft) => {
      m.calls.push(`cloneStart:${SRC}>${TGT}`)
      m.cloneUuids.push(uuid)
      m.draft = draft
      m.sourceVmStatus = { 101: "paused" }
      return { vmids: [800001, 800002] }
    })
    m.healBusy = 2
    const job = await deploy(id)
    expect(job.status).toBe("succeeded")
    expect(m.calls.filter((c) => c === `sourceHeal:${SRC}`).length).toBe(3)
    expect(getSource(id)).toMatchObject({ status: "degraded" })
    expect(getSource(id)!.statusDetail).toContain(`${SRC}-DC01`)
  })

  it("tolerates a few failed status reads while the clone runs", async () => {
    const id = makeSource()
    m.cloneStatusError = 2
    expect((await deploy(id)).status).toBe("succeeded")
  })
})

describe("kickJobs", () => {
  it("runs a queued deploy job through the registered handler", async () => {
    const id = makeSource()
    const job = insertJob({
      kind: "deploy", sourceId: id, username: "bob", actorUsername: "bob", targetRangeId: TGT,
      payload: { request: newRequest(id), linuxUser: "bob", impersonating: false }, apiKey: KEY, stepTotal: 11,
    })
    kickJobs()
    await waitForRunningJobs()
    expect(getJob(job.id)!.status).toBe("succeeded")
  })
})

describe("deploy audit regressions", () => {
  it("rejects malformed networkRules before queuing a job", () => {
    const id = makeSource()
    expect(() =>
      parseDeployRequest({
        sourceId: id,
        target: { mode: "new", rangeId: TGT, name: "Lab 7" },
        entry: "hotclone-ready",
        networkRules: { rules: "wrong" },
      }),
    ).toThrow(/networkRules\.rules/i)
    expect(() =>
      parseDeployRequest({
        sourceId: id,
        target: { mode: "new", rangeId: TGT, name: "Lab 7" },
        entry: "hotclone-ready",
        networkRules: { inter_vlan_default: "MAYBE" },
      }),
    ).toThrow(/inter_vlan_default/i)
  })

  it("aborts before overwriting config when reading an existing range config fails unexpectedly", async () => {
    const id = makeSource()
    m.fail = { getRangeConfigYaml: new Error("Ludus 500 timeout") }
    const job = await deploy(id, bob, {
      target: { mode: "existing", rangeId: TGT },
      entry: "range-new",
    })
    expect(job.status).toBe("rolled_back")
    expect(m.calls.some((c) => c.startsWith("putConfig:"))).toBe(false)
  })

  it("passes callerIsAdmin=true when queueing extra GOAD extensions for the verified target owner", async () => {
    const goadSsh = await import("@/lib/goad/goad-ssh")
    const streamSpy = vi.mocked(goadSsh.streamGoadCommand)
    streamSpy.mockClear()
    const id = makeSource("goad")
    const job = await deploy(id, bob, {
      entry: "hotclone-ready",
      extraGoadExtensions: ["elk"],
    })
    expect(job.status).toBe("succeeded")
    expect(streamSpy).toHaveBeenCalledTimes(1)
    const callArgs = streamSpy.mock.calls[0] as unknown[]
    expect(callArgs[0]).toContain("install_extension elk")
    expect(callArgs[6]).toMatchObject({ username: "bob" })
    expect(callArgs[12]).toBe(true)
  })
})
