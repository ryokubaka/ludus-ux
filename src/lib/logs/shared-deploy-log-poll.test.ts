import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { notifyInvalidation } from "@/lib/core/process-invalidation"
import { omitBlankLogLines } from "@/lib/logs/log-line-timestamp"
import { clearSharedDeployLogs, readSharedDeployLog, readSharedRangeState } from "@/lib/logs/shared-deploy-log-poll"
import { splitLogText } from "@/lib/logs/strip-ansi"
import { ludusGet } from "@/lib/ludus/ludus-client"
import { clearLudusRangeFetchCache } from "@/lib/ludus/ludus-range-fetch"

vi.mock("@/lib/ludus/ludus-client", () => ({ ludusGet: vi.fn() }))

const Q = "?rangeID=R1"
let log = ""
let state = "DEPLOYING"
let honorCursor = true
let served = 0
let logCalls = 0
let rangeCalls = 0

const body = (n: number, tag = "a") => Array.from({ length: n }, (_, i) => `\x1b[32mok: [${tag}${i}]\x1b[0m\n\n`).join("")
const expected = () => omitBlankLogLines(splitLogText(log))
const tick = (ms = 2000) => vi.advanceTimersByTime(ms)

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] })
  clearSharedDeployLogs()
  clearLudusRangeFetchCache()
  log = body(500)
  state = "DEPLOYING"
  honorCursor = true
  served = logCalls = rangeCalls = 0
  vi.mocked(ludusGet).mockImplementation(async (path: string, opts?: { apiKey?: string }) => {
    if (!path.startsWith("/range/logs")) {
      rangeCalls++
      return { data: { rangeState: state, rangeID: "R1" }, status: 200 }
    }
    logCalls++
    if (opts?.apiKey === "denied") return { error: "forbidden", status: 403 }
    // Mirrors GetLogsFromFile in ludus-api/log_operations.go.
    const parts = log.split("\n")
    const cursor = parts.length - 1
    const from = new URLSearchParams(path.split("?")[1]).get("cursor")
    const result = honorCursor && from && parts.length > Number(from) ? parts.slice(Number(from)).join("\n") : log
    served += result.length
    return { data: { cursor, result }, status: 200 }
  })
})
afterEach(() => vi.useRealTimers())

describe("shared deploy log polling", () => {
  it("serves five viewers of one key with one read per poll", async () => {
    let full = 0
    for (let i = 0; i < 25; i++) {
      log += `line ${i}\n`
      full += log.length * 5
      const reads = await Promise.all(
        Array.from({ length: 5 }, () => Promise.all([readSharedDeployLog(Q, "k"), readSharedRangeState(Q, "k")])),
      )
      expect(reads[4][0].data).toEqual({ lines: expected(), length: log.length })
      tick()
    }
    expect(logCalls).toBe(25)
    expect(rangeCalls).toBe(5)
    expect(served).toBeLessThan(full / 50)
  })

  it("never shares across API keys", async () => {
    await readSharedDeployLog(Q, "k")
    expect((await readSharedDeployLog(Q, "denied")).error).toBe("forbidden")
    await readSharedRangeState(Q, "k")
    await readSharedRangeState(Q, "other")
    expect(rangeCalls).toBe(2)
  })

  it("tracks unfinished lines and rewrites", async () => {
    await readSharedDeployLog(Q, "k")
    for (const next of [log + "part", log + "partial\n", body(700, "b"), body(20, "c"), body(300, "d")]) {
      log = next
      tick()
      expect((await readSharedDeployLog(Q, "k")).data).toEqual({ lines: expected(), length: log.length })
    }
  })

  it("stops asking for a cursor when the server ignores it", async () => {
    honorCursor = false
    for (let i = 0; i < 5; i++) {
      log += `line ${i}\n`
      expect((await readSharedDeployLog(Q, "k")).data?.lines).toEqual(expected())
      tick()
    }
    expect(logCalls).toBe(6)
  })

  it("rereads state after a write or new output on an idle range", async () => {
    state = "SUCCESS"
    await readSharedDeployLog(Q, "k")
    await readSharedRangeState(Q, "k")
    tick()
    log = "new deploy\n"
    state = "DEPLOYING"
    await readSharedDeployLog(Q, "k")
    expect((await readSharedRangeState(Q, "k")).data?.rangeState).toBe("DEPLOYING")
    state = "ABORTED"
    notifyInvalidation("ludus-write", "/range/abort")
    expect((await readSharedRangeState(Q, "k")).data?.rangeState).toBe("ABORTED")
  })

  it.each([
    ["omits the cursor", 5, () => ({ data: { result: log }, status: 200 })],
    ["rejects the cursor", 6, (path: string) =>
      path.includes("cursor=")
        ? { error: "unknown parameter", status: 400 }
        : { data: { cursor: log.split("\n").length - 1, result: log }, status: 200 }],
    ["returns an empty reply", 9, (path: string) => ({
      data: { cursor: log.split("\n").length - 1, result: path.includes("cursor=") ? "" : log },
      status: 200,
    })],
  ])("keeps logs working when the server %s", async (_name, calls, reply: (path: string) => { data?: object; error?: string; status: number }) => {
    vi.mocked(ludusGet).mockReset()
    vi.mocked(ludusGet).mockImplementation(async (path: string) => reply(path))
    for (let i = 0; i < 5; i++) {
      log += `line ${i}\n`
      expect((await readSharedDeployLog(Q, "k")).data?.lines).toEqual(expected())
      tick()
    }
    expect(ludusGet).toHaveBeenCalledTimes(calls)
  })
})
