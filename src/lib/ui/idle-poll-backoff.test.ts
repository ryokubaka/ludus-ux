import { describe, expect, it } from "vitest"
import type { RangeObject } from "@/lib/core/types"
import { createIdlePollTracker, isBusyRangeState, rangeSignature } from "@/lib/ui/idle-poll-backoff"

function setup() {
  let t = 1_000_000
  const tracker = createIdlePollTracker(() => t)
  const poll = (sig = "same", key = "a") => {
    t += tracker.intervalMs(key)
    tracker.record(key, sig)
    return tracker.intervalMs(key)
  }
  return { tracker, poll, advance: (ms: number) => (t += ms), now: () => t }
}

describe("idle poll backoff", () => {
  it("slows an unchanged range to one poll a minute", () => {
    const { poll, now } = setup()
    const end = now() + 60 * 60_000
    let polls = 0
    while (now() < end) {
      poll()
      polls++
    }
    // A fixed 15 s interval is 240 polls an hour.
    expect(polls).toBeLessThan(70)
  })

  it("returns to 15 s on change, reset, an early read, or another range", () => {
    const { tracker, poll, advance } = setup()
    const settle = () => {
      for (let i = 0; i < 10; i++) poll()
      expect(tracker.intervalMs("a")).toBe(60_000)
    }
    settle()
    expect(tracker.intervalMs("b")).toBe(15_000)
    expect(poll("changed")).toBe(15_000)
    settle()
    tracker.reset()
    expect(tracker.intervalMs("a")).toBe(15_000)
    settle()
    advance(3_000)
    tracker.record("a", "same")
    expect(tracker.intervalMs("a")).toBe(15_000)
  })

  it("ignores VM order and notices power changes", () => {
    const vm = (id: number, on = true) => ({ ID: 0, proxmoxID: id, rangeNumber: 1, name: `v${id}`, poweredOn: on, ip: "" })
    const range = (VMs: ReturnType<typeof vm>[]) => ({ rangeID: "R", name: "R", rangeNumber: 1, rangeState: "SUCCESS", VMs }) as RangeObject
    expect(rangeSignature(range([vm(1), vm(2)]))).toBe(rangeSignature(range([vm(2), vm(1)])))
    expect(rangeSignature(range([vm(1)]))).not.toBe(rangeSignature(range([vm(1, false)])))
    expect(isBusyRangeState("deploying")).toBe(true)
    expect(isBusyRangeState("SUCCESS")).toBe(false)
  })
})
