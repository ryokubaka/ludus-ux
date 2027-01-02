import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { getDb } from "@/lib/core/db"
import { notifyInvalidation } from "@/lib/core/process-invalidation"
import {
  recordActiveDeployLogs,
  resetDeployLogClockRecorderStateForTest,
  startDeployLogClockLoop,
} from "@/lib/logs/deploy-log-clock-recorder"
import { listDeployLogClocks } from "@/lib/logs/deploy-log-clock-store"

const host = vi.hoisted(() => ({ logs: new Map<string, string>(), probes: 0, bytesRead: 0, ops: [] as string[] }))

vi.mock("@/lib/settings/settings-store", () => ({
  getSettings: () => ({ sshHost: "h", sshPort: 22, proxmoxSshUser: "root", proxmoxSshPassword: "pw" }),
}))
vi.mock("@/lib/ssh/root-ssh-auth", () => ({ isRootProxmoxSshConfigured: () => true }))
vi.mock("@/lib/ludus/ludus-wall-clock", () => ({ refreshLudusWallClockFromSsh: async () => {} }))
vi.mock("@/lib/ssh/proxmox-ssh", () => ({
  sshExec: async (_h: string, _p: number, _u: string, _pw: string, args: string[], opts?: { raw?: boolean }) => {
    const [, op, id, from, len] = args
    host.ops.push(op)
    if (op === "active") {
      host.probes++
      return [...host.logs].map(([k, v]) => `${k}\t${Buffer.byteLength(v)}\t0`).join("\n")
    }
    const all = Buffer.from(host.logs.get(id) ?? "")
    const out = op === "suffix" ? all.subarray(Number(from) - 1, Number(from) - 1 + Number(len)) : all
    host.bytesRead += out.length
    return opts?.raw ? out.toString() : out.toString().trim()
  },
}))

const line = (i: number) => `ok: [host-${i}] — ${"x".repeat(60)}\n\n`
const lines = (n: number, prefix = "") => Array.from({ length: n }, (_, i) => prefix + line(i)).join("")

beforeEach(() => {
  resetDeployLogClockRecorderStateForTest()
  listDeployLogClocks("x")
  getDb().exec("DELETE FROM deploy_log_clock")
  Object.assign(host, { logs: new Map(), probes: 0, bytesRead: 0, ops: [] })
})
afterEach(() => {
  resetDeployLogClockRecorderStateForTest()
  vi.useRealTimers()
})

describe("deploy log clock recorder", () => {
  it("backs off while idle and wakes on deploy", async () => {
    vi.useFakeTimers()
    startDeployLogClockLoop()
    await vi.advanceTimersByTimeAsync(60 * 60_000)
    // Every 2 seconds would be 1,800 probes an hour.
    expect(host.probes).toBeLessThan(130)

    const before = host.probes
    notifyInvalidation("ludus-write", "/range/deploy")
    await vi.advanceTimersByTimeAsync(0)
    expect(host.probes).toBe(before + 1)
    await vi.advanceTimersByTimeAsync(20_000)
    expect(host.probes).toBeGreaterThanOrEqual(before + 10)
  })

  it("keeps polling every 2 seconds while a log is active", async () => {
    vi.useFakeTimers()
    host.logs.set("R1", lines(3))
    startDeployLogClockLoop()
    await vi.advanceTimersByTimeAsync(60_000)
    expect(host.probes).toBeGreaterThanOrEqual(29)
  })

  it("wakes for deploys prepared outside the Ludus API", async () => {
    vi.useFakeTimers()
    startDeployLogClockLoop()
    await vi.advanceTimersByTimeAsync(5 * 60_000)
    const before = host.probes
    notifyInvalidation("deploy-start")
    await vi.advanceTimersByTimeAsync(0)
    expect(host.probes).toBe(before + 1)
  })

  it("reads only new bytes and stamps every line", async () => {
    let log = "\n" + lines(500)
    let fullReads = 0
    for (let i = 0; i < 30; i++) {
      host.logs.set("R1", log)
      fullReads += Buffer.byteLength(log)
      await recordActiveDeployLogs()
      log += line(1000 + i)
    }
    expect(listDeployLogClocks("R1").map((c) => c.entries.length)).toEqual([529])
    expect(host.ops.filter((op) => op === "read")).toHaveLength(1)
    expect(host.bytesRead).toBeLessThan(fullReads / 10)
  })

  it("follows a line that was partly written", async () => {
    host.logs.set("R1", lines(20) + "partial")
    await recordActiveDeployLogs()
    host.logs.set("R1", lines(20) + "partial line done\n")
    await recordActiveDeployLogs()
    expect(listDeployLogClocks("R1").every((c) => c.entries.length === 21)).toBe(true)
  })

  it("falls back to a full read when the log was rewritten", async () => {
    host.logs.set("R1", lines(20))
    await recordActiveDeployLogs()
    host.logs.set("R1", lines(40, "new "))
    await recordActiveDeployLogs()
    expect(listDeployLogClocks("R1").map((c) => c.entries.length).sort()).toEqual([20, 40])
    expect(host.ops.filter((op) => op === "read")).toHaveLength(2)
  })

  it("does not reread an unchanged blank log", async () => {
    host.logs.set("R1", "\n\n")
    await recordActiveDeployLogs()
    await recordActiveDeployLogs()
    expect(host.ops.filter((op) => op === "read")).toHaveLength(1)
  })
})
