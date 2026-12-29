import { describe, expect, it, vi } from "vitest"
import { autoStartRangeLog, refreshRangeLog, restartRangeLogStream, type RangeLogControls } from "@/components/goad/goad-range-log-refresh"

describe("restartRangeLogStream", () => {
  it("starts the range with its history anchor", async () => {
    const start = vi.fn()
    await restartRangeLogStream({ rangeId: "A", isCurrent: () => true, loadAnchor: async () => 5, start })
    expect(start).toHaveBeenCalledWith("A", { snapshotStart: false, deployElapsedAnchorMs: 5 })
  })

  it("does not start the old range after the page moved on", async () => {
    const start = vi.fn()
    let current = true
    const done = restartRangeLogStream({
      rangeId: "A",
      isCurrent: () => current,
      loadAnchor: async () => { current = false; return null },
      start,
    })
    await expect(done).resolves.toBe(false)
    expect(start).not.toHaveBeenCalled()
  })
})

/** Ludus history: one finished run and the deploy still running, which started at 12:00 UTC. */
const RUNNING_START = "2026-03-01T12:00:00Z"
const RUNNING_ANCHOR_MS = Date.UTC(2026, 2, 1, 12, 0, 0)
const HISTORY = {
  data: {
    result: [
      { id: "old", template: "", status: "success", start: "2026-02-28T09:00:00Z", end: "2026-02-28T10:00:00Z", created: "" },
      { id: "new", template: "", status: "running", start: RUNNING_START, end: "", created: "" },
    ],
  },
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((r) => { resolve = r })
  return { promise, resolve }
}

function controls(history: Promise<{ data?: unknown; error?: string }>, overrides: Partial<RangeLogControls> = {}) {
  const timers: Array<() => void> = []
  const c: RangeLogControls = {
    gen: { current: 0 },
    lock: { current: false },
    suppressed: { current: false },
    fetchHistory: vi.fn(() => history),
    start: vi.fn(),
    stop: vi.fn(),
    needsStart: vi.fn(() => true),
    refreshState: vi.fn(),
    setBusy: vi.fn(),
    schedule: vi.fn((fn: () => void) => { timers.push(fn) }),
    ...overrides,
  }
  return { c, timers }
}

describe("GOAD instance page range log start", () => {
  it("auto-start waits for history and starts with the running deploy's start time", async () => {
    const history = deferred<typeof HISTORY>()
    const { c } = controls(history.promise)
    const done = autoStartRangeLog(c, "A", () => true)
    await Promise.resolve()
    expect(c.fetchHistory).toHaveBeenCalledWith("A")
    expect(c.start).not.toHaveBeenCalled()
    history.resolve(HISTORY)
    await expect(done).resolves.toBe(true)
    expect(c.start).toHaveBeenCalledTimes(1)
    expect(c.start).toHaveBeenCalledWith("A", { snapshotStart: false, deployElapsedAnchorMs: RUNNING_ANCHOR_MS })
  })

  it("auto-start does nothing when destroy closed the log or the page left the range meanwhile", async () => {
    const suppressed = controls(Promise.resolve(HISTORY))
    const first = autoStartRangeLog(suppressed.c, "A", () => true)
    suppressed.c.suppressed.current = true
    await expect(first).resolves.toBe(false)
    expect(suppressed.c.start).not.toHaveBeenCalled()

    const moved = controls(Promise.resolve(HISTORY))
    const second = autoStartRangeLog(moved.c, "A", () => true)
    moved.c.gen.current++
    await expect(second).resolves.toBe(false)
    expect(moved.c.start).not.toHaveBeenCalled()
  })

  it("Refresh stops the stream, waits for history, then restarts with the anchor and reloads state", async () => {
    const history = deferred<typeof HISTORY>()
    const { c, timers } = controls(history.promise)
    const done = refreshRangeLog(c, " A ")
    expect(c.stop).toHaveBeenCalledTimes(1)
    expect(c.setBusy).toHaveBeenLastCalledWith(true)
    await Promise.resolve()
    expect(c.start).not.toHaveBeenCalled()
    history.resolve(HISTORY)
    await done
    expect(c.start).toHaveBeenCalledWith("A", { snapshotStart: false, deployElapsedAnchorMs: RUNNING_ANCHOR_MS })
    expect(c.refreshState).toHaveBeenCalledWith("A")

    await refreshRangeLog(c, "A")
    expect(c.stop).toHaveBeenCalledTimes(1)

    timers.forEach((fn) => fn())
    expect(c.lock.current).toBe(false)
    expect(c.setBusy).toHaveBeenLastCalledWith(false)
  })

  it("Refresh does not start when another stream for the range opened while history loaded", async () => {
    const { c } = controls(Promise.resolve(HISTORY), { needsStart: vi.fn(() => false) })
    await refreshRangeLog(c, "A")
    expect(c.start).not.toHaveBeenCalled()
    expect(c.refreshState).not.toHaveBeenCalled()
  })
})
