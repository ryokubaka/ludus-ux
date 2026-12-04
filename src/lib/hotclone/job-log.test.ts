import { mkdtempSync, readFileSync, rmSync } from "fs"
import os from "os"
import path from "path"
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("@/lib/logs/log-line-timestamp", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/logs/log-line-timestamp")>()
  return { ...actual, formatStreamWallHms: () => "12:34:56" }
})

import { resetDbForTests } from "@/lib/core/db"
import {
  appendJobLine,
  emitJobEvent,
  jobLogPath,
  readJobLines,
  redactJobLine,
  resetJobLogStateForTests,
  subscribeToJob,
} from "@/lib/hotclone/job-log"
import type { HotcloneJobStatus } from "@/lib/hotclone/types"

const prevData = process.env.DATA_DIR
const dirs: string[] = []
const JOB = "hcj_1700000000000_aabbccdd"
const KEY = ["SECRETKEY", "0123456789"].join("-")

beforeEach(() => {
  resetDbForTests()
  resetJobLogStateForTests()
  const dir = mkdtempSync(path.join(os.tmpdir(), "lux-hotclone-log-"))
  dirs.push(dir)
  process.env.DATA_DIR = dir
})

afterAll(() => {
  resetDbForTests()
  if (prevData === undefined) delete process.env.DATA_DIR
  else process.env.DATA_DIR = prevData
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
})

describe("redactJobLine", () => {
  it("masks each secret of 8 or more characters and X-API-KEY headers", () => {
    expect(redactJobLine(`key ${KEY} and ${KEY}`, [KEY])).toBe("key *** and ***")
    expect(redactJobLine("X-API-KEY: abc.def-123 rest", [])).toBe("X-API-KEY: *** rest")
    expect(redactJobLine("x-api-key=zzz", [])).toBe("x-api-key=***")
    expect(redactJobLine("short abc stays", ["abc"])).toBe("short abc stays")
    expect(redactJobLine("has (paren)secret+1 inside", ["(paren)secret+1"])).toBe("has *** inside")
  })
})

describe("appendJobLine", () => {
  it("drops blank lines, redacts, stamps, and writes one line per input line", () => {
    appendJobLine(JOB, `first ${KEY}\n\n   \nsecond`, { secrets: [KEY] })
    appendJobLine(JOB, "")
    const text = readFileSync(jobLogPath(JOB), "utf8")
    expect(text).toBe("[12:34:56] first ***\n[12:34:56] second\n")
    expect(text).not.toContain(KEY)
  })

  it("rejects a job id that is not a Hot Clone id", () => {
    expect(() => jobLogPath("../../etc/passwd")).toThrow()
  })
})

describe("replay and live order", () => {
  it("interleaves control frames with lines in emit order", () => {
    emitJobEvent(JOB, { type: "status", status: "running" })
    emitJobEvent(JOB, { type: "step", step: "create_range", index: 1, total: 11, state: "running" })
    appendJobLine(JOB, "line a")
    emitJobEvent(JOB, { type: "step", step: "create_range", index: 1, total: 11, state: "done" })
    appendJobLine(JOB, "line b")
    expect(readJobLines(JOB)).toEqual([
      `[STATUS] {"status":"running"}`,
      `[STEP] {"step":"create_range","index":1,"total":11,"state":"running"}`,
      "[12:34:56] line a",
      `[STEP] {"step":"create_range","index":1,"total":11,"state":"done"}`,
      "[12:34:56] line b",
    ])
    // A fresh process reads the same order from disk.
    resetJobLogStateForTests()
    expect(readJobLines(JOB)).toHaveLength(5)
  })

  it("replays stored frames, then streams live ones, and ends on [EXIT]", () => {
    emitJobEvent(JOB, { type: "step", step: "clone", index: 5, total: 11, state: "running" })
    appendJobLine(JOB, "stored")

    const seen: string[] = []
    const ended: HotcloneJobStatus[] = []
    const unsubscribe = subscribeToJob(JOB, (l) => seen.push(l), (s) => {
      ended.push(s)
      seen.push(`[EXIT] ${s}`)
    })
    expect(seen).toEqual([`[STEP] {"step":"clone","index":5,"total":11,"state":"running"}`, "[12:34:56] stored"])

    appendJobLine(JOB, "live")
    emitJobEvent(JOB, { type: "step", step: "clone", index: 5, total: 11, state: "done" })
    emitJobEvent(JOB, { type: "status", status: "succeeded" })
    emitJobEvent(JOB, { type: "exit", status: "succeeded" })
    appendJobLine(JOB, "after exit is not delivered")

    expect(seen).toEqual([
      `[STEP] {"step":"clone","index":5,"total":11,"state":"running"}`,
      "[12:34:56] stored",
      "[12:34:56] live",
      `[STEP] {"step":"clone","index":5,"total":11,"state":"done"}`,
      `[STATUS] {"status":"succeeded"}`,
      "[EXIT] succeeded",
    ])
    expect(ended).toEqual(["succeeded"])
    unsubscribe()
  })

  it("ends a replay at a stored [EXIT] without subscribing", () => {
    appendJobLine(JOB, "done work")
    emitJobEvent(JOB, { type: "exit", status: "rolled_back" })
    const seen: string[] = []
    const onEnd = vi.fn()
    subscribeToJob(JOB, (l) => seen.push(l), onEnd)
    expect(seen).toEqual(["[12:34:56] done work"])
    expect(onEnd).toHaveBeenCalledWith("rolled_back")
    appendJobLine(JOB, "later")
    expect(seen).toHaveLength(1)
  })

  it("ends with the terminal status when the log has no [EXIT]", () => {
    appendJobLine(JOB, "old job")
    const onEnd = vi.fn()
    subscribeToJob(JOB, () => {}, onEnd, { terminalStatus: "failed" })
    expect(onEnd).toHaveBeenCalledWith("failed")
  })

  it("stops delivering after unsubscribe", () => {
    const seen: string[] = []
    const unsubscribe = subscribeToJob(JOB, (l) => seen.push(l), () => {})
    appendJobLine(JOB, "one")
    unsubscribe()
    appendJobLine(JOB, "two")
    expect(seen).toEqual(["[12:34:56] one"])
  })
})
