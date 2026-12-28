import { readFileSync } from "fs"
import { describe, expect, it, vi } from "vitest"
import { restartRangeLogStream } from "@/components/goad/goad-range-log-refresh"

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

  it("is the only way the instance page starts the log after waiting for an anchor", () => {
    const page = readFileSync("src/app/goad/[id]/goad-instance/goad-instance-page.tsx", "utf8")
    expect(page).not.toMatch(/startRangeStreaming\(/)
  })
})
