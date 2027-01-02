import { mkdtempSync, rmSync } from "fs"
import os from "os"
import path from "path"
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest"
import { getDb, resetDbForTests } from "@/lib/core/db"
import { fakeCaldera } from "@/lib/exercise/fixtures/fake-caldera"
import { getLiveExerciseVm, isSlotConfirmedLive, refreshExercisePresence, resetExercisePresenceForTests } from "@/lib/exercise/range-presence"
import {
  DEPLOY_ABORTED_MESSAGE,
  cancelQueuedDeploy,
  forgetSlotConfig,
  isTestingRetryDue,
  provisionExerciseSlotRange,
  resetExerciseSlotToClean,
  startQueuedDeployIfReady,
  syncSlotVmsFromLudus,
} from "@/lib/exercise/slot-lifecycle"
import {
  approveAndSendExerciseEffect,
  chooseExerciseEffect,
  createExerciseRecord,
  createExerciseSlot,
  getExerciseSlot,
  listExerciseEffects,
  listExerciseVms,
  removeExerciseVm,
  setSlotTestingRetry,
  updateExerciseSettings,
  updateExerciseSlot,
  upsertExerciseVm,
} from "@/lib/exercise/store"
import { clearLudusRangeFetchCache } from "@/lib/ludus/ludus-range-fetch"

type FakeRange = { rangeState: string; rangeNumber: number; testingEnabled: boolean; config: string; VMs: Array<{ proxmoxID: number; name: string; ip: string }> }
const ludus = vi.hoisted(() => ({
  ranges: new Map<string, FakeRange>(),
  blueprint: "",
  failing: new Set<string>(),
  calls: [] as string[],
  deploy: vi.fn(),
  caldera: vi.fn(),
}))

vi.mock("@/lib/ludus/ludus-client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/ludus/ludus-client")>()),
  ludusRequest: async (rawPath: string, opts: { method?: string; body?: unknown } = {}) => {
    const url = new URL(rawPath, "http://ludus.test")
    const method = opts.method ?? "GET"
    const call = `${method} ${url.pathname}`
    ludus.calls.push(call)
    if (ludus.failing.has(call)) return { status: 500, error: "ludus broke" }
    const id = url.searchParams.get("rangeID") ?? ""
    if (url.pathname === "/user") return { status: 200, data: { userID: "admin", isAdmin: true } }
    if (url.pathname.endsWith("/config") && url.pathname.startsWith("/blueprints")) return { status: 200, data: { result: ludus.blueprint } }
    if (url.pathname === "/ranges/create") {
      ludus.ranges.set((opts.body as { rangeID: string }).rangeID, { rangeState: "NEVER DEPLOYED", rangeNumber: 5, testingEnabled: false, config: "", VMs: [] })
      return { status: 201, data: {} }
    }
    if (url.pathname.startsWith("/ranges/assign")) return { status: 200, data: {} }
    const range = ludus.ranges.get(id)
    if (!range) return { status: 404, error: `Range ${id} not found: not in database` }
    if (url.pathname === "/range") return { status: 200, data: { rangeID: id, ...range, numberOfVMs: range.VMs.length } }
    if (url.pathname.endsWith("/apply")) {
      range.config = ludus.blueprint.replaceAll("{{ range_id }}", id)
      return { status: 200, data: {} }
    }
    if (url.pathname === "/range/config") {
      if (method === "PUT") {
        range.config = await ((opts.body as FormData).get("file") as Blob).text()
        return { status: 200, data: {} }
      }
      return { status: 200, data: { result: range.config } }
    }
    if (url.pathname === "/testing/start") range.testingEnabled = true
    return { status: 200, data: {} }
  },
}))
vi.mock("@/lib/ludus/ludus-fetch", () => ({ ludusFetch: (...args: unknown[]) => ludus.caldera(...args) }))
vi.mock("@/lib/range/range-deploy", () => ({ startRangeDeploy: ludus.deploy }))
vi.mock("@/lib/admin/admin-data", () => ({ bustAdminCache: vi.fn(), getAdminData: vi.fn() }))
vi.mock("@/lib/sdn/range-vnet-control", () => ({ ensureHubModeForPowerOn: async () => null }))
vi.mock("@/lib/proxmox/proxmox-testing-stop-preflight", () => ({ runTestingStartEfiEnrollPreflight: async () => ({ fatal: false, errors: [] }) }))

const BLUEPRINT = `
ludus:
  - vm_name: "{{ range_id }}-target01"
    hostname: target01
    template: debian-13-x64-server-template
    vlan: 10
    linux: true
    ansible_groups: [exercise_cell_blue, exercise_zone_it]
    roles: [{ name: ryokubaka.ludus_caldera_agent }]
    role_vars: { ludus_caldera_server_url: "http://10.CTRL.99.10:8888" }
  - vm_name: "{{ range_id }}-analyst01"
    hostname: analyst01
    template: debian-13-x64-server-template
    vlan: 10
    linux: true
    ansible_groups: [exercise_cell_blue, exercise_zone_it]
  - vm_name: "{{ range_id }}-plant"
    hostname: PLANT
    template: debian-13-x64-server-template
    vlan: 40
    ansible_groups: [exercise_cell_red, exercise_zone_ot]
    roles: [ryokubaka.ludus_process_sim]
  - vm_name: "{{ range_id }}-mystery"
    hostname: mystery
    template: win11-x64-template
    vlan: 10
`

const dir = mkdtempSync(path.join(os.tmpdir(), "lux-lifecycle-"))
process.env.DATA_DIR = dir
process.env.LUX_EXERCISE_API_KEY = "test-key"
afterAll(() => {
  resetDbForTests()
  rmSync(dir, { recursive: true, force: true })
})

let exId: string
let slotId: string
const slot = () => getExerciseSlot(slotId)!
const vm = (proxmoxID: number, host: string, ip = `10.5.10.${proxmoxID % 100}`) => ({ proxmoxID, name: `EX1-${host}`, ip })
const setRange = (id: string, over: Partial<FakeRange> = {}) =>
  ludus.ranges.set(id, { rangeState: "SUCCESS", rangeNumber: 5, testingEnabled: true, config: BLUEPRINT.replaceAll("{{ range_id }}", id), VMs: [], ...over })
const setControl = (rangeState: string) => setRange("CTRL1", { rangeState, rangeNumber: 9, VMs: [{ proxmoxID: 900, name: "CTRL1-caldera", ip: "10.9.99.10" }] })
const sync = async (manual = false) => {
  clearLudusRangeFetchCache()
  return syncSlotVmsFromLudus(slot(), undefined, { manual, autoEnableTesting: true })
}

beforeEach(() => {
  resetDbForTests()
  for (const suffix of ["", "-wal", "-shm"]) rmSync(path.join(dir, `ludus-ux.db${suffix}`), { force: true })
  ludus.ranges.clear()
  ludus.failing.clear()
  ludus.calls.length = 0
  ludus.blueprint = BLUEPRINT
  ludus.deploy.mockReset().mockResolvedValue(undefined)
  ludus.caldera.mockReset()
  forgetSlotConfig()
  resetExercisePresenceForTests()
  clearLudusRangeFetchCache()
  exId = createExerciseRecord({ name: "Ex", controlRangeId: "CTRL1", createdBy: "admin" }).id
  slotId = createExerciseSlot({ exerciseId: exId, name: "A", rangeId: "EX1" }).id
})

describe("deploying", () => {
  it("queues a deploy until the Control Zone is ready", async () => {
    setControl("DEPLOYING")
    expect(await provisionExerciseSlotRange(slot())).toMatchObject({ queued: true, deployStarted: false })
    expect(ludus.ranges.has("EX1")).toBe(false)
    expect(slot()).toMatchObject({ status: "provisioning" })
    await sync(true)
    expect(slot().deployQueuedAt).toBeTruthy()
    expect(await startQueuedDeployIfReady(slot())).toBe(false)

    setControl("SUCCESS")
    clearLudusRangeFetchCache()
    expect(await startQueuedDeployIfReady(slot())).toBe(true)
    expect(slot().deployQueuedAt).toBeNull()
    expect(ludus.ranges.get("EX1")!.config).toContain("http://10.9.99.10:8888")
    expect(ludus.deploy).toHaveBeenCalledWith("test-key", "EX1", expect.stringContaining("10.9.99.10"))
  })

  it("queues without a Control Zone and can cancel", async () => {
    updateExerciseSettings(exId, { controlRangeId: null })
    await provisionExerciseSlotRange(slot())
    expect(cancelQueuedDeploy(slot())).toMatchObject({ status: "not_deployed", deployQueuedAt: null })
  })

  it("refuses unknown Hot Clone sources", async () => {
    updateExerciseSlot(slotId, { hotcloneSourceId: "src" })
    await expect(provisionExerciseSlotRange(slot())).rejects.toThrow(/Hot Clone/)
    expect(slot().status).toBe("not_deployed")
  })

  it("does not deploy when the applied config cannot be read", async () => {
    setControl("SUCCESS")
    ludus.failing.add("GET /range/config")
    await expect(provisionExerciseSlotRange(slot())).rejects.toThrow(/Could not read the range config/)
    expect(ludus.deploy).not.toHaveBeenCalled()
  })

  it("reports an aborted deploy", async () => {
    updateExerciseSlot(slotId, { status: "provisioning" })
    setRange("EX1", { rangeState: "ABORTED" })
    await sync()
    expect(slot()).toMatchObject({ status: "error", lastError: DEPLOY_ABORTED_MESSAGE })
    await sync()
    expect(slot().status).toBe("error")
  })
})

describe("testing mode", () => {
  it("keeps failures on the team and retries them", async () => {
    setControl("SUCCESS")
    updateExerciseSlot(slotId, { status: "provisioning" })
    setRange("EX1", { testingEnabled: false, VMs: [vm(101, "target01")] })
    ludus.failing.add("PUT /testing/start")
    await sync()
    expect(slot().lastError).toMatch(/^Testing mode: ludus broke/)
    expect(isTestingRetryDue(slot())).toBe(false)
    expect(isTestingRetryDue(slot(), Date.now() + 61_000)).toBe(true)

    ludus.failing.clear()
    ludus.failing.add("POST /testing/allow")
    setSlotTestingRetry(slotId, 1, 1)
    await sync()
    expect(slot()).toMatchObject({ testingEnabled: true, lastError: expect.stringContaining("10.9.99.10") })

    ludus.failing.clear()
    setSlotTestingRetry(slotId, 2, 1)
    await sync()
    expect(slot().lastError).toBeNull()
    expect(isTestingRetryDue(slot(), Date.now() + 3_600_000)).toBe(false)
  })
})

describe("classification", () => {
  const byName = () => Object.fromEntries(listExerciseVms(exId).map((v) => [v.name, v]))

  it("reads cell, zone, OS, and role from the range config", async () => {
    setRange("EX1", { VMs: [vm(101, "target01"), vm(102, "analyst01"), vm(103, "plant", ""), vm(104, "mystery")] })
    await sync()
    expect(byName()).toMatchObject({
      "EX1-target01": { cell: "blue", os: "linux", roleTag: "target", hostname: "target01" },
      "EX1-analyst01": { os: "linux", roleTag: "analyst" },
      "EX1-plant": { cell: "red", zone: "ot", roleTag: "sim", vlan: 40, hostname: "PLANT" },
      "EX1-mystery": { cell: "control", os: "windows", roleTag: "unassigned" },
    })
  })

  it("reclassifies a VM first seen without an address", async () => {
    setRange("EX1", { config: "", VMs: [vm(101, "box", "")] })
    await sync()
    expect(byName()["EX1-box"]!.cell).toBe("blue")
    setRange("EX1", { config: "", VMs: [vm(101, "box", "10.5.99.5")] })
    await sync()
    expect(byName()["EX1-box"]!.cell).toBe("red")
  })

  it("keeps mappings made by hand across a sync and a re-add", async () => {
    setRange("EX1", { VMs: [vm(101, "target01")] })
    await sync()
    removeExerciseVm(exId, 101)
    upsertExerciseVm({ exerciseId: exId, slotId, proxmoxId: 101, name: "EX1-target01", cell: "red", manualMapping: true })
    await sync(true)
    expect(byName()["EX1-target01"]).toMatchObject({ cell: "red", os: "linux", roleTag: "target", ip: "10.5.10.1" })
  })
})

describe("reset", () => {
  beforeEach(async () => {
    setRange("EX1", { VMs: [vm(101, "target01")] })
    await sync()
  })

  it("needs a snapshot, stops shared Caldera, and archives effects", async () => {
    await expect(resetExerciseSlotToClean(slot())).rejects.toThrow(/clean snapshot/)
    updateExerciseSlot(slotId, { cleanSnapshotAt: 1 })
    updateExerciseSettings(exId, { controlCalderaUrl: "http://10.9.99.10:8888", controlCalderaApiKey: "k", controlCalderaTransport: "direct" })
    const caldera = fakeCaldera()
    caldera.addOperation({ id: "op", group: "ex1-blue" })
    ludus.caldera.mockImplementation(caldera.fetch)
    approveAndSendExerciseEffect(chooseExerciseEffect({ exerciseId: exId, slotId, catalogId: "manual:x", chosenBy: "r" }).id, "w")

    expect(await resetExerciseSlotToClean(slot())).toMatchObject({ calderaKilled: ["op"], archivedEffects: 1 })
    expect(listExerciseEffects(exId)).toEqual([])
  })

  it("recovers a reset a restart interrupted", async () => {
    updateExerciseSlot(slotId, { status: "resetting" })
    await refreshExercisePresence(exId, { maxAgeMs: 0 })
    expect(slot().status).toBe("resetting")
    getDb().prepare("UPDATE exercise_slots SET updated_at = 1").run()
    clearLudusRangeFetchCache()
    await refreshExercisePresence(exId, { maxAgeMs: 0 })
    expect(slot()).toMatchObject({ status: "error", lastError: expect.stringMatching(/interrupted/) })
  })
})

describe("confirmed VMs", () => {
  it("confirms a VM only when Ludus answers", async () => {
    setRange("EX1", { VMs: [vm(101, "target01")] })
    await sync()
    ludus.failing.add("GET /range")
    clearLudusRangeFetchCache()
    expect(await getLiveExerciseVm(101)).not.toBeNull()
    expect(isSlotConfirmedLive(slotId)).toBe(false)

    ludus.failing.clear()
    clearLudusRangeFetchCache()
    await refreshExercisePresence(exId, { maxAgeMs: 0 })
    expect(isSlotConfirmedLive(slotId)).toBe(true)
  })

  it("checks a redeploying team's VMs directly", async () => {
    setRange("EX1", { VMs: [vm(101, "target01")] })
    await sync()
    updateExerciseSlot(slotId, { status: "provisioning" })
    setRange("EX1", { VMs: [vm(101, "other")] })
    clearLudusRangeFetchCache()
    await getLiveExerciseVm(101)
    expect(isSlotConfirmedLive(slotId)).toBe(false)
    setRange("EX1", { VMs: [vm(101, "target01")] })
    clearLudusRangeFetchCache()
    await getLiveExerciseVm(101)
    expect(isSlotConfirmedLive(slotId)).toBe(true)
  })
})
