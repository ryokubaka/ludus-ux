import { mkdtempSync, rmSync } from "fs"
import os from "os"
import path from "path"
import { NextRequest } from "next/server"
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest"
import { PATCH as patchInject } from "@/app/api/exercise/[id]/injects/route"
import { getDb, resetDbForTests } from "@/lib/core/db"
import {
  authenticateGatewayToken,
  createExerciseGateway,
  createExerciseScenarioVersion,
  decideGatewayProposal,
  enqueueGatewayWork,
  pullGatewayWork,
  reviewExerciseScenario,
  scenarioReviewDenial,
  setExerciseGatewayPlugState,
  submitGatewayProposal,
} from "@/lib/exercise/gateway-store"
import { computeExerciseScoreboard } from "@/lib/exercise/grading-engine"
import { DEFAULT_TRAINING_SCENARIO_YAML } from "@/lib/exercise/scenario"
import {
  approveAndSendExerciseEffect,
  chooseExerciseEffect,
  createExerciseInject,
  createExerciseRecord,
  createExerciseSlot,
  decideExerciseEffect,
  deleteExerciseSlot,
  getExerciseControlCalderaApiKey,
  getExerciseMember,
  getExerciseRecord,
  getCatalogForExercise,
  getExerciseSlotCalderaApiKey,
  killExerciseEffect,
  listExerciseGrades,
  listExerciseInjects,
  listExerciseSlots,
  listExerciseVms,
  recordExerciseGrade,
  sendExerciseEffect,
  setExerciseMember,
  updateExerciseInjectStatus,
  updateExerciseSettings,
  updateExerciseLifecycle,
  upsertExerciseVm,
} from "@/lib/exercise/store"
import { computeExerciseElapsedMs } from "@/lib/exercise/types"

vi.mock("@/lib/session/require-session", () => ({
  requireSession: async () => ({ ok: true, session: {} }),
  parseJsonBody: (request: NextRequest) => request.json(),
}))
vi.mock("@/lib/exercise/enabled", () => ({ exerciseDisabledResponse: () => null }))
vi.mock("@/lib/lux/lux-api-audit", () => ({ logLuxRouteAction: vi.fn() }))
vi.mock("@/lib/exercise/actor", () => ({
  resolveExerciseActor: async (_session: unknown, request: NextRequest) => ({
    username: request.headers.get("x-test-user"), isAdmin: false, impersonating: false,
  }),
}))

const prevData = process.env.DATA_DIR
const dirs: string[] = []

beforeEach(() => {
  resetDbForTests()
  const dir = mkdtempSync(path.join(os.tmpdir(), "lux-exercise-"))
  dirs.push(dir)
  process.env.DATA_DIR = dir
})

afterAll(() => {
  resetDbForTests()
  if (prevData === undefined) delete process.env.DATA_DIR
  else process.env.DATA_DIR = prevData
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
})

function seed() {
  const exercise = createExerciseRecord({ name: "Exercise 1", rangeId: "EX1", createdBy: "admin" })
  const slot = listExerciseSlots(exercise.id)[0]!
  setExerciseMember(exercise.id, "blue1", "blue", slot.id)
  setExerciseMember(exercise.id, "red1", "red")
  setExerciseMember(exercise.id, "white1", "white")
  upsertExerciseVm({ exerciseId: exercise.id, slotId: slot.id, proxmoxId: 101, name: "blue-dc", cell: "blue" })
  upsertExerciseVm({ exerciseId: exercise.id, slotId: slot.id, proxmoxId: 201, name: "red-kali", cell: "red" })
  return { exercise, slot }
}

describe("Exercise effect hold, slots, scenarios, clock, injects, and gateway inbox", () => {
  it("checks visibility before allowing a responder or manager to rescind through PATCH", async () => {
    const { exercise, slot } = seed()
    const other = createExerciseSlot({ exerciseId: exercise.id, name: "Other", rangeId: "EX2" })
    setExerciseMember(exercise.id, "blue2", "blue", other.id)
    setExerciseMember(exercise.id, "white2", "white", other.id)
    const createAcknowledged = (slotId: string | null) => {
      const inj = createExerciseInject({
        exerciseId: exercise.id, slotId, audience: "blue", title: "Attendance",
        body: "Confirm attendance.", createdBy: "white1", deliverImmediately: true,
      })
      return updateExerciseInjectStatus(exercise.id, inj.id, "acknowledge", "blue1")
    }
    const rescind = (username: string, injectId: string) => patchInject(
      new NextRequest(`http://localhost/api/exercise/${exercise.id}/injects`, {
        method: "PATCH", headers: { "x-test-user": username },
        body: JSON.stringify({ action: "rescind_ack", injectId }),
      }),
      { params: Promise.resolve({ id: exercise.id }) },
    )
    const shared = createAcknowledged(null)
    expect((await rescind("blue2", shared.id)).status).toBe(403)
    const response = await rescind("blue1", shared.id)
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({
      inject: { id: shared.id, status: "delivered", acknowledgedBy: null, acknowledgedAt: null },
    })
    const scoped = createAcknowledged(slot.id)
    expect((await rescind("white2", scoped.id)).status).toBe(404)
    expect((await rescind("white1", scoped.id)).status).toBe(200)
    expect((await rescind("white1", scoped.id)).status).toBe(400)
  })

  it("clears only a current acknowledgement and keeps the original delivery time", () => {
    const { exercise, slot } = seed()
    const { id } = createExerciseInject({
      exerciseId: exercise.id, slotId: slot.id, title: "Check in", body: "Confirm attendance.", audience: "blue", createdBy: "white1",
    })
    const rescind = () => updateExerciseInjectStatus(exercise.id, id, "rescind_ack", "white1")
    expect(rescind).toThrow(/delivered/)
    const delivered = updateExerciseInjectStatus(exercise.id, id, "deliver", "white1")
    expect(rescind).toThrow(/acknowledgement/)
    const first = updateExerciseInjectStatus(exercise.id, id, "acknowledge", "Blue1")
    expect(updateExerciseInjectStatus(exercise.id, id, "acknowledge", "blue2")).toEqual(first)
    expect(updateExerciseInjectStatus(exercise.id, id, "rescind_ack", "blue1", first)).toMatchObject({
      acknowledgedBy: null, acknowledgedAt: null, status: "delivered", deliveredAt: delivered.deliveredAt,
    })
    expect(rescind).toThrow(/acknowledgement/)
    const second = updateExerciseInjectStatus(exercise.id, id, "acknowledge", "blue2")
    expect(() => updateExerciseInjectStatus(exercise.id, id, "rescind_ack", "blue1", first)).toThrow(/current/)
    expect(listExerciseInjects(exercise.id)).toEqual([second])
    expect(rescind().acknowledgedBy).toBeNull()
    updateExerciseInjectStatus(exercise.id, id, "acknowledge", "blue1")
    updateExerciseInjectStatus(exercise.id, id, "cancel", "white1")
    expect(rescind).toThrow(/delivered/)
    expect(updateExerciseInjectStatus(exercise.id, id, "deliver", "white1").acknowledgedAt).toBeNull()
  })

  it("keeps a chosen effect pending and refuses to send it", () => {
    const { exercise, slot } = seed()
    const effect = chooseExerciseEffect({
      exerciseId: exercise.id,
      slotId: slot.id,
      catalogId: "disable-blue-service",
      chosenBy: "red1",
      targetProxmoxId: 101,
    })
    expect(effect.status).toBe("pending")
    expect(() => sendExerciseEffect(effect.id)).toThrow(/unapproved/)
    expect(listExerciseGrades(exercise.id)).toEqual([])
  })

  it("does not send a rejected effect", () => {
    const { exercise, slot } = seed()
    const effect = chooseExerciseEffect({
      exerciseId: exercise.id,
      slotId: slot.id,
      catalogId: "drop-blue-file",
      chosenBy: "red1",
      targetProxmoxId: 101,
    })
    decideExerciseEffect({ effectId: effect.id, decidedBy: "white1", decision: "reject" })
    expect(() => sendExerciseEffect(effect.id)).toThrow(/unapproved/)
    expect(listExerciseGrades(exercise.id)).toEqual([])
  })

  it("records a checked grade as awaiting when an approved effect is sent and allows blocking", () => {
    const { exercise, slot } = seed()
    const effect = chooseExerciseEffect({
      exerciseId: exercise.id,
      slotId: slot.id,
      catalogId: "create-blue-account",
      chosenBy: "red1",
      targetProxmoxId: 101,
    })
    const sent = approveAndSendExerciseEffect(effect.id, "white1")
    expect(sent.status).toBe("sent")
    const grades = listExerciseGrades(exercise.id)
    expect(grades).toHaveLength(1)
    expect(grades[0]?.status).toBe("awaiting")
    const blocked = recordExerciseGrade({
      exerciseId: exercise.id,
      effectId: sent.id,
      status: "blocked",
      recordedBy: "white1",
      note: "Blue restored the account.",
    })
    expect(blocked.status).toBe("blocked")
  })

  it("kills a pending effect but keeps a landed effect sent so its score and history remain", () => {
    const { exercise, slot } = seed()
    const pending = chooseExerciseEffect({
      exerciseId: exercise.id,
      slotId: slot.id,
      catalogId: "disable-blue-service",
      chosenBy: "red1",
      targetProxmoxId: 101,
    })
    expect(killExerciseEffect(pending.id, "white1", "Stop it.").status).toBe("killed")

    const landed = approveAndSendExerciseEffect(
      chooseExerciseEffect({
        exerciseId: exercise.id,
        slotId: slot.id,
        catalogId: "create-blue-account",
        chosenBy: "red1",
        targetProxmoxId: 101,
      }).id,
      "white1",
    )
    recordExerciseGrade({ exerciseId: exercise.id, effectId: landed.id, status: "in_effect", recordedBy: "grading-engine", source: "auto" })
    const before = computeExerciseScoreboard(exercise.id)[0]!
    expect(before.effectsInEffect).toBe(1)

    const afterKill = killExerciseEffect(landed.id, "white1", "Caldera op stopped.")
    expect(afterKill.status).toBe("sent")
    expect(afterKill.sentAt).toBe(landed.sentAt)
    expect(afterKill.errorMessage).toBe("Caldera op stopped.")
    const after = computeExerciseScoreboard(exercise.id)[0]!
    expect(after.effectsInEffect).toBe(1)
    expect(after.currentScore).toBe(before.currentScore)
  })

  it("limits non-admin scenario review to unattached or self-controlled scenarios without custom scripts", () => {
    const exA = createExerciseRecord({ name: "A", createdBy: "admin" })
    const exB = createExerciseRecord({ name: "B", createdBy: "admin" })
    setExerciseMember(exA.id, "ctl-a", "control")
    const usedByB = createExerciseScenarioVersion({
      yamlContent: DEFAULT_TRAINING_SCENARIO_YAML,
      createdBy: "admin",
      status: "approved",
    })
    updateExerciseSettings(exB.id, { scenarioId: usedByB.id })
    expect(
      scenarioReviewDenial({ isAdmin: false, username: "ctl-a", scenarioId: usedByB.id, status: "archived" }),
    ).toMatch(/do not control/)
    expect(scenarioReviewDenial({ isAdmin: true, username: "admin", scenarioId: usedByB.id, status: "archived" })).toBeNull()

    const slotA = createExerciseSlot({ exerciseId: exA.id, name: "Blue Team 1", rangeId: "SCOPEA" })
    setExerciseMember(exA.id, "ctl-scoped", "control", slotA.id)
    const usedByA = createExerciseScenarioVersion({
      yamlContent: DEFAULT_TRAINING_SCENARIO_YAML,
      createdBy: "admin",
      status: "approved",
    })
    updateExerciseSettings(exA.id, { scenarioId: usedByA.id })
    expect(
      scenarioReviewDenial({ isAdmin: false, username: "ctl-scoped", scenarioId: usedByA.id, status: "archived" }),
    ).toMatch(/do not control/)
    expect(
      scenarioReviewDenial({ isAdmin: false, username: "ctl-a", scenarioId: usedByA.id, status: "archived" }),
    ).toBeNull()

    const unattached = createExerciseScenarioVersion({ yamlContent: DEFAULT_TRAINING_SCENARIO_YAML, createdBy: "ctl-a" })
    expect(
      scenarioReviewDenial({ isAdmin: false, username: "ctl-a", scenarioId: unattached.id, status: "approved" }),
    ).toBeNull()

    const scripted = createExerciseScenarioVersion({
      yamlContent: [
        'name: "Scripted"',
        "effects:",
        '  - id: "run-script"',
        '    label: "Run script"',
        "    check:",
        '      kind: "custom_sh"',
        '      command: "id"',
      ].join("\n"),
      createdBy: "ctl-a",
    })
    expect(
      scenarioReviewDenial({ isAdmin: false, username: "ctl-a", scenarioId: scripted.id, status: "approved" }),
    ).toMatch(/LUX admin/)
    expect(
      scenarioReviewDenial({ isAdmin: false, username: "ctl-a", scenarioId: scripted.id, status: "archived" }),
    ).toBeNull()
    expect(scenarioReviewDenial({ isAdmin: true, username: "admin", scenarioId: scripted.id, status: "approved" })).toBeNull()
  })

  it("removes slot-scoped red, white, and control members with their deleted slot instead of unscoping them", () => {
    const ex = createExerciseRecord({ name: "Slot delete", createdBy: "admin" })
    const slotA = createExerciseSlot({ exerciseId: ex.id, name: "Blue Team 1", rangeId: "DELA" })
    const slotB = createExerciseSlot({ exerciseId: ex.id, name: "Blue Team 2", rangeId: "DELB" })
    setExerciseMember(ex.id, "ctl-b", "control", slotB.id)
    setExerciseMember(ex.id, "white-b", "white", slotB.id)
    setExerciseMember(ex.id, "blue-b", "blue", slotB.id)
    setExerciseMember(ex.id, "ctl-all", "control")
    setExerciseMember(ex.id, "blue-a", "blue", slotA.id)

    expect(deleteExerciseSlot(slotB.id)).toBe(true)
    expect(getExerciseMember(ex.id, "ctl-b")).toBeNull()
    expect(getExerciseMember(ex.id, "white-b")).toBeNull()
    expect(getExerciseMember(ex.id, "blue-b")?.slotId).toBeNull()
    expect(getExerciseMember(ex.id, "ctl-all")?.slotId).toBeNull()
    expect(getExerciseMember(ex.id, "blue-a")?.slotId).toBe(slotA.id)
  })

  it("encrypts per-slot Caldera API keys at rest and enforces unique proxmoxId across slots", () => {
    const { exercise } = seed()
    const slot2 = createExerciseSlot({
      exerciseId: exercise.id,
      name: "Blue Team 2",
      rangeId: "EX2",
      calderaUrl: "http://10.2.99.10:8888",
      calderaApiKey: "SUPER-SECRET-CALDERA-KEY",
      calderaTransport: "guest_agent",
    })
    expect(slot2.calderaHasApiKey).toBe(true)
    expect(getExerciseSlotCalderaApiKey(slot2.id)).toBe("SUPER-SECRET-CALDERA-KEY")
    expect(() =>
      upsertExerciseVm({
        exerciseId: exercise.id,
        slotId: slot2.id,
        proxmoxId: 101, // already mapped in slot 1
        name: "dup-vm",
        cell: "blue",
      }),
    ).toThrow(/already mapped/)
  })

  it("versions YAML scenarios, runs clock lifecycle, and manages injects", () => {
    const sc1 = createExerciseScenarioVersion({
      yamlContent: DEFAULT_TRAINING_SCENARIO_YAML,
      createdBy: "admin",
    })
    const sc2 = createExerciseScenarioVersion({
      slug: sc1.slug,
      yamlContent: DEFAULT_TRAINING_SCENARIO_YAML,
      createdBy: "admin",
    })
    expect(sc1.version).toBe(1)
    expect(sc2.version).toBe(2)
    const approved = reviewExerciseScenario({ scenarioId: sc2.id, status: "approved", reviewedBy: "white1" })
    expect(approved.status).toBe("approved")

    const ex = createExerciseRecord({ name: "Scenario Run", rangeId: "SC1", scenarioId: approved.id, createdBy: "admin" })
    expect(listExerciseInjects(ex.id).length).toBeGreaterThanOrEqual(3)

    const started = updateExerciseLifecycle(ex.id, "start")
    expect(started.status).toBe("running")
    expect(started.clockRunning).toBe(true)
    expect(computeExerciseElapsedMs(started, (started.clockStartedAt ?? Date.now()) + 5000)).toBe(5000)
    const paused = updateExerciseLifecycle(ex.id, "pause")
    expect(paused.status).toBe("paused")
    expect(paused.clockRunning).toBe(false)

    const customInj = createExerciseInject({
      exerciseId: ex.id,
      title: "Ad-hoc inject",
      body: "Check DC01 logs",
      audience: "blue",
      createdBy: "white1",
      deliverImmediately: true,
    })
    setExerciseMember(ex.id, "blue1", "blue")
    const acked = updateExerciseInjectStatus(ex.id, customInj.id, "acknowledge", "blue1")
    expect(acked.acks).toMatchObject([{ acknowledgedBy: "blue1" }])

    const other = createExerciseRecord({ name: "Other", rangeId: "SC2", createdBy: "admin" })
    expect(() => updateExerciseInjectStatus(other.id, customInj.id, "cancel", "white1")).toThrow(/Inject not found/)
    expect(listExerciseInjects(ex.id).find((i) => i.id === customInj.id)?.status).toBe("delivered")
  })

  it("allows attaching any non-archived scenario immediately, locks changes while running, and blocks archived scenarios", () => {
    const saved = createExerciseScenarioVersion({ yamlContent: DEFAULT_TRAINING_SCENARIO_YAML, createdBy: "control1" })
    const ex = createExerciseRecord({ name: "Saved run", scenarioId: saved.id, createdBy: "admin" })
    expect(getCatalogForExercise(ex.id).length).toBeGreaterThan(0)

    // While running, neither detaching/switching nor archiving the active scenario is allowed
    updateExerciseLifecycle(ex.id, "start")
    expect(() => updateExerciseSettings(ex.id, { scenarioId: null })).toThrow(/Pause the exercise/)
    expect(() =>
      reviewExerciseScenario({ scenarioId: saved.id, status: "archived", reviewedBy: "admin" }),
    ).toThrow(/Pause running exercise/)

    // Pausing re-enables switching and archiving
    updateExerciseLifecycle(ex.id, "pause")
    reviewExerciseScenario({ scenarioId: saved.id, status: "archived", reviewedBy: "control1" })
    expect(getCatalogForExercise(ex.id)).toEqual([])
    expect(() =>
      createExerciseRecord({ name: "Archived run", scenarioId: saved.id, createdBy: "admin" }),
    ).toThrow(/archived/)
    expect(() => updateExerciseSettings(ex.id, { scenarioId: saved.id })).toThrow(/archived/)
  })

  it("enforces Gateway Inbox token auth, caps, unplug switch, and proposal review", () => {
    const { gateway, token } = createExerciseGateway({
      name: "mini-pc-gw",
      maxProposalsPerHour: 2,
      maxPayloadBytes: 10_000,
      createdBy: "admin",
    })

    const okAuth = authenticateGatewayToken(token)
    expect(okAuth.ok).toBe(true)

    enqueueGatewayWork({ gatewayId: gateway.id, kind: "scenario_fetch", title: "Pull OT scenario", createdBy: "admin" })
    const pulled = pullGatewayWork(gateway.id)
    expect(pulled).toHaveLength(1)
    expect(pulled[0]?.status).toBe("pulled")

    const p1 = submitGatewayProposal({
      gateway,
      kind: "scenario",
      title: "Proposed scenario",
      payloadText: DEFAULT_TRAINING_SCENARIO_YAML,
    })
    submitGatewayProposal({
      gateway,
      kind: "inject",
      title: "Inject 2",
      payloadText: "Check firewall logs",
    })
    // 3rd proposal exceeds hourly rate cap (2/hour)
    expect(() =>
      submitGatewayProposal({
        gateway,
        kind: "inject",
        title: "Over cap",
        payloadText: "Too many",
      }),
    ).toThrow(/rate cap/)

    const accepted = decideGatewayProposal({ proposalId: p1.id, decision: "accept", decidedBy: "white1" })
    expect(accepted.proposal.status).toBe("accepted")
    expect(accepted.createdScenarioId).toBeTruthy()

    // Unplug immediately blocks authentication
    setExerciseGatewayPlugState(gateway.id, true, "admin")
    const blockedAuth = authenticateGatewayToken(token)
    expect(blockedAuth.ok).toBe(false)
    if (!blockedAuth.ok) expect(blockedAuth.status).toBe(403)
  })
})

describe("Red operations mode and shared Control Zone settings", () => {
  it("migrates exercises from before v31 to Caldera mode", () => {
    const { id } = createExerciseRecord({ name: "Before v31", createdBy: "admin", redOpsMode: "manual" })
    getDb().exec("ALTER TABLE exercises DROP COLUMN red_ops_mode")
    getDb().prepare("UPDATE schema_version SET version = 30 WHERE id = 1").run()

    resetDbForTests()

    expect(getExerciseRecord(id)).toMatchObject({ name: "Before v31", redOpsMode: "caldera" })
  })

  it("defaults to Caldera and keeps the chosen mode across a reopen", () => {
    const byDefault = createExerciseRecord({ name: "Default", createdBy: "admin" })
    const manual = createExerciseRecord({ name: "Manual", createdBy: "admin", redOpsMode: "manual" })
    const switched = createExerciseRecord({ name: "Switched", createdBy: "admin", redOpsMode: "manual" })
    updateExerciseSettings(switched.id, { redOpsMode: "caldera" })
    updateExerciseSettings(manual.id, { name: "Manual renamed" })

    resetDbForTests()

    expect(getExerciseRecord(byDefault.id)?.redOpsMode).toBe("caldera")
    expect(getExerciseRecord(manual.id)).toMatchObject({ name: "Manual renamed", redOpsMode: "manual" })
    expect(getExerciseRecord(switched.id)?.redOpsMode).toBe("caldera")
  })

  function connectedExercise() {
    const { id } = createExerciseRecord({ name: "Connected", createdBy: "admin", controlRangeId: "CTRL1" })
    updateExerciseSettings(id, {
      controlCalderaUrl: "http://10.1.99.10:8888",
      controlCalderaApiKey: "old-zone-key",
      controlCalderaVmProxmoxId: 125,
    })
    return id
  }

  it.each(["CTRL2", null])("drops the saved Caldera connection when the Control Zone changes to %s", (next) => {
    const id = connectedExercise()
    updateExerciseSettings(id, { controlRangeId: next })
    expect(getExerciseRecord(id)).toMatchObject({
      controlRangeId: next,
      controlCalderaUrl: null,
      controlCalderaHasApiKey: false,
      controlCalderaVmProxmoxId: null,
    })
    expect(getExerciseControlCalderaApiKey(id)).toBeNull()
  })

  it("keeps values sent with the new Control Zone and clears only the missing ones", () => {
    const id = connectedExercise()
    updateExerciseSettings(id, { controlRangeId: "CTRL2", controlCalderaUrl: "http://10.2.99.10:8888" })
    expect(getExerciseRecord(id)).toMatchObject({
      controlRangeId: "CTRL2",
      controlCalderaUrl: "http://10.2.99.10:8888",
      controlCalderaHasApiKey: false,
      controlCalderaVmProxmoxId: null,
    })
  })

  it("keeps the connection for unrelated edits and for the same range in another case", () => {
    const id = connectedExercise()
    updateExerciseSettings(id, { name: "Renamed" })
    updateExerciseSettings(id, { controlRangeId: "ctrl1" })
    expect(getExerciseRecord(id)).toMatchObject({
      name: "Renamed",
      controlCalderaUrl: "http://10.1.99.10:8888",
      controlCalderaVmProxmoxId: 125,
    })
    expect(getExerciseControlCalderaApiKey(id)).toBe("old-zone-key")
  })

  it("reclaims a recycled Proxmox VMID during Ludus sync while still blocking active same-VM duplicates", () => {
    const oldEx = createExerciseRecord({ name: "Old Range Exercise", rangeId: "EX1", createdBy: "admin" })
    const oldSlot = listExerciseSlots(oldEx.id)[0]!
    upsertExerciseVm({
      exerciseId: oldEx.id,
      slotId: oldSlot.id,
      proxmoxId: 127,
      name: "EX1-target01",
      cell: "blue",
    })

    const newEx = createExerciseRecord({ name: "New Range Exercise", rangeId: "MAN1", createdBy: "admin" })
    const newSlot = listExerciseSlots(newEx.id)[0]!

    // Without allowReclaimRecycledVm, manual duplicate mapping still fails
    expect(() =>
      upsertExerciseVm({
        exerciseId: newEx.id,
        slotId: newSlot.id,
        proxmoxId: 127,
        name: "MAN1-target01",
        cell: "blue",
      }),
    ).toThrow(/already mapped/)

    // Same-range / same-name active conflict is still rejected even with allowReclaimRecycledVm
    expect(() =>
      upsertExerciseVm({
        exerciseId: newEx.id,
        slotId: newSlot.id,
        proxmoxId: 127,
        name: "EX1-target01",
        cell: "blue",
        allowReclaimRecycledVm: true,
      }),
    ).toThrow(/already mapped/)

    // Recycled VMID (different rangeId + different VM name) is reclaimed cleanly on Ludus sync
    const reclaimed = upsertExerciseVm({
      exerciseId: newEx.id,
      slotId: newSlot.id,
      proxmoxId: 127,
      name: "MAN1-target01",
      cell: "blue",
      allowReclaimRecycledVm: true,
    })
    expect(reclaimed.exerciseId).toBe(newEx.id)
    expect(reclaimed.name).toBe("MAN1-target01")
    expect(listExerciseVms(oldEx.id)).toHaveLength(0)
  })
})
