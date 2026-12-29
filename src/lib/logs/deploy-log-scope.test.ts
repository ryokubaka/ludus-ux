import { describe, expect, it } from "vitest"
import { createStreamScope } from "@/lib/logs/deploy-log-scope"

describe("createStreamScope", () => {
  it("resets once per user change and refuses a start from the previous user's page", () => {
    const scope = createStreamScope("admin|self")
    expect(scope.moveTo("admin|self")).toBe(false)
    expect(scope.moveTo("admin|alice")).toBe(true)
    expect(scope.moveTo("admin|alice")).toBe(false)
    expect(scope.owns("admin|self")).toBe(false)
    expect(scope.owns("admin|alice")).toBe(true)
  })
})
