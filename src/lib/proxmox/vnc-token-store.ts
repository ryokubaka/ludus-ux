/**
 * Short-lived in-memory store for VNC proxy sessions.
 *
 * The store is keyed on global.__vncTokenStore so it is shared between:
 *  - the custom WS server (ws-server.js, compiled by esbuild and inlined here)
 *  - the Next.js API route handlers (compiled separately by Next.js)
 * Both run in the same Node.js process so the global object is truly shared.
 */

import { randomUUID } from "crypto"

export interface VncSession {
  /** LUX session owner — token is bound to this user */
  username: string
  pveHost: string
  wsPath: string
  port: string
  vncticket: string
  /** PVEAuthCookie value — authenticates the upstream Proxmox WebSocket */
  pveAuthCookie: string
  /** Proxmox API token used in place of the cookie and password. */
  pveApiToken?: string
  /** Proxmox auth user for refresh/re-auth (e.g. root or root@pam) */
  pveUser?: string
  /** Proxmox auth password for refresh/re-auth */
  pvePassword?: string
  /** Node/vmid used to refresh websocket ticket when needed */
  node?: string
  vmid?: string
  /** When true, the WS proxy drops all keyboard/pointer/clipboard/resize frames server-side. */
  viewOnly?: boolean
  /** Exercise metadata for targeted console revocation (e.g., PAUSEX blue-cell cutoff). */
  exerciseId?: string
  exerciseCell?: string
  /** Exercise member the console was opened for. Differs from `username` under impersonation. */
  exerciseUser?: string
  /** The exercise-only session that opened it. */
  participantSession?: string
}

export interface ActiveVncConsoleHandle {
  username: string
  vmid?: string
  exerciseId?: string
  exerciseCell?: string
  /** Exercise member the console was opened for. Differs from `username` under impersonation. */
  exerciseUser?: string
  /** The exercise-only session that opened it. */
  participantSession?: string
  close: (code: number, reason: string) => void
}

interface StoredSession extends VncSession {
  expires: number
  consumed: boolean
}

// Attach to global so both esbuild-bundled server and Next.js route bundles
// access the same Map / Set instances within the process.
const g = global as typeof global & {
  __vncTokenStore?: Map<string, StoredSession>
  __activeVncConsoles?: Set<ActiveVncConsoleHandle>
}
if (!g.__vncTokenStore) {
  g.__vncTokenStore = new Map()
}
if (!g.__activeVncConsoles) {
  g.__activeVncConsoles = new Set()
}
const store = g.__vncTokenStore
const activeConsoles = g.__activeVncConsoles

const TTL_MS = 120_000 // 2 minutes — enough for slow connections

// Periodic cleanup — unref so it doesn't keep the process alive
const timer = setInterval(() => {
  const now = Date.now()
  for (const [k, v] of store) {
    if (v.expires < now) store.delete(k)
  }
}, 30_000)
if (typeof timer.unref === "function") timer.unref()

export function storeVncSession(session: VncSession): string {
  const token = randomUUID()
  store.set(token, { ...session, expires: Date.now() + TTL_MS, consumed: false })
  return token
}

export function registerActiveVncConsole(handle: ActiveVncConsoleHandle): () => void {
  activeConsoles.add(handle)
  return () => {
    activeConsoles.delete(handle)
  }
}

/**
 * Revoke all pending one-time VNC tokens and immediately close all live VNC
 * WebSocket consoles belonging to a specific exercise and cell (for example,
 * cutting off active Blue Team consoles when an exercise enters PAUSEX).
 */
export function revokeExerciseCellVncSessions(
  exerciseId: string,
  cell: string,
  reason = "Exercise paused (PAUSEX) — VM access suspended",
): { revokedTokens: number; closedConnections: number } {
  return revokeExerciseVncSessions(exerciseId, (s) => s.exerciseCell === cell, reason)
}

/** Revoke the consoles of one exercise that match. Without a filter, every member console closes. */
export function revokeExerciseVncSessions(
  exerciseId: string,
  match: (session: Pick<VncSession, "exerciseCell" | "exerciseUser" | "vmid" | "participantSession">) => boolean,
  reason: string,
): { revokedTokens: number; closedConnections: number } {
  let revokedTokens = 0
  for (const [token, session] of store) {
    if (session.exerciseId === exerciseId && match(session)) {
      store.delete(token)
      revokedTokens++
    }
  }

  let closedConnections = 0
  for (const handle of Array.from(activeConsoles)) {
    if (handle.exerciseId === exerciseId && match(handle)) {
      activeConsoles.delete(handle)
      closedConnections++
      try {
        handle.close(4008, reason)
      } catch {
        // ignore close errors on already-closing sockets
      }
    }
  }

  return { revokedTokens, closedConnections }
}


export function consumeVncSession(token: string): VncSession | null {
  const s = store.get(token)
  if (!s) return null
  if (s.consumed || s.expires < Date.now()) {
    store.delete(token)
    return null
  }
  s.consumed = true
  store.delete(token)
  const { expires: _e, consumed: _c, ...session } = s
  return session
}

/** @deprecated Prefer consumeVncSession for one-time use */
export function getVncSession(token: string): VncSession | null {
  const s = store.get(token)
  if (!s) return null
  if (s.expires < Date.now()) {
    store.delete(token)
    return null
  }
  return s
}
