import { NextRequest } from "next/server"
import { resolveSession } from "@/lib/session/session"
import { liveSessionIsAdmin } from "@/lib/session/session-admin-check"
import { resolveAdminImpersonationFromRequest } from "@/lib/admin/admin-impersonation-request"
import { ludusGet } from "@/lib/ludus/ludus-client"
import { getSettings } from "@/lib/settings/settings-store"
import { sshExec } from "@/lib/ssh/proxmox-ssh"
import { isRootProxmoxSshConfigured } from "@/lib/ssh/root-ssh-auth"
import { refreshLudusWallClockFromSsh } from "@/lib/ludus/ludus-wall-clock"
import { getCachedLudusWallHmsOrUtc } from "@/lib/ludus/ludus-wall-clock-bridge"
import { createDeployLogDedupe } from "@/lib/logs/deploy-log-sse-dedupe"
import {
  DEPLOY_LOG_ROTATE_COMMENT,
  formatDeployLogStreamCursor,
  parseStreamOffsetParam,
} from "@/lib/logs/deploy-log-stream-cursor"
import { readGoadLogTail } from "@/lib/logs/goad-log-tail-cache"
import { readLudusAnsibleLogMtimeMs } from "@/lib/goad/goad-ludus-reconcile"
import {
  deployLogLineHasLeadingWallTimestamp,
  omitBlankLogLines,
} from "@/lib/logs/log-line-timestamp"
import { safeClientError } from "@/lib/ui/safe-client-error"
import { splitLogText } from "@/lib/logs/strip-ansi"
import { denyExerciseRangeIfNeeded } from "@/lib/exercise/guard"


/** Read the GOAD ansible log (SSH-based). Returns new lines since lastLineCount. */
async function readGoadLog(
  settings: ReturnType<typeof getSettings>,
  rangeId: string,
  lastCount: number,
): Promise<{ lines: string[]; newCount: number }> {
  if (!settings.sshHost || !isRootProxmoxSshConfigured(settings)) return { lines: [], newCount: lastCount }
  const safeRange = rangeId.replace(/[^a-zA-Z0-9_-]/g, "")
  const tail = await readGoadLogTail(safeRange, async () => {
    const content = await sshExec(
      settings.sshHost, settings.sshPort,
      settings.proxmoxSshUser || "root", settings.proxmoxSshPassword || "",
      ["range-log", "read", safeRange],
    )
    return omitBlankLogLines(splitLogText(content))
  })
  if (!tail.ok) return { lines: [], newCount: lastCount }
  const effectiveLast = tail.lines.length < lastCount ? 0 : lastCount
  return { lines: tail.lines.slice(effectiveLast), newCount: tail.lines.length }
}

/** Abortable poll delay so a cancelled stream stops without waiting the interval. */
function pollDelay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve()
      return
    }
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      signal.removeEventListener("abort", onAbort)
      resolve()
    }
    signal.addEventListener("abort", onAbort, { once: true })
  })
}

export async function GET(request: NextRequest) {
  const session = await resolveSession(request)
  if (!session) {
    return new Response("data: [ERROR] Not authenticated\n\n", { status: 401 })
  }

  const earlyRangeId = request.nextUrl.searchParams.get("rangeId") || ""
  const adminScopeEarly = request.nextUrl.searchParams.get("adminScope") === "1"
  if (earlyRangeId && !adminScopeEarly) {
    const denied = await denyExerciseRangeIfNeeded(session, request, earlyRangeId, false)
    if (denied) {
      const body = await denied.json().catch(() => ({ error: "Range logs are limited to LUX admins." })) as { error?: string }
      return new Response(`data: [ERROR] ${body.error || "Range logs are limited to LUX admins."}\n\n`, { status: 403 })
    }
  }

  const encoder = new TextEncoder()
  const searchParams = request.nextUrl.searchParams
  const userId = searchParams.get("user") || undefined
  // Explicit rangeId allows per-range log streaming in multi-range environments
  const rangeIdParam = searchParams.get("rangeId") || undefined
  // Explicit line offsets allow seamless resume across the 30-minute stream
  // rotation (or transient reconnect) without replaying earlier output.
  const hasExplicitOffset = searchParams.has("ludusOffset") || searchParams.has("goadOffset")
  const initialLudusOffset = parseStreamOffsetParam(searchParams.get("ludusOffset"))
  const initialGoadOffset = parseStreamOffsetParam(searchParams.get("goadOffset"))
  const initialWasDeploying = searchParams.get("wasDeploying") === "true"
  // When true (and not resuming from explicit offsets), skip all log lines that
  // already exist at stream-open time so only NEW lines are emitted.
  // Used by allow/deny operations to avoid flooding the panel with stale
  // deployment logs from a previous range deploy.
  const snapshotStart = !hasExplicitOffset && searchParams.get("snapshotStart") === "true"
  const settings = getSettings()

  // When adminScope=1, verify the caller is an admin and use their own session
  // API key (ignoring any active impersonation cookie). Used by Admin Shared
  // Services log streaming so impersonating another user does not break logs.
  const adminScope = searchParams.get("adminScope") === "1"
  let effectiveApiKey: string
  if (adminScope) {
    if (!(await liveSessionIsAdmin(session))) {
      return new Response("data: [ERROR] Admin access required\n\n", { status: 403 })
    }
    effectiveApiKey = session.apiKey
  } else {
    // Use the impersonated user's API key when an admin is impersonating; falls
    // back to the session's own key. Both apiKey and userId from cookie.
    const { apiKey: impersonateApiKey } = await resolveAdminImpersonationFromRequest(session, request)
    effectiveApiKey = impersonateApiKey || session.apiKey
  }

  // A client cancel (new stream, navigation) flips this controller so the poll
  // loop stops without waiting for the next interval or an in-flight read.
  const stopController = new AbortController()
  request.signal.addEventListener("abort", () => stopController.abort(), { once: true })

  const stream = new ReadableStream({
    async start(controller) {
      const send = (prefix: string, data: string, stamp: string) => {
        try {
          // Prepend a timestamp to human-readable log lines; leave control
          // messages (STATE / DONE / ERROR) unmodified so the client can parse them.
          // Stamp uses Ludus-host POSIX instant when SSH `date +%s` succeeded this poll,
          // formatted in `process.env.TZ` (default America/New_York).
          const payload = (prefix === "LUDUS" || prefix === "GOAD")
            ? `[${prefix}] [${stamp}] ${data}`
            : `[${prefix}] ${data}`
          const frame = payload.replace(/\r\n/g, "\n").replace(/\n/g, "\ndata: ")
          controller.enqueue(encoder.encode(`data: ${frame}\n\n`))
        } catch {
          // Controller already closed (client disconnected)
        }
      }

      const sendLudusOrGoadLine = (prefix: "LUDUS" | "GOAD", line: string, stamp: string) => {
        try {
          const t = line.trimStart()
          const payload = deployLogLineHasLeadingWallTimestamp(line)
            ? `[${prefix}] ${line}`
            : `[${prefix}] [${stamp}] ${line}`
          const frame = payload.replace(/\r\n/g, "\n").replace(/\n/g, "\ndata: ")
          controller.enqueue(encoder.encode(`data: ${frame}\n\n`))
        } catch {
          /* controller closed */
        }
      }

      // Comment frame so nginx and the browser see bytes before the first
      // Ludus poll. An empty stream is closed and retried as a "blip".
      try {
        controller.enqueue(encoder.encode(": ok\n\n"))
      } catch {
        return
      }

      // Ansible can block the first log poll for a long time. A comment frame
      // keeps the proxy from closing the stream. A `data:` frame would show
      // up in Range Activity as a log line.
      const heartbeat = setInterval(() => {
        try {
          controller.enqueue(encoder.encode(": ping\n\n"))
        } catch {
          clearInterval(heartbeat)
        }
      }, 2000)

      try {
        let lastLudusCount = initialLudusOffset
        let lastGoadCount = initialGoadOffset
        let emittedCursor = ""
        let firstPoll = true
        let rangeId = rangeIdParam || ""
        const streamMaxMs = Number(process.env.LOG_STREAM_MAX_MS ?? String(30 * 60 * 1000))
        const streamDeadline = Date.now() + (Number.isFinite(streamMaxMs) && streamMaxMs > 0 ? streamMaxMs : 30 * 60 * 1000)
        let pollIdx = 0
        let streamDone = false

        const sendCursor = () => {
          const id = formatDeployLogStreamCursor({
            ludusOffset: lastLudusCount,
            goadOffset: lastGoadCount,
          })
          if (id === emittedCursor) return
          emittedCursor = id
          try {
            controller.enqueue(encoder.encode(`id: ${id}\n\n`))
          } catch {
            /* controller closed */
          }
        }

        // Warmup: don't terminate just because the range isn't DEPLOYING yet on
        // the first few checks.  GOAD's install flow creates the workspace first
        // then runs `ludus range deploy` internally — the range may be in ERROR
        // (empty, no VMs) or SUCCESS for several minutes before transitioning to
        // DEPLOYING.  We allow up to WARMUP_POLLS iterations (each 2 s) before
        // giving up if DEPLOYING never appears.
        const WARMUP_POLLS = 150  // 5 min warmup window
        let warmupRemaining  = WARMUP_POLLS
        let wasDeploying     = initialWasDeploying
        /** Require consecutive polls not deploying before [DONE] (avoids one-poll flicker mid-GOAD). */
        let nonDeployingAfterWasDeploying = 0
        let lastEmittedState = ""

        // Quiet periods are normal. Ansible's SSH/WinRM wait_for updates one line
        // in place (NUL/CR, no new newline) for up to 900s. Treating that as a
        // dead deploy and POSTing /range/abort closed the UI and could mark the
        // range failed while the playbook was still cloning VMs.
        const IDLE_TIMEOUT_MS = 10 * 60 * 1000
        let lastActivityAt = Date.now()
        let lastLogBytes = -1
        const deployDedupe = createDeployLogDedupe()

        /** Client may abort SSE (new stream, navigation) before next poll sees SUCCESS. */
        const tryEmitTerminalDone = async (reason: string) => {
          if (streamDone || !wasDeploying || !rangeId) return
          const rangeQuery = `?rangeID=${encodeURIComponent(rangeId)}`
          const snapshot = getCachedLudusWallHmsOrUtc()
          const fr = await ludusGet<{ rangeState: string }>(`/range${rangeQuery}`, { apiKey: effectiveApiKey })
          const s = fr.data?.rangeState
          if (s && s !== "DEPLOYING" && s !== "WAITING") {
            send("DONE", s, snapshot)
            streamDone = true
          }
        }

        const pollIntervalMs = (idleMs: number): number => {
          if (idleMs < 60_000) return 2000
          if (idleMs < 5 * 60_000) return 5000
          return 10_000
        }

        while (Date.now() < streamDeadline) {
          pollIdx++
          if (stopController.signal.aborted) {
            await tryEmitTerminalDone("request-aborted")
            break
          }

          const rangeQuery = rangeId
            ? `?rangeID=${encodeURIComponent(rangeId)}`
            : userId
              ? `?userID=${encodeURIComponent(userId)}`
              : ""
          const logPath = `/range/logs${rangeQuery}`

          // The SSH clock sample must not hold the first log bytes. Stamp with
          // the last known Ludus time (or UTC) and refresh the clock in the background.
          void refreshLudusWallClockFromSsh()
          const pollResults = await Promise.allSettled([
            ludusGet<{ cursor: number; result: string }>(logPath, { apiKey: effectiveApiKey }),
            ludusGet<{ rangeState: string; rangeID?: string }>(
              `/range${rangeQuery}`,
              { apiKey: effectiveApiKey },
            ),
          ])
          if (stopController.signal.aborted) {
            await tryEmitTerminalDone("request-aborted")
            break
          }
          const pollStamp = getCachedLudusWallHmsOrUtc()
          const logRead = pollResults[0]!
          const rangeRead = pollResults[1]!

          // ── Ludus range logs ───────────────────────────────────────────────
          if (logRead.status === "fulfilled") {
            const result = logRead.value
            if (result.data) {
              const logText = result.data.result || ""
              if (logText.length !== lastLogBytes) {
                lastActivityAt = Date.now()
                lastLogBytes = logText.length
              }
              const allLines = omitBlankLogLines(splitLogText(logText))
              if (allLines.length < lastLudusCount) {
                lastLudusCount = 0
              }
              if (firstPoll && hasExplicitOffset && lastLudusCount > 0) {
                const seedStart = Math.max(0, lastLudusCount - 200)
                for (let i = seedStart; i < lastLudusCount; i++) {
                  deployDedupe.remember(allLines[i] ?? "")
                }
              }
              const newLines = allLines.slice(lastLudusCount)
              lastLudusCount = allLines.length

              if (firstPoll && snapshotStart) {
                // Skip all pre-existing lines — only stream new content from here on.
                // This prevents allow/deny operations from flooding the panel with
                // stale deployment logs that were written before this stream opened.
                firstPoll = false
              } else {
                firstPoll = false
                // One clock for the whole poll. Ludus text has no per-line times,
                // and spreading a batch backward made skips look one second long.
                for (let i = 0; i < newLines.length; i++) {
                  const out = newLines[i] ?? ""
                  sendLudusOrGoadLine("LUDUS", out, pollStamp)
                  deployDedupe.remember(out)
                }
                if (newLines.length > 0) lastActivityAt = Date.now()
              }
            } else if (result.error) {
              send("ERROR", safeClientError(result.error, "Failed to fetch range logs"), pollStamp)
              streamDone = true
              break
            }
          } else {
            send("ERROR", safeClientError(logRead.reason, "Failed to fetch range logs"), pollStamp)
            streamDone = true
            break
          }

          // ── Check range state + get rangeID for GOAD log path ─────────────
          const state = rangeRead.status === "fulfilled" ? rangeRead.value.data?.rangeState : undefined
          if (rangeRead.status === "fulfilled" && !rangeId && rangeRead.value.data?.rangeID) {
            rangeId = rangeRead.value.data.rangeID
          }

          // ── Emit state changes so the client doesn't need a separate poll ──
          if (state && state !== lastEmittedState) {
            send("STATE", state, pollStamp)
            lastEmittedState = state
          }

          // ── GOAD ansible logs (SSH) ─────────────────────────────────────────
          if (rangeId) {
            const goadResult = await readGoadLog(settings, rangeId, lastGoadCount)
            lastGoadCount = goadResult.newCount
            const skipGoadBackfill = snapshotStart && pollIdx === 1
            if (!skipGoadBackfill) {
              for (const line of goadResult.lines) {
                if (deployDedupe.isDuplicate(line)) continue
                sendLudusOrGoadLine("GOAD", line, pollStamp)
                deployDedupe.remember(line)
              }
            }
            if (!skipGoadBackfill && goadResult.lines.length > 0) lastActivityAt = Date.now()
          }

          sendCursor()

          // ── Termination logic ──────────────────────────────────────────────
          if (state === "DEPLOYING" || state === "WAITING") {
            wasDeploying = true
            nonDeployingAfterWasDeploying = 0
            warmupRemaining = WARMUP_POLLS  // reset warmup every time we see DEPLOYING
            // A quiet log is not a dead deploy. wait_for can sit for 15 minutes
            // without a new line. Do not abort and do not send [DONE] while
            // Ludus still reports DEPLOYING — that closed the pane and left
            // the playbook running. The stream deadline still caps the connection.
            if (Date.now() - lastActivityAt > IDLE_TIMEOUT_MS) {
              const mtime = rangeId ? await readLudusAnsibleLogMtimeMs(rangeId) : null
              if (mtime != null && Date.now() - mtime < IDLE_TIMEOUT_MS) {
                lastActivityAt = Date.now()
              }
            }
          } else if (state) {
            // A playbook can still be writing after Ludus has left DEPLOYING
            // (or never flipped the badge). Keep the live pane up while lines arrive.
            const recentlyActive = Date.now() - lastActivityAt < 30_000
            if (wasDeploying) {
              if (recentlyActive) {
                nonDeployingAfterWasDeploying = 0
              } else {
                nonDeployingAfterWasDeploying++
                if (nonDeployingAfterWasDeploying >= 2) {
                  send("DONE", state, pollStamp)
                  streamDone = true
                  break
                }
              }
            } else if (recentlyActive) {
              warmupRemaining = WARMUP_POLLS
            } else {
            // During warmup we intentionally do NOT exit immediately on ERROR/ABORTED.
            // GOAD deployments leave the range in ERROR (empty, no VMs) for several
            // minutes while it sets up the workspace and before `ludus range deploy`
            // starts.  Exiting early here would kill the stream before any useful
            // logs arrive.  We just count down the warmup and give up only if
            // DEPLOYING never appears within the window.
            //
            // Exception: testing-mode ops (snapshot/revert) never enter DEPLOYING.
            // Once at least 10 s have elapsed since stream start and no log activity
            // has been seen for 3 min, close the stream rather than waiting the full
            // 5-min warmup.  This gives the UI timely "Done" feedback after the
            // Proxmox jobs finish without cutting off GOAD's long pre-DEPLOYING phase.
            const idleMs = Date.now() - lastActivityAt
            const elapsed = (WARMUP_POLLS - warmupRemaining) * 2000
            if (elapsed > 10_000 && idleMs > 3 * 60_000) {
              send("DONE", state, pollStamp)
              streamDone = true
              break
            }
            warmupRemaining--
            if (warmupRemaining <= 0) {
              send("DONE", state, pollStamp)
              streamDone = true
              break
            }
            }
          }

          const idleMs = Date.now() - lastActivityAt
          const remainingMs = streamDeadline - Date.now()
          if (remainingMs <= 0) break
          await pollDelay(Math.min(pollIntervalMs(idleMs), remainingMs), stopController.signal)
        }
        await tryEmitTerminalDone("after-loop")
        if (!streamDone && !stopController.signal.aborted) {
          try {
            const id = formatDeployLogStreamCursor({
              ludusOffset: lastLudusCount,
              goadOffset: lastGoadCount,
            })
            controller.enqueue(encoder.encode(`id: ${id}\n${DEPLOY_LOG_ROTATE_COMMENT}\n\n`))
          } catch {
            /* controller closed */
          }
        }
      } catch (err) {
        send("ERROR", safeClientError(err, "Stream error"), getCachedLudusWallHmsOrUtc())
      } finally {
        clearInterval(heartbeat)
        try { controller.close() } catch { /* already closed */ }
      }
    },
    cancel() {
      stopController.abort()
    },
  })

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      "X-Accel-Buffering": "no",
    },
  })
}
