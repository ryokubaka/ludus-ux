import { NextRequest } from "next/server"
import { beforeEach, describe, expect, it, vi } from "vitest"

const m = vi.hoisted(() => ({
  task: null as null | { id: string; status: string },
  abortTask: vi.fn(),
  completeTask: vi.fn(),
  allowed: true,
}))

vi.mock("@/lib/session/session", () => ({ resolveSession: async () => ({ username: "alice" }) }))
vi.mock("@/lib/goad/goad-task-api", () => ({ canAccessGoadTask: async () => m.allowed }))
vi.mock("@/lib/goad/goad-task-store", () => ({
  getTask: () => m.task,
  abortTask: m.abortTask,
  completeTask: m.completeTask,
}))
vi.mock("@/lib/lux/lux-api-audit", () => ({ logLuxRouteAction: vi.fn() }))

import { beginGoadRunRequest } from "@/lib/goad/goad-run-requests"
import { registerCleanup } from "@/lib/core/task-cleanup-registry"
import { POST } from "./route"

const stop = (taskId: string) =>
  POST(new NextRequest(`https://lux.example/api/goad/tasks/${taskId}/stop`, { method: "POST" }), {
    params: Promise.resolve({ taskId }),
  })

beforeEach(() => {
  vi.clearAllMocks()
  m.allowed = true
})

describe("POST /api/goad/tasks/[taskId]/stop", () => {
  it("ends a task whose SSH command has not started yet", async () => {
    m.task = { id: "t-early", status: "running" }
    expect((await stop("t-early")).status).toBe(200)
    expect(m.abortTask).toHaveBeenCalledWith("t-early")
    const kill = vi.fn()
    registerCleanup("t-early", kill)
    expect(kill).toHaveBeenCalledTimes(1)
  })

  it("does not queue a stop for someone else's task", async () => {
    m.task = { id: "t-other", status: "running" }
    m.allowed = false
    expect((await stop("t-other")).status).toBe(404)
    const kill = vi.fn()
    registerCleanup("t-other", kill)
    expect(kill).not.toHaveBeenCalled()
  })

  it("reports a task it does not know instead of success", async () => {
    m.task = null
    expect((await stop("t-missing")).status).toBe(404)
    expect((await stop("run-aaaaaaaa")).status).toBe(404)
  })

  it("stops the task a request id became, for its own login only", async () => {
    m.task = { id: "t-run", status: "running" }
    beginGoadRunRequest("alice", "run-bbbbbbbb")!.created("t-run")
    beginGoadRunRequest("bob", "run-cccccccc")!.created("t-run")
    expect((await stop("run-cccccccc")).status).toBe(404)
    expect(m.abortTask).not.toHaveBeenCalled()
    expect((await stop("run-bbbbbbbb")).status).toBe(200)
    expect(m.abortTask).toHaveBeenCalledWith("t-run")
  })
})
