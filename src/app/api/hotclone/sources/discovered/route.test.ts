import { beforeEach, describe, expect, it, vi } from "vitest"
import { NextRequest, NextResponse } from "next/server"
import { HotcloneError } from "@/lib/hotclone/errors"

const m = vi.hoisted(() => ({ admin: true, gate: vi.fn(), list: vi.fn(), add: vi.fn() }))

vi.mock("@/lib/hotclone/access", () => ({
  requireSourceAdmin: vi.fn(async (_req: unknown, opts: unknown) => {
    m.gate(opts)
    return m.admin
      ? { ok: true, caller: { apiKey: "k" }, admin: { session: { username: "admin" } } }
      : { ok: false, response: NextResponse.json({ error: "Admin access required" }, { status: 403 }) }
  }),
}))
vi.mock("@/lib/session/require-admin", () => ({ finishAdminResponse: vi.fn(async (res: Response) => res) }))
vi.mock("@/lib/lux/lux-api-audit", () => ({ logLuxRouteAction: vi.fn() }))
vi.mock("@/lib/hotclone/source-discovery", () => ({ listDiscoveredSources: m.list, addDiscoveredSource: m.add }))

import { GET, POST } from "./route"

const url = "http://localhost/api/hotclone/sources/discovered"
const post = (body: string) => POST(new NextRequest(url, { method: "POST", body }))

beforeEach(() => {
  vi.clearAllMocks()
  m.admin = true
  m.list.mockResolvedValue({ sources: [] })
  m.add.mockResolvedValue({ id: "hcs_1", kind: "goad", rangeId: "HCGL0001" })
})

describe("/api/hotclone/sources/discovered", () => {
  it("refuses a non-admin before reading or adding anything", async () => {
    m.admin = false
    expect((await GET(new NextRequest(url))).status).toBe(403)
    expect((await post('{"rangeId":"HCGL0001"}')).status).toBe(403)
    expect(m.list).not.toHaveBeenCalled()
    expect(m.add).not.toHaveBeenCalled()
  })

  it("lists as a read and adds as a change", async () => {
    expect(await (await GET(new NextRequest(url))).json()).toEqual({ sources: [] })
    expect(m.gate).toHaveBeenLastCalledWith({ mutating: false })
    const res = await post('{"rangeId":"HCGL0001"}')
    expect(res.status).toBe(201)
    expect(await res.json()).toMatchObject({ source: { id: "hcs_1" } })
    expect(m.gate).toHaveBeenLastCalledWith({ mutating: true })
    expect(m.add).toHaveBeenCalledWith({ apiKey: "k" }, "HCGL0001")
  })

  it("passes a broken body on as no range ID and keeps the error code", async () => {
    m.add.mockRejectedValue(new HotcloneError("bad_request", "bad"))
    const res = await post("not json")
    expect(res.status).toBe(400)
    expect(await res.json()).toMatchObject({ code: "bad_request" })
    expect(m.add).toHaveBeenCalledWith(expect.anything(), undefined)
  })
})
