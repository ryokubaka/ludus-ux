import { mkdtempSync, rmSync } from "fs"
import os from "os"
import path from "path"
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"

vi.mock("@/lib/goad/goad-pending-network-workflow", () => ({ runAfterGoadTaskCompleteIfNeeded: vi.fn() }))
vi.mock("@/lib/goad/goad-ludus-reconcile", () => ({ tryReconcileStuckDeploySnapshot: vi.fn() }))

const dataDir = mkdtempSync(path.join(os.tmpdir(), "lux-task-store-"))
const prevData = process.env.DATA_DIR

type Store = typeof import("@/lib/goad/goad-task-store")
let store: Store

async function restart(seed?: (db: import("better-sqlite3").Database) => void): Promise<Store> {
  vi.resetModules()
  const db = await import("@/lib/core/db")
  db.resetDbForTests()
  seed?.(db.getDb())
  // The store skips startup hydration under Vitest. This file has its own database.
  vi.stubEnv("VITEST", "")
  try {
    return await import("@/lib/goad/goad-task-store")
  } finally {
    vi.unstubAllEnvs()
  }
}

beforeAll(async () => {
  vi.spyOn(console, "info").mockImplementation(() => {})
  process.env.DATA_DIR = dataDir
  store = await restart((db) => {
    const insert = db.prepare(
      "INSERT INTO goad_tasks (id, command, status, started_at, line_count) VALUES (?, 'x', 'completed', ?, 0)",
    )
    for (let i = 0; i < 230; i++) insert.run(`old-${i}`, 1_000 + i)
  })
})

afterAll(async () => {
  ;(await import("@/lib/core/db")).resetDbForTests()
  if (prevData === undefined) delete process.env.DATA_DIR
  else process.env.DATA_DIR = prevData
  rmSync(dataDir, { recursive: true, force: true })
})

describe("goad task store", () => {
  it("loads the newest tasks after a restart", () => {
    const ids = store.listTasks().map((task) => task.id)
    expect(ids).toHaveLength(200)
    expect(ids[0]).toBe("old-229")
    expect(ids.at(-1)).toBe("old-30")
  })

  it("drops a finished task's lines from memory and still returns them", () => {
    const id = store.createTask("-t check", "inst", "alice")
    store.appendLine(id, "first")
    store.appendLine(id, "second")
    store.completeTask(id, 0)
    store.appendLine(id, "late")
    expect(store.listTasks().find((task) => task.id === id)?.lines).toEqual([])
    const lines = store.getTask(id)?.lines ?? []
    expect(lines.map((line) => line.replace(/^.*\s/, ""))).toEqual(["first", "second", "late"])
    const replayed: string[] = []
    store.subscribeToTask(id, (line) => replayed.push(line), () => {})
    expect(replayed).toEqual(lines)
  })

  it("never evicts a running task to make room", () => {
    const running = store.createTask("--repl provide", "inst", "alice")
    store.appendLine(running, "started")
    for (let i = 0; i < 205; i++) store.completeTask(store.createTask("-t check", "inst", "alice"), 0)
    store.appendLine(running, "still here")
    expect(store.listTasks()).toHaveLength(200)
    expect(store.getTask(running)?.status).toBe("running")
    expect(store.getTask(running)?.lines).toHaveLength(2)
  })
})
