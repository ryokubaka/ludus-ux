import { mkdtempSync, rmSync } from "fs"
import os from "os"
import path from "path"
import { NextRequest } from "next/server"
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest"
import { resetDbForTests } from "@/lib/core/db"
import {
  createExerciseRecord,
  createExerciseSlot,
  decideExerciseEffect,
  listExerciseEffects,
  listExerciseGrades,
  setExerciseMember,
  updateExerciseLifecycle,
  upsertExerciseVm,
} from "@/lib/exercise/store"
import { sendApprovedExerciseEffect } from "@/lib/exercise/effect-actions"

const sessionState = vi.hoisted(() => ({
  username: "admin",
  isAdmin: true,
}))

const redInfraMock = vi.hoisted(() => ({
  inspectSlotRedInfra: vi.fn(),
  applyRedirector: vi.fn(),
  removeRedirector: vi.fn(),
  createAdaptixListener: vi.fn(),
  stopAdaptixListener: vi.fn(),
  generateReflectraPayload: vi.fn(),
  publishPayloadArtifact: vi.fn(),
  deliverPayloadToTarget: vi.fn(),
  planPayloadDelivery: vi.fn(),
  downloadPayloadArtifact: vi.fn(),
}))

const auditMock = vi.hoisted(() => vi.fn())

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

vi.mock("@/lib/exercise/red-infra", () => redInfraMock)

vi.mock("@/lib/lux/lux-api-audit", () => ({
  logLuxRouteAction: (...args: unknown[]) => auditMock(...args),
}))

import { GET, POST } from "@/app/api/exercise/[id]/slots/[slotId]/red-infra/route"

const prevData = process.env.DATA_DIR
const dirs: string[] = []

function jsonReq(url: string, method: string, body?: unknown): NextRequest {
  return new NextRequest(url, {
    method,
    headers: { "Content-Type": "application/json" },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  })
}

function ctx(id: string, slotId: string) {
  return { params: Promise.resolve({ id, slotId }) }
}

beforeEach(() => {
  resetDbForTests()
  for (const mock of Object.values(redInfraMock)) mock.mockReset()
  auditMock.mockReset()
  const dir = mkdtempSync(path.join(os.tmpdir(), "lux-red-infra-routes-"))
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

function seedExercise() {
  const ex = createExerciseRecord({ name: "Red Infra Exercise", createdBy: "admin" })
  const slot = createExerciseSlot({ exerciseId: ex.id, name: "Blue Team 1", rangeId: "REX1" })
  const otherSlot = createExerciseSlot({ exerciseId: ex.id, name: "Blue Team 2", rangeId: "REX2" })
  setExerciseMember(ex.id, "red1", "red", slot.id)
  setExerciseMember(ex.id, "white1", "white", null)
  setExerciseMember(ex.id, "control1", "control", null)
  setExerciseMember(ex.id, "blue1", "blue", slot.id)
  return { ex, slot, otherSlot }
}

describe("Red infrastructure API route permissions and inspection", () => {
  it("allows admins, red, white, and control to inspect; denies blue and out-of-slot red members", async () => {
    const { ex, slot, otherSlot } = seedExercise()
    redInfraMock.inspectSlotRedInfra.mockResolvedValue({
      slotId: slot.id,
      slotName: slot.name,
      rangeId: slot.rangeId,
    })

    for (const [username, isAdmin, slotId, expected] of [
      ["admin", true, slot.id, 200],
      ["red1", false, slot.id, 200],
      ["white1", false, slot.id, 200],
      ["control1", false, slot.id, 200],
      ["red1", false, otherSlot.id, 403],
      ["blue1", false, slot.id, 403],
    ] as const) {
      sessionState.username = username
      sessionState.isAdmin = isAdmin
      redInfraMock.inspectSlotRedInfra.mockClear()
      const res = await GET(new NextRequest(`http://localhost/api/exercise/${ex.id}/slots/${slotId}/red-infra`), ctx(ex.id, slotId))
      expect(res.status, `${username}/${slotId}`).toBe(expected)
      if (expected === 403) expect(redInfraMock.inspectSlotRedInfra).not.toHaveBeenCalled()
    }

    sessionState.username = "red1"
    sessionState.isAdmin = false
    redInfraMock.inspectSlotRedInfra.mockResolvedValue({ slotId: slot.id, slotName: "Blue Team 1", rangeId: "REX1" })
    const ok = await GET(new NextRequest(`http://localhost/api/exercise/${ex.id}/slots/${slot.id}/red-infra?fresh=1`), ctx(ex.id, slot.id))
    expect(ok.status).toBe(200)
    const body = await ok.json()
    expect(body).toMatchObject({ slotId: slot.id, rangeId: "REX1" })
    expect(redInfraMock.inspectSlotRedInfra).toHaveBeenCalledWith(expect.objectContaining({ id: slot.id }))
  })

  it("streams artifact downloads with SHA256 headers, audits safely, and maps failure codes", async () => {
    const { ex, slot } = seedExercise()
    sessionState.username = "red1"
    sessionState.isAdmin = false
    const refused = await GET(
      new NextRequest(`http://localhost/api/exercise/${ex.id}/slots/${slot.id}/red-infra?download=1&artifactId=art-1&file=stub.exe`),
      ctx(ex.id, slot.id),
    )
    expect(refused.status).toBe(403)
    expect(redInfraMock.downloadPayloadArtifact).not.toHaveBeenCalled()
    sessionState.username = "admin"
    sessionState.isAdmin = true

    redInfraMock.downloadPayloadArtifact.mockResolvedValueOnce({
      ok: true,
      buffer: Buffer.from("payload-bytes"),
      fileName: "stub.exe",
      sha256: "b".repeat(64),
    })
    const res = await GET(
      new NextRequest(
        `http://localhost/api/exercise/${ex.id}/slots/${slot.id}/red-infra?download=1&artifactId=art-1&file=stub.exe`,
      ),
      ctx(ex.id, slot.id),
    )
    expect(res.status).toBe(200)
    expect(res.headers.get("Content-Disposition")).toBe('attachment; filename="stub.exe"')
    expect(res.headers.get("X-Content-SHA256")).toBe("b".repeat(64))
    expect(Buffer.from(await res.arrayBuffer()).toString()).toBe("payload-bytes")
    expect(redInfraMock.downloadPayloadArtifact).toHaveBeenCalledWith(expect.objectContaining({ id: slot.id }), {
      artifactId: "art-1",
      fileName: "stub.exe",
    })
    expect(auditMock).toHaveBeenCalledTimes(1)
    const auditDetail = String((auditMock.mock.calls[0]![2] as { detail: string }).detail)
    expect(auditDetail).toContain(`exercise=${ex.id} slot=${slot.id}`)
    expect(auditDetail).toContain("download_artifact=art-1 file=stub.exe")

    for (const [code, status] of [
      ["invalid", 400],
      ["not_found", 404],
      ["conflict", 409],
      ["not_published", 409],
      ["upstream", 502],
    ] as const) {
      redInfraMock.downloadPayloadArtifact.mockResolvedValueOnce({ ok: false, code, error: `failed:${code}` })
      const failed = await GET(
        new NextRequest(
          `http://localhost/api/exercise/${ex.id}/slots/${slot.id}/red-infra?download=1&artifactId=art-1&file=stub.exe`,
        ),
        ctx(ex.id, slot.id),
      )
      expect(failed.status, code).toBe(status)
      expect(await failed.json()).toEqual({ error: `failed:${code}`, code })
    }
  })
})

describe("Red infrastructure API route mutations", () => {
  it("requires red or admin to mutate and rejects out-of-slot or read-only cells", async () => {
    const { ex, slot, otherSlot } = seedExercise()

    for (const [username, isAdmin, slotId] of [
      ["white1", false, slot.id],
      ["control1", false, slot.id],
      ["blue1", false, slot.id],
      ["red1", false, otherSlot.id],
    ] as const) {
      sessionState.username = username
      sessionState.isAdmin = isAdmin
      const res = await POST(
        jsonReq(`http://localhost/api/exercise/${ex.id}/slots/${slotId}/red-infra`, "POST", { action: "apply_redirector" }),
        ctx(ex.id, slotId),
      )
      expect(res.status, `${username}/${slotId}`).toBe(403)
      expect(redInfraMock.applyRedirector).not.toHaveBeenCalled()
    }

    sessionState.username = "red1"
    sessionState.isAdmin = false
    redInfraMock.applyRedirector.mockResolvedValueOnce({ ok: true, domain: "cdn.example" })
    const allowed = await POST(
      jsonReq(`http://localhost/api/exercise/${ex.id}/slots/${slot.id}/red-infra`, "POST", {
        action: "apply_redirector",
        domain: "cdn.example",
      }),
      ctx(ex.id, slot.id),
    )
    expect(allowed.status).toBe(200)
    expect(redInfraMock.applyRedirector).toHaveBeenCalledTimes(1)
  })

  it("dispatches each mutation action to the matching red-infra handler and audits the outcome", async () => {
    const { ex, slot } = seedExercise()
    sessionState.username = "admin"
    sessionState.isAdmin = true

    redInfraMock.applyRedirector.mockResolvedValue({ ok: true, domain: "cdn.example" })
    redInfraMock.removeRedirector.mockResolvedValue({ ok: true })
    redInfraMock.createAdaptixListener.mockResolvedValue({ ok: true, listener: { name: "cdn-edge" } })
    redInfraMock.stopAdaptixListener.mockResolvedValue({ ok: true })
    redInfraMock.generateReflectraPayload.mockResolvedValue({ ok: true, artifact: { id: "art-1" } })
    redInfraMock.publishPayloadArtifact.mockResolvedValue({ ok: true, urlPath: "/_dl/art-1-stub.exe" })
    const target = upsertExerciseVm({ exerciseId: ex.id, slotId: slot.id, proxmoxId: 123, name: "REX1-target01", cell: "blue", os: "linux" })
    redInfraMock.planPayloadDelivery.mockResolvedValue({ ok: true, target, artifactId: "art-1", fileName: "stub.exe", domain: "cdn.example", path: "/tmp/stub.exe" })

    const cases: Array<[string, Record<string, unknown>, keyof typeof redInfraMock, unknown[]]> = [
      [
        "apply_redirector",
        { domain: "cdn.example", mode: "https-terminate", listenerName: "cdn-edge" },
        "applyRedirector",
        [
          expect.objectContaining({ id: slot.id }),
          expect.objectContaining({
            action: "apply_redirector",
            domain: "cdn.example",
            mode: "https-terminate",
            listenerName: "cdn-edge",
          }),
        ],
      ],
      ["remove_redirector", { domain: "cdn.example" }, "removeRedirector", [expect.anything(), { domain: "cdn.example" }]],
      [
        "create_listener",
        {
          domain: "cdn.example",
          listenerName: "cdn-edge",
          listenerPort: 8080,
          allowedPaths: "/api/v1/status",
          userAgents: "UA",
        },
        "createAdaptixListener",
        [
          expect.anything(),
          {
            domain: "cdn.example",
            listenerName: "cdn-edge",
            listenerPort: 8080,
            allowedPaths: "/api/v1/status",
            userAgents: "UA",
          },
        ],
      ],
      ["stop_listener", { listenerName: "cdn-edge" }, "stopAdaptixListener", [expect.anything(), { listenerName: "cdn-edge" }]],
      [
        "generate_payload",
        { listenerName: "cdn-edge", sleepSeconds: 5, jitter: 15, userAgent: "UA" },
        "generateReflectraPayload",
        [
          expect.anything(),
          { listenerName: "cdn-edge", sleepSeconds: 5, jitter: 15, userAgent: "UA" },
        ],
      ],
      [
        "publish_artifact",
        { artifactId: "art-1", fileName: "stub.exe" },
        "publishPayloadArtifact",
        [expect.anything(), { artifactId: "art-1", fileName: "stub.exe" }],
      ],
      [
        "deliver_payload",
        { artifactId: "art-1", fileName: "stub.exe", targetProxmoxId: 123, domain: "cdn.example" },
        "planPayloadDelivery",
        [
          expect.anything(),
          { targetProxmoxId: 123, artifactId: "art-1", fileName: "stub.exe", domain: "cdn.example" },
        ],
      ],
    ]

    for (const [action, payload, mockName, expectedArgs] of cases) {
      auditMock.mockClear()
      const res = await POST(
        jsonReq(`http://localhost/api/exercise/${ex.id}/slots/${slot.id}/red-infra`, "POST", {
          action,
          ...payload,
        }),
        ctx(ex.id, slot.id),
      )
      expect(res.status, action).toBe(200)
      expect(redInfraMock[mockName], action).toHaveBeenCalledWith(...expectedArgs)
      expect(auditMock).toHaveBeenCalledTimes(1)
      const auditMeta = auditMock.mock.calls[0]![2] as { outcome: string; detail: string }
      expect(auditMeta.outcome).toBe("success")
      expect(auditMeta.detail).toContain(`action=${action}`)
      if (action === "generate_payload") expect(auditMeta.detail).toContain("artifact=art-1")
    }
  })

  it("delivers only after approval and while the exercise runs, and grades the delivered file", async () => {
    const { ex, slot } = seedExercise()
    sessionState.username = "red1"
    sessionState.isAdmin = false
    const target = upsertExerciseVm({ exerciseId: ex.id, slotId: slot.id, proxmoxId: 123, name: "REX1-ws01", cell: "blue", os: "windows" })
    const dest = "C:\\Users\\Public\\Downloads\\stub.exe"
    redInfraMock.planPayloadDelivery.mockResolvedValue({ ok: true, target, artifactId: "art-1", fileName: "stub.exe", domain: "cdn.example", path: dest })
    redInfraMock.deliverPayloadToTarget.mockResolvedValue({ ok: true, path: dest })
    const ask = () =>
      POST(
        jsonReq(`http://localhost/api/exercise/${ex.id}/slots/${slot.id}/red-infra`, "POST", {
          action: "deliver_payload", artifactId: "art-1", fileName: "stub.exe", targetProxmoxId: 123,
        }),
        ctx(ex.id, slot.id),
      )
    expect((await ask()).status).toBe(200)
    const [effect] = listExerciseEffects(ex.id)
    expect(effect).toMatchObject({ status: "pending", checkSpec: { kind: "windows_file_exists", filePath: dest } })

    decideExerciseEffect({ effectId: effect!.id, decidedBy: "white1", decision: "approve" })
    expect(await sendApprovedExerciseEffect(effect!.id, "red1")).toMatchObject({ ok: false, status: 409 })
    expect(redInfraMock.deliverPayloadToTarget).not.toHaveBeenCalled()

    updateExerciseLifecycle(ex.id, "start")
    expect(await sendApprovedExerciseEffect(effect!.id, "red1")).toMatchObject({ ok: true })
    expect(redInfraMock.deliverPayloadToTarget).toHaveBeenCalledWith(
      expect.objectContaining({ id: slot.id }),
      expect.objectContaining({ targetProxmoxId: 123, artifactId: "art-1", fileName: "stub.exe", domain: "cdn.example" }),
    )
    expect(listExerciseGrades(ex.id)).toMatchObject([{ effectId: effect!.id, status: "awaiting" }])

    updateExerciseLifecycle(ex.id, "end")
    expect((await ask()).status).toBe(409)
  })

  it("maps handler failure codes to HTTP statuses, sanitizes audit tokens, and rejects unknown actions", async () => {
    const { ex, slot } = seedExercise()
    sessionState.username = "red1"
    sessionState.isAdmin = false

    for (const [code, status] of [
      ["invalid", 400],
      ["not_found", 404],
      ["conflict", 409],
      ["not_published", 409],
      ["upstream", 502],
    ] as const) {
      redInfraMock.applyRedirector.mockResolvedValueOnce({ ok: false, code, error: `failed:${code}` })
      const res = await POST(
        jsonReq(`http://localhost/api/exercise/${ex.id}/slots/${slot.id}/red-infra`, "POST", {
          action: "apply_redirector",
          domain: "evil\n domain;;;",
        }),
        ctx(ex.id, slot.id),
      )
      expect(res.status, code).toBe(status)
      expect(await res.json()).toEqual({ error: `failed:${code}`, code })
      const auditMeta = auditMock.mock.calls.at(-1)![2] as { outcome: string; detail: string }
      expect(auditMeta.outcome).toBe("failure")
      expect(auditMeta.detail).toContain("domain=evil__domain___")
      expect(auditMeta.detail).not.toContain("\n")
    }

    const before = auditMock.mock.calls.length
    redInfraMock.applyRedirector.mockClear()
    const invalid = await POST(
      jsonReq(`http://localhost/api/exercise/${ex.id}/slots/${slot.id}/red-infra`, "POST", { action: "launch_missiles" }),
      ctx(ex.id, slot.id),
    )
    expect(invalid.status).toBe(400)
    const invalidBody = (await invalid.json()) as { code: string; error: string }
    expect(invalidBody.code).toBe("invalid")
    expect(invalidBody.error).toContain("apply_redirector")
    expect(redInfraMock.applyRedirector).not.toHaveBeenCalled()
    expect(auditMock.mock.calls.length).toBe(before + 1)
    const invalidAudit = auditMock.mock.calls.at(-1)![2] as { outcome: string; detail: string }
    expect(invalidAudit.outcome).toBe("failure")
    expect(invalidAudit.detail).toContain("action=launch_missiles")
  })

  it("returns 404 for unknown exercises or a slot belonging to another exercise", async () => {
    const { ex, slot } = seedExercise()
    sessionState.username = "admin"
    sessionState.isAdmin = true

    const missing = await GET(
      new NextRequest(`http://localhost/api/exercise/missing/slots/${slot.id}/red-infra`),
      ctx("missing", slot.id),
    )
    expect(missing.status).toBe(404)

    const wrongExercise = await POST(
      jsonReq(`http://localhost/api/exercise/other/slots/${slot.id}/red-infra`, "POST", { action: "apply_redirector" }),
      ctx("other", slot.id),
    )
    expect(wrongExercise.status).toBe(404)
    expect(redInfraMock.applyRedirector).not.toHaveBeenCalled()
    expect(auditMock).not.toHaveBeenCalled()
    expect(ex.id).toBeTruthy()
  })
})
