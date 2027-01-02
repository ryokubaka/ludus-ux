import { NextRequest, NextResponse } from "next/server"
import { exerciseDisabledResponse } from "@/lib/exercise/enabled"
import { authenticateGatewayToken, pullGatewayWork } from "@/lib/exercise/gateway-store"

function bearerToken(request: NextRequest): string {
  const header = request.headers.get("authorization") || ""
  if (header.toLowerCase().startsWith("bearer ")) {
    return header.slice(7).trim()
  }
  return (request.headers.get("x-gateway-token") || "").trim()
}

/**
 * Token-authenticated pull endpoint for the external Gateway mini PC.
 * Immediately returns 403 when the gateway has been unplugged in LUX.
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
  const work = pullGatewayWork(auth.gateway.id, 10)
  return NextResponse.json({
    gateway: {
      id: auth.gateway.id,
      name: auth.gateway.name,
      maxProposalsPerHour: auth.gateway.maxProposalsPerHour,
      maxPayloadBytes: auth.gateway.maxPayloadBytes,
      allowedKinds: auth.gateway.allowedKinds,
    },
    work,
  })
}
