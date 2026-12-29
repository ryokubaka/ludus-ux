import { describe, expect, it, vi } from "vitest"
import { deregisterCleanup, invokeCleanup, registerCleanup } from "@/lib/core/task-cleanup-registry"

describe("task cleanup registry", () => {
  it("runs a cleanup that is registered after Stop", () => {
    expect(invokeCleanup("early", { waitForRegistration: true })).toBe(false)
    const kill = vi.fn()
    registerCleanup("early", kill)
    expect(kill).toHaveBeenCalledTimes(1)
    expect(invokeCleanup("early")).toBe(false)
  })

  it("forgets the request once the task ended", () => {
    invokeCleanup("ended", { waitForRegistration: true })
    deregisterCleanup("ended")
    const kill = vi.fn()
    registerCleanup("ended", kill)
    expect(kill).not.toHaveBeenCalled()
  })
})
