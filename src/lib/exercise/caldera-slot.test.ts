import { mkdtempSync, rmSync } from "fs"
import os from "os"
import path from "path"
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest"
import { resetDbForTests } from "@/lib/core/db"
import { classifyLudusVmForExercise } from "@/lib/exercise/slot-lifecycle"
import {
  calderaAddPotentialLink,
  calderaCreateManualOperation,
  calderaDecideLink,
  calderaFetchSlotSnapshot,
  calderaGetLinkResult,
  calderaKillOperation,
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
    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ id: "link-2", status: -3 }),
    })
    const dispatched = await dispatchApprovedEffectToCaldera(approvedFx, slot)
    expect(dispatched.dispatchedViaCaldera).toBe(true)
    expect(dispatched.error).toBeUndefined()
    expect(JSON.parse(String((fetchMock.mock.calls[2]![1] as RequestInit).body)).status).toBe(-3)

    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ id: "link-3", status: -2 }),
    })
    const discarded = await calderaDecideLink(slot, "op-123", "link-3", "discard")
    expect(discarded.ok).toBe(true)
    expect(JSON.parse(String((fetchMock.mock.calls[3]![1] as RequestInit).body)).status).toBe(-2)

    // Kill operation
    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ id: "op-123", state: "cleanup" }),
    })
    const killed = await calderaKillOperation(slot, "op-123")
    expect(killed.ok).toBe(true)
  })

  it("approves a newly added paused ability link so an approved effect actually runs", async () => {
    const ex = createExerciseRecord({ name: "Ability Dispatch", createdBy: "admin" })
    const slot = createExerciseSlot({
      exerciseId: ex.id,
      name: "Blue Team 1",
      rangeId: "CAL3",
      calderaUrl: "http://10.6.99.10:8888",
      calderaApiKey: "caldera-red-secret",
      calderaTransport: "direct",
    })
    const fx = chooseExerciseEffect({
      exerciseId: ex.id,
      slotId: slot.id,
      catalogId: "caldera:ab-9",
      label: "Single ability",
      chosenBy: "red1",
      calderaOperationId: "op-9",
      calderaAbilityId: "ab-9",
      calderaAgentPaw: "paw-9",
    })
    const approvedFx = decideExerciseEffect({ effectId: fx.id, decidedBy: "white1", decision: "approve" })

    // Caldera link states (app/objects/secondclass/c_link.py): PAUSE=-1, EXECUTE=-3
    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ id: "link-9", paw: "paw-9", status: -1 }),
    })
    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ id: "link-9", paw: "paw-9", status: -3 }),
    })
    const dispatched = await dispatchApprovedEffectToCaldera(approvedFx, slot)
    expect(dispatched).toMatchObject({ dispatchedViaCaldera: true, calderaOperationId: "op-9", calderaLinkId: "link-9" })
    expect(dispatched.error).toBeUndefined()
    expect(fetchMock).toHaveBeenCalledTimes(2)
    const [approveUrl, approveInit] = fetchMock.mock.calls[1] as [string, RequestInit]
    expect(approveUrl).toBe("http://10.6.99.10:8888/api/v2/operations/op-9/links/link-9")
    expect(approveInit.method).toBe("PATCH")
    expect(JSON.parse(String(approveInit.body)).status).toBe(-3)

    fetchMock.mockReset()
    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ id: "link-10", paw: "paw-9", status: -1 }),
    })
    fetchMock.mockResolvedValueOnce({ ok: false, status: 500, text: async () => "boom" })
    const failed = await dispatchApprovedEffectToCaldera(approvedFx, slot)
    expect(failed.error).toBeTruthy()
  })

  it("caches reachable slot snapshots briefly and falls back to Caldera potential-links lookup on HTTP 400", async () => {
    const ex = createExerciseRecord({ name: "Snapshot & Fallback", createdBy: "admin" })
    const slot = createExerciseSlot({
      exerciseId: ex.id,
      name: "Blue Team 1",
      rangeId: "CAL4",
      calderaUrl: "http://10.7.99.10:8888",
      calderaApiKey: "caldera-red-secret",
      calderaTransport: "direct",
    })

    fetchMock
      .mockResolvedValueOnce({ ok: true, status: 200, text: async () => JSON.stringify([{ paw: "p1", host: "target01", platform: "linux" }]) })
      .mockResolvedValueOnce({ ok: true, status: 200, text: async () => JSON.stringify([{ adversary_id: "adv-1", name: "Hunter" }]) })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify([
            {
              ability_id: "ab-linux",
              name: "List Users",
              tactic: "discovery",
              technique_id: "T1087",
              executors: [{ platform: "linux", name: "sh" }],
            },
          ]),
      })
      .mockResolvedValueOnce({ ok: true, status: 200, text: async () => JSON.stringify([]) })

    const snap1 = await calderaFetchSlotSnapshot(slot)
    expect(snap1.reachable).toBe(true)
    expect(snap1.agents).toHaveLength(1)
    expect(snap1.abilities[0]?.platforms).toEqual(["linux"])
    expect(fetchMock).toHaveBeenCalledTimes(4)

    // Second call within TTL uses cache without extra HTTP calls
    const snap2 = await calderaFetchSlotSnapshot(slot)
    expect(snap2.agents).toHaveLength(1)
    expect(fetchMock).toHaveBeenCalledTimes(4)

    // Potential-link fallback when Caldera 5.x rejects minimal body with 400
    fetchMock.mockReset()
    fetchMock
      .mockResolvedValueOnce({ ok: false, status: 400, text: async () => "executor required" })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify([
            {
              paw: "p1",
              ability: { ability_id: "ab-linux" },
              executor: { name: "sh", platform: "linux", command: "id" },
              command: "aWQ=",
            },
          ]),
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ id: "link-resolved", paw: "p1", status: -1 }),
      })

    const added = await calderaAddPotentialLink(slot, "op-1", "p1", "ab-linux")
    expect(added.ok).toBe(true)
    expect(added.data?.id).toBe("link-resolved")
    expect(fetchMock).toHaveBeenCalledTimes(3)
    expect(JSON.parse(String((fetchMock.mock.calls[2]![1] as RequestInit).body)).executor.name).toBe("sh")

    // Ability + agent executor fallback when potential-links/{paw} omits the requested ability
    fetchMock.mockReset()
    fetchMock
      .mockResolvedValueOnce({ ok: false, status: 400, text: async () => "executor required" })
      .mockResolvedValueOnce({ ok: true, status: 200, text: async () => JSON.stringify([]) })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            ability_id: "ab-win",
            name: "Whoami",
            executors: [{ name: "psh", platform: "windows", command: "$env:username" }],
          }),
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ paw: "win1", host: "WS01", platform: "windows", executors: ["cmd", "psh"] }),
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ id: "link-win", paw: "win1", status: -1 }),
      })

    const addedWin = await calderaAddPotentialLink(slot, "op-1", "win1", "ab-win")
    expect(addedWin.ok).toBe(true)
    expect(addedWin.data?.id).toBe("link-win")
    expect(JSON.parse(String((fetchMock.mock.calls[4]![1] as RequestInit).body)).executor.name).toBe("psh")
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
})

