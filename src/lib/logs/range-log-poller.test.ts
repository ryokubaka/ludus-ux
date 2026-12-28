import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { startRangeLogPoller, type RangeLogPollResult } from "@/lib/logs/range-log-poller"

beforeEach(() => { vi.useFakeTimers() })
afterEach(() => { vi.useRealTimers() })

function setup(read: () => Promise<RangeLogPollResult>) {
  const on = { onLines: vi.fn(), onState: vi.fn(), onDone: vi.fn() }
  return { ...on, stop: startRangeLogPoller({ read, intervalMs: 1000, ...on }) }
}

describe("startRangeLogPoller", () => {
  it("reports nothing from a read that finishes after stop", async () => {
    let answer!: (r: RangeLogPollResult) => void
    const p = setup(() => new Promise((r) => { answer = r }))
    p.stop()
    answer({ text: "old range\n", state: "SUCCESS" })
    await vi.advanceTimersByTimeAsync(5000)
    expect(p.onLines).not.toHaveBeenCalled()
    expect(p.onState).not.toHaveBeenCalled()
    expect(p.onDone).not.toHaveBeenCalled()
  })

  it("sends only new lines and does not overlap slow reads", async () => {
    const answers: Array<(r: RangeLogPollResult) => void> = []
    const read = vi.fn(() => new Promise<RangeLogPollResult>((r) => { answers.push(r) }))
    const p = setup(read)
    await vi.advanceTimersByTimeAsync(3000)
    expect(read).toHaveBeenCalledTimes(1)
    answers[0]({ text: "a\n\nb\n", state: "DEPLOYING" })
    await vi.advanceTimersByTimeAsync(1000)
    answers[1]({ text: "a\n\nb\nc\n", state: "SUCCESS" })
    await vi.advanceTimersByTimeAsync(3000)
    expect(p.onLines.mock.calls).toEqual([[["a", "b"]], [["c"]]])
    expect(p.onDone).toHaveBeenCalledTimes(1)
    expect(read).toHaveBeenCalledTimes(2)
  })
})
