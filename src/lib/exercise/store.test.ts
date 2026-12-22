import { mkdtempSync, rmSync } from "fs"
import os from "os"
import path from "path"
import { afterAll, beforeEach, describe, expect, it } from "vitest"
import { resetDbForTests } from "@/lib/core/db"
import {
  approveAndSendExerciseEffect,
  chooseExerciseEffect,
  createExerciseRecord,
  decideExerciseEffect,
  listExerciseGrades,
  recordExerciseGrade,
  sendExerciseEffect,
  setExerciseMember,
  upsertExerciseVm,
} from "@/lib/exercise/store"

const prevData = process.env.DATA_DIR
const dirs: string[] = []

beforeEach(() => {
  resetDbForTests()
  const dir = mkdtempSync(path.join(os.tmpdir(), "lux-exercise-"))
  dirs.push(dir)
  process.env.DATA_DIR = dir
})

afterAll(() => {
  resetDbForTests()
  if (prevData === undefined) delete process.env.DATA_DIR
  else process.env.DATA_DIR = prevData
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
})

function seed() {
  const exercise = createExerciseRecord({ name: "Exercise 1", rangeId: "EX1", createdBy: "admin" })
  setExerciseMember(exercise.id, "blue1", "blue")
  setExerciseMember(exercise.id, "red1", "red")
  setExerciseMember(exercise.id, "white1", "white")
  upsertExerciseVm({ exerciseId: exercise.id, proxmoxId: 101, name: "blue-dc", cell: "blue" })
  upsertExerciseVm({ exerciseId: exercise.id, proxmoxId: 201, name: "red-kali", cell: "red" })
  return exercise
}

describe("Exercise effect hold and grading records", () => {
  it("keeps a chosen effect pending and refuses to send it", () => {
    const exercise = seed()
    const effect = chooseExerciseEffect({
      exerciseId: exercise.id,
      catalogId: "disable-blue-service",
      chosenBy: "red1",
      targetProxmoxId: 101,
    })
    expect(effect.status).toBe("pending")
    expect(() => sendExerciseEffect(effect.id)).toThrow(/unapproved/)
    expect(listExerciseGrades(exercise.id)).toEqual([])
  })

  it("does not send a rejected effect", () => {
    const exercise = seed()
    const effect = chooseExerciseEffect({
      exerciseId: exercise.id,
      catalogId: "drop-blue-file",
      chosenBy: "red1",
      targetProxmoxId: 101,
    })
    decideExerciseEffect({ effectId: effect.id, decidedBy: "white1", decision: "reject" })
    expect(() => sendExerciseEffect(effect.id)).toThrow(/unapproved/)
    expect(listExerciseGrades(exercise.id)).toEqual([])
  })

  it("records a grade as in effect when an approved effect is sent", () => {
    const exercise = seed()
    const effect = chooseExerciseEffect({
      exerciseId: exercise.id,
      catalogId: "create-blue-account",
      chosenBy: "red1",
      targetProxmoxId: 101,
    })
    const sent = approveAndSendExerciseEffect(effect.id, "white1")
    expect(sent.status).toBe("sent")
    const grades = listExerciseGrades(exercise.id)
    expect(grades).toHaveLength(1)
    expect(grades[0]?.status).toBe("in_effect")
    const blocked = recordExerciseGrade({
      exerciseId: exercise.id,
      effectId: sent.id,
      status: "blocked",
      recordedBy: "white1",
      note: "Blue restored the account.",
    })
    expect(blocked.status).toBe("blocked")
  })
})
