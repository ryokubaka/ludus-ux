import { mkdtempSync, rmSync } from "fs"
import os from "os"
import path from "path"
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest"
import { resetDbForTests } from "@/lib/core/db"
import { classifyLudusVmForExercise } from "@/lib/exercise/slot-lifecycle"
import {
  calderaCreateManualOperation,
  calderaDecideLink,
  calderaKillOperation,
  dispatchApprovedEffectToCaldera,
} from "@/lib/exercise/caldera-client"
import {
  chooseExerciseEffect,
  createExerciseRecord,
  createExerciseSlot,
  decideExerciseEffect,
} from "@/lib/exercise/store"

const fetchMock = vi.fn()
vi.mock("@/lib/ludus/ludus-fetch", () => ({
  ludusFetch: (...args: unknown[]) => fetchMock(...args),
}))

const prevData = process.env.DATA_DIR
const dirs: string[] = []

beforeEach(() => {
  fetchMock.mockReset()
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
    expect(classifyLudusVmForExercise({ name: "CPT1-caldera", ip: "10.2.99.10" })).toEqual({
      cell: "red",
      zone: "red",
      os: "linux",
      roleTag: "caldera",
      vlan: 99,
    })
    expect(classifyLudusVmForExercise({ name: "CPT1-kali01", ip: "10.2.99.1" })).toEqual({
      cell: "red",
      zone: "red",
      os: "linux",
      roleTag: "kali",
      vlan: 99,
    })
    expect(classifyLudusVmForExercise({ name: "CPT1-dc01", ip: "10.2.10.10" })).toEqual({
      cell: "blue",
      zone: "it",
      os: "windows",
      roleTag: "dc",
      vlan: 10,
    })
    expect(classifyLudusVmForExercise({ name: "CPT1-so", ip: "10.2.20.20" })).toEqual({
      cell: "blue",
      zone: "soc",
      os: "linux",
      roleTag: "so",
      vlan: 20,
    })
    expect(classifyLudusVmForExercise({ name: "CPT1-plc", ip: "10.2.40.20" })).toEqual({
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
})

