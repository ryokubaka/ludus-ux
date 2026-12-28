/**
 * Follow `/api/logs/stream` until the deploy ends. Every page that shows live
 * range logs uses this, so they all resume from the line cursor when the server
 * rotates the connection (`LOG_STREAM_MAX_MS`) or the network drops it.
 */
import {
  buildDeployLogStreamUrl,
  isDeployLogRotateFrame,
  parseDeployLogStreamCursor,
  type DeployLogStreamCursor,
} from "@/lib/logs/deploy-log-stream-cursor"
import { isBlankDeployLogLine, isDeployStreamHeartbeat } from "@/lib/logs/log-line-timestamp"
import { readSseLines, sseDataPayload } from "@/lib/logs/sse-lines"

export const RECONNECT_MAX_ATTEMPTS = 40
const RECONNECT_BASE_MS = 1500
const RECONNECT_MAX_MS = 15000
const ROTATE_RECONNECT_MS = 250

export type DeployLogFollowEnd =
  /** The server says the range has settled in `state`. */
  | { kind: "done"; state: string }
  /** The server could not read the logs. The caller decides when to try again. */
  | { kind: "error"; message: string }
  /** Reconnecting was not possible. `sawLine` is false when the last try got nothing at all. */
  | { kind: "lost"; sawLine: boolean }
  /** `signal` was aborted. The caller must not touch its state for this stream. */
  | { kind: "aborted" }

export interface DeployLogFollowOptions {
  rangeId?: string
  /** Skip output that exists when the first connection opens. */
  snapshotStart: boolean
  /** Resume after an earlier stream instead of replaying the buffer. */
  cursor?: DeployLogStreamCursor | null
  signal: AbortSignal
  headers?: () => Record<string, string>
  onLines: (lines: string[]) => void
  onState?: (state: string) => void
  onCursor?: (cursor: DeployLogStreamCursor) => void
  /** Before each wait to reconnect. `rotated` is the server's planned handover. */
  onReconnect?: (info: { rotated: boolean; sawLine: boolean; attempt: number; delayMs: number }) => void
  /** Test seams. */
  origin?: string
  fetchImpl?: typeof fetch
  wait?: (ms: number, signal: AbortSignal) => Promise<void>
}

function abortableWait(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve()
    const finish = () => {
      clearTimeout(timer)
      signal.removeEventListener("abort", finish)
      resolve()
    }
    const timer = setTimeout(finish, ms)
    signal.addEventListener("abort", finish, { once: true })
  })
}

export async function followDeployLogStream(opts: DeployLogFollowOptions): Promise<DeployLogFollowEnd> {
  const { rangeId, snapshotStart, signal } = opts
  const doFetch = opts.fetchImpl ?? fetch
  const wait = opts.wait ?? abortableWait
  const origin = opts.origin ?? window.location.origin
  let cursor = opts.cursor ?? null
  let sawDeploying = false
  let attempt = 0

  while (true) {
    let sawLine = false
    let rotated = false
    let end: DeployLogFollowEnd | null = null

    try {
      const url = buildDeployLogStreamUrl(origin, { rangeId, snapshotStart, cursor, wasDeploying: sawDeploying })
      const res = await doFetch(url, { signal, credentials: "same-origin", headers: opts.headers?.() })
      if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`)
      await readSseLines(res.body, (batch) => {
        if (signal.aborted) return false
        const display: string[] = []
        for (const line of batch) {
          if (line.startsWith("id:")) {
            const parsed = parseDeployLogStreamCursor(line.slice(3).trim())
            if (parsed) {
              cursor = parsed
              opts.onCursor?.(parsed)
            }
            sawLine = true
            continue
          }
          // Comment frames count as traffic, so a quiet playbook does not look dead.
          if (line.startsWith(":")) {
            if (isDeployLogRotateFrame(line)) {
              rotated = true
              attempt = 0
            }
            sawLine = true
            continue
          }
          const payload = sseDataPayload(line)
          if (payload === null) continue
          sawLine = true
          if (isDeployStreamHeartbeat(payload)) continue
          if (payload.startsWith("[STATE] ")) {
            const state = payload.slice(8).trim()
            if (state === "DEPLOYING" || state === "WAITING") sawDeploying = true
            attempt = 0
            opts.onState?.(state)
          } else if (payload.startsWith("[DONE] ")) {
            end = { kind: "done", state: payload.slice(7).trim() }
            break
          } else if (payload.startsWith("[ERROR] ")) {
            end = { kind: "error", message: payload }
            break
          } else if (!isBlankDeployLogLine(payload)) {
            attempt = 0
            display.push(payload)
          }
        }
        if (display.length > 0) opts.onLines(display)
        return end === null
      })
    } catch {
      // Aborted, or dropped: the checks below tell them apart.
    }

    if (signal.aborted) return { kind: "aborted" }
    if (end) return end
    // Without a range the server follows "the caller's range", which a cursor cannot name.
    if (!rangeId) return { kind: "lost", sawLine: true }

    let delayMs = ROTATE_RECONNECT_MS
    if (!rotated) {
      attempt++
      if (attempt > RECONNECT_MAX_ATTEMPTS) return { kind: "lost", sawLine }
      delayMs = Math.min(RECONNECT_BASE_MS * Math.pow(1.5, attempt - 1), RECONNECT_MAX_MS)
    }
    opts.onReconnect?.({ rotated, sawLine, attempt, delayMs })
    await wait(delayMs, signal)
    if (signal.aborted) return { kind: "aborted" }
  }
}
