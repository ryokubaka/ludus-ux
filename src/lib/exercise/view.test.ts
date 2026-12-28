import { mkdtempSync, rmSync } from "fs"
import os from "os"
import path from "path"
import { afterAll, beforeEach, describe, expect, it } from "vitest"
import { resetDbForTests } from "@/lib/core/db"
import { createExerciseRecord, createExerciseSlot, setExerciseMember } from "@/lib/exercise/store"
import { exerciseView } from "@/lib/exercise/view"

const prevData = process.env.DATA_DIR
const dirs: string[] = []

beforeEach(() => {
  resetDbForTests()
  const dir = mkdtempSync(path.join(os.tmpdir(), "lux-exercise-view-"))
  dirs.push(dir)
  process.env.DATA_DIR = dir
})

afterAll(() => {
  resetDbForTests()
  if (prevData === undefined) delete process.env.DATA_DIR
  else process.env.DATA_DIR = prevData
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
})

const actor = (username: string) => ({ username, isAdmin: false, impersonating: false })

describe("exerciseView slot visibility", () => {
  it("never shows blue the red Caldera address, other teams' slots, or any slot when unassigned", () => {
    const ex = createExerciseRecord({ name: "Multi-team", createdBy: "admin" })
    // Blue member added before any slot exists keeps a null slot.
    setExerciseMember(ex.id, "blue-unassigned", "blue")
    const slotA = createExerciseSlot({
      exerciseId: ex.id,
      name: "Blue Team 1",
      rangeId: "EXA",
      calderaUrl: "http://10.1.99.10:8888",
      calderaVmProxmoxId: 1099,
    })
    createExerciseSlot({
      exerciseId: ex.id,
      name: "Blue Team 2",
      rangeId: "EXB",
      calderaUrl: "http://10.2.99.10:8888",
      calderaVmProxmoxId: 2099,
    })
    setExerciseMember(ex.id, "blue-a", "blue", slotA.id)
    setExerciseMember(ex.id, "red1", "red")
    setExerciseMember(ex.id, "white1", "white")

    expect(exerciseView(actor("blue-unassigned"), ex.id)!.slots).toEqual([])

    const blueSlots = exerciseView(actor("blue-a"), ex.id)!.slots
    expect(blueSlots.map((s) => s.id)).toEqual([slotA.id])
    for (const field of ["calderaUrl", "calderaVmProxmoxId", "calderaTransport", "calderaHasApiKey", "blueprintId", "cleanSnapshotName", "lastError", "rangeNumber"]) {
      expect(blueSlots[0]).not.toHaveProperty(field)
    }
    expect(JSON.stringify(blueSlots)).not.toContain("10.1.99.10")

    const redSlots = exerciseView(actor("red1"), ex.id)!.slots
    expect(redSlots).toHaveLength(2)
    expect(JSON.stringify(redSlots)).not.toContain("99.10")

    const whiteSlots = exerciseView(actor("white1"), ex.id)!.slots
    expect(whiteSlots).toHaveLength(2)
    expect(whiteSlots.map((s) => ("calderaUrl" in s ? s.calderaUrl : null)).sort()).toEqual([
      "http://10.1.99.10:8888",
      "http://10.2.99.10:8888",
    ])
  })
})
