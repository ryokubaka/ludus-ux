/**
 * SQLite database singleton.
 *
 * The database file and task log files live under $DATA_DIR (default: <cwd>/data).
 * In Docker the directory is volume-mounted at /app/data for persistence.
 *
 * Architecture
 * ────────────
 * • SQLite stores structured metadata: task records, settings key-value pairs.
 *   It does NOT store log line content — that lives in flat files (see below).
 *
 * • Log content is stored as plain-text append-only files under DATA_DIR/tasks/.
 *   Files are organized by instance: `tasks/{instanceId}/{taskId}.log`.
 *   Tasks not associated with any instance use `tasks/_global/{taskId}.log`.
 *   Each line is terminated by \n.
 *   This mirrors how production log systems work (Loki, PM2, Docker log driver):
 *   metadata in a DB, content in files.  Benefits:
 *     - O(1) per-line write (fs.appendFileSync, no SQL overhead)
 *     - Human-readable — `cat data/tasks/GOAD-testuser/goad-xxxx.log` works directly
 *     - DB stays small; no row-per-line amplification
 *     - Files are trivially backed up or rotated independently per range
 *
 * Schema migrations
 * ─────────────────
 * schema_version has exactly one row (id = 1, CHECK enforced).
 * INSERT OR IGNORE is safe because the conflict key is `id`, not `version`,
 * so it never creates a phantom duplicate row even on repeated startups.
 */

import { createExercisePlatformTables } from "@/lib/exercise/platform/schema"
import fs from "fs"
import path from "path"
import type BetterSqlite3 from "better-sqlite3"
import { migrateExerciseFlow } from "@/lib/exercise/flow-schema"
import { encryptGoadTaskSecret, isGoadTaskSecretEncrypted } from "@/lib/goad/goad-task-secret-at-rest"

export const DATA_DIR = process.env.DATA_DIR || path.join(process.cwd(), "data")
export const TASKS_LOG_DIR = path.join(DATA_DIR, "tasks")

let _db: BetterSqlite3.Database | null = null
let _openedDbPath: string | null = null

/** DATA_DIR is read at call time so tests can point resetDbForTests() at a fresh directory. */
function liveDataPaths(): { dir: string; tasks: string; db: string } {
  const dir = process.env.DATA_DIR || path.join(process.cwd(), "data")
  return { dir, tasks: path.join(dir, "tasks"), db: path.join(dir, "ludus-ux.db") }
}

/**
 * Next standalone can load better-sqlite3 JS from node_modules while `bindings`
 * resolves the addon relative to the wrong directory (/app/...). Loading the
 * .node by absolute path avoids that.
 */
function getNodeRequire(): NodeRequire {
  const nw = (globalThis as Record<string, unknown>)["__non_webpack_require__"]
  return typeof nw === "function" ? (nw as NodeRequire) : require
}

/**
 * Next standalone can load better-sqlite3 JS from node_modules while `bindings`
 * resolves the addon relative to the wrong directory (/app/...). Loading the
 * .node by absolute path avoids that.
 */
function resolveBetterSqlite3NativePath(): string | undefined {
  const req = getNodeRequire()
  let pkgDir: string
  try {
    pkgDir = path.dirname(req.resolve("better-sqlite3/package.json"))
  } catch {
    return undefined
  }
  const direct = [
    path.join(pkgDir, "build", "Release", "better_sqlite3.node"),
    path.join(pkgDir, "build", "Debug", "better_sqlite3.node"),
  ]
  for (const p of direct) {
    if (fs.existsSync(p)) return p
  }
  const bindingRoot = path.join(pkgDir, "lib", "binding")
  const walk = (dir: string, depth: number): string | undefined => {
    if (depth > 8) return undefined
    let entries: fs.Dirent[]
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      return undefined
    }
    for (const e of entries) {
      const full = path.join(dir, e.name)
      if (e.isFile() && e.name === "better_sqlite3.node") return full
      if (e.isDirectory()) {
        const hit = walk(full, depth + 1)
        if (hit) return hit
      }
    }
    return undefined
  }
  if (fs.existsSync(bindingRoot)) return walk(bindingRoot, 0)
  return undefined
}

const UNSAFE_SQLITE_FS = new Set(["9p", "drvfs", "cifs", "nfs", "smb", "fuse"])

/**
 * WAL needs POSIX locks and a shared-memory file. 9p (WSL `drvfs`, `/mnt/e`)
 * and other network mounts do not provide them, and a later write then makes
 * SQLite report `database disk image is malformed`. Those paths use a rollback
 * journal instead. `LUX_SQLITE_JOURNAL=wal|delete` overrides the check.
 */
export function sqliteNeedsDeleteJournal(dbPath: string, mounts: string): boolean {
  const forced = (process.env.LUX_SQLITE_JOURNAL || "").trim().toLowerCase()
  if (forced === "delete") return true
  if (forced === "wal") return false
  const dir = path.resolve(dbPath)
  let best = -1
  let fstype = ""
  for (const line of mounts.split("\n")) {
    const parts = line.split(" ")
    if (parts.length < 3) continue
    const target = parts[1]!.replace(/\\040/g, " ")
    const type = parts[2]!
    const prefix = target.endsWith("/") ? target : `${target}/`
    if (dir === target || dir.startsWith(prefix)) {
      if (target.length > best) {
        best = target.length
        fstype = type
      }
    }
  }
  return UNSAFE_SQLITE_FS.has(fstype) || fstype.startsWith("fuse.")
}

function readMounts(): string {
  try {
    return fs.readFileSync("/proc/mounts", "utf8")
  } catch {
    return ""
  }
}

let loggedJournal = false

/** Test-only: close singleton so a new DATA_DIR / fresh DB file can be opened. */
export function resetDbForTests(): void {
  if (_db) {
    _db.close()
    _db = null
  }
  _openedDbPath = null
}

export function getDb(): BetterSqlite3.Database {
  const paths = liveDataPaths()
  if (_db && _openedDbPath === paths.db) return _db
  if (_db) {
    _db.close()
    _db = null
    _openedDbPath = null
  }
  fs.mkdirSync(paths.dir, { recursive: true })
  fs.mkdirSync(paths.tasks, { recursive: true })
  // better-sqlite3 is native; require() avoids ESM/CJS edge cases in Next server bundles
  const Sqlite = require("better-sqlite3") as typeof BetterSqlite3
  const nativePath = resolveBetterSqlite3NativePath()
  const db = new Sqlite(paths.db, nativePath ? { nativeBinding: nativePath } : {})
  try {
    const deleteJournal = sqliteNeedsDeleteJournal(paths.db, readMounts())
    if (deleteJournal) {
      db.pragma("journal_mode = DELETE")
      db.pragma("synchronous = FULL")
      db.pragma("mmap_size = 0")
    } else {
      db.pragma("journal_mode = WAL")
      db.pragma("synchronous = NORMAL")
    }
    db.pragma("foreign_keys = ON")
    db.pragma("busy_timeout = 8000")
    if (!loggedJournal) {
      loggedJournal = true
      console.info(`[db] journal ${deleteJournal ? "DELETE (this filesystem cannot lock WAL)" : "WAL"}`)
    }
    runMigrations(db)
    // Belt-and-suspenders: ensure range_ops exists even if the migration system
    // hasn't caught up yet (e.g. first request to this route before any GOAD
    // route was hit and triggered the migration via goad-task-store hydration).
    db.exec(`
    CREATE TABLE IF NOT EXISTS range_ops (
      id          TEXT    PRIMARY KEY,
      rangeId     TEXT    NOT NULL,
      username    TEXT    NOT NULL,
      opType      TEXT    NOT NULL,
      status      TEXT    NOT NULL DEFAULT 'pending',
      startedAt   INTEGER NOT NULL,
      completedAt INTEGER,
      expectedTestingEnabled INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS idx_range_ops_lookup
      ON range_ops(rangeId, username, status, startedAt);
    CREATE TABLE IF NOT EXISTS source_content_pins (
      source_id    TEXT NOT NULL,
      kind         TEXT NOT NULL,
      name         TEXT NOT NULL,
      version      TEXT NOT NULL,
      catalog_ref  TEXT,
      updated_at   INTEGER NOT NULL,
      PRIMARY KEY (source_id, kind, name)
    );
    CREATE INDEX IF NOT EXISTS idx_source_content_pins_source
      ON source_content_pins(source_id);
    CREATE TABLE IF NOT EXISTS source_publication (
      source_id   TEXT    PRIMARY KEY,
      published   INTEGER NOT NULL,
      updated_at  INTEGER NOT NULL
    );
  `)
  } catch (err) {
    db.close()
    throw err
  }
  _db = db
  _openedDbPath = paths.db
  return _db
}

/**
 * Absolute path to the log file for a given task.
 * Organized as: tasks/{instanceId}/{taskId}.log
 * Tasks without an instanceId go to:  tasks/_global/{taskId}.log
 */
export function taskLogPath(taskId: string, instanceId?: string | null): string {
  const subdir = instanceId ? instanceId : "_global"
  return path.join(TASKS_LOG_DIR, subdir, `${taskId}.log`)
}

/**
 * Legacy flat path used before per-instance directories were introduced.
 * Used only as a fallback when reading existing log files.
 */
export function legacyTaskLogPath(taskId: string): string {
  return path.join(TASKS_LOG_DIR, `${taskId}.log`)
}

// ── Migrations ────────────────────────────────────────────────────────────────

function runMigrations(db: BetterSqlite3.Database): void {
  // schema_version has exactly ONE row enforced by CHECK(id = 1).
  // INSERT OR IGNORE is keyed on `id`, never on `version`, so repeated
  // startups cannot create phantom duplicate rows.
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_version (
      id      INTEGER NOT NULL PRIMARY KEY DEFAULT 1 CHECK(id = 1),
      version INTEGER NOT NULL DEFAULT 0
    );
    INSERT OR IGNORE INTO schema_version (id, version) VALUES (1, 0);
  `)

  // Repair any legacy broken state (two rows in schema_version from the old design)
  const rowCount = (db.prepare("SELECT COUNT(*) AS n FROM schema_version").get() as { n: number }).n
  if (rowCount > 1) {
    const maxVersion = (db.prepare("SELECT MAX(version) AS v FROM schema_version").get() as { v: number }).v
    db.exec("DELETE FROM schema_version")
    db.prepare("INSERT INTO schema_version (id, version) VALUES (1, ?)").run(maxVersion)
  }

  const { version: current } = db
    .prepare("SELECT version FROM schema_version WHERE id = 1")
    .get() as { version: number }

  const migrations: Array<(db: BetterSqlite3.Database) => void> = [
    // v1 — Initial schema: task metadata + settings
    (db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS goad_tasks (
          id          TEXT    PRIMARY KEY,
          command     TEXT    NOT NULL,
          instance_id TEXT,
          username    TEXT,
          status      TEXT    NOT NULL DEFAULT 'running',
          started_at  INTEGER NOT NULL,
          ended_at    INTEGER,
          exit_code   INTEGER,
          line_count  INTEGER NOT NULL DEFAULT 0
        );

        CREATE INDEX IF NOT EXISTS idx_tasks_instance
          ON goad_tasks(instance_id);
        CREATE INDEX IF NOT EXISTS idx_tasks_username
          ON goad_tasks(username);
        CREATE INDEX IF NOT EXISTS idx_tasks_started
          ON goad_tasks(started_at);

        CREATE TABLE IF NOT EXISTS settings (
          key        TEXT    PRIMARY KEY,
          value      TEXT    NOT NULL,
          updated_at INTEGER NOT NULL
        );
      `)
    },

    // v2 — Drop the per-line table (content moved to flat log files)
    (db) => {
      db.exec("DROP TABLE IF EXISTS goad_task_lines")
    },

    // v3 — Range operation tracking (testing mode start/stop, etc.)
    // Persists server-side so the UI can show progress after page refreshes,
    // browser restarts, or container restarts (within the 30-min TTL).
    (db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS range_ops (
          id          TEXT    PRIMARY KEY,
          rangeId     TEXT    NOT NULL,
          username    TEXT    NOT NULL,
          opType      TEXT    NOT NULL,   -- 'testing_start' | 'testing_stop'
          status      TEXT    NOT NULL DEFAULT 'pending',
                                          -- 'pending' | 'running' | 'completed' | 'error'
          startedAt   INTEGER NOT NULL,   -- ms epoch
          completedAt INTEGER,
          expectedTestingEnabled INTEGER NOT NULL DEFAULT 0
                                          -- 1 = expect enabled after op, 0 = expect disabled
        );
        CREATE INDEX IF NOT EXISTS idx_range_ops_lookup
          ON range_ops(rangeId, username, status, startedAt);
      `)
    },

    // v4 — Pending allow/deny tracking for testing-mode domains & IPs.
    // Replaces browser sessionStorage so state persists across logouts,
    // different browsers, and container restarts.
    (db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS pending_allow_ops (
          id        INTEGER PRIMARY KEY AUTOINCREMENT,
          rangeId   TEXT    NOT NULL,
          username  TEXT    NOT NULL,
          entry     TEXT    NOT NULL,
          opType    TEXT    NOT NULL,
          createdAt INTEGER NOT NULL,
          UNIQUE(rangeId, username, entry, opType)
        );
        CREATE INDEX IF NOT EXISTS idx_pending_allow_lookup
          ON pending_allow_ops(rangeId, username);
      `)
    },

    // v5 — Range ownership overrides: admin-confirmed assignments that survive
    // container restarts even when Ludus API doesn't surface userID in responses.
    (db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS range_ownership (
          rangeID     TEXT    NOT NULL PRIMARY KEY,
          userID      TEXT    NOT NULL,
          assignedBy  TEXT    NOT NULL DEFAULT 'admin',
          assignedAt  INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_range_ownership_user
          ON range_ownership(userID);
      `)
    },

    // v6 — Local GOAD instance→range mapping.
    // Written by set-range whenever a new GOAD instance is created so that the
    // instances API can reliably return ludusRangeId without relying solely on
    // the SSH-written .goad_range_id file (which requires root SSH credentials).
    (db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS goad_instance_ranges (
          instance_id TEXT    NOT NULL PRIMARY KEY,
          range_id    TEXT    NOT NULL,
          updated_at  INTEGER NOT NULL
        );
      `)
    },

    // v7 — Local audit log for Ludus VM destroys and GOAD extension removals (Ludus UX / LUX).
    (db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS vm_operation_log (
          id              TEXT    PRIMARY KEY,
          ts              INTEGER NOT NULL,
          username        TEXT    NOT NULL,
          kind            TEXT    NOT NULL,
          range_id        TEXT,
          instance_id     TEXT,
          vm_id           INTEGER,
          vm_name         TEXT,
          extension_name  TEXT,
          status          TEXT    NOT NULL,
          detail          TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_vm_op_ts ON vm_operation_log(ts DESC);
        CREATE INDEX IF NOT EXISTS idx_vm_op_range ON vm_operation_log(range_id);
        CREATE INDEX IF NOT EXISTS idx_vm_op_instance ON vm_operation_log(instance_id);
      `)
    },

    // v8 — Deploy-queue phase tracking on GOAD tasks.
    // Replaces sessionStorage so deploy state is visible to all browsers and
    // impersonation sessions (same precedent as v4 pending_allow_ops).
    // phase: NULL = idle, "network-deploy" = post-GOAD firewall redeploy running
    // has_network_rules: 1 = this task involved custom firewall rules
    (db) => {
      db.exec(`
        ALTER TABLE goad_tasks ADD COLUMN phase TEXT;
        ALTER TABLE goad_tasks ADD COLUMN has_network_rules INTEGER NOT NULL DEFAULT 0;
      `)
    },

    // v9 — Durable LUX markers for Ludus range log history (testing toggle + deploy tags).
    (db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS lux_range_testing_events (
          id            TEXT    PRIMARY KEY,
          range_id      TEXT    NOT NULL,
          username      TEXT    NOT NULL,
          op_type       TEXT    NOT NULL,
          range_op_id   TEXT,
          requested_at  INTEGER NOT NULL,
          completed_at  INTEGER NOT NULL,
          success       INTEGER NOT NULL DEFAULT 0,
          ludus_log_id  TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_lux_testing_range_user
          ON lux_range_testing_events(range_id, username, completed_at DESC);
        CREATE INDEX IF NOT EXISTS idx_lux_testing_ludus_id
          ON lux_range_testing_events(ludus_log_id);

        CREATE TABLE IF NOT EXISTS lux_range_deploy_tag_runs (
          id            TEXT    PRIMARY KEY,
          range_id      TEXT    NOT NULL,
          username      TEXT    NOT NULL,
          tags_csv      TEXT    NOT NULL,
          requested_at  INTEGER NOT NULL,
          ludus_log_id  TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_lux_deploy_tags_range_user
          ON lux_range_deploy_tag_runs(range_id, username, requested_at DESC);
        CREATE INDEX IF NOT EXISTS idx_lux_deploy_tags_ludus_id
          ON lux_range_deploy_tag_runs(ludus_log_id);
      `)
    },

    // v10 — Optional detail on testing events (allowlist domain/IP add/remove).
    (db) => {
      const cols = db.prepare("PRAGMA table_info(lux_range_testing_events)").all() as { name: string }[]
      if (!cols.some((c) => c.name === "detail")) {
        db.exec(`ALTER TABLE lux_range_testing_events ADD COLUMN detail TEXT`)
      }
    },

    // v11 — Durable deploy handoff state.
    //
    // Two changes:
    //   a) goad_tasks.ludus_api_key — persists the user's Ludus API key so the
    //      server-side pending-network workflow can make Ludus calls after a
    //      container restart (previously in-memory only, lost on restart).
    //      Stored in the same local SQLite DB that already holds task metadata;
    //      security boundary is equivalent to the DATA_DIR volume mount.
    //
    //   b) deploy_handoffs — captures wizard intent (rangeId, instanceId, pending
    //      network rules) before the GOAD execute call so the server can complete
    //      post-deploy linkage even if the user navigates away during deployment.
    //      Each handoff is linked to a task after execute returns the taskId.
    (db) => {
      const taskCols = db.prepare("PRAGMA table_info(goad_tasks)").all() as { name: string }[]
      if (!taskCols.some((c) => c.name === "ludus_api_key")) {
        db.exec(`ALTER TABLE goad_tasks ADD COLUMN ludus_api_key TEXT`)
      }
      db.exec(`
        CREATE TABLE IF NOT EXISTS deploy_handoffs (
          id                  TEXT    PRIMARY KEY,
          task_id             TEXT,
          instance_id         TEXT,
          range_id            TEXT    NOT NULL,
          username            TEXT    NOT NULL,
          network_rules_json  TEXT,
          created_at          INTEGER NOT NULL,
          linked_at           INTEGER
        );
        CREATE INDEX IF NOT EXISTS idx_deploy_handoffs_task
          ON deploy_handoffs(task_id);
        CREATE INDEX IF NOT EXISTS idx_deploy_handoffs_instance
          ON deploy_handoffs(instance_id);
      `)
    },

    // v12 — Application + auth event log (admin viewer at /admin/app-logs).
    (db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS lux_app_logs (
          id        TEXT    NOT NULL PRIMARY KEY,
          ts        INTEGER NOT NULL,
          category  TEXT    NOT NULL,
          level     TEXT    NOT NULL DEFAULT 'info',
          event     TEXT    NOT NULL,
          outcome   TEXT,
          username  TEXT,
          ip        TEXT,
          detail    TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_lux_app_logs_ts ON lux_app_logs(ts DESC);
        CREATE INDEX IF NOT EXISTS idx_lux_app_logs_category ON lux_app_logs(category, ts DESC);
      `)
    },

    // v13 — Persist testing-op ansible log markers across container restarts.
    (db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS range_ops (
          id          TEXT    PRIMARY KEY,
          rangeId     TEXT    NOT NULL,
          username    TEXT    NOT NULL,
          opType      TEXT    NOT NULL,
          status      TEXT    NOT NULL DEFAULT 'pending',
          startedAt   INTEGER NOT NULL,
          completedAt INTEGER,
          expectedTestingEnabled INTEGER NOT NULL DEFAULT 0
        );
      `)
      const cols = db.prepare("PRAGMA table_info(range_ops)").all() as { name: string }[]
      if (!cols.some((c) => c.name === "logMarkerJson")) {
        db.exec(`ALTER TABLE range_ops ADD COLUMN logMarkerJson TEXT`)
      }
    },

    // v14 — Encrypt goad_tasks.ludus_api_key at rest (plaintext → enc:v1:).
    (db) => {
      const rows = db
        .prepare(
          `SELECT id, ludus_api_key FROM goad_tasks
           WHERE ludus_api_key IS NOT NULL AND ludus_api_key != ''`,
        )
        .all() as { id: string; ludus_api_key: string }[]
      const update = db.prepare(`UPDATE goad_tasks SET ludus_api_key = ? WHERE id = ?`)
      for (const row of rows) {
        if (isGoadTaskSecretEncrypted(row.ludus_api_key)) continue
        const enc = encryptGoadTaskSecret(row.ludus_api_key)
        if (enc) update.run(enc, row.id)
      }
    },

    // v15 — Server-side session credential vault (secrets out of cookie).
    (db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS lux_session_credentials (
          session_id   TEXT    PRIMARY KEY,
          username     TEXT    NOT NULL,
          payload_enc  TEXT    NOT NULL,
          expires_at   INTEGER NOT NULL,
          created_at   INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_lux_session_credentials_expires
          ON lux_session_credentials(expires_at);
      `)
    },

    // v16 — Short-lived login step-2 tokens (SSH password not re-sent from browser).
    (db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS lux_login_continuations (
          token         TEXT    PRIMARY KEY,
          username      TEXT    NOT NULL,
          password_enc  TEXT    NOT NULL,
          expires_at    INTEGER NOT NULL,
          created_at    INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_lux_login_continuations_expires
          ON lux_login_continuations(expires_at);
      `)
    },

    // v17 — Last successful source-install versions (Ludus often omits installed versions).
    (db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS source_content_pins (
          source_id    TEXT NOT NULL,
          kind         TEXT NOT NULL,
          name         TEXT NOT NULL,
          version      TEXT NOT NULL,
          catalog_ref  TEXT,
          updated_at   INTEGER NOT NULL,
          PRIMARY KEY (source_id, kind, name)
        );
        CREATE INDEX IF NOT EXISTS idx_source_content_pins_source
          ON source_content_pins(source_id);
      `)
    },

    // v18 — Admin-published sources are listed for every user (Ludus source list is per-user).
    (db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS source_publication (
          source_id   TEXT    PRIMARY KEY,
          published   INTEGER NOT NULL,
          updated_at  INTEGER NOT NULL
        );
      `)
    },

    // v19 — Per-line deploy log clocks recorded while ansible.log is growing.
    (db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS deploy_log_clock (
          range_id     TEXT    NOT NULL,
          generation   TEXT    NOT NULL,
          entries_json TEXT    NOT NULL,
          updated_at   INTEGER NOT NULL,
          PRIMARY KEY (range_id, generation)
        );
        CREATE INDEX IF NOT EXISTS idx_deploy_log_clock_updated
          ON deploy_log_clock(updated_at);
      `)
    },

    // v20 — Range Builder canvas positions. Not part of range-config.yml.
    (db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS range_builder_layouts (
          range_id    TEXT    NOT NULL,
          username    TEXT    NOT NULL,
          layout      TEXT    NOT NULL,
          updated_at  INTEGER NOT NULL,
          PRIMARY KEY (range_id, username)
        );
      `)
    },

    // v21 — Hot Clone: warm sources, durable jobs, and the clones that depend on a source.
    (db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS hotclone_sources (
          id                 TEXT    PRIMARY KEY,
          kind               TEXT    NOT NULL CHECK (kind IN ('blueprint','goad')),
          blueprint_id       TEXT,
          goad_lab           TEXT,
          goad_extensions    TEXT    NOT NULL DEFAULT '[]',
          match_key          TEXT    NOT NULL,
          label              TEXT    NOT NULL,
          range_id           TEXT    NOT NULL UNIQUE,
          range_number       INTEGER,
          goad_instance_id   TEXT,
          owner_username     TEXT    NOT NULL,
          owner_user_id      TEXT,
          status             TEXT    NOT NULL DEFAULT 'deploying'
                             CHECK (status IN ('deploying','verifying','ready','stopped','degraded','error','deleting')),
          status_detail      TEXT,
          published          INTEGER NOT NULL DEFAULT 0,
          retired_at         INTEGER,
          replaces_source_id TEXT,
          generation         INTEGER NOT NULL DEFAULT 1,
          config_yaml        TEXT,
          content_hash       TEXT,
          facts_json         TEXT,
          dns_plan_json      TEXT,
          compat_json        TEXT,
          vm_count           INTEGER NOT NULL DEFAULT 0,
          ram_mb             INTEGER NOT NULL DEFAULT 0,
          plugin_version     TEXT,
          clone_count        INTEGER NOT NULL DEFAULT 0,
          created_at         INTEGER NOT NULL,
          updated_at         INTEGER NOT NULL,
          ready_at           INTEGER,
          last_checked_at    INTEGER,
          last_cloned_at     INTEGER
        );
        CREATE INDEX IF NOT EXISTS idx_hotclone_sources_match
          ON hotclone_sources(match_key, published, status);
        CREATE INDEX IF NOT EXISTS idx_hotclone_sources_status
          ON hotclone_sources(status);

        CREATE TABLE IF NOT EXISTS hotclone_jobs (
          id               TEXT    PRIMARY KEY,
          kind             TEXT    NOT NULL CHECK (kind IN ('source_create','source_delete','deploy')),
          source_id        TEXT    NOT NULL,
          status           TEXT    NOT NULL DEFAULT 'queued'
                           CHECK (status IN ('queued','running','succeeded','failed',
                                             'rolling_back','rolled_back','rollback_failed','cancelled')),
          step             TEXT,
          step_index       INTEGER NOT NULL DEFAULT 0,
          step_total       INTEGER NOT NULL DEFAULT 0,
          error            TEXT,
          error_code       TEXT,
          username         TEXT    NOT NULL,
          actor_username   TEXT    NOT NULL,
          target_range_id  TEXT,
          payload_json     TEXT    NOT NULL,
          state_json       TEXT    NOT NULL DEFAULT '{}',
          api_key_enc      TEXT,
          cancel_requested INTEGER NOT NULL DEFAULT 0,
          line_count       INTEGER NOT NULL DEFAULT 0,
          created_at       INTEGER NOT NULL,
          started_at       INTEGER,
          ended_at         INTEGER,
          updated_at       INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_hotclone_jobs_source
          ON hotclone_jobs(source_id, created_at DESC);
        CREATE INDEX IF NOT EXISTS idx_hotclone_jobs_user
          ON hotclone_jobs(username, created_at DESC);
        CREATE INDEX IF NOT EXISTS idx_hotclone_jobs_status
          ON hotclone_jobs(status);
        CREATE UNIQUE INDEX IF NOT EXISTS idx_hotclone_jobs_active_target
          ON hotclone_jobs(target_range_id)
          WHERE target_range_id IS NOT NULL
            AND status IN ('queued','running','rolling_back');

        CREATE TABLE IF NOT EXISTS hotclone_clones (
          id                  TEXT    PRIMARY KEY,
          source_id           TEXT    NOT NULL,
          job_id              TEXT    NOT NULL,
          target_range_id     TEXT    NOT NULL UNIQUE,
          target_range_number INTEGER,
          target_vmids        TEXT    NOT NULL,
          owner_username      TEXT    NOT NULL,
          goad_instance_id    TEXT,
          created_at          INTEGER NOT NULL,
          released_at         INTEGER
        );
        CREATE INDEX IF NOT EXISTS idx_hotclone_clones_source
          ON hotclone_clones(source_id, released_at);
      `)
    },

    // v22 — Hot Clone: allow `source_convert` jobs in `hotclone_jobs`.
    (db) => {
      db.exec(`
        CREATE TABLE hotclone_jobs_v22 (
          id               TEXT    PRIMARY KEY,
          kind             TEXT    NOT NULL CHECK (kind IN ('source_create','source_convert','source_delete','deploy')),
          source_id        TEXT    NOT NULL,
          status           TEXT    NOT NULL DEFAULT 'queued'
                           CHECK (status IN ('queued','running','succeeded','failed',
                                             'rolling_back','rolled_back','rollback_failed','cancelled')),
          step             TEXT,
          step_index       INTEGER NOT NULL DEFAULT 0,
          step_total       INTEGER NOT NULL DEFAULT 0,
          error            TEXT,
          error_code       TEXT,
          username         TEXT    NOT NULL,
          actor_username   TEXT    NOT NULL,
          target_range_id  TEXT,
          payload_json     TEXT    NOT NULL,
          state_json       TEXT    NOT NULL DEFAULT '{}',
          api_key_enc      TEXT,
          cancel_requested INTEGER NOT NULL DEFAULT 0,
          line_count       INTEGER NOT NULL DEFAULT 0,
          created_at       INTEGER NOT NULL,
          started_at       INTEGER,
          ended_at         INTEGER,
          updated_at       INTEGER NOT NULL
        );
        INSERT INTO hotclone_jobs_v22 SELECT * FROM hotclone_jobs;
        DROP TABLE hotclone_jobs;
        ALTER TABLE hotclone_jobs_v22 RENAME TO hotclone_jobs;
        CREATE INDEX IF NOT EXISTS idx_hotclone_jobs_source
          ON hotclone_jobs(source_id, created_at DESC);
        CREATE INDEX IF NOT EXISTS idx_hotclone_jobs_user
          ON hotclone_jobs(username, created_at DESC);
        CREATE INDEX IF NOT EXISTS idx_hotclone_jobs_status
          ON hotclone_jobs(status);
        CREATE UNIQUE INDEX IF NOT EXISTS idx_hotclone_jobs_active_target
          ON hotclone_jobs(target_range_id)
          WHERE target_range_id IS NOT NULL
            AND status IN ('queued','running','rolling_back');
      `)
    },

    // v23 — Hot Clone: keep the admin key that may assign a new HC* range.
    (db) => {
      db.exec(`ALTER TABLE hotclone_jobs ADD COLUMN assign_api_key_enc TEXT`)
    },

    // v24 — Hot Clone: proof of which job created a source's range. Written once; outlives the job row.
    (db) => {
      db.exec(`ALTER TABLE hotclone_sources ADD COLUMN creation_json TEXT`)
    },

    // v25 — Hot Clone: sources found on the server. LUX never changes their VMs on its own.
    (db) => {
      db.exec(`ALTER TABLE hotclone_sources ADD COLUMN imported INTEGER NOT NULL DEFAULT 0`)
    },

    // v26 — Cyber training exercise: multi-team slots, versioned YAML scenarios,
    // per-slot Caldera, out-of-band check runs and scoring, session clock,
    // white-cell injects, gateway inbox, and separated blue candidate alerts.
    (db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS exercise_scenarios (
          id           TEXT    PRIMARY KEY,
          slug         TEXT    NOT NULL,
          name         TEXT    NOT NULL,
          version      INTEGER NOT NULL DEFAULT 1,
          status       TEXT    NOT NULL DEFAULT 'draft',
          description  TEXT    NOT NULL DEFAULT '',
          yaml_content TEXT    NOT NULL,
          created_by   TEXT    NOT NULL,
          reviewed_by  TEXT,
          reviewed_at  INTEGER,
          created_at   INTEGER NOT NULL,
          updated_at   INTEGER NOT NULL,
          UNIQUE(slug, version)
        );
        CREATE INDEX IF NOT EXISTS idx_exercise_scenarios_slug
          ON exercise_scenarios(slug, version DESC);

        CREATE TABLE IF NOT EXISTS exercises (
          id               TEXT    PRIMARY KEY,
          name             TEXT    NOT NULL,
          description      TEXT    NOT NULL DEFAULT '',
          range_id         TEXT,
          status           TEXT    NOT NULL DEFAULT 'draft',
          scenario_id      TEXT,
          starting_score   INTEGER NOT NULL DEFAULT 100,
          check_interval_s INTEGER NOT NULL DEFAULT 60,
          clock_running    INTEGER NOT NULL DEFAULT 0,
          clock_started_at INTEGER,
          clock_elapsed_ms INTEGER NOT NULL DEFAULT 0,
          created_by       TEXT    NOT NULL,
          created_at       INTEGER NOT NULL,
          updated_at       INTEGER NOT NULL,
          FOREIGN KEY (scenario_id) REFERENCES exercise_scenarios(id) ON DELETE SET NULL
        );

        CREATE TABLE IF NOT EXISTS exercise_slots (
          id                    TEXT    PRIMARY KEY,
          exercise_id           TEXT    NOT NULL,
          name                  TEXT    NOT NULL,
          range_id              TEXT    NOT NULL UNIQUE,
          range_number          INTEGER,
          blueprint_id          TEXT    NOT NULL DEFAULT 'ryokubaka-ludus-source-meow/training-range',
          clean_snapshot_name   TEXT    NOT NULL DEFAULT 'exercise_clean_snapshot',
          caldera_url           TEXT,
          caldera_api_key_enc   TEXT,
          caldera_transport     TEXT    NOT NULL DEFAULT 'direct',
          caldera_vm_proxmox_id INTEGER,
          status                TEXT    NOT NULL DEFAULT 'ready',
          last_error            TEXT,
          created_at            INTEGER NOT NULL,
          updated_at            INTEGER NOT NULL,
          UNIQUE(exercise_id, name),
          FOREIGN KEY (exercise_id) REFERENCES exercises(id) ON DELETE CASCADE
        );
        CREATE INDEX IF NOT EXISTS idx_exercise_slots_exercise
          ON exercise_slots(exercise_id);

        CREATE TABLE IF NOT EXISTS exercise_members (
          exercise_id TEXT NOT NULL,
          username    TEXT NOT NULL,
          cell        TEXT NOT NULL,
          slot_id     TEXT,
          PRIMARY KEY (exercise_id, username),
          FOREIGN KEY (exercise_id) REFERENCES exercises(id) ON DELETE CASCADE,
          FOREIGN KEY (slot_id) REFERENCES exercise_slots(id) ON DELETE SET NULL
        );
        CREATE INDEX IF NOT EXISTS idx_exercise_members_user
          ON exercise_members(username);
        CREATE INDEX IF NOT EXISTS idx_exercise_members_slot
          ON exercise_members(slot_id);

        CREATE TABLE IF NOT EXISTS exercise_vms (
          exercise_id TEXT    NOT NULL,
          slot_id     TEXT    NOT NULL,
          range_id    TEXT    NOT NULL,
          proxmox_id  INTEGER NOT NULL UNIQUE,
          ludus_id    INTEGER,
          name        TEXT    NOT NULL,
          ip          TEXT,
          vlan        INTEGER,
          os          TEXT    NOT NULL DEFAULT 'unknown',
          zone        TEXT    NOT NULL DEFAULT 'it',
          role_tag    TEXT,
          cell        TEXT    NOT NULL,
          PRIMARY KEY (slot_id, proxmox_id),
          FOREIGN KEY (exercise_id) REFERENCES exercises(id) ON DELETE CASCADE,
          FOREIGN KEY (slot_id) REFERENCES exercise_slots(id) ON DELETE CASCADE
        );
        CREATE UNIQUE INDEX IF NOT EXISTS idx_exercise_vms_proxmox
          ON exercise_vms(proxmox_id);
        CREATE INDEX IF NOT EXISTS idx_exercise_vms_range_name
          ON exercise_vms(range_id, name);
        CREATE INDEX IF NOT EXISTS idx_exercise_vms_exercise
          ON exercise_vms(exercise_id);

        CREATE TABLE IF NOT EXISTS exercise_effects (
          id                   TEXT    PRIMARY KEY,
          exercise_id          TEXT    NOT NULL,
          slot_id              TEXT,
          catalog_id           TEXT    NOT NULL,
          label                TEXT    NOT NULL,
          mitre_tactic         TEXT,
          mitre_technique      TEXT,
          target_proxmox_id    INTEGER,
          params_json          TEXT,
          check_spec_json      TEXT,
          caldera_operation_id TEXT,
          caldera_link_id      TEXT,
          caldera_adversary_id TEXT,
          caldera_ability_id   TEXT,
          caldera_agent_paw    TEXT,
          points_penalty       INTEGER NOT NULL DEFAULT 10,
          points_recovery      INTEGER NOT NULL DEFAULT 5,
          chosen_by            TEXT    NOT NULL,
          chosen_at            INTEGER NOT NULL,
          status               TEXT    NOT NULL,
          decided_by           TEXT,
          decided_at           INTEGER,
          sent_at              INTEGER,
          error_message        TEXT,
          FOREIGN KEY (exercise_id) REFERENCES exercises(id) ON DELETE CASCADE,
          FOREIGN KEY (slot_id) REFERENCES exercise_slots(id) ON DELETE CASCADE
        );
        CREATE INDEX IF NOT EXISTS idx_exercise_effects_exercise
          ON exercise_effects(exercise_id, chosen_at DESC);
        CREATE INDEX IF NOT EXISTS idx_exercise_effects_slot
          ON exercise_effects(slot_id, chosen_at DESC);

        CREATE TABLE IF NOT EXISTS exercise_grades (
          id                 TEXT    PRIMARY KEY,
          exercise_id        TEXT    NOT NULL,
          slot_id            TEXT,
          effect_id          TEXT    NOT NULL UNIQUE,
          status             TEXT    NOT NULL,
          first_in_effect_at INTEGER,
          blocked_at         INTEGER,
          last_checked_at    INTEGER,
          last_check_source  TEXT    NOT NULL DEFAULT 'manual',
          last_output        TEXT,
          recorded_by        TEXT    NOT NULL,
          recorded_at        INTEGER NOT NULL,
          note               TEXT,
          FOREIGN KEY (exercise_id) REFERENCES exercises(id) ON DELETE CASCADE,
          FOREIGN KEY (slot_id) REFERENCES exercise_slots(id) ON DELETE CASCADE,
          FOREIGN KEY (effect_id) REFERENCES exercise_effects(id) ON DELETE CASCADE
        );
        CREATE INDEX IF NOT EXISTS idx_exercise_grades_slot
          ON exercise_grades(slot_id);

        CREATE TABLE IF NOT EXISTS exercise_check_runs (
          id                TEXT    PRIMARY KEY,
          exercise_id       TEXT    NOT NULL,
          slot_id           TEXT    NOT NULL,
          effect_id         TEXT    NOT NULL,
          target_proxmox_id INTEGER,
          checked_at        INTEGER NOT NULL,
          status            TEXT    NOT NULL,
          exit_code         INTEGER,
          output_snippet    TEXT,
          duration_ms       INTEGER NOT NULL DEFAULT 0,
          source            TEXT    NOT NULL DEFAULT 'auto',
          FOREIGN KEY (exercise_id) REFERENCES exercises(id) ON DELETE CASCADE,
          FOREIGN KEY (slot_id) REFERENCES exercise_slots(id) ON DELETE CASCADE,
          FOREIGN KEY (effect_id) REFERENCES exercise_effects(id) ON DELETE CASCADE
        );
        CREATE INDEX IF NOT EXISTS idx_exercise_check_runs_effect
          ON exercise_check_runs(effect_id, checked_at DESC);
        CREATE INDEX IF NOT EXISTS idx_exercise_check_runs_exercise
          ON exercise_check_runs(exercise_id, checked_at DESC);

        CREATE TABLE IF NOT EXISTS exercise_injects (
          id              TEXT    PRIMARY KEY,
          exercise_id     TEXT    NOT NULL,
          slot_id         TEXT,
          title           TEXT    NOT NULL,
          body            TEXT    NOT NULL,
          audience        TEXT    NOT NULL DEFAULT 'blue',
          offset_minutes  INTEGER,
          status          TEXT    NOT NULL DEFAULT 'scheduled',
          delivered_at    INTEGER,
          delivered_by    TEXT,
          acknowledged_by TEXT,
          acknowledged_at INTEGER,
          created_by      TEXT    NOT NULL,
          created_at      INTEGER NOT NULL,
          FOREIGN KEY (exercise_id) REFERENCES exercises(id) ON DELETE CASCADE,
          FOREIGN KEY (slot_id) REFERENCES exercise_slots(id) ON DELETE CASCADE
        );
        CREATE INDEX IF NOT EXISTS idx_exercise_injects_exercise
          ON exercise_injects(exercise_id, created_at DESC);

        CREATE TABLE IF NOT EXISTS exercise_gateways (
          id                     TEXT    PRIMARY KEY,
          name                   TEXT    NOT NULL UNIQUE,
          token_hash             TEXT    NOT NULL UNIQUE,
          status                 TEXT    NOT NULL DEFAULT 'active',
          max_proposals_per_hour INTEGER NOT NULL DEFAULT 30,
          max_payload_bytes      INTEGER NOT NULL DEFAULT 262144,
          allowed_kinds          TEXT    NOT NULL DEFAULT 'scenario,inject,ability',
          last_seen_at           INTEGER,
          created_by             TEXT    NOT NULL,
          created_at             INTEGER NOT NULL,
          unplugged_at           INTEGER,
          unplugged_by           TEXT
        );
        CREATE TABLE IF NOT EXISTS exercise_gateway_work (
          id           TEXT    PRIMARY KEY,
          gateway_id   TEXT    NOT NULL,
          exercise_id  TEXT,
          kind         TEXT    NOT NULL,
          title        TEXT    NOT NULL,
          payload_json TEXT    NOT NULL DEFAULT '{}',
          status       TEXT    NOT NULL DEFAULT 'queued',
          created_by   TEXT    NOT NULL,
          created_at   INTEGER NOT NULL,
          pulled_at    INTEGER,
          completed_at INTEGER,
          FOREIGN KEY (gateway_id) REFERENCES exercise_gateways(id) ON DELETE CASCADE,
          FOREIGN KEY (exercise_id) REFERENCES exercises(id) ON DELETE SET NULL
        );
        CREATE INDEX IF NOT EXISTS idx_exercise_gateway_work_gw
          ON exercise_gateway_work(gateway_id, status, created_at ASC);
        CREATE TABLE IF NOT EXISTS exercise_gateway_proposals (
          id            TEXT    PRIMARY KEY,
          gateway_id    TEXT    NOT NULL,
          exercise_id   TEXT,
          kind          TEXT    NOT NULL,
          title         TEXT    NOT NULL,
          summary       TEXT    NOT NULL DEFAULT '',
          payload_text  TEXT    NOT NULL,
          status        TEXT    NOT NULL DEFAULT 'pending',
          submitted_at  INTEGER NOT NULL,
          decided_by    TEXT,
          decided_at    INTEGER,
          decision_note TEXT,
          FOREIGN KEY (gateway_id) REFERENCES exercise_gateways(id) ON DELETE CASCADE,
          FOREIGN KEY (exercise_id) REFERENCES exercises(id) ON DELETE SET NULL
        );
        CREATE INDEX IF NOT EXISTS idx_exercise_gateway_proposals_status
          ON exercise_gateway_proposals(status, submitted_at DESC);

        CREATE TABLE IF NOT EXISTS exercise_candidate_alerts (
          id           TEXT    PRIMARY KEY,
          exercise_id  TEXT    NOT NULL,
          slot_id      TEXT    NOT NULL,
          source       TEXT    NOT NULL,
          severity     TEXT    NOT NULL DEFAULT 'medium',
          title        TEXT    NOT NULL,
          host         TEXT,
          details_json TEXT,
          observed_at  INTEGER NOT NULL,
          created_at   INTEGER NOT NULL,
          FOREIGN KEY (exercise_id) REFERENCES exercises(id) ON DELETE CASCADE,
          FOREIGN KEY (slot_id) REFERENCES exercise_slots(id) ON DELETE CASCADE
        );
        CREATE INDEX IF NOT EXISTS idx_exercise_candidate_alerts_slot
          ON exercise_candidate_alerts(slot_id, observed_at DESC);
      `)
    },

    // v27 — Exercise slots: optional Hot Clone source + active Hot Clone job tracking.
    (db) => {
      const cols = db.prepare("PRAGMA table_info(exercise_slots)").all() as Array<{ name: string }>
      if (!cols.some((c) => c.name === "hotclone_source_id")) {
        db.exec(`ALTER TABLE exercise_slots ADD COLUMN hotclone_source_id TEXT`)
      }
      if (!cols.some((c) => c.name === "hotclone_job_id")) {
        db.exec(`ALTER TABLE exercise_slots ADD COLUMN hotclone_job_id TEXT`)
      }
    },

    // v28 — Exercise-level shared Control Range Caldera + effect sent_by / killed_by / killed_at audit fields.
    (db) => {
      const exCols = db.prepare("PRAGMA table_info(exercises)").all() as Array<{ name: string }>
      if (!exCols.some((c) => c.name === "control_range_id")) {
        db.exec(`ALTER TABLE exercises ADD COLUMN control_range_id TEXT`)
      }
      if (!exCols.some((c) => c.name === "control_caldera_url")) {
        db.exec(`ALTER TABLE exercises ADD COLUMN control_caldera_url TEXT`)
      }
      if (!exCols.some((c) => c.name === "control_caldera_api_key_enc")) {
        db.exec(`ALTER TABLE exercises ADD COLUMN control_caldera_api_key_enc TEXT`)
      }
      if (!exCols.some((c) => c.name === "control_caldera_transport")) {
        db.exec(`ALTER TABLE exercises ADD COLUMN control_caldera_transport TEXT NOT NULL DEFAULT 'guest_agent'`)
      }
      if (!exCols.some((c) => c.name === "control_caldera_vm_proxmox_id")) {
        db.exec(`ALTER TABLE exercises ADD COLUMN control_caldera_vm_proxmox_id INTEGER`)
      }

      const fxCols = db.prepare("PRAGMA table_info(exercise_effects)").all() as Array<{ name: string }>
      if (!fxCols.some((c) => c.name === "sent_by")) {
        db.exec(`ALTER TABLE exercise_effects ADD COLUMN sent_by TEXT`)
      }
      if (!fxCols.some((c) => c.name === "killed_by")) {
        db.exec(`ALTER TABLE exercise_effects ADD COLUMN killed_by TEXT`)
      }
      if (!fxCols.some((c) => c.name === "killed_at")) {
        db.exec(`ALTER TABLE exercise_effects ADD COLUMN killed_at INTEGER`)
      }
    },

    // v29 — Blue off-limit actions / ROE violation review queue with penalties & playbook branching.
    (db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS exercise_roe_violations (
          id                      TEXT    PRIMARY KEY,
          exercise_id             TEXT    NOT NULL,
          slot_id                 TEXT,
          rule_id                 TEXT    NOT NULL,
          label                   TEXT    NOT NULL,
          severity                TEXT    NOT NULL DEFAULT 'high',
          source                  TEXT    NOT NULL DEFAULT 'manual',
          actor_username          TEXT,
          target_host             TEXT,
          details                 TEXT    NOT NULL DEFAULT '',
          points_penalty          INTEGER NOT NULL DEFAULT 15,
          status                  TEXT    NOT NULL DEFAULT 'pending_review',
          playbook_branch_id      TEXT,
          playbook_branch_applied INTEGER NOT NULL DEFAULT 0,
          branch_inject_id        TEXT,
          created_by              TEXT    NOT NULL,
          created_at              INTEGER NOT NULL,
          reviewed_by             TEXT,
          reviewed_at             INTEGER,
          review_note             TEXT,
          FOREIGN KEY (exercise_id) REFERENCES exercises(id) ON DELETE CASCADE,
          FOREIGN KEY (slot_id) REFERENCES exercise_slots(id) ON DELETE CASCADE
        );
        CREATE INDEX IF NOT EXISTS idx_exercise_roe_violations_exercise
          ON exercise_roe_violations(exercise_id, created_at DESC);
        CREATE INDEX IF NOT EXISTS idx_exercise_roe_violations_slot
          ON exercise_roe_violations(slot_id, status);
      `)
    },

    // v30 — Track Ludus testing mode (internet isolation) status per exercise slot.
    (db) => {
      const slotCols = db.prepare("PRAGMA table_info(exercise_slots)").all() as Array<{ name: string }>
      if (!slotCols.some((c) => c.name === "testing_enabled")) {
        db.exec(`ALTER TABLE exercise_slots ADD COLUMN testing_enabled INTEGER NOT NULL DEFAULT 0`)
      }
      if (!slotCols.some((c) => c.name === "testing_checked_at")) {
        db.exec(`ALTER TABLE exercise_slots ADD COLUMN testing_checked_at INTEGER`)
      }
    },

    // v31 — Red operations mode ('caldera' | 'manual') per exercise.
    (db) => {
      const exCols = db.prepare("PRAGMA table_info(exercises)").all() as Array<{ name: string }>
      if (!exCols.some((c) => c.name === "red_ops_mode")) {
        db.exec(`ALTER TABLE exercises ADD COLUMN red_ops_mode TEXT NOT NULL DEFAULT 'caldera'`)
      }
    },

    // v32 — Follow deleted ranges: a VM that left Ludus keeps its row (for reports) but is
    // marked removed, and a slot remembers when its clean snapshot was taken.
    (db) => {
      const vmCols = db.prepare("PRAGMA table_info(exercise_vms)").all() as Array<{ name: string }>
      if (!vmCols.some((c) => c.name === "removed_at")) {
        db.exec(`ALTER TABLE exercise_vms ADD COLUMN removed_at INTEGER`)
      }
      if (!vmCols.some((c) => c.name === "removed_reason")) {
        db.exec(`ALTER TABLE exercise_vms ADD COLUMN removed_reason TEXT`)
      }
      const slotCols = db.prepare("PRAGMA table_info(exercise_slots)").all() as Array<{ name: string }>
      if (!slotCols.some((c) => c.name === "clean_snapshot_at")) {
        db.exec(`ALTER TABLE exercise_slots ADD COLUMN clean_snapshot_at INTEGER`)
      }
    },
    // v33 — Grades are listed per exercise on every view
    (db) => {
      db.exec(`CREATE INDEX IF NOT EXISTS idx_exercise_grades_exercise ON exercise_grades(exercise_id)`)
    },
    // v34 — Confirmed grading, sticky overrides, per-team acknowledgements, clock pauses,
    // stable member identity, queued deploys, and bound Caldera actions.
    (db) => {
      const add = (table: string, column: string, type: string) => {
        const cols = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>
        if (!cols.some((c) => c.name === column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`)
      }
      add("exercises", "access_policy", "TEXT NOT NULL DEFAULT 'always'")
      add("exercise_effects", "caldera_command", "TEXT")
      add("exercise_effects", "caldera_host", "TEXT")
      add("exercise_effects", "caldera_facts_json", "TEXT")
      add("exercise_effects", "caldera_link_status", "INTEGER")
      add("exercise_effects", "decision_note", "TEXT")
      add("exercise_effects", "archived_at", "INTEGER")
      add("exercise_effects", "sending_at", "INTEGER")
      add("exercise_grades", "override", "INTEGER NOT NULL DEFAULT 0")
      add("exercise_grades", "last_error", "TEXT")
      add("exercise_injects", "from_scenario", "INTEGER NOT NULL DEFAULT 0")
      add("exercise_vms", "hostname", "TEXT")
      add("exercise_vms", "manual_mapping", "INTEGER NOT NULL DEFAULT 0")
      add("exercise_slots", "deploy_queued_at", "INTEGER")
      add("exercise_slots", "testing_attempts", "INTEGER NOT NULL DEFAULT 0")
      add("exercise_slots", "testing_retry_at", "INTEGER")
      db.exec(`
        UPDATE exercise_grades SET note = NULL WHERE note IN (
          'Recorded when the approved effect was sent.', 'Manual Red Cell objective logged as executed.',
          'Approved effect dispatched to Caldera.', 'Approved effect recorded as sent.');
        UPDATE exercise_injects SET from_scenario = 1
        WHERE created_at = (SELECT e.created_at FROM exercises e WHERE e.id = exercise_injects.exercise_id);
        CREATE TABLE IF NOT EXISTS exercise_inject_acks (
          inject_id       TEXT    NOT NULL,
          slot_id         TEXT    NOT NULL,
          acknowledged_by TEXT    NOT NULL,
          acknowledged_at INTEGER NOT NULL,
          PRIMARY KEY (inject_id, slot_id),
          FOREIGN KEY (inject_id) REFERENCES exercise_injects(id) ON DELETE CASCADE,
          FOREIGN KEY (slot_id) REFERENCES exercise_slots(id) ON DELETE CASCADE
        );
        INSERT OR IGNORE INTO exercise_inject_acks (inject_id, slot_id, acknowledged_by, acknowledged_at)
          SELECT i.id, m.slot_id, i.acknowledged_by, i.acknowledged_at
          FROM exercise_injects i
          JOIN exercise_members m ON m.exercise_id = i.exercise_id AND m.username = lower(i.acknowledged_by)
          WHERE i.slot_id IS NULL AND i.acknowledged_at IS NOT NULL AND m.cell = 'blue' AND m.slot_id IS NOT NULL;
        CREATE TABLE IF NOT EXISTS exercise_pauses (
          exercise_id TEXT    NOT NULL,
          paused_at   INTEGER NOT NULL,
          resumed_at  INTEGER,
          FOREIGN KEY (exercise_id) REFERENCES exercises(id) ON DELETE CASCADE
        );
        CREATE INDEX IF NOT EXISTS idx_exercise_pauses_exercise ON exercise_pauses(exercise_id, paused_at);
        CREATE TABLE IF NOT EXISTS exercise_identities (
          user_id      TEXT PRIMARY KEY,
          login        TEXT,
          display_name TEXT,
          updated_at   INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_exercise_identities_login ON exercise_identities(login);
        CREATE TABLE IF NOT EXISTS exercise_caldera_holds (
          exercise_id  TEXT NOT NULL,
          slot_id      TEXT NOT NULL,
          operation_id TEXT NOT NULL,
          link_id      TEXT NOT NULL DEFAULT '',
          kind         TEXT NOT NULL,
          PRIMARY KEY (slot_id, operation_id, link_id),
          FOREIGN KEY (exercise_id) REFERENCES exercises(id) ON DELETE CASCADE,
          FOREIGN KEY (slot_id) REFERENCES exercise_slots(id) ON DELETE CASCADE
        );
      `)
    },
    // v35 — Exercise holds, scheduled runs, effect history, and blue submissions.
    migrateExerciseFlow,
    // v36 — Exercise-only accounts, background jobs, and closed exercises.
    createExercisePlatformTables,
  ]

  for (let v = current; v < migrations.length; v++) {
    const run = db.transaction(() => {
      migrations[v](db)
      db.prepare("UPDATE schema_version SET version = ? WHERE id = 1").run(v + 1)
    })
    run()
    console.log(`[db] applied migration v${v + 1}`)
  }
}
