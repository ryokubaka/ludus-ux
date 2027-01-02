import type BetterSqlite3 from "better-sqlite3"

/** Tables for exercise-only accounts, background jobs, and closed exercises. */
export function createExercisePlatformTables(db: BetterSqlite3.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS exercise_accounts (
      id            TEXT    PRIMARY KEY,
      exercise_id   TEXT    NOT NULL,
      username      TEXT    NOT NULL UNIQUE,
      display_name  TEXT    NOT NULL,
      password_hash TEXT    NOT NULL,
      expires_at    INTEGER NOT NULL,
      disabled_at   INTEGER,
      failed_logins INTEGER NOT NULL DEFAULT 0,
      locked_until  INTEGER,
      last_login_at INTEGER,
      created_by    TEXT    NOT NULL,
      created_at    INTEGER NOT NULL,
      FOREIGN KEY (exercise_id) REFERENCES exercises(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_exercise_accounts_exercise ON exercise_accounts(exercise_id);
    CREATE TABLE IF NOT EXISTS exercise_account_sessions (
      token_hash TEXT    PRIMARY KEY,
      account_id TEXT    NOT NULL,
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      FOREIGN KEY (account_id) REFERENCES exercise_accounts(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_exercise_account_sessions_account ON exercise_account_sessions(account_id);
    CREATE TABLE IF NOT EXISTS exercise_jobs (
      id               TEXT    PRIMARY KEY,
      exercise_id      TEXT    NOT NULL,
      kind             TEXT    NOT NULL,
      title            TEXT    NOT NULL,
      status           TEXT    NOT NULL DEFAULT 'queued',
      payload_json     TEXT    NOT NULL DEFAULT '{}',
      steps_json       TEXT    NOT NULL DEFAULT '[]',
      result_json      TEXT,
      error            TEXT,
      api_key_enc      TEXT,
      cancel_requested INTEGER NOT NULL DEFAULT 0,
      created_by       TEXT    NOT NULL,
      created_at       INTEGER NOT NULL,
      started_at       INTEGER,
      ended_at         INTEGER,
      FOREIGN KEY (exercise_id) REFERENCES exercises(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_exercise_jobs_exercise ON exercise_jobs(exercise_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_exercise_jobs_status ON exercise_jobs(status);
    CREATE TABLE IF NOT EXISTS exercise_slot_plans (
      slot_id             TEXT    PRIMARY KEY,
      analyst_seats       INTEGER NOT NULL DEFAULT 1,
      deploy_started_at   INTEGER,
      post_clone_status   TEXT,
      post_clone_error    TEXT,
      post_clone_job_id   TEXT,
      FOREIGN KEY (slot_id) REFERENCES exercise_slots(id) ON DELETE CASCADE
    );
    CREATE TABLE IF NOT EXISTS exercise_manifests (
      blueprint_id TEXT    PRIMARY KEY,
      manifest_json TEXT,
      problem      TEXT,
      fetched_at   INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS exercise_closures (
      exercise_id         TEXT    PRIMARY KEY,
      archived_at         INTEGER NOT NULL,
      archived_by         TEXT    NOT NULL,
      disposition         TEXT    NOT NULL,
      report_json         TEXT    NOT NULL,
      report_html         TEXT    NOT NULL,
      report_markdown     TEXT    NOT NULL,
      debrief_json        TEXT    NOT NULL,
      debrief_note        TEXT    NOT NULL DEFAULT '',
      debrief_released_at INTEGER,
      next_exercise_id    TEXT,
      FOREIGN KEY (exercise_id) REFERENCES exercises(id) ON DELETE CASCADE
    );
  `)
}
