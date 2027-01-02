import { describe, expect, it } from "vitest"
import { effectChangeNotice, effectStatuses } from "@/lib/exercise/effect-changes"
import type { ExerciseEffectStatus } from "@/lib/exercise/types"

const fx = (id: string, status: ExerciseEffectStatus, chosenBy = "red", decidedBy: string | null = null) => ({
  id,
  status,
  label: `Attack ${id}`,
  chosenBy,
  decidedBy,
})

const white = { username: "white", canApprove: true, canSend: false }
const red = { username: "red", canApprove: false, canSend: true }

describe("effectChangeNotice", () => {
  it("tells an approver about a new proposal", () => {
    expect(effectChangeNotice(new Map(), [fx("1", "pending")], white)).toBe("Waiting for approval: Attack 1")
  })

  it("tells red that white approved or rejected its attack", () => {
    const before = effectStatuses([fx("1", "pending"), fx("2", "pending")])
    expect(effectChangeNotice(before, [fx("1", "approved", "red", "white"), fx("2", "pending")], red)).toBe(
      "Approved, ready to run: Attack 1",
    )
    expect(effectChangeNotice(before, [fx("1", "pending"), fx("2", "rejected", "Red", "white")], red)).toBe(
      "Rejected: Attack 2",
    )
  })

  it("counts several changes in one line", () => {
    const before = effectStatuses([fx("1", "pending"), fx("2", "pending"), fx("3", "pending")])
    const after = [
      fx("1", "approved", "red", "white"),
      fx("2", "approved", "red", "white"),
      fx("3", "rejected", "red", "white"),
    ]
    expect(effectChangeNotice(before, after, red)).toBe("2 approved and ready to run, 1 rejected")
  })

  it("says nothing about unchanged attacks or your own actions", () => {
    const effects = [fx("1", "pending", "white"), fx("2", "approved", "red", "white")]
    expect(effectChangeNotice(effectStatuses(effects), effects, white)).toBeNull()
    expect(effectChangeNotice(new Map(), effects, white)).toBeNull()
  })
})
