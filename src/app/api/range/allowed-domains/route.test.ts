import { beforeEach, describe, expect, it, vi } from "vitest"
import { NextRequest } from "next/server"

const mocks = vi.hoisted(() => ({
  resolveSession: vi.fn(),
  liveSessionIsAdmin: vi.fn(),
  resolveAdminImpersonationFromRequest: vi.fn(),
  ludusRequest: vi.fn(),
  getSettings: vi.fn(() => ({ rootApiKey: "root-key", ludusAdminUrl: "https://127.0.0.1:8081" })),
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
}))

vi.mock("@/lib/ludus/ludus-client", () => ({
  ludusRequest: mocks.ludusRequest,
}))

vi.mock("@/lib/settings/settings-store", () => ({
  getSettings: mocks.getSettings,
}))

import { GET } from "./route"

beforeEach(() => {
  vi.clearAllMocks()
  mocks.resolveSession.mockResolvedValue({
    username: "bob",
    isAdmin: false,
    apiKey: "bob-key",
  })
  mocks.liveSessionIsAdmin.mockResolvedValue(false)
  mocks.resolveAdminImpersonationFromRequest.mockResolvedValue({})
})

describe("GET /api/range/allowed-domains AuthZ", () => {
  it("returns 403 and never falls back to rootApiKey when a non-admin requests another tenant's range", async () => {
    mocks.ludusRequest.mockResolvedValue({ status: 403, error: "Forbidden" })
    const res = await GET(new NextRequest("http://localhost/api/range/allowed-domains?rangeId=alice-range"))
    expect(res.status).toBe(403)
    expect(mocks.ludusRequest).toHaveBeenCalledTimes(1)
    expect(mocks.ludusRequest).not.toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ useAdminEndpoint: true }),
    )
  })

  it("allows admin fallback only after caller access to their own range is verified", async () => {
    mocks.ludusRequest
      .mockResolvedValueOnce({ status: 200, data: { rangeID: "bob-range", allowedDomains: [] } })
      .mockResolvedValueOnce({ status: 200, data: { rangeID: "bob-range", allowedDomains: ["example.com"] } })
    const res = await GET(new NextRequest("http://localhost/api/range/allowed-domains?rangeId=bob-range"))
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.allowedDomains).toEqual(["example.com"])
  })
})
