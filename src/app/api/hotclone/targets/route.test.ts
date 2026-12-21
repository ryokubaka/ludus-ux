/**
 * GET /api/hotclone/targets: session gate and effective-user scoping (admin self,
 * admin impersonating, and regular user).
 */
import { beforeEach, describe, expect, it, vi } from "vitest"
import { NextRequest } from "next/server"
import type { HotcloneCaller } from "@/lib/hotclone/access"

const m = vi.hoisted(() => ({
  session: { username: "bob", apiKey: "bob-key", isAdmin: false } as null | {
    username: string
    apiKey: string
    isAdmin: boolean
  },
  admin: false,
  impersonating: false,
  listOwnedTargetRanges: vi.fn(),
}))

vi.mock("@/lib/session/session", () => ({ resolveSession: vi.fn(async () => m.session) }))
vi.mock("@/lib/session/session-admin-check", () => ({ liveSessionIsAdmin: vi.fn(async () => m.admin) }))
vi.mock("@/lib/session/require-admin", () => ({ requireAdmin: vi.fn() }))
vi.mock("@/lib/admin/admin-impersonation-request", () => ({
  resolveAdminImpersonationFromRequest: vi.fn(async () =>
    m.impersonating
      ? { apiKey: "alice-key", ludusPrincipal: "alice", ludusUserId: "AL1", sshLogin: "alice" }
      : { apiKey: null, ludusPrincipal: null, ludusUserId: null, sshLogin: null },
  ),
  effectiveImpersonatedOperatorUsername: vi.fn(async () => (m.impersonating ? "alice" : m.session?.username)),
}))
vi.mock("@/lib/goad/goad-ssh", () => ({ isGoadConfigured: () => true }))
vi.mock("@/lib/ludus/ludus-client", () => ({ ludusRequest: vi.fn() }))
vi.mock("@/lib/settings/settings-store", () => ({ getSettings: () => ({ goadEnabled: true }) }))
vi.mock("@/lib/hotclone/target-ranges", () => ({
  listOwnedTargetRanges: m.listOwnedTargetRanges,
}))

import { GET } from "./route"

function req(): NextRequest {
  return new NextRequest("http://localhost/api/hotclone/targets", { method: "GET" })
}

beforeEach(() => {
  vi.clearAllMocks()
  m.session = { username: "bob", apiKey: "bob-key", isAdmin: false }
  m.admin = false
  m.impersonating = false
  m.listOwnedTargetRanges.mockResolvedValue({ ranges: [] })
})

describe("GET /api/hotclone/targets", () => {
  it("returns 401 without a session", async () => {
    m.session = null
    const res = await GET(req())
    expect(res.status).toBe(401)
    expect(m.listOwnedTargetRanges).not.toHaveBeenCalled()
  })

  it("scopes to the logged-in regular user", async () => {
    m.listOwnedTargetRanges.mockResolvedValue({
      ranges: [{ rangeId: "BOB1", name: "BOB1", rangeNumber: 10, rangeState: "SUCCESS", testingEnabled: false, vmCount: 2, routerOnly: false }],
    })
    const res = await GET(req())
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({
      ranges: [{ rangeId: "BOB1", name: "BOB1", rangeNumber: 10, rangeState: "SUCCESS", testingEnabled: false, vmCount: 2, routerOnly: false }],
    })
    const caller = m.listOwnedTargetRanges.mock.calls[0]![0] as HotcloneCaller
    expect(caller).toMatchObject({
      actorUsername: "bob",
      ownerUsername: "bob",
      apiKey: "bob-key",
      isAdmin: false,
      impersonating: false,
    })
  })

  it("scopes to the admin's own caller when admin is not impersonating", async () => {
    m.session = { username: "admin", apiKey: "admin-key", isAdmin: true }
    m.admin = true
    m.impersonating = false
    const res = await GET(req())
    expect(res.status).toBe(200)
    const caller = m.listOwnedTargetRanges.mock.calls[0]![0] as HotcloneCaller
    expect(caller).toMatchObject({
      actorUsername: "admin",
      ownerUsername: "admin",
      apiKey: "admin-key",
      isAdmin: true,
      impersonating: false,
    })
  })

  it("scopes to the impersonated user when an admin is impersonating", async () => {
    m.session = { username: "admin", apiKey: "admin-key", isAdmin: true }
    m.admin = true
    m.impersonating = true
    const res = await GET(req())
    expect(res.status).toBe(200)
    const caller = m.listOwnedTargetRanges.mock.calls[0]![0] as HotcloneCaller
    expect(caller).toMatchObject({
      actorUsername: "admin",
      ownerUsername: "alice",
      apiKey: "alice-key",
      isAdmin: true,
      impersonating: true,
    })
  })
})
