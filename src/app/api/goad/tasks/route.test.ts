import { beforeEach, describe, expect, it, vi } from "vitest"
import { NextRequest } from "next/server"
import type { GoadTask } from "@/lib/goad/goad-task-store"

const gate = vi.hoisted(() => ({
  tasks: [] as GoadTask[],
  instances: [] as { instanceId: string; ownerUserId: string }[],
  isAdmin: false,
  username: "bob",
}))

vi.mock("@/lib/session/session", () => ({ resolveSession: vi.fn() }))
vi.mock("@/lib/session/session-admin-check", () => ({
  liveSessionIsAdmin: async () => gate.isAdmin,
}))
vi.mock("@/lib/admin/admin-impersonation-request", () => ({
  effectiveImpersonatedOperatorUsername: async () => gate.username,
}))
vi.mock("@/lib/logs/app-log", () => ({ writeAppLog: vi.fn() }))
vi.mock("@/lib/settings/settings-store", () => ({ getSettings: () => ({ proxmoxSshUser: "ludus" }) }))
vi.mock("@/lib/goad/goad-ssh", () => ({
  listGoadInstancesResult: vi.fn(async () => ({ ok: true, instances: gate.instances })),
}))
vi.mock("@/lib/goad/goad-task-store", () => ({
  listTasks: () => gate.tasks,
}))

import { resolveSession } from "@/lib/session/session"
import { GET } from "./route"

function task(partial: Partial<GoadTask> & Pick<GoadTask, "id" | "username">): GoadTask {
  return {
    command: "install",
    lines: [],
    lineCount: 1,
    status: "running",
    startedAt: 1,
    ...partial,
  }
}

function get(url: string) {
  return GET(new NextRequest(url))
}

beforeEach(() => {
  vi.clearAllMocks()
  gate.isAdmin = false
  gate.username = "bob"
  gate.instances = [{ instanceId: "lab-bob", ownerUserId: "bob" }]
  gate.tasks = [
    task({ id: "bob-run", username: "bob", instanceId: "lab-bob" }),
    task({ id: "hotclone-run", username: "hotclone", instanceId: "lab-bob", command: "use lab-bob; install" }),
    task({ id: "other", username: "alice", instanceId: "lab-alice" }),
  ]
  vi.mocked(resolveSession).mockResolvedValue({ username: "bob", isAdmin: false, apiKey: "k" } as never)
})

describe("GET /api/goad/tasks", () => {
  it("returns only the caller's tasks when no instance is named", async () => {
    const res = await get("http://localhost/api/goad/tasks")
    expect(res.status).toBe(200)
    const body = (await res.json()) as { tasks: { id: string }[] }
    expect(body.tasks.map((row) => row.id)).toEqual(["bob-run"])
  })

  it("includes a hotclone-owned install for an admin reading that workspace", async () => {
    gate.isAdmin = true
    vi.mocked(resolveSession).mockResolvedValue({ username: "admin", isAdmin: true, apiKey: "k" } as never)
    gate.username = "admin"
    const res = await get("http://localhost/api/goad/tasks?instanceId=lab-bob")
    expect(res.status).toBe(200)
    const body = (await res.json()) as { tasks: { id: string }[] }
    expect(body.tasks.map((row) => row.id).sort()).toEqual(["bob-run", "hotclone-run"])
  })

  it("hides another user's task from a non-admin on their own workspace", async () => {
    const res = await get("http://localhost/api/goad/tasks?instanceId=lab-bob")
    expect(res.status).toBe(200)
    const body = (await res.json()) as { tasks: { id: string }[] }
    expect(body.tasks.map((row) => row.id)).toEqual(["bob-run"])
  })

  it("refuses a workspace the caller cannot open", async () => {
    const res = await get("http://localhost/api/goad/tasks?instanceId=lab-alice")
    expect(res.status).toBe(403)
  })

  it("rejects an instance id that is not a workspace name", async () => {
    const res = await get("http://localhost/api/goad/tasks?instanceId=../etc")
    expect(res.status).toBe(400)
  })
})
