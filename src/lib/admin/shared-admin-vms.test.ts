import { beforeEach, describe, expect, it, vi } from "vitest"
import { discoverSharedAdminVms } from "@/lib/admin/shared-admin-vms"
import { sshExec } from "@/lib/ssh/proxmox-ssh"

vi.mock("@/lib/ssh/proxmox-ssh", () => ({
  sshExec: vi.fn(),
}))

const CREDS = { sshHost: "10.0.0.1", sshPort: 22, sshUser: "root", sshPass: "pw" }

describe("discoverSharedAdminVms", () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it("returns [] when the ADMIN pool does not exist yet on a fresh host", async () => {
    vi.mocked(sshExec).mockRejectedValue(new Error("pool 'ADMIN' does not exist"))
    await expect(discoverSharedAdminVms(CREDS)).resolves.toEqual([])
  })

  it("throws on genuine SSH failures so stale cache can be preserved", async () => {
    vi.mocked(sshExec).mockRejectedValue(new Error("SSH connection timed out"))
    await expect(discoverSharedAdminVms(CREDS)).rejects.toThrow("SSH connection timed out")
  })

  it("discovers nexus and share VMs while skipping templates", async () => {
    vi.mocked(sshExec).mockImplementation(async (_h, _p, _u, _pw, cmd) => {
      const joined = Array.isArray(cmd) ? cmd.join(" ") : cmd
      if (joined.includes("/pools/ADMIN")) {
        return JSON.stringify({
          members: [
            { vmid: 101, node: "pve1", type: "qemu", template: 0 },
            { vmid: 102, node: "pve2", type: "qemu", template: 0 },
            { vmid: 900, node: "pve1", type: "qemu", template: 1 },
          ],
        })
      }
      if (joined.includes("/qemu/101/status/current")) {
        return JSON.stringify({ name: "ADMIN-nexus-3-oss", status: "running" })
      }
      if (joined.includes("/qemu/101/agent/network-get-interfaces")) {
        return JSON.stringify({
          result: [{ "ip-addresses": [{ "ip-address": "192.0.2.2", "ip-address-type": "ipv4" }] }],
        })
      }
      if (joined.includes("/qemu/102/status/current")) {
        return JSON.stringify({ name: "ADMIN-share", status: "stopped" })
      }
      if (joined.includes("/qemu/102/agent/network-get-interfaces")) {
        throw new Error("VM is not running")
      }
      throw new Error(`unexpected cmd: ${joined}`)
    })

    const vms = await discoverSharedAdminVms(CREDS)
    expect(vms).toEqual([
      {
        vmid: 101,
        name: "ADMIN-nexus-3-oss",
        node: "pve1",
        status: "running",
        ip: "192.0.2.2",
        serviceType: "nexus",
      },
      {
        vmid: 102,
        name: "ADMIN-share",
        node: "pve2",
        status: "stopped",
        ip: "",
        serviceType: "share",
      },
    ])
  })
})
