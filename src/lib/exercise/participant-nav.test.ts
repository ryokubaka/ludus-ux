import { beforeEach, describe, expect, it, vi } from "vitest"
import { isExerciseOnlyUser } from "@/lib/exercise/participant-nav"

const w = vi.hoisted(() => ({ ids: null as string[] | null, state: "NEVER DEPLOYED" }))
vi.mock("@/lib/session/range-access-cache", () => ({ cachedAccessibleRangeIds: async () => (w.ids ? new Set(w.ids) : null) }))
vi.mock("@/lib/exercise/store", () => ({ listAllExerciseRangeIds: () => new Set(["EX1"]) }))
vi.mock("@/lib/exercise/range-read", () => ({ readLudusRange: async () => ({ state: "present", vms: [], range: { rangeState: w.state } }) }))

beforeEach(() => {
  w.ids = []
  w.state = "NEVER DEPLOYED"
})

describe("isExerciseOnlyUser", () => {
  it("ignores exercise ranges and an unused default range", async () => {
    expect(await isExerciseOnlyUser("k")).toBe(true)
    w.ids = ["ex1", "U1"]
    expect(await isExerciseOnlyUser("k")).toBe(true)
  })
  it("keeps normal navigation otherwise", async () => {
    w.state = "SUCCESS"
    w.ids = ["U2"]
    expect(await isExerciseOnlyUser("k")).toBe(false)
    w.ids = ["U3", "U4"]
    expect(await isExerciseOnlyUser("k")).toBe(false)
    w.ids = null
    expect(await isExerciseOnlyUser("k")).toBe(false)
  })
})
