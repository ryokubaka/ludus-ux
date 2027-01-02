import { beforeEach, describe, expect, it, vi } from "vitest"
import { NextResponse } from "next/server"
import { notifyInvalidation } from "@/lib/core/process-invalidation"

const m = vi.hoisted(() => ({
  ludusRequest: vi.fn(),
  setSessionCookie: vi.fn(async (..._args: unknown[]) => {}),
  clearSessionImpersonation: vi.fn(async (..._args: unknown[]) => {}),
  clearSelectedRangeCookie: vi.fn(),
}))

vi.mock("@/lib/ludus/ludus-client", () => ({
  ludusRequest: (...args: unknown[]) => m.ludusRequest(...args),
}))

vi.mock("@/lib/session/session-edge", () => ({
  setSessionCookie: (...args: unknown[]) => m.setSessionCookie(...args),
}))

vi.mock("@/lib/session/session-node", () => ({
  clearSessionImpersonation: (...args: unknown[]) => m.clearSessionImpersonation(...args),
}))

vi.mock("@/lib/range/selected-range-cookie", () => ({
  clearSelectedRangeCookie: (...args: unknown[]) => m.clearSelectedRangeCookie(...args),
}))

import {
  clearLiveAdminCache,
  liveSessionIsAdmin,
  pageGateIsAdmin,
  refreshRevokedAdminCookie,
  resolveLudusIsAdmin,
} from "@/lib/session/session-admin-check"
import type { ResolvedSession } from "@/lib/session/session-edge"

function makeSession(overrides: Partial<ResolvedSession> = {}): ResolvedSession {
  return {
    sessionId: "sess-1",
    username: "admin",
    isAdmin: true,
    loginAt: new Date().toISOString(),
    apiKey: "ADM.token",
    ...overrides,
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  clearLiveAdminCache()
})

describe("resolveLudusIsAdmin", () => {
  it("fails closed on HTTP 401/403/404 even when cookie says isAdmin=true", async () => {
    for (const status of [401, 403, 404]) {
      m.ludusRequest.mockResolvedValueOnce({ status, error: "Unauthorized" })
      expect(await resolveLudusIsAdmin(makeSession())).toBe(false)
    }
  })

  it("fails closed when Ludus returns 200 but the user profile is missing/deleted", async () => {
    m.ludusRequest.mockResolvedValueOnce({ status: 200, data: [] })
    expect(await resolveLudusIsAdmin(makeSession())).toBe(false)

    m.ludusRequest.mockResolvedValueOnce({
      status: 200,
      data: [{ userID: "other", name: "other", isAdmin: true }],
    })
    expect(await resolveLudusIsAdmin(makeSession())).toBe(false)
  })

  it("fails closed when apiKey is empty", async () => {
    expect(await resolveLudusIsAdmin(makeSession({ apiKey: "" }))).toBe(false)
    expect(m.ludusRequest).not.toHaveBeenCalled()
  })

  it("returns true when live Ludus profile confirms admin", async () => {
    m.ludusRequest.mockResolvedValueOnce({
      status: 200,
      data: [{ userID: "admin", name: "admin", isAdmin: true }],
    })
    expect(await resolveLudusIsAdmin(makeSession())).toBe(true)
  })

  it("returns false when live Ludus profile demotes admin", async () => {
    m.ludusRequest.mockResolvedValueOnce({
      status: 200,
      data: [{ userID: "admin", name: "admin", isAdmin: false }],
    })
    expect(await resolveLudusIsAdmin(makeSession())).toBe(false)
  })

  it("preserves session flag on transient network or 5xx errors", async () => {
    m.ludusRequest.mockResolvedValueOnce({ status: 0, error: "ECONNREFUSED" })
    expect(await resolveLudusIsAdmin(makeSession({ isAdmin: true }))).toBe(true)

    m.ludusRequest.mockResolvedValueOnce({ status: 503, error: "Service Unavailable" })
    expect(await resolveLudusIsAdmin(makeSession({ isAdmin: true }))).toBe(true)
  })
})

describe("liveSessionIsAdmin and refreshRevokedAdminCookie", () => {
  it("caches a revoked 401 result as false", async () => {
    m.ludusRequest.mockResolvedValueOnce({ status: 401, error: "revoked" })
    const s = makeSession()
    expect(await liveSessionIsAdmin(s)).toBe(false)
    expect(await liveSessionIsAdmin(s)).toBe(false)
    expect(m.ludusRequest).toHaveBeenCalledTimes(1)
  })

  it("clears impersonation state when admin is revoked", async () => {
    const res = NextResponse.json({ ok: true })
    const s = makeSession({
      isAdmin: true,
      impersonationUserId: "victim",
      impersonationApiKey: "VICTIM.key",
    })
    await refreshRevokedAdminCookie(res, s, false)
    expect(m.clearSessionImpersonation).toHaveBeenCalledWith(
      res,
      expect.objectContaining({ sessionId: "sess-1", isAdmin: false }),
    )
    expect(m.clearSelectedRangeCookie).toHaveBeenCalledWith(res)
  })

  it("downgrades cookie without clearing impersonation when no impersonation is active", async () => {
    const res = NextResponse.json({ ok: true })
    const s = makeSession({ isAdmin: true })
    await refreshRevokedAdminCookie(res, s, false)
    expect(m.setSessionCookie).toHaveBeenCalledWith(
      res,
      expect.objectContaining({ sessionId: "sess-1", isAdmin: false }),
    )
    expect(m.clearSessionImpersonation).not.toHaveBeenCalled()
  })

  it.each([408, 429, 503])("keeps the flag on a transient HTTP %i", async (status) => {
    m.ludusRequest.mockResolvedValue({ status, error: "try again" })
    expect(await resolveLudusIsAdmin(makeSession({ isAdmin: true }))).toBe(true)
  })
})

describe("pageGateIsAdmin", () => {
  const profile = (isAdmin: boolean) => ({ status: 200, data: [{ userID: "admin", name: "admin", isAdmin }] })

  it("shares one lookup across page gates and API checks", async () => {
    m.ludusRequest.mockResolvedValue(profile(true))
    const s = makeSession()
    for (let i = 0; i < 5; i++) expect(await pageGateIsAdmin(s)).toBe(true)
    expect(await liveSessionIsAdmin(s)).toBe(true)
    expect(m.ludusRequest).toHaveBeenCalledTimes(1)
  })

  it("sees a demotion right after a user write", async () => {
    m.ludusRequest.mockResolvedValue(profile(true))
    expect(await pageGateIsAdmin(makeSession())).toBe(true)
    m.ludusRequest.mockResolvedValue(profile(false))
    notifyInvalidation("ludus-write", "/user/admin")
    expect(await pageGateIsAdmin(makeSession())).toBe(false)
  })

  it("still honors a promotion the cookie does not know about", async () => {
    m.ludusRequest.mockResolvedValue(profile(true))
    expect(await pageGateIsAdmin(makeSession({ isAdmin: false }))).toBe(true)
  })

  it("does not reuse another session's answer", async () => {
    m.ludusRequest.mockResolvedValueOnce(profile(true)).mockResolvedValueOnce(profile(false))
    expect(await pageGateIsAdmin(makeSession())).toBe(true)
    expect(await pageGateIsAdmin(makeSession({ sessionId: "sess-2" }))).toBe(false)
  })
})
