/**
 * Server-side credential vault for session secrets (API keys, SSH passwords).
 * Cookie holds only an opaque sessionId; credentials live encrypted in SQLite.
 */

import { getDb } from "@/lib/core/db"
import { throttlePrune } from "@/lib/core/prune-throttle"
import {
  decryptSettingsValueAtRest,
  encryptSettingsValueAtRest,
} from "@/lib/settings/settings-value-at-rest"

export interface SessionCredentialPayload {
  apiKey: string
  sshPassword?: string
  impersonationApiKey?: string
  /** Who `impersonationApiKey` belongs to. Kept with the key, so a stale cookie cannot pair it with someone else. */
  impersonation?: SessionImpersonationIdentity
}

export interface SessionImpersonationIdentity {
  userId: string
  ludusUserId: string
  sshLogin: string
}

function appSecret(): string {
  return process.env.APP_SECRET || "change-me-in-production-32-chars!!"
}

function encryptPayload(payload: SessionCredentialPayload): string {
  return encryptSettingsValueAtRest(JSON.stringify(payload), appSecret())
}

function decryptPayload(stored: string): SessionCredentialPayload | null {
  try {
    const json = decryptSettingsValueAtRest(stored, appSecret())
    const parsed = JSON.parse(json) as SessionCredentialPayload
    if (!parsed?.apiKey?.trim()) return null
    return {
      apiKey: parsed.apiKey.trim(),
      sshPassword: parsed.sshPassword,
      impersonationApiKey: parsed.impersonationApiKey?.trim() || undefined,
      ...(parsed.impersonation ? { impersonation: parsed.impersonation } : {}),
    }
  } catch {
    return null
  }
}

// Reads check each row's expiry, so the sweep only reclaims space.
const sweepExpired = throttlePrune(5 * 60_000, (db) => {
  db.prepare(`DELETE FROM lux_session_credentials WHERE expires_at < ?`).run(Date.now())
})

export function purgeExpiredSessionCredentials(): void {
  try {
    sweepExpired(getDb())
  } catch (err) {
    console.error("[session-credential-store] purge failed:", err)
  }
}

export function createSessionCredentials(
  sessionId: string,
  username: string,
  payload: SessionCredentialPayload,
  ttlMs: number,
): void {
  const now = Date.now()
  getDb()
    .prepare(
      `INSERT OR REPLACE INTO lux_session_credentials
         (session_id, username, payload_enc, expires_at, created_at)
       VALUES (?, ?, ?, ?, ?)`,
    )
    .run(sessionId, username, encryptPayload(payload), now + ttlMs, now)
}

export function getSessionCredentials(sessionId: string): SessionCredentialPayload | null {
  purgeExpiredSessionCredentials()
  const row = getDb()
    .prepare(
      `SELECT payload_enc, expires_at FROM lux_session_credentials WHERE session_id = ?`,
    )
    .get(sessionId) as { payload_enc: string; expires_at: number } | undefined
  if (!row || row.expires_at < Date.now()) {
    if (row) deleteSessionCredentials(sessionId)
    return null
  }
  return decryptPayload(row.payload_enc)
}

export function updateSessionCredentials(
  sessionId: string,
  partial: Partial<SessionCredentialPayload>,
): boolean {
  const existing = getSessionCredentials(sessionId)
  if (!existing) return false
  const row = getDb()
    .prepare(`SELECT username, expires_at FROM lux_session_credentials WHERE session_id = ?`)
    .get(sessionId) as { username: string; expires_at: number } | undefined
  if (!row) return false
  const merged: SessionCredentialPayload = {
    apiKey: partial.apiKey?.trim() || existing.apiKey,
    sshPassword: partial.sshPassword !== undefined ? partial.sshPassword : existing.sshPassword,
  }
  if ("impersonationApiKey" in partial) {
    merged.impersonationApiKey = partial.impersonationApiKey?.trim() || undefined
    if (merged.impersonationApiKey) merged.impersonation = partial.impersonation
  } else {
    merged.impersonationApiKey = existing.impersonationApiKey
    merged.impersonation = existing.impersonation
  }
  getDb()
    .prepare(`UPDATE lux_session_credentials SET payload_enc = ? WHERE session_id = ?`)
    .run(encryptPayload(merged), sessionId)
  return true
}

export function deleteSessionCredentials(sessionId: string): void {
  try {
    getDb().prepare(`DELETE FROM lux_session_credentials WHERE session_id = ?`).run(sessionId)
  } catch (err) {
    console.warn("[session-credential-store] deleteSessionCredentials failed:", (err as Error).message)
  }
}
