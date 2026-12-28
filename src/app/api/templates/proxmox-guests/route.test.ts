import { beforeEach, describe, expect, it, vi } from "vitest"
import { NextRequest, NextResponse } from "next/server"

const mocks = vi.hoisted(() => ({
  requireSession: vi.fn(),
  liveSessionIsAdmin: vi.fn(),
  readProxmoxGuests: vi.fn(),
  ludusRequest: vi.fn(),
}))

vi.mock("@/lib/session/require-session", () => ({ requireSession: mocks.requireSession }))
vi.mock("@/lib/session/session-admin-check", () => ({
  liveSessionIsAdmin: mocks.liveSessionIsAdmin,
  refreshRevokedAdminCookie: async (res: NextResponse) => res,
}))
vi.mock("@/lib/admin/admin-impersonation-request", () => ({
  resolveAdminImpersonationFromRequest: async () => ({ apiKey: null }),
}))
vi.mock("@/lib/ludus/ludus-client", () => ({ ludusRequest: mocks.ludusRequest }))
vi.mock("@/lib/proxmox/proxmox-template-guests-read", () => ({
  readProxmoxGuests: mocks.readProxmoxGuests,
}))

import { GET } from "./route"

const get = () => GET(new NextRequest("http://localhost/api/templates/proxmox-guests"))
const all = [
  { name: "debian-13-template", vmid: 10, node: "pve", template: true },
  { name: "win11-template", vmid: 11, node: "pve", template: false },
  { name: "alice-dc01", vmid: 120, node: "pve", template: false },
  { name: "private-template", vmid: 12, node: "pve", template: true },
]

beforeEach(() => {
  vi.clearAllMocks()
  mocks.requireSession.mockResolvedValue({ ok: true, session: { username: "bob", apiKey: "k" } })
  mocks.readProxmoxGuests.mockResolvedValue(all)
  mocks.ludusRequest.mockResolvedValue({
    status: 200,
    data: [{ name: "debian-13-template" }, { name: "win11-template" }],
  })
})

describe("GET /api/templates/proxmox-guests", () => {
  it("shows a non-admin only finished templates Ludus lists for them, without VMIDs or nodes", async () => {
    mocks.liveSessionIsAdmin.mockResolvedValue(false)
    const body = await (await get()).json()
    expect(body.guests).toEqual([{ name: "debian-13-template", template: true, vmid: 0, node: "" }])
  })

  it("shows a non-admin nothing when their template list cannot be read", async () => {
    mocks.liveSessionIsAdmin.mockResolvedValue(false)
    mocks.ludusRequest.mockResolvedValue({ status: 500, error: "down" })
    expect((await (await get()).json()).guests).toEqual([])
  })

  it("returns every guest to an admin", async () => {
    mocks.liveSessionIsAdmin.mockResolvedValue(true)
    expect((await (await get()).json()).guests).toEqual(all)
  })
})
