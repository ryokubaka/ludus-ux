/**
 * `/api/hotclone/jobs/[jobId]`, `/stream`, and `/cancel`: visibility, SSE replay, and cancel.
 */
import { mkdtempSync, rmSync } from "fs"
import os from "os"
import path from "path"
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest"
import { NextRequest } from "next/server"

const m = vi.hoisted(() => ({
  session: { username: "alice", isAdmin: false, apiKey: "alice-key" } as { username: string; isAdmin: boolean; apiKey: string } | null,
}))

vi.mock("@/lib/session/session", () => ({ resolveSession: vi.fn(async () => m.session) }))
vi.mock("@/lib/admin/admin-impersonation-request", () => ({
  resolveAdminImpersonationFromRequest: vi.fn(async () => ({ apiKey: null, ludusPrincipal: null, ludusUserId: null, sshLogin: null })),
  effectiveImpersonatedOperatorUsername: vi.fn(async () => m.session?.username ?? ""),
}))
vi.mock("@/lib/session/session-admin-check", () => ({ liveSessionIsAdmin: vi.fn(async () => m.session?.isAdmin === true) }))
vi.mock("@/lib/session/require-admin", () => ({ requireAdmin: vi.fn() }))
vi.mock("@/lib/goad/goad-ssh", () => ({ isGoadConfigured: () => true }))
vi.mock("@/lib/ludus/ludus-client", () => ({ ludusRequest: vi.fn() }))
vi.mock("@/lib/settings/settings-store", () => ({ getSettings: () => ({ goadEnabled: true }) }))
vi.mock("@/lib/lux/lux-api-audit", () => ({ logLuxRouteAction: vi.fn() }))
vi.mock("@/lib/logs/log-line-timestamp", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/logs/log-line-timestamp")>()),
  formatStreamWallHms: () => "01:02:03",
}))

import { resetDbForTests } from "@/lib/core/db"
import { appendJobLine, emitJobEvent, resetJobLogStateForTests } from "@/lib/hotclone/job-log"
import { resetJobRunnerForTests } from "@/lib/hotclone/job-runner"
import { insertJob, updateJob } from "@/lib/hotclone/store"
import { GET as jobGET } from "./route"
import { GET as streamGET } from "./stream/route"
import { POST as cancelPOST } from "./cancel/route"

const prevData = process.env.DATA_DIR
const dirs: string[] = []

beforeEach(() => {
  resetDbForTests()
  resetJobLogStateForTests()
  resetJobRunnerForTests()
  const dir = mkdtempSync(path.join(os.tmpdir(), "lux-hotclone-jobs-"))
  dirs.push(dir)
  process.env.DATA_DIR = dir
  m.session = { username: "alice", isAdmin: false, apiKey: "alice-key" }
})

afterAll(() => {
  resetDbForTests()
  if (prevData === undefined) delete process.env.DATA_DIR
  else process.env.DATA_DIR = prevData
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
})

function aliceJob() {
  return insertJob({
    kind: "deploy",
    sourceId: "hcs_aaaaaaaaaaaa",
    username: "alice",
    actorUsername: "alice",
    targetRangeId: "LAB7",
    payload: { request: { sourceId: "hcs_aaaaaaaaaaaa", target: { mode: "existing", rangeId: "LAB7" }, entry: "blueprints" }, linuxUser: "alice", impersonating: false },
  })
}

const params = (jobId: string) => ({ params: Promise.resolve({ jobId }) })
const req = (jobId: string, suffix = "", method = "GET") =>
  new NextRequest(`http://localhost/api/hotclone/jobs/${jobId}${suffix}`, { method })

async function readAll(res: Response): Promise<string> {
  return new Response(res.body).text()
}

describe("GET /api/hotclone/jobs/[jobId]", () => {
  it("returns the owner's job and 404 for anyone else", async () => {
    const job = aliceJob()
    const own = await jobGET(req(job.id), params(job.id))
    expect(own.status).toBe(200)
    expect((await own.json()).job).toMatchObject({ id: job.id, username: "alice" })

    m.session = { username: "bob", isAdmin: false, apiKey: "bob-key" }
    const other = await jobGET(req(job.id), params(job.id))
    expect(other.status).toBe(404)
    expect(await other.json()).toMatchObject({ code: "job_not_found" })
    expect((await jobGET(req("hcj_1_deadbeef"), params("hcj_1_deadbeef"))).status).toBe(404)

    m.session = { username: "root-admin", isAdmin: true, apiKey: "admin-key" }
    expect((await jobGET(req(job.id), params(job.id))).status).toBe(200)
  })
})

describe("GET /api/hotclone/jobs/[jobId]/stream", () => {
  it("returns 404 with one error frame for another user's job", async () => {
    const job = aliceJob()
    m.session = { username: "bob", isAdmin: false, apiKey: "bob-key" }
    const res = await streamGET(req(job.id, "/stream"), params(job.id))
    expect(res.status).toBe(404)
    expect(res.headers.get("content-type")).toBe("text/event-stream")
    expect(await res.text()).toBe("data: [ERROR] Not found\n\n")
  })

  it("returns 401 without a session", async () => {
    m.session = null
    const res = await streamGET(req("hcj_1_deadbeef", "/stream"), params("hcj_1_deadbeef"))
    expect(res.status).toBe(401)
  })

  it("replays a finished job's frames in order and closes with [EXIT]", async () => {
    const job = aliceJob()
    emitJobEvent(job.id, { type: "step", step: "create_range", index: 1, total: 11, state: "running" })
    appendJobLine(job.id, "created")
    emitJobEvent(job.id, { type: "step", step: "create_range", index: 1, total: 11, state: "done" })
    updateJob(job.id, { status: "succeeded" })
    emitJobEvent(job.id, { type: "status", status: "succeeded" })
    emitJobEvent(job.id, { type: "exit", status: "succeeded" })

    const res = await streamGET(req(job.id, "/stream"), params(job.id))
    expect(res.status).toBe(200)
    expect(res.headers.get("content-type")).toBe("text/event-stream")
    expect(await readAll(res)).toBe(
      [
        `data: [STEP] {"step":"create_range","index":1,"total":11,"state":"running"}`,
        "data: [01:02:03] created",
        `data: [STEP] {"step":"create_range","index":1,"total":11,"state":"done"}`,
        `data: [STATUS] {"status":"succeeded"}`,
        "data: [EXIT] succeeded",
      ].map((l) => `${l}\n\n`).join(""),
    )
  })

  it("streams live frames after the replay", async () => {
    const job = aliceJob()
    appendJobLine(job.id, "stored")
    const res = await streamGET(req(job.id, "/stream"), params(job.id))
    const body = readAll(res)
    appendJobLine(job.id, "live")
    emitJobEvent(job.id, { type: "exit", status: "rolled_back" })
    expect(await body).toBe("data: [01:02:03] stored\n\ndata: [01:02:03] live\n\ndata: [EXIT] rolled_back\n\n")
  })
})

describe("POST /api/hotclone/jobs/[jobId]/cancel", () => {
  it("cancels the owner's queued job and hides it from others", async () => {
    const job = aliceJob()
    m.session = { username: "bob", isAdmin: false, apiKey: "bob-key" }
    expect((await cancelPOST(req(job.id, "/cancel", "POST"), params(job.id))).status).toBe(404)

    m.session = { username: "alice", isAdmin: false, apiKey: "alice-key" }
    const res = await cancelPOST(req(job.id, "/cancel", "POST"), params(job.id))
    expect(res.status).toBe(200)
    expect((await res.json()).job).toMatchObject({ status: "cancelled", cancelRequested: true })
  })
})
