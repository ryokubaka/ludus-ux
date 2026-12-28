/**
 * Each Next.js route bundle loads its own copy of the store and opens its own connection.
 * Only the first one in a process may clear runs a restart interrupted.
 */
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { afterEach, beforeEach, expect, it, vi } from "vitest"

let dir: string
const previous = process.env.DATA_DIR
const shared = globalThis as { __luxLuxaiRecovered?: Set<string> }

async function loadBundle() {
  vi.resetModules()
  return import("@/lib/luxai/store")
}

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "luxai-store-"))
  process.env.DATA_DIR = dir
  delete shared.__luxLuxaiRecovered
})

afterEach(() => {
  if (previous === undefined) delete process.env.DATA_DIR
  else process.env.DATA_DIR = previous
  rmSync(dir, { recursive: true, force: true })
})

it("keeps a live run when another bundle loads the store, and fails it after a restart", async () => {
  const chat = await loadBundle()
  const session = chat.createSession("alice", "Chat")
  const run = chat.createRunIfIdle(session.id, "alice")!

  const other = await loadBundle()
  expect(other.readRun("alice", run)?.status).toBe("running")

  delete shared.__luxLuxaiRecovered
  const restarted = await loadBundle()
  expect(restarted.readRun("alice", run)?.status).toBe("failed")
})
