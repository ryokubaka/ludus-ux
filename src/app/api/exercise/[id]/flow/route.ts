import { NextResponse, type NextRequest } from "next/server"
import { canActExerciseWide, canManageClockAndInjects, memberCanActOnSlot } from "@/lib/exercise/access"
import { isExerciseClosed } from "@/lib/exercise/platform/closure-state"
import { freezeRed, holdTeam } from "@/lib/exercise/effect-flow"
import { setExerciseClock, setPauseDetails } from "@/lib/exercise/flow-store"
import { bodyText, errorText, exerciseRouteContext, routeError } from "@/lib/exercise/route-context"
import { getExerciseSlot } from "@/lib/exercise/store"
import { parseJsonBody } from "@/lib/session/require-session"

/** Team holds, the red freeze, clock adjustment, and pause details. */
export async function POST(request: NextRequest, context: { params: Promise<{ id: string }> }) {
  const ctx = await exerciseRouteContext(request, context)
  if (ctx instanceof NextResponse) return ctx
  const { exercise, actor, member, cell } = ctx
  if (!canManageClockAndInjects(actor.isAdmin, cell)) return routeError("Only white cell, exercise control, or admins can do that.", 403)
  if (isExerciseClosed(exercise.id)) return routeError("This exercise is closed and archived.", 409)
  const body = await parseJsonBody<Record<string, unknown>>(request)
  const reason = bodyText(body.reason, 300)
  const action = String(body.action ?? "")

  try {
    if (action === "hold_team" || action === "release_team") {
      const slot = getExerciseSlot(String(body.slotId ?? ""))
      if (!slot || slot.exerciseId !== exercise.id) return routeError("Team not found.", 404)
      if (!memberCanActOnSlot(actor.isAdmin, member, slot.id)) return routeError("That team is outside your exercise assignment.", 403)
      const result = await holdTeam(slot, action === "hold_team", reason)
      ctx.audit(`${action}=${slot.id}`)
      return NextResponse.json(result)
    }
    if (!canActExerciseWide(actor.isAdmin, member)) return routeError("That needs access to the whole exercise.", 403)
    switch (action) {
      case "freeze_red":
      case "release_red": {
        const result = await freezeRed(exercise.id, action === "freeze_red")
        ctx.audit(action)
        return NextResponse.json(result)
      }
      case "set_clock": {
        if (typeof body.elapsedMs !== "number") return routeError("Enter a clock time.")
        const updated = setExerciseClock(exercise.id, body.elapsedMs)
        ctx.audit(`set_clock=${body.elapsedMs}`)
        return NextResponse.json({ exercise: updated })
      }
      case "pause_details": {
        if (exercise.status !== "paused") return routeError("The exercise is not paused.", 409)
        const resumeAt = typeof body.resumeAt === "number" && Number.isFinite(body.resumeAt) ? body.resumeAt : null
        ctx.audit("pause_details")
        return NextResponse.json({ exercise: setPauseDetails(exercise.id, reason, resumeAt) })
      }
      default:
        return routeError("Unknown action.")
    }
  } catch (err) {
    return routeError(errorText(err, "Could not apply that change."), 409)
  }
}
