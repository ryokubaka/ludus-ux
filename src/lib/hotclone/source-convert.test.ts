import { mkdtempSync, rmSync } from "fs"
import os from "os"
import path from "path"
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest"
import type { HotcloneHostFacts, HotclonePluginStatus, HotcloneSourceConvertPayload } from "@/lib/hotclone/types"

const m = vi.hoisted(() => ({
  plugin: {
    installed: true,
    version: "0.2.0",
    parts: { cli: true, helper: true, module: true, registered: true, moduleLoads: true, api: true },
    needsRepair: false,
    busy: false,
    source: { repo: null, tag: "v0.2.0", commit: null },
    host: {
      ok: true,
      node: "pve1",
      proxmoxVersion: "9.0",
      qemuVersion: "11.0",
      instantAvailable: true,
      storage: [{ name: "local", type: "dir", path: "/var/lib/vz", active: true, snapshotCapable: true, supported: true }],
      warnings: [],
    },
    ready: true,
    problem: null,
    luxHostVersion: 19,
    checkedAt: 1,
  } as HotclonePluginStatus,
  adminData: { ranges: [] as Record<string, unknown>[], users: [] as Record<string, unknown>[], ownership: {} as Record<string, string>, ts: 1 },
  goadInstances: [] as Record<string, unknown>[],
  blueprintYaml: "",
  rangeConfigYaml: "",
  rangeState: "SUCCESS",
  testingEnabled: false,
  rangeNumber: 12,
  targetRangeNumber: 44,
  facts: null as HotcloneHostFacts | null,
  probeBridgeVmbr: true,
  probeHasRouter: true,
  settleResult: "SUCCESS" as "SUCCESS" | "ERROR" | "ABORTED" | "TIMEOUT",
  settleSequence: null as Array<"SUCCESS" | "ERROR" | "ABORTED" | "TIMEOUT"> | null,
  routerReady: true,
  missingRoles: [] as Array<{ kind: "role" | "collection"; name: string }>,
  installRoleFail: false,
  logTail: { lines: [] as string[], summary: null as string | null },
  cloneFail: false,
  readdressFail: false,
  guestIpsAfterReaddress: ["10.44.10.10"],
  rangeDescription: "",
  targetExists: false,
  hostRunning: false,
  calls: [] as string[],
}))

const BP_YAML = `ludus:
  - vm_name: "{{ range_id }}-dc01"
    hostname: dc01
    template: win2022-server-x64-template
    vlan: 10
    ip_last_octet: 10
    ram_gb: 4
    domain:
      fqdn: lab.local
      role: primary-dc
  - vm_name: "{{ range_id }}-kali"
    hostname: kali
    template: kali-x64-desktop-template
    vlan: 10
    ip_last_octet: 20
    ram_gb: 2
    linux: true
`

function makeFacts(rangeId: string, rangeNumber = 12): HotcloneHostFacts {
  return {
    node: "pve1",
    rangeId,
    pool: rangeId,
    vms: [
      {
        vmid: 200,
        name: `${rangeId}-router-debian11-x64`,
        status: "running",
        template: false,
        lock: null,
        ostype: "l26",
        agentEnabled: true,
        memoryMb: 512,
        description: "",
        nics: [{ index: 0, model: "virtio", bridge: `vmbr${1000 + rangeNumber}`, tag: null, mac: "BC:24:11:00:00:01", extraOptions: [] }],
        disks: [{ key: "scsi0", volume: "local:200/vm-200-disk-0.qcow2", storage: "local", format: "qcow2", cdrom: false, sizeBytes: 1e9, backingDepth: 0 }],
        snapshots: [],
      },
      {
        vmid: 201,
        name: `${rangeId}-dc01`,
        status: "running",
        template: false,
        lock: null,
        ostype: "win10",
        agentEnabled: true,
        memoryMb: 4096,
        description: `${rangeId}-dc01`,
        nics: [{ index: 0, model: "virtio", bridge: `vmbr${1000 + rangeNumber}`, tag: 10, mac: "BC:24:11:00:00:02", extraOptions: [] }],
        disks: [{ key: "scsi0", volume: "local:201/vm-201-disk-0.qcow2", storage: "local", format: "qcow2", cdrom: false, sizeBytes: 2e10, backingDepth: 0 }],
        snapshots: [],
      },
      {
        vmid: 202,
        name: `${rangeId}-kali`,
        status: "stopped",
        template: false,
        lock: null,
        ostype: "l26",
        agentEnabled: true,
        memoryMb: 2048,
        description: `${rangeId}-kali`,
        nics: [{ index: 0, model: "virtio", bridge: `vmbr${1000 + rangeNumber}`, tag: 10, mac: "BC:24:11:00:00:03", extraOptions: [] }],
        disks: [{ key: "scsi0", volume: "local:202/vm-202-disk-0.qcow2", storage: "local", format: "qcow2", cdrom: false, sizeBytes: 1e10, backingDepth: 0 }],
        snapshots: [],
      },
    ],
    storage: [{ name: "local", type: "dir", path: "/var/lib/vz", active: true, snapshotCapable: true, supported: true }],
    memAvailableMb: 64000,
    collectedAt: 1,
  }
}

vi.mock("@/lib/admin/admin-data", () => ({
  getAdminData: vi.fn(async () => m.adminData),
}))
vi.mock("@/lib/core/pocketbase-client", () => ({
  fetchPbRangeStatus: vi.fn(async () => ({ testingEnabled: m.testingEnabled })),
}))
vi.mock("@/lib/hotclone/plugin-service", () => ({
  getPluginStatus: vi.fn(async () => m.plugin),
}))
vi.mock("@/lib/hotclone/access", () => ({
  callerCanUseBlueprint: vi.fn(async () => true),
}))
vi.mock("@/lib/hotclone/hotclone-operator", () => ({
  HOTCLONE_USERNAME: "hotclone",
  ensureHotcloneOperator: vi.fn(async () => ({ userId: "HCUSER", linuxUser: "hotclone", apiKey: "hc-key-123456" })),
}))
vi.mock("@/lib/ludus/ludus-client", () => ({
  ludusRequest: vi.fn(async (p: string) => {
    if (p.endsWith("/config")) return { status: 200, data: { result: m.blueprintYaml } }
    return { status: 404, error: "nope" }
  }),
}))
vi.mock("@/lib/goad/goad-ssh", () => ({
  isGoadConfigured: () => true,
  listGoadInstances: vi.fn(async () => m.goadInstances),
  invalidateGoadInstanceCache: vi.fn(),
  readGoadDomainSources: vi.fn(async () => ({ hosts: [], domains: [], joins: [], vms: [], plays: [], inventory: [], groups: [] })),
}))
vi.mock("@/lib/hotclone/ludus-range", () => ({
  createRangeForOwner: vi.fn(async (args: { rangeId: string; adminApiKey?: string; description?: string }) => {
    m.targetExists = true
    m.rangeDescription = args.description ?? ""
    m.calls.push(`createRange:${args.rangeId}`)
    if (args.adminApiKey) m.calls.push(`assignKey:${args.adminApiKey}`)
    return { userId: "HCUSER", rangeNumber: m.targetRangeNumber }
  }),
  getRange: vi.fn(async (_k: string, rangeId: string) => ({
    rangeID: rangeId,
    rangeNumber: rangeId === "ALICE" ? m.rangeNumber : m.targetRangeNumber,
    ...(rangeId === "ALICE" ? {} : { description: m.rangeDescription }),
    rangeState: m.rangeState,
    testingEnabled: m.testingEnabled,
    VMs: [],
  })),
  getRangeConfigYaml: vi.fn(async () => m.rangeConfigYaml),
  putRangeConfigYaml: vi.fn(async (_k: string, rangeId: string, yamlText?: string) => {
    m.calls.push(`putConfig:${rangeId}`)
    if (yamlText) m.rangeConfigYaml = yamlText
  }),
  deployRange: vi.fn(async (_k: string, rangeId: string, tags: string | null) => {
    m.calls.push(`deploy:${rangeId}:${tags}`)
    return { requestedAt: 1000 }
  }),
  waitRangeSettled: vi.fn(async () => {
    if (m.settleSequence && m.settleSequence.length > 0) return m.settleSequence.shift()!
    return m.settleResult
  }),
  readRangeLogsTail: vi.fn(async (_k: string, rangeId: string) => {
    m.calls.push(`readLogs:${rangeId}`)
    return m.logTail
  }),
  deleteRangeAndWait: vi.fn(async (_k: string, rangeId: string, opts: { confirm: (range: unknown) => Promise<void> }) => {
    await opts.confirm({ rangeNumber: m.targetRangeNumber, description: m.rangeDescription })
    m.calls.push(`deleteRange:${rangeId}`)
  }),
  rangeExists: vi.fn(async () => m.targetExists),
  isLudusNotFound: () => false,
}))
vi.mock("@/lib/hotclone/host-ops", () => ({
  hostOps: {
    facts: vi.fn(async (rangeId: string) => m.facts ?? makeFacts(rangeId, m.rangeNumber)),
    targetProbe: vi.fn(async (rangeId: string) => ({
      poolExists: true,
      poolVms: m.probeHasRouter ? [{ name: `${rangeId}-router-debian11-x64`, vmid: 300 }] : [],
      bridgeVmbr: m.probeBridgeVmbr,
      bridgeSdn: false,
      memAvailableMb: 64000,
      node: "pve1",
      poolRead: "ok",
      otherMembers: 0,
    })),
    sourceCloneStart: vi.fn(async (_uuid: string, src: string, tgt: string) => {
      m.calls.push(`sourceCloneStart:${src}->${tgt}`)
      return { vmids: [301, 302] }
    }),
    cloneStatus: vi.fn(async () => {
      if (m.hostRunning) return { state: "running" as const, rc: null, bytes: 0, chunk: "" }
      const chunk = JSON.stringify(
        [
          { source_vmid: 201, target_vmid: 301, name: "HCBP1234-dc01", ok: !m.cloneFail, elapsed_ms: 1000, error: m.cloneFail ? "disk full" : null },
          { source_vmid: 202, target_vmid: 302, name: "HCBP1234-kali", ok: !m.cloneFail, elapsed_ms: 1000, error: null },
        ],
        null,
        2,
      )
      return {
        state: "done" as const,
        rc: m.cloneFail ? 1 : 0,
        bytes: Buffer.byteLength(chunk, "utf8"),
        chunk,
      }
    }),
    sourceGuestExec: vi.fn(async (_uuid: string, _tgt: string, vmid: number, shell: string) => {
      m.calls.push(`sourceGuestExec:${vmid}:${shell}`)
      if (m.readdressFail) return { exitCode: 1, output: "failed" }
      return { exitCode: 0, output: "LUX_HOTCLONE_READDRESS_OK\nLUX_HOTCLONE_CLEANUP_OK\n" }
    }),
    sourceGuestAddresses: vi.fn(async (_uuid: string, _tgt: string, vmids: number[]) =>
      vmids.map((vmid) => ({ vmid, agentOk: true, ips: m.guestIpsAfterReaddress })),
    ),
    jobCleanup: vi.fn(async (_uuid: string, tgt: string) => {
      m.calls.push(`jobCleanup:${tgt}`)
      return { removed: [301, 302], kept: [] }
    }),
    sourceCleanup: vi.fn(async (_uuid: string, tgt: string, vmids: number[]) => {
      m.calls.push(`sourceCleanup:${tgt}:${vmids.join(",")}`)
    }),
    sourceFinalize: vi.fn(async (_uuid: string, tgt: string) => {
      m.calls.push(`sourceFinalize:${tgt}`)
    }),
    setOnboot: vi.fn(async (vmids: number[]) => {
      m.calls.push(`setOnboot:${vmids.join(",")}`)
    }),
    goadCloneWorkspace: vi.fn(async (args: { srcInstance: string; dstInstance: string; dstUser: string }) => {
      m.calls.push(`goadCloneWorkspace:${args.srcInstance}->${args.dstInstance}:${args.dstUser}`)
    }),
    goadRemoveWorkspace: vi.fn(async (_p: string, inst: string) => {
      m.calls.push(`goadRemoveWorkspace:${inst}`)
    }),
    ensureStorageAcl: vi.fn(async (user: string, storage?: string) => {
      m.calls.push(`ensureStorageAcl:${user}:${storage ?? ""}`)
      return { status: "ok" as const, checked: storage ? [storage] : ["ludus"], granted: storage ? [storage] : [] }
    }),
  },
}))
vi.mock("@/lib/ludus/ludus-router-template-assert", () => ({
  assertRouterTemplateReady: vi.fn(async () =>
    m.routerReady
      ? { ok: true, template: "debian-12-x64-server-template" }
      : { ok: false, template: "debian-12-x64-server-template", reason: "not_built", error: "Router template not built." },
  ),
}))
vi.mock("@/lib/ludus/ludus-platform-ansible-requirements", () => ({
  ensureLudusPlatformAnsibleRequirements: vi.fn(async () => ({ ok: true })),
}))
vi.mock("@/lib/ansible/ansible-requirements-server", () => ({
  findMissingAnsibleRequirementsServer: vi.fn(async () => m.missingRoles),
  installMissingAnsibleRequirementsServer: vi.fn(async (_k: string, items: Array<{ name: string }>) => {
    m.calls.push(`installAnsible:${items.map((i) => i.name).join(",")}`)
    if (m.installRoleFail) {
      return { ok: false, installed: [], failed: items.map((i) => ({ name: i.name, error: "not found on galaxy" })) }
    }
    return { ok: true, installed: items.map((i) => i.name), failed: [] }
  }),
}))
vi.mock("@/lib/range/range-deploy-host-patches", () => ({ ensureRangeDeployHostPatches: vi.fn(async () => ({})) }))
vi.mock("@/lib/goad/goad-ludus-reconcile", () => ({ reconcilePbAfterFollowOnLudusDeploy: vi.fn(async () => {}) }))
vi.mock("@/lib/range/range-ownership-store", () => ({
  setOwnership: vi.fn(),
  removeOwnership: vi.fn((r: string) => {
    m.calls.push(`removeOwnership:${r}`)
  }),
}))

const prevData = process.env.DATA_DIR
const dirs: string[] = []
process.env.APP_SECRET = "test-secret-for-source-convert-tests"

import { resetDbForTests } from "@/lib/core/db"
import { getJob, getJobInternal, getSource, insertClone, insertJob, insertSource, updateSource } from "@/lib/hotclone/store"
import {
  listConversionCandidates,
  preflightSourceConversion,
  runSourceConvertJob,
  sourceConvertTiming,
  startSourceConversion,
} from "@/lib/hotclone/source-convert"

const adminCaller = {
  actorUsername: "admin",
  ownerUsername: "admin",
  linuxUser: "admin",
  apiKey: "admin-key-123456",
  isAdmin: true,
  impersonating: false,
}

afterAll(() => {
  resetDbForTests()
  if (prevData === undefined) delete process.env.DATA_DIR
  else process.env.DATA_DIR = prevData
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
})

beforeEach(() => {
  resetDbForTests()
  const dir = mkdtempSync(path.join(os.tmpdir(), "lux-hc-convert-"))
  dirs.push(dir)
  process.env.DATA_DIR = dir
  vi.clearAllMocks()
  m.calls = []
  m.rangeDescription = ""
  m.targetExists = false
  m.hostRunning = false
  m.blueprintYaml = BP_YAML
  m.rangeConfigYaml = BP_YAML.replace(/\{\{\s*range_id\s*\}\}/g, "ALICE")
  m.rangeState = "SUCCESS"
  m.testingEnabled = false
  m.rangeNumber = 12
  m.targetRangeNumber = 44
  m.facts = makeFacts("ALICE", 12)
  m.probeBridgeVmbr = true
  m.probeHasRouter = true
  m.settleResult = "SUCCESS"
  m.settleSequence = null
  m.routerReady = true
  m.missingRoles = []
  m.installRoleFail = false
  m.logTail = { lines: [], summary: null }
  m.cloneFail = false
  m.readdressFail = false
  m.guestIpsAfterReaddress = ["10.44.10.10"]
  m.goadInstances = []
  sourceConvertTiming.hostJobPollMs = 1
  sourceConvertTiming.readdressRetryMs = 1
  sourceConvertTiming.gateRetryMs = 1
  sourceConvertTiming.guestAgentSettleMs = 1
  sourceConvertTiming.cleanupRetryMs = 1
  sourceConvertTiming.probeRetryMs = 1
  sourceConvertTiming.deployRetryDelayMs = 1
})

describe("listConversionCandidates", () => {
  it("lists ranges across all users, allows default ranges and prior Hot Clones, and reports clear ineligibility reasons", async () => {
    const existingSrc = insertSource({
      kind: "blueprint",
      blueprintId: "bp-1",
      matchKey: "bp:bp-1",
      label: "Existing source",
      rangeId: "HCBP0001",
      ownerUsername: "hotclone",
      status: "ready",
    })
    insertClone({
      sourceId: existingSrc.id,
      jobId: "hcj_1",
      targetRangeId: "BOB-CLONE",
      targetRangeNumber: 15,
      targetVmids: [800001],
      ownerUsername: "bob",
    })
    m.goadInstances = [
      {
        instanceId: "abc123-goad-mini",
        lab: "GOAD-Mini",
        provider: "ludus",
        provisioner: "ansible",
        ipRange: "10.18.10",
        status: "running",
        isDefault: false,
        extensions: ["elk"],
        ludusRangeId: "CAROL-GOAD",
      },
    ]
    m.adminData = {
      users: [
        { userID: "ALICE", name: "Alice", proxmoxUsername: "alice" },
        { userID: "BOB", name: "Bob", proxmoxUsername: "bob" },
        { userID: "CAROL", name: "Carol", proxmoxUsername: "carol" },
      ],
      ownership: {
        ALICE: "ALICE",
        "BOB-CLONE": "BOB",
        "BOB-TEST": "BOB",
        "CAROL-GOAD": "CAROL",
        HCBP0001: "hotclone",
      },
      ranges: [
        { rangeID: "HCBP0001", rangeNumber: 10, rangeState: "SUCCESS", testingEnabled: false, VMs: [{ name: "HCBP0001-dc01", poweredOn: true }] },
        { rangeID: "ALICE", rangeNumber: 12, rangeState: "SUCCESS", testingEnabled: false, vms: [{ vmName: "ALICE-dc01", powerState: "running" }, { vmName: "ALICE-router-debian11-x64", poweredOn: true }] },
        { rangeID: "BOB-CLONE", rangeNumber: 15, rangeState: "SUCCESS", testingEnabled: false, VMs: [{ name: "BOB-CLONE-dc01", poweredOn: true }] },
        { rangeID: "BOB-TEST", rangeNumber: 16, rangeState: "ERROR", testingEnabled: true, VMs: [] },
        { rangeID: "CAROL-GOAD", rangeNumber: 18, rangeState: "SUCCESS", testingEnabled: false, VMs: [{ name: "CAROL-GOAD-dc01", poweredOn: true }] },
      ],
      ts: 1,
    }

    const bpList = await listConversionCandidates(adminCaller, { kind: "blueprint" })
    const existingSource = bpList.candidates.find((c) => c.rangeId === "HCBP0001")
    expect(existingSource).toMatchObject({ eligible: false })
    expect(existingSource?.reasons.join(" ")).toContain("already a Hot Clone source")
    const alice = bpList.candidates.find((c) => c.rangeId === "ALICE")!
    expect(alice).toMatchObject({ vmCount: 1, runningVmCount: 1, eligible: true, isDefaultRange: true, isPriorHotclone: false, ownerUsername: "alice" })
    const bobClone = bpList.candidates.find((c) => c.rangeId === "BOB-CLONE")!
    expect(bobClone).toMatchObject({ eligible: true, isDefaultRange: false, isPriorHotclone: true, ownerUsername: "bob" })
    const bobTest = bpList.candidates.find((c) => c.rangeId === "BOB-TEST")!
    expect(bobTest.eligible).toBe(false)
    expect(bobTest.reasons.join(" ")).toContain("Testing mode is enabled")
    const carolGoad = bpList.candidates.find((c) => c.rangeId === "CAROL-GOAD")!
    expect(carolGoad.eligible).toBe(false)
    expect(carolGoad.reasons.join(" ")).toContain("GOAD range")

    const goadList = await listConversionCandidates(adminCaller, { kind: "goad" })
    expect(goadList.candidates.find((c) => c.rangeId === "CAROL-GOAD")).toMatchObject({
      eligible: true,
      detectedKind: "goad",
      goadLab: "GOAD-Mini",
      goadExtensions: ["elk"],
    })
    expect(goadList.candidates.find((c) => c.rangeId === "ALICE")?.eligible).toBe(false)

    // Unified "all" mode (From Existing Range) includes both Blueprint and GOAD ranges with detectedKind.
    const allList = await listConversionCandidates(adminCaller, { kind: "all" })
    expect(allList.candidates.find((c) => c.rangeId === "ALICE")).toMatchObject({
      eligible: true,
      detectedKind: "blueprint",
    })
    expect(allList.candidates.find((c) => c.rangeId === "CAROL-GOAD")).toMatchObject({
      eligible: true,
      detectedKind: "goad",
      goadLab: "GOAD-Mini",
    })
    expect(allList.candidates.find((c) => c.rangeId === "BOB-TEST")?.eligible).toBe(false)
  })
})

describe("preflightSourceConversion & startSourceConversion", () => {
  it("allows converting a standalone Ludus range without requiring a matching Blueprint", async () => {
    m.rangeConfigYaml = `ludus:\n  - vm_name: "ALICE-dc01"\n    hostname: dc01\n    template: win2022-server-x64-template\n    vlan: 10\n    ip_last_octet: 10\n  - vm_name: "ALICE-kali"\n    hostname: kali\n    template: kali-x64-desktop-template\n    vlan: 10\n    ip_last_octet: 20\n    linux: true\n`
    const pre = await preflightSourceConversion(adminCaller, { kind: "blueprint", rangeId: "ALICE" })
    expect(pre.eligible).toBe(true)
    expect(pre.blockers).toEqual([])

    const created = await startSourceConversion(adminCaller, {
      kind: "blueprint",
      rangeId: "ALICE",
      label: "Custom Lab",
      publish: true,
      replacesSourceId: null,
      generation: 1,
    })
    expect(created.source.blueprintId).toBeNull()
    expect(created.source.matchKey).toBe(`range:${created.source.rangeId}`)
    expect(created.source.ownerUsername).toBe("hotclone")
    expect(getJobInternal(created.jobId!)!.assignApiKey).toBe(adminCaller.apiKey)
  })

  it("refuses conversion when the range is already a Hot Clone source", async () => {
    insertSource({
      kind: "blueprint",
      blueprintId: null,
      matchKey: "range:ALICE",
      label: "Already converted",
      rangeId: "ALICE",
      ownerUsername: "hotclone",
      status: "ready",
    })
    const pre = await preflightSourceConversion(adminCaller, { kind: "blueprint", rangeId: "ALICE" })
    expect(pre.eligible).toBe(false)
    expect(pre.blockers.map((b) => b.code)).toContain("already_source")
    expect(pre.blockers.map((b) => b.message).join(" ")).toContain("already a Hot Clone source")
  })

  it("allows conversion when original range VMs still have snapshots", async () => {
    m.rangeConfigYaml = `ludus:\n  - vm_name: "ALICE-dc01"\n    hostname: dc01\n    template: win2022-server-x64-template\n    vlan: 10\n    ip_last_octet: 10\n  - vm_name: "ALICE-kali"\n    hostname: kali\n    template: kali-x64-desktop-template\n    vlan: 10\n    ip_last_octet: 20\n    linux: true\n`
    m.facts = makeFacts("ALICE", 12)
    m.facts.vms = m.facts.vms.map((vm) => (vm.name.endsWith("-dc01") ? { ...vm, snapshots: ["testing"] } : vm))
    const pre = await preflightSourceConversion(adminCaller, { kind: "blueprint", rangeId: "ALICE" })
    expect(pre.eligible).toBe(true)
    expect(pre.blockers.map((b) => b.code)).not.toContain("snapshots_present")
  })

  it("still enforces blueprint match when an explicit blueprintId is supplied", async () => {
    m.rangeConfigYaml = `ludus:\n  - vm_name: "ALICE-handbuilt"\n    hostname: handbuilt\n    template: debian-12-x64-server-template\n    vlan: 10\n    ip_last_octet: 50\n`
    const pre = await preflightSourceConversion(adminCaller, { kind: "blueprint", rangeId: "ALICE", blueprintId: "bp-1" })
    expect(pre.eligible).toBe(false)
    expect(pre.blockers.map((b) => b.code)).toContain("blueprint_mismatch")

    await expect(
      startSourceConversion(adminCaller, {
        kind: "blueprint",
        rangeId: "ALICE",
        blueprintId: "bp-1",
        label: "Test",
        publish: true,
        replacesSourceId: null,
        generation: 1,
      }),
    ).rejects.toMatchObject({ code: "source_incompatible" })
  })
})

describe("runSourceConvertJob & rollbackSourceConvert", () => {
  function makeCtx(jobId: string) {
    const internal = getJobInternal(jobId)!
    const logs: string[] = []
    return {
      logs,
      ctx: {
        job: internal,
        log: (line: string) => { logs.push(line) },
        step: async <S extends string>(_name: S, _idx: number, _total: number, fn: () => Promise<void>) => { await fn() },
        cancelled: () => false,
        apiKey: () => internal.apiKey ?? "hc-key-123456",
        assignApiKey: () => internal.assignApiKey ?? "admin-key-123456",
      },
    }
  }

  it("runs all 9 steps for a GOAD range conversion: full clone, readdress, Ludus network, Windows cleanup, GOAD workspace, onboot, readiness, finalize", async () => {
    const source = insertSource({
      kind: "goad",
      goadLab: "GOAD-Mini",
      goadExtensions: ["elk"],
      matchKey: "goad:GOAD-Mini|elk",
      label: "GOAD-Mini + elk",
      rangeId: "HCGM1234",
      ownerUsername: "hotclone",
      status: "deploying",
    })
    const payload: HotcloneSourceConvertPayload = {
      kind: "goad",
      sourceRangeId: "ALICE",
      sourceRangeNumber: 12,
      targetRangeId: "HCGM1234",
      sourceConfigYaml: m.rangeConfigYaml,
      dnsPlan: [{ vmName: "ALICE-dc01", role: "dc", via: { kind: "self" } }],
      targetStorage: "local",
      operatorLinuxUser: "hotclone",
      blueprintId: null,
      goadLab: "GOAD-Mini",
      goadExtensions: ["elk"],
      sourceGoadInstanceId: "abc123-goad-mini",
      publish: true,
      replacesSourceId: null,
    }
    const job = insertJob({
      kind: "source_convert",
      sourceId: source.id,
      username: "hotclone",
      actorUsername: "admin",
      targetRangeId: "HCGM1234",
      payload,
      apiKey: "hc-key-123456",
      stepTotal: 9,
    })

    const { ctx } = makeCtx(job.id)
    await runSourceConvertJob(ctx, async (sid) => {
      updateSource(sid, { status: "ready", readyAt: Date.now() })
    })

    expect(m.calls).toContain("createRange:HCGM1234")
    expect(m.calls).toContain("assignKey:admin-key-123456")
    expect(m.calls).toContain("putConfig:HCGM1234")
    expect(m.calls).toContain("sourceCloneStart:ALICE->HCGM1234")
    expect(m.calls).toContain("sourceGuestExec:301:powershell")
    expect(m.calls).toContain("sourceGuestExec:302:sh")
    expect(m.calls).toContain("deploy:HCGM1234:network,assign-ip,dns-rewrites")
    expect(m.calls.some((c) => c.startsWith("goadCloneWorkspace:abc123-goad-mini->") && c.endsWith(":hotclone"))).toBe(true)
    expect(m.calls).toContain("setOnboot:301,302")
    expect(m.calls).toContain("sourceFinalize:HCGM1234")
    expect(m.calls).not.toContain("deleteRange:ALICE")
    expect(getSource(source.id)).toMatchObject({ status: "ready", published: true, ownerUsername: "hotclone" })
  })

  it("stops before cloning when testing mode is enabled after the conversion was queued", async () => {
    m.testingEnabled = true
    const source = insertSource({
      kind: "blueprint",
      blueprintId: "bp-1",
      matchKey: "bp:bp-1",
      label: "BP 1",
      rangeId: "HCBP9999",
      ownerUsername: "hotclone",
      status: "deploying",
    })
    const payload: HotcloneSourceConvertPayload = {
      kind: "blueprint",
      sourceRangeId: "ALICE",
      sourceRangeNumber: 12,
      targetRangeId: "HCBP9999",
      sourceConfigYaml: m.rangeConfigYaml,
      dnsPlan: [],
      targetStorage: "local",
      operatorLinuxUser: "hotclone",
      blueprintId: "bp-1",
      goadLab: null,
      goadExtensions: [],
      sourceGoadInstanceId: null,
      publish: false,
      replacesSourceId: null,
    }
    const job = insertJob({
      kind: "source_convert",
      sourceId: source.id,
      username: "hotclone",
      actorUsername: "admin",
      targetRangeId: "HCBP9999",
      payload,
      apiKey: "hc-key-123456",
      stepTotal: 9,
    })
    const { ctx } = makeCtx(job.id)
    await runSourceConvertJob(ctx, async () => {})
    expect(m.calls).not.toContain("sourceCloneStart:ALICE->HCBP9999")
    expect(getJob(job.id)?.error ?? "").toContain("Testing mode is on for this range")
  })

  it("rolls back partial VMs, seals handle, deletes the new HC* range on failure, and leaves the original range untouched", async () => {
    m.readdressFail = true
    const source = insertSource({
      kind: "blueprint",
      blueprintId: "bp-1",
      matchKey: "bp:bp-1",
      label: "BP 1",
      rangeId: "HCBP5678",
      ownerUsername: "hotclone",
      status: "deploying",
    })
    const payload: HotcloneSourceConvertPayload = {
      kind: "blueprint",
      sourceRangeId: "ALICE",
      sourceRangeNumber: 12,
      targetRangeId: "HCBP5678",
      sourceConfigYaml: m.rangeConfigYaml,
      dnsPlan: [],
      targetStorage: "local",
      operatorLinuxUser: "hotclone",
      blueprintId: "bp-1",
      goadLab: null,
      goadExtensions: [],
      sourceGoadInstanceId: null,
      publish: true,
      replacesSourceId: null,
    }
    const job = insertJob({
      kind: "source_convert",
      sourceId: source.id,
      username: "hotclone",
      actorUsername: "admin",
      targetRangeId: "HCBP5678",
      payload,
      apiKey: "hc-key-123456",
      stepTotal: 9,
    })

    const { ctx } = makeCtx(job.id)
    await runSourceConvertJob(ctx, async () => {})

    expect(m.calls).toContain("jobCleanup:HCBP5678")
    expect(m.calls).toContain("sourceFinalize:HCBP5678")
    expect(m.calls).toContain("deleteRange:HCBP5678")
    expect(m.calls).toContain("removeOwnership:HCBP5678")
    expect(m.calls).not.toContain("deleteRange:ALICE")
    expect(getJob(job.id)?.status).toBe("rolled_back")
    expect(getSource(source.id)?.status).toBe("error")
    // The ID is free again, so the failed source must not keep a claim on it.
    expect(getSource(source.id)?.rangeNumber).toBeNull()
    expect((getJobInternal(job.id)?.state as { rangeRemovedAt?: number }).rangeRemovedAt).toBeTypeOf("number")
  })

  it("blocks Ludus network deploy when a converted VM still holds a source-range IP (H9 gate)", async () => {
    m.guestIpsAfterReaddress = ["10.12.10.10"]
    const source = insertSource({
      kind: "blueprint",
      blueprintId: "bp-1",
      matchKey: "bp:bp-1",
      label: "BP 1",
      rangeId: "HCBP9999",
      ownerUsername: "hotclone",
      status: "deploying",
    })
    const payload: HotcloneSourceConvertPayload = {
      kind: "blueprint",
      sourceRangeId: "ALICE",
      sourceRangeNumber: 12,
      targetRangeId: "HCBP9999",
      sourceConfigYaml: m.rangeConfigYaml,
      dnsPlan: [],
      targetStorage: "local",
      operatorLinuxUser: "hotclone",
      blueprintId: "bp-1",
      goadLab: null,
      goadExtensions: [],
      sourceGoadInstanceId: null,
      publish: true,
      replacesSourceId: null,
    }
    const job = insertJob({
      kind: "source_convert",
      sourceId: source.id,
      username: "hotclone",
      actorUsername: "admin",
      targetRangeId: "HCBP9999",
      payload,
      apiKey: "hc-key-123456",
      stepTotal: 9,
    })

    const { ctx } = makeCtx(job.id)
    await runSourceConvertJob(ctx, async () => {})

    expect(m.calls.some((c) => c.startsWith("deploy:HCBP9999:"))).toBe(false)
    expect(m.calls).toContain("jobCleanup:HCBP9999")
    expect(m.calls).toContain("deleteRange:HCBP9999")
    expect(getJob(job.id)).toMatchObject({ status: "rolled_back", errorCode: "guest_readdress_failed" })
  })

  it("builds the router via tags=network in probe_target when the bridge exists but no router VM is in the pool, and captures Ludus logs before rollback on error", async () => {
    m.probeBridgeVmbr = true
    m.probeHasRouter = false
    m.settleResult = "ERROR"
    m.logTail = {
      lines: ["PLAY [Configure range network]", "fatal: [HCBP7777-router]: FAILED! => missing role"],
      summary: "fatal: [HCBP7777-router]: FAILED! => missing role",
    }
    const source = insertSource({
      kind: "blueprint",
      blueprintId: null,
      matchKey: "range:HCBP7777",
      label: "Custom",
      rangeId: "HCBP7777",
      ownerUsername: "hotclone",
      status: "deploying",
    })
    const payload: HotcloneSourceConvertPayload = {
      kind: "blueprint",
      sourceRangeId: "ALICE",
      sourceRangeNumber: 12,
      targetRangeId: "HCBP7777",
      sourceConfigYaml: m.rangeConfigYaml,
      dnsPlan: [],
      targetStorage: "local",
      operatorLinuxUser: "hotclone",
      blueprintId: null,
      goadLab: null,
      goadExtensions: [],
      sourceGoadInstanceId: null,
      publish: false,
      replacesSourceId: null,
    }
    const job = insertJob({
      kind: "source_convert",
      sourceId: source.id,
      username: "hotclone",
      actorUsername: "admin",
      targetRangeId: "HCBP7777",
      payload,
      apiKey: "hc-key-123456",
      stepTotal: 9,
    })

    const { ctx, logs } = makeCtx(job.id)
    await runSourceConvertJob(ctx, async () => {})

    // Failed fast in probe_target before cloning disks, and read Ludus logs BEFORE deleting the range.
    expect(m.calls).toContain("deploy:HCBP7777:network")
    expect(m.calls.some((c) => c.startsWith("sourceCloneStart:"))).toBe(false)
    expect(m.calls.indexOf("readLogs:HCBP7777")).toBeGreaterThan(-1)
    expect(m.calls.indexOf("readLogs:HCBP7777")).toBeLessThan(m.calls.indexOf("deleteRange:HCBP7777"))
    expect(logs.some((l) => l.includes("fatal: [HCBP7777-router]: FAILED! => missing role"))).toBe(true)
    expect(getJob(job.id)?.error).toContain("fatal: [HCBP7777-router]: FAILED! => missing role")
  })

  it("blocks upfront in preflight when host RAM is insufficient or router template is not built", async () => {
    m.facts = { ...makeFacts("ALICE", 12), memAvailableMb: 2048 }
    m.routerReady = false
    const res = await preflightSourceConversion(adminCaller, { kind: "blueprint", rangeId: "ALICE" })
    expect(res.eligible).toBe(false)
    expect(res.blockers.map((b) => b.code)).toContain("insufficient_memory")
    expect(res.blockers.map((b) => b.code)).toContain("router_template_missing")
  })

  it("auto-strips custom roles that cannot be installed on hotclone and retries Ludus deploy once to succeed", async () => {
    const configWithRole = `${BP_YAML.replace(/\{\{\s*range_id\s*\}\}/g, "ALICE")}    roles:\n      - private-custom-role\n`
    m.rangeConfigYaml = configWithRole
    m.missingRoles = [{ kind: "role", name: "private-custom-role" }]
    m.installRoleFail = true
    m.settleSequence = ["ERROR", "SUCCESS"]
    m.logTail = {
      lines: ["fatal: [HCBP8888-dc01]: UNREACHABLE! => temporary WinRM timeout"],
      summary: "fatal: [HCBP8888-dc01]: UNREACHABLE! => temporary WinRM timeout",
    }

    const source = insertSource({
      kind: "blueprint",
      blueprintId: null,
      matchKey: "range:HCBP8888",
      label: "Auto Recover",
      rangeId: "HCBP8888",
      ownerUsername: "hotclone",
      status: "deploying",
    })
    const payload: HotcloneSourceConvertPayload = {
      kind: "blueprint",
      sourceRangeId: "ALICE",
      sourceRangeNumber: 12,
      targetRangeId: "HCBP8888",
      sourceConfigYaml: configWithRole,
      dnsPlan: [],
      targetStorage: "local",
      operatorLinuxUser: "hotclone",
      blueprintId: null,
      goadLab: null,
      goadExtensions: [],
      sourceGoadInstanceId: null,
      publish: false,
      replacesSourceId: null,
    }
    const job = insertJob({
      kind: "source_convert",
      sourceId: source.id,
      username: "hotclone",
      actorUsername: "admin",
      targetRangeId: "HCBP8888",
      payload,
      apiKey: "hc-key-123456",
      stepTotal: 9,
    })

    const { ctx, logs } = makeCtx(job.id)
    await runSourceConvertJob(ctx, async (sid) => {
      updateSource(sid, { status: "ready" })
    })

    expect(getSource(source.id)?.status).toBe("ready")
    expect(getJob(job.id)?.error).toBeNull()
    expect(m.calls).toContain("installAnsible:private-custom-role")
    expect(m.calls.filter((c) => c === "deploy:HCBP8888:network,assign-ip,dns-rewrites")).toHaveLength(2)
    expect(m.rangeConfigYaml).not.toContain("private-custom-role")
    expect(logs.some((l) => l.includes("removed them from HCBP8888's range-config.yml"))).toBe(true)
    expect(logs.some((l) => l.includes("Auto-recovery:"))).toBe(true)
  })

  it("auto-fixes 403 Datastore.AllocateSpace on /storage/ludus and retries Ludus network build to succeed", async () => {
    m.probeBridgeVmbr = true
    m.probeHasRouter = false
    // First probe_target `tags=network` hits 403 Datastore.AllocateSpace; auto-fix grants ACL and retry succeeds;
    // then Step 6 `network,assign-ip,dns-rewrites` succeeds.
    m.settleSequence = ["ERROR", "SUCCESS", "SUCCESS"]
    m.logTail = {
      lines: [
        'fatal: [localhost]: FAILED! => {"changed": false, "msg": "Unable to clone vm HCBPIE0L-router-debian13-x64 from vmid 109=403 Forbidden: Permission check failed (/storage/ludus, Datastore.AllocateSpace)", "vmid": 109}',
      ],
      summary: 'fatal: [localhost]: FAILED! => {"msg": "403 Forbidden: Permission check failed (/storage/ludus, Datastore.AllocateSpace)"}',
    }

    const source = insertSource({
      kind: "blueprint",
      blueprintId: null,
      matchKey: "range:HCBPIE0L",
      label: "Storage ACL Recovery",
      rangeId: "HCBPIE0L",
      ownerUsername: "hotclone",
      status: "deploying",
    })
    const payload: HotcloneSourceConvertPayload = {
      kind: "blueprint",
      sourceRangeId: "ALICE",
      sourceRangeNumber: 12,
      targetRangeId: "HCBPIE0L",
      sourceConfigYaml: m.rangeConfigYaml,
      dnsPlan: [],
      targetStorage: "local-lvm",
      operatorLinuxUser: "hotclone",
      blueprintId: null,
      goadLab: null,
      goadExtensions: [],
      sourceGoadInstanceId: null,
      publish: false,
      replacesSourceId: null,
    }
    const job = insertJob({
      kind: "source_convert",
      sourceId: source.id,
      username: "hotclone",
      actorUsername: "admin",
      targetRangeId: "HCBPIE0L",
      payload,
      apiKey: "hc-key-123456",
      stepTotal: 9,
    })

    const { ctx, logs } = makeCtx(job.id)
    await runSourceConvertJob(ctx, async (sid) => {
      updateSource(sid, { status: "ready" })
    })

    expect(getSource(source.id)?.status).toBe("ready")
    expect(m.calls).toContain("ensureStorageAcl:hotclone:ludus")
    expect(m.calls.filter((c) => c === "deploy:HCBPIE0L:network")).toHaveLength(2)
    expect(logs.some((l) => l.includes("Proxmox denied Datastore.AllocateSpace on /storage/ludus"))).toBe(true)
  })

  it("uses assignApiKey (admin key) for assertOriginalRangeNotTesting when PocketBase status is unavailable", async () => {
    const { fetchPbRangeStatus } = await import("@/lib/core/pocketbase-client")
    const { getRange } = await import("@/lib/hotclone/ludus-range")
    vi.mocked(fetchPbRangeStatus).mockResolvedValue(null)

    const source = insertSource({
      kind: "blueprint",
      blueprintId: "bp-1",
      matchKey: "bp:bp-1",
      label: "BP 1",
      rangeId: "HCBP4321",
      ownerUsername: "hotclone",
      status: "deploying",
    })
    const payload: HotcloneSourceConvertPayload = {
      kind: "blueprint",
      sourceRangeId: "ALICE",
      sourceRangeNumber: 12,
      targetRangeId: "HCBP4321",
      sourceConfigYaml: m.rangeConfigYaml,
      dnsPlan: [],
      targetStorage: "local",
      operatorLinuxUser: "hotclone",
      blueprintId: "bp-1",
      goadLab: null,
      goadExtensions: [],
      sourceGoadInstanceId: null,
      publish: false,
      replacesSourceId: null,
    }
    const job = insertJob({
      kind: "source_convert",
      sourceId: source.id,
      username: "hotclone",
      actorUsername: "admin",
      targetRangeId: "HCBP4321",
      payload,
      apiKey: "hc-key-123456",
      assignApiKey: "admin-key-999999",
      stepTotal: 9,
    })

    const { ctx } = makeCtx(job.id)
    await runSourceConvertJob(ctx, async (sid) => {
      updateSource(sid, { status: "ready", readyAt: Date.now() })
    })

    const aliceCalls = vi.mocked(getRange).mock.calls.filter(([, rid]) => rid === "ALICE")
    expect(aliceCalls.length).toBeGreaterThanOrEqual(2)
    expect(aliceCalls.every(([key]) => key === "admin-key-999999")).toBe(true)
    vi.mocked(fetchPbRangeStatus).mockImplementation(async () => ({ testingEnabled: m.testingEnabled } as never))
  })

  it("cleans up unrecorded non-band VMIDs when Node restarts mid-clone before targetVmids were saved", async () => {
    const { saveJobState } = await import("@/lib/hotclone/store")
    const source = insertSource({
      kind: "blueprint",
      blueprintId: "bp-1",
      matchKey: "bp:bp-1",
      label: "BP 1",
      rangeId: "HCBP6543",
      ownerUsername: "hotclone",
      status: "deploying",
    })
    const payload: HotcloneSourceConvertPayload = {
      kind: "blueprint",
      sourceRangeId: "ALICE",
      sourceRangeNumber: 12,
      targetRangeId: "HCBP6543",
      sourceConfigYaml: m.rangeConfigYaml,
      dnsPlan: [],
      targetStorage: "local",
      operatorLinuxUser: "hotclone",
      blueprintId: "bp-1",
      goadLab: null,
      goadExtensions: [],
      sourceGoadInstanceId: null,
      publish: false,
      replacesSourceId: null,
    }
    const job = insertJob({
      kind: "source_convert",
      sourceId: source.id,
      username: "hotclone",
      actorUsername: "admin",
      targetRangeId: "HCBP6543",
      payload,
      apiKey: "hc-key-123456",
      assignApiKey: "admin-key-123456",
      stepTotal: 9,
    })
    saveJobState(job.id, () => ({
      createdRange: true,
      targetRangeNumber: 44,
      hostJobUuid: "11111111-2222-4333-8444-555555555555",
      hostLogOffset: 0,
      cloneDone: false,
      completedSteps: ["create_range", "set_config", "probe_target"],
    }))
    m.targetExists = true
    m.rangeDescription = `[lux-job:${job.id}]`

    const { ctx } = makeCtx(job.id)
    const done = new Set(["create_range", "set_config", "probe_target"])
    ctx.step = async <S extends string>(name: S, _idx: number, _total: number, fn: () => Promise<void>) => {
      if (done.has(name)) return
      await fn()
    }
    await runSourceConvertJob(ctx, async () => {})

    expect(m.calls.some((c) => c.startsWith("sourceCloneStart:"))).toBe(false)
    expect(m.calls).toContain("jobCleanup:HCBP6543")
    expect(m.calls).toContain("sourceFinalize:HCBP6543")
    expect(m.calls).toContain("deleteRange:HCBP6543")
    expect(getJob(job.id)).toMatchObject({ status: "rolled_back", errorCode: "clone_failed" })
  })

  it("deletes a half-created HC* range during rollback when createRangeStartedAt is set and Ludus already created it", async () => {
    const { saveJobState } = await import("@/lib/hotclone/store")
    const { rollbackSourceConvert } = await import("@/lib/hotclone/source-convert")
    const { HotcloneError } = await import("@/lib/hotclone/errors")

    const source = insertSource({
      kind: "blueprint",
      blueprintId: "bp-1",
      matchKey: "bp:bp-1",
      label: "BP 1",
      rangeId: "HCBPHALF",
      ownerUsername: "hotclone",
      status: "deploying",
    })
    const payload: HotcloneSourceConvertPayload = {
      kind: "blueprint",
      sourceRangeId: "ALICE",
      sourceRangeNumber: 12,
      targetRangeId: "HCBPHALF",
      sourceConfigYaml: m.rangeConfigYaml,
      dnsPlan: [],
      targetStorage: "local",
      operatorLinuxUser: "hotclone",
      blueprintId: "bp-1",
      goadLab: null,
      goadExtensions: [],
      sourceGoadInstanceId: null,
      publish: false,
      replacesSourceId: null,
    }
    const job = insertJob({
      kind: "source_convert",
      sourceId: source.id,
      username: "hotclone",
      actorUsername: "admin",
      targetRangeId: "HCBPHALF",
      payload,
      apiKey: "hc-key-123456",
      stepTotal: 9,
    })
    saveJobState(job.id, () => ({ createRangeStartedAt: 100 }))
    m.targetExists = true
    m.rangeDescription = `[lux-job:${job.id}]`

    const { ctx } = makeCtx(job.id)
    await rollbackSourceConvert(ctx, new HotcloneError("ludus_error", "assign failed"))
    expect(m.calls).toContain("deleteRange:HCBPHALF")
    expect(m.calls).toContain("removeOwnership:HCBPHALF")
    expect(getJob(job.id)?.status).toBe("rolled_back")

    // The same rollback while the host job never ends changes nothing.
    m.calls = []
    m.hostRunning = true
    saveJobState(job.id, () => ({
      createdRange: true, targetRangeNumber: 44, hostJobUuid: "11111111-2222-4333-8444-555555555555", targetVmids: [301, 302],
    }))
    const wait = sourceConvertTiming.hostWaitMaxMs
    sourceConvertTiming.hostWaitMaxMs = 5
    try {
      await rollbackSourceConvert(ctx, new HotcloneError("clone_failed", "boom"))
    } finally {
      sourceConvertTiming.hostWaitMaxMs = wait
    }
    expect(m.calls.filter((c) => /^(jobCleanup|sourceCleanup|sourceFinalize|deleteRange)/.test(c))).toEqual([])
    expect(getJob(job.id)?.status).toBe("rollback_failed")
    expect(getJob(job.id)?.error).toContain("range HCBPHALF")
  })
})
