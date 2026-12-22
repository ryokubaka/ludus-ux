import { describe, expect, it } from "vitest"
import {
  canAccessExerciseRange,
  canApproveEffect,
  canChooseEffect,
  canManageExercise,
  canMutateExerciseRange,
  canRecordGrade,
  canSeeEffects,
  canSeeExercise,
  canSeeGrading,
  canSeeWhiteViews,
  canSendEffect,
  canUseRangeTools,
  decideExerciseVmAccess,
} from "@/lib/exercise/access"

describe("Exercise cell access", () => {
  it("lets a LUX admin see every VM and change it", () => {
    expect(decideExerciseVmAccess({ isAdmin: true, cell: null, vmCell: "red", action: "mutate" })).toEqual({
      allowed: true,
      viewOnly: false,
    })
    expect(canSeeGrading(true, null)).toBe(true)
    expect(canApproveEffect(true, null)).toBe(true)
    expect(canManageExercise(true)).toBe(true)
    expect(canManageExercise(false)).toBe(false)
  })

  it("lets blue list, console, and power blue VMs only", () => {
    expect(decideExerciseVmAccess({ isAdmin: false, cell: "blue", vmCell: "blue", action: "console" })).toEqual({
      allowed: true,
      viewOnly: false,
    })
    expect(decideExerciseVmAccess({ isAdmin: false, cell: "blue", vmCell: "blue", action: "power" }).allowed).toBe(true)
    expect(decideExerciseVmAccess({ isAdmin: false, cell: "blue", vmCell: "red", action: "list" }).allowed).toBe(false)
    expect(decideExerciseVmAccess({ isAdmin: false, cell: "blue", vmCell: "red", action: "console" }).allowed).toBe(false)
  })

  it("hides grading, effects, and white views from blue", () => {
    expect(canSeeGrading(false, "blue")).toBe(false)
    expect(canSeeEffects(false, "blue")).toBe(false)
    expect(canSeeWhiteViews(false, "blue")).toBe(false)
    expect(canChooseEffect(false, "blue")).toBe(false)
    expect(canApproveEffect(false, "blue")).toBe(false)
    expect(canRecordGrade(false, "blue")).toBe(false)
  })

  it("lets red list, console, and power red VMs only", () => {
    expect(decideExerciseVmAccess({ isAdmin: false, cell: "red", vmCell: "red", action: "console" }).allowed).toBe(true)
    expect(decideExerciseVmAccess({ isAdmin: false, cell: "red", vmCell: "blue", action: "list" }).allowed).toBe(false)
    expect(decideExerciseVmAccess({ isAdmin: false, cell: "red", vmCell: "blue", action: "console" }).allowed).toBe(false)
    expect(canChooseEffect(false, "red")).toBe(true)
    expect(canApproveEffect(false, "red")).toBe(false)
    expect(canSeeGrading(false, "red")).toBe(false)
    expect(canSeeWhiteViews(false, "red")).toBe(false)
  })

  it("lets white view blue VMs read-only and see grading", () => {
    expect(decideExerciseVmAccess({ isAdmin: false, cell: "white", vmCell: "blue", action: "list" })).toEqual({
      allowed: true,
      viewOnly: true,
    })
    expect(decideExerciseVmAccess({ isAdmin: false, cell: "white", vmCell: "blue", action: "console" })).toEqual({
      allowed: true,
      viewOnly: true,
    })
    expect(decideExerciseVmAccess({ isAdmin: false, cell: "white", vmCell: "blue", action: "power" }).allowed).toBe(false)
    expect(decideExerciseVmAccess({ isAdmin: false, cell: "white", vmCell: "blue", action: "mutate" }).allowed).toBe(false)
    expect(decideExerciseVmAccess({ isAdmin: false, cell: "white", vmCell: "red", action: "console" }).allowed).toBe(false)
    expect(canSeeGrading(false, "white")).toBe(true)
    expect(canApproveEffect(false, "white")).toBe(true)
    expect(canRecordGrade(false, "white")).toBe(true)
    expect(canChooseEffect(false, "white")).toBe(false)
  })

  it("hides unmapped VMs from every cell", () => {
    expect(decideExerciseVmAccess({ isAdmin: false, cell: "blue", vmCell: null, action: "list" }).allowed).toBe(false)
    expect(decideExerciseVmAccess({ isAdmin: false, cell: "white", vmCell: null, action: "console" }).allowed).toBe(false)
  })

  it("keeps a non-member off an exercise range and leaves other ranges alone", () => {
    expect(canSeeExercise(false, null)).toBe(false)
    expect(canAccessExerciseRange({ isAdmin: false, cell: null, rangeIsExercise: true })).toBe(false)
    expect(canAccessExerciseRange({ isAdmin: false, cell: null, rangeIsExercise: false })).toBe(true)
    expect(canAccessExerciseRange({ isAdmin: false, cell: "blue", rangeIsExercise: true })).toBe(true)
  })

  it("blocks cell users from range-wide tools on an exercise range", () => {
    expect(canUseRangeTools(false, "blue")).toBe(false)
    expect(canUseRangeTools(false, "white")).toBe(false)
    expect(canUseRangeTools(true, null)).toBe(true)
    expect(canUseRangeTools(false, null)).toBe(true)
    expect(canMutateExerciseRange({ isAdmin: false, cell: "blue", rangeIsExercise: true })).toBe(false)
    expect(canMutateExerciseRange({ isAdmin: true, cell: null, rangeIsExercise: true })).toBe(true)
  })

  it("sends an effect only after approval", () => {
    expect(canSendEffect("pending")).toBe(false)
    expect(canSendEffect("rejected")).toBe(false)
    expect(canSendEffect("sent")).toBe(false)
    expect(canSendEffect("approved")).toBe(true)
  })
})
