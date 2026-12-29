import { NextResponse, type NextRequest } from "next/server"
import { resolveSession } from "@/lib/session/session"
import { liveSessionIsAdmin } from "@/lib/session/session-admin-check"
import type { SSHCreds } from "@/lib/goad/goad-ssh"
import { resolveAdminImpersonationFromRequest } from "@/lib/admin/admin-impersonation-request"

export class LudushoundSshPasswordRequiredError extends Error {
  readonly status = 503

  constructor(message = "Log in with your SSH password before using LudusHound.") {
    super(message)
    this.name = "LudushoundSshPasswordRequiredError"
  }
}

export interface ResolveLudushoundSessionOptions {
  /**
   * Allow an admin session without `sshPassword` to use configured host SSH.
   * Only set for explicitly admin-only host operations — never per-user operations.
   */
  allowAdminHostFallback?: boolean
  /**
   * Set to `false` only for routes that do not perform SSH operations at all
   * (e.g. Ludus HTTP-only endpoints). Defaults to `true`.
   */
  requireSshCreds?: boolean
}

export async function resolveLudushoundSession(
  request: NextRequest,
  opts?: ResolveLudushoundSessionOptions,
) {
  const session = await resolveSession(request)
  if (!session) return null

  const isAdmin = await liveSessionIsAdmin(session)
  const imp = await resolveAdminImpersonationFromRequest(session, request)
  const apiKey = imp.apiKey || session.apiKey
  const impersonating = !!(isAdmin && imp.apiKey)

  const sshPassword = session.sshPassword?.trim() || ""
  let creds: SSHCreds | undefined
  if (impersonating) {
    // Admin impersonation: SSH as host account (same as GOAD), Ludus API as target user.
    creds = undefined
  } else if (sshPassword) {
    creds = { username: session.username, password: sshPassword }
  } else if (isAdmin && opts?.allowAdminHostFallback === true) {
    creds = undefined
  } else if (opts?.requireSshCreds === false) {
    creds = undefined
  } else {
    // Fail closed instead of falling back to host root SSH when a session lacks sshPassword.
    throw new LudushoundSshPasswordRequiredError()
  }

  return {
    session,
    creds,
    apiKey,
    isAdmin,
    impersonating,
    linuxUser: impersonating
      ? (imp.sshLogin || imp.ludusPrincipal || "").trim() || session.username
      : session.username,
  }
}

/** Route gate: 401 without a session, 503 when the session has no SSH password to act with. */
export async function requireLudushoundSession(request: NextRequest): Promise<
  | { ok: true; ctx: NonNullable<Awaited<ReturnType<typeof resolveLudushoundSession>>> }
  | { ok: false; response: NextResponse }
> {
  try {
    const ctx = await resolveLudushoundSession(request)
    if (ctx) return { ok: true, ctx }
    return { ok: false, response: NextResponse.json({ error: "Not authenticated" }, { status: 401 }) }
  } catch (err) {
    if (err instanceof LudushoundSshPasswordRequiredError) {
      return { ok: false, response: NextResponse.json({ error: err.message }, { status: err.status }) }
    }
    throw err
  }
}
