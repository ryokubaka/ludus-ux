import { spawn } from "node:child_process"
import { mkdtempSync, rmSync } from "node:fs"
import { createServer, type Server } from "node:http"
import type { AddressInfo } from "node:net"
import os from "node:os"
import path from "node:path"
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { resetDbForTests } from "@/lib/core/db"
import { calderaFetchSlotSnapshot, calderaListAgents, invalidateCalderaSlotSnapshotCache } from "@/lib/exercise/caldera-client"
import { resetCalderaKeyRecoveryForTests } from "@/lib/exercise/caldera-key"
import {
  createExerciseRecord,
  createExerciseSlot,
  getExerciseControlCalderaApiKey,
  updateExerciseSettings,
} from "@/lib/exercise/store"
import type { ExerciseSlot } from "@/lib/exercise/types"

const guest = vi.hoisted(() => ({ key: "", reads: 0 }))
vi.mock("@/lib/proxmox/proxmox-guest-agent", () => ({
  proxmoxGuestExec: (_c: unknown, _id: number, argv: string[], opts: { inputData?: string } = {}) =>
    new Promise((resolve) => {
      if (argv[2]!.includes("api_key_red")) {
        guest.reads++
        resolve({ ok: true, exitCode: 0, stdout: `${guest.key}\n`, stderr: "", durationMs: 1 })
        return
      }
      const child = spawn("python3", argv.slice(1))
      let stdout = ""
      child.stdout.on("data", (d) => (stdout += d))
      child.on("close", (exitCode) => resolve({ ok: true, exitCode, stdout, stderr: "", durationMs: 1 }))
      child.stdin.end(opts.inputData ?? "")
    }),
}))

const dir = mkdtempSync(path.join(os.tmpdir(), "lux-key-test-"))
process.env.DATA_DIR = dir
process.env.LUX_EXERCISE_PROXMOX_HOST = "pve.test"
process.env.LUX_EXERCISE_PROXMOX_PASSWORD = "test"

let server: Server
let url: string
let exId: string
let slot: ExerciseSlot
let n = 0

beforeAll(async () => {
  server = createServer((req, res) => {
    if (req.headers.key !== "new-key") {
      res.statusCode = 401
      res.end("401: Unauthorized")
      return
    }
    res.end("[]")
  })
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done))
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})

beforeEach(() => {
  guest.key = "new-key"
  guest.reads = 0
  resetCalderaKeyRecoveryForTests()
  invalidateCalderaSlotSnapshotCache()
  exId = createExerciseRecord({ name: "Key", controlRangeId: "CTRL", createdBy: "admin" }).id
  updateExerciseSettings(exId, {
    controlCalderaUrl: url,
    controlCalderaApiKey: "old-key",
    controlCalderaTransport: "guest_agent",
    controlCalderaVmProxmoxId: 100,
  })
  slot = createExerciseSlot({ exerciseId: exId, name: "Blue", rangeId: `KEY${++n}` })
})

afterEach(() => vi.useRealTimers())
afterAll(() => {
  server.close()
  resetDbForTests()
  rmSync(dir, { recursive: true, force: true })
})

describe("recovering a rotated Caldera key", () => {
  it.each(["guest_agent", "direct"] as const)("reads the new key once and retries over %s", async (transport) => {
    updateExerciseSettings(exId, { controlCalderaTransport: transport })
    const results = await Promise.all([calderaListAgents(slot), calderaListAgents(slot)])
    expect(results.every((r) => r.ok)).toBe(true)
    expect(guest.reads).toBe(1)
    expect(getExerciseControlCalderaApiKey(exId)).toBe("new-key")
  })

  it("recovers while loading a snapshot", async () => {
    expect((await calderaFetchSlotSnapshot(slot)).reachable).toBe(true)
    expect(getExerciseControlCalderaApiKey(exId)).toBe("new-key")
  })

  it("backs off when the VM has no newer key", async () => {
    guest.key = "old-key"
    vi.useFakeTimers({ toFake: ["Date"] })
    updateExerciseSettings(exId, { controlCalderaTransport: "direct" })
    expect((await calderaListAgents(slot)).status).toBe(401)
    await calderaListAgents(slot)
    expect(guest.reads).toBe(1)
    vi.setSystemTime(Date.now() + 31_000)
    await calderaListAgents(slot)
    expect(guest.reads).toBe(2)
    vi.setSystemTime(Date.now() + 31_000)
    await calderaListAgents(slot)
    expect(guest.reads).toBe(2)
    guest.key = "new-key"
    vi.setSystemTime(Date.now() + 31_000)
    expect((await calderaListAgents(slot)).ok).toBe(true)
  })
})
