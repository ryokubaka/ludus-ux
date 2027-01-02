import "server-only"

import { NextResponse, type NextRequest } from "next/server"
import { canActExerciseWide, canControlExercise } from "@/lib/exercise/access"
import { exerciseRouteContext, routeError, type ExerciseRouteContext } from "@/lib/exercise/route-context"
import { requireSession } from "@/lib/session/require-session"

export type RouteContext = { params: Promise<{ id: string }> }

export function failure(err: unknown, status = 400): NextResponse {
  return routeError(err instanceof Error ? err.message : String(err), status)
}

/** `member`: anyone in the exercise. `control`: admins and exercise-wide control. `admin`: LUX admins. */
export async function exerciseRouteGate(
  request: NextRequest,
  context: RouteContext,
  need: "member" | "control" | "admin",
): Promise<{ ok: true; caller: ExerciseRouteContext } | { ok: false; response: NextResponse }> {
  const gate = await requireSession(request)
  if (!gate.ok) return gate
  const caller = await exerciseRouteContext(gate.session, request, context, { writes: false })
  if (caller instanceof NextResponse) return { ok: false, response: caller }
  const allowed =
    caller.actor.isAdmin || need === "member" || (need === "control" && canControlExercise(false, caller.cell) && canActExerciseWide(false, caller.member))
  if (allowed) return { ok: true, caller }
  const who = need === "admin" ? "LUX admins" : "exercise control and LUX admins"
  return { ok: false, response: routeError(`Only ${who} can do this.`, 403) }
}
