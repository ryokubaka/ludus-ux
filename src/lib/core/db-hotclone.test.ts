import { mkdtempSync, rmSync } from "fs"
import os from "os"
import path from "path"
import { afterAll, beforeEach, describe, expect, it } from "vitest"
import { getDb, resetDbForTests } from "@/lib/core/db"

const prevData = process.env.DATA_DIR
const dirs: string[] = []

/** Each test opens its own empty database, so rows never leak between cases. */
beforeEach(() => {
  resetDbForTests()
  const dir = mkdtempSync(path.join(os.tmpdir(), "lux-db-hotclone-"))
  dirs.push(dir)
  process.env.DATA_DIR = dir
})

afterAll(() => {
  resetDbForTests()
  if (prevData === undefined) delete process.env.DATA_DIR
  else process.env.DATA_DIR = prevData
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
})

function insertSource(over: Record<string, unknown> = {}): void {
  const row = {
    id: "hcs_aaaaaaaaaaaa",
    kind: "blueprint",
    match_key: "blueprint:bp-1",
    label: "bp-1",
    range_id: "HC1A2B3C",
    owner_username: "admin",
    status: "deploying",
    created_at: 1,
    updated_at: 1,
    ...over,
  }
  getDb()
    .prepare(
      `INSERT INTO hotclone_sources (id, kind, match_key, label, range_id, owner_username, status, created_at, updated_at)
       VALUES (@id, @kind, @match_key, @label, @range_id, @owner_username, @status, @created_at, @updated_at)`,
    )
    .run(row)
}

function insertJob(over: Record<string, unknown> = {}): void {
  const row = {
    id: "hcj_1_aaaaaaaa",
    kind: "deploy",
    source_id: "hcs_aaaaaaaaaaaa",
    status: "queued",
    username: "alice",
    actor_username: "alice",
    target_range_id: "LAB7",
    payload_json: "{}",
    created_at: 1,
    updated_at: 1,
    ...over,
  }
  getDb()
    .prepare(
      `INSERT INTO hotclone_jobs (id, kind, source_id, status, username, actor_username, target_range_id, payload_json, created_at, updated_at)
       VALUES (@id, @kind, @source_id, @status, @username, @actor_username, @target_range_id, @payload_json, @created_at, @updated_at)`,
    )
    .run(row)
}

describe("migration v21–v22 (Hot Clone)", () => {
  it("brings a fresh database to schema version 25", () => {
    const row = getDb().prepare("SELECT version FROM schema_version WHERE id = 1").get() as { version: number }
    expect(row.version).toBe(25)
  })

  it("creates the three tables and their indexes", () => {
    const names = (
      getDb()
        .prepare("SELECT name FROM sqlite_master WHERE name LIKE '%hotclone%' AND name NOT LIKE 'sqlite_%'")
        .all() as Array<{ name: string }>
    )
      .map((r) => r.name)
      .sort()
    expect(names).toEqual([
      "hotclone_clones",
      "hotclone_jobs",
      "hotclone_sources",
      "idx_hotclone_clones_source",
      "idx_hotclone_jobs_active_target",
      "idx_hotclone_jobs_source",
      "idx_hotclone_jobs_status",
      "idx_hotclone_jobs_user",
      "idx_hotclone_sources_match",
      "idx_hotclone_sources_status",
    ])
  })

  it("fills the column defaults", () => {
    insertSource()
    const source = getDb().prepare("SELECT * FROM hotclone_sources WHERE id = ?").get("hcs_aaaaaaaaaaaa") as Record<
      string,
      unknown
    >
    expect(source).toMatchObject({
      goad_extensions: "[]",
      published: 0,
      generation: 1,
      vm_count: 0,
      ram_mb: 0,
      clone_count: 0,
      retired_at: null,
      config_yaml: null,
    })

    insertJob()
    const job = getDb().prepare("SELECT * FROM hotclone_jobs WHERE id = ?").get("hcj_1_aaaaaaaa") as Record<
      string,
      unknown
    >
    expect(job).toMatchObject({
      state_json: "{}",
      step_index: 0,
      step_total: 0,
      cancel_requested: 0,
      line_count: 0,
      api_key_enc: null,
      assign_api_key_enc: null,
    })
  })

  it("rejects a source kind or status outside the CHECK lists", () => {
    expect(() => insertSource({ kind: "template" })).toThrow(/CHECK constraint failed/)
    expect(() => insertSource({ status: "paused" })).toThrow(/CHECK constraint failed/)
    for (const [i, status] of ["deploying", "verifying", "ready", "stopped", "degraded", "error", "deleting"].entries()) {
      insertSource({ id: `hcs_ok${i}`, range_id: `HC00000${i}`, status })
    }
    insertSource({ id: "hcs_goad", range_id: "HC0000GD", kind: "goad" })
  })

  it("rejects a job kind or status outside the CHECK lists", () => {
    expect(() => insertJob({ kind: "source_rebuild" })).toThrow(/CHECK constraint failed/)
    expect(() => insertJob({ status: "paused" })).toThrow(/CHECK constraint failed/)
    const statuses = [
      "queued",
      "running",
      "succeeded",
      "failed",
      "rolling_back",
      "rolled_back",
      "rollback_failed",
      "cancelled",
    ]
    for (const [i, status] of statuses.entries()) {
      insertJob({ id: `hcj_1_ok${i}`, status, target_range_id: `LAB${i}` })
    }
    insertJob({ id: "hcj_1_create", kind: "source_create", target_range_id: null })
    insertJob({ id: "hcj_1_delete", kind: "source_delete", target_range_id: null })
  })

  it("allows one source per range ID", () => {
    insertSource()
    expect(() => insertSource({ id: "hcs_bbbbbbbbbbbb" })).toThrow(/UNIQUE constraint failed: hotclone_sources\.range_id/)
  })

  it("allows one active job per target range", () => {
    insertJob()
    for (const status of ["queued", "running", "rolling_back"]) {
      expect(() => insertJob({ id: `hcj_2_${status}`, status })).toThrow(
        /UNIQUE constraint failed: hotclone_jobs\.target_range_id/,
      )
    }
    // Another range, and jobs with no target, are not serialized by the index.
    insertJob({ id: "hcj_3_other", target_range_id: "LAB8" })
    insertJob({ id: "hcj_3_null1", kind: "source_create", target_range_id: null })
    insertJob({ id: "hcj_3_null2", kind: "source_delete", target_range_id: null })
  })

  it("frees the target range when the active job reaches a terminal status", () => {
    const db = getDb()
    for (const [i, status] of ["succeeded", "failed", "rolled_back", "rollback_failed", "cancelled"].entries()) {
      insertJob({ id: `hcj_4_${i}` })
      expect(() => insertJob({ id: `hcj_4_${i}_dup` })).toThrow(/UNIQUE constraint failed/)
      db.prepare("UPDATE hotclone_jobs SET status = ? WHERE id = ?").run(status, `hcj_4_${i}`)
    }
    // Five terminal jobs on LAB7 are history. A new one may start, and a terminal job cannot be reopened beside it.
    insertJob({ id: "hcj_4_next", status: "running" })
    expect(() => db.prepare("UPDATE hotclone_jobs SET status = 'running' WHERE id = 'hcj_4_0'").run()).toThrow(
      /UNIQUE constraint failed/,
    )
  })

  it("allows one clone row per target range", () => {
    const insertClone = (id: string, target: string) =>
      getDb()
        .prepare(
          `INSERT INTO hotclone_clones (id, source_id, job_id, target_range_id, target_vmids, owner_username, created_at)
           VALUES (?, 'hcs_aaaaaaaaaaaa', 'hcj_1_aaaaaaaa', ?, '[800000]', 'alice', 1)`,
        )
        .run(id, target)
    insertClone("hcc_aaaaaaaaaaaa", "LAB7")
    expect(() => insertClone("hcc_bbbbbbbbbbbb", "LAB7")).toThrow(/UNIQUE constraint failed: hotclone_clones\.target_range_id/)
    insertClone("hcc_cccccccccccc", "LAB8")
  })

  it("accepts source_convert jobs alongside source_create, source_delete, and deploy", () => {
    insertJob({ id: "hcj_convert_1", kind: "source_convert", target_range_id: "HCBP1234" })
    const row = getDb().prepare("SELECT kind FROM hotclone_jobs WHERE id = ?").get("hcj_convert_1") as { kind: string }
    expect(row.kind).toBe("source_convert")
  })

  it("is not applied twice when the database is reopened", () => {
    insertSource()
    resetDbForTests()
    const db = getDb()
    expect((db.prepare("SELECT version FROM schema_version WHERE id = 1").get() as { version: number }).version).toBe(25)
    expect((db.prepare("SELECT COUNT(*) AS n FROM hotclone_sources").get() as { n: number }).n).toBe(1)
  })
})
