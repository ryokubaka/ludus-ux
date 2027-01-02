import "server-only"

import { cookies } from "next/headers"
import { NextResponse, type NextRequest } from "next/server"
import { markRouteDynamic } from "@/lib/core/mark-route-dynamic"
import { checkRateLimit } from "@/lib/core/rate-limit"
import {
  PARTICIPANT_COOKIE,
  PARTICIPANT_COOKIE_SECURE,
  PARTICIPANT_SESSION_PREFIX,
  exerciseIdFromApiPath,
  participantMayCallApi,
} from "@/lib/exercise/platform/access-policy"
import { readParticipantSession, type ParticipantSession } from "@/lib/exercise/platform/accounts"
import type { ResolvedSession } from "@/lib/session/session-edge"
import { getSettings } from "@/lib/settings/settings-store"

const READS_PER_MINUTE = 600
const WRITES_PER_MINUTE = 60

function toResolved(p: ParticipantSession): ResolvedSession {
  return {
    sessionId: `${PARTICIPANT_SESSION_PREFIX}${p.sessionId}`,
    username: p.username,
    isAdmin: false,
    loginAt: new Date(p.createdAt).toISOString(),
    apiKey: "",
  }
}

export function participantFromRequest(request: NextRequest): ParticipantSession | null {
  const token = request.cookies?.get(PARTICIPANT_COOKIE)?.value
  if (!token || !getSettings().exerciseEnabled) return null
  return readParticipantSession(token)
}

/** The session an exercise-only account gets on this request, or null when it has none here. */
export function participantGate(
  request: NextRequest,
): { ok: true; session: ResolvedSession } | { ok: false; response: NextResponse } | null {
  const pathname = request.nextUrl?.pathname
  if (!pathname || !participantMayCallApi(pathname, request.method)) return null
  const participant = participantFromRequest(request)
  if (!participant) return null
  const named = exerciseIdFromApiPath(pathname)
  if (named && named !== participant.exerciseId) {
    return { ok: false, response: NextResponse.json({ error: "Exercise not found" }, { status: 404 }) }
  }
  const read = request.method === "GET" || request.method === "HEAD"
  const rate = checkRateLimit(`exapi:${read ? "r" : "w"}:${participant.accountId}`, read ? READS_PER_MINUTE : WRITES_PER_MINUTE, 60_000)
  if (!rate.allowed) {
    return {
      ok: false,
      response: NextResponse.json(
        { error: "Too many requests. Wait a moment and try again." },
        { status: 429, headers: { "Retry-After": String(rate.retryAfterSec ?? 60) } },
      ),
    }
  }
  return { ok: true, session: toResolved(participant) }
}

export async function getLayoutParticipant(): Promise<ParticipantSession | null> {
  await markRouteDynamic()
  const token = (await cookies()).get(PARTICIPANT_COOKIE)?.value
  if (!token || !getSettings().exerciseEnabled) return null
  return readParticipantSession(token)
}

export function setParticipantCookie(response: NextResponse, token: string, expiresAt: number): void {
  response.cookies.set(PARTICIPANT_COOKIE, token, {
    httpOnly: true,
    sameSite: "lax",
    path: "/",
    maxAge: Math.max(0, Math.floor((expiresAt - Date.now()) / 1000)),
    secure: PARTICIPANT_COOKIE_SECURE,
  })
}

export function clearParticipantCookie(response: NextResponse): void {
  setParticipantCookie(response, "", 0)
}
