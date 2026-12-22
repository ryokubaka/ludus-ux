import { mkdtempSync, rmSync } from "fs"
import os from "os"
import path from "path"
import { afterAll, beforeEach, describe, expect, it } from "vitest"
import { resetDbForTests } from "@/lib/core/db"
import {
  approveAndSendCptEffect,
  chooseCptEffect,
  createCptExercise,
  decideCptEffect,
  listCptGrades,
  recordCptGrade,
  sendCptEffect,
  setCptMember,
  upsertCptVm,
} from "@/lib/cpt/store"

const prevData = process.env.DATA_DIR
const dirs: string[] = []

beforeEach(() => {
  resetDbForTests()
  const dir = mkdtempSync(path.join(os.tmpdir(), "lux-cpt-"))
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
  const exercise = createCptExercise({ name: "CPT 1", rangeId: "EX1", createdBy: "admin" })
  setCptMember(exercise.id, "blue1", "blue")
  setCptMember(exercise.id, "red1", "red")
  setCptMember(exercise.id, "white1", "white")
  upsertCptVm({ exerciseId: exercise.id, proxmoxId: 101, name: "blue-dc", cell: "blue" })
  upsertCptVm({ exerciseId: exercise.id, proxmoxId: 201, name: "red-kali", cell: "red" })
  return exercise
}

describe("CPT effect hold and grading records", () => {
  it("keeps a chosen effect pending and refuses to send it", () => {
    const exercise = seed()
    const effect = chooseCptEffect({
      exerciseId: exercise.id,
      catalogId: "disable-blue-service",
      chosenBy: "red1",
      targetProxmoxId: 101,
    })
    expect(effect.status).toBe("pending")
    expect(() => sendCptEffect(effect.id)).toThrow(/unapproved/)
    expect(listCptGrades(exercise.id)).toEqual([])
  })

  it("does not send a rejected effect", () => {
    const exercise = seed()
    const effect = chooseCptEffect({
      exerciseId: exercise.id,
      catalogId: "drop-blue-file",
      chosenBy: "red1",
      targetProxmoxId: 101,
    })
    decideCptEffect({ effectId: effect.id, decidedBy: "white1", decision: "reject" })
    expect(() => sendCptEffect(effect.id)).toThrow(/unapproved/)
    expect(listCptGrades(exercise.id)).toEqual([])
  })

  it("records a grade as in effect when an approved effect is sent", () => {
    const exercise = seed()
    const effect = chooseCptEffect({
      exerciseId: exercise.id,
      catalogId: "create-blue-account",
      chosenBy: "red1",
      targetProxmoxId: 101,
    })
    const sent = approveAndSendCptEffect(effect.id, "white1")
    expect(sent.status).toBe("sent")
    const grades = listCptGrades(exercise.id)
    expect(grades).toHaveLength(1)
    expect(grades[0]?.status).toBe("in_effect")
    const blocked = recordCptGrade({
      exerciseId: exercise.id,
      effectId: sent.id,
      status: "blocked",
      recordedBy: "white1",
      note: "Blue restored the account.",
    })
    expect(blocked.status).toBe("blocked")
  })
})
