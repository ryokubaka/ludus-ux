import { existsSync, mkdtempSync, rmSync } from "fs"
import os from "os"
import path from "path"
import { afterAll, beforeEach, describe, expect, it } from "vitest"
import { getDb, resetDbForTests } from "@/lib/core/db"
import { HotcloneError } from "@/lib/hotclone/errors"
import { appendJobLine, jobLogPath, resetJobLogStateForTests } from "@/lib/hotclone/job-log"
import {
  clearSourceCreation,
  deleteSourceRows,
  findPublishedSources,
  getCloneByTargetRange,
  getJob,
  getJobInternal,
  getSource,
  getSourceInternal,
  insertClone,
  insertJob,
  insertSource,
  listClonesForSource,
  listJobs,
  listUnresolvedRollbacks,
  markCloneReleased,
  markSourceRangeRemoved,
  publishSourceExclusive,
  pruneJobs,
  recordSourceCreation,
  requestCancel,
  retireSourceForSuccessor,
  saveJobState,
  sortedExtensions,
  sourceMatchKey,
  updateJob,
  updateSource,
} from "@/lib/hotclone/store"
import type { NewJobRow } from "@/lib/hotclone/types"

const prevData = process.env.DATA_DIR
const dirs: string[] = []
const KEY = "ludus-test-key"

beforeEach(() => {
  resetDbForTests()
  resetJobLogStateForTests()
  const dir = mkdtempSync(path.join(os.tmpdir(), "lux-hotclone-store-"))
  dirs.push(dir)
  process.env.DATA_DIR = dir
})

afterAll(() => {
  resetDbForTests()
  if (prevData === undefined) delete process.env.DATA_DIR
  else process.env.DATA_DIR = prevData
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
})

function source(over: Partial<Parameters<typeof insertSource>[0]> = {}) {
  return insertSource({
    kind: "blueprint",
    blueprintId: "bp-1",
    matchKey: "blueprint:bp-1",
    label: "bp-1",
    rangeId: `HC${Math.random().toString(36).slice(2, 8).toUpperCase().padEnd(6, "0")}`,
    ownerUsername: "admin",
    ...over,
  })
}

function deployJob(over: Partial<NewJobRow> = {}) {
  return insertJob({
    kind: "deploy",
    sourceId: "hcs_aaaaaaaaaaaa",
    username: "alice",
    actorUsername: "alice",
    targetRangeId: "LAB7",
    payload: { request: { sourceId: "hcs_aaaaaaaaaaaa", target: { mode: "existing", rangeId: "LAB7" }, entry: "blueprints" }, linuxUser: "alice", impersonating: false },
    apiKey: KEY,
    ...over,
  })
}

describe("ids and match keys", () => {
  it("generates IDs in the documented formats", () => {
    const s = source()
    const j = deployJob()
    expect(s.id).toMatch(/^hcs_[0-9a-z]{12}$/)
    expect(j.id).toMatch(/^hcj_\d+_[0-9a-f]{8}$/)
    for (const id of [s.id, j.id]) expect(id).toMatch(/^hc[sjc]_[A-Za-z0-9_]{8,40}$/)
  })

  it("builds the match key with sorted extensions", () => {
    expect(sourceMatchKey({ kind: "blueprint", blueprintId: "x" })).toBe("blueprint:x")
    expect(sourceMatchKey({ kind: "goad", lab: "GOAD-Mini", extensions: [] })).toBe("goad:GOAD-Mini|")
    expect(sourceMatchKey({ kind: "goad", lab: "GOAD", extensions: ["wsus", "elk", "elk"] })).toBe("goad:GOAD|elk,wsus")
    expect(sortedExtensions(["b", "A", "a"])).toEqual(["A", "a", "b"])
  })
})

describe("sources", () => {
  it("round-trips a source and serializes the JSON patch fields", () => {
    const s = source({ kind: "goad", goadLab: "GOAD", goadExtensions: ["wsus", "elk"], blueprintId: null, matchKey: "goad:GOAD|elk,wsus" })
    expect(s.goadExtensions).toEqual(["elk", "wsus"])
    expect(s.status).toBe("deploying")
    expect(s.published).toBe(false)
    const updated = updateSource(s.id, {
      status: "ready",
      compat: { ok: true, blockers: [], warnings: [] },
      vmCount: 3,
      readyAt: 5,
    })
    expect(updated.status).toBe("ready")
    expect(updated.compat).toEqual({ ok: true, blockers: [], warnings: [] })
    expect(updated.vmCount).toBe(3)
    expect(() => updateSource("hcs_missing00000", { label: "x" })).toThrow(HotcloneError)
  })

  it("publish unpublishes other sources with the same match_key only", () => {
    const a = source({ published: true })
    const b = source()
    const other = source({ blueprintId: "bp-2", matchKey: "blueprint:bp-2", published: true })
    publishSourceExclusive(b.id)
    expect(getSource(a.id)!.published).toBe(false)
    expect(getSource(b.id)!.published).toBe(true)
    expect(getSource(other.id)!.published).toBe(true)
    expect(findPublishedSources("blueprint:bp-1").map((s) => s.id)).toEqual([b.id])
  })

  it("retires a predecessor and moves published to the successor", () => {
    const pred = source({ published: true })
    const succ = source({ replacesSourceId: pred.id, generation: 2 })
    retireSourceForSuccessor(pred.id, succ.id)
    expect(getSource(pred.id)!.retiredAt).not.toBeNull()
    expect(getSource(pred.id)!.published).toBe(false)
    expect(getSource(succ.id)!.published).toBe(true)
  })

  it("reports the newest active job and deletes all clone rows (released and unreleased) with the source", () => {
    const s = source()
    const other = source({ blueprintId: "bp-2", matchKey: "blueprint:bp-2" })
    const job = deployJob({ sourceId: s.id })
    expect(getSource(s.id)!.activeJobId).toBe(job.id)
    const released = insertClone({ sourceId: s.id, jobId: job.id, targetRangeId: "LAB7", targetVmids: [800000], ownerUsername: "alice" })
    insertClone({ sourceId: s.id, jobId: job.id, targetRangeId: "LAB8", targetVmids: [800001], ownerUsername: "bob" })
    insertClone({ sourceId: other.id, jobId: job.id, targetRangeId: "LAB9", targetVmids: [800002], ownerUsername: "carol" })
    expect(getSource(s.id)!.dependentCount).toBe(2)
    markCloneReleased(released.id)
    deleteSourceRows(s.id)
    expect(getSource(s.id)).toBeNull()
    expect(getCloneByTargetRange("LAB7")).toBeNull()
    expect(getCloneByTargetRange("LAB8")).toBeNull()
    expect(listClonesForSource(s.id, { includeReleased: true })).toHaveLength(0)
    expect(getCloneByTargetRange("LAB9")?.sourceId).toBe(other.id)
  })
})

describe("jobs", () => {
  it("throws target_busy for a second active job on one target", () => {
    deployJob()
    let err: unknown
    try {
      deployJob()
    } catch (e) {
      err = e
    }
    expect(err).toBeInstanceOf(HotcloneError)
    expect((err as HotcloneError).code).toBe("target_busy")
    expect((err as HotcloneError).httpStatus).toBe(409)
  })

  it("allows a new job once the first is terminal", () => {
    const first = deployJob()
    updateJob(first.id, { status: "succeeded" })
    expect(() => deployJob()).not.toThrow()
  })

  it("stores the key encrypted and nulls it with the terminal status", () => {
    const job = deployJob()
    const raw = () =>
      getDb().prepare("SELECT api_key_enc, payload_json, state_json FROM hotclone_jobs WHERE id = ?").get(job.id) as {
        api_key_enc: string | null
        payload_json: string
        state_json: string
      }
    expect(raw().api_key_enc).toBeTruthy()
    expect(raw().api_key_enc).not.toContain(KEY)
    expect(raw().payload_json).not.toContain(KEY)
    expect(getJobInternal(job.id)!.apiKey).toBe(KEY)
    expect(getJobInternal(job.id)!.assignApiKey).toBeNull()

    updateJob(job.id, { status: "running", startedAt: 1 })
    expect(raw().api_key_enc).toBeTruthy()

    updateJob(job.id, { status: "rolled_back", error: "x", errorCode: "clone_failed" })
    expect(raw().api_key_enc).toBeNull()
    expect(raw().state_json).not.toContain(KEY)
    const after = getJobInternal(job.id)!
    expect(after.apiKey).toBeNull()
    expect(after.endedAt).not.toBeNull()
    expect(after.errorCode).toBe("clone_failed")
  })

  it("stores the assign key encrypted and nulls it with the terminal status", () => {
    const job = deployJob({ apiKey: KEY, assignApiKey: "admin-assign-key" })
    const raw = () =>
      getDb().prepare("SELECT api_key_enc, assign_api_key_enc FROM hotclone_jobs WHERE id = ?").get(job.id) as {
        api_key_enc: string | null
        assign_api_key_enc: string | null
      }
    expect(raw().assign_api_key_enc).toBeTruthy()
    expect(raw().assign_api_key_enc).not.toContain("admin-assign-key")
    expect(getJobInternal(job.id)).toMatchObject({ apiKey: KEY, assignApiKey: "admin-assign-key" })
    updateJob(job.id, { status: "succeeded" })
    expect(raw().assign_api_key_enc).toBeNull()
    expect(getJobInternal(job.id)!.assignApiKey).toBeNull()
  })

  it("saves state in a transaction and exposes goadInstanceId", () => {
    const job = deployJob()
    const next = saveJobState<{ completedSteps?: string[]; goadInstanceId?: string }>(job.id, (s) => ({
      ...s,
      completedSteps: ["create_range"],
      goadInstanceId: "abc123-goad",
    }))
    expect(next.completedSteps).toEqual(["create_range"])
    expect(getJob(job.id)!.goadInstanceId).toBe("abc123-goad")
    expect(getJobInternal(job.id)!.state).toEqual(next)
  })

  it("requestCancel is false for a terminal job", () => {
    const job = deployJob()
    expect(requestCancel(job.id)).toBe(true)
    expect(getJob(job.id)!.cancelRequested).toBe(true)
    updateJob(job.id, { status: "cancelled" })
    expect(requestCancel(job.id)).toBe(false)
    expect(requestCancel("hcj_1_deadbeef")).toBe(false)
  })

  it("filters jobs by user case-insensitively", () => {
    deployJob({ username: "Alice", targetRangeId: "A1" })
    deployJob({ username: "bob", targetRangeId: "B1" })
    expect(listJobs({ username: "alice" })).toHaveLength(1)
    expect(listJobs({ kind: "deploy" })).toHaveLength(2)
  })

  it("prunes terminal jobs beyond the retention count with their logs", () => {
    // Raw rows: encrypting 200 keys through insertJob is slow and not what this test checks.
    const ids: string[] = []
    const stmt = getDb().prepare(
      `INSERT INTO hotclone_jobs (id, kind, source_id, status, username, actor_username, payload_json, created_at, updated_at)
       VALUES (?, 'deploy', 'hcs_aaaaaaaaaaaa', 'succeeded', 'alice', 'alice', '{}', ?, ?)`,
    )
    for (let i = 0; i < 203; i++) {
      const id = `hcj_${1000 + i}_aaaaaaaa`
      stmt.run(id, 1000 + i, 1000 + i)
      ids.push(id)
    }
    const active = deployJob({ targetRangeId: null })
    appendJobLine(ids[0]!, "oldest line")
    expect(existsSync(jobLogPath(ids[0]!))).toBe(true)
    pruneJobs()
    expect(getJob(ids[0]!)).toBeNull()
    expect(getJob(ids[2]!)).toBeNull()
    expect(getJob(ids[3]!)).not.toBeNull()
    expect(getJob(active.id)).not.toBeNull()
    expect(existsSync(jobLogPath(ids[0]!))).toBe(false)
  })
})

describe("source creation record", () => {
  it("is written once, by one job, and only a refused create clears it", () => {
    const { id } = source()
    const read = () => getSourceInternal(id)!.creation
    recordSourceCreation(id, "j1", { rangeNumber: 5 })
    expect(read()).toBeNull()
    recordSourceCreation(id, "j1", { name: "a", startedAt: 1 })
    clearSourceCreation(id, "j2")
    clearSourceCreation(id, "j1")
    expect(read()).toBeNull()
    recordSourceCreation(id, "j1", { name: "a", startedAt: 1 })
    recordSourceCreation(id, "j1", { rangeNumber: 5, userId: "U1", markerSeen: undefined })
    recordSourceCreation(id, "j1", { name: "b", rangeNumber: 6, userId: "U2", markerSeen: false })
    recordSourceCreation(id, "j2", { name: "c", startedAt: 2, goadInstanceId: "x" })
    clearSourceCreation(id, "j1")
    updateSource(id, { rangeNumber: 9, label: "renamed" })
    const kept = { jobId: "j1", name: "a", startedAt: 1, rangeNumber: 5, userId: "U1", markerSeen: false }
    expect(read()).toEqual(kept)
    markSourceRangeRemoved(id)
    expect(read()).toEqual({ ...kept, rangeRemovedAt: expect.any(Number) })
  })
})

describe("listUnresolvedRollbacks", () => {
  it("keeps a failed rollback until its host job ended and no VM is left, also past pruning", () => {
    const { id } = deployJob({ targetRangeId: "LAB7" })
    const save = (state: Record<string, unknown>) => saveJobState(id, () => state)
    save({ hostJobUuid: "u", members: [{ targetVmid: 800001, name: "LAB7-dc" }] })
    expect(listUnresolvedRollbacks()).toEqual([])
    updateJob(id, { status: "rollback_failed" })
    expect(listUnresolvedRollbacks("LAB7")).toEqual([
      { jobId: id, targetRangeId: "LAB7", hostJobUuid: "u", hostJobEnded: false, vms: [{ vmid: 800001, name: "LAB7-dc" }] },
    ])
    expect(listUnresolvedRollbacks("OTHER")).toEqual([])
    getDb().prepare("UPDATE hotclone_jobs SET created_at = 1 WHERE id = ?").run(id)
    const stmt = getDb().prepare(
      `INSERT INTO hotclone_jobs (id, kind, source_id, status, username, actor_username, payload_json, created_at, updated_at)
       VALUES (?, 'deploy', 'hcs_aaaaaaaaaaaa', 'succeeded', 'alice', 'alice', '{}', ?, ?)`,
    )
    for (let i = 0; i < 201; i++) stmt.run(`hcj_${1000 + i}_aaaaaaaa`, 1000 + i, 1000 + i)
    pruneJobs()
    expect(getJob(id)).not.toBeNull()
    save({ hostJobUuid: "u", hostJobEndedAt: 5, rollbackVms: [] })
    expect(listUnresolvedRollbacks()).toEqual([])
    pruneJobs()
    expect(getJob(id)).toBeNull()
  })
})

describe("clones", () => {
  it("replaces a stale row for the same target range", () => {
    const first = insertClone({ sourceId: "hcs_aaaaaaaaaaaa", jobId: "hcj_1_aaaaaaaa", targetRangeId: "LAB7", targetVmids: [800000], ownerUsername: "alice" })
    markCloneReleased(first.id)
    const second = insertClone({
      sourceId: "hcs_bbbbbbbbbbbb",
      jobId: "hcj_2_bbbbbbbb",
      targetRangeId: "LAB7",
      targetVmids: [800001, 800002],
      ownerUsername: "bob",
    })
    expect(second.id).not.toBe(first.id)
    expect(second.releasedAt).toBeNull()
    expect(second.targetVmids).toEqual([800001, 800002])
    expect(getCloneByTargetRange("LAB7")!.sourceId).toBe("hcs_bbbbbbbbbbbb")
    expect(listClonesForSource("hcs_aaaaaaaaaaaa", { includeReleased: true })).toHaveLength(0)
  })
})
