import { beforeEach, describe, expect, it, vi } from "vitest"
import { NextRequest, NextResponse } from "next/server"

const mocks = vi.hoisted(() => ({
  requireAdmin: vi.fn(),
  finishAdminResponse: vi.fn(async (res: NextResponse) => res),
  readProxmoxGuests: vi.fn(),
  requireProxmoxSsh: vi.fn(),
  sshExec: vi.fn(),
  logLuxRouteAction: vi.fn(),
}))

vi.mock("@/lib/session/require-admin", () => ({
  requireAdmin: mocks.requireAdmin,
  finishAdminResponse: mocks.finishAdminResponse,
}))

vi.mock("@/lib/proxmox/proxmox-template-guests-read", () => ({
  readProxmoxGuests: mocks.readProxmoxGuests,
}))

vi.mock("@/lib/ssh/root-ssh-auth", () => ({
  requireProxmoxSsh: mocks.requireProxmoxSsh,
}))

vi.mock("@/lib/ssh/proxmox-ssh", () => ({
  sshExec: mocks.sshExec,
}))

vi.mock("@/lib/lux/lux-api-audit", () => ({
  logLuxRouteAction: mocks.logLuxRouteAction,
}))

import { POST } from "./route"

function post(body: unknown) {
  return new NextRequest("http://localhost/api/templates/convert-to-template", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  })
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.requireAdmin.mockResolvedValue({
    ok: true,
    session: { username: "admin", isAdmin: true, apiKey: "k" },
  })
  mocks.readProxmoxGuests.mockResolvedValue([
    { name: "win11-template", vmid: 210, node: "pve", template: false },
  ])
  mocks.requireProxmoxSsh.mockReturnValue({
    ok: true,
    creds: { sshHost: "10.0.0.1", sshPort: 22, sshUser: "root", sshPass: "" },
  })
  mocks.sshExec.mockResolvedValue("already=no\n")
})

describe("POST /api/templates/convert-to-template", () => {
  it("rejects non-admin callers with 403 from requireAdmin", async () => {
    mocks.requireAdmin.mockResolvedValue({
      ok: false,
      response: NextResponse.json({ error: "Admin access required" }, { status: 403 }),
    })
    const res = await POST(post({ name: "win11-template" }))
    expect(res.status).toBe(403)
    expect(mocks.readProxmoxGuests).not.toHaveBeenCalled()
    expect(mocks.sshExec).not.toHaveBeenCalled()
  })

  it.each(["../evil", "foo..bar", "bad/name", "bad\\name", "bad\nname", "bad\x00name", ""])(
    "rejects unsafe template name %j before touching Proxmox",
    async (name) => {
      const res = await POST(post({ name }))
      expect(res.status).toBe(400)
      expect(mocks.readProxmoxGuests).not.toHaveBeenCalled()
      expect(mocks.sshExec).not.toHaveBeenCalled()
    },
  )

  it("converts a valid non-template VM for an admin", async () => {
    const res = await POST(post({ name: "win11-template" }))
    expect(res.status).toBe(200)
    expect(mocks.sshExec).toHaveBeenCalledWith("10.0.0.1", 22, "root", "", [
      "qm-template",
      "210",
      "win11-template",
    ])
  })
})
