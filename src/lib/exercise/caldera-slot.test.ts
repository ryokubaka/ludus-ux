import { mkdtempSync, rmSync } from "fs"
import os from "os"
import path from "path"
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest"
import { resetDbForTests } from "@/lib/core/db"
import { fakeCaldera } from "@/lib/exercise/fixtures/fake-caldera"
import { classifyLudusVmForExercise } from "@/lib/exercise/slot-lifecycle"
import {
  calderaAddPotentialLink,
  calderaCreateManualOperation,
  calderaDecideLink,
  calderaFetchSlotSnapshot,
  calderaGetLinkResult,
  calderaKillOperation,
  calderaListOperations,
  dispatchApprovedEffectToCaldera,
  invalidateCalderaSlotSnapshotCache,
  resolveCalderaTargetForSlot,
} from "@/lib/exercise/caldera-client"
import {
  chooseExerciseEffect,
  createExerciseRecord,
  createExerciseSlot,
  decideExerciseEffect,
  updateExerciseSettings,
} from "@/lib/exercise/store"

const fetchMock = vi.fn()
vi.mock("@/lib/ludus/ludus-fetch", () => ({
  ludusFetch: (...args: unknown[]) => fetchMock(...args),
}))

const prevData = process.env.DATA_DIR
const dirs: string[] = []

beforeEach(() => {
  fetchMock.mockReset()
  invalidateCalderaSlotSnapshotCache()
  resetDbForTests()
  const dir = mkdtempSync(path.join(os.tmpdir(), "lux-exercise-caldera-"))
  dirs.push(dir)
  process.env.DATA_DIR = dir
})

afterAll(() => {
  resetDbForTests()
  if (prevData === undefined) delete process.env.DATA_DIR
  else process.env.DATA_DIR = prevData
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
})

describe("Slot VM classification and per-slot Caldera connector", () => {
  it("classifies training-range VMs accurately by VLAN and role", () => {
    expect(classifyLudusVmForExercise({ name: "EX1-caldera", ip: "10.2.99.10" })).toEqual({
      cell: "red",
      zone: "red",
      os: "linux",
      roleTag: "caldera",
      vlan: 99,
    })
    expect(classifyLudusVmForExercise({ name: "EX1-kali01", ip: "10.2.99.1" })).toEqual({
      cell: "red",
      zone: "red",
      os: "linux",
      roleTag: "kali",
      vlan: 99,
    })
    expect(classifyLudusVmForExercise({ name: "EX1-dc01", ip: "10.2.10.10" })).toEqual({
      cell: "blue",
      zone: "it",
      os: "windows",
      roleTag: "dc",
      vlan: 10,
    })
    expect(classifyLudusVmForExercise({ name: "EX1-so", ip: "10.2.20.20" })).toEqual({
      cell: "blue",
      zone: "soc",
      os: "linux",
      roleTag: "so",
      vlan: 20,
    })
    expect(classifyLudusVmForExercise({ name: "EX1-plc", ip: "10.2.40.20" })).toEqual({
      cell: "blue",
      zone: "ot",
      os: "linux",
      roleTag: "plc",
      vlan: 40,
    })
  })

  it("creates Caldera operations strictly in manual mode (autonomous: 0), approves/discards links, and kills ops", async () => {
    const ex = createExerciseRecord({ name: "Caldera Test", createdBy: "admin" })
    const slot = createExerciseSlot({
      exerciseId: ex.id,
      name: "Blue Team 1",
      rangeId: "CAL1",
      calderaUrl: "http://10.5.99.10:8888",
      calderaApiKey: "caldera-red-secret",
      calderaTransport: "direct",
    })

    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ id: "op-123", name: "ManualOp", state: "running", autonomous: 0 }),
    })

    const created = await calderaCreateManualOperation(slot, { name: "ManualOp", adversaryId: "adv-1" })
    expect(created.ok).toBe(true)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(url).toBe("http://10.5.99.10:8888/api/v2/operations")
    expect((init.headers as Record<string, string>).KEY).toBe("caldera-red-secret")
    expect(JSON.parse(String(init.body)).autonomous).toBe(0)

    // Caldera link states (app/objects/secondclass/c_link.py): EXECUTE=-3, DISCARD=-2, PAUSE=-1
    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ id: "link-1", status: -3 }),
    })
    const approvedLink = await calderaDecideLink(slot, "op-123", "link-1", "approve")
    expect(approvedLink.ok).toBe(true)
    expect(JSON.parse(String((fetchMock.mock.calls[1]![1] as RequestInit).body)).status).toBe(-3)

    // Dispatch approved LUX effect backed by a paused Caldera link
    const fx = chooseExerciseEffect({
      exerciseId: ex.id,
      slotId: slot.id,
      catalogId: "caldera:ab-1",
      label: "Run discovery",
      chosenBy: "red1",
      calderaOperationId: "op-123",
      calderaLinkId: "link-2",
    })
    const approvedFx = decideExerciseEffect({ effectId: fx.id, decidedBy: "white1", decision: "approve" })
    const caldera = fakeCaldera()
    caldera.addOperation({ id: "op-123", chain: [{ id: "link-2", paw: "p", status: -1 }, { id: "link-3", paw: "p", status: -1 }] })
    fetchMock.mockImplementation(caldera.fetch)
    const dispatched = await dispatchApprovedEffectToCaldera(approvedFx, slot)
    expect(dispatched.dispatchedViaCaldera).toBe(true)
    expect(dispatched.error).toBeUndefined()
    expect(caldera.operations[0]!.chain[0]!.status).toBe(-3)

    const discarded = await calderaDecideLink(slot, "op-123", "link-3", "discard")
    expect(discarded.ok).toBe(true)
    expect(caldera.operations[0]!.chain[1]!.status).toBe(-2)

    const killed = await calderaKillOperation(slot, "op-123")
    expect(killed.ok).toBe(true)
    // The step nobody collected is discarded, so it cannot run after the stop.
    expect(caldera.operations[0]).toMatchObject({ state: "finished", chain: [{ status: -2 }, { status: -2 }] })
  })

  it("runs each ability in its own operation, without cleanup commands", async () => {
    const ex = createExerciseRecord({ name: "Ability Dispatch", createdBy: "admin" })
    const slot = createExerciseSlot({
      exerciseId: ex.id,
      name: "Blue Team 1",
      rangeId: "CAL3",
      calderaUrl: "http://10.6.99.10:8888",
      calderaApiKey: "caldera-red-secret",
      calderaTransport: "direct",
    })
    const propose = () =>
      decideExerciseEffect({
        effectId: chooseExerciseEffect({
          exerciseId: ex.id,
          slotId: slot.id,
          catalogId: "caldera:ab-marker",
          label: "Single ability",
          chosenBy: "red1",
          calderaAbilityId: "ab-marker",
          calderaAgentPaw: "paw-9",
        }).id,
        decidedBy: "white1",
        decision: "approve",
      })
    const caldera = fakeCaldera()
    caldera.addAgent("paw-9", "target01", "red")
    caldera.addOperation({ id: "other" })
    fetchMock.mockImplementation(caldera.fetch)

    const first = await dispatchApprovedEffectToCaldera(propose(), slot)
    const second = await dispatchApprovedEffectToCaldera(propose(), slot)
    expect(first).toMatchObject({ dispatchedViaCaldera: true })
    expect(first.error).toBeUndefined()
    expect(new Set(["other", first.calderaOperationId, second.calderaOperationId]).size).toBe(3)
    expect(caldera.operations[1]!.chain[0]).toMatchObject({ status: -3, executor: { cleanup: [] } })

    caldera.state.fail = (call) => call.startsWith("PATCH") && call.includes("/links/")
    const failed = await dispatchApprovedEffectToCaldera(propose(), slot)
    expect(failed.error).toBeTruthy()
    expect(caldera.operations[3]!.state).toBe("finished")
  })

  it("caches snapshots briefly and the ability catalog for longer", async () => {
    const ex = createExerciseRecord({ name: "Snapshot", createdBy: "admin" })
    const slot = createExerciseSlot({
      exerciseId: ex.id,
      name: "Blue Team 1",
      rangeId: "CAL4",
      calderaUrl: "http://10.7.99.10:8888",
      calderaApiKey: "caldera-red-secret",
      calderaTransport: "direct",
    })
    const caldera = fakeCaldera()
    caldera.addAgent("p1", "target01", "red")
    fetchMock.mockImplementation(caldera.fetch)

    const snap1 = await calderaFetchSlotSnapshot(slot)
    expect(snap1.reachable).toBe(true)
    expect(snap1.agents).toHaveLength(1)
    expect(snap1.abilities[0]?.platforms).toEqual(["linux", "windows"])
    expect(fetchMock).toHaveBeenCalledTimes(4)

    await calderaFetchSlotSnapshot(slot)
    expect(fetchMock).toHaveBeenCalledTimes(4)

    invalidateCalderaSlotSnapshotCache(slot.id)
    const snap3 = await calderaFetchSlotSnapshot(slot)
    expect(caldera.calls.slice(4).sort()).toEqual(["GET /agents", "GET /operations"])
    expect(snap3.abilities).toHaveLength(2)
    expect(snap3.adversaries).toHaveLength(1)

    caldera.addOperation({ id: "op-x" })
    const added = await calderaAddPotentialLink(slot, "op-x", caldera.agents[0]!, caldera.abilities[1]!)
    expect(added).toMatchObject({ ok: false, status: 400 })
    expect(added.error).toContain("marker.path")
  })

  it("falls back to the exercise shared Control Range Caldera and decodes base64 link results", async () => {
    const ex = createExerciseRecord({ name: "Shared Control", createdBy: "admin" })
    updateExerciseSettings(ex.id, {
      controlRangeId: "CTRL1",
      controlCalderaUrl: "http://10.1.99.10:8888",
      controlCalderaApiKey: "shared-ctrl-secret",
      controlCalderaTransport: "direct",
      controlCalderaVmProxmoxId: 201,
    })
    const blueOnlySlot = createExerciseSlot({
      exerciseId: ex.id,
      name: "Blue Team 1",
      rangeId: "BLUE1",
    })

    const resolved = resolveCalderaTargetForSlot(blueOnlySlot)
    expect(resolved).toMatchObject({
      source: "control_range",
      url: "http://10.1.99.10:8888",
      apiKey: "shared-ctrl-secret",
      transport: "direct",
      vmProxmoxId: 201,
    })

    const envelope = Buffer.from(JSON.stringify({ stdout: "uid=0(root)\n", stderr: "", exit_code: "0" })).toString("base64")
    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ id: "op-5", group: "blue1-blue" }),
    })
    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ link: { status: 0 }, result: envelope }),
    })
    const out = await calderaGetLinkResult(blueOnlySlot, "op-5", "link-5")
    expect(out).toMatchObject({ ok: true, stdout: "uid=0(root)\n", stderr: "", exitCode: 0 })
    expect((fetchMock.mock.calls[1]![0] as string)).toBe(
      "http://10.1.99.10:8888/api/v2/operations/op-5/links/link-5/result",
    )
  })

  it("keeps the newest operations when Caldera lists them by name", async () => {
    const ex = createExerciseRecord({ name: "Order", createdBy: "admin" })
    const slot = createExerciseSlot({
      exerciseId: ex.id,
      name: "Blue Team 1",
      rangeId: "CAL5",
      calderaUrl: "http://10.8.99.10:8888",
      calderaApiKey: "caldera-red-secret",
      calderaTransport: "direct",
    })
    const caldera = fakeCaldera()
    for (let i = 29; i >= 0; i--) {
      const n = String(i).padStart(2, "0")
      caldera.addOperation({ id: `op-${n}`, state: "finished", start: `2027-01-02T10:${n}:00Z` })
    }
    fetchMock.mockImplementation(caldera.fetch)
    const snap = await calderaFetchSlotSnapshot(slot)
    expect(snap.operations).toHaveLength(25)
    expect(snap.operations[0]?.id).toBe("op-05")
    expect(snap.operations.at(-1)?.id).toBe("op-29")
    expect((await calderaListOperations(slot)).data?.[0]?.id).toBe("op-00")
  })
})
