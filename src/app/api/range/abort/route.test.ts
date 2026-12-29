import { beforeEach, describe, expect, it, vi } from "vitest"
import { NextRequest } from "next/server"

const mocks = vi.hoisted(() => ({
  resolveSession: vi.fn(),
  liveSessionIsAdmin: vi.fn(),
  resolveAdminImpersonationFromRequest: vi.fn(),
  effectiveImpersonatedOperatorUsername: vi.fn(),
  ludusRequest: vi.fn(),
  getSettings: vi.fn(() => ({ rootApiKey: "root-key" })),
  invokeCleanup: vi.fn(() => true),
  abortTask: vi.fn(),
  getTask: vi.fn(),
  getRunningTasksForInstance: vi.fn(() => []),
  canAccessGoadTask: vi.fn(),
  assertGoadInstanceAccess: vi.fn(),
  getInstanceRangeLocal: vi.fn(() => null),
  setPbRangeState: vi.fn(async () => null),
  logLuxRouteAction: vi.fn(),
}))

vi.mock("@/lib/session/session", () => ({
  resolveSession: mocks.resolveSession,
}))

vi.mock("@/lib/session/session-admin-check", () => ({
  liveSessionIsAdmin: mocks.liveSessionIsAdmin,
  refreshRevokedAdminCookie: vi.fn(async (res: Response) => res),
}))

vi.mock("@/lib/admin/admin-impersonation-request", () => ({
  resolveAdminImpersonationFromRequest: mocks.resolveAdminImpersonationFromRequest,
  effectiveImpersonatedOperatorUsername: mocks.effectiveImpersonatedOperatorUsername,
}))

vi.mock("@/lib/ludus/ludus-client", () => ({
  ludusRequest: mocks.ludusRequest,
}))

vi.mock("@/lib/settings/settings-store", () => ({
  getSettings: mocks.getSettings,
}))

vi.mock("@/lib/core/task-cleanup-registry", () => ({
  invokeCleanup: mocks.invokeCleanup,
}))

vi.mock("@/lib/goad/goad-task-store", () => ({
  abortTask: mocks.abortTask,
  getTask: mocks.getTask,
  getRunningTasksForInstance: mocks.getRunningTasksForInstance,
}))

vi.mock("@/lib/goad/goad-task-api", () => ({
  canAccessGoadTask: mocks.canAccessGoadTask,
}))

vi.mock("@/lib/goad/goad-instance-access", () => ({
  assertGoadInstanceAccess: mocks.assertGoadInstanceAccess,
}))

vi.mock("@/lib/goad/goad-instance-range-store", () => ({
  getInstanceRangeLocal: mocks.getInstanceRangeLocal,
}))

vi.mock("@/lib/core/pocketbase-client", () => ({
  setPbRangeState: mocks.setPbRangeState,
}))

vi.mock("@/lib/lux/lux-api-audit", () => ({
  logLuxRouteAction: mocks.logLuxRouteAction,
}))

import { POST } from "./route"

function post(body: Record<string, unknown>) {
  return new NextRequest("http://localhost/api/range/abort", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  })
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.resolveSession.mockResolvedValue({
    username: "bob",
    isAdmin: false,
    apiKey: "bob-key",
  })
  mocks.liveSessionIsAdmin.mockResolvedValue(false)
  mocks.resolveAdminImpersonationFromRequest.mockResolvedValue({})
  mocks.effectiveImpersonatedOperatorUsername.mockResolvedValue("bob")
  mocks.assertGoadInstanceAccess.mockResolvedValue(null)
  mocks.canAccessGoadTask.mockResolvedValue(true)
  mocks.getInstanceRangeLocal.mockReturnValue(null)
})

describe("POST /api/range/abort AuthZ", () => {
  it("blocks a non-admin from aborting another tenant's range via rootApiKey or PocketBase", async () => {
    mocks.ludusRequest.mockResolvedValue({
      status: 200,
      data: [{ rangeID: "bob-range", rangeNumber: 2, accessType: "Direct" }],
    })
    const res = await POST(post({ rangeId: "alice-range" }))
    expect(res.status).toBe(403)
    expect(mocks.setPbRangeState).not.toHaveBeenCalled()
    expect(mocks.invokeCleanup).not.toHaveBeenCalled()
    expect(mocks.ludusRequest).not.toHaveBeenCalledWith(
      expect.stringContaining("/range/abort"),
      expect.anything(),
    )
  })

  it("blocks a non-admin from killing another user's GOAD task while aborting their own range", async () => {
    mocks.ludusRequest.mockResolvedValue({
      status: 200,
      data: [{ rangeID: "bob-range", rangeNumber: 2, accessType: "Direct" }],
    })
    mocks.getTask.mockReturnValue({
      id: "goad-alice-1",
      username: "alice",
      instanceId: "alice-inst",
      status: "running",
    })
    mocks.canAccessGoadTask.mockResolvedValue(false)

    const res = await POST(post({ rangeId: "bob-range", goadTaskId: "goad-alice-1" }))
    expect(res.status).toBe(403)
    expect(mocks.invokeCleanup).not.toHaveBeenCalled()
    expect(mocks.abortTask).not.toHaveBeenCalled()
    expect(mocks.setPbRangeState).not.toHaveBeenCalled()
  })

  it("still aborts the caller's own range when the GOAD task id is stale", async () => {
    mocks.ludusRequest.mockResolvedValue({
      status: 200,
      data: [{ rangeID: "bob-range", rangeNumber: 2, accessType: "Direct" }],
    })
    mocks.getTask.mockReturnValue(null)
    await POST(post({ rangeId: "bob-range", goadTaskId: "goad-gone" }))
    expect(mocks.abortTask).not.toHaveBeenCalled()
    expect(mocks.ludusRequest).toHaveBeenCalledWith(expect.stringContaining("/range/abort"), expect.anything())
  }, 20_000)

  it("allows a live admin to abort any range", async () => {
    mocks.liveSessionIsAdmin.mockResolvedValue(true)
    mocks.resolveSession.mockResolvedValue({
      username: "admin",
      isAdmin: true,
      apiKey: "admin-key",
    })
    mocks.ludusRequest.mockImplementation(async (path: string) => {
      if (path.startsWith("/range/abort")) return { status: 200, data: { result: "ok" } }
      return { status: 200, data: { rangeID: "alice-range", rangeState: "ABORTED" } }
    })

    const res = await POST(post({ rangeId: "alice-range" }))
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.success).toBe(true)
  })
})
