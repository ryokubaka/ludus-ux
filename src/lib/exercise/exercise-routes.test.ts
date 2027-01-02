import { mkdtempSync, rmSync } from "fs"
import os from "os"
import path from "path"
import { NextRequest } from "next/server"
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest"
import { resetDbForTests } from "@/lib/core/db"
import { invalidateCalderaSlotSnapshotCache, resolveCalderaTargetForSlot } from "@/lib/exercise/caldera-client"
import {
  chooseExerciseEffect,
  createExerciseInject,
  createExerciseRecord,
  createExerciseSlot,
  getExerciseRecord,
  listExerciseEffects,
  listExerciseGrades,
  setExerciseMember,
  updateExerciseLifecycle,
  updateExerciseSettings,
} from "@/lib/exercise/store"

const sessionState = vi.hoisted(() => ({
  username: "admin",
  isAdmin: true,
}))

const fetchMock = vi.hoisted(() => vi.fn())
const inspectEmulationMock = vi.hoisted(() => vi.fn())

vi.mock("@/lib/exercise/emulation", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/exercise/emulation")>()),
  readSlotEmulationSummary: (...args: unknown[]) => inspectEmulationMock(...args),
}))

vi.mock("@/lib/session/require-session", () => ({
  requireSession: async () => ({
    ok: true,
    session: {
      sessionId: "sess-1",
      username: sessionState.username,
      isAdmin: sessionState.isAdmin,
      apiKey: "ludus-test-key",
    },
  }),
  parseJsonBody: async <T,>(req: NextRequest): Promise<T> => (await req.json()) as T,
}))

vi.mock("@/lib/exercise/actor", () => ({
  resolveExerciseActor: async () => ({
    username: sessionState.username,
    isAdmin: sessionState.isAdmin,
    impersonating: false,
  }),
}))

vi.mock("@/lib/exercise/enabled", () => ({
  exerciseDisabledResponse: () => null,
}))

vi.mock("@/lib/ludus/ludus-fetch", () => ({
  ludusFetch: (...args: unknown[]) => fetchMock(...args),
}))

import { PATCH as patchExercise } from "@/app/api/exercise/[id]/route"
import { POST as postEffect } from "@/app/api/exercise/[id]/effects/route"
import { POST as postEffectDecision } from "@/app/api/exercise/[id]/effects/[effectId]/route"
import { PATCH as patchInject } from "@/app/api/exercise/[id]/injects/route"
import { GET as getCaldera, POST as postCaldera } from "@/app/api/exercise/[id]/slots/[slotId]/caldera/route"

import { GET as getProposalHistory } from "@/app/api/exercise/[id]/proposal-history/route"
import { GET as getEmulation } from "@/app/api/exercise/[id]/slots/[slotId]/emulation/route"

const prevData = process.env.DATA_DIR
const dirs: string[] = []

function jsonReq(url: string, method: string, body?: unknown): NextRequest {
  return new NextRequest(url, {
    method,
    headers: { "Content-Type": "application/json" },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  })
}

beforeEach(() => {
  fetchMock.mockReset()
  invalidateCalderaSlotSnapshotCache()
  resetDbForTests()
  const dir = mkdtempSync(path.join(os.tmpdir(), "lux-exercise-routes-"))
  dirs.push(dir)
  process.env.DATA_DIR = dir
  sessionState.username = "admin"
  sessionState.isAdmin = true
})

afterAll(() => {
  resetDbForTests()
  if (prevData === undefined) delete process.env.DATA_DIR
  else process.env.DATA_DIR = prevData
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
})

describe("Exercise API routes: 2-stage approve/send, rescind ack, shared control Caldera & link output", () => {
  it("enforces 2-stage White approve -> Red send (White cannot send, Admin can approve on behalf of White)", async () => {
    const ex = createExerciseRecord({ name: "Two-Stage Exercise", createdBy: "admin" })
    updateExerciseSettings(ex.id, {
      controlRangeId: "CTRL1",
      controlCalderaUrl: "http://10.1.99.10:8888",
      controlCalderaApiKey: "ctrl-secret",
      controlCalderaTransport: "direct",
      controlCalderaVmProxmoxId: 199,
    })
    const slot = createExerciseSlot({ exerciseId: ex.id, name: "Blue Team 1", rangeId: "EX1" })
    setExerciseMember(ex.id, "red1", "red", null)
    setExerciseMember(ex.id, "white1", "white", null)

    const fx = chooseExerciseEffect({
      exerciseId: ex.id,
      slotId: slot.id,
      catalogId: "caldera:ab-1",
      label: "Run whoami",
      chosenBy: "red1",
      calderaOperationId: "op-1",
      calderaLinkId: "link-1",
    })

    // Stage 1: White approves ONLY — Caldera must NOT be called yet!
    sessionState.username = "white1"
    sessionState.isAdmin = false
    const approveRes = await postEffectDecision(
      jsonReq(`http://localhost/api/exercise/${ex.id}/effects/${fx.id}`, "POST", { action: "approve" }),
      { params: Promise.resolve({ id: ex.id, effectId: fx.id }) },
    )
    expect(approveRes.status).toBe(200)
    const approveJson = (await approveRes.json()) as { effect: { status: string; decidedBy: string; sentAt: number | null } }
    expect(approveJson.effect.status).toBe("approved")
    expect(approveJson.effect.decidedBy).toBe("white1")
    expect(approveJson.effect.sentAt).toBeNull()
    expect(fetchMock).not.toHaveBeenCalled()

    // White tries to send -> 403 forbidden!
    const whiteSendRes = await postEffectDecision(
      jsonReq(`http://localhost/api/exercise/${ex.id}/effects/${fx.id}`, "POST", { action: "send" }),
      { params: Promise.resolve({ id: ex.id, effectId: fx.id }) },
    )
    expect(whiteSendRes.status).toBe(403)
    expect(fetchMock).not.toHaveBeenCalled()

    // Stage 2: Red sends the approved effect -> dispatches via shared Control Range Caldera!
    sessionState.username = "red1"
    sessionState.isAdmin = false
    updateExerciseLifecycle(ex.id, "start")
    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ id: "op-1", state: "running", group: "ex1-blue", chain: [{ id: "link-1", status: -1 }] }),
    })
    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ id: "link-1", status: -3 }),
    })
    const redSendRes = await postEffectDecision(
      jsonReq(`http://localhost/api/exercise/${ex.id}/effects/${fx.id}`, "POST", { action: "send" }),
      { params: Promise.resolve({ id: ex.id, effectId: fx.id }) },
    )
    expect(redSendRes.status).toBe(200)
    const redSendJson = (await redSendRes.json()) as {
      dispatchedViaCaldera: boolean
      effect: { status: string; sentBy: string; sentAt: number }
    }
    expect(redSendJson.dispatchedViaCaldera).toBe(true)
    expect(redSendJson.effect.status).toBe("sent")
    expect(redSendJson.effect.sentBy).toBe("red1")
    expect(typeof redSendJson.effect.sentAt).toBe("number")
    expect(fetchMock).toHaveBeenCalledTimes(2)

    // Admin can also approve a pending effect on behalf of White Cell without immediately sending
    const fx2 = chooseExerciseEffect({
      exerciseId: ex.id,
      slotId: slot.id,
      catalogId: "drop-linux-file",
      chosenBy: "red1",
    })
    sessionState.username = "admin"
    sessionState.isAdmin = true
    const adminApproveRes = await postEffectDecision(
      jsonReq(`http://localhost/api/exercise/${ex.id}/effects/${fx2.id}`, "POST", { action: "approve" }),
      { params: Promise.resolve({ id: ex.id, effectId: fx2.id }) },
    )
    expect(adminApproveRes.status).toBe(200)
    const adminApproveJson = (await adminApproveRes.json()) as { effect: { status: string; decidedBy: string } }
    expect(adminApproveJson.effect.status).toBe("approved")
    expect(adminApproveJson.effect.decidedBy).toBe("admin")
  })

  it("allows acknowledging and rescinding acknowledgement on delivered notifications", async () => {
    const ex = createExerciseRecord({ name: "Notif Exercise", createdBy: "admin" })
    const slot = createExerciseSlot({ exerciseId: ex.id, name: "Blue Team 1", rangeId: "EX2" })
    setExerciseMember(ex.id, "blue1", "blue", slot.id)
    setExerciseMember(ex.id, "white1", "white", null)

    const inj = createExerciseInject({
      exerciseId: ex.id,
      slotId: slot.id,
      title: "Mission Update",
      body: "Verify SIEM telemetry.",
      audience: "blue",
      createdBy: "white1",
      deliverImmediately: true,
    })

    for (const [username, isAdmin] of [["white1", false], ["admin", true]] as const) {
      sessionState.username = username
      sessionState.isAdmin = isAdmin
      const denied = await patchInject(
        jsonReq(`http://localhost/api/exercise/${ex.id}/injects`, "PATCH", { injectId: inj.id, action: "acknowledge" }),
        { params: Promise.resolve({ id: ex.id }) },
      )
      expect(denied.status).toBe(403)
    }

    sessionState.username = "blue1"
    sessionState.isAdmin = false
    const ackRes = await patchInject(
      jsonReq(`http://localhost/api/exercise/${ex.id}/injects`, "PATCH", {
        injectId: inj.id,
        action: "acknowledge",
      }),
      { params: Promise.resolve({ id: ex.id }) },
    )
    expect(ackRes.status).toBe(200)
    const ackJson = (await ackRes.json()) as { inject: { acknowledgedBy: string | null } }
    expect(ackJson.inject.acknowledgedBy).toBe("blue1")

    const rescindRes = await patchInject(
      jsonReq(`http://localhost/api/exercise/${ex.id}/injects`, "PATCH", {
        injectId: inj.id,
        action: "rescind_ack",
      }),
      { params: Promise.resolve({ id: ex.id }) },
    )
    expect(rescindRes.status).toBe(200)
    const rescindJson = (await rescindRes.json()) as { inject: { acknowledgedBy: string | null; acknowledgedAt: number | null } }
    expect(rescindJson.inject.acknowledgedBy).toBeNull()
    expect(rescindJson.inject.acknowledgedAt).toBeNull()
  })

  it("exposes shared Control Range metadata, imports a single paused link idempotently, and decodes link output", async () => {
    const ex = createExerciseRecord({ name: "Control Range Caldera", createdBy: "admin" })
    updateExerciseSettings(ex.id, {
      controlRangeId: "CTRL2",
      controlCalderaUrl: "http://10.2.99.10:8888",
      controlCalderaApiKey: "ctrl-secret-2",
      controlCalderaTransport: "direct",
      controlCalderaVmProxmoxId: 210,
    })
    const slot = createExerciseSlot({ exerciseId: ex.id, name: "Blue Team 1", rangeId: "EX3" })
    setExerciseMember(ex.id, "red1", "red", null)
    sessionState.username = "red1"
    sessionState.isAdmin = false

    fetchMock
      .mockResolvedValueOnce({ ok: true, status: 200, text: async () => JSON.stringify([{ paw: "p1", host: "target01", group: "ex3-blue" }]) })
      .mockResolvedValueOnce({ ok: true, status: 200, text: async () => JSON.stringify([]) })
      .mockResolvedValueOnce({ ok: true, status: 200, text: async () => JSON.stringify([]) })
      .mockResolvedValueOnce({ ok: true, status: 200, text: async () => JSON.stringify([]) })

    const getRes = await getCaldera(
      jsonReq(`http://localhost/api/exercise/${ex.id}/slots/${slot.id}/caldera`, "GET"),
      { params: Promise.resolve({ id: ex.id, slotId: slot.id }) },
    )
    expect(getRes.status).toBe(200)
    const getJson = (await getRes.json()) as {
      source: string
      calderaUrl: string
      calderaVmProxmoxId: number
      slotAgentGroup: string
    }
    expect(getJson).toMatchObject({
      source: "control_range",
      calderaUrl: "http://10.2.99.10:8888",
      calderaVmProxmoxId: 210,
      slotAgentGroup: "ex3-blue",
    })

    // Single paused link import (first time -> alreadyImported: false; repeat -> alreadyImported: true)
    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      text: async () =>
        JSON.stringify(
          {
            id: "op-99",
            name: "Manual",
            state: "running",
            group: "ex3-blue",
            chain: [{ id: "lk-99", paw: "p1", status: -1, ability: { ability_id: "ab-99", name: "Host Enum", tactic: "discovery", technique_id: "T1082" } }],
          },
        ),
    })
    const imp1 = await postCaldera(
      jsonReq(`http://localhost/api/exercise/${ex.id}/slots/${slot.id}/caldera`, "POST", {
        action: "import_link",
        operationId: "op-99",
        linkId: "lk-99",
      }),
      { params: Promise.resolve({ id: ex.id, slotId: slot.id }) },
    )
    expect(imp1.status).toBe(200)
    expect(((await imp1.json()) as { alreadyImported: boolean }).alreadyImported).toBe(false)

    const imp2 = await postCaldera(
      jsonReq(`http://localhost/api/exercise/${ex.id}/slots/${slot.id}/caldera`, "POST", {
        action: "import_link",
        operationId: "op-99",
        linkId: "lk-99",
      }),
      { params: Promise.resolve({ id: ex.id, slotId: slot.id }) },
    )
    expect(imp2.status).toBe(200)
    expect(((await imp2.json()) as { alreadyImported: boolean }).alreadyImported).toBe(true)

    // Link output decoding
    const payload = Buffer.from(JSON.stringify({ stdout: "Linux target01 6.1\n", stderr: "", exit_code: 0 })).toString("base64")
    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ id: "op-99", group: "EX3-blue" }),
    })
    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ link: { status: 0 }, result: payload }),
    })
    const outRes = await postCaldera(
      jsonReq(`http://localhost/api/exercise/${ex.id}/slots/${slot.id}/caldera`, "POST", {
        action: "link_result",
        operationId: "op-99",
        linkId: "lk-99",
      }),
      { params: Promise.resolve({ id: ex.id, slotId: slot.id }) },
    )
    expect(outRes.status).toBe(200)
    expect(await outRes.json()).toMatchObject({
      stdout: "Linux target01 6.1\n",
      stderr: "",
      exitCode: 0,
    })
  })

  it("confines slot Caldera actions on a shared Control Range server to that team's agent group", async () => {
    const ex = createExerciseRecord({ name: "Shared Caldera", createdBy: "admin" })
    updateExerciseSettings(ex.id, {
      controlRangeId: "CTRL3",
      controlCalderaUrl: "http://10.2.99.11:8888",
      controlCalderaApiKey: "ctrl-secret-3",
      controlCalderaTransport: "direct",
    })
    const slotA = createExerciseSlot({ exerciseId: ex.id, name: "Team A", rangeId: "EXA" })
    createExerciseSlot({ exerciseId: ex.id, name: "Team B", rangeId: "EXB" })
    const ops = [
      { id: "op-a", state: "running", group: "exa-blue", chain: [{ id: "lk-a", paw: "pa", status: -1, ability: { ability_id: "ab-1", name: "Enum" } }] },
      { id: "op-b", state: "running", group: "exb-blue", chain: [{ id: "lk-b", paw: "pb", status: -1, ability: { ability_id: "ab-1", name: "Enum" } }] },
    ]
    const patched: string[] = []
    fetchMock.mockImplementation(async (url: string, init: { method: string }) => {
      const path = new URL(url).pathname
      if (init.method === "PATCH") patched.push(path)
      const op = ops.find((o) => path === `/api/v2/operations/${o.id}`)
      const data = path === "/api/v2/operations" ? ops : op ?? {}
      return { ok: true, status: 200, text: async () => JSON.stringify(data) }
    })
    const params = { params: Promise.resolve({ id: ex.id, slotId: slotA.id }) }
    const url = `http://localhost/api/exercise/${ex.id}/slots/${slotA.id}/caldera`

    const sync = await postCaldera(jsonReq(url, "POST", { action: "sync_pending_links" }), params)
    expect(sync.status).toBe(200)
    const synced = (await sync.json()) as { imported: Array<{ calderaLinkId: string }> }
    expect(synced.imported.map((fx) => fx.calderaLinkId)).toEqual(["lk-a"])

    const killOther = await postCaldera(jsonReq(url, "POST", { action: "kill", operationId: "op-b" }), params)
    expect(killOther.status).toBe(502)
    expect(patched).toEqual([])

    const killAll = await postCaldera(jsonReq(url, "POST", { action: "kill_all" }), params)
    expect(killAll.status).toBe(200)
    expect(await killAll.json()).toMatchObject({ killed: ["op-a"] })
    expect(patched).toEqual(["/api/v2/operations/op-a/links/lk-a", "/api/v2/operations/op-a"])
  })
})

describe("Manual Red Cell objectives and Control Zone settings over the API", () => {
  it("takes a custom objective from proposal through approval to a logged execution without Caldera", async () => {
    const ex = createExerciseRecord({ name: "Manual", createdBy: "admin", redOpsMode: "manual" })
    const slot = createExerciseSlot({ exerciseId: ex.id, name: "Blue Team 1", rangeId: "MAN1" })
    setExerciseMember(ex.id, "red1", "red", null)
    setExerciseMember(ex.id, "white1", "white", null)
    const decide = (effectId: string, action: string) =>
      postEffectDecision(jsonReq(`http://localhost/api/exercise/${ex.id}/effects/${effectId}`, "POST", { action }), {
        params: Promise.resolve({ id: ex.id, effectId }),
      })

    sessionState.isAdmin = false
    sessionState.username = "red1"
    const proposed = await postEffect(
      jsonReq(`http://localhost/api/exercise/${ex.id}/effects`, "POST", {
        slotId: slot.id,
        catalogId: "manual:kerberoast-service-accounts",
        label: "Kerberoast service accounts",
        mitreTactic: "Credential Access",
        mitreTechnique: "T1558.003",
        targetProxmoxId: null,
        params: { objectiveNote: "From WS01 only" },
      }),
      { params: Promise.resolve({ id: ex.id }) },
    )
    expect(proposed.status).toBe(200)
    const { effect } = await proposed.json()
    expect(effect).toMatchObject({
      catalogId: "manual:kerberoast-service-accounts",
      label: "Kerberoast service accounts",
      mitreTactic: "Credential Access",
      mitreTechnique: "T1558.003",
      targetProxmoxId: null,
      params: { objectiveNote: "From WS01 only" },
      status: "pending",
      chosenBy: "red1",
    })

    expect((await decide(effect.id, "send")).status).toBe(409)
    expect((await decide(effect.id, "approve")).status).toBe(403)

    sessionState.username = "white1"
    expect((await decide(effect.id, "approve")).status).toBe(200)

    sessionState.username = "red1"
    // Approved attacks wait for the exercise to start.
    expect((await decide(effect.id, "send")).status).toBe(409)
    updateExerciseLifecycle(ex.id, "start")
    const before = Date.now()
    const sent = await decide(effect.id, "send")
    expect(sent.status).toBe(200)
    expect((await sent.json()).dispatchedViaCaldera).toBe(false)

    const logged = listExerciseEffects(ex.id)
    expect(logged).toHaveLength(1)
    expect(logged[0]).toMatchObject({ status: "sent", decidedBy: "white1", sentBy: "red1" })
    expect(logged[0]!.sentAt).toBeGreaterThanOrEqual(before)
    expect(listExerciseGrades(ex.id)).toMatchObject([{ effectId: effect.id, status: "in_effect" }])
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it("rejects an objective that is neither in the catalog nor a manual one", async () => {
    const ex = createExerciseRecord({ name: "Manual", createdBy: "admin", redOpsMode: "manual" })
    const res = await postEffect(
      jsonReq(`http://localhost/api/exercise/${ex.id}/effects`, "POST", { catalogId: "made-up" }),
      { params: Promise.resolve({ id: ex.id }) },
    )
    expect(res.status).toBe(400)
    expect(listExerciseEffects(ex.id)).toEqual([])
  })

  it("never dispatches to Caldera in manual mode even if a slot still has Caldera credentials", async () => {
    const ex = createExerciseRecord({ name: "ManualNoCaldera", createdBy: "admin", redOpsMode: "manual" })
    const slot = createExerciseSlot({
      exerciseId: ex.id,
      name: "Blue Team 1",
      rangeId: "MAN2",
      calderaUrl: "http://10.1.99.10:8888",
      calderaApiKey: "legacy-caldera-key",
      calderaTransport: "direct",
    })
    setExerciseMember(ex.id, "red1", "red", null)
    setExerciseMember(ex.id, "white1", "white", null)

    sessionState.isAdmin = false
    sessionState.username = "red1"
    const proposed = await postEffect(
      jsonReq(`http://localhost/api/exercise/${ex.id}/effects`, "POST", {
        slotId: slot.id,
        catalogId: "caldera:ab-1",
        label: "Legacy Caldera ability",
        calderaAbilityId: "ab-1",
        calderaAgentPaw: "paw-1",
        targetProxmoxId: null,
      }),
      { params: Promise.resolve({ id: ex.id }) },
    )
    expect(proposed.status).toBe(400)
    const effect = chooseExerciseEffect({
      exerciseId: ex.id,
      slotId: slot.id,
      catalogId: "caldera:ab-1",
      label: "Legacy Caldera ability",
      chosenBy: "red1",
      calderaAbilityId: "ab-1",
      calderaAgentPaw: "paw-1",
    })
    updateExerciseLifecycle(ex.id, "start")

    sessionState.username = "white1"
    const approved = await postEffectDecision(
      jsonReq(`http://localhost/api/exercise/${ex.id}/effects/${effect.id}`, "POST", { action: "approve" }),
      { params: Promise.resolve({ id: ex.id, effectId: effect.id }) },
    )
    expect(approved.status).toBe(200)

    sessionState.username = "red1"
    const sent = await postEffectDecision(
      jsonReq(`http://localhost/api/exercise/${ex.id}/effects/${effect.id}`, "POST", { action: "send" }),
      { params: Promise.resolve({ id: ex.id, effectId: effect.id }) },
    )
    expect(sent.status).toBe(409)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it("switches Control Zone through PATCH without keeping the old Caldera connection", async () => {
    const ex = createExerciseRecord({ name: "Zones", createdBy: "admin", controlRangeId: "CTRL1" })
    updateExerciseSettings(ex.id, {
      controlCalderaUrl: "http://10.1.99.10:8888",
      controlCalderaApiKey: "old-zone-key",
      controlCalderaVmProxmoxId: 125,
    })
    const res = await patchExercise(
      jsonReq(`http://localhost/api/exercise/${ex.id}`, "PATCH", { controlRangeId: "CTRL2" }),
      { params: Promise.resolve({ id: ex.id }) },
    )
    expect(res.status).toBe(200)
    expect(getExerciseRecord(ex.id)).toMatchObject({
      controlRangeId: "CTRL2",
      controlCalderaUrl: null,
      controlCalderaHasApiKey: false,
      controlCalderaVmProxmoxId: null,
    })
  })
  it("treats saved Caldera credentials as unconfigured once the exercise is in Manual Red mode", async () => {
    const ex = createExerciseRecord({ name: "Manual Red", createdBy: "admin" })
    updateExerciseSettings(ex.id, {
      controlRangeId: "CTRL3",
      controlCalderaUrl: "http://10.3.99.10:8888",
      controlCalderaApiKey: "ctrl-secret-3",
      controlCalderaTransport: "direct",
    })
    const slot = createExerciseSlot({
      exerciseId: ex.id,
      name: "Blue Team 1",
      rangeId: "EX4",
      calderaUrl: "http://10.4.0.10:8888",
      calderaApiKey: "slot-secret-4",
      calderaTransport: "direct",
    })
    expect(resolveCalderaTargetForSlot(slot)?.source).toBe("slot")

    updateExerciseSettings(ex.id, { redOpsMode: "manual" })
    expect(resolveCalderaTargetForSlot(slot)).toBeNull()

    setExerciseMember(ex.id, "red1", "red", null)
    sessionState.username = "red1"
    sessionState.isAdmin = false
    const params = { params: Promise.resolve({ id: ex.id, slotId: slot.id }) }

    const getRes = await getCaldera(jsonReq(`http://localhost/api/exercise/${ex.id}/slots/${slot.id}/caldera`, "GET"), params)
    expect(getRes.status).toBe(200)
    expect(await getRes.json()).toMatchObject({ configured: false, source: null, calderaUrl: null })

    for (const body of [
      { action: "start_manual_operation", adversaryId: "adv-1" },
      { action: "sync_pending_links" },
      { action: "import_link", operationId: "op-1", linkId: "lk-1" },
    ]) {
      const res = await postCaldera(
        jsonReq(`http://localhost/api/exercise/${ex.id}/slots/${slot.id}/caldera`, "POST", body),
        { params: Promise.resolve({ id: ex.id, slotId: slot.id }) },
      )
      expect(res.status).toBe(409)
    }
    expect(fetchMock).not.toHaveBeenCalled()
    expect(listExerciseEffects(ex.id, slot.id)).toHaveLength(0)
  })
})

describe("Red cell reads: earlier proposals and cover traffic", () => {
  function asUser(username: string) {
    sessionState.username = username
    sessionState.isAdmin = false
  }

  it("offers red cell only the proposals from exercises where it is red cell", async () => {
    const mine = createExerciseRecord({ name: "Mine", createdBy: "admin" })
    const other = createExerciseRecord({ name: "Other", createdBy: "admin" })
    for (const [ex, label] of [[mine, "Kerberoast"], [other, "Not for red1"]] as const) {
      const slot = createExerciseSlot({ exerciseId: ex.id, name: "Blue", rangeId: ex === mine ? "R1" : "R2" })
      chooseExerciseEffect({ exerciseId: ex.id, slotId: slot.id, catalogId: "manual:x", label, chosenBy: "red2" })
    }
    setExerciseMember(mine.id, "red1", "red", null)
    setExerciseMember(mine.id, "blue1", "blue", null)
    setExerciseMember(other.id, "red1", "white", null)

    const read = (id: string) =>
      getProposalHistory(jsonReq(`http://localhost/api/exercise/${id}/proposal-history`, "GET"), {
        params: Promise.resolve({ id }),
      })

    asUser("red1")
    const res = await read(mine.id)
    expect(res.status).toBe(200)
    const { proposals } = (await res.json()) as { proposals: Array<{ label: string }> }
    expect(proposals.map((p) => p.label)).toEqual(["Kerberoast"])
    expect((await read(other.id)).status).toBe(403)

    asUser("blue1")
    expect((await read(mine.id)).status).toBe(403)
  })

  it("gives red cell a summary of the cover traffic and gives blue cell nothing", async () => {
    const ex = createExerciseRecord({ name: "Emulation", createdBy: "admin" })
    const slot = createExerciseSlot({ exerciseId: ex.id, name: "Blue", rangeId: "R1" })
    setExerciseMember(ex.id, "red1", "red", null)
    setExerciseMember(ex.id, "blue1", "blue", slot.id)
    inspectEmulationMock.mockResolvedValue({ fakeInternet: null, workstations: 2, activeUsers: 1 })
    const read = () =>
      getEmulation(jsonReq(`http://localhost/api/exercise/${ex.id}/slots/${slot.id}/emulation`, "GET"), {
        params: Promise.resolve({ id: ex.id, slotId: slot.id }),
      })

    asUser("red1")
    const res = await read()
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ summary: { fakeInternet: null, workstations: 2, activeUsers: 1 } })

    asUser("blue1")
    expect((await read()).status).toBe(403)
  })
})
