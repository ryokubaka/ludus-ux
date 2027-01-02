import { spawn } from "node:child_process"
import { randomBytes } from "node:crypto"
import { mkdtempSync, readdirSync, rmSync } from "node:fs"
import { createServer, type Server } from "node:http"
import type { AddressInfo } from "node:net"
import os from "node:os"
import path from "node:path"
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { resetDbForTests } from "@/lib/core/db"
import { calderaFetchSlotSnapshot, calderaListAbilities, invalidateCalderaSlotSnapshotCache } from "@/lib/exercise/caldera-client"
import { RELAY_PAGE_CHARS } from "@/lib/exercise/caldera-relay"
import { createExerciseRecord, createExerciseSlot } from "@/lib/exercise/store"
import type { ExerciseSlot } from "@/lib/exercise/types"

const guest = vi.hoisted(() => ({ tmp: "", sizes: [] as number[] }))

/** Runs the relay scripts in real Python. */
vi.mock("@/lib/proxmox/proxmox-guest-agent", () => ({
  proxmoxGuestExec: (_c: unknown, _id: number, argv: string[], opts: { inputData?: string } = {}) =>
    new Promise((resolve) => {
      const child = spawn("python3", argv.slice(1), { env: { ...process.env, TMPDIR: guest.tmp } })
      let stdout = ""
      let stderr = ""
      child.stdout.on("data", (d) => (stdout += d))
      child.stderr.on("data", (d) => (stderr += d))
      child.on("close", (exitCode) => {
        guest.sizes.push(stdout.length)
        resolve({ ok: true, exitCode, stdout, stderr, durationMs: 1 })
      })
      child.stdin.end(opts.inputData ?? "")
    }),
}))

const dir = mkdtempSync(path.join(os.tmpdir(), "lux-relay-test-"))
process.env.DATA_DIR = dir
process.env.LUX_EXERCISE_PROXMOX_HOST = "pve.test"
process.env.LUX_EXERCISE_PROXMOX_PASSWORD = "test"

let server: Server
let slot: ExerciseSlot
let abilities: Array<Record<string, unknown>> = []

const catalog = (n: number, text: () => string) =>
  Array.from({ length: n }, (_, i) => ({
    ability_id: `ab-${i}`,
    name: text(),
    description: text(),
    executors: [{ platform: "linux", command: "x".repeat(200) }],
  }))

beforeAll(async () => {
  guest.tmp = mkdtempSync(path.join(dir, "guest-"))
  server = createServer((req, res) => {
    res.setHeader("Content-Type", "application/json")
    res.end(JSON.stringify(req.url === "/api/v2/abilities" ? abilities : []))
  })
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done))
  const ex = createExerciseRecord({ name: "Relay", createdBy: "admin" })
  slot = createExerciseSlot({
    exerciseId: ex.id,
    name: "Blue",
    rangeId: "RLY",
    calderaUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    calderaApiKey: "k",
    calderaTransport: "guest_agent",
    calderaVmProxmoxId: 100,
  })
})

beforeEach(() => {
  guest.sizes.length = 0
  invalidateCalderaSlotSnapshotCache()
})

afterAll(() => {
  server.close()
  resetDbForTests()
  rmSync(dir, { recursive: true, force: true })
})

describe("Caldera guest relay", () => {
  it("returns a small answer as it is", async () => {
    abilities = catalog(3, () => "small")
    expect((await calderaFetchSlotSnapshot(slot)).abilities).toHaveLength(3)
    expect(guest.sizes).toHaveLength(1)
  })

  it("compresses a large catalog into one call", async () => {
    abilities = catalog(3000, () => "A repeated description of an ability. ".repeat(4))
    const snap = await calderaFetchSlotSnapshot(slot)
    expect(snap.abilities).toHaveLength(3000)
    expect(snap.abilities[0]?.platforms).toEqual(["linux"])
    expect(guest.sizes).toHaveLength(1)
    expect(guest.sizes[0]).toBeLessThan(RELAY_PAGE_CHARS)
  })

  it("pages an answer that is still too large and cleans up", async () => {
    abilities = catalog(4000, () => randomBytes(80).toString("hex"))
    const res = await calderaListAbilities(slot)
    expect(res.error).toBeUndefined()
    expect(res.data?.map((a) => a.name)).toEqual(abilities.map((a) => a.name))
    expect(guest.sizes.length).toBeGreaterThan(1)
    expect(Math.max(...guest.sizes)).toBeLessThan(RELAY_PAGE_CHARS + 200)
    expect(readdirSync(guest.tmp)).toEqual([])
  })
})
