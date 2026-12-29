import { beforeEach, describe, expect, it, vi } from "vitest"
import { NextRequest, NextResponse } from "next/server"
import { HotcloneError } from "@/lib/hotclone/errors"

const m = vi.hoisted(() => ({ admin: true, service: vi.fn() }))

vi.mock("@/lib/hotclone/access", () => ({
  requireSourceAdmin: vi.fn(async () =>
    m.admin
      ? { ok: true, caller: { username: "admin", isAdmin: true, apiKey: "k" }, admin: {} }
      : { ok: false, response: NextResponse.json({ error: "Admin access required" }, { status: 403 }) },
  ),
}))
vi.mock("@/lib/session/require-admin", () => ({ finishAdminResponse: vi.fn(async (res: Response) => res) }))
vi.mock("@/lib/hotclone/source-convert", () => ({ listConversionCandidates: m.service }))

import { GET } from "./route"

const get = (query: string) => GET(new NextRequest(`http://localhost/api/hotclone/sources/candidates${query}`))

beforeEach(() => {
  m.admin = true
  m.service.mockReset().mockResolvedValue({ ok: true })
})

describe("GET /api/hotclone/sources/candidates", () => {
  it("refuses a non-admin before reading any range", async () => {
    m.admin = false
    expect((await get("?kind=goad&rangeId=LAB")).status).toBe(403)
    expect(m.service).not.toHaveBeenCalled()
  })

  it("defaults to every kind and passes a trimmed lab", async () => {
    expect((await get("")).status).toBe(200)
    expect(m.service).toHaveBeenLastCalledWith(expect.anything(), { kind: "all", lab: undefined })
    await get("?kind=goad&lab=%20GOAD-Mini%20")
    expect(m.service).toHaveBeenLastCalledWith(expect.anything(), { kind: "goad", lab: "GOAD-Mini" })
  })

  it("rejects an unknown kind and hides an unexpected error", async () => {
    expect((await get("?kind=vm")).status).toBe(400)
    expect(m.service).not.toHaveBeenCalled()
    vi.stubEnv("NODE_ENV", "production")
    m.service.mockRejectedValue(new Error("ssh root@10.0.0.1 failed"))
    const res = await get("")
    expect(res.status).toBeGreaterThanOrEqual(500)
    expect(JSON.stringify(await res.json())).not.toContain("10.0.0.1")
    vi.unstubAllEnvs()
  })

  it("keeps the code of a Hot Clone error", async () => {
    m.service.mockRejectedValue(new HotcloneError("plugin_busy", "busy"))
    expect(await (await get("")).json()).toMatchObject({ code: "plugin_busy" })
  })
})
