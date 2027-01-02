import { NextRequest, NextResponse } from "next/server"
import { canActExerciseWide, canControlExercise, canSeeGrading } from "@/lib/exercise/access"
import {
  finishCloseWithoutFailedTeams,
  getExerciseClosure,
  nextCohortProblem,
  setDebriefReleased,
  startCloseExercise,
} from "@/lib/exercise/platform/closure"
import { exerciseRouteGate, failure, type RouteContext } from "@/lib/exercise/platform/route-gate"
import { registerExerciseJobHandlers } from "@/lib/exercise/platform/slot-jobs"
import { CLOSE_DISPOSITIONS, type CloseView } from "@/lib/exercise/platform/types"
import { parseJsonBody } from "@/lib/session/require-session"

export async function GET(request: NextRequest, context: RouteContext) {
  const gate = await exerciseRouteGate(request, context, "member")
  if (!gate.ok) return gate.response
  const { exercise, actor, member } = gate.caller
  const closure = getExerciseClosure(exercise.id)
  const staff = canSeeGrading(actor.isAdmin, member?.cell ?? null)
  const view: CloseView = { closure }
  if (closure && !(staff && canActExerciseWide(actor.isAdmin, member))) {
    // Everyone else sees their own team's debrief, once it is released.
    const visible = staff || closure.debriefReleasedAt != null
    view.closure = visible
      ? {
          ...closure,
          archivedBy: "",
          nextExerciseId: null,
          teams: member?.slotId ? closure.teams.filter((t) => t.slotId === member.slotId) : member?.cell === "red" ? closure.teams : [],
        }
      : null
  }
  if (!closure && actor.isAdmin) view.nextCohortProblem = nextCohortProblem(exercise.id)
  return NextResponse.json(view)
}

export async function POST(request: NextRequest, context: RouteContext) {
  const gate = await exerciseRouteGate(request, context, "admin")
  if (!gate.ok) return gate.response
  const { exercise, actor, adminKey, audit } = gate.caller
  const body = await parseJsonBody<Record<string, unknown>>(request)
  registerExerciseJobHandlers()
  try {
    if (body.action === "finish_without_failed") {
      const job = finishCloseWithoutFailedTeams(exercise.id, adminKey)
      audit("close finished without failed teams")
      return NextResponse.json({ job }, { status: 202 })
    }
    const disposition = CLOSE_DISPOSITIONS.find((d) => d === body.disposition)
    if (!disposition) return failure(`disposition must be one of ${CLOSE_DISPOSITIONS.join(", ")}.`)
    if (disposition === "destroy" && body.confirmName !== exercise.name) {
      return failure("Type the exercise name to confirm that its ranges will be destroyed.")
    }
    const job = startCloseExercise(
      exercise.id,
      {
        disposition,
        releaseDebrief: body.releaseDebrief === true,
        debriefNote: typeof body.debriefNote === "string" ? body.debriefNote.trim() : "",
        disableAccounts: body.disableAccounts === true,
        ignoreSweepErrors: body.ignoreSweepErrors === true,
        nextName: typeof body.nextName === "string" ? body.nextName.slice(0, 120) : "",
        keepStaff: body.keepStaff !== false,
      },
      actor.username,
      adminKey,
    )
    audit(`close disposition=${disposition} job=${job.id}`)
    return NextResponse.json({ job }, { status: 202 })
  } catch (err) {
    return failure(err, 409)
  }
}

export async function PATCH(request: NextRequest, context: RouteContext) {
  const gate = await exerciseRouteGate(request, context, "member")
  if (!gate.ok) return gate.response
  const { exercise, actor, member, audit } = gate.caller
  if (!canControlExercise(actor.isAdmin, member?.cell ?? null) || !canActExerciseWide(actor.isAdmin, member)) {
    return failure("Only exercise control and LUX admins can release the debrief.", 403)
  }
  const body = await parseJsonBody<{ released?: unknown; debriefNote?: unknown }>(request)
  try {
    const closure = setDebriefReleased(exercise.id, body.released === true, typeof body.debriefNote === "string" ? body.debriefNote.trim() : undefined)
    audit(`debrief ${body.released === true ? "released" : "withdrawn"}`)
    return NextResponse.json({ closure })
  } catch (err) {
    return failure(err, 409)
  }
}
