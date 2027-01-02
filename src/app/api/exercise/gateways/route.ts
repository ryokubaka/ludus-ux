import { NextRequest, NextResponse } from "next/server"
import { exerciseDisabledResponse } from "@/lib/exercise/enabled"
import { parseJsonBody, requireSession } from "@/lib/session/require-session"
import { finishAdminResponse, requireAdmin } from "@/lib/session/require-admin"
import { resolveExerciseActor } from "@/lib/exercise/actor"
import { canControlExercise } from "@/lib/exercise/access"
import {
  createExerciseGateway,
  decideGatewayProposal,
  enqueueGatewayWork,
  getGatewayProposal,
  listExerciseGateways,
  listGatewayProposals,
  listGatewayWork,
  setExerciseGatewayPlugState,
} from "@/lib/exercise/gateway-store"
import { listExerciseMembershipsForUser } from "@/lib/exercise/store"
import { isExerciseGatewayKind } from "@/lib/exercise/types"
import { logLuxRouteAction } from "@/lib/lux/lux-api-audit"

function controlledExerciseIds(username: string): Set<string> {
  return new Set(
    listExerciseMembershipsForUser(username)
      .filter((m) => canControlExercise(false, m.cell) && !m.slotId)
      .map((m) => m.exerciseId),
  )
}

function inControlledExercise(exerciseId: string | null, controlled: Set<string>): boolean {
  return exerciseId !== null && controlled.has(exerciseId)
}

export async function GET(request: NextRequest) {
  const gate = await requireSession(request)
  if (!gate.ok) return gate.response
  const disabled = exerciseDisabledResponse()
  if (disabled) return disabled
  const actor = await resolveExerciseActor(gate.session, request)
  if (actor.isAdmin) {
    return NextResponse.json({
      gateways: listExerciseGateways(),
      work: listGatewayWork(),
      proposals: listGatewayProposals(),
    })
  }
  const controlled = controlledExerciseIds(actor.username)
  if (controlled.size === 0) {
    return NextResponse.json({ error: "Gateway inbox is restricted to exercise control and admins." }, { status: 403 })
  }
  return NextResponse.json({
    gateways: listExerciseGateways(),
    work: listGatewayWork().filter((w) => inControlledExercise(w.exerciseId, controlled)),
    proposals: listGatewayProposals().filter((p) => inControlledExercise(p.exerciseId, controlled)),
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
    name?: unknown
    gatewayId?: unknown
    exerciseId?: unknown
    kind?: unknown
    title?: unknown
    payload?: unknown
    maxProposalsPerHour?: unknown
    maxPayloadBytes?: unknown
    allowedKinds?: unknown
    proposalId?: unknown
    decision?: unknown
    note?: unknown
  }>(request)

  const action = typeof body.action === "string" ? body.action : ""

  if (action === "decide_proposal") {
    const proposalId = typeof body.proposalId === "string" ? body.proposalId : ""
    const decision = body.decision === "accept" || body.decision === "reject" ? body.decision : null
    if (!proposalId || !decision) {
      return NextResponse.json({ error: "proposalId and decision (accept or reject) are required." }, { status: 400 })
    }
    if (!actor.isAdmin) {
      const proposal = getGatewayProposal(proposalId)
      if (!proposal || !inControlledExercise(proposal.exerciseId, controlledExerciseIds(actor.username))) {
        return NextResponse.json(
          { error: "Only exercise control for the proposal's exercise, or LUX admins, can review it." },
          { status: 403 },
        )
      }
    }
    try {
      const result = decideGatewayProposal({
        proposalId,
        decision,
        decidedBy: actor.username,
        decidedByIsAdmin: actor.isAdmin,
        note: typeof body.note === "string" ? body.note : undefined,
      })
      logLuxRouteAction(request, gate.session, { detail: `gateway_proposal=${proposalId} decision=${decision}` })
      return NextResponse.json(result)
    } catch (err) {
      const message = err instanceof Error ? err.message : "Could not decide proposal."
      const status = /Only a LUX admin/i.test(message) ? 403 : 400
      return NextResponse.json({ error: message }, { status })
    }
  }

  // Gateway creation, unplug/replug, and work queueing are LUX admin-only.
  const admin = await requireAdmin(request)
  if (!admin.ok) return admin.response

  try {
    if (action === "create") {
      const allowedKinds = Array.isArray(body.allowedKinds)
        ? body.allowedKinds.filter(isExerciseGatewayKind)
        : undefined
      const created = createExerciseGateway({
        name: typeof body.name === "string" ? body.name : "",
        maxProposalsPerHour: body.maxProposalsPerHour != null ? Number(body.maxProposalsPerHour) : undefined,
        maxPayloadBytes: body.maxPayloadBytes != null ? Number(body.maxPayloadBytes) : undefined,
        allowedKinds,
        createdBy: admin.session.username,
      })
      logLuxRouteAction(request, admin.session, { detail: `create_gateway=${created.gateway.id}` })
      return finishAdminResponse(NextResponse.json(created), admin)
    }

    if (action === "unplug" || action === "replug") {
      const gatewayId = typeof body.gatewayId === "string" ? body.gatewayId : ""
      const gateway = setExerciseGatewayPlugState(gatewayId, action === "unplug", admin.session.username)
      logLuxRouteAction(request, admin.session, { detail: `gateway=${gatewayId} action=${action}` })
      return finishAdminResponse(NextResponse.json({ gateway }), admin)
    }

    if (action === "enqueue_work") {
      const gatewayId = typeof body.gatewayId === "string" ? body.gatewayId : ""
      const work = enqueueGatewayWork({
        gatewayId,
        exerciseId: typeof body.exerciseId === "string" && body.exerciseId.trim() ? body.exerciseId.trim() : null,
        kind: typeof body.kind === "string" ? body.kind : "scenario_fetch",
        title: typeof body.title === "string" ? body.title : "",
        payload:
          body.payload && typeof body.payload === "object" && !Array.isArray(body.payload)
            ? (body.payload as Record<string, unknown>)
            : {},
        createdBy: admin.session.username,
      })
      logLuxRouteAction(request, admin.session, { detail: `gateway_work=${work.id} gw=${gatewayId}` })
      return finishAdminResponse(NextResponse.json({ work }), admin)
    }

    return finishAdminResponse(
      NextResponse.json({ error: "Action must be create, unplug, replug, enqueue_work, or decide_proposal." }, { status: 400 }),
      admin,
    )
  } catch (err) {
    const message = err instanceof Error ? err.message : "Gateway action failed."
    return finishAdminResponse(NextResponse.json({ error: message }, { status: 400 }), admin)
  }
}
