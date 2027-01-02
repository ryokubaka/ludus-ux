import { NextRequest, NextResponse } from "next/server"
import { checkRateLimit } from "@/lib/core/rate-limit"
import { loginExerciseAccount } from "@/lib/exercise/platform/accounts"
import { setParticipantCookie } from "@/lib/exercise/platform/participant-session"
import { resolveSession } from "@/lib/session/session"
import { clientIpFromRequest, logSecurityAudit } from "@/lib/session/security-audit-log"
import { getSettings } from "@/lib/settings/settings-store"

/** A whole classroom can share one address. Guessing is limited per account. */
const IP_ATTEMPTS_PER_MINUTE = 300

export async function POST(request: NextRequest) {
  if (!getSettings().exerciseEnabled) {
    return NextResponse.json({ error: "The exercise module is disabled." }, { status: 404 })
  }
  const proto = request.headers.get("x-forwarded-proto")?.split(",")[0]?.trim().toLowerCase()
  if (process.env.NODE_ENV === "production" && proto !== "https" && request.nextUrl.protocol === "http:") {
    return NextResponse.json({ error: "Sign in over HTTPS." }, { status: 403 })
  }
  const ip = clientIpFromRequest(request)
  if (!checkRateLimit(`exlogin-ip:${ip}`, IP_ATTEMPTS_PER_MINUTE, 60_000).allowed) {
    logSecurityAudit("rate_limit", "blocked", { ip, reason: "exercise login" })
    return NextResponse.json({ error: "Too many sign-in attempts. Try again in a minute." }, { status: 429 })
  }
  if (await resolveSession(request)) {
    return NextResponse.json({ error: "Sign out of LUX before using an exercise account." }, { status: 409 })
  }
  const body = (await request.json().catch(() => ({}))) as { username?: unknown; password?: unknown } | null
  const username = typeof body?.username === "string" ? body.username.trim().toLowerCase().slice(0, 80) : ""
  const password = typeof body?.password === "string" ? body.password.trim() : ""
  if (!username || !password) return NextResponse.json({ error: "Enter your username and password." }, { status: 400 })

  const result = await loginExerciseAccount(username, password)
  if (!result.ok) {
    logSecurityAudit(result.status === 429 ? "rate_limit" : "login", result.status === 429 ? "blocked" : "failure", {
      user: username,
      ip,
      reason: "exercise account",
    })
    return NextResponse.json(
      { error: result.error },
      { status: result.status, headers: result.retryAfterSec ? { "Retry-After": String(result.retryAfterSec) } : undefined },
    )
  }
  logSecurityAudit("login", "success", { user: username, ip, reason: `exercise account ${result.session.exerciseId}` })
  const response = NextResponse.json({ ok: true, exerciseId: result.session.exerciseId })
  setParticipantCookie(response, result.token, result.session.expiresAt)
  return response
}
