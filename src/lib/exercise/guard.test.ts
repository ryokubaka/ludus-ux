import { mkdtempSync, rmSync } from "fs"
import os from "os"
import path from "path"
import { afterAll, beforeEach, describe, expect, it } from "vitest"
import { resetDbForTests } from "@/lib/core/db"
import {
  exerciseGuardForLudusProxy,
  exerciseRangeGuard,
  exerciseVmGuard,
  filterExerciseAccessibleRanges,
  filterExerciseRangePayload,
} from "@/lib/exercise/guard"
import {
  createExerciseRecord,
  createExerciseSlot,
  getExerciseVmByProxmoxId,
  listExerciseSlots,
  setExerciseMember,
  updateExerciseLifecycle,
  upsertExerciseVm,
} from "@/lib/exercise/store"
import type { ExerciseActor } from "@/lib/exercise/types"

const prevData = process.env.DATA_DIR
const dirs: string[] = []

beforeEach(() => {
  resetDbForTests()
  const dir = mkdtempSync(path.join(os.tmpdir(), "lux-exercise-guard-"))
  dirs.push(dir)
  process.env.DATA_DIR = dir
})

afterAll(() => {
  resetDbForTests()
  if (prevData === undefined) delete process.env.DATA_DIR
  else process.env.DATA_DIR = prevData
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
})

function seedMultiTeam() {
  const ex = createExerciseRecord({ name: "Multi-Team Exercise", rangeId: "EX1", initialSlotName: "Blue Team 1", createdBy: "admin" })
  const slot1 = listExerciseSlots(ex.id)[0]!
  const slot2 = createExerciseSlot({ exerciseId: ex.id, name: "Blue Team 2", rangeId: "EX2" })

  setExerciseMember(ex.id, "blue1", "blue", slot1.id)
  setExerciseMember(ex.id, "blue2", "blue", slot2.id)
  setExerciseMember(ex.id, "red1", "red")
  setExerciseMember(ex.id, "white1", "white")

  upsertExerciseVm({ exerciseId: ex.id, slotId: slot1.id, proxmoxId: 101, name: "EX1-dc01", cell: "blue" })
  upsertExerciseVm({ exerciseId: ex.id, slotId: slot1.id, proxmoxId: 102, name: "EX1-kali01", cell: "red" })
  upsertExerciseVm({ exerciseId: ex.id, slotId: slot2.id, proxmoxId: 201, name: "EX2-dc01", cell: "blue" })
  upsertExerciseVm({ exerciseId: ex.id, slotId: slot2.id, proxmoxId: 202, name: "EX2-kali01", cell: "red" })
  return { ex, slot1, slot2 }
}

const actor = (username: string, isAdmin = false): ExerciseActor => ({
  username,
  isAdmin,
  impersonating: false,
})

describe("Exercise Ludus proxy guard (strict allowlist + zero over-blocking)", () => {
  it("blocks credential-leaking and mutating endpoints on exercise ranges for non-admins", () => {
    seedMultiTeam()
    const blue1 = actor("blue1")
    const q = new URLSearchParams({ rangeID: "EX1" })

    // S3 regression checks: rdpconfigs, etchosts, sshconfig, config, testing, snapshots, power
    for (const [method, endpoint] of [
      ["GET", "/range/rdpconfigs"],
      ["GET", "/range/etchosts"],
      ["GET", "/range/sshconfig"],
      ["GET", "/range/config"],
      ["GET", "/range/ansibleinventory"],
      ["GET", "/range/logs"],
      ["PUT", "/testing/start"],
      ["POST", "/snapshots/create"],
      ["PUT", "/range/poweron"],
      ["POST", "/range/deploy"],
    ] as const) {
      const res = exerciseGuardForLudusProxy(blue1, method, endpoint, q, {})
      expect(res.allowed, `${method} ${endpoint} must be denied`).toBe(false)
    }

    // Allowed: GET /range for their own slot
    expect(exerciseGuardForLudusProxy(blue1, "GET", "/range", q, {}).allowed).toBe(true)
    // Denied: GET /range for Blue Team 2's slot
    expect(exerciseGuardForLudusProxy(blue1, "GET", "/range", new URLSearchParams({ rangeID: "EX2" }), {}).allowed).toBe(false)
  })

  it("does NOT block exercise participants on their own personal non-exercise ranges (S6)", () => {
    seedMultiTeam()
    const blue1 = actor("blue1")
    const personalQ = new URLSearchParams({ rangeID: "PERSONAL1" })
    expect(exerciseGuardForLudusProxy(blue1, "GET", "/range/config", personalQ, {}).allowed).toBe(true)
    expect(exerciseGuardForLudusProxy(blue1, "PUT", "/range/poweron", personalQ, { machines: ["my-vm"] }).allowed).toBe(true)
    expect(exerciseGuardForLudusProxy(blue1, "POST", "/snapshots/create", personalQ, { vmids: [999] }).allowed).toBe(true)
    expect(exerciseVmGuard(blue1, null, "console")).toMatchObject({ allowed: true, viewOnly: false, isExerciseVm: false })
  })

  it("blocks VM destroy and snapshot calls targeting mapped exercise VMIDs even without rangeID", () => {
    seedMultiTeam()
    const blue1 = actor("blue1")
    expect(exerciseGuardForLudusProxy(blue1, "DELETE", "/vm/101", new URLSearchParams(), {}).allowed).toBe(false)
    expect(
      exerciseGuardForLudusProxy(blue1, "POST", "/snapshots/create", new URLSearchParams(), { vmids: [101] }).allowed,
    ).toBe(false)
  })

  it("filters range VMs and accessible ranges strictly by cell and slot", () => {
    seedMultiTeam()
    const payload = {
      rangeID: "EX1",
      VMs: [
        { proxmoxID: 101, name: "EX1-dc01" },
        { proxmoxID: 102, name: "EX1-kali01" },
        { proxmoxID: 199, name: "EX1-unmapped" },
      ],
    }

    const blueFiltered = filterExerciseRangePayload(actor("blue1"), "EX1", payload) as { VMs: Array<{ proxmoxID: number }> }
    expect(blueFiltered.VMs.map((v) => v.proxmoxID)).toEqual([101])
    expect((blueFiltered as { numberOfVMs?: number }).numberOfVMs).toBe(1)

    const redFiltered = filterExerciseRangePayload(actor("red1"), "EX1", payload) as { VMs: Array<{ proxmoxID: number }> }
    expect(redFiltered.VMs.map((v) => v.proxmoxID)).toEqual([102])

    const accessible = filterExerciseAccessibleRanges(actor("blue1"), [
      { rangeID: "EX1" },
      { rangeID: "EX2" },
      { rangeID: "PERSONAL1" },
    ]) as Array<{ rangeID: string }>
    expect(accessible.map((r) => r.rangeID)).toEqual(["EX1", "PERSONAL1"])

    // White console guard returns viewOnly=true on blue VM, denied on red VM
    expect(exerciseVmGuard(actor("white1"), getExerciseVmByProxmoxId(101), "console")).toMatchObject({
      allowed: true,
      viewOnly: true,
      isExerciseVm: true,
      cell: "white",
    })
    expect(exerciseVmGuard(actor("white1"), getExerciseVmByProxmoxId(102), "console").allowed).toBe(false)
  })

  it("blocks blue team VM and range guards during PAUSEX while keeping white, red, and admin access intact", () => {
    const { ex } = seedMultiTeam()
    updateExerciseLifecycle(ex.id, "start")
    updateExerciseLifecycle(ex.id, "pause")

    const blue1 = actor("blue1")
    const vm101 = getExerciseVmByProxmoxId(101)
    const vmGuard = exerciseVmGuard(blue1, vm101, "console")
    expect(vmGuard.allowed).toBe(false)
    if (!vmGuard.allowed) expect(vmGuard.error).toMatch(/PAUSEX/i)

    const rangeGuard = exerciseRangeGuard(blue1, "EX1", false)
    expect(rangeGuard.allowed).toBe(false)
    if (!rangeGuard.allowed) expect(rangeGuard.error).toMatch(/PAUSEX/i)

    // Personal non-exercise ranges remain accessible during PAUSEX
    expect(exerciseRangeGuard(blue1, "PERSONAL1", false).allowed).toBe(true)

    // White (view-only), Red (red VM), and Admin still have access during PAUSEX
    expect(exerciseVmGuard(actor("white1"), vm101, "console")).toMatchObject({ allowed: true, viewOnly: true })
    expect(exerciseVmGuard(actor("red1"), getExerciseVmByProxmoxId(102), "console")).toMatchObject({ allowed: true, viewOnly: false })
    expect(exerciseVmGuard(actor("admin", true), vm101, "console")).toMatchObject({ allowed: true, viewOnly: false })
  })
})
