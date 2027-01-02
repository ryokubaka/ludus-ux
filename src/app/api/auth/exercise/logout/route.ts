import { NextRequest, NextResponse } from "next/server"
import { PARTICIPANT_COOKIE } from "@/lib/exercise/platform/access-policy"
import { logoutParticipant, readParticipantSession } from "@/lib/exercise/platform/accounts"
import { clearParticipantCookie } from "@/lib/exercise/platform/participant-session"
import { clientIpFromRequest, logSecurityAudit } from "@/lib/session/security-audit-log"

export async function POST(request: NextRequest) {
  const token = request.cookies.get(PARTICIPANT_COOKIE)?.value
  const session = readParticipantSession(token)
  logoutParticipant(token)
  if (session) logSecurityAudit("logout", "success", { user: session.username, ip: clientIpFromRequest(request), reason: "exercise account" })
  const response = NextResponse.json({ ok: true })
  clearParticipantCookie(response)
  return response
}
