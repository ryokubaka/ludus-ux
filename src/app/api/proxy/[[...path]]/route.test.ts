import { beforeEach, describe, expect, it, vi } from "vitest"
import { NextRequest } from "next/server"

const mocks = vi.hoisted(() => ({
  ludusRequest: vi.fn(),
  hotcloneGuardForLudusProxy: vi.fn(),
}))

vi.mock("@/lib/session/session", () => ({
  resolveSession: async () => ({ sessionId: "s", username: "bob", isAdmin: false, apiKey: "k" }),
}))
vi.mock("@/lib/session/session-admin-check", () => ({
  liveSessionIsAdmin: async () => false,
  refreshRevokedAdminCookie: async (res: Response) => res,
}))
vi.mock("@/lib/admin/admin-impersonation-request", () => ({
  resolveAdminImpersonationFromRequest: async () => ({ apiKey: null }),
}))
vi.mock("@/lib/ludus/ludus-client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/ludus/ludus-client")>()),
  ludusRequest: mocks.ludusRequest,
}))
vi.mock("@/lib/hotclone/guard", () => ({
  hotcloneGuardForLudusProxy: mocks.hotcloneGuardForLudusProxy,
}))

import { DELETE, GET } from "./route"

function call(handler: typeof GET, method: string, rawPath: string, segments: string[]) {
  return handler(new NextRequest(`http://localhost/api/proxy/${rawPath}`, { method }), {
    params: Promise.resolve({ path: segments }),
  })
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.ludusRequest.mockResolvedValue({ status: 200, data: { ok: true } })
  mocks.hotcloneGuardForLudusProxy.mockReturnValue({ allowed: true })
})

describe("/api/proxy path guard", () => {
  // Segments as Next hands them to the route: decoded once.
  it.each([
    ["an explicit API prefix", "api/v2/range", ["api", "v2", "range"]],
    ["a mixed-case API prefix", "API/V2/range", ["API", "V2", "range"]],
    ["an encoded parent segment", "x/%252e%252e/range", ["x", "%2e%2e", "range"]],
    ["a decoded parent segment", "x/y/range", ["x", "..", "range"]],
    ["an encoded slash", "x%2frange", ["x/range"]],
    ["an encoded backslash", "x%5crange", ["x\\range"]],
    ["an encoded query", "range%3frangeID=other", ["range?rangeID=other"]],
    ["traversal inside a blueprint id", "blueprints/a%2f..%2f..%2frange", ["blueprints", "a/../../range"]],
  ])("refuses %s before the guard or Ludus sees it", async (_label, raw, segments) => {
    const res = await call(DELETE, "DELETE", raw, segments)
    expect(res.status).toBe(400)
    expect(mocks.hotcloneGuardForLudusProxy).not.toHaveBeenCalled()
    expect(mocks.ludusRequest).not.toHaveBeenCalled()
  })

  it.each([
    ["range?rangeID=LAB1", ["range"]],
    ["templates/logs/history", ["templates", "logs", "history"]],
    ["blueprints/src%2Fad-lab", ["blueprints", "src/ad-lab"]],
    ["ansible/role/geerlingguy.docker", ["ansible", "role", "geerlingguy.docker"]],
  ])("forwards %s", async (raw, segments) => {
    const res = await call(GET, "GET", raw, segments)
    expect(res.status).toBe(200)
    expect(mocks.ludusRequest).toHaveBeenCalledTimes(1)
  })

  it("stops at the Hot Clone guard", async () => {
    mocks.hotcloneGuardForLudusProxy.mockReturnValue({
      allowed: false, status: 409, code: "source_protected", error: "protected",
    })
    const res = await call(DELETE, "DELETE", "range?rangeID=HC", ["range"])
    expect(res.status).toBe(409)
    expect(mocks.ludusRequest).not.toHaveBeenCalled()
  })

  it("retries GET /range once when VMs are missing relative to numberOfVMs and merges them", async () => {
    mocks.ludusRequest
      .mockResolvedValueOnce({
        status: 200,
        data: {
          rangeID: "EX1",
          rangeNumber: 9,
          rangeState: "SUCCESS",
          numberOfVMs: 3,
          VMs: [{ ID: 126, proxmoxID: 126, name: "EX1-target01", ip: "10.9.10.10", poweredOn: true }],
        },
      })
      .mockResolvedValueOnce({
        status: 200,
        data: {
          rangeID: "EX1",
          rangeNumber: 9,
          rangeState: "SUCCESS",
          numberOfVMs: 3,
          VMs: [
            { ID: 125, proxmoxID: 125, name: "EX1-caldera", ip: "10.9.99.10", poweredOn: true },
            { ID: 127, proxmoxID: 127, name: "EX1-kali", ip: "10.9.99.11", poweredOn: true },
          ],
        },
      })
    const res = await call(GET, "GET", "range?rangeID=EX1", ["range"])
    expect(res.status).toBe(200)
    expect(mocks.ludusRequest).toHaveBeenCalledTimes(2)
    const body = (await res.json()) as { VMs: Array<{ proxmoxID: number }> }
    expect(body.VMs.map((v) => v.proxmoxID).sort((a, b) => a - b)).toEqual([125, 126, 127])
  })
})
