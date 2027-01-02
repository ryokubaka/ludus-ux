import type BetterSqlite3 from "better-sqlite3"

/** Tables for exercise flow: holds, pause notes, scheduled runs, effect history, and blue submissions. */
export function migrateExerciseFlow(db: BetterSqlite3.Database): void {
  const add = (table: string, column: string, type: string) => {
    const cols = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>
    if (!cols.some((c) => c.name === column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`)
  }
  add("exercises", "pause_reason", "TEXT")
  add("exercises", "pause_resume_at", "INTEGER")
  add("exercises", "red_frozen_at", "INTEGER")
  add("exercise_slots", "held_at", "INTEGER")
  add("exercise_slots", "hold_reason", "TEXT")
  add("exercise_pauses", "slot_id", "TEXT")
  add("exercise_effects", "scheduled_at_ms", "INTEGER")
  add("exercise_effects", "scheduled_by", "TEXT")
  add("exercise_effects", "wave_id", "TEXT")
  add("exercise_effects", "prevented", "INTEGER NOT NULL DEFAULT 0")
  add("exercise_effects", "detected_at", "INTEGER")
  db.exec(`
    CREATE TABLE IF NOT EXISTS exercise_effect_events (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      exercise_id TEXT NOT NULL REFERENCES exercises(id) ON DELETE CASCADE,
      effect_id   TEXT NOT NULL REFERENCES exercise_effects(id) ON DELETE CASCADE,
      kind        TEXT NOT NULL,
      actor       TEXT NOT NULL,
      note        TEXT,
      at          INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_exercise_effect_events_exercise ON exercise_effect_events(exercise_id, at);
    CREATE TABLE IF NOT EXISTS exercise_submissions (
      id           TEXT PRIMARY KEY,
      exercise_id  TEXT NOT NULL REFERENCES exercises(id) ON DELETE CASCADE,
      slot_id      TEXT NOT NULL REFERENCES exercise_slots(id) ON DELETE CASCADE,
      kind         TEXT NOT NULL,
      title        TEXT NOT NULL,
      body         TEXT NOT NULL,
      host         TEXT,
      submitted_by TEXT NOT NULL,
      submitted_at INTEGER NOT NULL,
      effect_id    TEXT REFERENCES exercise_effects(id) ON DELETE SET NULL,
      status       TEXT NOT NULL DEFAULT 'open',
      reply        TEXT,
      reviewed_by  TEXT,
      reviewed_at  INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_exercise_submissions_exercise ON exercise_submissions(exercise_id, submitted_at);
    CREATE TABLE IF NOT EXISTS exercise_rubric_scores (
      exercise_id TEXT NOT NULL REFERENCES exercises(id) ON DELETE CASCADE,
      slot_id     TEXT NOT NULL REFERENCES exercise_slots(id) ON DELETE CASCADE,
      criterion   TEXT NOT NULL,
      score       REAL NOT NULL,
      note        TEXT,
      scored_by   TEXT NOT NULL,
      scored_at   INTEGER NOT NULL,
      PRIMARY KEY (slot_id, criterion)
    );
  `)
}
