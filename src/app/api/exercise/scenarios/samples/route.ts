import { NextResponse, type NextRequest } from "next/server"
import { resolveExerciseActor } from "@/lib/exercise/actor"
import { addBundledScenario, listBundledScenarios } from "@/lib/exercise/bundled-scenarios"
import { exerciseDisabledResponse } from "@/lib/exercise/enabled"
import { listExerciseMembershipsForUser } from "@/lib/exercise/store"
import { logLuxRouteAction } from "@/lib/lux/lux-api-audit"
import { parseJsonBody, requireSession } from "@/lib/session/require-session"

async function gate(request: NextRequest) {
  const auth = await requireSession(request)
  if (!auth.ok) return auth.response
  const disabled = exerciseDisabledResponse()
  if (disabled) return disabled
  const actor = await resolveExerciseActor(auth.session, request)
  if (!actor.isAdmin && !listExerciseMembershipsForUser(actor.username).some((m) => m.cell === "control" && !m.slotId)) {
    return NextResponse.json({ error: "Scenarios are restricted to exercise control and admins." }, { status: 403 })
  }
  return { actor, session: auth.session }
}

export async function GET(request: NextRequest) {
  const g = await gate(request)
  if (g instanceof NextResponse) return g
  return NextResponse.json({ samples: listBundledScenarios() })
}

/** Samples ship with LUX, so exercise control may add them even when they carry custom checks. */
export async function POST(request: NextRequest) {
  const g = await gate(request)
  if (g instanceof NextResponse) return g
  const body = await parseJsonBody<{ id?: unknown }>(request)
  try {
    const scenario = addBundledScenario(String(body.id ?? ""), g.actor.username)
    logLuxRouteAction(request, g.session, { detail: `add_sample_scenario=${scenario.id}` })
    return NextResponse.json({ scenario })
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : "Could not add that sample." }, { status: 400 })
  }
}
