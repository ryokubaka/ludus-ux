import { mkdtempSync, rmSync } from "fs"
import os from "os"
import path from "path"
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest"
import { getDb, resetDbForTests } from "@/lib/core/db"
import { calderaListOperations, invalidateCalderaSlotSnapshotCache } from "@/lib/exercise/caldera-client"
import {
  holdExerciseCaldera,
  maintainExerciseEffects,
  proposeExerciseEffect,
  releaseExerciseCaldera,
  sendApprovedExerciseEffect,
  stopExerciseCaldera,
  stopExerciseEffect,
  syncCalderaOutcomes,
  type EffectProposal,
} from "@/lib/exercise/effect-actions"
import { fakeCaldera } from "@/lib/exercise/fixtures/fake-caldera"
import { createExerciseScenarioVersion } from "@/lib/exercise/gateway-store"
import {
  claimExerciseEffectForSend,
  createExerciseRecord,
  createExerciseSlot,
  decideExerciseEffect,
  getExerciseEffect,
  getExerciseGradeForEffect,
  getExerciseRecord,
  updateExerciseLifecycle,
  updateExerciseSettings,
  upsertExerciseVm,
} from "@/lib/exercise/store"
import type { ExerciseSlot } from "@/lib/exercise/types"

const fetchMock = vi.hoisted(() => vi.fn())
vi.mock("@/lib/ludus/ludus-fetch", () => ({ ludusFetch: (...args: unknown[]) => fetchMock(...args) }))

const SCENARIO = `
name: Markers
effects:
  - id: marker
    label: Place marker
    caldera: { ability_id: ab-marker }
    check: { kind: linux_file_exists, file_path: /var/tmp/exercise-marker-a.txt }
  - id: named
    label: Place named marker
    default_params: { filePath: /var/tmp/one }
    caldera: { ability_id: ab-param, facts: { marker.path: "{filePath}" } }
    check: { kind: linux_file_exists, file_path: /var/tmp/one }
  - id: remote
    label: Marker from hmi
    target_host: sim
    caldera: { ability_id: ab-marker, host: hmi }
    check: { kind: modbus_register_changed, modbus_register: 2 }
  - id: fixed
    label: Fixed marker
    default_params: { filePath: /var/tmp/exercise-marker-a.txt }
    caldera: { ability_id: ab-marker }
    check: { kind: linux_file_exists, file_path: /var/tmp/exercise-marker-a.txt }
  - id: byhand
    label: By hand
`

const dir = mkdtempSync(path.join(os.tmpdir(), "lux-effects-"))
process.env.DATA_DIR = dir
afterAll(() => {
  resetDbForTests()
  rmSync(dir, { recursive: true, force: true })
})

let caldera: ReturnType<typeof fakeCaldera>
let exId: string
let alpha: ExerciseSlot
let bravo: ExerciseSlot

beforeEach(() => {
  resetDbForTests()
  for (const suffix of ["", "-wal", "-shm"]) rmSync(path.join(dir, `ludus-ux.db${suffix}`), { force: true })
  invalidateCalderaSlotSnapshotCache()
  caldera = fakeCaldera()
  caldera.addAgent("pa", "target01", "exa-blue")
  caldera.addAgent("ph", "hmi", "exa-blue")
  caldera.addAgent("pb", "target01", "exb-blue")
  fetchMock.mockReset().mockImplementation(caldera.fetch)
  const scenario = createExerciseScenarioVersion({ yamlContent: SCENARIO, createdBy: "admin", status: "approved" })
  exId = createExerciseRecord({ name: "Ex", scenarioId: scenario.id, createdBy: "admin" }).id
  updateExerciseSettings(exId, { controlCalderaUrl: "http://10.1.99.10:8888", controlCalderaApiKey: "k", controlCalderaTransport: "direct" })
  alpha = createExerciseSlot({ exerciseId: exId, name: "Alpha", rangeId: "EXA" })
  bravo = createExerciseSlot({ exerciseId: exId, name: "Bravo", rangeId: "EXB" })
  const vm = (slot: ExerciseSlot, proxmoxId: number, host: string, roleTag: string) =>
    upsertExerciseVm({ exerciseId: exId, slotId: slot.id, proxmoxId, name: `${slot.rangeId}-${host}`, hostname: host, cell: "blue", os: "linux", roleTag, ip: `10.2.40.${proxmoxId % 100}` })
  vm(alpha, 101, "target01", "target")
  vm(alpha, 102, "hmi", "hmi")
  vm(alpha, 103, "sim", "sim")
  vm(alpha, 104, "lonely", "target")
  vm(bravo, 201, "target01", "target")
  updateExerciseLifecycle(exId, "start")
})

const propose = (over: Partial<EffectProposal> = {}) =>
  proposeExerciseEffect({ exerciseId: exId, slotId: alpha.id, catalogId: "marker", chosenBy: "red1", targetProxmoxId: 101, params: null, ...over })
const approved = async (over: Partial<EffectProposal> = {}) =>
  decideExerciseEffect({ effectId: (await propose(over)).id, decidedBy: "white1", decision: "approve" })

describe("automated effects", () => {
  it("finds the agent from the target VM and runs the ability", async () => {
    const fx = await approved()
    expect(fx).toMatchObject({ calderaAgentPaw: "pa", calderaHost: "target01", calderaCommand: "touch /var/tmp/exercise-marker-a.txt" })
    expect(await sendApprovedExerciseEffect(fx.id, "red1")).toMatchObject({ ok: true, dispatchedViaCaldera: true })
    expect(caldera.operations).toMatchObject([{ group: "exa-blue", chain: [{ paw: "pa", status: -3 }] }])
    expect(getExerciseGradeForEffect(fx.id)?.status).toBe("awaiting")

    caldera.operations[0]!.chain[0]!.status = 1
    await maintainExerciseEffects(getExerciseRecord(exId)!)
    expect(getExerciseEffect(fx.id)?.calderaLinkStatus).toBe(1)
  })

  it("closes an effect's operation once its step is done and keeps the effect gradable", async () => {
    const done = await approved()
    const queued = await approved({ catalogId: "fixed" })
    await sendApprovedExerciseEffect(done.id, "red1")
    await sendApprovedExerciseEffect(queued.id, "red1")
    const other = caldera.addOperation({ id: "manual", group: "exa-blue", adversary: { adversary_id: "ad-hoc" }, chain: [{ id: "m1", paw: "pa", status: 0 }] })
    const [first, second] = caldera.operations
    first!.chain[0]!.status = 0
    // The panel may record the outcome before upkeep runs.
    syncCalderaOutcomes(alpha, caldera.operations)
    await maintainExerciseEffects(getExerciseRecord(exId)!)
    expect([first!.state, second!.state, other.state]).toEqual(["finished", "running", "running"])
    expect(getExerciseEffect(done.id)).toMatchObject({ status: "sent", calderaLinkStatus: 0 })
    expect(getExerciseGradeForEffect(done.id)?.status).toBe("awaiting")

    second!.chain[0]!.status = 1
    second!.state = "paused"
    await maintainExerciseEffects(getExerciseRecord(exId)!)
    expect(second!.state).toBe("paused")
    second!.state = "running"
    await maintainExerciseEffects(getExerciseRecord(exId)!)
    expect(second!.state).toBe("finished")

    caldera.calls.length = 0
    await maintainExerciseEffects(getExerciseRecord(exId)!)
    expect(caldera.calls).toEqual([])
    expect((await stopExerciseEffect(getExerciseEffect(done.id)!, "white1", "test")).warning).toBeUndefined()
  })

  it("passes parameters as facts and runs from another host when the scenario says so", async () => {
    const fx = await approved({ catalogId: "named", params: { filePath: "/var/tmp/two" } })
    expect(fx.calderaCommand).toBe("touch /var/tmp/two")
    await sendApprovedExerciseEffect(fx.id, "red1")
    expect(caldera.facts).toEqual([{ trait: "marker.path", value: "/var/tmp/two", source: caldera.operations[0]!.id }])
    expect(caldera.operations[0]!.chain[0]!.command).toBe("touch /var/tmp/two")
    await expect(propose({ catalogId: "named", params: { filePath: "/tmp/x;id" } })).rejects.toThrow(/characters/)
    await expect(propose({ catalogId: "fixed", params: { filePath: "/tmp/x" } })).rejects.toThrow(/fixed/)

    const remote = await approved({ catalogId: "remote", targetProxmoxId: 103 })
    expect(remote).toMatchObject({ targetProxmoxId: 103, calderaAgentPaw: "ph" })
    expect(await sendApprovedExerciseEffect(remote.id, "red1")).toMatchObject({ ok: true })
  })

  it("never records an automated effect that could not run", async () => {
    await expect(propose({ targetProxmoxId: 104 })).rejects.toThrow(/No Caldera agent/)
    await expect(propose({ targetProxmoxId: null })).rejects.toThrow(/target VM/)
    const fx = await approved()
    caldera.agents.splice(0, 1)
    expect(await sendApprovedExerciseEffect(fx.id, "red1")).toMatchObject({ ok: false, status: 409 })
    expect(getExerciseEffect(fx.id)?.status).toBe("approved")

    updateExerciseSettings(exId, { controlCalderaApiKey: null })
    expect(await sendApprovedExerciseEffect(fx.id, "red1")).toMatchObject({ ok: false })
    await expect(propose()).rejects.toThrow(/not connected/)
    expect(getExerciseGradeForEffect(fx.id)).toBeNull()
  })

  it("records automated scenario effects by hand in manual mode", async () => {
    updateExerciseSettings(exId, { redOpsMode: "manual" })
    const fx = await approved()
    expect(fx.calderaAbilityId).toBeNull()
    expect(await sendApprovedExerciseEffect(fx.id, "red1")).toMatchObject({ ok: true, dispatchedViaCaldera: false })
  })
})

describe("binding approval to what runs", () => {
  it("takes label and target from the server and refuses smuggled Caldera fields", async () => {
    expect((await propose({ label: "Harmless" })).label).toBe("Place marker")
    await expect(propose({ calderaAbilityId: "ab-param" })).rejects.toThrow(/come from the scenario/)
    await expect(propose({ catalogId: "manual:x", calderaAgentPaw: "pb" })).rejects.toThrow(/come from the scenario/)
    await expect(propose({ catalogId: "caldera:x", calderaLinkId: "l", calderaOperationId: "o" })).rejects.toThrow(/Caldera panel/)
    await expect(propose({ catalogId: "caldera:ab-marker", calderaAbilityId: "ab-marker", calderaAgentPaw: "pb" })).rejects.toThrow(/does not belong/)

    const fx = await propose({ catalogId: "caldera:whatever", label: "Identify user", calderaAbilityId: "ab-marker", calderaAgentPaw: "pa", targetProxmoxId: 201 })
    expect(fx).toMatchObject({ label: "Create marker file", mitreTechnique: "T1059", targetProxmoxId: 101 })
  })

  it("refuses to send a step of another team or a command changed after approval", async () => {
    caldera.addOperation({ id: "op-b", group: "exb-blue", chain: [{ id: "lb", paw: "pb", status: -1 }] })
    const fx = await approved()
    getDb().prepare("UPDATE exercise_effects SET caldera_operation_id = 'op-b', caldera_link_id = 'lb' WHERE id = ?").run(fx.id)
    expect(await sendApprovedExerciseEffect(fx.id, "red1")).toMatchObject({ ok: false, status: 502 })
    expect(caldera.operations[0]!.chain[0]!.status).toBe(-1)

    const other = await approved()
    caldera.abilities[0]!.executors![0]!.command = "touch /var/tmp/other"
    expect(await sendApprovedExerciseEffect(other.id, "red1")).toMatchObject({ ok: false })
    expect(caldera.operations).toHaveLength(1)
  })
})

describe("sending once", () => {
  it("runs one of two simultaneous sends", async () => {
    const fx = await approved()
    const results = await Promise.all([sendApprovedExerciseEffect(fx.id, "red1"), sendApprovedExerciseEffect(fx.id, "red2")])
    expect(results.filter((r) => r.ok)).toHaveLength(1)
    expect(caldera.operations).toHaveLength(1)
  })

  it("stops what it started when the effect is stopped or the exercise pauses mid-send", async () => {
    const fx = await approved()
    caldera.state.before = (call) => {
      if (call.startsWith("PATCH")) {
        caldera.state.before = null
        void stopExerciseEffect(fx, "white1", "stop")
      }
    }
    expect(await sendApprovedExerciseEffect(fx.id, "red1")).toMatchObject({ ok: false })
    expect(getExerciseEffect(fx.id)?.status).toBe("killed")
    expect(caldera.operations[0]!.state).toBe("finished")

    const next = await approved()
    caldera.state.before = (call) => {
      if (call.startsWith("PATCH")) updateExerciseLifecycle(exId, "pause")
    }
    expect(await sendApprovedExerciseEffect(next.id, "red1")).toMatchObject({ ok: false })
    expect(caldera.operations[1]!.state).toBe("finished")
  })

  it("settles a send a restart interrupted", async () => {
    const fx = await approved()
    claimExerciseEffectForSend(fx.id, "red1")
    getDb().prepare("UPDATE exercise_effects SET sending_at = 1 WHERE id = ?").run(fx.id)
    await maintainExerciseEffects(getExerciseRecord(exId)!)
    expect(getExerciseEffect(fx.id)?.status).toBe("failed")
  })
})

describe("the clock and Caldera", () => {
  it("sends only while running and accepts nothing after the end", async () => {
    const fx = await approved({ catalogId: "byhand" })
    updateExerciseLifecycle(exId, "pause")
    expect(await sendApprovedExerciseEffect(fx.id, "red1")).toMatchObject({ ok: false, error: expect.stringMatching(/paused/) })
    updateExerciseLifecycle(exId, "end")
    await expect(propose()).rejects.toThrow(/ended/)
  })

  it("holds queued steps on pause, releases them on resume, and stops all on end", async () => {
    const fx = await approved()
    await sendApprovedExerciseEffect(fx.id, "red1")
    const op = caldera.operations[0]!
    const waiting = caldera.addOperation({ id: "w", group: "exa-blue", chain: [{ id: "lw", paw: "pa", status: -1 }] })

    expect(await holdExerciseCaldera(exId)).toEqual([])
    expect(op).toMatchObject({ state: "paused", chain: [{ status: -1 }] })
    expect(await releaseExerciseCaldera(exId)).toEqual([])
    expect(op).toMatchObject({ state: "running", chain: [{ status: -3 }] })
    expect(waiting.chain[0]!.status).toBe(-1)

    expect(await stopExerciseCaldera(exId)).toEqual([])
    expect(caldera.operations.map((o) => o.state)).toEqual(["finished", "finished"])
  })
})

describe("stopping", () => {
  it("discards one step of a shared operation and leaves the rest", async () => {
    const op = caldera.addOperation({ id: "s", group: "exa-blue", chain: [{ id: "a", paw: "pa", status: -1 }, { id: "b", paw: "pa", status: -3 }] })
    const fx = await approved()
    getDb().prepare("UPDATE exercise_effects SET caldera_operation_id = 's', caldera_link_id = 'a' WHERE id = ?").run(fx.id)
    await stopExerciseEffect(getExerciseEffect(fx.id)!, "white1", "stop")
    expect(op).toMatchObject({ state: "running", chain: [{ status: -2 }, { status: -3 }] })
  })

  it("keeps a team's operations visible behind many of another team's", async () => {
    caldera.addOperation({ id: "mine", group: "exa-blue" })
    for (let i = 0; i < 40; i++) caldera.addOperation({ id: `b${i}`, group: "exb-blue", state: "finished" })
    expect((await calderaListOperations(alpha)).data?.map((o) => o.id)).toEqual(["mine"])
  })
})
