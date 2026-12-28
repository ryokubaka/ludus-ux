/**
 * Every test file gets its own empty data directory. Without this, a test that reads Settings
 * opens `./data/ludus-ux.db`, which is the live database when LUX runs from this checkout.
 */
import { mkdtempSync, rmSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterAll } from "vitest"

const dir = mkdtempSync(path.join(os.tmpdir(), "lux-test-data-"))
process.env.DATA_DIR = dir

afterAll(() => {
  try {
    rmSync(dir, { recursive: true, force: true })
  } catch {
    // Windows keeps an open SQLite file. The OS clears its temp directory.
  }
})
