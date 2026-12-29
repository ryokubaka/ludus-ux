import { beforeEach, describe, expect, it, vi } from "vitest"
import { NextRequest } from "next/server"

const mocks = vi.hoisted(() => ({
  resolveSession: vi.fn(),
  isGoadConfigured: vi.fn(() => true),
  streamGoadCommand: vi.fn(),
  createTask: vi.fn(() => "goad-1"),
  routerReady: vi.fn(),
}))

vi.mock("@/lib/ludus/ludus-router-template-assert", () => ({ assertRouterTemplateReady: mocks.routerReady }))
vi.mock("@/lib/ludus/ludus-wall-clock", () => ({ refreshLudusWallClockFromSsh: vi.fn(async () => {}) }))
vi.mock("@/lib/logs/app-log", () => ({ logAppEvent: vi.fn() }))
vi.mock("@/lib/goad/goad-task-store", () => ({
  createTask: mocks.createTask,
  appendLine: (_id: string, line: string) => line,
  completeTask: vi.fn(),
  getTask: () => ({ lines: [], status: "running" }),
}))

vi.mock("@/lib/session/session", () => ({
  resolveSession: mocks.resolveSession,
}))

vi.mock("@/lib/goad/goad-ssh", () => ({
  isGoadConfigured: mocks.isGoadConfigured,
  streamGoadCommand: mocks.streamGoadCommand,
  readGoadRangeId: vi.fn(),
  listGoadInstances: vi.fn(async () => []),
  sshExecAsWorkspaceUser: vi.fn(),
}))

vi.mock("@/lib/admin/admin-impersonation-request", () => ({
  resolveAdminImpersonationFromRequest: vi.fn(async () => ({})),
}))

vi.mock("@/lib/session/session-admin-check", () => ({
  liveSessionIsAdmin: vi.fn(async () => false),
}))

vi.mock("@/lib/goad/goad-instance-access", () => ({
  assertGoadInstanceAccess: vi.fn(async () => null),
  goadTargetInstanceIds: vi.fn(() => []),
}))

vi.mock("@/lib/goad/goad-instance-range-store", () => ({
  getInstanceRangeLocal: vi.fn(() => null),
}))

vi.mock("@/lib/hotclone/guard", () => ({
  hotcloneRangeGuard: vi.fn(() => ({ allowed: true })),
}))

import { readGoadRunRequest, stopGoadRunRequest } from "@/lib/goad/goad-run-requests"
import { POST } from "./route"

beforeEach(() => {
  vi.clearAllMocks()
  mocks.resolveSession.mockResolvedValue({
    username: "alice",
    isAdmin: false,
    apiKey: "alice-key",
    sshPassword: "secret",
  })
})

describe("POST /api/goad/execute CSRF origin gate", () => {
  it("blocks cross-site POST requests with 403 JSON before executing GOAD", async () => {
    const req = new NextRequest("https://lux.example/api/goad/execute", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "sec-fetch-site": "cross-site",
        origin: "https://evil.example",
        host: "lux.example",
      },
      body: JSON.stringify({ args: "-t check" }),
    })
    const res = await POST(req)
    expect(res.status).toBe(403)
    const body = await res.json()
    expect(body.error).toMatch(/cross-origin/i)
    expect(mocks.streamGoadCommand).not.toHaveBeenCalled()
  })

  it("blocks mismatched port Origin headers (e.g. Proxmox :8006) with 403 JSON", async () => {
    const req = new NextRequest("https://lux.example/api/goad/execute", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: "https://lux.example:8006",
        host: "lux.example:443",
      },
      body: JSON.stringify({ args: "-t check" }),
    })
    const res = await POST(req)
    expect(res.status).toBe(403)
    expect(mocks.streamGoadCommand).not.toHaveBeenCalled()
  })
})

describe("POST /api/goad/execute run request id", () => {
  const execute = (requestId: string) =>
    POST(new NextRequest("https://lux.example/api/goad/execute", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ args: "-t check", requestId }),
    }))

  it("creates no task when Stop arrives while the run is still being prepared", async () => {
    let ready!: (value: { ok: boolean }) => void
    mocks.routerReady.mockReturnValue(new Promise((resolve) => { ready = resolve }))
    const pending = execute("run-stop0001")
    await vi.waitFor(() => expect(mocks.routerReady).toHaveBeenCalled())
    expect(stopGoadRunRequest("alice", "run-stop0001")).toEqual({ status: "pending" })
    ready({ ok: true })
    expect((await pending).status).toBe(409)
    expect(mocks.createTask).not.toHaveBeenCalled()
    expect(readGoadRunRequest("alice", "run-stop0001")).toEqual({ status: "ended" })
  })

  it("can name the task although the browser never read [TASKID]", async () => {
    mocks.routerReady.mockResolvedValue({ ok: true })
    mocks.streamGoadCommand.mockReturnValue(new Promise(() => {}))
    const res = await execute("run-lost0001")
    await res.body?.cancel()
    expect(readGoadRunRequest("alice", "run-lost0001")).toEqual({ status: "task", taskId: "goad-1" })
  })

  it("does not start the same request twice", async () => {
    mocks.routerReady.mockResolvedValue({ ok: false })
    await execute("run-twice001")
    expect((await execute("run-twice001")).status).toBe(409)
  })
})
