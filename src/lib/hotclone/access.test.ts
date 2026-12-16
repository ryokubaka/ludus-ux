import { beforeEach, describe, expect, it, vi } from "vitest"
import { NextRequest } from "next/server"

const mocks = vi.hoisted(() => ({
  imp: { apiKey: null as string | null, ludusPrincipal: null as string | null, ludusUserId: null as string | null, sshLogin: null as string | null },
  effective: "admin",
  liveAdmin: true,
  ludusRequest: vi.fn(),
  goadConfigured: true,
  goadEnabled: true,
  requireAdmin: vi.fn(),
}))

vi.mock("@/lib/admin/admin-impersonation-request", () => ({
  resolveAdminImpersonationFromRequest: vi.fn(async () => mocks.imp),
  effectiveImpersonatedOperatorUsername: vi.fn(async () => mocks.effective),
}))
vi.mock("@/lib/session/session-admin-check", () => ({ liveSessionIsAdmin: vi.fn(async () => mocks.liveAdmin) }))
vi.mock("@/lib/ludus/ludus-client", () => ({ ludusRequest: mocks.ludusRequest }))
vi.mock("@/lib/goad/goad-ssh", () => ({ isGoadConfigured: () => mocks.goadConfigured }))
vi.mock("@/lib/settings/settings-store", () => ({ getSettings: () => ({ goadEnabled: mocks.goadEnabled }) }))
vi.mock("@/lib/session/require-admin", () => ({ requireAdmin: mocks.requireAdmin }))

import {
  assertSourceUsableBy,
  availableSourceView,
  callerCanSeeJob,
  callerCanUseBlueprint,
  callerCanUseGoad,
  requireSourceAdmin,
  resolveCaller,
  type HotcloneCaller,
} from "@/lib/hotclone/access"
import type { HotcloneJob, HotcloneSourceInternal } from "@/lib/hotclone/types"

const session = { username: "admin", isAdmin: true, apiKey: "admin-key" } as never
const req = () => new NextRequest("http://localhost/api/hotclone/available")

function caller(over: Partial<HotcloneCaller> = {}): HotcloneCaller {
  return { actorUsername: "bob", ownerUsername: "bob", apiKey: "bob-key", isAdmin: false, impersonating: false, linuxUser: "bob", ...over }
}

function job(over: Partial<HotcloneJob> = {}): HotcloneJob {
  return {
    id: "hcj_1_aaaaaaaa", kind: "deploy", sourceId: "hcs_aaaaaaaaaaaa", status: "running",
    step: null, stepIndex: 0, stepTotal: 11, error: null, errorCode: null,
    username: "alice", actorUsername: "alice", targetRangeId: "LAB7", goadInstanceId: null,
    cancelRequested: false, lineCount: 0, createdAt: 1, startedAt: 1, endedAt: null,
    ...over,
  }
}

function source(over: Partial<HotcloneSourceInternal> = {}): HotcloneSourceInternal {
  return {
    id: "hcs_aaaaaaaaaaaa", kind: "blueprint", blueprintId: "bp-1", goadLab: null, goadExtensions: [],
    matchKey: "blueprint:bp-1", label: "Lab", rangeId: "HC1A2B3C", rangeNumber: 5, goadInstanceId: null,
    ownerUsername: "admin", status: "ready", statusDetail: null, published: true, retiredAt: null,
    replacesSourceId: null, generation: 1, contentHash: "abc", vmCount: 3, ramMb: 12288, pluginVersion: "0.1.0",
    cloneCount: 2, dependentCount: 1, compat: null, activeJobId: null, createdAt: 1, updatedAt: 2, readyAt: 3,
    lastCheckedAt: 4, lastClonedAt: 5, ownerUserId: "AD1", configYaml: "ludus: []", facts: null, dnsPlan: [],
    ...over,
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.imp = { apiKey: null, ludusPrincipal: null, ludusUserId: null, sshLogin: null }
  mocks.effective = "admin"
  mocks.liveAdmin = true
  mocks.goadConfigured = true
  mocks.goadEnabled = true
})

describe("resolveCaller", () => {
  it("uses the session when not impersonating", async () => {
    expect(await resolveCaller(session, req())).toEqual({
      actorUsername: "admin", ownerUsername: "admin", apiKey: "admin-key", isAdmin: true, impersonating: false, linuxUser: "admin",
    })
  })

  it("takes the impersonated key, operator, and Linux user", async () => {
    mocks.imp = { apiKey: "alice-key", ludusPrincipal: "Alice", ludusUserId: "AL1", sshLogin: "alice" }
    mocks.effective = "alice"
    expect(await resolveCaller(session, req())).toEqual({
      actorUsername: "admin", ownerUsername: "alice", apiKey: "alice-key", isAdmin: true, impersonating: true, linuxUser: "alice",
    })
  })
})

describe("requireSourceAdmin", () => {
  beforeEach(() => mocks.requireAdmin.mockResolvedValue({ ok: true, session }))

  it("refuses a mutating call while impersonating", async () => {
    mocks.imp = { apiKey: "alice-key", ludusPrincipal: "alice", ludusUserId: "AL1", sshLogin: "alice" }
    const gate = await requireSourceAdmin(req(), { mutating: true })
    expect(gate.ok).toBe(false)
    const res = (gate as { response: Response }).response
    expect(res.status).toBe(403)
    expect(await res.json()).toMatchObject({ code: "impersonation_not_allowed" })
  })

  it("lets a read through while impersonating, with the admin's own key", async () => {
    mocks.imp = { apiKey: "alice-key", ludusPrincipal: "alice", ludusUserId: "AL1", sshLogin: "alice" }
    const gate = await requireSourceAdmin(req(), { mutating: false })
    expect(gate.ok && gate.caller).toMatchObject({ apiKey: "admin-key", ownerUsername: "admin", impersonating: true })
  })

  it("passes a non-admin rejection through", async () => {
    mocks.requireAdmin.mockResolvedValue({ ok: false, response: new Response(null, { status: 403 }) })
    const gate = await requireSourceAdmin(req(), { mutating: false })
    expect(gate.ok).toBe(false)
  })
})

describe("callerCanSeeJob", () => {
  it("allows an admin, the effective operator, and the starting admin only", () => {
    expect(callerCanSeeJob(caller({ isAdmin: true }), job())).toBe(true)
    expect(callerCanSeeJob(caller({ ownerUsername: "Alice", actorUsername: "x" }), job())).toBe(true)
    expect(callerCanSeeJob(caller({ actorUsername: "boss" }), job({ actorUsername: "boss" }))).toBe(true)
    expect(callerCanSeeJob(caller(), job())).toBe(false)
  })
})

describe("blueprint and GOAD access", () => {
  it("checks the blueprint list with the caller's key", async () => {
    mocks.ludusRequest.mockResolvedValue({ status: 200, data: { result: [{ blueprintID: "bp-1" }] } })
    expect(await callerCanUseBlueprint(caller(), "bp-1")).toBe(true)
    expect(mocks.ludusRequest).toHaveBeenCalledWith("/blueprints", { apiKey: "bob-key" })
    expect(await callerCanUseBlueprint(caller(), "bp-2")).toBe(false)
    mocks.ludusRequest.mockResolvedValue({ status: 500, error: "x" })
    expect(await callerCanUseBlueprint(caller(), "bp-1")).toBe(false)
  })

  it("GOAD needs the feature on and GOAD configured", () => {
    expect(callerCanUseGoad(caller())).toBe(true)
    mocks.goadEnabled = false
    expect(callerCanUseGoad(caller())).toBe(false)
    mocks.goadEnabled = true
    mocks.goadConfigured = false
    expect(callerCanUseGoad(caller())).toBe(false)
  })

  it("assertSourceUsableBy answers source_not_found, not forbidden", async () => {
    mocks.ludusRequest.mockResolvedValue({ status: 200, data: [] })
    await expect(assertSourceUsableBy(caller(), source())).rejects.toMatchObject({ code: "source_not_found", httpStatus: 404 })
    // A standalone converted Ludus range source (no blueprintId) is usable without blueprint membership.
    await expect(
      assertSourceUsableBy(caller(), source({ kind: "blueprint", blueprintId: null, matchKey: "range:HC1A2B3C" })),
    ).resolves.toBeUndefined()
    mocks.goadConfigured = false
    await expect(assertSourceUsableBy(caller(), source({ kind: "goad", blueprintId: null, goadLab: "GOAD" }))).rejects.toMatchObject({
      code: "source_not_found",
    })
  })
})

describe("availableSourceView", () => {
  it("carries no range ID, owner, config, or facts", () => {
    const view = availableSourceView(source({ facts: { node: "n", rangeId: "HC1A2B3C", pool: "p", vms: [], storage: [], memAvailableMb: 1, collectedAt: 1 } }), { stale: true })
    expect(view).toEqual({
      id: "hcs_aaaaaaaaaaaa",
      kind: "blueprint",
      label: "Lab",
      goadLab: null,
      goadExtensions: [],
      vmCount: 3,
      ramMb: 12288,
      readyAt: 3,
      stale: true,
    })
    const text = JSON.stringify(view)
    for (const secret of ["HC1A2B3C", "admin", "AD1", "ludus: []"]) expect(text).not.toContain(secret)
  })
})
