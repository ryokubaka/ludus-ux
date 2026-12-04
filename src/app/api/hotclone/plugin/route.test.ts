import { beforeEach, describe, expect, it, vi } from "vitest"
import { NextRequest, NextResponse } from "next/server"

vi.mock("@/lib/session/require-admin", () => ({
  requireAdmin: vi.fn(),
  finishAdminResponse: vi.fn(async (response: NextResponse) => response),
}))
vi.mock("@/lib/lux/lux-api-audit", () => ({ logLuxRouteAction: vi.fn() }))
vi.mock("@/lib/hotclone/plugin-service", async () => {
  const actual = await vi.importActual<typeof import("@/lib/hotclone/plugin-service")>("@/lib/hotclone/plugin-service")
  return {
    parsePluginActionRequest: actual.parsePluginActionRequest,
    getPluginStatus: vi.fn(),
    runPluginAction: vi.fn(),
  }
})
vi.mock("@/lib/hotclone/host-ops", () => ({ hostOps: {} }))
vi.mock("@/lib/hotclone/store", () => ({ listActiveJobs: vi.fn(() => []), listSources: vi.fn(() => []) }))
vi.mock("@/lib/logs/app-log", () => ({ writeAppLog: vi.fn() }))

import { HotcloneError } from "@/lib/hotclone/errors"
import { getPluginStatus, runPluginAction } from "@/lib/hotclone/plugin-service"
import type { HotclonePluginStatus } from "@/lib/hotclone/types"
import { logLuxRouteAction } from "@/lib/lux/lux-api-audit"
import { requireAdmin } from "@/lib/session/require-admin"
import { GET, POST } from "./route"

const STATUS = { installed: true, ready: true, problem: null } as unknown as HotclonePluginStatus

function asAdmin() {
  vi.mocked(requireAdmin).mockResolvedValue({ ok: true, session: { username: "admin", isAdmin: true } } as never)
}

function post(body: unknown) {
  return POST(
    new NextRequest("http://localhost/api/hotclone/plugin", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: typeof body === "string" ? body : JSON.stringify(body),
    }),
  )
}

beforeEach(() => {
  vi.clearAllMocks()
})

describe("/api/hotclone/plugin", () => {
  it("refuses a non-admin with the requireAdmin response", async () => {
    vi.mocked(requireAdmin).mockResolvedValue({
      ok: false,
      response: NextResponse.json({ error: "Admin access required" }, { status: 403 }),
    })
    expect((await GET(new NextRequest("http://localhost/api/hotclone/plugin"))).status).toBe(403)
    expect((await post({ action: "install" })).status).toBe(403)
    expect(getPluginStatus).not.toHaveBeenCalled()
    expect(runPluginAction).not.toHaveBeenCalled()
  })

  it("GET returns the status and honors ?refresh=1", async () => {
    asAdmin()
    vi.mocked(getPluginStatus).mockResolvedValue(STATUS)
    const res = await GET(new NextRequest("http://localhost/api/hotclone/plugin"))
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual(STATUS)
    expect(getPluginStatus).toHaveBeenLastCalledWith({ refresh: false })
    await GET(new NextRequest("http://localhost/api/hotclone/plugin?refresh=1"))
    expect(getPluginStatus).toHaveBeenLastCalledWith({ refresh: true })
  })

  it("GET maps a host failure to its status and code", async () => {
    asAdmin()
    vi.mocked(getPluginStatus).mockRejectedValue(new HotcloneError("host_op_failed", "lux-host hotclone-status failed (exit 3)"))
    const res = await GET(new NextRequest("http://localhost/api/hotclone/plugin"))
    expect(res.status).toBe(502)
    expect(await res.json()).toEqual({ error: "lux-host hotclone-status failed (exit 3)", code: "host_op_failed" })
  })

  it("POST runs the action as the signed-in admin and audits it", async () => {
    asAdmin()
    vi.mocked(runPluginAction).mockResolvedValue({ ok: true, status: STATUS, log: "installed=yes" })
    const source = { repo: "https://example.com/me/pve-hotclone", tag: "v0.2.0", commit: "c".repeat(40) }
    const res = await post({ action: "install", source })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ ok: true, status: STATUS, log: "installed=yes" })
    expect(runPluginAction).toHaveBeenCalledWith({ action: "install", source }, "admin")
    expect(logLuxRouteAction).toHaveBeenCalledWith(expect.anything(), expect.anything(), { detail: "hotclone plugin install" })
  })

  it("POST rejects a bad body with 400 bad_request", async () => {
    asAdmin()
    for (const body of ["{not json", { action: "reboot" }, { action: "repair", source: { repo: "https://x/y", tag: "v1.0.0", commit: "c".repeat(40) } }]) {
      const res = await post(body)
      expect(res.status).toBe(400)
      expect((await res.json()).code).toBe("bad_request")
    }
    expect(runPluginAction).not.toHaveBeenCalled()
  })

  it("POST returns 409 for busy, protected, and missing-key refusals", async () => {
    asAdmin()
    const cases: Array<[HotcloneError, string]> = [
      [new HotcloneError("plugin_busy", "A Hot Clone job is running."), "plugin_busy"],
      [new HotcloneError("source_protected", "Delete every Hot Clone source first."), "source_protected"],
      [new HotcloneError("update_key_missing", "Install lux-host first."), "update_key_missing"],
    ]
    for (const [err, code] of cases) {
      vi.mocked(runPluginAction).mockRejectedValueOnce(err)
      const res = await post({ action: "uninstall" })
      expect(res.status).toBe(409)
      expect(await res.json()).toEqual({ error: err.message, code })
    }
    expect(logLuxRouteAction).toHaveBeenLastCalledWith(expect.anything(), expect.anything(), {
      detail: "hotclone plugin uninstall",
      outcome: "failure",
    })
  })
})
