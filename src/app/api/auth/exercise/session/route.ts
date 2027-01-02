import { NextRequest, NextResponse } from "next/server"
import { clearParticipantCookie, participantFromRequest } from "@/lib/exercise/platform/participant-session"

export async function GET(request: NextRequest) {
  const session = participantFromRequest(request)
  if (session) return NextResponse.json({ active: true, expiresAt: session.expiresAt })
  const response = NextResponse.json({ active: false }, { status: 401 })
  clearParticipantCookie(response)
  return response
}
