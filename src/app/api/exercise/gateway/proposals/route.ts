import { NextRequest, NextResponse } from "next/server"
import { exerciseDisabledResponse } from "@/lib/exercise/enabled"
import { authenticateGatewayToken, submitGatewayProposal } from "@/lib/exercise/gateway-store"
import { isExerciseGatewayKind } from "@/lib/exercise/types"

function bearerToken(request: NextRequest): string {
  const header = request.headers.get("authorization") || ""
  if (header.toLowerCase().startsWith("bearer ")) {
    return header.slice(7).trim()
  }
  return (request.headers.get("x-gateway-token") || "").trim()
}

/**
 * Token-authenticated proposal submission endpoint for the external Gateway mini PC.
 * Enforces unplug switch, allowed kinds, payload byte cap, and hourly rate cap.
 * Proposals land in pending inbox for White Cell / Admin review — never auto-applied.
 */
export async function POST(request: NextRequest) {
  const auth = authenticateGatewayToken(bearerToken(request))
  if (!auth.ok) {
    if (auth.status === 403) {
      return NextResponse.json({ error: auth.error }, { status: 403 })
    }
    return NextResponse.json({ error: auth.error }, { status: 401 })
  }
  const disabled = exerciseDisabledResponse()
  if (disabled) return disabled

  let body: {
    exerciseId?: unknown
    kind?: unknown
    title?: unknown
    summary?: unknown
    payloadText?: unknown
  }
  try {
    body = (await request.json()) as typeof body
  } catch {
    return NextResponse.json({ error: "Invalid JSON body." }, { status: 400 })
  }

  if (!isExerciseGatewayKind(body.kind)) {
    return NextResponse.json({ error: "kind must be scenario, inject, or ability." }, { status: 400 })
  }
  if (typeof body.payloadText !== "string" || !body.payloadText.trim()) {
    return NextResponse.json({ error: "payloadText is required." }, { status: 400 })
  }

  try {
    const proposal = submitGatewayProposal({
      gateway: auth.gateway,
      exerciseId: typeof body.exerciseId === "string" && body.exerciseId.trim() ? body.exerciseId.trim() : null,
      kind: body.kind,
      title: typeof body.title === "string" ? body.title : "",
      summary: typeof body.summary === "string" ? body.summary : "",
      payloadText: body.payloadText,
    })
    return NextResponse.json({ proposal }, { status: 201 })
  } catch (err) {
    const message = err instanceof Error ? err.message : "Could not accept proposal."
    const status = /rate cap|exceeds gateway cap|not permitted/i.test(message) ? 429 : 400
    return NextResponse.json({ error: message }, { status })
  }
}
