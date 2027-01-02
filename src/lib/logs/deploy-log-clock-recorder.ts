/**
 * While the LUX server is up, read ansible.log on the Ludus host and stamp each
 * new line with the host clock. A closed browser does not stop this.
 */

import "server-only"

import { onInvalidation } from "@/lib/core/process-invalidation"
import { privilegedSshAccount } from "@/lib/ssh/root-ssh-preflight"
import { sshExec } from "@/lib/ssh/proxmox-ssh"
import { getSettings } from "@/lib/settings/settings-store"
import { isRootProxmoxSshConfigured } from "@/lib/ssh/root-ssh-auth"
import { refreshLudusWallClockFromSsh } from "@/lib/ludus/ludus-wall-clock"
import { getLudusWallClockMs } from "@/lib/ludus/ludus-wall-clock-bridge"
import { deployLogClockPrefix, extendDeployLogClock, omitBlankLogLines } from "@/lib/logs/log-line-timestamp"
import { probeBackoffMs } from "@/lib/logs/probe-backoff"
import { splitLogText } from "@/lib/logs/strip-ansi"
import {
  listDeployLogClocks,
  newDeployLogClockId,
  pruneDeployLogClocks,
  saveDeployLogClock,
} from "@/lib/logs/deploy-log-clock-store"

const POLL_MS = 2_000
const ACTIVE_AGE_SEC = 90
/** Well under ACTIVE_AGE_SEC, so a deploy started outside LUX is still seen. */
const IDLE_MAX_POLL_MS = 30_000
/** How long to poll quickly after LUX starts something that writes a log. */
const WAKE_MS = 60_000
const MAX_LOG_CHARS = 3_000_000
const MAX_READ_BYTES = 4_194_304
/** Bytes re-read before the new ones, to notice a log that was rewritten. */
const OVERLAP_BYTES = 512
const MAX_BUFFERED_LOGS = 16
const PRUNE_INTERVAL_MS = 5 * 60_000
const MAX_SEEN_BYTES_ENTRIES = 256
const LOG_WRITING_PATH = /^\/(range(\/|$)|testing\/|snapshots\/|vm\/)/

type ActiveLog = { id: string; bytes: number }

type LoopState = {
  started: boolean
  timer?: ReturnType<typeof setInterval>
  tick?: () => void
  awakeUntil: number
  idlePasses: number
  nextIdleProbeAt: number
}

const g = globalThis as typeof globalThis & { __luxDeployLogClock?: LoopState }
const loop = (g.__luxDeployLogClock ??= { started: false, awakeUntil: 0, idlePasses: 0, nextIdleProbeAt: 0 })

const seenBytes = new Map<string, number>()
const buffered = new Map<string, Buffer>()
let passRunning = false
let activeOpMissing = false
let suffixOpMissing = false
let consecutiveFailures = 0
let nextProbeAt = 0
let lastPruneAt = 0

function setBounded<V>(map: Map<string, V>, key: string, value: V, max: number): void {
  map.delete(key)
  map.set(key, value)
  while (map.size > max) {
    const oldest = map.keys().next()
    if (oldest.done) break
    map.delete(oldest.value)
  }
}

export function pruneDeployLogClocksIfDue(now = Date.now()): boolean {
  if (now - lastPruneAt < PRUNE_INTERVAL_MS) return false
  lastPruneAt = now
  pruneDeployLogClocks()
  return true
}

/** Poll quickly for a while because a deploy log is about to change. */
export function wakeDeployLogClock(): void {
  loop.awakeUntil = Date.now() + WAKE_MS
  loop.idlePasses = 0
  loop.nextIdleProbeAt = 0
  loop.tick?.()
}

onInvalidation("deploy-start", "deploy-log-clock", wakeDeployLogClock)
onInvalidation("ludus-write", "deploy-log-clock", (path) => {
  if (LOG_WRITING_PATH.test(path)) wakeDeployLogClock()
})

/** Delay after `idlePasses` consecutive passes that found no active log. */
export function deployLogClockIdleDelayMs(idlePasses: number): number {
  if (idlePasses <= 0) return 0
  return Math.min(POLL_MS * 2 ** Math.min(idlePasses, 5), IDLE_MAX_POLL_MS)
}

/** @internal test helper */
export function resetDeployLogClockRecorderStateForTest(): void {
  seenBytes.clear()
  buffered.clear()
  if (loop.timer) clearInterval(loop.timer)
  Object.assign(loop, { started: false, timer: undefined, tick: undefined, awakeUntil: 0, idlePasses: 0, nextIdleProbeAt: 0 })
  passRunning = false
  activeOpMissing = false
  suffixOpMissing = false
  lastPruneAt = 0
  consecutiveFailures = 0
  nextProbeAt = 0
}

function parseActive(text: string): ActiveLog[] {
  const out: ActiveLog[] = []
  for (const line of text.split("\n")) {
    const parts = line.trim().split("\t")
    const id = parts[0] ?? ""
    const bytes = Number(parts[1])
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(id)) continue
    if (!Number.isFinite(bytes) || bytes < 0) continue
    out.push({ id, bytes })
  }
  return out
}

async function listActiveLogs(): Promise<ActiveLog[]> {
  const settings = getSettings()
  if (!settings.sshHost?.trim() || !isRootProxmoxSshConfigured(settings)) return []
  const { user, password } = privilegedSshAccount(settings)
  const port = settings.sshPort ?? 22
  if (!activeOpMissing) {
    try {
      const out = await sshExec(settings.sshHost, port, user, password, [
        "range-log",
        "active",
        String(ACTIVE_AGE_SEC),
      ], { idempotent: true })
      return parseActive(out)
    } catch (err) {
      const msg = err instanceof Error ? err.message : ""
      if (/range-log/.test(msg)) activeOpMissing = true
      else throw err
    }
  }
  if (user === "root") {
    const out = await sshExec(
      settings.sshHost,
      port,
      user,
      password,
      `now=$(date +%s); for log in /opt/ludus/ranges/*/ansible.log; do [ -f "$log" ] || continue; mt=$(stat -c %Y "$log" 2>/dev/null || echo 0); age=$((now - mt)); [ "$age" -le ${ACTIVE_AGE_SEC} ] || continue; id=$(basename "$(dirname "$log")"); bytes=$(stat -c %s "$log" 2>/dev/null || echo 0); printf '%s\\t%s\\n' "$id" "$bytes"; done`,
      { elevate: false, idempotent: true },
    )
    return parseActive(out)
  }
  return []
}

type ReadResult = { text: string | null; failed: boolean }
type Exec = (args: string[], raw?: boolean) => Promise<string>

/** Decoded text only round-trips to the same bytes when the log is valid UTF-8. */
function exactBytes(text: string): Buffer | null {
  return text.includes("\uFFFD") ? null : Buffer.from(text, "utf8")
}

function remember(rangeId: string, content: Buffer | null): void {
  if (content && content.length > 0 && content.length <= MAX_LOG_CHARS) {
    setBounded(buffered, rangeId, content, MAX_BUFFERED_LOGS)
  } else {
    buffered.delete(rangeId)
  }
}

/** The whole log from a tail read, or null when a full read is needed. */
async function readAppended(exec: Exec, rangeId: string, bytes: number): Promise<string | null> {
  const prev = buffered.get(rangeId)
  if (!prev || suffixOpMissing || bytes <= prev.length || bytes > MAX_LOG_CHARS) return null
  // Start on a line boundary so the overlap never splits a character.
  let start = Math.max(0, prev.length - OVERLAP_BYTES)
  if (start > 0) {
    const newline = prev.lastIndexOf(10, start)
    if (newline >= 0 && prev.length - newline <= 16 * OVERLAP_BYTES) start = newline + 1
    while (start < prev.length && (prev[start] & 0xc0) === 0x80) start++
  }
  if (start >= prev.length) return null
  let tail: string
  try {
    tail = await exec(["range-log", "suffix", rangeId, String(start + 1), String(MAX_READ_BYTES)], true)
  } catch (err) {
    if (err instanceof Error && /range-log/.test(err.message)) suffixOpMissing = true
    return null
  }
  const chunk = exactBytes(tail)
  const overlap = prev.subarray(start)
  if (!chunk || chunk.length < overlap.length || !chunk.subarray(0, overlap.length).equals(overlap)) return null
  const content = Buffer.concat([prev, chunk.subarray(overlap.length)])
  remember(rangeId, content)
  return content.toString("utf8")
}

async function readLog(rangeId: string, bytes: number): Promise<ReadResult> {
  const settings = getSettings()
  if (!settings.sshHost?.trim() || !isRootProxmoxSshConfigured(settings)) return { text: null, failed: false }
  const { user, password } = privilegedSshAccount(settings)
  const exec: Exec = (args, raw) =>
    sshExec(settings.sshHost, settings.sshPort ?? 22, user, password, args, { idempotent: true, raw })
  try {
    let content = await readAppended(exec, rangeId, bytes)
    if (content === null) {
      content = await exec(["range-log", "read", rangeId], true)
      remember(rangeId, exactBytes(content))
    }
    content = content.trim()
    if (!content) return { text: null, failed: false }
    if (content.length > MAX_LOG_CHARS) return { text: null, failed: false }
    return { text: content, failed: false }
  } catch {
    return { text: null, failed: true }
  }
}

async function recordOne(rangeId: string, bytes: number, observedAtMs: number): Promise<"stamped" | "skipped" | "failed"> {
  const { text, failed } = await readLog(rangeId, bytes)
  if (failed) return "failed"
  if (text == null) return "skipped"
  const raw = omitBlankLogLines(splitLogText(text))
  if (raw.length === 0) return "skipped"
  const generations = listDeployLogClocks(rangeId)
  let best: { id: string; entries: ReturnType<typeof listDeployLogClocks>[number]["entries"] } | null = null
  let bestN = 0
  for (const generation of generations) {
    const n = deployLogClockPrefix(raw, generation.entries)
    if (n !== generation.entries.length || n === 0) continue
    if (n > bestN) {
      best = generation
      bestN = n
    }
  }
  const extended = extendDeployLogClock(best?.entries ?? [], raw, observedAtMs)
  if (extended.fresh || !best) {
    saveDeployLogClock(rangeId, newDeployLogClockId(), extended.entries)
    return "stamped"
  }
  if (extended.entries.length !== best.entries.length) {
    saveDeployLogClock(rangeId, best.id, extended.entries)
  }
  return "stamped"
}

export async function recordActiveDeployLogs(): Promise<{ failed: boolean; active: number }> {
  const active = await listActiveLogs()
  for (const id of buffered.keys()) {
    if (!active.some((row) => row.id === id)) buffered.delete(id)
  }
  if (active.length === 0) return { failed: false, active: 0 }
  await refreshLudusWallClockFromSsh()
  const observedAtMs = getLudusWallClockMs()
  let failed = false
  for (const row of active) {
    if (seenBytes.get(row.id) === row.bytes) continue
    const outcome = await recordOne(row.id, row.bytes, observedAtMs)
    if (outcome === "failed") failed = true
    // A skipped log (empty or oversized) reads the same until its size changes.
    else setBounded(seenBytes, row.id, row.bytes, MAX_SEEN_BYTES_ENTRIES)
  }
  return { failed, active: active.length }
}

export function startDeployLogClockLoop(): void {
  if (process.env.NEXT_PHASE === "phase-production-build" || process.env.npm_lifecycle_event === "build") return
  if (loop.started) return
  loop.started = true
  const tick = () => {
    if (passRunning) return
    if (Date.now() < nextProbeAt || Date.now() < loop.nextIdleProbeAt) return
    passRunning = true
    void (async () => {
      let failed = false
      let active = 0
      try {
        pruneDeployLogClocksIfDue()
        const result = await recordActiveDeployLogs()
        failed = result.failed
        active = result.active
      } catch (err) {
        failed = true
        console.warn("[deploy-log-clock]", err instanceof Error ? err.message : err)
      } finally {
        passRunning = false
        const now = Date.now()
        consecutiveFailures = failed ? consecutiveFailures + 1 : 0
        nextProbeAt = failed ? now + probeBackoffMs(consecutiveFailures) : 0
        loop.idlePasses = failed || active > 0 || now < loop.awakeUntil ? 0 : loop.idlePasses + 1
        // The tick fires every POLL_MS; aim slightly early so jitter does not skip one.
        const idleDelay = deployLogClockIdleDelayMs(loop.idlePasses)
        loop.nextIdleProbeAt = idleDelay ? now + idleDelay - POLL_MS / 2 : 0
      }
    })()
  }
  loop.tick = tick
  setTimeout(tick, 5_000)
  loop.timer = setInterval(tick, POLL_MS)
  loop.timer.unref?.()
}

export function ensureDeployLogClockLoopStarted(): void {
  startDeployLogClockLoop()
}
