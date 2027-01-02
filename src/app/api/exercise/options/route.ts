import { NextRequest, NextResponse } from "next/server"
import { exerciseDisabledResponse } from "@/lib/exercise/enabled"
import { requireSession } from "@/lib/session/require-session"
import { resolveExerciseActor } from "@/lib/exercise/actor"
import { canActExerciseWide, canControlExercise } from "@/lib/exercise/access"
import { blueprintEstimate, loadExerciseSetupOptions } from "@/lib/exercise/options"
import { resolveExerciseLudusApiKey } from "@/lib/exercise/service-auth"
import { listExerciseMembershipsForUser } from "@/lib/exercise/store"

/**
 * GET /api/exercise/options
 *
 * Returns autopopulated Ludus users, installed blueprints (with training-range
 * prioritized), eligible existing ranges, collision-free range ID context,
 * scenarios, inject presets, live host resources, per-blueprint RAM/CPU estimates,
 * and live pre-flight readiness checks.
 */
export async function GET(request: NextRequest) {
  const gate = await requireSession(request)
  if (!gate.ok) return gate.response
  const disabled = exerciseDisabledResponse()
  if (disabled) return disabled

  const actor = await resolveExerciseActor(gate.session, request)
  const canControlAny =
    actor.isAdmin ||
    listExerciseMembershipsForUser(actor.username).some(
      (m) => canControlExercise(false, m.cell) && canActExerciseWide(false, m),
    )
  if (!canControlAny) {
    return NextResponse.json(
      { error: "Exercise setup options are restricted to exercise-wide control and LUX admins." },
      { status: 403 },
    )
  }

  const params = request.nextUrl.searchParams
  const blueprint = params.get("estimate")
  if (blueprint) {
    const apiKey = actor.isAdmin ? resolveExerciseLudusApiKey(gate.session.apiKey) : null
    if (!apiKey) return NextResponse.json({ error: "Only LUX admins can estimate a blueprint." }, { status: 403 })
    const estimate = await blueprintEstimate(blueprint, apiKey).catch(() => null)
    return NextResponse.json({ estimate: estimate ? { ramGb: estimate.ramGb, cpus: estimate.cpus, vmCount: estimate.vmCount } : null })
  }

  const options = await loadExerciseSetupOptions({
    background: params.get("background") === "1",
    isAdmin: actor.isAdmin,
    actorUsername: actor.username,
    fallbackAdminApiKey: actor.isAdmin ? gate.session.apiKey : undefined,
  })
  return NextResponse.json(options)
}
