/**
 * Every `/api/hotclone/sources/**` route: admin gate, impersonation, and response shapes.
 * The service layer is mocked; `source-service.test.ts` covers the workflows.
 */
import { beforeEach, describe, expect, it, vi } from "vitest"
import { NextRequest, NextResponse } from "next/server"

const m = vi.hoisted(() => ({
  admin: true,
  impersonating: false,
  service: {
    reconcileSources: vi.fn(),
    reconcileGoadSource: vi.fn(),
    scheduleSourceReconcile: vi.fn(),
    createSource: vi.fn(),
    getSourceDetail: vi.fn(),
    patchSource: vi.fn(),
    startSourceDelete: vi.fn(),
    runSourceAction: vi.fn(),
  },
}))

vi.mock("@/lib/session/require-admin", () => ({
  requireAdmin: vi.fn(async () =>
    m.admin
      ? { ok: true, session: { username: "admin", isAdmin: true, apiKey: "admin-key" } }
      : { ok: false, response: NextResponse.json({ error: "Admin access required" }, { status: 403 }) },
  ),
  finishAdminResponse: vi.fn(async (res: Response) => res),
}))
vi.mock("@/lib/admin/admin-impersonation-request", () => ({
  resolveAdminImpersonationFromRequest: vi.fn(async () =>
    m.impersonating
      ? { apiKey: "alice-key", ludusPrincipal: "alice", ludusUserId: "AL1", sshLogin: "alice" }
      : { apiKey: null, ludusPrincipal: null, ludusUserId: null, sshLogin: null },
  ),
  effectiveImpersonatedOperatorUsername: vi.fn(async () => (m.impersonating ? "alice" : "admin")),
}))
vi.mock("@/lib/session/session-admin-check", () => ({ liveSessionIsAdmin: vi.fn(async () => m.admin) }))
vi.mock("@/lib/goad/goad-ssh", () => ({ isGoadConfigured: () => true }))
vi.mock("@/lib/ludus/ludus-client", () => ({ ludusRequest: vi.fn() }))
vi.mock("@/lib/settings/settings-store", () => ({ getSettings: () => ({ goadEnabled: true }) }))
vi.mock("@/lib/lux/lux-api-audit", () => ({ logLuxRouteAction: vi.fn() }))
vi.mock("@/lib/hotclone/plugin-service", () => ({
  getPluginStatus: vi.fn(async () => ({ ready: true })),
  peekPluginStatus: vi.fn(() => ({ ready: true })),
}))
vi.mock("@/lib/hotclone/source-service", () => m.service)
vi.mock("@/lib/hotclone/source-convert", () => ({
  listConversionCandidates: vi.fn(async () => ({ candidates: [] })),
  preflightSourceConversion: vi.fn(async () => ({
    rangeId: "ALICE",
    kind: "blueprint",
    eligible: true,
    blockers: [],
    warnings: [],
    targetStorage: "local",
    migratesStorage: false,
    stoppedVmCount: 0,
    vmCount: 2,
    rangeNumber: 12,
    goadLab: null,
    goadExtensions: [],
  })),
}))
vi.mock("@/lib/hotclone/store", () => ({
  listSources: vi.fn(() => [{ id: "hcs_aaaaaaaaaaaa" }]),
  getSourceByRangeId: vi.fn((rangeId: string) =>
    rangeId === "HCGLFSTL" ? { id: "hcs_aaaaaaaaaaaa", kind: "goad", rangeId: "HCGLFSTL", status: "deploying" } : null,
  ),
}))

import { HotcloneError } from "@/lib/hotclone/errors"
import { GET as listGET, POST as createPOST } from "./route"
import { GET as candidatesGET } from "./candidates/route"
import { GET as preflightGET } from "./preflight/route"
import { DELETE as sourceDELETE, GET as sourceGET, PATCH as sourcePATCH } from "./[sourceId]/route"
import { POST as actionPOST } from "./[sourceId]/actions/route"

const SID = "hcs_aaaaaaaaaaaa"
const ctx = { params: Promise.resolve({ sourceId: SID }) }

function req(method: string, path: string, body?: unknown): NextRequest {
  return new NextRequest(`http://localhost/api/hotclone/sources${path}`, {
    method,
    headers: { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
}

const calls = {
  list: () => listGET(req("GET", "")),
  candidates: () => candidatesGET(req("GET", "/candidates?kind=blueprint")),
  preflight: () => preflightGET(req("GET", "/preflight?kind=blueprint&rangeId=ALICE&blueprintId=bp-1")),
  create: () => createPOST(req("POST", "", { kind: "blueprint", blueprintId: "bp-1" })),
  detail: () => sourceGET(req("GET", `/${SID}`), ctx),
  patch: () => sourcePATCH(req("PATCH", `/${SID}`, { published: true }), ctx),
  delete: () => sourceDELETE(req("DELETE", `/${SID}`), ctx),
  action: () => actionPOST(req("POST", `/${SID}/actions`, { action: "recheck" }), ctx),
}

beforeEach(() => {
  vi.clearAllMocks()
  m.admin = true
  m.impersonating = false
  m.service.reconcileSources.mockResolvedValue([{ id: SID }])
  m.service.reconcileGoadSource.mockResolvedValue({ id: SID, kind: "goad", rangeId: "HCGLFSTL", status: "ready" })
  m.service.createSource.mockResolvedValue({ source: { id: SID, kind: "blueprint", rangeId: "HC1A2B3C" }, jobId: "hcj_1_aaaaaaaa" })
  m.service.getSourceDetail.mockReturnValue({ source: { id: SID }, clones: [], jobs: [], facts: null })
  m.service.patchSource.mockReturnValue({ id: SID, published: true })
  m.service.startSourceDelete.mockResolvedValue({ jobId: "hcj_2_bbbbbbbb" })
  m.service.runSourceAction.mockResolvedValue({ source: { id: SID } })
})

describe("admin gate", () => {
  it.each(Object.entries(calls))("%s refuses a non-admin", async (_name, call) => {
    m.admin = false
    expect((await call()).status).toBe(403)
  })
})

describe("impersonation", () => {
  it.each(["create", "patch", "delete", "action"] as const)("%s returns 403 impersonation_not_allowed", async (name) => {
    m.impersonating = true
    const res = await calls[name]()
    expect(res.status).toBe(403)
    expect(await res.json()).toEqual({
      error: "Stop impersonating to manage Hot Clone sources. A source belongs to your own Ludus account.",
      code: "impersonation_not_allowed",
    })
    for (const fn of Object.values(m.service)) expect(fn).not.toHaveBeenCalled()
  })

  it.each(["list", "detail"] as const)("%s stays readable with the admin's own key", async (name) => {
    m.impersonating = true
    const res = await calls[name]()
    expect(res.status).toBe(200)
    if (name === "list") expect(m.service.scheduleSourceReconcile).toHaveBeenCalledWith("admin-key")
  })
})

describe("responses", () => {
  it("GET lists sources with pluginReady", async () => {
    const res = await calls.list()
    expect(await res.json()).toEqual({ sources: [{ id: SID }], pluginReady: true })
  })

  it("GET ?rangeId=...&reconcile=1 reconciles a GOAD source even while impersonating", async () => {
    m.impersonating = true
    const res = await listGET(req("GET", "?rangeId=HCGLFSTL&reconcile=1"))
    expect(res.status).toBe(200)
    expect(m.service.reconcileGoadSource).toHaveBeenCalledWith(SID, "admin-key")
    expect(await res.json()).toEqual({
      sources: [{ id: SID, kind: "goad", rangeId: "HCGLFSTL", status: "ready" }],
      pluginReady: true,
    })
  })

  it("POST answers 201 and passes the admin caller", async () => {
    const res = await calls.create()
    expect(res.status).toBe(201)
    expect(m.service.createSource.mock.calls[0]![0]).toMatchObject({ actorUsername: "admin", apiKey: "admin-key", isAdmin: true })
  })

  it("POST rejects an unknown kind", async () => {
    const res = await createPOST(req("POST", "", { kind: "vm" }))
    expect(res.status).toBe(400)
    expect(await res.json()).toMatchObject({ code: "bad_request" })
  })

  it("GET /candidates accepts kind=all, omitted kind, and rejects invalid kind", async () => {
    expect((await candidatesGET(req("GET", "/candidates"))).status).toBe(200)
    expect((await candidatesGET(req("GET", "/candidates?kind=all"))).status).toBe(200)
    const bad = await candidatesGET(req("GET", "/candidates?kind=bogus"))
    expect(bad.status).toBe(400)
    expect(await bad.json()).toMatchObject({ code: "bad_request" })
  })

  it("DELETE answers 202 with the job, or 409 with dependents", async () => {
    expect((await calls.delete()).status).toBe(202)
    m.service.startSourceDelete.mockRejectedValue(
      new HotcloneError("source_has_dependents", "Ranges still depend on this source: LAB7.", undefined, {
        dependents: [{ vmid: 800001, name: "LAB7-dc", pool: "LAB7", status: "running" }],
      }),
    )
    const res = await calls.delete()
    expect(res.status).toBe(409)
    expect(await res.json()).toMatchObject({ code: "source_has_dependents", dependents: [{ vmid: 800001 }] })
  })

  it("PATCH maps source_not_ready to 409", async () => {
    m.service.patchSource.mockImplementation(() => {
      throw new HotcloneError("source_not_ready", "Only a ready source that is not retired can be published.")
    })
    const res = await calls.patch()
    expect(res.status).toBe(409)
    expect(await res.json()).toMatchObject({ code: "source_not_ready" })
  })

  it("actions rejects an unknown action", async () => {
    const res = await actionPOST(req("POST", `/${SID}/actions`, { action: "explode" }), ctx)
    expect(res.status).toBe(400)
    expect(m.service.runSourceAction).not.toHaveBeenCalled()
  })

  it("GET detail maps a missing source to 404", async () => {
    m.service.getSourceDetail.mockImplementation(() => {
      throw new HotcloneError("source_not_found", "That Hot Clone source does not exist.")
    })
    expect((await calls.detail()).status).toBe(404)
  })
})
