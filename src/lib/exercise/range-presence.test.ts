import { mkdtempSync, rmSync } from "fs"
import os from "os"
import path from "path"
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest"
import { resetDbForTests } from "@/lib/core/db"

type Answer = { status: number; data?: unknown; error?: string }
const ludus = vi.hoisted(() => ({ ranges: new Map<string, unknown>(), mutations: [] as string[], reads: 0 }))

vi.mock("@/lib/ludus/ludus-client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/ludus/ludus-client")>()),
  ludusRequest: async (rawPath: string, opts: { method?: string } = {}): Promise<Answer> => {
    const url = new URL(rawPath, "http://ludus.test")
    const method = opts.method ?? "GET"
    const id = url.searchParams.get("rangeID") ?? ""
    if (method !== "GET") {
      ludus.mutations.push(`${method} ${url.pathname}`)
      return { status: 200, data: {} }
    }
    ludus.reads++
    const range = ludus.ranges.get(id) as Answer | Record<string, unknown> | undefined
    if (!range) return { status: 404, error: `Range ${id} not found: not in database` }
    if ("answer" in range) return range.answer as Answer
    return { status: 200, data: range }
  },
}))
vi.mock("@/lib/admin/admin-data", () => ({ bustAdminCache: vi.fn(), getAdminData: vi.fn() }))
vi.mock("@/lib/proxmox/proxmox-guest-agent", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/proxmox/proxmox-guest-agent")>()),
  proxmoxGuestExec: async () => ({ ok: true, stdout: "red-key\n", stderr: "", exitCode: 0 }),
}))

import { clearLudusRangeFetchCache } from "@/lib/ludus/ludus-range-fetch"
import { isRangeMissingAnswer } from "@/lib/exercise/range-read"
import {
  getControlZoneStatus,
  getLiveExerciseVm,
  refreshExercisePresence,
  resetExercisePresenceForTests,
} from "@/lib/exercise/range-presence"
import { syncSlotVmsFromLudus } from "@/lib/exercise/slot-lifecycle"
import { isExerciseControlZoneReady } from "@/lib/exercise/options-helpers"
import {
  createExerciseRecord,
  createExerciseSlot,
  getExerciseRecord,
  getExerciseSlot,
  listExerciseVmHistory,
  listExerciseVms,
  removeExerciseVm,
  updateExerciseSettings,
  updateExerciseSlot,
  upsertExerciseVm,
} from "@/lib/exercise/store"

const dir = mkdtempSync(path.join(os.tmpdir(), "lux-presence-"))
process.env.DATA_DIR = dir
process.env.LUX_EXERCISE_API_KEY = "test-key"
process.env.LUX_EXERCISE_PROXMOX_HOST = "pve.test"
process.env.LUX_EXERCISE_PROXMOX_PASSWORD = "test"
afterAll(() => rmSync(dir, { recursive: true, force: true }))

const vm = (proxmoxID: number, name: string, ip = `10.5.10.${proxmoxID % 250}`, poweredOn = true) => ({
  ID: proxmoxID,
  proxmoxID,
  name,
  ip,
  poweredOn,
})
function setRange(id: string, vms: ReturnType<typeof vm>[], extra: Record<string, unknown> = {}) {
  ludus.ranges.set(id, {
    rangeID: id,
    rangeNumber: 5,
    rangeState: "SUCCESS",
    numberOfVMs: vms.length,
    testingEnabled: true,
    VMs: vms,
    ...extra,
  })
}
async function check(exerciseId: string) {
  clearLudusRangeFetchCache()
  await refreshExercisePresence(exerciseId, { maxAgeMs: 0 })
}
const names = (exerciseId: string) => listExerciseVms(exerciseId).map((v) => v.name).sort()

let exerciseId: string
let slotId: string
beforeEach(async () => {
  resetDbForTests()
  rmSync(path.join(dir, "ludus-ux.db"), { force: true })
  rmSync(path.join(dir, "ludus-ux.db-wal"), { force: true })
  rmSync(path.join(dir, "ludus-ux.db-shm"), { force: true })
  ludus.ranges.clear()
  ludus.mutations.length = 0
  resetExercisePresenceForTests()
  clearLudusRangeFetchCache()
  exerciseId = createExerciseRecord({ name: "Ex", controlRangeId: "CTRL1", createdBy: "admin" }).id
  slotId = createExerciseSlot({ exerciseId, name: "Blue 1", rangeId: "EX1" }).id
  setRange("EX1", [vm(201, "EX1-dc01"), vm(202, "EX1-ws01")])
  setRange("CTRL1", [vm(125, "CTRL1-caldera", "10.9.99.10")])
  await check(exerciseId)
  await vi.waitFor(() => expect(getExerciseRecord(exerciseId)?.controlCalderaUrl).toBe("http://10.9.99.10:8888"))
})

describe("isRangeMissingAnswer", () => {
  it("accepts only Ludus saying the range is not there", () => {
    expect(isRangeMissingAnswer(404, "Range EX1 not found: not in database")).toBe(true)
    expect(isRangeMissingAnswer(404, "404 page not found")).toBe(false)
    expect(isRangeMissingAnswer(403, "Range EX1 not found")).toBe(false)
    expect(isRangeMissingAnswer(0, "fetch failed")).toBe(false)
  })
})

describe("exercise presence", () => {
  it("fills a new slot from its range and finds Caldera by itself", () => {
    expect(getExerciseSlot(slotId)).toMatchObject({ status: "ready", testingEnabled: true, rangeNumber: 5 })
    expect(names(exerciseId)).toEqual(["EX1-dc01", "EX1-ws01"])
    expect(getExerciseRecord(exerciseId)).toMatchObject({ controlCalderaVmProxmoxId: 125, controlCalderaHasApiKey: true })
    expect(getControlZoneStatus(exerciseId).state).toBe("ready")
  })

  it("drops a deleted Control Zone and its saved connection, and reconnects when it returns", async () => {
    ludus.ranges.delete("CTRL1")
    await check(exerciseId)
    expect(getControlZoneStatus(exerciseId).state).toBe("missing")
    expect(isExerciseControlZoneReady(getControlZoneStatus(exerciseId))).toBe(false)
    expect(getExerciseRecord(exerciseId)).toMatchObject({
      controlRangeId: "CTRL1",
      controlCalderaUrl: null,
      controlCalderaHasApiKey: false,
      controlCalderaVmProxmoxId: null,
    })

    setRange("CTRL1", [vm(301, "CTRL1-caldera", "10.12.99.10")])
    await check(exerciseId)
    await vi.waitFor(() =>
      expect(getExerciseRecord(exerciseId)).toMatchObject({
        controlCalderaUrl: "http://10.12.99.10:8888",
        controlCalderaVmProxmoxId: 301,
      }),
    )
  })

  it("notices a Control Zone whose Caldera VM was removed or powered off", async () => {
    setRange("CTRL1", [vm(125, "CTRL1-caldera", "", false)])
    await check(exerciseId)
    expect(getControlZoneStatus(exerciseId).state).toBe("stopped")
    expect(getExerciseRecord(exerciseId)?.controlCalderaUrl).toBe("http://10.9.99.10:8888")

    setRange("CTRL1", [vm(126, "CTRL1-other")])
    await check(exerciseId)
    expect(getControlZoneStatus(exerciseId).state).toBe("no_caldera")
    expect(getExerciseRecord(exerciseId)?.controlCalderaUrl).toBeNull()
  })

  it("marks a slot not deployed when its range is deleted, and restores it when it is redeployed", async () => {
    updateExerciseSlot(slotId, { cleanSnapshotAt: 1 })
    ludus.ranges.delete("EX1")
    await check(exerciseId)
    expect(getExerciseSlot(slotId)).toMatchObject({
      status: "not_deployed",
      lastError: "Range EX1 was deleted on Ludus.",
      testingEnabled: false,
      cleanSnapshotAt: null,
    })
    expect(names(exerciseId)).toEqual([])
    // Reports still name the VMs an effect ran against.
    expect(listExerciseVmHistory(exerciseId)).toHaveLength(2)
    const settled = getExerciseSlot(slotId)!.updatedAt
    await check(exerciseId)
    expect(getExerciseSlot(slotId)).toMatchObject({ lastError: "Range EX1 was deleted on Ludus.", updatedAt: settled })

    setRange("EX1", [vm(401, "EX1-dc01")])
    await check(exerciseId)
    expect(getExerciseSlot(slotId)).toMatchObject({ status: "ready", lastError: null })
    expect(names(exerciseId)).toEqual(["EX1-dc01"])
  })

  it("changes nothing when Ludus is down, refuses, or answers an unrelated 404", async () => {
    for (const answer of [
      { status: 0, error: "fetch failed" },
      { status: 403, error: "forbidden" },
      { status: 404, error: "404 page not found" },
      { status: 502, error: "bad gateway" },
    ]) {
      ludus.ranges.set("EX1", { answer })
      ludus.ranges.set("CTRL1", { answer })
      await check(exerciseId)
      expect(getExerciseSlot(slotId)?.status).toBe("ready")
      expect(names(exerciseId)).toHaveLength(2)
      expect(getExerciseRecord(exerciseId)?.controlCalderaUrl).not.toBeNull()
      expect(getControlZoneStatus(exerciseId).state).toBe("unknown")
    }
  })

  it("removes one deleted VM and adds a new one, but trusts no partial list", async () => {
    setRange("EX1", [vm(201, "EX1-dc01")], { numberOfVMs: 2 })
    await check(exerciseId)
    expect(names(exerciseId)).toEqual(["EX1-dc01", "EX1-ws01"])

    setRange("EX1", [vm(201, "EX1-dc01"), vm(203, "EX1-ws02")])
    await check(exerciseId)
    expect(names(exerciseId)).toEqual(["EX1-dc01", "EX1-ws02"])
  })

  it("keeps an admin's cell change and unmapped VM across syncs", async () => {
    const dc = listExerciseVms(exerciseId).find((v) => v.name === "EX1-dc01")!
    upsertExerciseVm({ ...dc, cell: "control", manualMapping: true })
    removeExerciseVm(exerciseId, 202)
    setRange("EX1", [vm(201, "EX1-dc01", "10.5.10.99"), vm(202, "EX1-ws01")])
    await check(exerciseId)
    expect(listExerciseVms(exerciseId)).toMatchObject([{ name: "EX1-dc01", cell: "control", ip: "10.5.10.99" }])

    clearLudusRangeFetchCache()
    await syncSlotVmsFromLudus(getExerciseSlot(slotId)!, undefined, { manual: true })
    expect(names(exerciseId)).toEqual(["EX1-dc01", "EX1-ws01"])
    expect(listExerciseVms(exerciseId)[0]!.cell).toBe("control")
  })

  it("says the VMs were deleted when the range is left empty", async () => {
    setRange("EX1", [], { rangeState: "DESTROYED", testingEnabled: false })
    await check(exerciseId)
    expect(getExerciseSlot(slotId)).toMatchObject({
      status: "not_deployed",
      lastError: "The VMs in EX1 were deleted on Ludus.",
    })
  })

  it("leaves a deploy that LUX just started alone, and lets Sync report a missing range", async () => {
    ludus.ranges.delete("EX1")
    updateExerciseSlot(slotId, { status: "provisioning" })
    await check(exerciseId)
    expect(getExerciseSlot(slotId)?.status).toBe("provisioning")

    updateExerciseSlot(slotId, { status: "ready" })
    clearLudusRangeFetchCache()
    const result = await syncSlotVmsFromLudus(getExerciseSlot(slotId)!)
    expect(result).toMatchObject({ missing: true, synced: [] })
    expect(getExerciseSlot(slotId)?.status).toBe("not_deployed")
    expect(ludus.mutations).toEqual([])
  })

  it("refuses to treat a recycled VMID as the exercise's VM", async () => {
    expect((await getLiveExerciseVm(201))?.name).toBe("EX1-dc01")
    ludus.ranges.delete("EX1")
    resetExercisePresenceForTests()
    clearLudusRangeFetchCache()
    expect(await getLiveExerciseVm(201)).toBeNull()

    // Another exercise may now own that VMID.
    const other = createExerciseRecord({ name: "Other", createdBy: "admin" }).id
    const otherSlot = createExerciseSlot({ exerciseId: other, name: "Blue", rangeId: "EX2" }).id
    setRange("EX2", [vm(201, "EX2-kali01")])
    await check(other)
    expect(listExerciseVms(other, otherSlot)).toMatchObject([{ proxmoxId: 201, name: "EX2-kali01" }])
  })

  it("keeps the last answer while it is fresh and never reads a custom server", async () => {
    await refreshExercisePresence(exerciseId, { maxAgeMs: 0 })
    const reads = ludus.reads
    await refreshExercisePresence(exerciseId, { maxAgeMs: 60_000 })
    expect(ludus.reads).toBe(reads)

    updateExerciseSettings(exerciseId, { controlRangeId: null, controlCalderaUrl: "https://caldera.test:8888" })
    await check(exerciseId)
    expect(getControlZoneStatus(exerciseId).state).toBe("custom")
    expect(getExerciseRecord(exerciseId)?.controlCalderaUrl).toBe("https://caldera.test:8888")
  })
})
