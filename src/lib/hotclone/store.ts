/**
 * SQLite access for `hotclone_sources`, `hotclone_jobs`, and `hotclone_clones` (migration v21).
 * Spec §2, §3.4. Row and patch types live in `types.ts`.
 *
 * Column names are snake_case. Every function returns the camelCase API shape.
 */
import "server-only"
import { randomBytes } from "crypto"
import { getDb } from "@/lib/core/db"
import { decryptGoadTaskSecret, encryptGoadTaskSecret } from "@/lib/goad/goad-task-secret-at-rest"
import { HOTCLONE_JOB_RETENTION } from "@/lib/hotclone/constants"
import { HotcloneError, type HotcloneErrorCode } from "@/lib/hotclone/errors"
import { removeJobLogFiles } from "@/lib/hotclone/job-log"
import {
  HOTCLONE_ACTIVE_JOB_STATUSES,
  HOTCLONE_TERMINAL_JOB_STATUSES,
  type HotcloneClone,
  type HotcloneCompatReport,
  type HotcloneDnsPlan,
  type HotcloneHostFacts,
  type HotcloneJob,
  type HotcloneJobInternal,
  type HotcloneJobKind,
  type HotcloneJobPayload,
  type HotcloneJobState,
  type HotcloneJobStatus,
  type HotcloneRollbackLeftovers,
  type HotcloneSource,
  type HotcloneSourceCreation,
  type HotcloneSourceInternal,
  type HotcloneSourceKind,
  type HotcloneSourceStatus,
  type JobRowPatch,
  type NewCloneRow,
  type NewJobRow,
  type NewSourceRow,
  type SourceRowPatch,
} from "@/lib/hotclone/types"

// ── IDs ──────────────────────────────────────────────────────────────────────
const BASE36 = "0123456789abcdefghijklmnopqrstuvwxyz"

function base36(length: number): string {
  let out = ""
  while (out.length < length) {
    for (const byte of randomBytes(length)) {
      // 252 is the largest multiple of 36 below 256: drop the biased tail.
      if (byte >= 252) continue
      out += BASE36[byte % 36]
      if (out.length === length) break
    }
  }
  return out
}

export function newSourceId(): string {
  return `hcs_${base36(12)}`
}

export function newJobId(): string {
  return `hcj_${Date.now()}_${randomBytes(4).toString("hex")}`
}

export function newCloneId(): string {
  return `hcc_${base36(12)}`
}

const ACTIVE_SQL = HOTCLONE_ACTIVE_JOB_STATUSES.map((s) => `'${s}'`).join(",")
const TERMINAL_SQL = HOTCLONE_TERMINAL_JOB_STATUSES.map((s) => `'${s}'`).join(",")

export function isTerminalJobStatus(status: HotcloneJobStatus): boolean {
  return (HOTCLONE_TERMINAL_JOB_STATUSES as readonly string[]).includes(status)
}

export function isActiveJobStatus(status: HotcloneJobStatus): boolean {
  return (HOTCLONE_ACTIVE_JOB_STATUSES as readonly string[]).includes(status)
}

function parseJson<T>(text: string | null | undefined, fallback: T): T {
  if (text == null || text === "") return fallback
  try {
    return JSON.parse(text) as T
  } catch {
    return fallback
  }
}

/** `blueprint:<id>` or `goad:<lab>|<extensions sorted, comma-joined>`. */
export function sourceMatchKey(
  query: { kind: "blueprint"; blueprintId: string } | { kind: "goad"; lab: string; extensions: readonly string[] },
): string {
  if (query.kind === "blueprint") return `blueprint:${query.blueprintId}`
  return `goad:${query.lab}|${sortedExtensions(query.extensions).join(",")}`
}

/** Trimmed, de-duplicated, and sorted by code unit, the order `extensionsCsv` in `client.ts` uses. */
export function sortedExtensions(extensions: readonly string[]): string[] {
  return [...new Set(extensions.map((e) => e.trim()).filter(Boolean))].sort()
}

// ── Sources ──────────────────────────────────────────────────────────────────
interface SourceRow {
  id: string
  kind: HotcloneSourceKind
  blueprint_id: string | null
  goad_lab: string | null
  goad_extensions: string
  match_key: string
  label: string
  range_id: string
  range_number: number | null
  goad_instance_id: string | null
  owner_username: string
  owner_user_id: string | null
  status: HotcloneSourceStatus
  status_detail: string | null
  published: number
  retired_at: number | null
  replaces_source_id: string | null
  generation: number
  config_yaml: string | null
  content_hash: string | null
  facts_json: string | null
  dns_plan_json: string | null
  creation_json: string | null
  imported: number
  compat_json: string | null
  vm_count: number
  ram_mb: number
  plugin_version: string | null
  clone_count: number
  created_at: number
  updated_at: number
  ready_at: number | null
  last_checked_at: number | null
  last_cloned_at: number | null
  active_job_id: string | null
  open_clones: number
}

const SOURCE_SELECT = `
  SELECT s.*,
    (SELECT j.id FROM hotclone_jobs j
      WHERE j.source_id = s.id AND j.status IN (${ACTIVE_SQL})
      ORDER BY j.created_at DESC LIMIT 1) AS active_job_id,
    (SELECT COUNT(*) FROM hotclone_clones c
      WHERE c.source_id = s.id AND c.released_at IS NULL) AS open_clones
  FROM hotclone_sources s`

/**
 * Live dependent counts from the last host scan (§5.3). A source with no scan
 * yet reports its unreleased clone rows. `null` means the last scan failed.
 */
const g = globalThis as typeof globalThis & { __luxHotcloneDependentCounts?: Map<string, number | null> }
function dependentCounts(): Map<string, number | null> {
  if (!g.__luxHotcloneDependentCounts) g.__luxHotcloneDependentCounts = new Map()
  return g.__luxHotcloneDependentCounts
}

export function setDependentCount(sourceId: string, count: number | null): void {
  dependentCounts().set(sourceId, count)
}

function rowToSource(row: SourceRow): HotcloneSource {
  const counts = dependentCounts()
  return {
    id: row.id,
    kind: row.kind,
    blueprintId: row.blueprint_id,
    goadLab: row.goad_lab,
    goadExtensions: parseJson<string[]>(row.goad_extensions, []),
    matchKey: row.match_key,
    label: row.label,
    rangeId: row.range_id,
    rangeNumber: row.range_number,
    goadInstanceId: row.goad_instance_id,
    ownerUsername: row.owner_username,
    status: row.status,
    statusDetail: row.status_detail,
    published: row.published === 1,
    retiredAt: row.retired_at,
    replacesSourceId: row.replaces_source_id,
    generation: row.generation,
    contentHash: row.content_hash,
    vmCount: row.vm_count,
    ramMb: row.ram_mb,
    pluginVersion: row.plugin_version,
    cloneCount: row.clone_count,
    dependentCount: counts.has(row.id) ? (counts.get(row.id) ?? null) : row.open_clones,
    compat: parseJson<HotcloneCompatReport | null>(row.compat_json, null),
    activeJobId: row.active_job_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    readyAt: row.ready_at,
    lastCheckedAt: row.last_checked_at,
    lastClonedAt: row.last_cloned_at,
    createdByLux: row.creation_json != null,
  }
}

function rowToSourceInternal(row: SourceRow): HotcloneSourceInternal {
  return {
    ...rowToSource(row),
    ownerUserId: row.owner_user_id,
    configYaml: row.config_yaml,
    facts: parseJson<HotcloneHostFacts | null>(row.facts_json, null),
    dnsPlan: parseJson<HotcloneDnsPlan | null>(row.dns_plan_json, null),
    creation: parseJson<HotcloneSourceCreation | null>(row.creation_json, null),
    imported: row.imported === 1,
  }
}

function getSourceRow(id: string): SourceRow | null {
  return (getDb().prepare(`${SOURCE_SELECT} WHERE s.id = ?`).get(id) as SourceRow | undefined) ?? null
}

export function insertSource(row: NewSourceRow): HotcloneSource {
  const now = Date.now()
  const id = newSourceId()
  getDb()
    .prepare(
      `INSERT INTO hotclone_sources (
         id, kind, blueprint_id, goad_lab, goad_extensions, match_key, label, range_id, range_number,
         goad_instance_id, owner_username, owner_user_id, status, status_detail, published,
         replaces_source_id, generation, config_yaml, content_hash, plugin_version, imported, created_at, updated_at
       ) VALUES (
         @id, @kind, @blueprint_id, @goad_lab, @goad_extensions, @match_key, @label, @range_id, @range_number,
         @goad_instance_id, @owner_username, @owner_user_id, @status, @status_detail, @published,
         @replaces_source_id, @generation, @config_yaml, @content_hash, @plugin_version, @imported, @now, @now
       )`,
    )
    .run({
      id,
      kind: row.kind,
      blueprint_id: row.blueprintId ?? null,
      goad_lab: row.goadLab ?? null,
      goad_extensions: JSON.stringify(sortedExtensions(row.goadExtensions ?? [])),
      match_key: row.matchKey,
      label: row.label,
      range_id: row.rangeId,
      range_number: row.rangeNumber ?? null,
      goad_instance_id: row.goadInstanceId ?? null,
      owner_username: row.ownerUsername,
      owner_user_id: row.ownerUserId ?? null,
      status: row.status ?? "deploying",
      status_detail: row.statusDetail ?? null,
      published: row.published ? 1 : 0,
      replaces_source_id: row.replacesSourceId ?? null,
      generation: row.generation ?? 1,
      config_yaml: row.configYaml ?? null,
      content_hash: row.contentHash ?? null,
      plugin_version: row.pluginVersion ?? null,
      imported: row.imported ? 1 : 0,
      now,
    })
  return getSource(id)!
}

export function getSource(id: string): HotcloneSource | null {
  const row = getSourceRow(id)
  return row ? rowToSource(row) : null
}

/** With `configYaml`, `facts`, `dnsPlan`, and `ownerUserId`. */
export function getSourceInternal(id: string): HotcloneSourceInternal | null {
  const row = getSourceRow(id)
  return row ? rowToSourceInternal(row) : null
}

export function getSourceByRangeId(rangeId: string): HotcloneSource | null {
  const row = getDb().prepare(`${SOURCE_SELECT} WHERE s.range_id = ?`).get(rangeId) as SourceRow | undefined
  return row ? rowToSource(row) : null
}

export function getSourceByGoadInstance(instanceId: string): HotcloneSource | null {
  const row = getDb()
    .prepare(`${SOURCE_SELECT} WHERE s.goad_instance_id = ? ORDER BY s.created_at DESC LIMIT 1`)
    .get(instanceId) as SourceRow | undefined
  return row ? rowToSource(row) : null
}

export function listSources(): HotcloneSource[] {
  const rows = getDb().prepare(`${SOURCE_SELECT} ORDER BY s.created_at DESC`).all() as SourceRow[]
  return rows.map(rowToSource)
}

export function listSourcesInternal(): HotcloneSourceInternal[] {
  const rows = getDb().prepare(`${SOURCE_SELECT} ORDER BY s.created_at DESC`).all() as SourceRow[]
  return rows.map(rowToSourceInternal)
}

/** Published, not retired. Any status: the caller decides whether it is usable. */
export function findPublishedSources(matchKey: string): HotcloneSourceInternal[] {
  const rows = getDb()
    .prepare(`${SOURCE_SELECT} WHERE s.match_key = ? AND s.published = 1 AND s.retired_at IS NULL ORDER BY s.created_at DESC`)
    .all(matchKey) as SourceRow[]
  return rows.map(rowToSourceInternal)
}

/** Every non-retired source with this match key, published or not, newest first. */
export function findSourcesByMatchKey(matchKey: string): HotcloneSourceInternal[] {
  const rows = getDb()
    .prepare(`${SOURCE_SELECT} WHERE s.match_key = ? AND s.retired_at IS NULL ORDER BY s.created_at DESC`)
    .all(matchKey) as SourceRow[]
  return rows.map(rowToSourceInternal)
}

export function listSourcesForGoadLab(lab: string): HotcloneSource[] {
  const rows = getDb()
    .prepare(`${SOURCE_SELECT} WHERE s.kind = 'goad' AND s.goad_lab = ? ORDER BY s.created_at DESC`)
    .all(lab) as SourceRow[]
  return rows.map(rowToSource)
}

const SOURCE_PATCH_COLUMNS: Record<keyof SourceRowPatch, string> = {
  label: "label",
  rangeNumber: "range_number",
  goadInstanceId: "goad_instance_id",
  ownerUserId: "owner_user_id",
  status: "status",
  statusDetail: "status_detail",
  published: "published",
  retiredAt: "retired_at",
  replacesSourceId: "replaces_source_id",
  generation: "generation",
  configYaml: "config_yaml",
  contentHash: "content_hash",
  facts: "facts_json",
  dnsPlan: "dns_plan_json",
  compat: "compat_json",
  vmCount: "vm_count",
  ramMb: "ram_mb",
  pluginVersion: "plugin_version",
  cloneCount: "clone_count",
  readyAt: "ready_at",
  lastCheckedAt: "last_checked_at",
  lastClonedAt: "last_cloned_at",
}

function sourcePatchValue(key: keyof SourceRowPatch, value: unknown): unknown {
  if (key === "published") return value ? 1 : 0
  if (key === "facts" || key === "dnsPlan" || key === "compat") return value == null ? null : JSON.stringify(value)
  return value ?? null
}

export function updateSource(id: string, patch: Partial<SourceRowPatch>): HotcloneSource {
  const sets: string[] = []
  const params: Record<string, unknown> = { id, now: Date.now() }
  for (const [key, value] of Object.entries(patch) as Array<[keyof SourceRowPatch, unknown]>) {
    if (value === undefined) continue
    const column = SOURCE_PATCH_COLUMNS[key]
    if (!column) continue
    sets.push(`${column} = @${column}`)
    params[column] = sourcePatchValue(key, value)
  }
  sets.push("updated_at = @now")
  const res = getDb().prepare(`UPDATE hotclone_sources SET ${sets.join(", ")} WHERE id = @id`).run(params)
  if (res.changes === 0) throw new HotcloneError("source_not_found", "That Hot Clone source does not exist.")
  return getSource(id)!
}

/** Read, change, and write `creation_json` in one transaction. Not reachable through `updateSource`. */
function changeSourceCreation(
  id: string,
  change: (now: HotcloneSourceCreation | null) => HotcloneSourceCreation | null,
): void {
  const db = getDb()
  db.transaction(() => {
    const row = db.prepare("SELECT creation_json FROM hotclone_sources WHERE id = ?").get(id) as
      | { creation_json: string | null }
      | undefined
    if (!row) return
    const before = parseJson<HotcloneSourceCreation | null>(row.creation_json, null)
    const after = change(before)
    if (after === before) return
    db.prepare("UPDATE hotclone_sources SET creation_json = ? WHERE id = ?").run(after ? JSON.stringify(after) : null, id)
  })()
}

/**
 * Records what a job knows about the range and workspace it makes for this source. A value that is
 * already there wins, and another job's record is never touched.
 */
export function recordSourceCreation(id: string, jobId: string, facts: Partial<Omit<HotcloneSourceCreation, "jobId" | "rangeRemovedAt" | "rangeDeleteStartedAt">>): void {
  const known = Object.fromEntries(Object.entries(facts).filter(([, value]) => value !== undefined)) as typeof facts
  changeSourceCreation(id, (now) => {
    if (now) return now.jobId === jobId ? { ...now, ...known, ...now } : now
    if (known.name === undefined || known.startedAt === undefined) return now
    return { ...known, jobId, name: known.name, startedAt: known.startedAt }
  })
}

/** The create was refused, so this job made no range. Keeps a record that already has a create answer. */
export function clearSourceCreation(id: string, jobId: string): void {
  changeSourceCreation(id, (now) => (now?.jobId === jobId && now.rangeNumber == null ? null : now))
}

export function markSourceRangeRemoved(id: string): void {
  changeSourceCreation(id, (now) => (now && now.rangeRemovedAt == null ? { ...now, rangeRemovedAt: Date.now() } : now))
}

/** Right before the range is deleted, or with `false` when Ludus refused the delete. */
export function markSourceRangeDeleting(id: string, started: boolean): void {
  changeSourceCreation(id, (now) => (now ? { ...now, rangeDeleteStartedAt: started ? Date.now() : undefined } : now))
}

/** Adds one to `clone_count` and stamps `last_cloned_at`. */
export function recordSourceCloned(id: string): void {
  const now = Date.now()
  getDb()
    .prepare("UPDATE hotclone_sources SET clone_count = clone_count + 1, last_cloned_at = ?, updated_at = ? WHERE id = ?")
    .run(now, now, id)
}

/**
 * Publishes one source and unpublishes every other source with the same `match_key`,
 * in one transaction. The caller has checked that the source is ready and not retired.
 */
export function publishSourceExclusive(id: string): HotcloneSource {
  const db = getDb()
  db.transaction(() => {
    const row = db.prepare("SELECT match_key FROM hotclone_sources WHERE id = ?").get(id) as { match_key: string } | undefined
    if (!row) throw new HotcloneError("source_not_found", "That Hot Clone source does not exist.")
    const now = Date.now()
    db.prepare("UPDATE hotclone_sources SET published = 0, updated_at = ? WHERE match_key = ? AND id != ? AND published = 1")
      .run(now, row.match_key, id)
    db.prepare("UPDATE hotclone_sources SET published = 1, updated_at = ? WHERE id = ?").run(now, id)
  })()
  return getSource(id)!
}

/**
 * Rebuild hand-over (§5.2 readiness): retire the predecessor and, when it was
 * published, move `published` to the successor. One transaction.
 */
export function retireSourceForSuccessor(predecessorId: string, successorId: string): void {
  const db = getDb()
  db.transaction(() => {
    const pred = db.prepare("SELECT published FROM hotclone_sources WHERE id = ?").get(predecessorId) as
      | { published: number }
      | undefined
    if (!pred) return
    const now = Date.now()
    db.prepare("UPDATE hotclone_sources SET retired_at = ?, published = 0, updated_at = ? WHERE id = ?")
      .run(now, now, predecessorId)
    if (pred.published === 1) {
      const succ = db.prepare("SELECT match_key FROM hotclone_sources WHERE id = ?").get(successorId) as
        | { match_key: string }
        | undefined
      if (!succ) return
      db.prepare("UPDATE hotclone_sources SET published = 0, updated_at = ? WHERE match_key = ? AND id != ? AND published = 1")
        .run(now, succ.match_key, successorId)
      db.prepare("UPDATE hotclone_sources SET published = 1, updated_at = ? WHERE id = ?").run(now, successorId)
    }
  })()
}

/** One transaction: all clone rows for the source, then the source itself. */
export function deleteSourceRows(id: string): void {
  const db = getDb()
  db.transaction(() => {
    db.prepare("DELETE FROM hotclone_clones WHERE source_id = ?").run(id)
    db.prepare("DELETE FROM hotclone_sources WHERE id = ?").run(id)
  })()
  dependentCounts().delete(id)
}

// ── Jobs ─────────────────────────────────────────────────────────────────────
interface JobRow {
  id: string
  kind: HotcloneJobKind
  source_id: string
  status: HotcloneJobStatus
  step: string | null
  step_index: number
  step_total: number
  error: string | null
  error_code: string | null
  username: string
  actor_username: string
  target_range_id: string | null
  payload_json: string
  state_json: string
  api_key_enc: string | null
  assign_api_key_enc: string | null
  cancel_requested: number
  line_count: number
  created_at: number
  started_at: number | null
  ended_at: number | null
  updated_at: number
}

function rowToJob(row: JobRow): HotcloneJob {
  const state = parseJson<{ goadInstanceId?: unknown }>(row.state_json, {})
  return {
    id: row.id,
    kind: row.kind,
    sourceId: row.source_id,
    status: row.status,
    step: row.step,
    stepIndex: row.step_index,
    stepTotal: row.step_total,
    error: row.error,
    errorCode: (row.error_code as HotcloneErrorCode | null) ?? null,
    username: row.username,
    actorUsername: row.actor_username,
    targetRangeId: row.target_range_id,
    goadInstanceId: typeof state.goadInstanceId === "string" ? state.goadInstanceId : null,
    cancelRequested: row.cancel_requested === 1,
    lineCount: row.line_count,
    createdAt: row.created_at,
    startedAt: row.started_at,
    endedAt: row.ended_at,
  }
}

function rowToJobInternal(row: JobRow): HotcloneJobInternal {
  return {
    ...rowToJob(row),
    payload: parseJson<HotcloneJobPayload>(row.payload_json, {} as HotcloneJobPayload),
    state: parseJson<HotcloneJobState>(row.state_json, {}),
    apiKey: decryptGoadTaskSecret(row.api_key_enc) ?? null,
    assignApiKey: decryptGoadTaskSecret(row.assign_api_key_enc) ?? null,
  }
}

function getJobRow(id: string): JobRow | null {
  return (getDb().prepare("SELECT * FROM hotclone_jobs WHERE id = ?").get(id) as JobRow | undefined) ?? null
}

function isActiveTargetConflict(err: unknown): boolean {
  if (!(err instanceof Error)) return false
  const code = (err as { code?: unknown }).code
  return (
    (code === "SQLITE_CONSTRAINT_UNIQUE" || code === "SQLITE_CONSTRAINT") &&
    /target_range_id/.test(err.message)
  )
}

/** Throws `HotcloneError("target_busy")` when the partial unique index rejects the row. */
export function insertJob(row: NewJobRow): HotcloneJob {
  const now = Date.now()
  const id = newJobId()
  try {
    getDb()
      .prepare(
        `INSERT INTO hotclone_jobs (
           id, kind, source_id, status, step_total, username, actor_username, target_range_id,
           payload_json, state_json, api_key_enc, assign_api_key_enc, created_at, updated_at
         ) VALUES (?, ?, ?, 'queued', ?, ?, ?, ?, ?, '{}', ?, ?, ?, ?)`,
      )
      .run(
        id,
        row.kind,
        row.sourceId,
        row.stepTotal ?? 0,
        row.username,
        row.actorUsername,
        row.targetRangeId ?? null,
        JSON.stringify(row.payload ?? {}),
        encryptGoadTaskSecret(row.apiKey ?? null),
        encryptGoadTaskSecret(row.assignApiKey ?? null),
        now,
        now,
      )
  } catch (err) {
    if (isActiveTargetConflict(err)) {
      throw new HotcloneError("target_busy", `A Hot Clone deploy is running for ${row.targetRangeId}.`)
    }
    throw err
  }
  return getJob(id)!
}

export function getJob(id: string): HotcloneJob | null {
  const row = getJobRow(id)
  return row ? rowToJob(row) : null
}

/** With `payload`, `state`, and the decrypted `apiKey`. */
export function getJobInternal(id: string): HotcloneJobInternal | null {
  const row = getJobRow(id)
  return row ? rowToJobInternal(row) : null
}

export function listJobs(filter: {
  username?: string
  sourceId?: string
  targetRangeId?: string
  kind?: HotcloneJobKind
  limit?: number
}): HotcloneJob[] {
  const where: string[] = []
  const params: unknown[] = []
  if (filter.username) {
    where.push("lower(username) = lower(?)")
    params.push(filter.username.trim())
  }
  if (filter.sourceId) {
    where.push("source_id = ?")
    params.push(filter.sourceId)
  }
  if (filter.targetRangeId) {
    where.push("target_range_id = ?")
    params.push(filter.targetRangeId.trim())
  }
  if (filter.kind) {
    where.push("kind = ?")
    params.push(filter.kind)
  }
  const limit = Math.max(1, Math.min(500, Math.floor(filter.limit ?? 50)))
  const rows = getDb()
    .prepare(
      `SELECT * FROM hotclone_jobs ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
       ORDER BY created_at DESC, id DESC LIMIT ${limit}`,
    )
    .all(...params) as JobRow[]
  return rows.map(rowToJob)
}

export function listActiveJobs(): HotcloneJobInternal[] {
  const rows = getDb()
    .prepare(`SELECT * FROM hotclone_jobs WHERE status IN (${ACTIVE_SQL}) ORDER BY created_at ASC, id ASC`)
    .all() as JobRow[]
  return rows.map(rowToJobInternal)
}

/** The newest active job for a source, or null. */
export function getActiveJobForSource(sourceId: string): HotcloneJob | null {
  const row = getDb()
    .prepare(`SELECT * FROM hotclone_jobs WHERE source_id = ? AND status IN (${ACTIVE_SQL}) ORDER BY created_at DESC LIMIT 1`)
    .get(sourceId) as JobRow | undefined
  return row ? rowToJob(row) : null
}

/** The active job whose target is this range, or null. */
export function getActiveJobForTarget(rangeId: string): HotcloneJob | null {
  const row = getDb()
    .prepare(`SELECT * FROM hotclone_jobs WHERE target_range_id = ? AND status IN (${ACTIVE_SQL}) LIMIT 1`)
    .get(rangeId) as JobRow | undefined
  return row ? rowToJob(row) : null
}

type RollbackState = HotcloneRollbackLeftovers & {
  hostJobUuid?: string
  members?: Array<{ targetVmid: number; name: string }>
  targetVmids?: number[]
}

export interface UnresolvedRollback {
  jobId: string
  targetRangeId: string | null
  hostJobUuid: string
  /** The host said the clone job is over. Until then it may still write to the target. */
  hostJobEnded: boolean
  /** Null when LUX never learned which VMs the job made. */
  vms: Array<{ vmid: number; name?: string }> | null
}

function unresolvedRollback(row: Pick<JobRow, "id" | "status" | "target_range_id" | "state_json">): UnresolvedRollback | null {
  if (row.status !== "rollback_failed") return null
  const state = parseJson<RollbackState>(row.state_json, {})
  if (!state.hostJobUuid) return null
  const hostJobEnded = state.hostJobEndedAt != null
  const vms =
    state.rollbackVms ??
    state.members?.map((m) => ({ vmid: m.targetVmid, name: m.name })) ??
    state.targetVmids?.map((vmid) => ({ vmid })) ??
    null
  if (hostJobEnded && vms?.length === 0) return null
  return { jobId: row.id, targetRangeId: row.target_range_id, hostJobUuid: state.hostJobUuid, hostJobEnded, vms }
}

/** `rollback_failed` jobs whose clone may still run or whose VMs may still exist. The job is over; its protection is not. */
export function listUnresolvedRollbacks(targetRangeId?: string): UnresolvedRollback[] {
  const rows = getDb()
    .prepare(
      `SELECT id, status, target_range_id, state_json FROM hotclone_jobs
       WHERE status = 'rollback_failed' ${targetRangeId === undefined ? "" : "AND target_range_id = ?"}`,
    )
    .all(...(targetRangeId === undefined ? [] : [targetRangeId])) as JobRow[]
  return rows.map(unresolvedRollback).filter((job) => job !== null)
}

const JOB_PATCH_COLUMNS: Record<keyof JobRowPatch, string> = {
  status: "status",
  step: "step",
  stepIndex: "step_index",
  stepTotal: "step_total",
  error: "error",
  errorCode: "error_code",
  targetRangeId: "target_range_id",
  lineCount: "line_count",
  startedAt: "started_at",
  endedAt: "ended_at",
}

/** A terminal status also sets `api_key_enc` and `assign_api_key_enc` to NULL in the same statement. */
export function updateJob(id: string, patch: Partial<JobRowPatch>): void {
  const sets: string[] = []
  const params: Record<string, unknown> = { id, now: Date.now() }
  for (const [key, value] of Object.entries(patch) as Array<[keyof JobRowPatch, unknown]>) {
    if (value === undefined) continue
    const column = JOB_PATCH_COLUMNS[key]
    if (!column) continue
    sets.push(`${column} = @${column}`)
    params[column] = value ?? null
  }
  if (patch.status && isTerminalJobStatus(patch.status)) {
    sets.push("api_key_enc = NULL")
    sets.push("assign_api_key_enc = NULL")
    if (patch.endedAt === undefined) sets.push("ended_at = COALESCE(ended_at, @now)")
  }
  sets.push("updated_at = @now")
  getDb().prepare(`UPDATE hotclone_jobs SET ${sets.join(", ")} WHERE id = @id`).run(params)
}

/** Read, mutate, and write `state_json` in one transaction. Returns the new state. */
export function saveJobState<T>(id: string, mutate: (state: T) => T): T {
  const db = getDb()
  return db.transaction(() => {
    const row = db.prepare("SELECT state_json FROM hotclone_jobs WHERE id = ?").get(id) as { state_json: string } | undefined
    if (!row) throw new HotcloneError("job_not_found", "That Hot Clone job does not exist.")
    const next = mutate(parseJson<T>(row.state_json, {} as T))
    db.prepare("UPDATE hotclone_jobs SET state_json = ?, updated_at = ? WHERE id = ?").run(JSON.stringify(next ?? {}), Date.now(), id)
    return next
  })()
}

/** Sets `cancel_requested`. False when the job is missing or already terminal. */
export function requestCancel(id: string): boolean {
  const res = getDb()
    .prepare(`UPDATE hotclone_jobs SET cancel_requested = 1, updated_at = ? WHERE id = ? AND status IN (${ACTIVE_SQL})`)
    .run(Date.now(), id)
  return res.changes > 0
}

export function isCancelRequested(id: string): boolean {
  const row = getDb().prepare("SELECT cancel_requested FROM hotclone_jobs WHERE id = ?").get(id) as
    | { cancel_requested: number }
    | undefined
  return row?.cancel_requested === 1
}

// ── Clones ───────────────────────────────────────────────────────────────────
interface CloneRow {
  id: string
  source_id: string
  job_id: string
  target_range_id: string
  target_range_number: number | null
  target_vmids: string
  owner_username: string
  goad_instance_id: string | null
  created_at: number
  released_at: number | null
}

function rowToClone(row: CloneRow): HotcloneClone {
  return {
    id: row.id,
    sourceId: row.source_id,
    jobId: row.job_id,
    targetRangeId: row.target_range_id,
    targetRangeNumber: row.target_range_number,
    targetVmids: parseJson<number[]>(row.target_vmids, []),
    ownerUsername: row.owner_username,
    goadInstanceId: row.goad_instance_id,
    createdAt: row.created_at,
    releasedAt: row.released_at,
  }
}

/** Replaces a row that already has the same `targetRangeId`. That row is stale: the preflight proved the range is new or empty. */
export function insertClone(row: NewCloneRow): HotcloneClone {
  const id = newCloneId()
  getDb()
    .prepare(
      `INSERT INTO hotclone_clones (
         id, source_id, job_id, target_range_id, target_range_number, target_vmids, owner_username,
         goad_instance_id, created_at, released_at
       ) VALUES (@id, @source_id, @job_id, @target_range_id, @target_range_number, @target_vmids, @owner_username,
         @goad_instance_id, @created_at, NULL)
       ON CONFLICT(target_range_id) DO UPDATE SET
         id = excluded.id,
         source_id = excluded.source_id,
         job_id = excluded.job_id,
         target_range_number = excluded.target_range_number,
         target_vmids = excluded.target_vmids,
         owner_username = excluded.owner_username,
         goad_instance_id = excluded.goad_instance_id,
         created_at = excluded.created_at,
         released_at = NULL`,
    )
    .run({
      id,
      source_id: row.sourceId,
      job_id: row.jobId,
      target_range_id: row.targetRangeId,
      target_range_number: row.targetRangeNumber ?? null,
      target_vmids: JSON.stringify(row.targetVmids),
      owner_username: row.ownerUsername,
      goad_instance_id: row.goadInstanceId ?? null,
      created_at: Date.now(),
    })
  return getCloneByTargetRange(row.targetRangeId)!
}

export function listClonesForSource(sourceId: string, opts?: { includeReleased?: boolean }): HotcloneClone[] {
  const rows = getDb()
    .prepare(
      `SELECT * FROM hotclone_clones WHERE source_id = ? ${opts?.includeReleased ? "" : "AND released_at IS NULL"}
       ORDER BY created_at DESC`,
    )
    .all(sourceId) as CloneRow[]
  return rows.map(rowToClone)
}

export function getCloneByTargetRange(rangeId: string): HotcloneClone | null {
  const row = getDb().prepare("SELECT * FROM hotclone_clones WHERE target_range_id = ?").get(rangeId) as CloneRow | undefined
  return row ? rowToClone(row) : null
}

export function listAllCloneRangeIds(): Set<string> {
  const rows = getDb()
    .prepare("SELECT DISTINCT target_range_id FROM hotclone_clones")
    .all() as Array<{ target_range_id: string }>
  return new Set(rows.map((r) => r.target_range_id))
}

export function markCloneReleased(id: string): void {
  getDb().prepare("UPDATE hotclone_clones SET released_at = ? WHERE id = ? AND released_at IS NULL").run(Date.now(), id)
}

/** Keeps the newest `HOTCLONE_JOB_RETENTION` terminal jobs, and any whose rollback is unresolved. Deletes older rows and their log files. */
export function pruneJobs(): void {
  const db = getDb()
  const unresolved = new Set(listUnresolvedRollbacks().map((job) => job.jobId))
  const old = (db
    .prepare(
      `SELECT id FROM hotclone_jobs WHERE status IN (${TERMINAL_SQL})
       ORDER BY created_at DESC, id DESC LIMIT -1 OFFSET ?`,
    )
    .all(HOTCLONE_JOB_RETENTION) as Array<{ id: string }>).filter(({ id }) => !unresolved.has(id))
  if (old.length === 0) return
  const del = db.prepare("DELETE FROM hotclone_jobs WHERE id = ?")
  db.transaction(() => {
    for (const { id } of old) del.run(id)
  })()
  for (const { id } of old) removeJobLogFiles(id)
}
