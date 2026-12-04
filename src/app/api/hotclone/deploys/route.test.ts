/**
 * /api/hotclone/deploys: session gate, who sees which jobs, impersonation, and the POST contract.
 * `deploy-service.test.ts` covers the workflow; here the service start is mocked.
 */
import { mkdtempSync, rmSync } from "fs"
import os from "os"
import path from "path"
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest"
import { NextRequest } from "next/server"

const m = vi.hoisted(() => ({
  session: { username: "bob", apiKey: "bob-test-key", isAdmin: false } as null | { username: string; apiKey: string; isAdmin: boolean },
  admin: false,
  impersonating: false,
  start: vi.fn(),
  audit: [] as Array<{ outcome?: string; detail?: string }>,
}))

vi.mock("@/lib/session/session", () => ({ resolveSession: vi.fn(async () => m.session) }))
vi.mock("@/lib/session/session-admin-check", () => ({ liveSessionIsAdmin: vi.fn(async () => m.admin) }))
vi.mock("@/lib/session/require-admin", () => ({ requireAdmin: vi.fn() }))
vi.mock("@/lib/admin/admin-impersonation-request", () => ({
  resolveAdminImpersonationFromRequest: vi.fn(async () =>
    m.impersonating
      ? { apiKey: "alice-test-key", ludusPrincipal: "alice", ludusUserId: "AL1", sshLogin: "alice-ssh" }
      : { apiKey: null, ludusPrincipal: null, ludusUserId: null, sshLogin: null },
  ),
  effectiveImpersonatedOperatorUsername: vi.fn(async () => (m.impersonating ? "alice" : m.session?.username)),
}))
vi.mock("@/lib/goad/goad-ssh", () => ({ isGoadConfigured: () => true }))
vi.mock("@/lib/ludus/ludus-client", () => ({ ludusRequest: vi.fn() }))
vi.mock("@/lib/settings/settings-store", () => ({ getSettings: () => ({ goadEnabled: true }) }))
vi.mock("@/lib/lux/lux-api-audit", () => ({
  logLuxRouteAction: vi.fn((_req: unknown, _session: unknown, opts?: { outcome?: string; detail?: string }) => {
    m.audit.push({ outcome: opts?.outcome, detail: opts?.detail })
  }),
}))
vi.mock("@/lib/hotclone/deploy-service", async () => {
  const actual = await vi.importActual<typeof import("@/lib/hotclone/deploy-service")>("@/lib/hotclone/deploy-service")
  return { parseDeployRequest: actual.parseDeployRequest, startHotcloneDeploy: m.start }
})
// `deploy-service` is imported for `parseDeployRequest` only; keep its host and Ludus edges out of this test.
vi.mock("@/lib/hotclone/host-ops", () => ({ hostOps: {} }))
vi.mock("@/lib/hotclone/ludus-range", () => ({}))
vi.mock("@/lib/hotclone/plugin-service", () => ({ getPluginStatus: vi.fn() }))
vi.mock("@/lib/hotclone/goad-workspace", () => ({}))
vi.mock("@/lib/goad/goad-ludus-reconcile", () => ({ reconcilePbAfterFollowOnLudusDeploy: vi.fn() }))
vi.mock("@/lib/ludus/ludus-router-template-assert", () => ({ assertRouterTemplateReady: vi.fn() }))
vi.mock("@/lib/ludus/ludus-router-template", () => ({ routerTemplateBlockMessage: vi.fn() }))
vi.mock("@/lib/range/range-deploy-host-patches", () => ({ ensureRangeDeployHostPatches: vi.fn() }))
vi.mock("@/lib/range/range-ownership-store", () => ({ removeOwnership: vi.fn(), setOwnership: vi.fn() }))
vi.mock("@/lib/admin/admin-data", () => ({ bustAdminCache: vi.fn() }))
vi.mock("@/lib/ludus/ludus-cache-revalidate", () => ({ revalidateLudusResource: vi.fn() }))
vi.mock("@/lib/logs/app-log", () => ({ writeAppLog: vi.fn() }))

import { resetDbForTests } from "@/lib/core/db"
import { HotcloneError } from "@/lib/hotclone/errors"
import { insertJob, updateJob } from "@/lib/hotclone/store"
import type { HotcloneDeployRequest, HotcloneJob } from "@/lib/hotclone/types"
import { GET, POST } from "./route"

const prevData = process.env.DATA_DIR
const dirs: string[] = []
const SID = "hcs_aaaaaaaaaaaa"

function req(method: string, query = "", body?: unknown): NextRequest {
  return new NextRequest(`http://localhost/api/hotclone/deploys${query}`, {
    method,
    headers: { "content-type": "application/json" },
    body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
  })
}

function deployJob(username: string, target: string, actor = username) {
  return insertJob({
    kind: "deploy", sourceId: SID, username, actorUsername: actor, targetRangeId: target,
    payload: { request: body(target), linuxUser: username, impersonating: false }, apiKey: "job-secret-key-123456", stepTotal: 11,
  })
}

function body(rangeId = "LAB7"): HotcloneDeployRequest {
  return { sourceId: SID, target: { mode: "new", rangeId, name: "Lab" }, entry: "blueprints" }
}

beforeEach(() => {
  resetDbForTests()
  const dir = mkdtempSync(path.join(os.tmpdir(), "lux-hotclone-deploys-route-"))
  dirs.push(dir)
  process.env.DATA_DIR = dir
  m.session = { username: "bob", apiKey: "bob-test-key", isAdmin: false }
  m.admin = false
  m.impersonating = false
  m.audit = []
  m.start.mockReset()
  m.start.mockResolvedValue({ jobId: "hcj_1_aaaaaaaa", sourceId: SID, targetRangeId: "LAB7" })
})

afterAll(() => {
  resetDbForTests()
  if (prevData === undefined) delete process.env.DATA_DIR
  else process.env.DATA_DIR = prevData
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
})

describe("GET /api/hotclone/deploys", () => {
  beforeEach(() => {
    deployJob("bob", "BOB1")
    deployJob("Bob", "BOB2")
    deployJob("alice", "ALICE1", "admin")
    insertJob({ kind: "source_create", sourceId: SID, username: "bob", actorUsername: "bob", payload: { blueprintId: "bp", publish: false, replacesSourceId: null } })
  })

  const targets = async (res: Response) => ((await res.json()) as { jobs: HotcloneJob[] }).jobs.map((j) => j.targetRangeId).sort()

  it("answers 401 without a session", async () => {
    m.session = null
    expect((await GET(req("GET"))).status).toBe(401)
  })

  it("filters by targetRangeId and rejects an invalid targetRangeId", async () => {
    const res = await GET(req("GET", "?targetRangeId=BOB2"))
    expect(res.status).toBe(200)
    expect(await targets(res)).toEqual(["BOB2"])
    expect((await GET(req("GET", "?targetRangeId=ALICE1"))).status).toBe(200)
    expect(await targets(await GET(req("GET", "?targetRangeId=ALICE1")))).toEqual([])
    expect((await GET(req("GET", "?targetRangeId=bad%20id!"))).status).toBe(400)
  })

  it("shows a user their own deploy jobs only, matched without case, and no other job kind", async () => {
    const res = await GET(req("GET"))
    expect(res.status).toBe(200)
    expect(await targets(res)).toEqual(["BOB1", "BOB2"])
  })

  it("shows an admin who is not impersonating every deploy job", async () => {
    m.session = { username: "admin", apiKey: "admin-key-123456", isAdmin: true }
    m.admin = true
    expect(await targets(await GET(req("GET")))).toEqual(["ALICE1", "BOB1", "BOB2"])
  })

  it("shows an impersonating admin the impersonated user's jobs", async () => {
    m.session = { username: "admin", apiKey: "admin-key-123456", isAdmin: true }
    m.admin = true
    m.impersonating = true
    expect(await targets(await GET(req("GET")))).toEqual(["ALICE1"])
  })

  it("returns the public job shape with no key, payload, or state", async () => {
    const text = await (await GET(req("GET"))).text()
    expect(text).not.toContain("job-secret-key")
    expect(text).not.toContain("payload")
    expect(text).not.toContain("linuxUser")
    const job = (JSON.parse(text) as { jobs: HotcloneJob[] }).jobs[0]!
    expect(Object.keys(job).sort()).toEqual([
      "actorUsername", "cancelRequested", "createdAt", "endedAt", "error", "errorCode", "goadInstanceId", "id", "kind",
      "lineCount", "sourceId", "startedAt", "status", "step", "stepIndex", "stepTotal", "targetRangeId", "username",
    ])
  })

  it("honors limit, caps it at 100, and rejects a limit that is not a number", async () => {
    for (let i = 0; i < 25; i++) updateJob(deployJob("bob", `MANY${i}`).id, { status: "succeeded" })
    expect((await targets(await GET(req("GET")))).length).toBe(20)
    expect((await targets(await GET(req("GET", "?limit=3")))).length).toBe(3)
    expect((await targets(await GET(req("GET", "?limit=5000")))).length).toBe(27)
    const bad = await GET(req("GET", "?limit=abc"))
    expect(bad.status).toBe(400)
    expect(await bad.json()).toMatchObject({ code: "bad_request" })
  })
})

describe("POST /api/hotclone/deploys", () => {
  it("answers 401 without a session and never starts a deploy", async () => {
    m.session = null
    expect((await POST(req("POST", "", body()))).status).toBe(401)
    expect(m.start).not.toHaveBeenCalled()
  })

  it("starts a deploy for the caller and answers 202 with the job", async () => {
    const res = await POST(req("POST", "", body()))
    expect(res.status).toBe(202)
    expect(await res.json()).toEqual({ jobId: "hcj_1_aaaaaaaa", sourceId: SID, targetRangeId: "LAB7" })
    const [caller, request] = m.start.mock.calls[0]!
    expect(caller).toEqual({ actorUsername: "bob", ownerUsername: "bob", apiKey: "bob-test-key", isAdmin: false, impersonating: false, linuxUser: "bob" })
    expect(request).toEqual(body())
    expect(m.audit).toEqual([{ outcome: undefined, detail: `job=hcj_1_aaaaaaaa source=${SID} target=LAB7` }])
  })

  it("honors impersonation: the impersonated user's key, name, and Linux account", async () => {
    m.session = { username: "admin", apiKey: "admin-key-123456", isAdmin: true }
    m.admin = true
    m.impersonating = true
    expect((await POST(req("POST", "", body()))).status).toBe(202)
    expect(m.start.mock.calls[0]![0]).toEqual({
      actorUsername: "admin", ownerUsername: "alice", apiKey: "alice-test-key", isAdmin: true, impersonating: true, linuxUser: "alice-ssh",
    })
  })

  it.each([
    ["a body that is not JSON", "not json", 400, "bad_request"],
    ["a missing target", { sourceId: SID, entry: "blueprints" }, 400, "bad_request"],
    ["a source-shaped target range ID", { sourceId: SID, target: { mode: "new", rangeId: "HC1A2B3C", name: "x" }, entry: "admin" }, 400, "target_invalid"],
  ])("rejects %s before the service runs", async (_name, payload, status, code) => {
    const res = await POST(req("POST", "", payload))
    expect(res.status).toBe(status)
    expect(await res.json()).toMatchObject({ code })
    expect(m.start).not.toHaveBeenCalled()
    expect(m.audit[0]).toMatchObject({ outcome: "failure", detail: code })
  })

  it.each([
    ["source_not_found", 404],
    ["source_not_ready", 409],
    ["target_exists", 409],
    ["target_busy", 409],
    ["plugin_not_installed", 409],
  ] as const)("maps %s from the service to %i with its code", async (code, status) => {
    m.start.mockRejectedValue(new HotcloneError(code, "nope"))
    const res = await POST(req("POST", "", body()))
    expect(res.status).toBe(status)
    expect(await res.json()).toEqual({ error: "nope", code })
  })

  it("answers 500 with a safe message and no code for an unexpected error (production)", async () => {
    vi.stubEnv("NODE_ENV", "production")
    try {
      m.start.mockRejectedValue(new Error("sqlite: disk I/O error at /app/data/ludus-ux.db"))
      const res = await POST(req("POST", "", body()))
      expect(res.status).toBe(500)
      const json = (await res.json()) as { error: string; code?: string }
      expect(json.code).toBeUndefined()
      expect(json.error).not.toContain("/app/data")
    } finally {
      vi.unstubAllEnvs()
    }
  })
})
