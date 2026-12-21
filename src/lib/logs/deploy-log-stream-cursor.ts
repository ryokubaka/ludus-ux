/**
 * Cursor and rotation helpers shared between `/api/logs/stream` (SSE server)
 * and `DeployLogProvider` (browser reconnect loop).
 */

export interface DeployLogStreamCursor {
  ludusOffset: number
  goadOffset: number
}

/** SSE comment frame emitted right before closing on `LOG_STREAM_MAX_MS`. */
export const DEPLOY_LOG_ROTATE_COMMENT = ": rotate"

export function parseStreamOffsetParam(raw: string | null): number {
  if (!raw) return 0
  const trimmed = raw.trim()
  if (!/^\d+$/.test(trimmed)) return 0
  const n = Number(trimmed)
  return Number.isSafeInteger(n) && n >= 0 ? n : 0
}

export function formatDeployLogStreamCursor(cursor: DeployLogStreamCursor): string {
  const ludus = Number.isSafeInteger(cursor.ludusOffset) && cursor.ludusOffset >= 0 ? cursor.ludusOffset : 0
  const goad = Number.isSafeInteger(cursor.goadOffset) && cursor.goadOffset >= 0 ? cursor.goadOffset : 0
  return `${ludus}:${goad}`
}

export function parseDeployLogStreamCursor(raw: string): DeployLogStreamCursor | null {
  const match = /^(\d+):(\d+)$/.exec(raw.trim())
  if (!match) return null
  const ludusOffset = Number(match[1])
  const goadOffset = Number(match[2])
  if (!Number.isSafeInteger(ludusOffset) || !Number.isSafeInteger(goadOffset)) return null
  return { ludusOffset, goadOffset }
}

export function isDeployLogRotateFrame(line: string): boolean {
  return line.trim() === DEPLOY_LOG_ROTATE_COMMENT
}

export function buildDeployLogStreamUrl(
  origin: string,
  opts: {
    rangeId?: string
    snapshotStart: boolean
    cursor?: DeployLogStreamCursor | null
    wasDeploying?: boolean
    adminScope?: boolean
  },
): string {
  const url = new URL("/api/logs/stream", origin)
  if (opts.rangeId) {
    url.searchParams.set("rangeId", opts.rangeId)
  }
  if (opts.adminScope) {
    url.searchParams.set("adminScope", "1")
  }
  if (opts.cursor) {
    url.searchParams.set("ludusOffset", String(opts.cursor.ludusOffset))
    url.searchParams.set("goadOffset", String(opts.cursor.goadOffset))
    if (opts.wasDeploying) {
      url.searchParams.set("wasDeploying", "true")
    }
  } else if (opts.rangeId && opts.snapshotStart) {
    url.searchParams.set("snapshotStart", "true")
  }
  return url.toString()
}
