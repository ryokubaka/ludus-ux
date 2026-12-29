import { beforeEach, describe, expect, it, vi } from "vitest"
import { NextRequest } from "next/server"

const mocks = vi.hoisted(() => ({
  resolveSession: vi.fn(),
  liveSessionIsAdmin: vi.fn(),
  resolveAdminImpersonationFromRequest: vi.fn(),
}))

vi.mock("@/lib/session/session", () => ({
  resolveSession: mocks.resolveSession,
}))

vi.mock("@/lib/session/session-admin-check", () => ({
  liveSessionIsAdmin: mocks.liveSessionIsAdmin,
}))

vi.mock("@/lib/admin/admin-impersonation-request", () => ({
  resolveAdminImpersonationFromRequest: mocks.resolveAdminImpersonationFromRequest,
}))

import {
  LudushoundSshPasswordRequiredError,
  resolveLudushoundSession,
} from "@/lib/ludushound/ludushound-session"

const req = () => new NextRequest("http://localhost/api/ludushound/generate")

beforeEach(() => {
  vi.clearAllMocks()
  mocks.liveSessionIsAdmin.mockResolvedValue(false)
  mocks.resolveAdminImpersonationFromRequest.mockResolvedValue({})
})

describe("resolveLudushoundSession", () => {
  it("fails closed when a non-admin session lacks sshPassword instead of falling back to host root SSH", async () => {
    mocks.resolveSession.mockResolvedValue({
      username: "alice",
      isAdmin: false,
      apiKey: "alice-key",
    })
    await expect(resolveLudushoundSession(req())).rejects.toBeInstanceOf(
      LudushoundSshPasswordRequiredError,
    )
  })

  it("fails closed for an admin session without sshPassword on per-user operations", async () => {
    mocks.liveSessionIsAdmin.mockResolvedValue(true)
    mocks.resolveSession.mockResolvedValue({
      username: "admin",
      isAdmin: true,
      apiKey: "admin-key",
    })
    await expect(resolveLudushoundSession(req())).rejects.toBeInstanceOf(
      LudushoundSshPasswordRequiredError,
    )
  })

  it("allows admin host fallback only when explicitly requested for admin-only operations", async () => {
    mocks.liveSessionIsAdmin.mockResolvedValue(true)
    mocks.resolveSession.mockResolvedValue({
      username: "admin",
      isAdmin: true,
      apiKey: "admin-key",
    })
    const ctx = await resolveLudushoundSession(req(), { allowAdminHostFallback: true })
    expect(ctx?.creds).toBeUndefined()
    expect(ctx?.isAdmin).toBe(true)
  })

  it("uses the user's own SSH credentials when sshPassword is present", async () => {
    mocks.resolveSession.mockResolvedValue({
      username: "alice",
      isAdmin: false,
      apiKey: "alice-key",
      sshPassword: "pw",
    })
    const ctx = await resolveLudushoundSession(req())
    expect(ctx?.creds).toEqual({ username: "alice", password: "pw" })
  })
})
