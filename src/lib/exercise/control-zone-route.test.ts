import { mkdtempSync, rmSync } from "fs"
import os from "os"
import path from "path"
import { NextRequest, type NextResponse } from "next/server"
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest"
import { resetDbForTests } from "@/lib/core/db"

type FakeRange = { config: string; deploys: number; VMs: Array<Record<string, unknown>> }

/** Minimal Ludus: enough state to see whether a range was created, reconfigured, or deployed. */
const ludus = vi.hoisted(() => ({
  ranges: new Map<string, FakeRange>(),
  /** Exists on Ludus, but this API key gets 403 when it reads it. */
  unreadable: new Set<string>(),
  vmsOnDeploy: [] as Array<Record<string, unknown>>,
  mutations: [] as string[],
}))
const guestExec = vi.hoisted(() => vi.fn())

vi.mock("@/lib/ludus/ludus-client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/ludus/ludus-client")>()),
  ludusRequest: async (rawPath: string, opts: { method?: string; body?: unknown } = {}) => {
    const url = new URL(rawPath, "http://ludus.test")
    const method = opts.method ?? "GET"
    const rangeId = url.searchParams.get("rangeID") ?? ""
    if (method !== "GET") ludus.mutations.push(`${method} ${url.pathname}`)
    if (url.pathname === "/user") return { status: 200, data: { userID: "admin", name: "admin", isAdmin: true } }
    if (url.pathname === "/ranges/create") {
      const id = (opts.body as { rangeID: string }).rangeID
      if (ludus.ranges.has(id)) return { status: 409, error: "range already exists" }
      ludus.ranges.set(id, { config: "", deploys: 0, VMs: [] })
      return { status: 201, data: { rangeID: id } }
    }
    if (url.pathname.startsWith("/ranges/assign/")) return { status: 200, data: {} }
    const range = ludus.ranges.get(rangeId)
    if (!range) return { status: 404, error: "range not found" }
    if (url.pathname === "/range" && method === "GET") {
      if (ludus.unreadable.has(rangeId)) return { status: 403, error: "forbidden" }
      return { status: 200, data: { rangeID: rangeId, VMs: range.VMs } }
    }
    if (url.pathname.endsWith("/apply")) {
      range.config = "control-zone-blueprint"
      return { status: 200, data: {} }
    }
    if (url.pathname === "/range/deploy") {
      range.deploys += 1
      range.VMs = ludus.vmsOnDeploy
      return { status: 200, data: {} }
    }
    return { status: 500, error: `unexpected ${method} ${rawPath}` }
  },
}))
const prep = vi.hoisted(() => ({ router: vi.fn(), patches: vi.fn() }))
vi.mock("@/lib/ludus/ludus-router-template-assert", () => ({ assertRouterTemplateReady: prep.router }))
vi.mock("@/lib/range/range-deploy-host-patches", () => ({ ensureRangeDeployHostPatches: prep.patches }))
vi.mock("@/lib/session/require-admin", () => ({
  requireAdmin: async () => ({ ok: true, session: { username: "admin", isAdmin: true, apiKey: "ludus-test-key" } }),
  finishAdminResponse: (response: NextResponse) => response,
}))
vi.mock("@/lib/exercise/enabled", () => ({ exerciseDisabledResponse: () => null }))
vi.mock("@/lib/lux/lux-api-audit", () => ({ logLuxRouteAction: vi.fn() }))
vi.mock("@/lib/admin/admin-data", () => ({ bustAdminCache: vi.fn(), getAdminData: vi.fn() }))
vi.mock("@/lib/proxmox/proxmox-guest-agent", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/proxmox/proxmox-guest-agent")>()),
  proxmoxGuestExec: (...args: unknown[]) => guestExec(...args),
}))

import { POST } from "@/app/api/exercise/control-zone/route"
import {
  createExerciseRecord,
  getExerciseControlCalderaApiKey,
  getExerciseRecord,
  updateExerciseSettings,
} from "@/lib/exercise/store"

const prevData = process.env.DATA_DIR
const dirs: string[] = []

beforeEach(() => {
  resetDbForTests()
  const dir = mkdtempSync(path.join(os.tmpdir(), "lux-control-zone-"))
  dirs.push(dir)
  process.env.DATA_DIR = dir
  vi.stubEnv("LUX_EXERCISE_API_KEY", "ludus-test-key")
  vi.stubEnv("LUX_EXERCISE_PROXMOX_HOST", "pve.test")
  vi.stubEnv("LUX_EXERCISE_PROXMOX_PASSWORD", "pve-test-password")
  ludus.ranges.clear()
  ludus.unreadable.clear()
  ludus.vmsOnDeploy = []
  ludus.mutations = []
  guestExec.mockReset()
  prep.router.mockReset().mockResolvedValue({ ok: true, template: "router" })
  prep.patches.mockReset().mockResolvedValue({ ok: true, changed: false, skipped: null })
})

afterAll(() => {
  vi.unstubAllEnvs()
  resetDbForTests()
  if (prevData === undefined) delete process.env.DATA_DIR
  else process.env.DATA_DIR = prevData
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
})

function deploy(body: Record<string, unknown>) {
  return POST(
    new NextRequest("http://localhost/api/exercise/control-zone", { method: "POST", body: JSON.stringify(body) }),
  )
}

function exerciseOnOldZone() {
  const ex = createExerciseRecord({ name: "Exercise", createdBy: "admin", controlRangeId: "CTRL1" })
  updateExerciseSettings(ex.id, {
    controlCalderaUrl: "http://10.1.99.10:8888",
    controlCalderaApiKey: "old-zone-key",
    controlCalderaVmProxmoxId: 125,
  })
  return ex.id
}

describe("POST /api/exercise/control-zone", () => {
  it("answers 409 and leaves an existing range, and the exercise, untouched", async () => {
    ludus.ranges.set("CTRL2", { config: "someone-elses-config", deploys: 1, VMs: [] })
    const exerciseId = exerciseOnOldZone()

    const res = await deploy({ rangeId: "ctrl2", exerciseId })

    expect(res.status).toBe(409)
    expect((await res.json()).error).toMatch(/CTRL2 already exists/)
    expect(ludus.mutations).toEqual([])
    expect(ludus.ranges.get("CTRL2")).toEqual({ config: "someone-elses-config", deploys: 1, VMs: [] })
    expect(getExerciseRecord(exerciseId)).toMatchObject({
      controlRangeId: "CTRL1",
      controlCalderaUrl: "http://10.1.99.10:8888",
    })
  })

  it("answers 409 when only Ludus's create call reports that the range exists", async () => {
    ludus.ranges.set("CTRL2", { config: "someone-elses-config", deploys: 1, VMs: [] })
    ludus.unreadable.add("CTRL2")

    const res = await deploy({ rangeId: "CTRL2" })

    expect(res.status).toBe(409)
    expect(ludus.ranges.get("CTRL2")).toMatchObject({ config: "someone-elses-config", deploys: 1 })
  })

  it("creates, configures, and deploys a new range", async () => {
    const res = await deploy({ rangeId: "ctrl5", blueprintId: "src/training-control-zone" })

    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({
      ok: true,
      rangeId: "CTRL5",
      blueprintId: "src/training-control-zone",
      created: true,
      deployStarted: true,
    })
    expect(ludus.ranges.get("CTRL5")).toMatchObject({ config: "control-zone-blueprint", deploys: 1 })
    expect(prep.router).toHaveBeenCalledTimes(1)
    expect(prep.patches).toHaveBeenCalledTimes(1)
  })

  it("does not deploy when the host preparation fails", async () => {
    prep.patches.mockResolvedValue({ ok: false, error: "patch failed" })
    const res = await deploy({ rangeId: "ctrl6", blueprintId: "src/training-control-zone" })
    expect(res.status).toBe(500)
    expect((await res.json()).error).toContain("patch failed")
    expect(ludus.ranges.get("CTRL6")?.deploys).toBe(0)
  })

  it("drops the previous zone's Caldera connection when the new range has no Caldera VM yet", async () => {
    const exerciseId = exerciseOnOldZone()

    const res = await deploy({ rangeId: "CTRL2", exerciseId })

    expect(res.status).toBe(200)
    expect(getExerciseRecord(exerciseId)).toMatchObject({
      controlRangeId: "CTRL2",
      controlCalderaUrl: null,
      controlCalderaHasApiKey: false,
      controlCalderaVmProxmoxId: null,
    })
    expect(getExerciseControlCalderaApiKey(exerciseId)).toBeNull()
  })

  it("clears the connection when a destroyed zone is created again under the same range ID", async () => {
    const exerciseId = exerciseOnOldZone()

    expect((await deploy({ rangeId: "CTRL1", exerciseId })).status).toBe(200)
    expect(getExerciseRecord(exerciseId)).toMatchObject({
      controlRangeId: "CTRL1",
      controlCalderaUrl: null,
      controlCalderaHasApiKey: false,
      controlCalderaVmProxmoxId: null,
    })
  })

  it("saves the new zone's connection when Caldera is already found, without the old key", async () => {
    ludus.vmsOnDeploy = [{ name: "CTRL2-caldera", proxmoxID: 340, ip: "10.7.99.10" }]
    guestExec.mockResolvedValue({ ok: false, stdout: "", stderr: "agent not running" })
    const exerciseId = exerciseOnOldZone()

    await deploy({ rangeId: "CTRL2", exerciseId })

    expect(getExerciseRecord(exerciseId)).toMatchObject({
      controlRangeId: "CTRL2",
      controlCalderaUrl: "http://10.7.99.10:8888",
      controlCalderaVmProxmoxId: 340,
      controlCalderaHasApiKey: false,
    })
  })

  it("rejects an invalid range ID and an unknown exercise before calling Ludus", async () => {
    expect((await deploy({ rangeId: "1 bad" })).status).toBe(400)
    expect((await deploy({ rangeId: "CTRL2", exerciseId: "ex_missing" })).status).toBe(404)
    expect(ludus.mutations).toEqual([])
  })
})
