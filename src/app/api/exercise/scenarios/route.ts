import { NextRequest, NextResponse } from "next/server"
import { exerciseDisabledResponse } from "@/lib/exercise/enabled"
import { parseJsonBody, requireSession } from "@/lib/session/require-session"
import { resolveExerciseActor } from "@/lib/exercise/actor"
import { canControlExercise } from "@/lib/exercise/access"
import {
  createExerciseScenarioVersion,
  listExerciseScenarios,
  reviewExerciseScenario,
  scenarioReviewDenial,
  scenarioUsesCustomScripts,
  seedDefaultTrainingScenario,
} from "@/lib/exercise/gateway-store"
import { DEFAULT_TRAINING_SCENARIO_YAML } from "@/lib/exercise/scenario"
import { listExerciseMembershipsForUser } from "@/lib/exercise/store"
import { isExerciseScenarioStatus } from "@/lib/exercise/types"
import { logLuxRouteAction } from "@/lib/lux/lux-api-audit"

function actorCanEditScenarios(isAdmin: boolean, username: string): boolean {
  if (isAdmin) return true
  return listExerciseMembershipsForUser(username).some((m) => canControlExercise(false, m.cell) && !m.slotId)
}

export async function GET(request: NextRequest) {
  const gate = await requireSession(request)
  if (!gate.ok) return gate.response
  const disabled = exerciseDisabledResponse()
  if (disabled) return disabled
  const actor = await resolveExerciseActor(gate.session, request)
  if (!actorCanEditScenarios(actor.isAdmin, actor.username)) {
    return NextResponse.json({ error: "Scenarios are restricted to exercise control and admins." }, { status: 403 })
  }
  return NextResponse.json({
    scenarios: listExerciseScenarios(),
    defaultTemplateYaml: DEFAULT_TRAINING_SCENARIO_YAML,
  })
}

export async function POST(request: NextRequest) {
  const gate = await requireSession(request)
  if (!gate.ok) return gate.response
  const disabled = exerciseDisabledResponse()
  if (disabled) return disabled
  const actor = await resolveExerciseActor(gate.session, request)
  const body = await parseJsonBody<{
    action?: unknown
    yamlContent?: unknown
    slug?: unknown
    scenarioId?: unknown
    status?: unknown
  }>(request)

  try {
    if (body.action === "seed_default") {
      if (!actorCanEditScenarios(actor.isAdmin, actor.username)) {
        return NextResponse.json({ error: "Only exercise control or LUX admins can seed scenarios." }, { status: 403 })
      }
      const scenario = seedDefaultTrainingScenario(actor.username)
      logLuxRouteAction(request, gate.session, { detail: `seed_scenario=${scenario.id}` })
      return NextResponse.json({ scenario })
    }

    if (body.action === "review") {
      if (!actorCanEditScenarios(actor.isAdmin, actor.username)) {
        return NextResponse.json({ error: "Only exercise control or LUX admins can review scenarios." }, { status: 403 })
      }
      const scenarioId = typeof body.scenarioId === "string" ? body.scenarioId : ""
      if (!scenarioId || !isExerciseScenarioStatus(body.status)) {
        return NextResponse.json({ error: "scenarioId and valid status (draft, in_review, approved, archived) required." }, { status: 400 })
      }
      const denial = scenarioReviewDenial({
        isAdmin: actor.isAdmin,
        username: actor.username,
        scenarioId,
        status: body.status,
      })
      if (denial) return NextResponse.json({ error: denial }, { status: 403 })
      const scenario = reviewExerciseScenario({
        scenarioId,
        status: body.status,
        reviewedBy: actor.username,
      })
      logLuxRouteAction(request, gate.session, { detail: `review_scenario=${scenarioId} status=${body.status}` })
      return NextResponse.json({ scenario })
    }

    if (!actorCanEditScenarios(actor.isAdmin, actor.username)) {
      return NextResponse.json({ error: "Only exercise control or LUX admins can author scenario versions." }, { status: 403 })
    }
    const yamlContent = typeof body.yamlContent === "string" ? body.yamlContent : ""
    if (!actor.isAdmin && scenarioUsesCustomScripts(yamlContent)) {
      return NextResponse.json(
        { error: "Only a LUX admin can save scenarios with custom_sh or custom_powershell grading checks." },
        { status: 403 },
      )
    }
    // Ordinary scenarios are saved ready to use immediately (no separate approval gate).
    const status = body.status === "archived" ? "archived" : "approved"
    const scenario = createExerciseScenarioVersion({
      yamlContent,
      slug: typeof body.slug === "string" ? body.slug : undefined,
      createdBy: actor.username,
      status,
    })
    logLuxRouteAction(request, gate.session, { detail: `create_scenario=${scenario.id} v${scenario.version}` })
    return NextResponse.json({ scenario })
  } catch (err) {
    const message = err instanceof Error ? err.message : "Could not save scenario."
    return NextResponse.json({ error: message }, { status: 400 })
  }
}
