import { mkdtempSync, rmSync } from "fs"
import os from "os"
import path from "path"
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest"
import { getDb, resetDbForTests } from "@/lib/core/db"
import { hotcloneGuardForLudusProxy, hotcloneRangeGuard, type HotcloneGuardAction } from "@/lib/hotclone/guard"
import type { HotcloneJobStatus, HotcloneSourceStatus } from "@/lib/hotclone/types"

const host = vi.hoisted(() => ({ state: "running" }))
vi.mock("@/lib/hotclone/host-ops", () => ({
  hostOps: { cloneStatus: vi.fn(async () => ({ state: host.state, rc: 0, bytes: 0, chunk: "" })) },
}))

const prevData = process.env.DATA_DIR
const dirs: string[] = []

beforeEach(() => {
  resetDbForTests()
  const dir = mkdtempSync(path.join(os.tmpdir(), "lux-hotclone-guard-"))
  dirs.push(dir)
  process.env.DATA_DIR = dir
})

afterAll(() => {
  resetDbForTests()
  if (prevData === undefined) delete process.env.DATA_DIR
  else process.env.DATA_DIR = prevData
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
})

const SRC = "HC1A2B3C"

function seedSource(status: HotcloneSourceStatus): void {
  getDb()
    .prepare(
      `INSERT INTO hotclone_sources (id, kind, match_key, label, range_id, owner_username, status, created_at, updated_at)
       VALUES ('hcs_aaaaaaaaaaaa', 'blueprint', 'blueprint:bp', 'bp', ?, 'admin', ?, 1, 1)`,
    )
    .run(SRC, status)
}

function seedJob(target: string, status: HotcloneJobStatus): void {
  getDb()
    .prepare(
      `INSERT INTO hotclone_jobs (id, kind, source_id, status, username, actor_username, target_range_id, payload_json, created_at, updated_at)
       VALUES (?, 'deploy', 'hcs_aaaaaaaaaaaa', ?, 'alice', 'alice', ?, '{}', 1, 1)`,
    )
    .run(`hcj_1_${Math.random().toString(16).slice(2, 10).padEnd(8, "0")}`, status, target)
}

const ACTIONS: HotcloneGuardAction[] = [
  "delete_range", "delete_vms", "destroy_vm", "goad_delete",
  "deploy", "set_config", "testing_start", "goad_action",
]
const STATUSES: HotcloneSourceStatus[] = ["deploying", "verifying", "ready", "stopped", "degraded", "error", "deleting"]
const DESTRUCTIVE = new Set<HotcloneGuardAction>(["delete_range", "delete_vms", "destroy_vm", "goad_delete"])
const REPAIRABLE = new Set<HotcloneSourceStatus>(["deploying", "error", "degraded"])

describe("hotcloneRangeGuard — source range (§5.6)", () => {
  for (const status of STATUSES) {
    for (const action of ACTIONS) {
      const blocked = DESTRUCTIVE.has(action) || !REPAIRABLE.has(status)
      it(`${action} on a ${status} source is ${blocked ? "blocked" : "allowed"}`, () => {
        seedSource(status)
        const result = hotcloneRangeGuard(SRC, action)
        if (!blocked) {
          expect(result).toEqual({ allowed: true })
          return
        }
        expect(result).toMatchObject({ allowed: false, status: 409, code: "source_protected" })
        const error = (result as { error: string }).error
        if (DESTRUCTIVE.has(action)) {
          expect(error).toBe(`${SRC} is a Hot Clone source. Delete it from Administration → Hot Clones.`)
        } else {
          expect(error).toBe(`${SRC} is a Hot Clone source and cannot change while it is ready. Use Rebuild.`)
        }
      })
    }
  }
})

describe("hotcloneRangeGuard — target of an active job", () => {
  for (const status of ["queued", "running", "rolling_back"] as HotcloneJobStatus[]) {
    it(`blocks every action while a ${status} job targets the range`, () => {
      seedJob("LAB7", status)
      for (const action of ACTIONS) {
        expect(hotcloneRangeGuard("LAB7", action)).toEqual({
          allowed: false,
          status: 409,
          code: "target_busy",
          error: "A Hot Clone deploy is running for LAB7.",
        })
      }
    })
  }

  for (const status of ["succeeded", "failed", "rolled_back", "rollback_failed", "cancelled"] as HotcloneJobStatus[]) {
    it(`allows every action after a ${status} job`, () => {
      seedJob("LAB7", status)
      for (const action of ACTIONS) expect(hotcloneRangeGuard("LAB7", action)).toEqual({ allowed: true })
    })
  }

  it.each([["running", false], ["starting", false], ["done", true], ["missing", true]])(
    "after a failed rollback whose host job is %s, a retry passes: %s",
    async (state, passes) => {
      host.state = state
      seedJob("LAB7", "rollback_failed")
      getDb().prepare("UPDATE hotclone_jobs SET state_json = ?").run(JSON.stringify({ hostJobUuid: "u", targetVmids: [800001] }))
      for (const action of ACTIONS) expect(hotcloneRangeGuard("LAB7", action)).toMatchObject({ allowed: false, code: "target_busy" })
      await vi.waitFor(() => {
        const { state_json } = getDb().prepare("SELECT state_json FROM hotclone_jobs").get() as { state_json: string }
        expect(state_json.includes("hostJobEndedAt")).toBe(passes)
      })
      expect(hotcloneRangeGuard("LAB7", "delete_range").allowed).toBe(passes)
    },
  )

  it("allows an unrelated range", () => {
    seedSource("ready")
    seedJob("LAB7", "running")
    for (const action of ACTIONS) expect(hotcloneRangeGuard("OTHER", action)).toEqual({ allowed: true })
  })
})

describe("hotcloneGuardForLudusProxy", () => {
  beforeEach(() => seedSource("ready"))
  const q = (s: string) => new URLSearchParams(s)

  it.each([
    ["DELETE", "/range", `rangeID=${SRC}&force=true`],
    ["DELETE", `/range/${SRC}/vms`, ""],
    ["DELETE", "/vm/123", `rangeID=${SRC}`],
    ["POST", "/range/deploy", `rangeID=${SRC}`],
    ["PUT", "/range/config", `rangeID=${SRC}`],
    ["PUT", "/testing/start", `rangeID=${SRC}`],
  ])("%s %s is guarded", (method, base, query) => {
    expect(hotcloneGuardForLudusProxy(method, base, q(query))).toMatchObject({ allowed: false, code: "source_protected" })
  })

  it.each([
    ["GET", "/range", `rangeID=${SRC}`],
    ["PUT", "/range/poweroff", `rangeID=${SRC}`],
    ["POST", "/range/deploy", ""],
    ["DELETE", "/range", "rangeID=OTHER"],
    ["PUT", "/testing/stop", `rangeID=${SRC}`],
  ])("%s %s?%s is allowed", (method, base, query) => {
    expect(hotcloneGuardForLudusProxy(method, base, q(query))).toEqual({ allowed: true })
  })

  it("accepts a base path without a leading slash", () => {
    expect(hotcloneGuardForLudusProxy("post", "range/deploy", q(`rangeID=${SRC}`))).toMatchObject({ allowed: false })
  })
})
