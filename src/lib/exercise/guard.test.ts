import { mkdtempSync, rmSync } from "fs"
import os from "os"
import path from "path"
import { afterAll, beforeEach, describe, expect, it } from "vitest"
import { resetDbForTests } from "@/lib/core/db"
import {
  exerciseGuardForLudusProxy,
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
  const ex = createExerciseRecord({ name: "CPT Multi", rangeId: "CPT1", initialSlotName: "Blue Team 1", createdBy: "admin" })
  const slot1 = listExerciseSlots(ex.id)[0]!
  const slot2 = createExerciseSlot({ exerciseId: ex.id, name: "Blue Team 2", rangeId: "CPT2" })

  setExerciseMember(ex.id, "blue1", "blue", slot1.id)
  setExerciseMember(ex.id, "blue2", "blue", slot2.id)
  setExerciseMember(ex.id, "red1", "red")
  setExerciseMember(ex.id, "white1", "white")

  upsertExerciseVm({ exerciseId: ex.id, slotId: slot1.id, proxmoxId: 101, name: "CPT1-dc01", cell: "blue" })
  upsertExerciseVm({ exerciseId: ex.id, slotId: slot1.id, proxmoxId: 102, name: "CPT1-kali01", cell: "red" })
  upsertExerciseVm({ exerciseId: ex.id, slotId: slot2.id, proxmoxId: 201, name: "CPT2-dc01", cell: "blue" })
  upsertExerciseVm({ exerciseId: ex.id, slotId: slot2.id, proxmoxId: 202, name: "CPT2-kali01", cell: "red" })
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
    const q = new URLSearchParams({ rangeID: "CPT1" })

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
    expect(exerciseGuardForLudusProxy(blue1, "GET", "/range", new URLSearchParams({ rangeID: "CPT2" }), {}).allowed).toBe(false)
  })

  it("does NOT block exercise participants on their own personal non-exercise ranges (S6)", () => {
    seedMultiTeam()
    const blue1 = actor("blue1")
    const personalQ = new URLSearchParams({ rangeID: "PERSONAL1" })
    expect(exerciseGuardForLudusProxy(blue1, "GET", "/range/config", personalQ, {}).allowed).toBe(true)
    expect(exerciseGuardForLudusProxy(blue1, "PUT", "/range/poweron", personalQ, { machines: ["my-vm"] }).allowed).toBe(true)
    expect(exerciseGuardForLudusProxy(blue1, "POST", "/snapshots/create", personalQ, { vmids: [999] }).allowed).toBe(true)
    expect(exerciseVmGuard(blue1, null, "console")).toEqual({ allowed: true, viewOnly: false, isExerciseVm: false })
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
      rangeID: "CPT1",
      VMs: [
        { proxmoxID: 101, name: "CPT1-dc01" },
        { proxmoxID: 102, name: "CPT1-kali01" },
        { proxmoxID: 199, name: "CPT1-unmapped" },
      ],
    }

    const blueFiltered = filterExerciseRangePayload(actor("blue1"), "CPT1", payload) as { VMs: Array<{ proxmoxID: number }> }
    expect(blueFiltered.VMs.map((v) => v.proxmoxID)).toEqual([101])

    const redFiltered = filterExerciseRangePayload(actor("red1"), "CPT1", payload) as { VMs: Array<{ proxmoxID: number }> }
    expect(redFiltered.VMs.map((v) => v.proxmoxID)).toEqual([102])

    const accessible = filterExerciseAccessibleRanges(actor("blue1"), [
      { rangeID: "CPT1" },
      { rangeID: "CPT2" },
      { rangeID: "PERSONAL1" },
    ]) as Array<{ rangeID: string }>
    expect(accessible.map((r) => r.rangeID)).toEqual(["CPT1", "PERSONAL1"])

    // White console guard returns viewOnly=true on blue VM, denied on red VM
    expect(exerciseVmGuard(actor("white1"), getExerciseVmByProxmoxId(101), "console")).toEqual({
      allowed: true,
      viewOnly: true,
      isExerciseVm: true,
    })
    expect(exerciseVmGuard(actor("white1"), getExerciseVmByProxmoxId(102), "console").allowed).toBe(false)
  })
})
