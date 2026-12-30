import { mkdtempSync, rmSync } from "fs"
import os from "os"
import path from "path"
import { afterAll, beforeEach, describe, expect, it } from "vitest"
import { resetDbForTests } from "@/lib/core/db"
import { createExerciseScenarioVersion } from "@/lib/exercise/gateway-store"
import { DEFAULT_TRAINING_SCENARIO_YAML } from "@/lib/exercise/scenario"
import { chooseExerciseEffect, createExerciseRecord, createExerciseSlot, setExerciseMember } from "@/lib/exercise/store"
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
  it("returns only metadata for the assigned scenario version, or null without a scenario", () => {
    const admin = { ...actor("admin"), isAdmin: true }
    const unassigned = createExerciseRecord({ name: "No scenario", createdBy: "admin" })
    expect(exerciseView(admin, unassigned.id)!.activeScenario).toBeNull()
    const scenario = createExerciseScenarioVersion({
      yamlContent: DEFAULT_TRAINING_SCENARIO_YAML, createdBy: "admin", status: "approved",
    })
    const ex = createExerciseRecord({ name: "Assigned", scenarioId: scenario.id, createdBy: "admin" })
    setExerciseMember(ex.id, "blue1", "blue")
    const { id, slug, name, version, status, description } = scenario
    expect(exerciseView(actor("blue1"), ex.id)!.activeScenario).toEqual({ id, slug, name, version, status, description })
  })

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

  it("shows a slot-scoped red member only effects in their own slot", () => {
    const ex = createExerciseRecord({ name: "Scoped", createdBy: "admin" })
    const slotA = createExerciseSlot({ exerciseId: ex.id, name: "Blue Team 1", rangeId: "SCA" })
    const slotB = createExerciseSlot({ exerciseId: ex.id, name: "Blue Team 2", rangeId: "SCB" })
    setExerciseMember(ex.id, "red-a", "red", slotA.id)
    setExerciseMember(ex.id, "red-all", "red")
    const fxA = chooseExerciseEffect({ exerciseId: ex.id, slotId: slotA.id, catalogId: "disable-blue-service", chosenBy: "red-all" })
    chooseExerciseEffect({ exerciseId: ex.id, slotId: slotB.id, catalogId: "disable-blue-service", chosenBy: "red-all" })

    expect(exerciseView(actor("red-a"), ex.id)!.effects.map((fx) => fx.id)).toEqual([fxA.id])
    expect(exerciseView(actor("red-all"), ex.id)!.effects).toHaveLength(2)
  })

  it("withholds clock and scenario controls from slot-scoped white and control members", () => {
    const ex = createExerciseRecord({ name: "Scoped control", createdBy: "admin" })
    const slotA = createExerciseSlot({ exerciseId: ex.id, name: "Blue Team 1", rangeId: "SWA" })
    setExerciseMember(ex.id, "ctl-all", "control")
    setExerciseMember(ex.id, "ctl-a", "control", slotA.id)
    setExerciseMember(ex.id, "white-a", "white", slotA.id)

    const unscoped = exerciseView(actor("ctl-all"), ex.id)!
    expect([unscoped.canManageClock, unscoped.canManageScenarios]).toEqual([true, true])
    const scopedControl = exerciseView(actor("ctl-a"), ex.id)!
    expect([scopedControl.canManageClock, scopedControl.canManageScenarios]).toEqual([false, false])
    expect(scopedControl.canManageClockAndInjects).toBe(true)
    expect(exerciseView(actor("white-a"), ex.id)!.canManageClock).toBe(false)
  })

  it("lists only own-slot members to slot-scoped control while unscoped control and admins see everyone", () => {
    const ex = createExerciseRecord({ name: "Member scope", createdBy: "admin" })
    const slotA = createExerciseSlot({ exerciseId: ex.id, name: "Blue Team 1", rangeId: "MSA" })
    const slotB = createExerciseSlot({ exerciseId: ex.id, name: "Blue Team 2", rangeId: "MSB" })
    setExerciseMember(ex.id, "ctl-all", "control")
    setExerciseMember(ex.id, "ctl-a", "control", slotA.id)
    setExerciseMember(ex.id, "blue-a", "blue", slotA.id)
    setExerciseMember(ex.id, "blue-b", "blue", slotB.id)
    setExerciseMember(ex.id, "red-all", "red")
    const names = (username: string, isAdmin = false) =>
      exerciseView({ username, isAdmin, impersonating: false }, ex.id)!.members.map((m) => m.username).sort()

    expect(names("ctl-a")).toEqual(["blue-a", "ctl-a"])
    const everyone = ["blue-a", "blue-b", "ctl-a", "ctl-all", "red-all"]
    expect(names("ctl-all")).toEqual(everyone)
    expect(names("lux-admin", true)).toEqual(everyone)
  })
})

