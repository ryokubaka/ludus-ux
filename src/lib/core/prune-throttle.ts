import type BetterSqlite3 from "better-sqlite3"

/**
 * Run a cleanup at most once per interval for each open database. Use only
 * where rows left a little longer are harmless.
 */
export function throttlePrune(intervalMs: number, prune: (db: BetterSqlite3.Database) => void) {
  const lastRun = new WeakMap<BetterSqlite3.Database, number>()
  return (db: BetterSqlite3.Database, now = Date.now()): void => {
    const last = lastRun.get(db)
    if (last !== undefined && now >= last && now - last < intervalMs) return
    prune(db)
    lastRun.set(db, now)
  }
}
