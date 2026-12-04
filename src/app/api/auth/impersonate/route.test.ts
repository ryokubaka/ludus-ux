import { beforeEach, describe, expect, it, vi } from "vitest"
import { NextRequest } from "next/server"

const m = vi.hoisted(() => ({
  operator: { userId: "hotclone", linuxUser: "hotclone", apiKey: "hotclone-key" },
  fail: null as Error | null,
  saved: null as null | {
    impersonationApiKey: string
    impersonationUserId: string
    impersonationLudusUserId: string
    impersonationSshLogin: string
  },
}))

vi.mock("@/lib/core/mark-route-dynamic", () => ({ markRouteDynamic: vi.fn() }))
vi.mock("@/lib/session/session", () => ({
  resolveSession: vi.fn(),
  clearSessionImpersonation: vi.fn(),
  updateSessionImpersonation: vi.fn(async (_response, _session, args) => {
    m.saved = args
  }),
}))
vi.mock("@/lib/ludus/ludus-client", () => ({ ludusRequest: vi.fn() }))
vi.mock("@/lib/ludus/ludus-user-from-profile", () => ({ ludusCallerFromGetUser: vi.fn() }))
vi.mock("@/lib/session/require-admin", () => ({
  requireAdmin: vi.fn(async () => ({
    ok: true,
    session: { username: "admin", apiKey: "admin-key", isAdmin: true, sessionId: "s1" },
  })),
  finishAdminResponse: vi.fn(async (response: Response) => response),
}))
vi.mock("@/lib/session/security-audit-log", () => ({ clientIpFromRequest: () => "127.0.0.1" }))
vi.mock("@/lib/logs/app-log", () => ({ logAppEvent: vi.fn() }))
vi.mock("@/lib/range/selected-range-cookie", () => ({ clearSelectedRangeCookie: vi.fn() }))
vi.mock("@/lib/hotclone/hotclone-operator", () => ({
  ensureHotcloneOperator: vi.fn(async () => {
    if (m.fail) throw m.fail
    return m.operator
  }),
}))

import { HotcloneError } from "@/lib/hotclone/errors"
import { ensureHotcloneOperator } from "@/lib/hotclone/hotclone-operator"
import { updateSessionImpersonation } from "@/lib/session/session"
import { finishAdminResponse } from "@/lib/session/require-admin"
import { POST } from "./route"

function post(body: unknown) {
  return POST(new NextRequest("http://localhost/api/auth/impersonate", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  }))
}

beforeEach(() => {
  m.fail = null
  m.saved = null
  vi.clearAllMocks()
})

describe("POST /api/auth/impersonate asHotclone", () => {
  it("switches the admin session to hotclone without returning the API key", async () => {
    const res = await post({ asHotclone: true })
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body).toEqual({ ok: true, username: "hotclone" })
    expect(body.apiKey).toBeUndefined()
    expect(ensureHotcloneOperator).toHaveBeenCalledWith("admin-key")
    expect(m.saved).toEqual({
      impersonationApiKey: "hotclone-key",
      impersonationUserId: "hotclone",
      impersonationLudusUserId: "hotclone",
      impersonationSshLogin: "hotclone",
    })
  })

  it("reports a hotclone setup failure", async () => {
    m.fail = new HotcloneError("ludus_error", "Ludus could not create the hotclone user")
    const res = await post({ asHotclone: true })
    expect(res.status).toBe(400)
    expect(await res.json()).toMatchObject({ error: "Ludus could not create the hotclone user" })
    expect(m.saved).toBeNull()
  })

  it("passes the just-updated impersonation session through the cookie refresh", async () => {
    const updated = {
      username: "admin",
      apiKey: "admin-key",
      isAdmin: true,
      sessionId: "s1",
      impersonationApiKey: "hotclone-key",
      impersonationUserId: "hotclone",
      impersonationLudusUserId: "hotclone",
      impersonationSshLogin: "hotclone",
    }
    vi.mocked(updateSessionImpersonation).mockResolvedValueOnce(updated as never)

    const res = await post({ asHotclone: true })

    expect(res.status).toBe(200)
    expect(finishAdminResponse).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ ok: true, session: expect.objectContaining({ sessionId: "s1" }) }),
      updated,
    )
  })
})
