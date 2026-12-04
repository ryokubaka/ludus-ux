/**
 * Append-only job logs under `DATA_DIR/hotclone/jobs/` and their live subscribers (spec §3.4, §4.3).
 *
 * `<jobId>.log` holds stamped log lines, one per line, as the viewer shows them.
 * `<jobId>.events` holds control frames, one JSON object per line:
 * `{ "after": <log lines written before it>, "data": "[STEP] {…}" }`. The `after`
 * position is the sequence shared with the log lines, so a replay interleaves
 * both files in emit order, also after a restart.
 */
import "server-only"
import fs from "fs"
import path from "path"
import { getDb } from "@/lib/core/db"
import { formatStreamWallHms, isBlankDeployLogLine } from "@/lib/logs/log-line-timestamp"
import type { HotcloneJobEvent, HotcloneJobStatus } from "@/lib/hotclone/types"

const JOB_ID_RE = /^hc[sjc]_[A-Za-z0-9_]{8,40}$/

type LineListener = (line: string) => void
type EndListener = (status: HotcloneJobStatus) => void

interface JobLogState {
  /** Log lines written so far. Read from the file on first use. */
  lines: number | null
  subscribers: Set<{ onLine: LineListener; onEnd: EndListener }>
}

const g = globalThis as typeof globalThis & { __luxHotcloneJobLogs?: Map<string, JobLogState> }
function states(): Map<string, JobLogState> {
  if (!g.__luxHotcloneJobLogs) g.__luxHotcloneJobLogs = new Map()
  return g.__luxHotcloneJobLogs
}

function jobState(jobId: string): JobLogState {
  let st = states().get(jobId)
  if (!st) {
    st = { lines: null, subscribers: new Set() }
    states().set(jobId, st)
  }
  return st
}

function jobsDir(): string {
  const dataDir = process.env.DATA_DIR || path.join(process.cwd(), "data")
  return path.join(dataDir, "hotclone", "jobs")
}

function assertJobId(jobId: string): void {
  if (!JOB_ID_RE.test(jobId)) throw new Error("Invalid Hot Clone job id")
}

/** `DATA_DIR/hotclone/jobs/<jobId>.log`. Creates the directory. */
export function jobLogPath(jobId: string): string {
  assertJobId(jobId)
  const dir = jobsDir()
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  return path.join(dir, `${jobId}.log`)
}

function jobEventsPath(jobId: string): string {
  return jobLogPath(jobId).replace(/\.log$/, ".events")
}

function readLogFile(jobId: string): string[] {
  try {
    const text = fs.readFileSync(jobLogPath(jobId), "utf8")
    if (!text) return []
    const lines = text.split("\n")
    if (lines[lines.length - 1] === "") lines.pop()
    return lines
  } catch {
    return []
  }
}

function readEventsFile(jobId: string): Array<{ after: number; data: string }> {
  let text = ""
  try {
    text = fs.readFileSync(jobEventsPath(jobId), "utf8")
  } catch {
    return []
  }
  const out: Array<{ after: number; data: string }> = []
  for (const raw of text.split("\n")) {
    if (!raw.trim()) continue
    try {
      const row = JSON.parse(raw) as { after?: unknown; data?: unknown }
      if (typeof row.after === "number" && typeof row.data === "string") out.push({ after: row.after, data: row.data })
    } catch {
      // A torn last line after a crash is skipped.
    }
  }
  return out
}

function lineCount(jobId: string, st: JobLogState): number {
  if (st.lines == null) st.lines = readLogFile(jobId).length
  return st.lines
}

const SECRET_MIN_LENGTH = 8

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

/** Replaces each secret of 8 or more characters with `***` and masks `X-API-KEY: …`. */
export function redactJobLine(line: string, secrets: readonly string[]): string {
  let out = line
  const sorted = [...secrets]
    .filter((s): s is string => typeof s === "string" && s.length >= SECRET_MIN_LENGTH)
    .sort((a, b) => b.length - a.length)
  for (const secret of sorted) {
    out = out.replace(new RegExp(escapeRegExp(secret), "g"), "***")
  }
  return out.replace(/(X-API-KEY\s*[:=]\s*)\S+/gi, "$1***")
}

function notifyLine(st: JobLogState, data: string): void {
  for (const sub of [...st.subscribers]) {
    try {
      sub.onLine(data)
    } catch {
      // A broken subscriber must not stop the job.
    }
  }
}

/** Drops a blank line, redacts, stamps `[HH:MM:SS]`, appends, and notifies subscribers. */
export function appendJobLine(jobId: string, line: string, opts?: { secrets?: string[] }): void {
  const st = jobState(jobId)
  const secrets = opts?.secrets ?? []
  const stamped: string[] = []
  for (const part of String(line).replace(/\r\n?/g, "\n").split("\n")) {
    if (isBlankDeployLogLine(part)) continue
    stamped.push(`[${formatStreamWallHms()}] ${redactJobLine(part, secrets)}`)
  }
  if (stamped.length === 0) return
  lineCount(jobId, st)
  fs.appendFileSync(jobLogPath(jobId), stamped.map((l) => `${l}\n`).join(""), { mode: 0o600 })
  st.lines = (st.lines ?? 0) + stamped.length
  try {
    getDb().prepare("UPDATE hotclone_jobs SET line_count = line_count + ? WHERE id = ?").run(stamped.length, jobId)
  } catch {
    // The log file is the record. A failed counter update is cosmetic.
  }
  for (const l of stamped) notifyLine(st, l)
}

/** The SSE `data:` payload of a control frame. */
export function formatJobEvent(event: HotcloneJobEvent): string {
  switch (event.type) {
    case "step":
      return `[STEP] ${JSON.stringify({ step: event.step, index: event.index, total: event.total, state: event.state })}`
    case "status": {
      const body: Record<string, unknown> = { status: event.status }
      if (event.error != null) body.error = event.error
      if (event.errorCode != null) body.errorCode = event.errorCode
      return `[STATUS] ${JSON.stringify(body)}`
    }
    case "exit":
      return `[EXIT] ${event.status}`
  }
}

function exitStatusOf(data: string): HotcloneJobStatus | null {
  const m = data.match(/^\[EXIT\] (\S+)$/)
  return m ? (m[1] as HotcloneJobStatus) : null
}

/** Writes a control frame to `<jobId>.events` and notifies subscribers. */
export function emitJobEvent(jobId: string, event: HotcloneJobEvent): void {
  const st = jobState(jobId)
  const data = formatJobEvent(event)
  const after = lineCount(jobId, st)
  fs.appendFileSync(jobEventsPath(jobId), `${JSON.stringify({ after, data })}\n`, { mode: 0o600 })
  if (event.type === "exit") {
    for (const sub of [...st.subscribers]) {
      st.subscribers.delete(sub)
      try {
        sub.onEnd(event.status)
      } catch {
        // ignore
      }
    }
    return
  }
  notifyLine(st, data)
}

/** Stored lines and control frames in emit order, each as the SSE `data:` payload. */
export function readJobLines(jobId: string): string[] {
  const lines = readLogFile(jobId)
  const events = readEventsFile(jobId)
  const out: string[] = []
  let e = 0
  for (let i = 0; i <= lines.length; i++) {
    while (e < events.length && events[e]!.after <= i) {
      out.push(events[e]!.data)
      e++
    }
    if (i < lines.length) out.push(lines[i]!)
  }
  while (e < events.length) out.push(events[e++]!.data)
  return out
}

/**
 * Replays stored lines, then streams new ones. Returns the unsubscribe function.
 *
 * The `[EXIT]` frame is not passed to `onLine`: it ends the subscription through
 * `onEnd`. `terminalStatus` ends a replay whose log has no `[EXIT]` frame (a job
 * that ended before this process wrote one).
 */
export function subscribeToJob(
  jobId: string,
  onLine: (line: string) => void,
  onEnd: (status: HotcloneJobStatus) => void,
  opts?: { terminalStatus?: HotcloneJobStatus | null },
): () => void {
  const st = jobState(jobId)
  for (const data of readJobLines(jobId)) {
    const exit = exitStatusOf(data)
    if (exit) {
      onEnd(exit)
      return () => {}
    }
    onLine(data)
  }
  if (opts?.terminalStatus) {
    onEnd(opts.terminalStatus)
    return () => {}
  }
  const sub = { onLine, onEnd }
  st.subscribers.add(sub)
  return () => {
    st.subscribers.delete(sub)
  }
}

/** Deletes both files and the in-memory state. Used by `pruneJobs`. */
export function removeJobLogFiles(jobId: string): void {
  if (!JOB_ID_RE.test(jobId)) return
  const dir = jobsDir()
  for (const ext of [".log", ".events"]) {
    try {
      fs.rmSync(path.join(dir, `${jobId}${ext}`), { force: true })
    } catch {
      // ignore
    }
  }
  states().delete(jobId)
}

/** Test hook: forget in-memory counters and subscribers. */
export function resetJobLogStateForTests(): void {
  states().clear()
}
