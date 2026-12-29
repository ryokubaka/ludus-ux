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
vi.mock("@/lib/hotclone/source-convert", () => ({ preflightSourceConversion: m.service }))

import { GET } from "./route"

const get = (query: string) => GET(new NextRequest(`http://localhost/api/hotclone/sources/preflight${query}`))

beforeEach(() => {
  m.admin = true
  m.service.mockReset().mockResolvedValue({ ok: true })
})

describe("GET /api/hotclone/sources/preflight", () => {
  it("refuses a non-admin before reading any range", async () => {
    m.admin = false
    expect((await get("?kind=goad&rangeId=LAB")).status).toBe(403)
    expect(m.service).not.toHaveBeenCalled()
  })

  it("needs a kind and a range", async () => {
    for (const query of ["", "?kind=all&rangeId=LAB", "?kind=goad", "?kind=blueprint&rangeId=%20"]) {
      const res = await get(query)
      expect(res.status, query).toBe(400)
      expect(await res.json()).toMatchObject({ code: "bad_request" })
    }
    expect(m.service).not.toHaveBeenCalled()
  })

  it("passes trimmed values through", async () => {
    expect((await get("?kind=blueprint&rangeId=%20LAB%20&blueprintId=bp-1")).status).toBe(200)
    expect(m.service).toHaveBeenCalledWith(expect.anything(), {
      kind: "blueprint", rangeId: "LAB", blueprintId: "bp-1", lab: undefined,
    })
  })

  it("keeps the code of a Hot Clone error", async () => {
    m.service.mockRejectedValue(new HotcloneError("source_not_found", "gone"))
    expect(await (await get("?kind=goad&rangeId=LAB")).json()).toMatchObject({ code: "source_not_found" })
  })
})
