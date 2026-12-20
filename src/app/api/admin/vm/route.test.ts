import { beforeEach, describe, expect, it, vi } from "vitest"
import { NextRequest, NextResponse } from "next/server"
import { DELETE, PUT } from "@/app/api/admin/vm/route"
import { requireAdmin } from "@/lib/session/require-admin"
import { requireProxmoxSsh } from "@/lib/ssh/root-ssh-auth"
import { sshExec } from "@/lib/ssh/proxmox-ssh"

vi.mock("@/lib/session/require-admin", () => ({
  requireAdmin: vi.fn(),
  finishAdminResponse: vi.fn((res: NextResponse) => res),
}))

vi.mock("@/lib/ssh/root-ssh-auth", () => ({
  requireProxmoxSsh: vi.fn(),
}))

vi.mock("@/lib/ssh/proxmox-ssh", () => ({
  sshExec: vi.fn(),
}))

vi.mock("@/lib/lux/lux-api-audit", () => ({
  logLuxRouteAction: vi.fn(),
}))

describe("/api/admin/vm", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(requireAdmin).mockResolvedValue({
      ok: true,
      session: { username: "ludusadmin", apiKey: "ADM.secret", isAdmin: true },
      liveAdmin: true,
    } as never)
    vi.mocked(requireProxmoxSsh).mockReturnValue({
      ok: true,
      creds: { sshHost: "10.0.0.1", sshPort: 22, sshUser: "root", sshPass: "pw" },
    })
  })

  it("uses the validated node query param on multi-node Proxmox clusters", async () => {
    vi.mocked(sshExec).mockImplementation(async (_h, _p, _u, _pw, cmd) => {
      if (cmd[2] === "/nodes") return JSON.stringify([{ node: "pve1" }, { node: "pve2" }])
      return ""
    })

    const res = await PUT(
      new NextRequest("http://localhost/api/admin/vm?proxmoxId=102&action=start&node=pve2", {
        method: "PUT",
      }),
    )

    expect(res.status).toBe(200)
    expect(sshExec).toHaveBeenCalledWith("10.0.0.1", 22, "root", "pw", [
      "pvesh",
      "create",
      "/nodes/pve2/qemu/102/status/start",
    ])
  })

  it("rejects unknown Proxmox node names with 400", async () => {
    vi.mocked(sshExec).mockResolvedValue(JSON.stringify([{ node: "pve1" }]))

    const res = await PUT(
      new NextRequest("http://localhost/api/admin/vm?proxmoxId=102&action=stop&node=../evil", {
        method: "PUT",
      }),
    )

    expect(res.status).toBe(400)
  })

  it("rejects non-numeric proxmoxId on DELETE with 400", async () => {
    const res = await DELETE(
      new NextRequest("http://localhost/api/admin/vm?proxmoxId=102abc", { method: "DELETE" }),
    )
    expect(res.status).toBe(400)
  })
})
