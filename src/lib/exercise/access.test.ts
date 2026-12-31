import { describe, expect, it } from "vitest"
import {
  canActExerciseWide,
  canAccessExerciseRange,
  canApproveEffect,
  canChooseEffect,
  canControlExercise,
  canKillCaldera,
  canManageClockAndInjects,
  canManageExercise,
  canSeeInject,
  memberCanActOnSlot,
  canMutateExerciseRange,
  canRecordGrade,
  canRescindInjectAck,
  canSeeEffects,
  canSeeExercise,
  canSeeGrading,
  canSeeWhiteViews,
  canSendApprovedEffect,
  canSendEffect,
  canUseRangeTools,
  decideExerciseVmAccess,
} from "@/lib/exercise/access"

describe("Exercise cell and slot access", () => {
  it("allows the original responder or an inject manager to rescind a visible acknowledgement", () => {
    const inject = { acknowledgedBy: " Blue1 " }
    expect(canRescindInjectAck(false, "blue", "BLUE1", inject)).toBe(true)
    expect(canRescindInjectAck(false, "blue", "blue2", inject)).toBe(false)
    expect(canRescindInjectAck(false, "red", "red1", inject)).toBe(false)
    expect(canRescindInjectAck(false, "blue", "blue1", { acknowledgedBy: null })).toBe(false)
    expect(canRescindInjectAck(false, "white", "white1", inject)).toBe(true)
    expect(canRescindInjectAck(false, "control", "ctl1", inject)).toBe(true)
    expect(canRescindInjectAck(true, null, "admin", inject)).toBe(true)
  })

  it("lets a LUX admin see every VM and change it", () => {
    expect(
      decideExerciseVmAccess({ isAdmin: true, cell: null, vmCell: "red", action: "mutate", vmSlotId: "slot1" }),
    ).toEqual({
      allowed: true,
      viewOnly: false,
    })
    expect(canSeeGrading(true, null)).toBe(true)
    expect(canApproveEffect(true, null)).toBe(true)
    expect(canManageExercise(true)).toBe(true)
    expect(canControlExercise(true, null)).toBe(true)
    expect(canManageExercise(false)).toBe(false)
  })

  it("isolates blue team members to their assigned slot and blue VMs only", () => {
    expect(
      decideExerciseVmAccess({
        isAdmin: false,
        cell: "blue",
        vmCell: "blue",
        action: "console",
        memberSlotId: "slot1",
        vmSlotId: "slot1",
      }),
    ).toEqual({ allowed: true, viewOnly: false })

    // Blue Team 1 cannot see or console Blue Team 2's VMs!
    expect(
      decideExerciseVmAccess({
        isAdmin: false,
        cell: "blue",
        vmCell: "blue",
        action: "list",
        memberSlotId: "slot1",
        vmSlotId: "slot2",
      }).allowed,
    ).toBe(false)
    expect(
      decideExerciseVmAccess({
        isAdmin: false,
        cell: "blue",
        vmCell: "blue",
        action: "console",
        memberSlotId: "slot1",
        vmSlotId: "slot2",
      }).allowed,
    ).toBe(false)

    // Blue cannot see red VMs in their own slot
    expect(
      decideExerciseVmAccess({
        isAdmin: false,
        cell: "blue",
        vmCell: "red",
        action: "list",
        memberSlotId: "slot1",
        vmSlotId: "slot1",
      }).allowed,
    ).toBe(false)
  })

  it("hides grading, effects, clock, and white views from blue", () => {
    expect(canSeeGrading(false, "blue")).toBe(false)
    expect(canSeeEffects(false, "blue")).toBe(false)
    expect(canSeeWhiteViews(false, "blue")).toBe(false)
    expect(canChooseEffect(false, "blue")).toBe(false)
    expect(canApproveEffect(false, "blue")).toBe(false)
    expect(canRecordGrade(false, "blue")).toBe(false)
    expect(canManageClockAndInjects(false, "blue")).toBe(false)
    expect(canKillCaldera(false, "blue")).toBe(false)
  })

  it("lets red span all slots on red VMs only and propose effects", () => {
    expect(
      decideExerciseVmAccess({
        isAdmin: false,
        cell: "red",
        vmCell: "red",
        action: "console",
        memberSlotId: null,
        vmSlotId: "slot2",
      }),
    ).toEqual({ allowed: true, viewOnly: false })
    expect(
      decideExerciseVmAccess({
        isAdmin: false,
        cell: "red",
        vmCell: "blue",
        action: "console",
        memberSlotId: null,
        vmSlotId: "slot2",
      }).allowed,
    ).toBe(false)
    expect(canChooseEffect(false, "red")).toBe(true)
    expect(canApproveEffect(false, "red")).toBe(false)
    expect(canSeeGrading(false, "red")).toBe(false)
    expect(canKillCaldera(false, "red")).toBe(false)
  })

  it("lets white and control observe blue VMs view-only across slots and grade/kill", () => {
    for (const role of ["white", "control"] as const) {
      expect(
        decideExerciseVmAccess({
          isAdmin: false,
          cell: role,
          vmCell: "blue",
          action: "console",
          memberSlotId: null,
          vmSlotId: "slot2",
        }),
      ).toEqual({ allowed: true, viewOnly: true })
      expect(
        decideExerciseVmAccess({
          isAdmin: false,
          cell: role,
          vmCell: "blue",
          action: "power",
          memberSlotId: null,
          vmSlotId: "slot2",
        }).allowed,
      ).toBe(false)
      expect(
        decideExerciseVmAccess({
          isAdmin: false,
          cell: role,
          vmCell: "red",
          action: "console",
          memberSlotId: null,
          vmSlotId: "slot2",
        }).allowed,
      ).toBe(false)
      expect(canSeeGrading(false, role)).toBe(true)
      expect(canApproveEffect(false, role)).toBe(true)
      expect(canRecordGrade(false, role)).toBe(true)
      expect(canManageClockAndInjects(false, role)).toBe(true)
      expect(canKillCaldera(false, role)).toBe(true)
      expect(canChooseEffect(false, role)).toBe(false)
    }
    expect(canControlExercise(false, "white")).toBe(false)
    expect(canControlExercise(false, "control")).toBe(true)
  })

  it("enforces range access per slot and sends effects only after approval", () => {
    expect(canSeeExercise(false, null)).toBe(false)
    expect(
      canAccessExerciseRange({
        isAdmin: false,
        cell: "blue",
        rangeIsExercise: true,
        memberSlotId: "slot1",
        rangeSlotId: "slot1",
      }),
    ).toBe(true)
    expect(
      canAccessExerciseRange({
        isAdmin: false,
        cell: "blue",
        rangeIsExercise: true,
        memberSlotId: "slot1",
        rangeSlotId: "slot2",
      }),
    ).toBe(false)
    expect(canUseRangeTools(false, "blue")).toBe(false)
    expect(canMutateExerciseRange({ isAdmin: false, cell: "blue", rangeIsExercise: true })).toBe(false)
    expect(canSendEffect("pending")).toBe(false)
    expect(canSendEffect("rejected")).toBe(false)
    expect(canSendEffect("sent")).toBe(false)
    expect(canSendEffect("killed")).toBe(false)
    expect(canSendEffect("approved")).toBe(true)
  })

  it("shows a delivered inject only to its audience and slot, while white/control/admin see all", () => {
    const delivered = { status: "delivered" as const, slotId: "slot1", audience: "blue" as const }
    expect(canSeeInject(false, "blue", "slot1", delivered)).toBe(true)
    expect(canSeeInject(false, "blue", "slot2", delivered)).toBe(false)
    expect(canSeeInject(false, "blue", null, delivered)).toBe(false)
    expect(canSeeInject(false, "red", null, delivered)).toBe(false)
    expect(canSeeInject(false, "red", null, { ...delivered, audience: "red" })).toBe(true)
    expect(canSeeInject(false, "blue", "slot1", { ...delivered, status: "scheduled" })).toBe(false)
    expect(canSeeInject(false, "blue", "slot2", { ...delivered, slotId: null, audience: "all" })).toBe(true)
    expect(canSeeInject(false, null, null, delivered)).toBe(false)
    expect(canSeeInject(false, "white", null, { ...delivered, status: "scheduled" })).toBe(true)
    expect(canSeeInject(true, null, null, { ...delivered, status: "cancelled" })).toBe(true)
  })

  it("limits slot-scoped red, white, and control members to their own slot", () => {
    expect(memberCanActOnSlot(true, null, "slotB")).toBe(true)
    expect(memberCanActOnSlot(false, null, "slotA")).toBe(false)
    for (const cell of ["red", "white", "control"] as const) {
      expect(memberCanActOnSlot(false, { cell, slotId: null }, "slotB")).toBe(true)
      expect(memberCanActOnSlot(false, { cell, slotId: "slotA" }, "slotA")).toBe(true)
      expect(memberCanActOnSlot(false, { cell, slotId: "slotA" }, "slotB")).toBe(false)
      expect(memberCanActOnSlot(false, { cell, slotId: "slotA" }, null)).toBe(false)
    }
    expect(memberCanActOnSlot(false, { cell: "blue", slotId: null }, "slotA")).toBe(false)
    expect(memberCanActOnSlot(false, { cell: "blue", slotId: "slotA" }, "slotA")).toBe(true)
  })

  it("limits a slot-scoped white or control member to injects for their own slot and global injects", () => {
    const scheduledFor = (slotId: string | null) => ({ status: "scheduled" as const, slotId, audience: "blue" as const })
    for (const cell of ["white", "control"] as const) {
      expect(canSeeInject(false, cell, "slotA", scheduledFor("slotA"))).toBe(true)
      expect(canSeeInject(false, cell, "slotA", scheduledFor(null))).toBe(true)
      expect(canSeeInject(false, cell, "slotA", scheduledFor("slotB"))).toBe(false)
      expect(canSeeInject(false, cell, null, scheduledFor("slotB"))).toBe(true)
    }
  })

  it("stops a slot-scoped control member from widening or leaving their own slot when assigning members", () => {
    const scopedControl = { cell: "control" as const, slotId: "slotA" }
    expect(memberCanActOnSlot(false, scopedControl, null)).toBe(false)
    expect(memberCanActOnSlot(false, scopedControl, "slotB")).toBe(false)
    expect(memberCanActOnSlot(false, scopedControl, "slotA")).toBe(true)
    expect(memberCanActOnSlot(false, { cell: "control", slotId: null }, null)).toBe(true)
  })

  it("suspends blue team VM and range access during PAUSEX without blocking white, red, control, or admin", () => {
    for (const action of ["list", "console", "power", "mutate"] as const) {
      expect(
        decideExerciseVmAccess({
          isAdmin: false,
          cell: "blue",
          vmCell: "blue",
          action,
          memberSlotId: "slot1",
          vmSlotId: "slot1",
          exerciseStatus: "paused",
        }).allowed,
      ).toBe(false)
    }
    expect(
      canAccessExerciseRange({
        isAdmin: false,
        cell: "blue",
        rangeIsExercise: true,
        memberSlotId: "slot1",
        rangeSlotId: "slot1",
        exerciseStatus: "paused",
      }),
    ).toBe(false)

    // Restored immediately when running again
    expect(
      decideExerciseVmAccess({
        isAdmin: false,
        cell: "blue",
        vmCell: "blue",
        action: "console",
        memberSlotId: "slot1",
        vmSlotId: "slot1",
        exerciseStatus: "running",
      }),
    ).toEqual({ allowed: true, viewOnly: false })

    // White, control, red, and admins keep their normal access during PAUSEX
    expect(
      decideExerciseVmAccess({
        isAdmin: false,
        cell: "white",
        vmCell: "blue",
        action: "console",
        memberSlotId: null,
        vmSlotId: "slot1",
        exerciseStatus: "paused",
      }),
    ).toEqual({ allowed: true, viewOnly: true })
    expect(
      decideExerciseVmAccess({
        isAdmin: false,
        cell: "red",
        vmCell: "red",
        action: "console",
        memberSlotId: null,
        vmSlotId: "slot1",
        exerciseStatus: "paused",
      }),
    ).toEqual({ allowed: true, viewOnly: false })
    expect(
      decideExerciseVmAccess({
        isAdmin: true,
        cell: null,
        vmCell: "blue",
        action: "console",
        memberSlotId: null,
        vmSlotId: "slot1",
        exerciseStatus: "paused",
      }),
    ).toEqual({ allowed: true, viewOnly: false })
  })

  it("keeps exercise-wide actions for admins and unscoped members only", () => {
    expect(canActExerciseWide(true, null)).toBe(true)
    expect(canActExerciseWide(false, null)).toBe(false)
    expect(canActExerciseWide(false, { slotId: null })).toBe(true)
    expect(canActExerciseWide(false, { slotId: "slotA" })).toBe(false)
  })

  it("separates white-cell approval from red/admin execution", () => {
    expect(canApproveEffect(false, "white")).toBe(true)
    expect(canApproveEffect(false, "control")).toBe(true)
    expect(canApproveEffect(true, null)).toBe(true)
    expect(canApproveEffect(false, "red")).toBe(false)

    expect(canSendApprovedEffect(false, "red")).toBe(true)
    expect(canSendApprovedEffect(true, null)).toBe(true)
    expect(canSendApprovedEffect(false, "white")).toBe(false)
    expect(canSendApprovedEffect(false, "control")).toBe(false)
    expect(canSendApprovedEffect(false, "blue")).toBe(false)
  })
})
