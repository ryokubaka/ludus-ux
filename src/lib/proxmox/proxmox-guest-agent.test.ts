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
    answerStarts(() => new Response("QEMU guest agent is not running", { status: 500 }))
    expect((await run()).ok).toBe(false)
    expect(api.fetch).toHaveBeenCalledTimes(1)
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
