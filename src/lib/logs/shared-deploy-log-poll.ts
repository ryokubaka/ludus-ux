import "server-only"

import { createHash } from "crypto"
import { onInvalidation } from "@/lib/core/process-invalidation"
import { omitBlankLogLines } from "@/lib/logs/log-line-timestamp"
import { splitLogText } from "@/lib/logs/strip-ansi"
import { ludusGet, type ludusRequest } from "@/lib/ludus/ludus-client"
import { fetchLudusRangeSafely } from "@/lib/ludus/ludus-range-fetch"

/**
 * Ludus reads behind `/api/logs/stream`, shared by every stream that watches
 * the same range with the same API key. Each read uses that key, so Ludus
 * keeps authorizing the viewer.
 */

/** Shorter than the 2 s poll, so one viewer always gets a new read. */
const LOG_FRESH_MS = 1_500
const DEPLOYING_STATE_FRESH_MS = 10_000
const IDLE_STATE_FRESH_MS = 6_000
/** Lines re-read before the new ones, to notice a log that was rewritten. */
const OVERLAP_LINES = 20
/** Below this a full read is cheap and the overlap proves little. */
const MIN_INCREMENTAL_LINES = 100
const FULL_READ_EVERY_MS = 60_000
const ENTRY_MAX_AGE_MS = 60_000
const MAX_ENTRIES = 64

type Result<T> = { data?: T; error?: string; status: number }
type LogPayload = { cursor?: number; result?: string }
export type SharedDeployLog = { lines: readonly string[]; length: number }
export type SharedRangeState = { rangeState: string; rangeID?: string }

interface LogBuffer {
  /** Newline-terminated raw lines. */
  raw: string[]
  rawLength: number
  parsed: string[]
  tail: string
  incremental: boolean
  fullAt: number
}

interface Entry {
  usedAt: number
  buffer?: LogBuffer
  log?: { at: number; result: Result<SharedDeployLog> }
  logInflight?: Promise<Result<SharedDeployLog>>
  state?: { at: number; result: Result<SharedRangeState> }
  stateInflight?: Promise<Result<SharedRangeState>>
  stateStale: boolean
  cursorIgnored?: boolean
}

const g = globalThis as typeof globalThis & { __luxSharedDeployLogs?: Map<string, Entry> }
const entries = (g.__luxSharedDeployLogs ??= new Map<string, Entry>())

export function clearSharedDeployLogs(): void {
  entries.clear()
}

onInvalidation("ludus-write", clearSharedDeployLogs)

function entryFor(query: string, apiKey: string): Entry {
  // codeql[js/insufficient-password-hash] cache partition, not a stored password
  const key = `${createHash("sha256").update(apiKey).digest("hex")}|${query}`
  const now = Date.now()
  let entry = entries.get(key)
  if (entry) {
    entries.delete(key)
  } else {
    for (const [k, e] of entries) {
      if (now - e.usedAt > ENTRY_MAX_AGE_MS || entries.size >= MAX_ENTRIES) entries.delete(k)
    }
    entry = { usedAt: now, stateStale: false }
  }
  entry.usedAt = now
  entries.set(key, entry)
  return entry
}

const parse = (text: string) => omitBlankLogLines(splitLogText(text))
const isDeploying = (state: string | undefined) => state === "DEPLOYING" || state === "WAITING"

/** Append `parts` (split on "\n") and return the snapshot, including the unfinished last line. */
function append(buffer: LogBuffer, parts: string[]): SharedDeployLog {
  const tail = parts[parts.length - 1] ?? ""
  const complete = parts.slice(0, -1)
  if (complete.length > 0) {
    const text = complete.join("\n") + "\n"
    buffer.rawLength += text.length
    for (const line of complete) buffer.raw.push(line)
    for (const line of parse(text)) buffer.parsed.push(line)
  }
  const tailLines = tail ? parse(tail) : []
  return {
    lines: tailLines.length ? buffer.parsed.concat(tailLines) : buffer.parsed.slice(),
    length: buffer.rawLength + tail.length,
  }
}

function snapshotOf(entry: Entry, buffer: LogBuffer, parts: string[]): SharedDeployLog {
  // Reuse the previous snapshot when nothing changed.
  const prev = entry.log?.result.data
  if (prev && parts.length === 1 && prev.length === buffer.rawLength + parts[0].length && buffer.tail === parts[0]) {
    return prev
  }
  buffer.tail = parts[parts.length - 1] ?? ""
  return append(buffer, parts)
}

/** A string is a reply that did not line up with the buffer. */
async function readIncremental(entry: Entry, path: string, apiKey: string): Promise<Result<SharedDeployLog> | string | null> {
  const buffer = entry.buffer
  if (!buffer?.incremental || buffer.raw.length < MIN_INCREMENTAL_LINES) return null
  if (Date.now() - buffer.fullAt >= FULL_READ_EVERY_MS) return null
  const from = buffer.raw.length - OVERLAP_LINES
  const res = await ludusGet<LogPayload>(`${path}${path.includes("?") ? "&" : "?"}cursor=${from}`, { apiKey })
  if (!res.data) {
    // A server that rejects `cursor` may still serve the whole log.
    if (res.status >= 400 && res.status < 500 && ![401, 403, 408, 429].includes(res.status)) {
      entry.cursorIgnored = true
      return null
    }
    return { error: res.error, status: res.status }
  }
  const text = typeof res.data.result === "string" ? res.data.result : ""
  const cursor = res.data.cursor
  // Ludus returns the whole file when `cursor` is past its end.
  if (typeof cursor !== "number" || cursor < buffer.raw.length) return null
  const parts = text.split("\n")
  if (parts.length <= OVERLAP_LINES) return text
  for (let i = 0; i < OVERLAP_LINES; i++) {
    if (parts[i] !== buffer.raw[from + i]) return text
  }
  // The cursor is counted after the read, so it can only run ahead.
  if (cursor < from + parts.length - 1) return text
  return { data: snapshotOf(entry, buffer, parts.slice(OVERLAP_LINES)), status: res.status }
}

async function readLog(entry: Entry, query: string, apiKey: string): Promise<Result<SharedDeployLog>> {
  const path = `/range/logs${query}`
  const delta = await readIncremental(entry, path, apiKey)
  if (delta && typeof delta !== "string") return delta
  const res = await ludusGet<LogPayload>(path, { apiKey })
  if (!res.data) return { error: res.error, status: res.status }
  const text = res.data.result || ""
  const cursor = res.data.cursor
  const parts = text.split("\n")
  const complete = parts.length - 1
  // A server that ignores `cursor` answers both reads with the whole file.
  if (typeof delta === "string" && complete > 0 && delta.split("\n").length - 1 >= complete - 1) {
    entry.cursorIgnored = true
  }
  const buffer: LogBuffer = {
    raw: [],
    rawLength: 0,
    parsed: [],
    tail: "",
    // Only an explicit range is stable between reads.
    incremental: !entry.cursorIgnored && query.startsWith("?rangeID=") && typeof cursor === "number" && complete > 0 && cursor >= complete,
    fullAt: Date.now(),
  }
  entry.buffer = buffer
  entry.log = undefined
  return { data: snapshotOf(entry, buffer, parts), status: res.status }
}

/** `fresh` skips the shared snapshot, e.g. for the first read of a stream. */
export function readSharedDeployLog(query: string, apiKey: string, fresh = false): Promise<Result<SharedDeployLog>> {
  const entry = entryFor(query, apiKey)
  if (entry.logInflight) return entry.logInflight
  if (!fresh && entry.log && Date.now() - entry.log.at < LOG_FRESH_MS) return Promise.resolve(entry.log.result)
  const before = entry.log?.result.data
  entry.logInflight = readLog(entry, query, apiKey)
    .then((result) => {
      if (!result.data) {
        entry.log = undefined
        entry.buffer = undefined
        return result
      }
      if (before && before.length !== result.data.length && !isDeploying(entry.state?.result.data?.rangeState)) {
        entry.stateStale = true
      }
      entry.log = { at: Date.now(), result }
      return result
    })
    .finally(() => {
      entry.logInflight = undefined
    })
  return entry.logInflight
}

const getRange = ((path: string, opts?: { apiKey?: string; timeout?: number }) =>
  ludusGet(path, { apiKey: opts?.apiKey, timeout: opts?.timeout })) as typeof ludusRequest

export function readSharedRangeState(query: string, apiKey: string, fresh = false): Promise<Result<SharedRangeState>> {
  const entry = entryFor(query, apiKey)
  if (entry.stateInflight) return entry.stateInflight
  const cached = entry.state
  if (!fresh && cached && !entry.stateStale) {
    const ttl = isDeploying(cached.result.data?.rangeState) ? DEPLOYING_STATE_FRESH_MS : IDLE_STATE_FRESH_MS
    if (Date.now() - cached.at < ttl) return Promise.resolve(cached.result)
  }
  entry.stateStale = false
  entry.stateInflight = fetchLudusRangeSafely(`/range${query}`, { apiKey, requestFn: getRange, bypassFreshCache: fresh })
    .then((res) => {
      const result = res as Result<SharedRangeState>
      entry.state = result.data?.rangeState ? { at: Date.now(), result } : undefined
      return result
    })
    .finally(() => {
      entry.stateInflight = undefined
    })
  return entry.stateInflight
}
