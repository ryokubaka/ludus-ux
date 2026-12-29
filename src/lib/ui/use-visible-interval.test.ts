import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { startVisibleInterval } from "@/lib/ui/use-visible-interval"

const doc = Object.assign(new EventTarget(), { visibilityState: "visible" })

beforeEach(() => {
  vi.useFakeTimers()
  vi.stubGlobal("document", doc)
  doc.visibilityState = "hidden"
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe("startVisibleInterval", () => {
  it("skips hidden ticks and catches up once visible", () => {
    const fn = vi.fn()
    const stop = startVisibleInterval(fn, 1000)
    vi.advanceTimersByTime(3000)
    expect(fn).not.toHaveBeenCalled()
    doc.visibilityState = "visible"
    doc.dispatchEvent(new Event("visibilitychange"))
    expect(fn).toHaveBeenCalledTimes(1)
    stop()
  })

  it("keeps running while hidden when asked, without overlapping", async () => {
    let finish!: () => void
    const fn = vi.fn(() => new Promise<void>((r) => { finish = r }))
    const stop = startVisibleInterval(fn, 1000, true)
    await vi.advanceTimersByTimeAsync(3000)
    expect(fn).toHaveBeenCalledTimes(1)
    finish()
    await vi.advanceTimersByTimeAsync(1000)
    expect(fn).toHaveBeenCalledTimes(2)
    stop()
  })
})
