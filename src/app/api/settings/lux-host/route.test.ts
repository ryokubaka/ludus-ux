import { beforeEach, describe, expect, it, vi } from "vitest"
import { NextRequest, NextResponse } from "next/server"

vi.mock("@/lib/session/require-admin", () => ({
  requireAdmin: vi.fn(),
  finishAdminResponse: vi.fn((res: NextResponse) => res),
}))
vi.mock("@/lib/lux/lux-api-audit", () => ({
  logLuxRouteAction: vi.fn(),
}))
vi.mock("@/lib/lux/lux-host-status", () => ({
  getLuxHostStatus: vi.fn(),
  syncLuxHostFromSavedSettings: vi.fn(),
  installLuxHostFromSavedSettings: vi.fn(),
}))

import { GET, POST } from "@/app/api/settings/lux-host/route"
import {
  getLuxHostStatus,
  installLuxHostFromSavedSettings,
  syncLuxHostFromSavedSettings,
} from "@/lib/lux/lux-host-status"
import type { LuxHostStatus } from "@/lib/lux/lux-host-types"
import { requireAdmin } from "@/lib/session/require-admin"

const reqAdmin = vi.mocked(requireAdmin)
const getStatus = vi.mocked(getLuxHostStatus)
const syncHost = vi.mocked(syncLuxHostFromSavedSettings)
const installHost = vi.mocked(installLuxHostFromSavedSettings)

const READY: LuxHostStatus = {
  sshConfigured: true,
  sshOk: true,
  sshHost: "10.0.0.8",
  sshPort: 22,
  sshUser: "root",
  isRoot: true,
  binaryPresent: true,
  sudoAll: true,
  sudoHelper: true,
  installed: true,
  hostVersion: 10,
  bundledVersion: 10,
  hostRevision: "a".repeat(64),
  bundledRevision: "a".repeat(64),
  current: true,
  updateKeyOnHost: true,
  updateKeyStored: true,
  updateKeyReady: true,
  canSync: true,
  problem: null,
  checkedAt: 1,
}

beforeEach(() => {
  vi.clearAllMocks()
  reqAdmin.mockResolvedValue({
    ok: true,
    session: { username: "admin", isAdmin: true } as never,
  } as never)
  getStatus.mockResolvedValue(READY)
})

describe("/api/settings/lux-host", () => {
  it("rejects non-admin requests on GET and POST", async () => {
    reqAdmin.mockResolvedValueOnce({
      ok: false,
      response: NextResponse.json({ error: "Admin required" }, { status: 403 }),
    } as never)
    const getRes = await GET(new NextRequest("http://localhost/api/settings/lux-host"))
    expect(getRes.status).toBe(403)

    reqAdmin.mockResolvedValueOnce({
      ok: false,
      response: NextResponse.json({ error: "Not authenticated" }, { status: 401 }),
    } as never)
    const postRes = await POST(
      new NextRequest("http://localhost/api/settings/lux-host", {
        method: "POST",
        body: JSON.stringify({ action: "check" }),
      }),
    )
    expect(postRes.status).toBe(401)
  })

  it("returns status on GET", async () => {
    const res = await GET(new NextRequest("http://localhost/api/settings/lux-host"))
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual(READY)
  })

  it("rejects unknown POST actions with 400", async () => {
    const res = await POST(
      new NextRequest("http://localhost/api/settings/lux-host", {
        method: "POST",
        body: JSON.stringify({ action: "rm" }),
      }),
    )
    expect(res.status).toBe(400)
  })

  it("dispatches check, sync, and install actions", async () => {
    const checkRes = await POST(
      new NextRequest("http://localhost/api/settings/lux-host", {
        method: "POST",
        body: JSON.stringify({ action: "check" }),
      }),
    )
    expect(checkRes.status).toBe(200)
    expect(await checkRes.json()).toEqual({ ok: true, status: READY })

    syncHost.mockResolvedValueOnce({ ok: true, status: READY, message: "synced" })
    const syncRes = await POST(
      new NextRequest("http://localhost/api/settings/lux-host", {
        method: "POST",
        body: JSON.stringify({ action: "sync" }),
      }),
    )
    expect(syncRes.status).toBe(200)
    expect(syncHost).toHaveBeenCalledTimes(1)

    syncHost.mockResolvedValueOnce({
      ok: false,
      status: READY,
      error: "Automatic sync requires root SSH, passwordless sudo, or an existing lux-host update key.",
    })
    const syncBlocked = await POST(
      new NextRequest("http://localhost/api/settings/lux-host", {
        method: "POST",
        body: JSON.stringify({ action: "sync" }),
      }),
    )
    expect(syncBlocked.status).toBe(400)

    installHost.mockResolvedValueOnce({ ok: true, status: READY, message: "installed" })
    const installRes = await POST(
      new NextRequest("http://localhost/api/settings/lux-host", {
        method: "POST",
        body: JSON.stringify({ action: "install", rootPassword: "pw" }),
      }),
    )
    expect(installRes.status).toBe(200)
    expect(installHost).toHaveBeenCalledWith("pw")
  })
})
