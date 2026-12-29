import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { startVisiblePolling } from "@/hooks/use-visible-polling"

class FakeDocument extends EventTarget {
  hidden = false
}

let doc: FakeDocument

beforeEach(() => {
  vi.useFakeTimers()
  doc = new FakeDocument()
  vi.stubGlobal("document", doc)
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe("startVisiblePolling", () => {
  it("skips hidden ticks and runs at once when the tab returns", () => {
    const run = vi.fn()
    const stop = startVisiblePolling(run, 1000)
    vi.advanceTimersByTime(2000)
    expect(run).toHaveBeenCalledTimes(2)

    doc.hidden = true
    doc.dispatchEvent(new Event("visibilitychange"))
    vi.advanceTimersByTime(5000)
    expect(run).toHaveBeenCalledTimes(2)

    doc.hidden = false
    doc.dispatchEvent(new Event("visibilitychange"))
    expect(run).toHaveBeenCalledTimes(3)
    stop()
  })

  it("keeps running while hidden when work is in progress", () => {
    const run = vi.fn()
    doc.hidden = true
    const stop = startVisiblePolling(run, 1000, true)
    vi.advanceTimersByTime(3000)
    expect(run).toHaveBeenCalledTimes(3)
    stop()
  })

  it("stops the timer and the visibility listener on cleanup", () => {
    const run = vi.fn()
    startVisiblePolling(run, 1000)()
    vi.advanceTimersByTime(3000)
    doc.dispatchEvent(new Event("visibilitychange"))
    expect(run).not.toHaveBeenCalled()
  })
})
