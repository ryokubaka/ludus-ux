import { beforeEach, describe, expect, it, vi } from "vitest"
import { NextRequest, NextResponse } from "next/server"
import { DELETE, PUT } from "@/app/api/admin/vm/route"
import { requireAdmin } from "@/lib/session/require-admin"
import { requireProxmoxSsh } from "@/lib/ssh/root-ssh-auth"
import { sshExec } from "@/lib/ssh/proxmox-ssh"
import { getSourceByRangeId, listActiveJobs, listSourcesInternal, listUnresolvedRollbacks } from "@/lib/hotclone/store"

vi.mock("@/lib/hotclone/store", () => ({
  listActiveJobs: vi.fn(() => []),
  listSourcesInternal: vi.fn(() => []),
  getSourceByRangeId: vi.fn(() => null),
  getActiveJobForTarget: vi.fn(() => null),
  listUnresolvedRollbacks: vi.fn(() => []),
}))
vi.mock("@/lib/hotclone/rollback-settle", () => ({ settleRollback: vi.fn(async () => {}) }))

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
    vi.mocked(listActiveJobs).mockReturnValue([])
    vi.mocked(listSourcesInternal).mockReturnValue([])
    vi.mocked(getSourceByRangeId).mockReturnValue(null)
    vi.mocked(listUnresolvedRollbacks).mockReturnValue([])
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

  describe("Hot Clone guard", () => {
    const del = (id = 800001) => DELETE(new NextRequest(`http://localhost/api/admin/vm?proxmoxId=${id}`, { method: "DELETE" }))
    const start = () => PUT(new NextRequest("http://localhost/api/admin/vm?proxmoxId=800001&action=start&node=pve1", { method: "PUT" }))
    const jobs = (state: Record<string, unknown>) =>
      vi.mocked(listActiveJobs).mockReturnValue([{ id: "hcj_1_a", targetRangeId: "LAB7", state }] as never)
    const cluster = (resources: unknown[] | null) =>
      vi.mocked(sshExec).mockImplementation(async (_h, _p, _u, _pw, cmd) => {
        if (cmd[2] === "/cluster/resources") {
          if (!resources) throw new Error("ssh down")
          return JSON.stringify(resources)
        }
        return cmd[2] === "/nodes" ? JSON.stringify([{ node: "pve1" }]) : ""
      })
    const destroyed = () => vi.mocked(sshExec).mock.calls.some((c) => c[4]?.[1] === "delete")

    it("refuses a VM an active job recorded in targetVmids", async () => {
      cluster([{ vmid: 800001 }])
      jobs({ hostJobUuid: "u", targetVmids: [800001] })
      const res = await del()
      expect(res.status).toBe(409)
      expect((await res.json()).code).toBe("target_busy")
      expect(destroyed()).toBe(false)
    })

    it.each([
      ["the cluster lookup fails", null],
      ["the cluster does not list the VM", []],
      ["the VM has no pool while a clone has no recorded VM IDs", [{ vmid: 800001 }]],
    ])("refuses a delete when %s, and still allows power actions", async (_why, resources) => {
      cluster(resources)
      jobs({ hostJobUuid: "u" })
      expect((await del()).status).toBe(409)
      expect(destroyed()).toBe(false)
      expect((await start()).status).toBe(200)
    })

    it("refuses a delete when the Hot Clone records cannot be read", async () => {
      cluster([])
      vi.mocked(listActiveJobs).mockImplementation(() => { throw new Error("db locked") })
      expect((await del()).status).toBe(409)
      expect(destroyed()).toBe(false)
    })

    it("refuses a VM in a source's pool", async () => {
      cluster([{ vmid: 101, pool: "HC1A2B3C" }])
      vi.mocked(listSourcesInternal).mockReturnValue([{ rangeId: "HC1A2B3C", facts: null }] as never)
      vi.mocked(getSourceByRangeId).mockReturnValue({ status: "ready" } as never)
      const res = await del(101)
      expect((await res.json()).code).toBe("source_protected")
    })

    describe("after a failed rollback", () => {
      const leftover = (hostJobEnded: boolean, vms: Array<{ vmid: number; name?: string }> | null) =>
        vi.mocked(listUnresolvedRollbacks).mockReturnValue([{ jobId: "hcj_1_a", targetRangeId: "LAB7", hostJobUuid: "u", hostJobEnded, vms }])

      it("still refuses to delete a VM the job may have left", async () => {
        leftover(true, [{ vmid: 800001, name: "LAB7-dc" }])
        cluster([{ vmid: 800001, name: "LAB7-dc" }])
        const res = await del()
        expect(res.status).toBe(409)
        expect((await res.json()).error).toContain("LAB7")
        expect(destroyed()).toBe(false)
        expect((await start()).status).toBe(200)
        leftover(false, [{ vmid: 800001, name: "LAB7-dc" }])
        expect((await start()).status).toBe(409)
      })

      it("lets go of a VMID that Proxmox gave to another VM", async () => {
        leftover(true, [{ vmid: 800001, name: "LAB7-dc" }])
        cluster([{ vmid: 800001, name: "web", pool: "OTHER" }])
        await del()
        expect(destroyed()).toBe(true)
      })

      it("refuses a pool-less VM while the job may run and its VMs are not known", async () => {
        leftover(false, null)
        cluster([{ vmid: 800001, name: "LAB7-dc" }])
        expect((await del()).status).toBe(409)
        cluster([{ vmid: 800001, name: "web" }])
        expect((await del()).status).toBe(200)
      })
    })

    it("allows the delete when no source or job exists", async () => {
      cluster(null)
      await del()
      expect(destroyed()).toBe(true)
    })
  })
})
