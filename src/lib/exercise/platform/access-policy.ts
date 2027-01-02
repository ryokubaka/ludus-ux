/** Where an exercise-only account may go. No server imports: the proxy and the browser use it. */

export const PARTICIPANT_COOKIE_SECURE =
  process.env.NODE_ENV === "production" &&
  (process.env.DISABLE_HTTPS !== "true" || process.env.TRUST_PROXY_TLS === "true")

/** Separate from the LUX session cookie, so `resolveSession` never accepts it. */
export const PARTICIPANT_COOKIE = PARTICIPANT_COOKIE_SECURE ? "__Host-lux_exercise" : "lux_exercise"
export const PARTICIPANT_LOGIN_PAGE = "/login/exercise"
export const PARTICIPANT_LOGIN_API = "/api/auth/exercise/login"
export const PARTICIPANT_LOGOUT_API = "/api/auth/exercise/logout"
export const PARTICIPANT_SESSION_API = "/api/auth/exercise/session"

export const PARTICIPANT_SESSION_PREFIX = "exercise-account:"
/** Ludus user IDs hold no dot, so this prefix keeps exercise accounts apart from them. */
export const PARTICIPANT_NAME_PREFIX = "ex."

export function isParticipantSession(session: { sessionId?: string }): boolean {
  return typeof session.sessionId === "string" && session.sessionId.startsWith(PARTICIPANT_SESSION_PREFIX)
}

export function isParticipantName(username: string): boolean {
  return username.trim().toLowerCase().startsWith(PARTICIPANT_NAME_PREFIX)
}

/** Cells an exercise-only account can hold. Exercise control needs a LUX account. */
export const PARTICIPANT_CELLS = ["blue", "red", "white"] as const
export type ParticipantCell = (typeof PARTICIPANT_CELLS)[number]

export function isParticipantCell(value: unknown): value is ParticipantCell {
  return typeof value === "string" && (PARTICIPANT_CELLS as readonly string[]).includes(value)
}

const EXERCISE_PATH = /^\/api\/exercise\/(ex_[A-Za-z0-9-]+)(?:\/([A-Za-z0-9_.\-/]*))?$/
/** Per-exercise routes that manage accounts and background jobs. */
const STAFF_ONLY = new Set(["accounts", "jobs", "members"])

/** The exercise a path names, or null. */
export function exerciseIdFromApiPath(pathname: string): string | null {
  return EXERCISE_PATH.exec(pathname)?.[1] ?? null
}

export function participantMayCallApi(pathname: string, method = "GET"): boolean {
  if (pathname.includes("..") || pathname.includes("//")) return false
  const read = method === "GET" || method === "HEAD"
  if (pathname === "/api/exercise" || pathname === "/api/exercise/me") return read
  if (pathname === "/api/exercise/console" || pathname === "/api/exercise/inbox" || pathname === "/api/console/vnc-info") return read
  const match = EXERCISE_PATH.exec(pathname)
  if (!match) return false
  const area = (match[2] ?? "").split("/")[0] ?? ""
  if (STAFF_ONLY.has(area)) return false
  if (area === "close" && !read) return false
  return true
}

export function participantMayOpenPage(pathname: string): boolean {
  if (pathname.includes("..")) return false
  return (
    pathname === "/exercise" ||
    pathname.startsWith("/exercise/") ||
    pathname === "/novnc-console.html" ||
    pathname === "/exercise-inbox.js" ||
    pathname.startsWith("/novnc/")
  )
}
