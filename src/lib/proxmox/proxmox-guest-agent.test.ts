import { beforeEach, describe, expect, it, vi } from "vitest"

const api = vi.hoisted(() => ({ fetch: vi.fn(), login: vi.fn(), node: vi.fn() }))

vi.mock("@/lib/ludus/ludus-fetch", () => ({ ludusFetch: api.fetch }))
vi.mock("@/lib/proxmox/proxmox-http", () => ({ proxmoxLogin: api.login, proxmoxGetNodeForVmid: api.node }))

import {
  GUEST_EXEC_INPUT_MAX,
  proxmoxGuestExec,
  resetProxmoxGuestExecCacheForTests,
} from "@/lib/proxmox/proxmox-guest-agent"

const creds = { host: "pve", user: "root", password: "secret" }
const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status })
const exited = () => reply({ data: { exited: 1, exitcode: 0, "out-data": "ok" } })

/** Answers each start with the next queued response, and every status poll with success. */
function answerStarts(...starts: Array<() => Response>) {
  api.fetch.mockImplementation(async (url: string) => {
    if (url.includes("exec-status")) return exited()
    return (starts.shift() ?? (() => reply({ data: { pid: 7 } })))()
  })
}

const run = (inputData?: string) => proxmoxGuestExec(creds, 101, ["/bin/true"], { pollMs: 1, inputData })

beforeEach(() => {
  resetProxmoxGuestExecCacheForTests()
  api.fetch.mockReset()
  api.login.mockReset().mockResolvedValue({ cookie: "c", csrf: "t" })
  api.node.mockReset().mockResolvedValue("ludus")
})

describe("proxmoxGuestExec", () => {
  it("signs in and finds the node once for repeated commands", async () => {
    answerStarts()
    expect((await run()).ok).toBe(true)
    expect((await run()).ok).toBe(true)
    expect(api.login).toHaveBeenCalledTimes(1)
    expect(api.node).toHaveBeenCalledTimes(1)
  })

  it("signs in again when the ticket is refused", async () => {
    answerStarts()
    await run()
    answerStarts(() => reply({}, 401))
    expect((await run()).ok).toBe(true)
    expect(api.login).toHaveBeenCalledTimes(2)
  })

  it("looks the node up again when the VM has moved", async () => {
    answerStarts()
    await run()
    api.node.mockResolvedValue("ludus2")
    answerStarts(() => new Response("Configuration file 'nodes/ludus/qemu-server/101.conf' does not exist", { status: 500 }))
    expect((await run()).ok).toBe(true)
    expect(api.node).toHaveBeenCalledTimes(2)
  })

  it("does not repeat a command after any other failure", async () => {
    answerStarts()
    await run()
    api.fetch.mockClear()
    answerStarts(() => reply({ data: null, message: "QEMU guest agent is not running\n" }, 500))
    expect((await run()).error).toBe("Proxmox guest-agent exec failed (HTTP 500): QEMU guest agent is not running")
    expect(api.fetch).toHaveBeenCalledTimes(1)
  })

  it("keeps waiting when a busy guest misses a status poll", async () => {
    const polls = [
      () => new Response("VM 101 qga command 'guest-exec-status' failed - got timeout", { status: 500 }),
      exited,
    ]
    let starts = 0
    api.fetch.mockImplementation(async (url: string) => {
      if (url.includes("exec-status")) return polls.shift()!()
      starts++
      return reply({ data: { pid: 7 } })
    })
    expect(await run()).toMatchObject({ ok: true, stdout: "ok" })
    expect(starts).toBe(1)
  })

  it("stops when a status poll fails for another reason", async () => {
    api.fetch.mockImplementation(async (url: string) =>
      url.includes("exec-status")
        ? new Response("QEMU guest agent is not running", { status: 500 })
        : reply({ data: { pid: 7 } }),
    )
    expect((await run()).error).toContain("not running")
    expect(api.fetch).toHaveBeenCalledTimes(2)
  })

  it("never has two agent requests open on one VM, but lets other VMs go ahead", async () => {
    const open = new Map<string, number>()
    let most = 0
    let vmsAtOnce = 0
    api.fetch.mockImplementation(async (url: string) => {
      const vm = /qemu\/(\d+)\//.exec(url)![1]!
      open.set(vm, (open.get(vm) ?? 0) + 1)
      most = Math.max(most, open.get(vm)!)
      vmsAtOnce = Math.max(vmsAtOnce, [...open.values()].filter((n) => n > 0).length)
      await new Promise((resolve) => setTimeout(resolve, 3))
      open.set(vm, open.get(vm)! - 1)
      return url.includes("exec-status") ? exited() : reply({ data: { pid: 7 } })
    })
    const onVm = (vmid: number) => proxmoxGuestExec(creds, vmid, ["/bin/true"], { pollMs: 1 })
    const results = await Promise.all([onVm(101), onVm(101), onVm(101), onVm(102)])
    expect(results.every((r) => r.ok)).toBe(true)
    expect(most).toBe(1)
    expect(vmsAtOnce).toBe(2)
  })

  it("does not remember a failed sign-in", async () => {
    answerStarts()
    api.login.mockRejectedValueOnce(new Error("Proxmox login failed"))
    expect((await run()).ok).toBe(false)
    expect((await run()).ok).toBe(true)
  })

  it("refuses more input than Proxmox takes, without calling it", async () => {
    const result = await run("x".repeat(GUEST_EXEC_INPUT_MAX + 1))
    expect(result.error).toContain("too much data")
    expect(api.fetch).not.toHaveBeenCalled()
  })
})
