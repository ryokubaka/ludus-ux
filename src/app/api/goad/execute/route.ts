import { NextRequest, NextResponse } from "next/server"
import { requestOriginAllowed } from "@/lib/core/request-origin"
import { resolveAdminImpersonationFromRequest } from "@/lib/admin/admin-impersonation-request"
import { streamGoadCommand, isGoadConfigured, readGoadRangeId, listGoadInstances, sshExecAsWorkspaceUser } from "@/lib/goad/goad-ssh"
import { createTask, appendLine, completeTask, getTask } from "@/lib/goad/goad-task-store"
import { goadLogShowsFailure } from "@/lib/goad/goad-task-outcome"
import { resolveSession, type ResolvedSession } from "@/lib/session/session"
import { denyExerciseRangeIfNeeded } from "@/lib/exercise/guard"
import { beginGoadRunRequest, isGoadRunRequestId, type GoadRunRequest } from "@/lib/goad/goad-run-requests"
import { registerCleanup, deregisterCleanup, invokeCleanup } from "@/lib/core/task-cleanup-registry"
import { refreshLudusWallClockFromSsh } from "@/lib/ludus/ludus-wall-clock"
import { filterLudusDeployTags } from "@/lib/ludus/ludus-deploy-tags"
import { clientIpFromRequest } from "@/lib/session/security-audit-log"
import { logAppEvent } from "@/lib/logs/app-log"
import {
  assertRouterTemplateReady,
} from "@/lib/ludus/ludus-router-template-assert"
import {
  routerTemplateBlockMessage,
} from "@/lib/ludus/ludus-router-template"
import { scheduleGoadDeployLinkage } from "@/lib/goad/goad-deploy-link"
import { stripRangeIdHostnames } from "@/lib/range/hostname-range-id"
import { assertGoadInstanceAccess, goadTargetInstanceIds } from "@/lib/goad/goad-instance-access"
import { liveSessionIsAdmin } from "@/lib/session/session-admin-check"
import { getInstanceRangeLocal } from "@/lib/goad/goad-instance-range-store"
import { hotcloneRangeGuard } from "@/lib/hotclone/guard"
import { ensureHotcloneOperator } from "@/lib/hotclone/hotclone-operator"


export async function POST(request: NextRequest) {
  const session = await resolveSession(request)
  // This route is excluded from src/proxy.ts so SSE streams are not buffered,
  // so enforce the same-origin CSRF gate here before processing the request.
  if (!requestOriginAllowed(request)) {
    return NextResponse.json({ error: "Cross-origin request blocked" }, { status: 403 })
  }
  if (!session) {
    return new Response("data: [ERROR] Not authenticated\n\n", {
      status: 401,
      headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" },
    })
  }

  if (!isGoadConfigured()) {
    return new Response(
      "data: [ERROR] GOAD SSH not configured. Set LUDUS_SSH_HOST in your environment.\n\n",
      {
        status: 200,
        headers: {
          "Content-Type": "text/event-stream",
          "Cache-Control": "no-cache",
          Connection: "keep-alive",
        },
      }
    )
  }

  const body = ((await request.json().catch(() => null)) ?? {}) as ExecuteBody

  // The id the browser knows this run by until it reads [TASKID].
  let run: GoadRunRequest | null = null
  if (body.requestId !== undefined) {
    run = isGoadRunRequestId(body.requestId) ? beginGoadRunRequest(session.username, body.requestId) : null
    if (!run) return runRefused("This run was stopped or already started.")
  }
  try {
    return await startGoadRun(request, session, body, run)
  } finally {
    run?.finish()
  }
}

interface ExecuteBody {
  args?: string
  /** Chosen by the client (`run-…`). Stop accepts it in place of the task id. */
  requestId?: unknown
  instanceId?: string
  /** apiKey is optional: when absent, the session cookie's impersonation key is used. */
  impersonateAs?: { username: string; apiKey?: string }
  /** Explicit rangeID to target — passed by the caller when a dedicated range
   *  is known up-front (e.g. new-instance flow where the range was pre-created). */
  rangeId?: string
  ludusDeployTags?: unknown
  ludusOnlyRoles?: unknown
  workspaceConfigYaml?: string
  /** Run the install as the dedicated hotclone Ludus user. Admin only. */
  hotcloneOperator?: boolean
}

function runRefused(message: string): Response {
  return new Response(`data: [ERROR] ${message}\n\n`, {
    status: 409,
    headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" },
  })
}

async function startGoadRun(
  request: NextRequest,
  session: ResolvedSession,
  body: ExecuteBody,
  run: GoadRunRequest | null,
): Promise<Response> {
  const { args, instanceId, impersonateAs, rangeId: bodyRangeId, ludusDeployTags: rawDeployTags, ludusOnlyRoles: rawOnlyRoles, workspaceConfigYaml } = body

  const ludusDeployTags =
    Array.isArray(rawDeployTags) && rawDeployTags.every((x) => typeof x === "string")
      ? filterLudusDeployTags(rawDeployTags as string[])
      : []

  if (bodyRangeId && bodyRangeId.trim()) {
    const exerciseDenied = await denyExerciseRangeIfNeeded(session, request, bodyRangeId, true)
    if (exerciseDenied) {
      return new Response("data: [ERROR] Exercise ranges cannot be modified via GOAD.\n\n", {
        status: 403,
        headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" },
      })
    }
  }

  const ludusOnlyRoles =
    Array.isArray(rawOnlyRoles) && rawOnlyRoles.every((x) => typeof x === "string")
      ? (rawOnlyRoles as string[]).map((r) => r.trim()).filter(Boolean)
      : []

  if (!args) {
    return new Response("data: [ERROR] No command args provided\n\n", {
      status: 200,
      headers: { "Content-Type": "text/event-stream" },
    })
  }

  // Impersonation: admin SSHes as root and runs commands via sudo.
  // Verify the caller is an admin before allowing impersonation.
  const isAdmin = await liveSessionIsAdmin(session)
  if (impersonateAs && !isAdmin) {
    return new Response("data: [ERROR] Admin session required for impersonation\n\n", {
      status: 403,
      headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" },
    })
  }

  for (const target of goadTargetInstanceIds(args, instanceId)) {
    if (await assertGoadInstanceAccess(session, request, target)) {
      return new Response("data: [ERROR] Forbidden\n\n", {
        status: 403,
        headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" },
      })
    }
  }

  // A ready Hot Clone source, or the target of a running Hot Clone deploy, takes no GOAD action.
  // The guard lets a source in `deploying` through: that is its own first install.
  const guardedRanges = new Set<string>()
  if (typeof bodyRangeId === "string" && bodyRangeId.trim()) guardedRanges.add(bodyRangeId.trim())
  for (const target of goadTargetInstanceIds(args, instanceId)) {
    const linked = getInstanceRangeLocal(target)
    if (linked) guardedRanges.add(linked)
  }
  for (const guardedRange of guardedRanges) {
    const guard = hotcloneRangeGuard(guardedRange, "goad_action")
    if (!guard.allowed) {
      return new Response(`data: [ERROR] ${guard.error}\n\n`, {
        status: guard.status,
        headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" },
      })
    }
  }

  // Defense-in-depth: check whether the session cookie carries an active
  // impersonation (set by /api/auth/impersonate POST).  This is the authoritative
  // source for the impersonation API key — the body's impersonateAs.apiKey is
  // omitted now that the client no longer stores apiKey in sessionStorage.
  const imp = await resolveAdminImpersonationFromRequest(session, request)
  const sshUser = (imp.sshLogin || imp.ludusPrincipal || "").trim()
  const sessionImpersonate =
    isAdmin && imp.apiKey && sshUser
      ? { username: sshUser, apiKey: imp.apiKey }
      : null

  // Merge body impersonation with cookie:
  //   - If body has both username + apiKey, use as-is (legacy callers).
  //   - If body has only username (apiKey stripped — no longer stored client-side),
  //     take the apiKey from the session cookie's impersonation state.
  //   - If no body impersonation at all, use the session cookie impersonation.
  const effectiveImpersonate = (() => {
    if (!impersonateAs) return sessionImpersonate
    if (impersonateAs.apiKey) return { username: impersonateAs.username, apiKey: impersonateAs.apiKey }
    // Body has username but no apiKey — fall back to cookie apiKey for this user.
    // If the cookie doesn't have an apiKey either, drop impersonation rather than
    // constructing an object with null apiKey (which would fail downstream type checks).
    const cookieApiKey = sessionImpersonate?.apiKey
    if (!cookieApiKey) return sessionImpersonate
    // Cookie carries POSIX sshLogin; UI may send Ludus principal in the body — keep sudo identity from cookie.
    const sudoIdentity =
      sessionImpersonate.username.trim() || impersonateAs.username.trim()
    return { username: sudoIdentity, apiKey: cookieApiKey }
  })()

  // A session without its own SSH password must not fall through to host root
  // credentials. Admin impersonation still connects as the host account.
  if (!effectiveImpersonate && !session.sshPassword?.trim()) {
    return new Response(
      "data: [ERROR] Log in with your SSH password before running GOAD.\n\n",
      {
        status: 503,
        headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" },
      },
    )
  }

  let goadImpersonate = effectiveImpersonate
  if (body.hotcloneOperator === true) {
    if (!isAdmin) {
      return new Response("data: [ERROR] Admin session required for the hotclone user\n\n", {
        status: 403,
        headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" },
      })
    }
    try {
      const operator = await ensureHotcloneOperator(session.apiKey)
      goadImpersonate = { username: operator.linuxUser, apiKey: operator.apiKey }
    } catch (err) {
      const message = err instanceof Error ? err.message : "Could not use the hotclone user"
      return new Response(`data: [ERROR] ${message}\n\n`, {
        status: 200,
        headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" },
      })
    }
  }

  // ── Determine the rangeId to inject as LUDUS_RANGE_ID ────────────────────
  // Priority: 1) explicit in request body (client passes instance.ludusRangeId)
  //           2) read from .goad_range_id file in workspace (existing instance)
  //           3) omit — no range scoping (falls back to user's default range)
  //
  // Built after `goadImpersonate` so `hotcloneOperator: true` runs workspace
  // mutations (such as writing `.goad_range_id`) as the `hotclone` Linux user
  // rather than the admin account, avoiding permission errors.
  const userCreds =
    session.sshPassword && session.username
      ? { username: session.username, password: session.sshPassword }
      : undefined
  const runAsOwner = (command: string) =>
    sshExecAsWorkspaceUser(request, session, command, userCreds, undefined, goadImpersonate?.username)

  let effectiveRangeId: string | undefined = bodyRangeId || undefined
  if (!effectiveRangeId && instanceId) {
    try {
      effectiveRangeId = (await readGoadRangeId(instanceId, undefined, runAsOwner)) ?? undefined
    } catch {
      // SSH unavailable — proceed without range targeting
    }
  }

  // Use the impersonated user's API key as LUDUS_API_KEY when impersonating,
  // so GOAD's `ludus` calls are authenticated as the correct user.
  const apiKey = (goadImpersonate?.apiKey || session?.apiKey) ?? null

  if (apiKey) {
    const router = await assertRouterTemplateReady(apiKey)
    if (!router.ok) {
      const msg = routerTemplateBlockMessage(router)
      return new Response(`data: [ERROR] ${msg}\n\n`, {
        status: 200,
        headers: {
          "Content-Type": "text/event-stream",
          "Cache-Control": "no-cache",
          Connection: "keep-alive",
        },
      })
    }
  }

  // Use the session's own credentials so GOAD runs as the logged-in user,
  // using their personal LUDUS_API_KEY and their own GOAD workspace.
  // When impersonating, creds are ignored — root SSH + sudo handles auth.
  const creds = (!goadImpersonate && session?.sshPassword)
    ? { username: session.username, password: session.sshPassword }
    : undefined

  // Task is attributed to the impersonated user so it appears in their history
  const taskOwner = goadImpersonate?.username ?? session?.username
  const deployCoversNetwork = ludusDeployTags.length > 0
    ? ludusDeployTags.includes("network")
    : ludusOnlyRoles.length === 0
  // Synchronous from here to `created`: a stop either lands before the task exists or finds it.
  if (run?.stopRequested()) return runRefused("Stopped before the GOAD task was created.")
  const taskId = createTask(args, instanceId, taskOwner, apiKey ?? undefined, deployCoversNetwork)
  run?.created(taskId)
  logAppEvent("goad_execute", `task=${taskId} instance=${instanceId ?? "none"}`, {
    username: session.username,
    ip: clientIpFromRequest(request),
    outcome: "success",
  })

  // Server-side range↔instance linkage (UI did this client-side; assistant skipped it).
  // Creates deploy handoff, polls for new workspace, set-range + chown + ownership.
  if (effectiveRangeId && taskOwner) {
    let beforeInstanceIds: string[] = []
    try {
      const listed = await listGoadInstances()
      beforeInstanceIds = listed.map((i) => i.instanceId)
    } catch {
      /* best-effort snapshot */
    }
    scheduleGoadDeployLinkage({
      taskId,
      rangeId: effectiveRangeId,
      username: taskOwner,
      apiKey,
      instanceId: typeof instanceId === "string" ? instanceId : undefined,
      beforeInstanceIds,
      runAsOwner,
    })
  }

  const encoder = new TextEncoder()

  const stream = new ReadableStream({
    async start(controller) {
      // Prime Ludus-host wall clock cache so GOAD log line timestamps match Range Logs.
      await refreshLudusWallClockFromSsh()

      let lineSerial = 0
      const send = (line: string) => {
        lineSerial++
        if (lineSerial % 32 === 0) void refreshLudusWallClockFromSsh()
        const out = appendLine(taskId, line)
        if (out != null) {
          try { controller.enqueue(encoder.encode(`data: ${out}\n\n`)) } catch {}
        }
      }

      // Emit task ID first so the client can resume after navigation
      try { controller.enqueue(encoder.encode(`data: [TASKID] ${taskId}\n\n`)) } catch {}

      let cleanup: (() => void) | undefined

      const closePromise = new Promise<void>((resolve) => {
        streamGoadCommand(
          args,
          apiKey,
          (line) => { send(line) },
          (code) => {
            deregisterCleanup(taskId)
            const logText = (getTask(taskId)?.lines ?? []).join("\n")
            const failed = goadLogShowsFailure(logText)
            const current = getTask(taskId)?.status
            if (failed) {
              completeTask(taskId, code === 0 ? 1 : code, "error")
            } else if (current === "running") {
              completeTask(taskId, code, code === 0 ? "completed" : "error")
            }
            send(`[EXIT] Command exited with code ${failed && code === 0 ? 1 : code}`)
            try { controller.close() } catch {}
            resolve()
          },
          (err) => {
            deregisterCleanup(taskId)
            completeTask(taskId, -1, "error")
            send(`[ERROR] ${err.message}`)
            try { controller.close() } catch {}
            resolve()
          },
          creds,
          goadImpersonate ?? undefined,
          taskOwner ?? undefined,
          effectiveRangeId,
          ludusDeployTags.length > 0 ? ludusDeployTags : undefined,
          typeof workspaceConfigYaml === "string" ? stripRangeIdHostnames(workspaceConfigYaml) : undefined,
          ludusOnlyRoles.length > 0 ? ludusOnlyRoles : undefined,
          isAdmin,
        ).then((fn) => {
          cleanup = fn
          // Register so the /stop endpoint can kill the process even after
          // the SSE client disconnects (sign-out, navigation, etc.)
          registerCleanup(taskId, fn)
        }).catch((err: unknown) => {
          deregisterCleanup(taskId)
          completeTask(taskId, -1, "error")
          send(`[ERROR] ${err instanceof Error ? err.message : "GOAD could not start."}`)
          try { controller.close() } catch {}
          resolve()
        })
      })

      request.signal.addEventListener("abort", () => {
        // Client disconnected (navigated away / closed tab).
        // Intentionally do NOT kill the SSH/ansible process — let it keep running.
        // Lines continue to flow into appendLine/goad-task-store so the task
        // completes normally.  The user can reconnect via resumeTask(taskId) on
        // the instance page (useGoadStream reads the persisted taskId from
        // sessionStorage and calls /api/goad/tasks/${id}/stream on mount).
        try { controller.close() } catch {}
      })

      await closePromise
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
