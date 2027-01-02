import "server-only"

import { getDb } from "@/lib/core/db"
import type { UserObject } from "@/lib/core/types"
import { normalizeExerciseUsername } from "@/lib/exercise/types"
import { ludusRequest } from "@/lib/ludus/ludus-client"
import { ludusCallerFromGetUser } from "@/lib/ludus/ludus-user-from-profile"

/**
 * Exercise members are stored by Ludus `userID`. People sign in with an SSH login and
 * impersonation carries a display name, so both are translated here.
 */

const LOOKUP_TTL_MS = 10 * 60_000
const RETRY_MS = 30_000
const lookups = new Map<string, { at: number; ttl: number; userId: Promise<string | null> }>()

type IdentityRow = { user_id: string; login: string | null; display_name: string | null }

export function resetExerciseIdentityCacheForTests(): void {
  lookups.clear()
}

/** Remember a Ludus user and move memberships stored under an older name onto the `userID`. */
export function rememberExerciseIdentity(user: Pick<UserObject, "userID" | "name" | "proxmoxUsername">, login?: string): string {
  const userId = normalizeExerciseUsername(user.userID)
  const sshLogin = normalizeExerciseUsername(user.proxmoxUsername || login) || null
  const displayName = (user.name || "").trim() || null
  const db = getDb()
  const known = db.prepare("SELECT user_id, login, display_name FROM exercise_identities WHERE user_id = ?").get(userId) as IdentityRow | undefined
  const nextLogin = sshLogin ?? known?.login ?? null
  if (!known || known.login !== nextLogin || known.display_name !== displayName) {
    db.prepare(
      `INSERT INTO exercise_identities (user_id, login, display_name, updated_at) VALUES (?, ?, ?, ?)
       ON CONFLICT(user_id) DO UPDATE SET login = excluded.login, display_name = excluded.display_name, updated_at = excluded.updated_at`,
    ).run(userId, nextLogin, displayName, Date.now())
  }
  for (const alias of new Set([nextLogin, normalizeExerciseUsername(login)])) {
    if (alias && alias !== userId) migrateAlias(alias, userId)
  }
  return userId
}

function migrateAlias(alias: string, userId: string): void {
  const db = getDb()
  if (!db.prepare("SELECT 1 FROM exercise_members WHERE username = ? LIMIT 1").get(alias)) return
  // An alias that is itself another user's ID belongs to that user.
  if (db.prepare("SELECT 1 FROM exercise_identities WHERE user_id = ?").get(alias)) return
  db.transaction(() => {
    db.prepare("UPDATE OR IGNORE exercise_members SET username = ? WHERE username = ?").run(userId, alias)
    db.prepare("DELETE FROM exercise_members WHERE username = ?").run(alias)
    db.prepare("UPDATE exercise_injects SET acknowledged_by = ? WHERE acknowledged_by = ?").run(userId, alias)
    db.prepare("UPDATE exercise_inject_acks SET acknowledged_by = ? WHERE acknowledged_by = ?").run(userId, alias)
  })()
}

/** The stored member name for what someone typed: a known SSH login becomes its `userID`. */
export function canonicalExerciseUsername(name: string): string {
  const clean = normalizeExerciseUsername(name)
  if (!clean) return clean
  const db = getDb()
  if (db.prepare("SELECT 1 FROM exercise_identities WHERE user_id = ?").get(clean)) return clean
  const rows = db.prepare("SELECT user_id FROM exercise_identities WHERE login = ? LIMIT 2").all(clean) as Array<{ user_id: string }>
  return rows.length === 1 ? rows[0]!.user_id : clean
}

export function exerciseDisplayNames(usernames: readonly string[]): Record<string, string> {
  if (usernames.length === 0) return {}
  const rows = getDb().prepare("SELECT user_id, display_name FROM exercise_identities WHERE display_name IS NOT NULL").all() as IdentityRow[]
  const wanted = new Set(usernames)
  return Object.fromEntries(
    rows.filter((r) => wanted.has(r.user_id) && r.display_name!.toLowerCase() !== r.user_id).map((r) => [r.user_id, r.display_name!]),
  )
}

/** The `userID` behind an API key, or null when Ludus cannot say. */
export function exerciseUserIdForKey(apiKey: string, login: string): Promise<string | null> {
  const key = `${apiKey}\0${login}`
  const hit = lookups.get(key)
  if (hit && Date.now() - hit.at < hit.ttl) return hit.userId
  if (lookups.size > 1000) lookups.clear()
  const entry = { at: Date.now(), ttl: LOOKUP_TTL_MS, userId: Promise.resolve<string | null>(null) }
  entry.userId = (async () => {
    try {
      const res = await ludusRequest<unknown>("/user", { apiKey, timeout: 8_000 })
      const caller = res.data ? (ludusCallerFromGetUser(res.data, "") ?? ludusCallerFromGetUser(res.data, login)) : undefined
      if (caller) return rememberExerciseIdentity(caller.user, login)
    } catch {
      // Fall through to what was learned before.
    }
    entry.ttl = RETRY_MS
    return null
  })()
  lookups.set(key, entry)
  return entry.userId
}

export function hasExerciseMembers(): boolean {
  return !!getDb().prepare("SELECT 1 FROM exercise_members LIMIT 1").get()
}

/** Learn every user at once. All IDs are recorded before any older name is moved. */
export function rememberExerciseIdentities(users: readonly Pick<UserObject, "userID" | "name" | "proxmoxUsername">[]): void {
  const db = getDb()
  db.transaction(() => {
    const insert = db.prepare("INSERT OR IGNORE INTO exercise_identities (user_id, updated_at) VALUES (?, ?)")
    for (const user of users) if (user.userID?.trim()) insert.run(normalizeExerciseUsername(user.userID), Date.now())
    for (const user of users) if (user.userID?.trim()) rememberExerciseIdentity(user)
  })()
}
