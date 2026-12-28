import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { NextRequest } from "next/server"

const gate = vi.hoisted(() => ({
  tasks: [] as { status: string; instanceId?: string }[],
  order: [] as string[],
  source: null as { id: string; goadInstanceId: string | null } | null,
  sourceByInstance: null as { id: string; rangeId: string } | null,
  writeError: null as string | null,
}))

vi.mock("@/lib/session/session", () => ({
  resolveSession: vi.fn(),
}))

vi.mock("@/lib/goad/goad-task-store", () => ({
  getRunningTasksForInstance: (instanceId: string) =>
    gate.tasks.filter((task) => task.status === "running" && task.instanceId === instanceId),
  listTasks: () => gate.tasks,
  getTask: () => null,
  updateTaskInstance: vi.fn(),
}))

vi.mock("@/lib/goad/goad-ssh", () => ({
  listGoadInstances: vi.fn(async () => []),
  listGoadInstancesResult: vi.fn(async () => ({ ok: true, instances: [{ instanceId: "inst-1", ownerUserId: "bob" }] })),
  chownGoadInstance: vi.fn(async () => {
    gate.order.push("chown")
  }),
  writeGoadRangeId: vi.fn(async () => {
    if (gate.writeError) throw new Error(gate.writeError)
    gate.order.push("write")
  }),
  sshExecAsWorkspaceUser: vi.fn(async () => ({ stdout: "", stderr: "", code: 0 })),
  workspaceOwnerLinuxUser: vi.fn(() => "alice"),
}))

vi.mock("@/lib/goad/goad-instance-range-store", () => ({
  setInstanceRangeLocal: vi.fn(() => {
    gate.order.push("sqlite")
  }),
}))

vi.mock("@/lib/hotclone/store", () => ({
  getSourceByRangeId: vi.fn(() => gate.source),
  getSourceByGoadInstance: vi.fn(() => gate.sourceByInstance),
  updateSource: vi.fn(),
}))

vi.mock("@/lib/lux/lux-api-audit", () => ({
  logLuxRouteAction: vi.fn(),
}))

vi.mock("@/lib/settings/settings-store", () => ({
  getSettings: vi.fn(() => ({ proxmoxSshUser: "ludus" })),
}))

vi.mock("@/lib/goad/goad-deploy-handoff-store", () => ({
  createDeployHandoff: vi.fn(),
  linkHandoffToTask: vi.fn(),
}))

vi.mock("@/lib/range/range-ownership-store", () => ({
  setOwnership: vi.fn(),
}))

vi.mock("@/lib/ludus/ludus-client", () => ({
  ludusRequest: vi.fn(),
}))

vi.mock("@/lib/ludus/ludus-user-from-profile", () => ({
  ludusCallerFromGetUser: vi.fn(),
}))

vi.mock("@/lib/ssh/root-ssh-auth", () => ({
  rootPasswordCredsIfSet: vi.fn(() => undefined),
}))

import { POST } from "./route"
import { resolveSession } from "@/lib/session/session"
import { chownGoadInstance, listGoadInstances } from "@/lib/goad/goad-ssh"
import { setInstanceRangeLocal } from "@/lib/goad/goad-instance-range-store"
import { updateSource } from "@/lib/hotclone/store"
import { ludusRequest } from "@/lib/ludus/ludus-client"

const originalGoadSshUser = process.env.GOAD_SSH_USER

function post(instanceIds: string[]) {
  return new NextRequest("http://localhost/api/goad/instances/set-range", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ rangeId: "alice-range", instanceIds }),
  })
}

beforeEach(() => {
  gate.tasks = []
  gate.order = []
  gate.source = null
  gate.sourceByInstance = null
  gate.writeError = null
  vi.clearAllMocks()
  delete process.env.GOAD_SSH_USER
  vi.mocked(resolveSession).mockResolvedValue({
    isAdmin: true,
    username: "alice",
    sshPassword: "secret",
    apiKey: "k",
  } as never)
  vi.mocked(listGoadInstances).mockResolvedValue([
    { instanceId: "inst-1", ownerUserId: "ludus" },
  ] as never)
})

afterEach(() => {
  if (originalGoadSshUser === undefined) delete process.env.GOAD_SSH_USER
  else process.env.GOAD_SSH_USER = originalGoadSshUser
})

describe("POST /api/goad/instances/set-range", () => {
  it("keeps the SQLite mapping when a host-owned workspace is still being written", async () => {
    gate.tasks = [{ status: "running", instanceId: "" }]
    const res = await POST(post(["inst-1"]))
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.results[0]).toMatchObject({ instanceId: "inst-1", ok: true, deferred: true })
    expect(chownGoadInstance).not.toHaveBeenCalled()
    expect(setInstanceRangeLocal).toHaveBeenCalledWith("inst-1", "alice-range")
  })

  it("saves SQLite first, then chowns and writes the range file", async () => {
    const res = await POST(post(["inst-1"]))
    expect(res.status).toBe(200)
    expect(gate.order).toEqual(["sqlite", "chown", "write"])
    expect(chownGoadInstance).toHaveBeenCalledWith("inst-1", "alice")
    expect(setInstanceRangeLocal).toHaveBeenCalledWith("inst-1", "alice-range")
  })

  it("reports success and keeps the mapping when the host file write fails", async () => {
    gate.writeError = "permission denied"
    const res = await POST(post(["inst-1"]))
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.results[0]).toMatchObject({ instanceId: "inst-1", ok: true, deferred: true })
    expect(setInstanceRangeLocal).toHaveBeenCalledWith("inst-1", "alice-range")
  })

  it("records the workspace on a Hot Clone source row", async () => {
    gate.source = { id: "hcs_source", goadInstanceId: null }
    const res = await POST(post(["inst-1"]))
    expect(res.status).toBe(200)
    expect(updateSource).toHaveBeenCalledWith("hcs_source", { goadInstanceId: "inst-1" })
  })

  it("blocks a non-admin from overwriting a Hot Clone source range association", async () => {
    vi.mocked(resolveSession).mockResolvedValue({
      isAdmin: false,
      username: "bob",
      sshPassword: "secret",
      apiKey: "bob-key",
    } as never)
    gate.source = { id: "hcs_source", goadInstanceId: "orig-inst" }
    const res = await POST(post(["inst-1"]))
    expect(res.status).toBe(403)
    expect(updateSource).not.toHaveBeenCalled()
    expect(setInstanceRangeLocal).not.toHaveBeenCalled()
  })

  it("blocks a non-admin from associating an instance with another tenant's range", async () => {
    vi.mocked(resolveSession).mockResolvedValue({
      isAdmin: false,
      username: "bob",
      sshPassword: "secret",
      apiKey: "bob-key",
    } as never)
    vi.mocked(ludusRequest).mockResolvedValue({
      status: 200,
      data: [{ rangeID: "bob-range", rangeNumber: 2, accessType: "Direct" }],
    })
    const res = await POST(post(["inst-1"]))
    expect(res.status).toBe(403)
    expect(setInstanceRangeLocal).not.toHaveBeenCalled()
  })

  it("blocks a non-admin from reassigning a GOAD instance linked to a Hot Clone source", async () => {
    vi.mocked(resolveSession).mockResolvedValue({
      isAdmin: false,
      username: "bob",
      sshPassword: "secret",
      apiKey: "bob-key",
    } as never)
    vi.mocked(ludusRequest).mockResolvedValue({
      status: 200,
      data: [{ rangeID: "alice-range", rangeNumber: 1, accessType: "Direct" }],
    })
    gate.sourceByInstance = { id: "hcs_source", rangeId: "hc-range" }
    const res = await POST(post(["inst-1"]))
    expect(res.status).toBe(207)
    const body = await res.json()
    expect(body.results[0]).toMatchObject({ instanceId: "inst-1", ok: false, error: "Forbidden" })
    expect(setInstanceRangeLocal).not.toHaveBeenCalled()
  })
})
