import { beforeEach, describe, expect, it, vi } from "vitest"
import { NextRequest } from "next/server"

const mocks = vi.hoisted(() => ({
  requireSession: vi.fn(),
  liveSessionIsAdmin: vi.fn(),
  resolveAdminImpersonationFromRequest: vi.fn(),
  ludusRequest: vi.fn(),
  reconcilePbAfterFollowOnLudusDeploy: vi.fn(),
  logLuxRouteAction: vi.fn(),
}))

vi.mock("@/lib/session/require-session", () => ({
  requireSession: mocks.requireSession,
  parseJsonBody: async (req: NextRequest) => req.json().catch(() => ({})),
}))

vi.mock("@/lib/session/session-admin-check", () => ({
  liveSessionIsAdmin: mocks.liveSessionIsAdmin,
  refreshRevokedAdminCookie: vi.fn(async (res: Response) => res),
}))

vi.mock("@/lib/admin/admin-impersonation-request", () => ({
  resolveAdminImpersonationFromRequest: mocks.resolveAdminImpersonationFromRequest,
}))

vi.mock("@/lib/ludus/ludus-client", () => ({
  ludusRequest: mocks.ludusRequest,
}))

vi.mock("@/lib/goad/goad-ludus-reconcile", () => ({
  reconcilePbAfterFollowOnLudusDeploy: mocks.reconcilePbAfterFollowOnLudusDeploy,
}))

vi.mock("@/lib/lux/lux-api-audit", () => ({
  logLuxRouteAction: mocks.logLuxRouteAction,
}))

import { POST } from "./route"

function post(body: Record<string, unknown>) {
  return new NextRequest("http://localhost/api/range/reconcile-pb", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  })
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.requireSession.mockResolvedValue({
    ok: true,
    session: { username: "bob", isAdmin: false, apiKey: "bob-key" },
  })
  mocks.liveSessionIsAdmin.mockResolvedValue(false)
  mocks.resolveAdminImpersonationFromRequest.mockResolvedValue({})
  mocks.reconcilePbAfterFollowOnLudusDeploy.mockResolvedValue({ patched: true, detail: "ok" })
})

describe("POST /api/range/reconcile-pb AuthZ", () => {
  it("blocks a non-admin from reconciling another tenant's range", async () => {
    mocks.ludusRequest.mockResolvedValue({
      status: 200,
      data: [{ rangeID: "bob-range", rangeNumber: 2, accessType: "Direct" }],
    })
    const res = await POST(post({ rangeId: "alice-range" }))
    expect(res.status).toBe(403)
    expect(mocks.reconcilePbAfterFollowOnLudusDeploy).not.toHaveBeenCalled()
  })

  it("reconciles when the non-admin owns the range", async () => {
    mocks.ludusRequest.mockResolvedValue({
      status: 200,
      data: [{ rangeID: "bob-range", rangeNumber: 2, accessType: "Direct" }],
    })
    const res = await POST(post({ rangeId: "bob-range" }))
    expect(res.status).toBe(200)
    expect(mocks.reconcilePbAfterFollowOnLudusDeploy).toHaveBeenCalledWith("bob-range", "bob-key")
  })
})
