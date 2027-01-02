import "server-only"

import { createHash, randomBytes, randomInt, randomUUID, scrypt, timingSafeEqual } from "crypto"
import { getDb } from "@/lib/core/db"
import { checkRateLimit, resetRateLimit } from "@/lib/core/rate-limit"
import { PARTICIPANT_NAME_PREFIX, isParticipantCell, type ParticipantCell } from "@/lib/exercise/platform/access-policy"
import type { AccountView, CredentialView } from "@/lib/exercise/platform/types"
import { getExerciseMember, getExerciseRecord, getExerciseSlot, removeExerciseMember, setExerciseMember } from "@/lib/exercise/store"
import { revokeExerciseVncSessions } from "@/lib/proxmox/vnc-token-store"

const HOUR = 60 * 60_000
export const MAX_ACCOUNTS_PER_BATCH = 200
export const MAX_ACCOUNT_LIFETIME_MS = 30 * 24 * HOUR
export const DEFAULT_ACCOUNT_LIFETIME_MS = 7 * 24 * HOUR
const MAX_FAILED_LOGINS = 5
const LOCKOUT_MS = 15 * 60_000
const LOGIN_ATTEMPTS_PER_MINUTE = 10
const MAX_SESSIONS = 3

/** Long enough for a full exercise day. */
export function participantSessionMs(): number {
  const hours = Number(process.env.LUX_EXERCISE_SESSION_HOURS || "12")
  return (Number.isFinite(hours) && hours > 0 ? Math.min(hours, 24) : 12) * HOUR
}

interface AccountRow {
  id: string
  exercise_id: string
  username: string
  display_name: string
  password_hash: string
  expires_at: number
  disabled_at: number | null
  failed_logins: number
  locked_until: number | null
  last_login_at: number | null
  created_by: string
  created_at: number
}

type ExerciseAccount = AccountView
type IssuedCredential = CredentialView

export interface ParticipantSession {
  accountId: string
  exerciseId: string
  username: string
  displayName: string
  cell: ParticipantCell
  slotId: string | null
  sessionId: string
  createdAt: number
  expiresAt: number
}

// ── Credentials ───────────────────────────────────────────────────────────────

function derive(password: string, salt: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(password, salt, 32, { N: 16384, r: 8, p: 1 }, (err, key) => (err ? reject(err) : resolve(key)))
  })
}

async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16)
  return `scrypt$${salt.toString("base64")}$${(await derive(password, salt)).toString("base64")}`
}

async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [scheme, salt, hash] = stored.split("$")
  if (scheme !== "scrypt" || !salt || !hash) return false
  const expected = Buffer.from(hash, "base64")
  const actual = await derive(password, Buffer.from(salt, "base64"))
  return expected.length === actual.length && timingSafeEqual(expected, actual)
}

// No look-alike characters, because people type these from a printout.
const ALPHABET = "abcdefghjkmnpqrstuvwxyz23456789"
function generatePassword(): string {
  const group = () => Array.from({ length: 4 }, () => ALPHABET[randomInt(ALPHABET.length)]).join("")
  return [group(), group(), group(), group()].join("-")
}

const DUMMY_HASH = `scrypt$${Buffer.alloc(16).toString("base64")}$${Buffer.alloc(32).toString("base64")}`

function tokenHash(token: string): string {
  return createHash("sha256").update(token).digest("hex")
}

// ── Accounts ──────────────────────────────────────────────────────────────────

function rowById(id: string): AccountRow | undefined {
  return getDb().prepare("SELECT * FROM exercise_accounts WHERE id = ?").get(id) as AccountRow | undefined
}

function rowByName(username: string): AccountRow | undefined {
  return getDb().prepare("SELECT * FROM exercise_accounts WHERE username = ?").get(username.trim().toLowerCase()) as
    | AccountRow
    | undefined
}

function membership(row: AccountRow): { cell: ParticipantCell; slotId: string | null } | null {
  const member = getExerciseMember(row.exercise_id, row.username)
  return member && isParticipantCell(member.cell) ? { cell: member.cell, slotId: member.slotId } : null
}

function toAccount(row: AccountRow, now = Date.now()): ExerciseAccount {
  const member = membership(row)
  const status: ExerciseAccount["status"] = row.disabled_at
    ? "disabled"
    : row.expires_at <= now
      ? "expired"
      : !member
        ? "unassigned"
        : row.locked_until && row.locked_until > now
          ? "locked"
          : "active"
  return {
    id: row.id,
    exerciseId: row.exercise_id,
    username: row.username,
    displayName: row.display_name,
    cell: member?.cell ?? null,
    slotId: member?.slotId ?? null,
    expiresAt: row.expires_at,
    status,
    lastLoginAt: row.last_login_at,
    createdAt: row.created_at,
  }
}

export function listExerciseAccounts(exerciseId: string): ExerciseAccount[] {
  const rows = getDb()
    .prepare("SELECT * FROM exercise_accounts WHERE exercise_id = ? ORDER BY created_at, username")
    .all(exerciseId) as AccountRow[]
  return rows.map((row) => toAccount(row))
}

function checkExpiry(expiresAt: number, now = Date.now()): number {
  if (!Number.isFinite(expiresAt) || expiresAt <= now) throw new Error("Choose an expiry in the future.")
  if (expiresAt > now + MAX_ACCOUNT_LIFETIME_MS + HOUR) throw new Error("Exercise accounts can last at most 30 days.")
  return Math.round(expiresAt)
}

function slug(text: string): string {
  return text
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ".")
    .replace(/^\.+|\.+$/g, "")
    .slice(0, 24)
    .replace(/\.+$/, "")
}

function nameTaken(name: string): boolean {
  return !!rowByName(name) || !!getDb().prepare("SELECT 1 FROM exercise_identities WHERE user_id = ? OR login = ?").get(name, name)
}

function freeUsername(displayName: string, taken: Set<string>): string {
  const base = `${PARTICIPANT_NAME_PREFIX}${slug(displayName) || "user"}`
  let name = base
  for (let n = 2; taken.has(name) || nameTaken(name); n++) name = `${base}${n}`
  taken.add(name)
  return name
}

export interface NewAccountInput {
  displayName: string
  cell: ParticipantCell
  slotId: string | null
}

export async function createExerciseAccounts(
  exerciseId: string,
  inputs: NewAccountInput[],
  opts: { expiresAt?: number; createdBy: string },
): Promise<IssuedCredential[]> {
  if (!getExerciseRecord(exerciseId)) throw new Error("Exercise not found.")
  if (inputs.length === 0) throw new Error("Enter at least one name.")
  if (inputs.length > MAX_ACCOUNTS_PER_BATCH) throw new Error(`Create at most ${MAX_ACCOUNTS_PER_BATCH} accounts at a time.`)
  const now = Date.now()
  const expiresAt = checkExpiry(opts.expiresAt ?? now + DEFAULT_ACCOUNT_LIFETIME_MS, now)

  const taken = new Set<string>()
  const planned = inputs.map((input) => {
    const displayName = input.displayName.replace(/\s+/g, " ").trim().slice(0, 80)
    if (!displayName) throw new Error("Every account needs a name.")
    if (!isParticipantCell(input.cell)) throw new Error("Exercise accounts can be blue, red, or white cell.")
    const slot = input.slotId ? getExerciseSlot(input.slotId) : null
    if (input.slotId && slot?.exerciseId !== exerciseId) throw new Error("That team is not in this exercise.")
    if (input.cell === "blue" && !slot) throw new Error(`Choose a team for ${displayName}.`)
    return { displayName, cell: input.cell, slot, username: freeUsername(displayName, taken), password: generatePassword() }
  })
  const hashes: string[] = []
  for (const p of planned) hashes.push(await hashPassword(p.password))

  const db = getDb()
  db.transaction(() => {
    planned.forEach((p, i) => {
      db.prepare(
        `INSERT INTO exercise_accounts (id, exercise_id, username, display_name, password_hash, expires_at, created_by, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(`exac_${randomUUID()}`, exerciseId, p.username, p.displayName, hashes[i], expiresAt, opts.createdBy, now)
      db.prepare("INSERT OR REPLACE INTO exercise_identities (user_id, login, display_name, updated_at) VALUES (?, NULL, ?, ?)").run(
        p.username,
        p.displayName,
        now,
      )
      setExerciseMember(exerciseId, p.username, p.cell, p.slot?.id ?? null)
    })
  })()
  return planned.map((p) => ({
    username: p.username,
    displayName: p.displayName,
    password: p.password,
    cell: p.cell,
    slotName: p.slot?.name ?? null,
    expiresAt,
  }))
}

function owned(exerciseId: string, id: string): AccountRow {
  const row = rowById(id)
  if (!row || row.exercise_id !== exerciseId) throw new Error("Account not found.")
  return row
}

function endSessions(row: AccountRow, reason: string): void {
  getDb().prepare("DELETE FROM exercise_account_sessions WHERE account_id = ?").run(row.id)
  revokeExerciseVncSessions(row.exercise_id, (s) => s.exerciseUser === row.username, reason)
}

export async function resetExerciseAccountPassword(exerciseId: string, id: string): Promise<IssuedCredential> {
  const row = owned(exerciseId, id)
  const member = membership(row)
  if (!member) throw new Error("Assign this account to a cell first.")
  const password = generatePassword()
  const hash = await hashPassword(password)
  getDb().prepare("UPDATE exercise_accounts SET password_hash = ?, failed_logins = 0, locked_until = NULL WHERE id = ?").run(hash, id)
  resetRateLimit(`exlogin:${row.username}`)
  endSessions(row, "Your password was reset")
  return {
    username: row.username,
    displayName: row.display_name,
    password,
    cell: member.cell,
    slotName: member.slotId ? (getExerciseSlot(member.slotId)?.name ?? null) : null,
    expiresAt: row.expires_at,
  }
}

export function setExerciseAccountDisabled(exerciseId: string, id: string, disabled: boolean): void {
  const row = owned(exerciseId, id)
  getDb()
    .prepare("UPDATE exercise_accounts SET disabled_at = ?, failed_logins = 0, locked_until = NULL WHERE id = ?")
    .run(disabled ? Date.now() : null, id)
  if (disabled) endSessions(row, "Your exercise account was disabled")
  else resetRateLimit(`exlogin:${row.username}`)
}

export function setExerciseAccountExpiry(exerciseId: string, ids: string[], expiresAt: number): void {
  const at = checkExpiry(expiresAt)
  const db = getDb()
  db.transaction(() => {
    for (const id of ids) {
      owned(exerciseId, id)
      db.prepare("UPDATE exercise_accounts SET expires_at = ? WHERE id = ?").run(at, id)
      db.prepare("UPDATE exercise_account_sessions SET expires_at = MIN(expires_at, ?) WHERE account_id = ?").run(at, id)
    }
  })()
}

export function deleteExerciseAccount(exerciseId: string, id: string): void {
  const row = owned(exerciseId, id)
  endSessions(row, "Your exercise account was removed")
  const db = getDb()
  db.transaction(() => {
    removeExerciseMember(exerciseId, row.username)
    // The identity row stays, so the name is never handed to someone else.
    db.prepare("DELETE FROM exercise_accounts WHERE id = ?").run(id)
  })()
}

export function disableAllExerciseAccounts(exerciseId: string): number {
  const rows = getDb()
    .prepare("SELECT * FROM exercise_accounts WHERE exercise_id = ? AND disabled_at IS NULL")
    .all(exerciseId) as AccountRow[]
  for (const row of rows) setExerciseAccountDisabled(exerciseId, row.id, true)
  return rows.length
}

// ── Sessions ──────────────────────────────────────────────────────────────────

export type ParticipantLoginResult =
  | { ok: true; token: string; session: ParticipantSession }
  | { ok: false; status: 401 | 429; error: string; retryAfterSec?: number }

const REFUSED: ParticipantLoginResult = {
  ok: false,
  status: 401,
  error: "That username and password did not work, or the account has expired.",
}

function tooMany(retryAfterSec: number): ParticipantLoginResult {
  const minutes = Math.max(1, Math.ceil(retryAfterSec / 60))
  return { ok: false, status: 429, retryAfterSec, error: `Too many sign-in attempts for this account. Try again in ${minutes} min.` }
}

export async function loginExerciseAccount(username: string, password: string): Promise<ParticipantLoginResult> {
  const name = username.trim().toLowerCase().slice(0, 80)
  const rate = checkRateLimit(`exlogin:${name}`, LOGIN_ATTEMPTS_PER_MINUTE, 60_000)
  if (!rate.allowed) return tooMany(rate.retryAfterSec ?? 60)

  const row = rowByName(name)
  const now = Date.now()
  if (row?.locked_until && row.locked_until > now) return tooMany(Math.ceil((row.locked_until - now) / 1000))
  const valid = await verifyPassword(password.slice(0, 200), row?.password_hash ?? DUMMY_HASH)
  if (!row) return REFUSED

  const db = getDb()
  if (!valid) {
    const failed = (rowById(row.id)?.failed_logins ?? 0) + 1
    if (failed >= MAX_FAILED_LOGINS) {
      db.prepare("UPDATE exercise_accounts SET failed_logins = 0, locked_until = ? WHERE id = ?").run(now + LOCKOUT_MS, row.id)
      return tooMany(LOCKOUT_MS / 1000)
    }
    db.prepare("UPDATE exercise_accounts SET failed_logins = ? WHERE id = ?").run(failed, row.id)
    return REFUSED
  }

  const current = rowById(row.id)
  if (!current || current.password_hash !== row.password_hash) return REFUSED
  if (current.disabled_at || current.expires_at <= now || !membership(current)) return REFUSED

  const token = randomBytes(32).toString("base64url")
  const expiresAt = Math.min(now + participantSessionMs(), current.expires_at)
  sweepExpiredParticipantSessions(now)
  const evicted = db
    .prepare("SELECT token_hash FROM exercise_account_sessions WHERE account_id = ? ORDER BY created_at DESC, rowid DESC LIMIT -1 OFFSET ?")
    .all(row.id, MAX_SESSIONS - 1) as Array<{ token_hash: string }>
  for (const e of evicted) dropSession(current.exercise_id, e.token_hash, "This account signed in elsewhere")
  db.transaction(() => {
    db.prepare("UPDATE exercise_accounts SET failed_logins = 0, locked_until = NULL, last_login_at = ? WHERE id = ?").run(now, row.id)
    db.prepare("INSERT INTO exercise_account_sessions (token_hash, account_id, created_at, expires_at) VALUES (?, ?, ?, ?)").run(
      tokenHash(token),
      row.id,
      now,
      expiresAt,
    )
  })()
  const session = readParticipantSession(token)
  return session ? { ok: true, token, session } : REFUSED
}

export function readParticipantSession(token: string | null | undefined): ParticipantSession | null {
  if (!token || token.length > 100) return null
  return sessionByHash(tokenHash(token))
}

function dropSession(exerciseId: string, hash: string, reason: string): void {
  getDb().prepare("DELETE FROM exercise_account_sessions WHERE token_hash = ?").run(hash)
  const id = hash.slice(0, 16)
  revokeExerciseVncSessions(exerciseId, (s) => s.participantSession === id, reason)
}

function sessionByHash(hash: string): ParticipantSession | null {
  const row = getDb()
    .prepare(
      `SELECT a.*, s.created_at AS s_created, s.expires_at AS s_expires
       FROM exercise_account_sessions s JOIN exercise_accounts a ON a.id = s.account_id WHERE s.token_hash = ?`,
    )
    .get(hash) as (AccountRow & { s_created: number; s_expires: number }) | undefined
  if (!row) return null
  const now = Date.now()
  const expiresAt = Math.min(row.s_expires, row.expires_at)
  if (row.disabled_at || expiresAt <= now) return null
  const member = membership(row)
  if (!member) return null
  return {
    accountId: row.id,
    exerciseId: row.exercise_id,
    username: row.username,
    displayName: row.display_name,
    cell: member.cell,
    slotId: member.slotId,
    sessionId: hash.slice(0, 16),
    createdAt: row.s_created,
    expiresAt,
  }
}

export function logoutParticipant(token: string | null | undefined): void {
  if (!token) return
  const session = readParticipantSession(token)
  if (session) dropSession(session.exerciseId, tokenHash(token), "You signed out")
  else getDb().prepare("DELETE FROM exercise_account_sessions WHERE token_hash = ?").run(tokenHash(token))
}

/** Drop sessions that ran out or lost their membership, and close their consoles. `all` ends every one. */
export function sweepExpiredParticipantSessions(now = Date.now(), all = false): number {
  const rows = getDb()
    .prepare(
      `SELECT s.token_hash, a.exercise_id FROM exercise_account_sessions s JOIN exercise_accounts a ON a.id = s.account_id
       LEFT JOIN exercise_members m ON m.exercise_id = a.exercise_id AND m.username = a.username
       WHERE ? = 1 OR s.expires_at <= ? OR a.expires_at <= ? OR a.disabled_at IS NOT NULL
         OR m.cell IS NULL OR m.cell NOT IN ('blue', 'red', 'white')`,
    )
    .all(all ? 1 : 0, now, now) as Array<{ token_hash: string; exercise_id: string }>
  for (const row of rows) dropSession(row.exercise_id, row.token_hash, "Your exercise session ended")
  return rows.length
}
