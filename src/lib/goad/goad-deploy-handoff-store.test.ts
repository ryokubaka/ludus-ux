import { mkdtempSync, rmSync } from "fs"
import os from "os"
import path from "path"
import { afterAll, beforeEach, describe, expect, it } from "vitest"
import { getDb, resetDbForTests } from "@/lib/core/db"
import { clearHandoffNetworkRules, createDeployHandoff, getHandoffById, getHandoffByTaskId, linkHandoffToTask } from "@/lib/goad/goad-deploy-handoff-store"

const dataDir = mkdtempSync(path.join(os.tmpdir(), "lux-handoff-store-"))
const prevData = process.env.DATA_DIR

beforeEach(() => {
  resetDbForTests()
  process.env.DATA_DIR = dataDir
})

afterAll(() => {
  resetDbForTests()
  if (prevData === undefined) delete process.env.DATA_DIR
  else process.env.DATA_DIR = prevData
  rmSync(dataDir, { recursive: true, force: true })
})

describe("getHandoffByTaskId", () => {
  it("returns the wizard handoff that carries rules when execute linked one too", () => {
    const wizard = createDeployHandoff({
      rangeId: "alice-range",
      username: "alice",
      networkRulesJson: JSON.stringify({ rules: [] }),
    })
    linkHandoffToTask(wizard.id, "task-1")
    const execute = createDeployHandoff({ rangeId: "alice-range", username: "alice" })
    linkHandoffToTask(execute.id, "task-1")

    expect(getHandoffByTaskId("task-1")?.id).toBe(wizard.id)
    expect(getHandoffById(execute.id)?.username).toBe("alice")
    expect(getHandoffById("missing")).toBeNull()
  })
})

describe("clearHandoffNetworkRules", () => {
  const rules = JSON.stringify({ rules: [{ name: "r" }] })

  it("drops every copy the owner has for the instance, including one linked only by task", () => {
    getDb()
      .prepare("INSERT INTO goad_tasks (id, command, instance_id, username, status, started_at) VALUES (?, ?, ?, ?, ?, ?)")
      .run("task-9", "provide", "lab-9", "alice", "completed", 1)
    const byTask = createDeployHandoff({ rangeId: "r", username: "Alice", networkRulesJson: rules })
    linkHandoffToTask(byTask.id, "task-9")
    const byInstance = createDeployHandoff({ rangeId: "r", instanceId: "lab-9", username: "alice", networkRulesJson: rules })
    const otherUser = createDeployHandoff({ rangeId: "r", instanceId: "lab-9", username: "bob", networkRulesJson: rules })
    const otherLab = createDeployHandoff({ rangeId: "r", instanceId: "lab-8", username: "alice", networkRulesJson: rules })

    clearHandoffNetworkRules({ instanceId: "lab-9", username: "alice" })

    expect(getHandoffById(byTask.id)?.networkRulesJson).toBeUndefined()
    expect(getHandoffById(byInstance.id)?.networkRulesJson).toBeUndefined()
    expect(getHandoffById(otherUser.id)?.networkRulesJson).toBe(rules)
    expect(getHandoffById(otherLab.id)?.networkRulesJson).toBe(rules)
  })
})
