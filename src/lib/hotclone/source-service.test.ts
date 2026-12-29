import { mkdtempSync, rmSync } from "fs"
import os from "os"
import path from "path"
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest"
import type { HotcloneCompatReport, HotcloneHostFacts, HotcloneSourceStatus } from "@/lib/hotclone/types"

const m = vi.hoisted(() => ({
  plugin: { ready: true, version: "0.2.0" } as {
    ready: boolean
    version: string
    host?: null | { storage: Array<{ name: string; type: string; path: string | null; active: boolean; snapshotCapable: boolean; supported: boolean }> }
  },
  blueprints: ["bp-1"] as string[],
  blueprintYaml: "blueprint yaml v1",
  report: { ok: true, blockers: [], warnings: [] } as HotcloneCompatReport,
  status: "ready" as HotcloneSourceStatus,
  settle: "SUCCESS" as "SUCCESS" | "ERROR" | "ABORTED" | "TIMEOUT",
  dependents: [] as Array<{ vmid: number; name: string; pool: string | null; status: string }>,
  rangeMissing: false,
  range: {} as { description?: string; rangeNumber?: number; userID?: string; name?: string },
  pool: [] as Array<{ name: string; vmid: number }>,
  poolRead: "ok" as "ok" | "failed",
  otherMembers: 0,
  existingRanges: [] as string[],
  calls: [] as string[],
  goadConfigured: true,
  goadTask: null as null | { status: string; exitCode?: number },
  vmStatus: "running" as "running" | "stopped",
  rawEfiVms: [] as Array<{ vmid: number; name: string; preferredStorage: string | null }>,
  efiStorage: "local" as string | null,
  convertEfiErr: null as string | null,
  hasFileStorage: true,
  bpDepCheck: {
    blueprintId: "bp-1",
    targetUser: "hotclone",
    required: [],
    missing: [],
    adminOnlyNames: [],
    ready: true,
    templatesReady: true,
    detailAvailable: true,
  } as {
    blueprintId: string
    targetUser: string
    required: Array<{ kind: "role" | "collection" | "template"; name: string; templateStatus?: "absent" | "unbuilt" }>
    missing: Array<{ kind: "role" | "collection" | "template"; name: string; templateStatus?: "absent" | "unbuilt" }>
    adminOnlyNames: string[]
    ready: boolean
    templatesReady: boolean
    detailAvailable: boolean
  },
  bpDepInstall: { ok: true, installed: [] as string[], failed: [] as Array<{ name: string; error: string }>, stillMissing: [] as unknown[] } as {
    ok: boolean
    installed: string[]
    failed: Array<{ name: string; error: string }>
    stillMissing: unknown[]
    rewrittenConfigYaml?: string
  },
}))

function facts(over: Partial<HotcloneHostFacts> = {}): HotcloneHostFacts {
  return {
    node: "ludus",
    rangeId: "HCXXXXXX",
    pool: "HCXXXXXX",
    vms: [
      { vmid: 101, name: "src-dc", status: "running", template: false, lock: null, ostype: "win10", agentEnabled: true, memoryMb: 4096, description: "", nics: [], disks: [], snapshots: [] },
      { vmid: 102, name: "src-ws", status: "running", template: false, lock: null, ostype: "l26", agentEnabled: true, memoryMb: 2048, description: "", nics: [], disks: [], snapshots: [] },
      { vmid: 103, name: "src-router", status: "running", template: false, lock: null, ostype: "l26", agentEnabled: true, memoryMb: 1024, description: "", nics: [], disks: [], snapshots: [] },
    ],
    storage: [],
    memAvailableMb: 64000,
    collectedAt: 1,
    ...over,
  }
}

vi.mock("@/lib/hotclone/plugin-service", () => ({ getPluginStatus: vi.fn(async () => m.plugin) }))
vi.mock("@/lib/hotclone/blueprint-deps", () => ({
  checkHotcloneBlueprintDependencies: vi.fn(async () => m.bpDepCheck),
  installHotcloneBlueprintDependencies: vi.fn(async () => {
    m.calls.push("installBlueprintDeps")
    return m.bpDepInstall
  }),
}))
vi.mock("@/lib/hotclone/hotclone-operator", () => ({
  HOTCLONE_USERNAME: "hotclone",
  ensureHotcloneOperator: vi.fn(async () => ({ userId: "HC1", linuxUser: "hotclone", apiKey: "hotclone-key-123456" })),
}))
vi.mock("@/lib/hotclone/host-ops", () => ({
  hostOps: {
    facts: vi.fn(async (rangeId: string) => {
      m.calls.push(`facts:${rangeId}`)
      const f = facts({ rangeId, pool: rangeId })
      return { ...f, vms: f.vms.map((vm) => ({ ...vm, status: m.vmStatus })) }
    }),
    targetProbe: vi.fn(async () => ({ poolExists: true, poolVms: m.pool, poolRead: m.poolRead, otherMembers: m.otherMembers })),
    goadRemoveWorkspace: vi.fn(async (_p: string, instanceId: string, uuid: string) => {
      m.calls.push(`removeWorkspace:${instanceId}:${uuid}`)
    }),
    dependents: vi.fn(async (vmids: number[]) => {
      m.calls.push(`dependents:${vmids.join(",")}`)
      return { dependents: m.dependents, layerBytes: 0 }
    }),
    sourceGc: vi.fn(async () => {
      m.calls.push("sourceGc")
      return { freedBytes: 10, removed: 2, skipped: [] }
    }),
    sourceHeal: vi.fn(async () => []),
    setOnboot: vi.fn(async () => {}),
    ensureStorageAcl: vi.fn(async () => ({ status: "ok" as const, checked: ["ludus"], granted: [] })),
    convertEfiDisk: vi.fn(async (rangeId: string, vmid: number, storage: string) => {
      m.calls.push(`convertEfi:${rangeId}:${vmid}:${storage}`)
      if (m.convertEfiErr) throw new Error(m.convertEfiErr)
      m.rawEfiVms = m.rawEfiVms.filter((v) => v.vmid !== vmid)
      return { vmid, converted: 1, storage, disks: ["efidisk0"], restarted: true, agentReady: true }
    }),
  },
}))
vi.mock("@/lib/hotclone/range-config", () => ({
  normalizeSourceConfig: vi.fn((yaml: string, rangeId: string) => ({ yaml: `normalized(${yaml}) for ${rangeId}`, errors: [] })),
  hashConfig: vi.fn((yaml: string) => `hash:${yaml}`),
  deriveDnsPlanFromLudusConfig: vi.fn(() => []),
  deriveDnsPlanFromGoadDirectory: vi.fn(() => []),
  blueprintMatchesExistingConfig: vi.fn(() => ({ ok: true, reason: null })),
  buildTargetRangeConfig: vi.fn(() => "target config yaml"),
  isRouterVmName: vi.fn((name: string) => name.includes("router")),
  osKindFromOstype: vi.fn((ostype: string) => (ostype.startsWith("win") ? "windows" : "linux")),
  parseHotcloneConfig: vi.fn((_yaml: string, rangeId: string) => ({ vms: [{ resolvedName: `${rangeId}-dc` }], routerName: `${rangeId}-gw`, errors: [] })),
  cloneMembersFromConfig: vi.fn(() => ({
    members: [
      { sourceVmName: "src-dc", sourceVmid: 101, os: "windows", vlan: 10, ipLastOctet: 11, hostname: "DC", isDc: true },
      { sourceVmName: "src-ws", sourceVmid: 102, os: "linux", vlan: 10, ipLastOctet: 21, hostname: "WS", isDc: false },
    ],
    errors: [],
  })),
}))
vi.mock("@/lib/hotclone/compat", () => ({
  evaluateSourceCompatibility: vi.fn(() => m.report),
  evaluateConversionCompatibility: vi.fn(() => ({
    ...m.report,
    targetStorage: "local",
    migratesStorage: false,
    vmCount: 2,
    runningVmCount: 2,
    stoppedVmCount: 0,
  })),
  sourceStatusFromReport: vi.fn(() => m.status),
  hasActiveFileStorage: vi.fn(() => m.hasFileStorage),
  chooseEfiFileStorage: vi.fn(() => m.efiStorage),
  findRawEfiDiskVms: vi.fn(() => m.rawEfiVms),
}))
vi.mock("@/lib/hotclone/ludus-range", () => ({
  createRangeForOwner: vi.fn(async (args: { rangeId: string; adminApiKey?: string; description?: string }) => {
    m.calls.push(`createRange:${args.rangeId}`)
    if (args.adminApiKey) m.calls.push(`assignKey:${args.adminApiKey}`)
    m.range = { ...m.range, description: args.description }
    return { userId: "AD1", rangeNumber: 5 }
  }),
  getRange: vi.fn(async () => {
    if (m.rangeMissing) throw Object.assign(new Error("gone"), { notFound: true })
    return { rangeNumber: 5, userID: "AD1", name: "made", rangeState: "SUCCESS", testingEnabled: false, VMs: [], ...m.range }
  }),
  getRangeConfigYaml: vi.fn(async () => "ludus config yaml"),
  putRangeConfigYaml: vi.fn(async (_k: string, rangeId: string) => {
    m.calls.push(`putConfig:${rangeId}`)
  }),
  deployRange: vi.fn(async (_k: string, rangeId: string, tags: string | null) => {
    m.calls.push(`deploy:${rangeId}:${tags}`)
    return { requestedAt: 1000 }
  }),
  waitRangeSettled: vi.fn(async () => {
    m.calls.push("wait")
    return m.settle
  }),
  readRangeLogsTail: vi.fn(async () => ({ lines: [], summary: null })),
  powerRange: vi.fn(async (_k: string, _r: string, on: boolean) => {
    m.calls.push(`power:${on}`)
  }),
  deleteRangeAndWait: vi.fn(async (_k: string, rangeId: string, opts: { confirm: (range: unknown) => Promise<void> }) => {
    await opts.confirm({ rangeNumber: 5, userID: "AD1", name: "made", ...m.range })
    m.calls.push(`deleteRange:${rangeId}`)
  }),
  rangeExists: vi.fn(async (_key: string, rangeId: string) => m.existingRanges.includes(rangeId)),
  isLudusNotFound: (err: unknown) => Boolean((err as { notFound?: boolean })?.notFound),
}))
vi.mock("@/lib/ludus/ludus-client", () => ({
  ludusRequest: vi.fn(async (p: string) => {
    if (p === "/blueprints") return { status: 200, data: m.blueprints.map((id) => ({ blueprintID: id })) }
    if (p.endsWith("/config")) return { status: 200, data: { result: m.blueprintYaml } }
    return { status: 404, error: "nope" }
  }),
}))
vi.mock("@/lib/ludus/ludus-router-template-assert", () => ({ assertRouterTemplateReady: vi.fn(async () => ({ ok: true })) }))
vi.mock("@/lib/ludus/ludus-platform-ansible-requirements", () => ({
  ensureLudusPlatformAnsibleRequirements: vi.fn(async () => ({ ok: true })),
}))
vi.mock("@/lib/range/range-deploy-host-patches", () => ({ ensureRangeDeployHostPatches: vi.fn(async () => ({})) }))
vi.mock("@/lib/goad/goad-ssh", () => ({
  isGoadConfigured: () => m.goadConfigured,
  listGoadInstances: vi.fn(async () => []),
  readGoadDomainSources: vi.fn(async () => ({ hosts: [], domains: [], joins: [], vms: [], plays: [], inventory: [], groups: [] })),
  invalidateGoadInstanceCache: vi.fn(),
  sshExec: vi.fn(async () => ({ stdout: "", stderr: "", code: 0 })),
}))
vi.mock("@/lib/goad/goad-task-store", () => ({
  getLatestTaskForInstance: vi.fn(() => m.goadTask),
  listTasks: vi.fn(() => []),
  subscribeToTaskStatusEvents: vi.fn(() => () => {}),
}))
vi.mock("@/lib/settings/settings-store", () => ({ getSettings: () => ({ goadEnabled: true, goadPath: "/opt/goad-mod" }) }))
vi.mock("@/lib/admin/admin-data", () => ({ bustAdminCache: vi.fn() }))
vi.mock("@/lib/ludus/ludus-cache-revalidate", () => ({ revalidateLudusResource: vi.fn() }))
vi.mock("@/lib/session/require-admin", () => ({ requireAdmin: vi.fn() }))
vi.mock("@/lib/admin/admin-impersonation-request", () => ({
  resolveAdminImpersonationFromRequest: vi.fn(),
  effectiveImpersonatedOperatorUsername: vi.fn(),
}))
vi.mock("@/lib/session/session-admin-check", () => ({ liveSessionIsAdmin: vi.fn(async () => true) }))

import { getDb, resetDbForTests } from "@/lib/core/db"
import type { HotcloneCaller } from "@/lib/hotclone/access"
import { hostOps } from "@/lib/hotclone/host-ops"
import { resetJobLogStateForTests } from "@/lib/hotclone/job-log"
import { kickJobs, resetJobRunnerForTests, resumeActiveJobs, waitForRunningJobs } from "@/lib/hotclone/job-runner"
import {
  createSource,
  getAvailability,
  getReadyCatalog,
  patchSource,
  reconcileGoadSource,
  reconcileSources,
  registerSourceJobHandlers,
  runReadiness,
  runSourceAction,
  sourceServiceTiming,
  startSourceDelete,
} from "@/lib/hotclone/source-service"
import { markSourceRangeDeleting, getJob, getJobInternal, getSource, getSourceInternal, insertClone, insertJob, updateJob, insertSource, listJobs, pruneJobs, recordSourceCreation, saveJobState, updateSource } from "@/lib/hotclone/store"

const prevData = process.env.DATA_DIR
const dirs: string[] = []

const admin: HotcloneCaller = { actorUsername: "admin", ownerUsername: "admin", apiKey: "admin-key-123456", isAdmin: true, impersonating: false, linuxUser: "admin" }
const bob: HotcloneCaller = { actorUsername: "bob", ownerUsername: "bob", apiKey: "bob-test-key", isAdmin: false, impersonating: false, linuxUser: "bob" }

beforeEach(() => {
  resetDbForTests()
  resetJobLogStateForTests()
  resetJobRunnerForTests()
  const dir = mkdtempSync(path.join(os.tmpdir(), "lux-hotclone-src-"))
  dirs.push(dir)
  process.env.DATA_DIR = dir
  m.plugin = { ready: true, version: "0.2.0", host: null }
  m.blueprints = ["bp-1"]
  m.blueprintYaml = "blueprint yaml v1"
  m.report = { ok: true, blockers: [], warnings: [] }
  m.status = "ready"
  m.settle = "SUCCESS"
  m.dependents = []
  m.rangeMissing = false
  m.range = {}
  m.pool = []
  m.poolRead = "ok"
  m.otherMembers = 0
  m.existingRanges = []
  m.calls = []
  m.goadConfigured = true
  m.goadTask = null
  m.vmStatus = "running"
  m.rawEfiVms = []
  m.efiStorage = "local"
  m.convertEfiErr = null
  m.hasFileStorage = true
  m.bpDepCheck = {
    blueprintId: "bp-1",
    targetUser: "hotclone",
    required: [],
    missing: [],
    adminOnlyNames: [],
    ready: true,
    templatesReady: true,
    detailAvailable: true,
  }
  m.bpDepInstall = { ok: true, installed: [], failed: [], stillMissing: [] }
  sourceServiceTiming.factsPollMs = 1
  registerSourceJobHandlers()
})

afterAll(() => {
  resetDbForTests()
  if (prevData === undefined) delete process.env.DATA_DIR
  else process.env.DATA_DIR = prevData
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
})

async function runJobs(): Promise<void> {
  kickJobs()
  await waitForRunningJobs()
}

function readySource(over: Partial<Parameters<typeof insertSource>[0]> = {}, readyAt = 10) {
  const s = insertSource({
    kind: "blueprint",
    blueprintId: "bp-1",
    matchKey: "blueprint:bp-1",
    label: "bp-1",
    rangeId: `HC${Math.random().toString(36).slice(2, 8).toUpperCase().padEnd(6, "0")}`,
    ownerUsername: "admin",
    contentHash: "hash:blueprint yaml v1",
    configYaml: "ludus config yaml",
    rangeNumber: 5,
    ...over,
  })
  return updateSource(s.id, { status: over.status ?? "ready", readyAt, facts: facts(), vmCount: 2, ramMb: 6144 })
}

/** The record a finished create leaves on the source when Ludus hides descriptions. */
function made(id: string, over: Parameters<typeof recordSourceCreation>[2] = {}) {
  recordSourceCreation(id, "hcj_1_made", { name: "made", startedAt: 1, rangeNumber: 5, userId: "AD1", markerSeen: false, ...over })
}

describe("source_create (blueprint)", () => {
  it("creates the range, deploys, checks readiness, and publishes", async () => {
    const { source, jobId } = await createSource(admin, { kind: "blueprint", blueprintId: "bp-1", publish: true })
    expect(source.status).toBe("deploying")
    expect(source.rangeId).toMatch(/^HCBP[0-9A-Z]{4}$/)
    expect(source.contentHash).toBe("hash:blueprint yaml v1")
    expect(jobId).toMatch(/^hcj_/)
    expect(getJobInternal(jobId!)!.assignApiKey).toBe(admin.apiKey)
    expect(getSourceInternal(source.id)!.configYaml).toBe(`normalized(blueprint yaml v1) for ${source.rangeId}`)

    await runJobs()

    const job = getJob(jobId!)!
    expect(job.status).toBe("succeeded")
    expect(m.calls).toEqual([
      `createRange:${source.rangeId}`,
      `assignKey:${admin.apiKey}`,
      `putConfig:${source.rangeId}`,
      `deploy:${source.rangeId}:null`,
      "wait",
      `facts:${source.rangeId}`,
    ])
    const after = getSourceInternal(source.id)!
    expect(after.status).toBe("ready")
    expect(after.published).toBe(true)
    expect(after.readyAt).not.toBeNull()
    expect(after.rangeNumber).toBe(5)
    expect(after.ownerUserId).toBe("AD1")
    expect(after.vmCount).toBe(2)
    expect(after.ramMb).toBe(6144)
    expect(after.configYaml).toBe("ludus config yaml")
    // The key was nulled with the terminal status.
    expect((getDb().prepare("SELECT api_key_enc FROM hotclone_jobs WHERE id = ?").get(jobId) as { api_key_enc: string | null }).api_key_enc).toBeNull()
  })

  it("fails the job and marks the source error when the Ludus deploy ends in ERROR", async () => {
    m.settle = "ERROR"
    const { source, jobId } = await createSource(admin, { kind: "blueprint", blueprintId: "bp-1" })
    await runJobs()
    expect(getJob(jobId!)).toMatchObject({ status: "failed", errorCode: "ludus_deploy_failed" })
    const after = getSource(source.id)!
    expect(after.status).toBe("error")
    expect(after.statusDetail).toBe(`Ludus deploy failed. Open Range Logs for ${source.rangeId}.`)
    expect(m.calls).not.toContain(`facts:${source.rangeId}`)
  })

  it("adopts an already-created source range when source_create restarts mid-create_range", async () => {
    const source = insertSource({
      kind: "blueprint",
      blueprintId: "bp-1",
      matchKey: "blueprint:bp-1",
      label: "bp-1",
      rangeId: "HCBPRSM1",
      ownerUsername: "hotclone",
      status: "deploying",
      configYaml: "normalized(blueprint yaml v1) for HCBPRSM1",
      contentHash: "hash:blueprint yaml v1",
    })
    const job = insertJob({
      kind: "source_create",
      sourceId: source.id,
      username: "hotclone",
      actorUsername: "admin",
      payload: { blueprintId: "bp-1", publish: true, replacesSourceId: null },
      apiKey: "hotclone-key-123456",
      assignApiKey: admin.apiKey,
      stepTotal: 5,
    })
    // Simulate crash after createRangeStartedAt was persisted and Ludus created the range,
    // before create_range completed or recorded createdRange.
    saveJobState(job.id, () => ({ createRangeStartedAt: 100 }))
    m.existingRanges = [source.rangeId]
    m.range = { description: `Hot Clone source [lux-job:${job.id}]` }
    resumeActiveJobs()
    await waitForRunningJobs()
    expect(getJob(job.id)!.status).toBe("succeeded")
    expect(m.calls).not.toContain(`createRange:${source.rangeId}`)
    expect(m.calls).toContain(`putConfig:${source.rangeId}`)
    expect(getSource(source.id)).toMatchObject({ status: "ready", published: true, rangeNumber: 5 })
  })

  it("refuses a blueprint the admin cannot see, and an unready plugin", async () => {
    await expect(createSource(admin, { kind: "blueprint", blueprintId: "bp-9" })).rejects.toMatchObject({ code: "source_not_found" })
    m.plugin = { ready: false, version: null as unknown as string }
    await expect(createSource(admin, { kind: "blueprint", blueprintId: "bp-1" })).rejects.toMatchObject({ code: "plugin_not_installed" })
    expect(listJobs({})).toHaveLength(0)
  })

  it("auto-installs missing blueprint Ansible roles for hotclone before saving range config", async () => {
    m.bpDepCheck = {
      blueprintId: "bp-1",
      targetUser: "hotclone",
      required: [{ kind: "role", name: "ryokubaka.ludus_caldera_server" }],
      missing: [{ kind: "role", name: "ryokubaka.ludus_caldera_server" }],
      adminOnlyNames: ["ryokubaka.ludus_caldera_server"],
      ready: false,
      templatesReady: true,
      detailAvailable: true,
    }
    m.bpDepInstall = {
      ok: true,
      installed: ["ryokubaka.ludus_caldera_server"],
      failed: [],
      stillMissing: [],
    }

    const { source, jobId } = await createSource(admin, { kind: "blueprint", blueprintId: "bp-1", publish: true })
    await runJobs()

    expect(getJob(jobId!)!.status).toBe("succeeded")
    expect(m.calls.indexOf("installBlueprintDeps")).toBeGreaterThan(-1)
    expect(m.calls.indexOf("installBlueprintDeps")).toBeLessThan(m.calls.indexOf(`putConfig:${source.rangeId}`))
  })

  it("fails set_config clearly when a required Packer template is missing or unbuilt", async () => {
    m.bpDepCheck = {
      blueprintId: "bp-1",
      targetUser: "hotclone",
      required: [{ kind: "template", name: "win11-25h2-x64-enterprise-template" }],
      missing: [{ kind: "template", name: "win11-25h2-x64-enterprise-template", templateStatus: "unbuilt" }],
      adminOnlyNames: [],
      ready: false,
      templatesReady: false,
      detailAvailable: true,
    }

    const { source, jobId } = await createSource(admin, { kind: "blueprint", blueprintId: "bp-1" })
    await runJobs()

    expect(getJob(jobId!)).toMatchObject({
      status: "failed",
      errorCode: "source_incompatible",
    })
    expect(getJob(jobId!)!.error).toContain("win11-25h2-x64-enterprise-template (not built)")
    expect(m.calls).not.toContain(`putConfig:${source.rangeId}`)
  })
})

describe("source_create (GOAD)", () => {
  it("records the row with sorted extensions and no job", async () => {
    const { source, jobId } = await createSource(admin, { kind: "goad", lab: "GOAD-Mini", extensions: ["wsus", "elk"], rangeId: "HCABC123" })
    expect(jobId).toBeNull()
    expect(source).toMatchObject({ kind: "goad", matchKey: "goad:GOAD-Mini|elk,wsus", goadExtensions: ["elk", "wsus"], status: "deploying" })
    await expect(createSource(admin, { kind: "goad", lab: "GOAD-Mini", extensions: [], rangeId: "HCABC123" })).rejects.toMatchObject({ code: "target_exists" })
    await expect(createSource(admin, { kind: "goad", lab: "GOAD-Mini", extensions: [], rangeId: "LAB7" })).rejects.toMatchObject({ code: "target_invalid" })
  })

  it("converts an existing eligible range into a fresh HC* source owned by hotclone", async () => {
    m.existingRanges = ["LAB7"]
    const blueprint = await createSource(admin, { kind: "blueprint", blueprintId: "bp-1", existingRangeId: "LAB7", publish: true })
    expect(blueprint.jobId).toMatch(/^hcj_/)
    expect(blueprint.source.rangeId).toMatch(/^HCBP[0-9A-Z]{4}$/)
    expect(blueprint.source).toMatchObject({ ownerUsername: "hotclone", status: "deploying", published: false })
    expect(m.calls).toContain("facts:LAB7")

    m.existingRanges = ["HCQ402EC", "HCNOINST"]
    // Converting a GOAD range with no linked workspace is refused before creating a source.
    await expect(
      createSource(admin, {
        kind: "goad",
        lab: "GOAD-Mini",
        extensions: ["w11-25h2"],
        existingRangeId: "HCNOINST",
      }),
    ).rejects.toMatchObject({ code: "source_incompatible" })

    const { listGoadInstances } = await import("@/lib/goad/goad-ssh")
    vi.mocked(listGoadInstances).mockResolvedValueOnce([
      {
        instanceId: "q402ec-goad-mini",
        lab: "GOAD-Mini",
        provider: "ludus",
        provisioner: "ansible",
        ipRange: "10.5.10",
        status: "running",
        isDefault: false,
        extensions: ["w11-25h2"],
        ludusRangeId: "HCQ402EC",
      } as never,
    ])
    getDb()
      .prepare("INSERT INTO goad_instance_ranges (instance_id, range_id, updated_at) VALUES (?, ?, 1)")
      .run("q402ec-goad-mini", "HCQ402EC")
    const goad = await createSource(admin, {
      kind: "goad",
      lab: "GOAD-Mini",
      extensions: ["w11-25h2"],
      existingRangeId: "HCQ402EC",
    })
    expect(goad.jobId).toMatch(/^hcj_/)
    expect(goad.source.rangeId).toMatch(/^HCGM[0-9A-Z]{4}$/)
    expect(goad.source).toMatchObject({
      kind: "goad",
      ownerUsername: "hotclone",
      status: "deploying",
      published: false,
    })

    m.rangeMissing = true
    await expect(createSource(admin, { kind: "blueprint", blueprintId: "bp-1", existingRangeId: "MISSING" })).rejects.toMatchObject({ code: "source_incompatible" })
    m.rangeMissing = false
  })

  it("retires a published GOAD predecessor and transfers published when the successor reaches ready", async () => {
    const pred = readySource({
      kind: "goad",
      blueprintId: null,
      goadLab: "GOAD-Mini",
      goadExtensions: [],
      goadInstanceId: "old-goad-mini",
      matchKey: "goad:GOAD-Mini|",
      published: true,
    })
    const { source: succ } = await createSource(admin, {
      kind: "goad",
      lab: "GOAD-Mini",
      extensions: [],
      rangeId: "HCREBLD1",
      replacesSourceId: pred.id,
    })
    getDb()
      .prepare("INSERT INTO goad_instance_ranges (instance_id, range_id, updated_at) VALUES (?, ?, 1)")
      .run("new-goad-mini", "HCREBLD1")
    m.goadTask = { status: "completed", exitCode: 0 }
    const ready = await reconcileGoadSource(succ.id, "admin-key-123456")
    expect(ready?.status).toBe("ready")
    expect(getSource(succ.id)?.published).toBe(true)
    expect(getSource(pred.id)?.published).toBe(false)
    expect(getSource(pred.id)?.retiredAt).not.toBeNull()
  })

  it("sets start on boot only on VMs of its own sources that this check read from the host", async () => {
    const withVms = (over: Parameters<typeof readySource>[0], vmid: number) => {
      const source = readySource(over)
      const f = facts({ rangeId: source.rangeId, pool: source.rangeId })
      updateSource(source.id, { facts: { ...f, vms: f.vms.slice(0, 1).map((vm) => ({ ...vm, vmid })) }, lastCheckedAt: 1 })
      return source
    }
    withVms({ rangeId: "HCBP1111" }, 501)
    withVms({ rangeId: "HCBP2222", imported: true }, 502)
    updateSource(withVms({ rangeId: "HCBP3333" }, 503).id, { status: "error" })
    // Its VMs may be gone and VMID 504 reused. The check fails, so the old facts prove nothing.
    const unread = withVms({ rangeId: "HCBP4444" }, 504)
    const read = vi.mocked(hostOps.facts).getMockImplementation()!
    vi.mocked(hostOps.facts).mockImplementation(async (rangeId) => {
      if (rangeId === "HCBP4444") throw new Error("timeout")
      const f = await read(rangeId)
      return { ...f, vms: f.vms.slice(0, 1).map((vm) => ({ ...vm, vmid: 601 })) }
    })
    vi.mocked(hostOps.setOnboot).mockClear()
    try {
      await reconcileSources("admin-key-123456", { force: true })
    } finally {
      vi.mocked(hostOps.facts).mockImplementation(read)
    }
    expect(getSource(unread.id)?.status).toBe("ready")
    expect(vi.mocked(hostOps.setOnboot).mock.calls).toEqual([[[601]]])
  })

  it("reconciles a finished GOAD install to ready with a key, or verifying without one", async () => {
    const { source } = await createSource(admin, { kind: "goad", lab: "GOAD-Mini", extensions: [], rangeId: "HCABC124" })
    getDb().prepare("INSERT INTO goad_instance_ranges (instance_id, range_id, updated_at) VALUES (?, ?, 1)").run("abc123-goad-mini", "HCABC124")
    m.goadTask = { status: "running" }
    expect((await reconcileGoadSource(source.id, null))!.status).toBe("deploying")
    expect(getSource(source.id)!.goadInstanceId).toBe("abc123-goad-mini")
    m.goadTask = { status: "completed", exitCode: 0 }
    expect((await reconcileGoadSource(source.id, null))!.status).toBe("verifying")
    expect((await reconcileGoadSource(source.id, "admin-key-123456"))!.status).toBe("ready")
  })

  it("sets start on boot when the instance page finds a GOAD install finished", async () => {
    const { source } = await createSource(admin, { kind: "goad", lab: "GOAD-Mini", extensions: [], rangeId: "HCGM0124" })
    getDb().prepare("INSERT INTO goad_instance_ranges (instance_id, range_id, updated_at) VALUES (?, ?, 1)").run("abc124-goad-mini", "HCGM0124")
    m.goadTask = { status: "completed", exitCode: 0 }
    vi.mocked(hostOps.setOnboot).mockClear()
    await reconcileGoadSource(source.id, "admin-key-123456")
    expect(getSource(source.id)!.status).toBe("ready")
    expect(hostOps.setOnboot).toHaveBeenCalledTimes(1)
    await reconcileSources("admin-key-123456")
    expect(hostOps.setOnboot).toHaveBeenCalledTimes(1)
    await reconcileSources("admin-key-123456", { force: true })
    expect(hostOps.setOnboot).toHaveBeenCalledTimes(2)
  })

  it("refuses a blueprint range ID for a GOAD source", async () => {
    await expect(createSource(admin, { kind: "goad", lab: "GOAD-Mini", extensions: [], rangeId: "HCBP1234" })).rejects.toMatchObject({ code: "target_invalid" })
  })

  it("does not mark a converting GOAD source Failed while the conversion job is still running", async () => {
    const source = insertSource({
      kind: "goad",
      goadLab: "GOAD-Light",
      goadExtensions: ["Win11-25H2"],
      matchKey: "goad:GOAD-Light|Win11-25H2",
      label: "GOAD-Light",
      rangeId: "HCGLCAIR",
      ownerUsername: "hotclone",
      status: "deploying",
    })
    getDb()
      .prepare("UPDATE hotclone_sources SET created_at = ? WHERE id = ?")
      .run(Date.now() - 16 * 60_000, source.id)
    insertJob({
      kind: "source_convert",
      sourceId: source.id,
      username: "hotclone",
      actorUsername: "admin",
      targetRangeId: "HCGLCAIR",
      payload: {},
    })
    const after = await reconcileGoadSource(source.id, "admin-key-123456")
    expect(after?.status).toBe("deploying")
    expect(after?.statusDetail).toBeNull()
  })

  it("still marks a GOAD source Failed after 15 minutes when no workspace exists and conversion is not running", async () => {
    const source = insertSource({
      kind: "goad",
      goadLab: "GOAD-Mini",
      goadExtensions: [],
      matchKey: "goad:GOAD-Mini|",
      label: "GOAD-Mini",
      rangeId: "HCABC125",
      ownerUsername: "hotclone",
      status: "deploying",
    })
    getDb()
      .prepare("UPDATE hotclone_sources SET created_at = ? WHERE id = ?")
      .run(Date.now() - 16 * 60_000, source.id)
    const after = await reconcileGoadSource(source.id, "admin-key-123456")
    expect(after?.status).toBe("error")
    expect(after?.statusDetail).toBe("No GOAD workspace was created for this range.")
  })
})

describe("runReadiness", () => {
  it("marks a missing range as error", async () => {
    const s = readySource()
    m.rangeMissing = true
    const after = await runReadiness(s.id, "k")
    expect(after.status).toBe("error")
    expect(after.statusDetail).toBe("The Ludus range no longer exists.")
  })

  it("reports a blocker as error before the first ready, degraded after", async () => {
    m.report = { ok: false, blockers: [{ code: "vm_locked", vm: "src-dc", message: "src-dc is locked." }], warnings: [] }
    m.status = "degraded"
    const fresh = readySource({ status: "verifying" }, null as unknown as number)
    updateSource(fresh.id, { readyAt: null })
    expect(await runReadiness(fresh.id, "k")).toMatchObject({ status: "error", statusDetail: "src-dc is locked." })
    const old = readySource()
    expect((await runReadiness(old.id, "k")).status).toBe("degraded")
  })

  it("auto-converts raw efidisk0 on an unready source and re-checks facts before marking ready", async () => {
    const fresh = readySource({ status: "verifying" })
    updateSource(fresh.id, { readyAt: null })
    m.rawEfiVms = [{ vmid: 101, name: "src-dc", preferredStorage: "local-lvm" }]
    m.efiStorage = "local"
    const after = await runReadiness(fresh.id, "k")
    expect(after.status).toBe("ready")
    expect(m.calls).toContain(`convertEfi:${fresh.rangeId}:101:local`)
    expect(m.calls.filter((c) => c === `facts:${fresh.rangeId}`)).toHaveLength(2)
  })

  it("records a clear error blocker when automatic EFI conversion fails", async () => {
    const fresh = readySource({ status: "verifying" })
    updateSource(fresh.id, { readyAt: null })
    m.rawEfiVms = [{ vmid: 101, name: "src-dc", preferredStorage: "local-lvm" }]
    m.efiStorage = "local"
    m.convertEfiErr = "no space left on device"
    const after = await runReadiness(fresh.id, "k")
    expect(after.status).toBe("error")
    expect(after.statusDetail).toContain("Automatic EFI disk conversion to qcow2 on local failed")
    expect(after.statusDetail).toContain("no space left on device")
  })

  it("skips automatic EFI conversion on a source that already reached ready", async () => {
    const existing = readySource({ status: "ready" })
    m.rawEfiVms = [{ vmid: 101, name: "src-dc", preferredStorage: "local-lvm" }]
    await runReadiness(existing.id, "k")
    expect(m.calls.some((c) => c.startsWith("convertEfi:"))).toBe(false)
  })

  it("fails fast before fresh source creation when the host has no active file storage", async () => {
    m.plugin = {
      ready: true,
      version: "0.2.0",
      host: {
        storage: [{ name: "local-lvm", type: "lvmthin", path: null, active: true, snapshotCapable: true, supported: true }],
      },
    }
    m.hasFileStorage = false
    await expect(createSource(admin, { kind: "blueprint", blueprintId: "bp-1" })).rejects.toMatchObject({
      code: "source_incompatible",
    })
    await expect(
      createSource(admin, { kind: "goad", lab: "GOAD-Light", extensions: ["w11-25h2"], rangeId: "HCGLFSTL" }),
    ).rejects.toMatchObject({ code: "source_incompatible" })
  })
})

describe("publish", () => {
  it("needs a ready source that is not retired, and unpublishes the same match_key", () => {
    const a = readySource({ published: true })
    const b = readySource()
    patchSource(b.id, { published: true })
    expect(getSource(a.id)!.published).toBe(false)
    expect(getSource(b.id)!.published).toBe(true)
    const building = readySource({ status: "deploying" })
    expect(() => patchSource(building.id, { published: true })).toThrow(expect.objectContaining({ code: "source_not_ready" }))
  })
})

describe("source_delete", () => {
  it("refuses with dependents before creating a job", async () => {
    const s = readySource()
    m.dependents = [{ vmid: 800001, name: "LAB7-dc", pool: "LAB7", status: "running" }]
    const err = await startSourceDelete(admin, s.id).catch((e: unknown) => e)
    expect(err).toMatchObject({ code: "source_has_dependents", httpStatus: 409 })
    expect((err as { details: { dependents: unknown[] } }).details.dependents).toHaveLength(1)
    expect(listJobs({ sourceId: s.id })).toHaveLength(0)
    expect(m.calls).toContain("dependents:101,102,103")
  })

  it("refuses inside the job when a dependent appears, and leaves the source as it was", async () => {
    const s = readySource()
    // Queue the job directly: startSourceDelete kicks it before the dependent appears.
    const { id: jobId } = insertJob({ kind: "source_delete", sourceId: s.id, username: "admin", actorUsername: "admin", payload: {}, apiKey: "k-12345678" })
    m.dependents = [{ vmid: 800001, name: "LAB7-dc", pool: "LAB7", status: "running" }]
    await runJobs()
    expect(getJob(jobId)).toMatchObject({ status: "failed", errorCode: "source_has_dependents" })
    expect(getSource(s.id)!.status).toBe("ready")
    expect(m.calls).not.toContain(`deleteRange:${s.rangeId}`)
  })

  it("refuses while a job is active for the source", async () => {
    const s = readySource()
    insertJob({ kind: "deploy", sourceId: s.id, username: "bob", actorUsername: "bob", targetRangeId: "LAB7", payload: {} })
    await expect(startSourceDelete(admin, s.id)).rejects.toMatchObject({ code: "target_busy" })
    await expect(runSourceAction(admin, s.id, "recheck")).rejects.toMatchObject({ code: "target_busy" })
  })

  it("deletes the range, collects layers, and forgets the rows", async () => {
    const s = readySource()
    made(s.id)
    m.pool = [{ name: `${s.rangeId}-router-debian11-x64`, vmid: 103 }, { name: `${s.rangeId}-dc`, vmid: 101 }, { name: `${s.rangeId}-gw`, vmid: 104 }]
    const released = insertClone({ sourceId: s.id, jobId: "hcj_1_aaaaaaaa", targetRangeId: "OLD1", targetVmids: [800009], ownerUsername: "bob" })
    getDb().prepare("UPDATE hotclone_clones SET released_at = 5 WHERE id = ?").run(released.id)
    const { jobId } = await startSourceDelete(admin, s.id)
    await runJobs()
    expect(getJob(jobId)!.status).toBe("succeeded")
    expect(m.calls).toEqual(expect.arrayContaining([`deleteRange:${s.rangeId}`, "sourceGc"]))
    expect(getSource(s.id)).toBeNull()
    expect(getDb().prepare("SELECT COUNT(*) AS n FROM hotclone_clones").get()).toEqual({ n: 0 })
  })

  it("keeps the range when only a later check, not the create, supplied the number", async () => {
    const s = readySource({ rangeNumber: null })
    await runReadiness(s.id, admin.apiKey)
    expect(getSource(s.id)!.rangeNumber).toBe(5)
    const { jobId } = await startSourceDelete(admin, s.id)
    await runJobs()
    expect(getJob(jobId)!.status).toBe("succeeded")
    expect(m.calls.some((c) => c.startsWith("deleteRange:") || c === "sourceGc")).toBe(false)
  })

  it("keeps its creation record through readiness and job pruning", async () => {
    const { source, jobId } = await createSource(admin, { kind: "blueprint", blueprintId: "bp-1" })
    await runJobs()
    const creation = getSourceInternal(source.id)!.creation
    expect(creation).toMatchObject({ jobId, rangeNumber: 5, userId: "AD1", markerSeen: true })
    // Someone else has the ID now, and a check reads their number.
    m.range = { rangeNumber: 9, userID: "XX", name: "theirs", description: "" }
    await runReadiness(source.id, admin.apiKey)
    getDb().prepare("DELETE FROM hotclone_jobs").run()
    pruneJobs()
    expect(getSourceInternal(source.id)!.creation).toEqual(creation)
    m.calls = []
    await startSourceDelete(admin, source.id)
    await runJobs()
    expect(m.calls.some((c) => c.startsWith("deleteRange:"))).toBe(false)
    expect(getSource(source.id)).toBeNull()
  })

  it("deletes the range of a source it just built, by the marker alone", async () => {
    const { source } = await createSource(admin, { kind: "blueprint", blueprintId: "bp-1" })
    await runJobs()
    await startSourceDelete(admin, source.id)
    await runJobs()
    expect(m.calls).toContain(`deleteRange:${source.rangeId}`)
  })

  it.each([
    ["the name is missing", () => { m.range = { name: undefined } }],
    ["the owner is missing", () => { m.range = { userID: undefined } }],
    ["the number is missing", () => { m.range = { rangeNumber: undefined } }],
    ["the name differs", () => { m.range = { name: "theirs" } }],
  ])("keeps the range and the workspace when %s", async (_why, change) => {
    const s = readySource({ kind: "goad", blueprintId: null, goadLab: "GOAD", goadInstanceId: "inst-1" })
    made(s.id, { goadInstanceId: "inst-1", hostJobUuid: "u-1" })
    change()
    await startSourceDelete(admin, s.id)
    await runJobs()
    expect(m.calls.some((c) => c.startsWith("deleteRange:") || c.startsWith("removeWorkspace:") || c === "sourceGc")).toBe(false)
    expect(getSource(s.id)).toBeNull()
  })

  it.each([
    ["a VM of someone else is in the pool", "target_not_empty", () => { m.pool = [{ name: "mine", vmid: 7 }] }],
    ["a VM only has the range ID in its name", "target_not_empty", (id: string) => { m.pool = [{ name: `${id}-extra`, vmid: 7 }] }],
    ["the pool holds a container", "target_not_empty", () => { m.otherMembers = 1 }],
    ["the pool cannot be read", "host_op_failed", () => { m.poolRead = "failed" }],
  ])("keeps the source when %s", async (_why, code, change) => {
    const s = readySource()
    made(s.id)
    change(s.rangeId)
    const { jobId } = await startSourceDelete(admin, s.id)
    await runJobs()
    expect(getJob(jobId)).toMatchObject({ status: "failed", errorCode: code })
    expect(m.calls).not.toContain(`deleteRange:${s.rangeId}`)
    expect(getSource(s.id)!.status).toBe("error")
  })

  it("keeps the workspace when a VM keeps the range, and after a retry removes both", async () => {
    const s = readySource({ kind: "goad", blueprintId: null, goadLab: "GOAD", goadInstanceId: "inst-1" })
    made(s.id, { goadInstanceId: "inst-1", hostJobUuid: "u-1" })
    m.pool = [{ name: "mine", vmid: 7 }]
    await startSourceDelete(admin, s.id)
    await runJobs()
    expect(m.calls.some((c) => c.startsWith("removeWorkspace:") || c.startsWith("deleteRange:"))).toBe(false)
    m.pool = []
    await startSourceDelete(admin, s.id)
    await runJobs()
    expect(m.calls.indexOf("removeWorkspace:inst-1:u-1")).toBeGreaterThan(m.calls.indexOf(`deleteRange:${s.rangeId}`))
    expect(getSource(s.id)).toBeNull()
  })

  it("keeps a range that may be a new one after a delete whose answer was lost", async () => {
    const s = readySource()
    made(s.id)
    markSourceRangeDeleting(s.id, true)
    await startSourceDelete(admin, s.id)
    await runJobs()
    expect(m.calls.some((c) => c.startsWith("deleteRange:"))).toBe(false)
  })

  it("removes a converted workspace only through its job marker", async () => {
    const goad = { kind: "goad" as const, blueprintId: null, goadLab: "GOAD", goadInstanceId: "inst-1" }
    const ours = readySource(goad)
    made(ours.id, { goadInstanceId: "inst-1", hostJobUuid: "u-1" })
    await startSourceDelete(admin, ours.id)
    await runJobs()
    expect(m.calls).toContain("removeWorkspace:inst-1:u-1")
    m.calls = []
    const unproven = readySource({ ...goad, goadInstanceId: "inst-2" })
    made(unproven.id)
    await startSourceDelete(admin, unproven.id)
    await runJobs()
    expect(m.calls.some((c) => c.startsWith("removeWorkspace:"))).toBe(false)
  })

  it("forgets a source whose build lost the range ID, and leaves that range alone", async () => {
    const failed = readySource({ status: "error" }, null as unknown as number)
    updateSource(failed.id, { rangeNumber: null })
    const { id: buildId } = insertJob({ kind: "source_create", sourceId: failed.id, username: "admin", actorUsername: "admin", payload: {} })
    updateJob(buildId, { status: "failed", errorCode: "target_exists" })
    const { jobId } = await startSourceDelete(admin, failed.id)
    await runJobs()
    expect(getJob(jobId)!.status).toBe("succeeded")
    expect(m.calls).not.toContain(`deleteRange:${failed.rangeId}`)
    expect(getSource(failed.id)).toBeNull()
  })

  it("forgets a failed conversion and leaves a range that took its ID afterwards", async () => {
    for (const state of [{ rangeRemovedAt: 1, createdRange: true, targetRangeNumber: 5 }, { createdRange: true, targetRangeNumber: 5 }]) {
      const failed = readySource({ status: "error" }, null as unknown as number)
      const { id } = insertJob({ kind: "source_convert", sourceId: failed.id, username: "hotclone", actorUsername: "admin", payload: {} })
      saveJobState(id, () => state)
      updateJob(id, { status: "rolled_back" })
      const { jobId } = await startSourceDelete(admin, failed.id)
      await runJobs()
      expect(getJob(jobId)!.status).toBe("succeeded")
      expect(getSource(failed.id)).toBeNull()
    }
    expect(m.calls.some((c) => c.startsWith("deleteRange:"))).toBe(false)
  })

  it.each([
    ["the job marker is gone", { description: "another lab" }],
    ["the range number changed", { rangeNumber: 6 }],
  ])("leaves the range and its layers when %s", async (_why, range) => {
    const s = readySource()
    const { id } = insertJob({ kind: "source_create", sourceId: s.id, username: "admin", actorUsername: "admin", payload: {} })
    saveJobState(id, () => ({ createdRange: true, rangeMarkerSeen: "description" in range }))
    updateJob(id, { status: "succeeded" })
    m.range = range
    await startSourceDelete(admin, s.id)
    await runJobs()
    expect(m.calls.some((c) => c.startsWith("deleteRange:") || c === "sourceGc")).toBe(false)
    expect(getSource(s.id)).toBeNull()
  })

  it("deletes a failed source that was never ready without querying dependents or GCing reused VMIDs", async () => {
    const failed = readySource({ status: "error" }, null as unknown as number)
    updateSource(failed.id, { readyAt: null, statusDetail: "The Ludus range no longer exists." })
    made(failed.id)
    // Simulate another source having reused the same VMID and having a live clone.
    m.dependents = [{ vmid: 800001, name: "LAB7-dc", pool: "LAB7", status: "running" }]
    const { jobId } = await startSourceDelete(admin, failed.id)
    await runJobs()
    expect(getJob(jobId)!.status).toBe("succeeded")
    expect(m.calls.some((c) => c.startsWith("dependents:"))).toBe(false)
    expect(m.calls).not.toContain("sourceGc")
    expect(m.calls).toContain(`deleteRange:${failed.rangeId}`)
    expect(getSource(failed.id)).toBeNull()
  })
})

describe("rebuild", () => {
  it("retires the predecessor and moves published only when the successor is ready", async () => {
    const pred = readySource({ published: true })
    const res = await runSourceAction(admin, pred.id, "rebuild")
    expect(res.successor).toMatchObject({ replacesSourceId: pred.id, generation: 2, status: "deploying", published: false })
    expect(getSource(pred.id)).toMatchObject({ retiredAt: null, published: true })

    await runJobs()
    expect(getSource(pred.id)!.retiredAt).not.toBeNull()
    expect(getSource(pred.id)!.published).toBe(false)
    expect(getSource(res.successor!.id)).toMatchObject({ status: "ready", published: true })
  })

  it("keeps the predecessor when the successor is not ready", async () => {
    const pred = readySource({ published: true })
    m.report = { ok: false, blockers: [{ code: "vm_locked", vm: "x", message: "x is locked." }], warnings: [] }
    m.status = "degraded"
    const res = await runSourceAction(admin, pred.id, "rebuild")
    await runJobs()
    expect(getJob(res.jobId!)).toMatchObject({ status: "failed", errorCode: "source_incompatible" })
    expect(getSource(res.successor!.id)!.status).toBe("error")
    expect(getSource(pred.id)).toMatchObject({ retiredAt: null, published: true })
  })

  it("returns no successor for a GOAD source", async () => {
    const pred = readySource({ kind: "goad", blueprintId: null, goadLab: "GOAD-Mini", matchKey: "goad:GOAD-Mini|" })
    const res = await runSourceAction(admin, pred.id, "rebuild")
    expect(res.successor).toBeUndefined()
    expect(listJobs({})).toHaveLength(0)
  })
})

describe("actions", () => {
  it("stop powers off and re-checks; start needs a stopped source", async () => {
    const s = readySource()
    m.status = "stopped"
    m.vmStatus = "stopped"
    const res = await runSourceAction(admin, s.id, "stop")
    expect(m.calls).toContain("power:false")
    expect(res.source.status).toBe("stopped")
    await expect(runSourceAction(admin, readySource().id, "start")).rejects.toMatchObject({ code: "source_not_ready" })
  })
})

describe("getAvailability", () => {
  it("hides an unpublished source from a non-admin and shows it to an admin", async () => {
    readySource()
    m.blueprints = ["bp-1"]
    const forBob = await getAvailability(bob, { kind: "blueprint", blueprintId: "bp-1" })
    expect(forBob).toEqual({ pluginReady: true, source: null, reason: null, otherExtensionSets: [] })
    const forAdmin = await getAvailability(admin, { kind: "blueprint", blueprintId: "bp-1" })
    expect(forAdmin.source).toMatchObject({ kind: "blueprint", vmCount: 2, stale: false })
  })

  it("offers a published ready source and flags a changed blueprint as stale", async () => {
    const s = readySource({ published: true })
    m.blueprintYaml = "blueprint yaml v2"
    const out = await getAvailability(bob, { kind: "blueprint", blueprintId: "bp-1" })
    expect(out.source).toEqual({
      id: s.id, kind: "blueprint", label: "bp-1", goadLab: null, goadExtensions: [], vmCount: 2, ramMb: 6144, readyAt: 10, stale: true,
    })
    expect(JSON.stringify(out)).not.toContain(s.rangeId)
  })

  it("answers nothing for a blueprint the caller cannot see", async () => {
    readySource({ published: true })
    m.blueprints = []
    expect((await getAvailability(bob, { kind: "blueprint", blueprintId: "bp-1" })).source).toBeNull()
  })

  it("gives a reason for a stopped source and for an unready plugin", async () => {
    const s = readySource({ published: true })
    updateSource(s.id, { status: "stopped" })
    expect((await getAvailability(bob, { kind: "blueprint", blueprintId: "bp-1" })).reason).toBe("The Hot Clone for this selection is stopped.")
    updateSource(s.id, { status: "ready" })
    m.plugin = { ready: false, version: "0.1.0" }
    const out = await getAvailability(bob, { kind: "blueprint", blueprintId: "bp-1" })
    expect(out).toMatchObject({ pluginReady: false, source: null, reason: "Hot Clone is not available on the Ludus host right now." })
  })

  it("lists other published extension sets for the same GOAD lab", async () => {
    readySource({ kind: "goad", blueprintId: null, goadLab: "GOAD", goadExtensions: ["elk"], matchKey: "goad:GOAD|elk", published: true })
    readySource({ kind: "goad", blueprintId: null, goadLab: "GOAD", goadExtensions: ["wsus"], matchKey: "goad:GOAD|wsus" })
    readySource({ kind: "goad", blueprintId: null, goadLab: "GOAD", goadExtensions: [], matchKey: "goad:GOAD|", published: true })
    const forBob = await getAvailability(bob, { kind: "goad", lab: "GOAD", extensions: ["adcs"] })
    expect(forBob.source).toBeNull()
    expect(forBob.otherExtensionSets).toEqual(expect.arrayContaining([["elk"], []]))
    expect(forBob.otherExtensionSets).toHaveLength(2)
    const forAdmin = await getAvailability(admin, { kind: "goad", lab: "GOAD", extensions: ["adcs"] })
    expect(forAdmin.otherExtensionSets).toHaveLength(3)
    const match = await getAvailability(bob, { kind: "goad", lab: "GOAD", extensions: ["elk"] })
    expect(match.source).toMatchObject({ goadLab: "GOAD", goadExtensions: ["elk"] })
    m.goadConfigured = false
    expect((await getAvailability(bob, { kind: "goad", lab: "GOAD", extensions: ["elk"] })).source).toBeNull()
  })

  it("treats an impersonating admin as a non-admin in getAvailability (hides unpublished sources and checks impersonated blueprints)", async () => {
    const impersonatingAdmin: HotcloneCaller = {
      actorUsername: "admin",
      ownerUsername: "bob",
      apiKey: "bob-test-key",
      isAdmin: true,
      impersonating: true,
      linuxUser: "bob",
    }
    readySource({ published: false })
    readySource({ kind: "goad", blueprintId: null, goadLab: "GOAD", goadExtensions: ["wsus"], matchKey: "goad:GOAD|wsus", published: false })
    m.blueprints = ["bp-1"]

    const bpUnpub = await getAvailability(impersonatingAdmin, { kind: "blueprint", blueprintId: "bp-1" })
    expect(bpUnpub).toEqual({ pluginReady: true, source: null, reason: null, otherExtensionSets: [] })

    const goadUnpub = await getAvailability(impersonatingAdmin, { kind: "goad", lab: "GOAD", extensions: ["adcs"] })
    expect(goadUnpub.otherExtensionSets).toEqual([])

    readySource({ published: true })
    m.blueprints = []
    const bpNoAccess = await getAvailability(impersonatingAdmin, { kind: "blueprint", blueprintId: "bp-1" })
    expect(bpNoAccess.source).toBeNull()
  })
})

describe("getReadyCatalog", () => {
  it("hides unpublished sources and skips GOAD reconciliation when an admin is impersonating", async () => {
    const impersonatingAdmin: HotcloneCaller = {
      actorUsername: "admin",
      ownerUsername: "bob",
      apiKey: "bob-test-key",
      isAdmin: true,
      impersonating: true,
      linuxUser: "bob",
    }
    const pub = readySource({ published: true, blueprintId: "bp-1", matchKey: "blueprint:bp-1" })
    readySource({ published: false, blueprintId: "bp-2", matchKey: "blueprint:bp-2" })
    const verifyingGoad = insertSource({
      kind: "goad",
      goadLab: "GOAD-Mini",
      goadExtensions: [],
      matchKey: "goad:GOAD-Mini|",
      label: "GOAD-Mini",
      rangeId: "HCGM0099",
      goadInstanceId: "inst-99",
      ownerUsername: "hotclone",
      status: "verifying",
    })
    // If reconcileGoadSource ran with the impersonated user's key, Ludus would 404 and mark it error.
    m.rangeMissing = true
    m.blueprints = ["bp-1"]

    const impCatalog = await getReadyCatalog(impersonatingAdmin)
    expect(impCatalog.items.map((i) => i.id)).toEqual([pub.id])
    expect(getSource(verifyingGoad.id)?.status).toBe("verifying")
    expect(m.calls).not.toContain(`facts:${verifyingGoad.rangeId}`)

    // A non-impersonating admin sees unpublished sources and reconciles verifying GOAD sources.
    m.rangeMissing = false
    const directCatalog = await getReadyCatalog(admin)
    expect(directCatalog.items.map((i) => i.id)).toContain(verifyingGoad.id)
    expect(directCatalog.items.length).toBe(3)
    expect(getSource(verifyingGoad.id)?.status).toBe("ready")
  })
})
