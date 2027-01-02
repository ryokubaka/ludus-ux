import { NextResponse, type NextRequest } from "next/server"
import { canActExerciseWide, canManageClockAndInjects } from "@/lib/exercise/access"
import { runExercisePreflight } from "@/lib/exercise/preflight"
import { errorText, exerciseRouteContext, routeError } from "@/lib/exercise/route-context"
import { sharedRead } from "@/lib/exercise/shared-read"

const runs = sharedRead<Awaited<ReturnType<typeof runExercisePreflight>>>(10_000)

/** Probe whether the exercise is ready to start. Changes nothing. */
export async function POST(request: NextRequest, context: { params: Promise<{ id: string }> }) {
  const ctx = await exerciseRouteContext(request, context)
  if (ctx instanceof NextResponse) return ctx
  if (!canManageClockAndInjects(ctx.actor.isAdmin, ctx.cell) || !canActExerciseWide(ctx.actor.isAdmin, ctx.member)) {
    return routeError("Only white cell, exercise control, or admins can run the readiness check.", 403)
  }
  try {
    const preflight = await runs.get(ctx.exercise.id, () => runExercisePreflight(ctx.exercise.id, { adminKey: ctx.adminKey }))
    ctx.audit(`preflight failures=${preflight.failures} warnings=${preflight.warnings}`)
    return NextResponse.json({ preflight })
  } catch (err) {
    return routeError(errorText(err, "The readiness check failed."), 500)
  }
}
