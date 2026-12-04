/**
 * GET /api/hotclone/jobs/[jobId]/stream — SSE (spec §4.3).
 *
 * Replays every stored line and control frame, then streams new ones. `[PING]`
 * every 15 s while the job is active. `[EXIT] <status>` ends the stream. A client
 * disconnect only unsubscribes; the job keeps running.
 *
 * `src/proxy.ts` excludes this path from its matcher, so the route authenticates itself.
 */
import type { NextRequest } from "next/server"
import { callerCanSeeJob, resolveCaller } from "@/lib/hotclone/access"
import { subscribeToJob } from "@/lib/hotclone/job-log"
import { getJob, isTerminalJobStatus } from "@/lib/hotclone/store"
import { resolveSession } from "@/lib/session/session"

const PING_MS = 15_000

function errorFrame(status: 401 | 404): Response {
  return new Response("data: [ERROR] Not found\n\n", {
    status,
    headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" },
  })
}

export async function GET(request: NextRequest, { params }: { params: Promise<{ jobId: string }> }) {
  const session = await resolveSession(request)
  if (!session) return errorFrame(401)
  const { jobId } = await params
  const job = getJob(jobId)
  if (!job || !callerCanSeeJob(await resolveCaller(session, request), job)) return errorFrame(404)

  const encoder = new TextEncoder()
  let cleanup = () => {}
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      let closed = false
      let unsubscribe = () => {}
      let ping: ReturnType<typeof setInterval> | null = null
      const send = (line: string) => {
        if (closed) return
        try {
          controller.enqueue(encoder.encode(`data: ${line}\n\n`))
        } catch {
          // The client went away.
        }
      }
      const close = () => {
        if (closed) return
        closed = true
        if (ping) clearInterval(ping)
        unsubscribe()
        try {
          controller.close()
        } catch {
          // Already closed.
        }
      }
      cleanup = close

      const current = getJob(jobId)
      unsubscribe = subscribeToJob(
        jobId,
        (line) => send(line),
        (status) => {
          send(`[EXIT] ${status}`)
          close()
        },
        { terminalStatus: current && isTerminalJobStatus(current.status) ? current.status : null },
      )
      if (!closed) {
        ping = setInterval(() => send("[PING]"), PING_MS)
        if (typeof ping === "object" && ping && "unref" in ping) ping.unref()
      }
      request.signal.addEventListener("abort", close)
    },
    cancel() {
      cleanup()
    },
  })

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
    },
  })
}
