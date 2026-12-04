import { mkdtempSync, rmSync } from "fs"
import os from "os"
import path from "path"
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest"
import { getDb, resetDbForTests } from "@/lib/core/db"
import { HotcloneError } from "@/lib/hotclone/errors"
import { readJobLines, resetJobLogStateForTests } from "@/lib/hotclone/job-log"
import {
  cancelJob,
  kickJobs,
  registerJobHandler,
  registerRollbackHandler,
  resetJobRunnerForTests,
  resumeActiveJobs,
  resumeHotcloneJobs,
  waitForRunningJobs,
  withHostCloneLock,
  type HotcloneJobContext,
} from "@/lib/hotclone/job-runner"
import { getJob, getJobInternal, insertJob, saveJobState, updateJob } from "@/lib/hotclone/store"

const prevData = process.env.DATA_DIR
const dirs: string[] = []
const KEY = "runner-test-api-key-123456"

beforeEach(() => {
  resetDbForTests()
  resetJobLogStateForTests()
  resetJobRunnerForTests()
  const dir = mkdtempSync(path.join(os.tmpdir(), "lux-hotclone-runner-"))
  dirs.push(dir)
  process.env.DATA_DIR = dir
})

afterAll(() => {
  resetDbForTests()
  if (prevData === undefined) delete process.env.DATA_DIR
  else process.env.DATA_DIR = prevData
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
})

function newJob(opts: { apiKey?: string | null; target?: string } = {}) {
  return insertJob({
    kind: "source_create",
    sourceId: "hcs_aaaaaaaaaaaa",
    username: "admin",
    actorUsername: "admin",
    targetRangeId: opts.target ?? null,
    payload: { blueprintId: "bp", publish: false, replacesSourceId: null },
    apiKey: opts.apiKey === undefined ? KEY : opts.apiKey,
  })
}

async function until(cond: () => boolean): Promise<void> {
  for (let i = 0; i < 400 && !cond(); i++) await new Promise((r) => setTimeout(r, 5))
  if (!cond()) throw new Error("condition not reached")
}

function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>((r) => {
    resolve = r
  })
  return { promise, resolve }
}

describe("withHostCloneLock", () => {
  it("runs holders one at a time in arrival order and logs the wait once", async () => {
    const order: string[] = []
    const gates = [deferred(), deferred(), deferred()]
    const logs: string[][] = [[], [], []]
    const runs = [0, 1, 2].map((i) =>
      withHostCloneLock(`job${i}`, (l) => logs[i]!.push(l), async () => {
        order.push(`start${i}`)
        await gates[i]!.promise
        order.push(`end${i}`)
        return i
      }),
    )
    await new Promise((r) => setTimeout(r, 5))
    expect(order).toEqual(["start0"])
    // Release out of order: 2 must still wait for 1.
    gates[2]!.resolve()
    gates[0]!.resolve()
    await new Promise((r) => setTimeout(r, 5))
    expect(order).toEqual(["start0", "end0", "start1"])
    gates[1]!.resolve()
    expect(await Promise.all(runs)).toEqual([0, 1, 2])
    expect(order).toEqual(["start0", "end0", "start1", "end1", "start2", "end2"])
    expect(logs[0]).toEqual([])
    expect(logs[1]).toEqual(["Waiting for another Hot Clone to finish"])
    expect(logs[2]).toEqual(["Waiting for another Hot Clone to finish"])
  })

  it("releases the lock when the holder throws", async () => {
    await expect(withHostCloneLock("a", () => {}, async () => { throw new Error("boom") })).rejects.toThrow("boom")
    const log = vi.fn()
    await expect(withHostCloneLock("b", log, async () => "ok")).resolves.toBe("ok")
    expect(log).not.toHaveBeenCalled()
  })
})

describe("kickJobs", () => {
  it("runs a queued job, emits step frames, and nulls the key at the end", async () => {
    const seenKeys: string[] = []
    registerJobHandler("source_create", async (ctx) => {
      seenKeys.push(ctx.apiKey())
      await ctx.step("create_range", 1, 2, async () => {
        ctx.log(`created with ${KEY}`)
      })
      await ctx.step("set_config", 2, 2, async () => {})
    })
    const job = newJob()
    kickJobs()
    await waitForRunningJobs()

    const done = getJobInternal(job.id)!
    expect(done.status).toBe("succeeded")
    expect(done.apiKey).toBeNull()
    expect(done.startedAt).not.toBeNull()
    expect(done.step).toBe("set_config")
    expect((done.state as { completedSteps?: string[] }).completedSteps).toEqual(["create_range", "set_config"])
    expect(seenKeys).toEqual([KEY])

    const lines = readJobLines(job.id)
    expect(lines.some((l) => l.includes(KEY))).toBe(false)
    expect(lines.filter((l) => l.startsWith("[STEP]") || l.startsWith("[STATUS]") || l.startsWith("[EXIT]"))).toEqual([
      `[STATUS] {"status":"running"}`,
      `[STEP] {"step":"create_range","index":1,"total":2,"state":"running"}`,
      `[STEP] {"step":"create_range","index":1,"total":2,"state":"done"}`,
      `[STEP] {"step":"set_config","index":2,"total":2,"state":"running"}`,
      `[STEP] {"step":"set_config","index":2,"total":2,"state":"done"}`,
      `[STATUS] {"status":"succeeded"}`,
      "[EXIT] succeeded",
    ])
    expect(lines.some((l) => l.endsWith("created with ***"))).toBe(true)
  })

  it("fails a job with the HotcloneError code, or host_op_failed for anything else", async () => {
    registerJobHandler("source_create", async (ctx) => {
      await ctx.step("create_range", 1, 1, async () => {
        throw new HotcloneError("ludus_error", "Ludus said no")
      })
    })
    const a = newJob()
    kickJobs()
    await waitForRunningJobs()
    expect(getJob(a.id)).toMatchObject({ status: "failed", errorCode: "ludus_error", error: "Ludus said no" })
    expect(readJobLines(a.id)).toContain(`[STEP] {"step":"create_range","index":1,"total":1,"state":"failed"}`)

    registerJobHandler("source_create", async () => {
      throw new Error("raw failure")
    })
    const b = newJob()
    kickJobs()
    await waitForRunningJobs()
    expect(getJob(b.id)).toMatchObject({ status: "failed", errorCode: "host_op_failed" })
  })

  it("throws api_key_unavailable when the job has no key", async () => {
    registerJobHandler("source_create", async (ctx) => {
      ctx.apiKey()
    })
    const job = newJob({ apiKey: null })
    kickJobs()
    await waitForRunningJobs()
    expect(getJob(job.id)).toMatchObject({ status: "failed", errorCode: "api_key_unavailable" })
  })

  it("leaves a job with no registered handler queued", async () => {
    const job = newJob()
    kickJobs()
    await waitForRunningJobs()
    expect(getJob(job.id)!.status).toBe("queued")
  })
})

describe("cancel", () => {
  it("cancels a queued job at once", () => {
    const job = newJob()
    const after = cancelJob(job.id)!
    expect(after.status).toBe("cancelled")
    expect(after.cancelRequested).toBe(true)
    expect(readJobLines(job.id)).toContain("[EXIT] cancelled")
  })

  it("stops a running job at the next step boundary", async () => {
    const gate = deferred()
    const ran: string[] = []
    registerJobHandler("source_create", async (ctx) => {
      await ctx.step("a", 1, 2, async () => {
        ran.push("a")
        await gate.promise
      })
      await ctx.step("b", 2, 2, async () => {
        ran.push("b")
      })
    })
    const job = newJob()
    kickJobs()
    await until(() => ran.includes("a"))
    expect(cancelJob(job.id)!.status).toBe("running")
    gate.resolve()
    await waitForRunningJobs()
    expect(ran).toEqual(["a"])
    expect(getJob(job.id)).toMatchObject({ status: "cancelled", errorCode: "cancelled" })
  })
})

describe("resume", () => {
  it("re-enters a running job and skips completedSteps", async () => {
    const ran: string[] = []
    const handler = async (ctx: HotcloneJobContext) => {
      for (const [i, name] of ["create_range", "set_config", "ludus_deploy"].entries()) {
        await ctx.step(name, i + 1, 3, async () => {
          ran.push(name)
        })
      }
    }
    const job = newJob()
    updateJob(job.id, { status: "running", startedAt: 1 })
    saveJobState<{ completedSteps: string[] }>(job.id, () => ({ completedSteps: ["create_range", "set_config"] }))

    registerJobHandler("source_create", handler)
    resumeActiveJobs()
    await waitForRunningJobs()

    expect(ran).toEqual(["ludus_deploy"])
    const done = getJobInternal(job.id)!
    expect(done.status).toBe("succeeded")
    expect((done.state as { completedSteps: string[] }).completedSteps).toEqual(["create_range", "set_config", "ludus_deploy"])
    expect(readJobLines(job.id)).toContain(`[STEP] {"step":"create_range","index":1,"total":3,"state":"done"}`)
  })

  it("re-runs rollback for a job found rolling_back", async () => {
    const rollback = vi.fn(async (ctx: HotcloneJobContext) => {
      ctx.log("rolling back again")
    })
    registerRollbackHandler("deploy", rollback)
    const job = insertJob({
      kind: "deploy",
      sourceId: "hcs_aaaaaaaaaaaa",
      username: "alice",
      actorUsername: "alice",
      targetRangeId: "LAB7",
      payload: { request: { sourceId: "hcs_aaaaaaaaaaaa", target: { mode: "existing", rangeId: "LAB7" }, entry: "blueprints" }, linuxUser: "alice", impersonating: false },
      apiKey: KEY,
    })
    updateJob(job.id, { status: "rolling_back", error: "clone failed", errorCode: "clone_failed" })
    resumeActiveJobs()
    await waitForRunningJobs()
    expect(rollback).toHaveBeenCalledTimes(1)
    expect(getJob(job.id)!.status).toBe("rolled_back")
  })

  it("resumeHotcloneJobs is a no-op under Vitest", async () => {
    const handler = vi.fn(async () => {})
    registerJobHandler("source_create", handler)
    const job = newJob()
    resumeHotcloneJobs()
    await waitForRunningJobs()
    expect(handler).not.toHaveBeenCalled()
    expect(getJob(job.id)!.status).toBe("queued")
    expect(getDb()).toBeTruthy()
  })
})
