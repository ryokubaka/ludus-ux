import "server-only"

import { NextResponse, type NextRequest } from "next/server"
import { resolveExerciseActor } from "@/lib/exercise/actor"
import { exerciseDisabledResponse } from "@/lib/exercise/enabled"
import { isExerciseClosed } from "@/lib/exercise/platform/closure-state"
import { getExerciseMember, getExerciseRecord } from "@/lib/exercise/store"
import type { ExerciseActor, ExerciseCell, ExerciseMember, ExerciseRecord } from "@/lib/exercise/types"
import { logLuxRouteAction } from "@/lib/lux/lux-api-audit"
import type { ResolvedSession } from "@/lib/session/session"

export interface ExerciseRouteContext {
  exercise: ExerciseRecord
  actor: ExerciseActor
  member: ExerciseMember | null
  cell: ExerciseCell | null
  /** The caller's Ludus key when they are an admin. */
  adminKey: string | undefined
  audit: (detail: string) => void
}

export const routeError = (error: string, status = 400) => NextResponse.json({ error }, { status })

/** Resolve who is calling an exercise route. Non-members get 404. */
export async function exerciseRouteContext(
  session: ResolvedSession,
  request: NextRequest,
  context: { params: Promise<{ id: string }> },
  opts: { writes?: boolean } = { writes: true },
): Promise<ExerciseRouteContext | NextResponse> {
  const disabled = exerciseDisabledResponse()
  if (disabled) return disabled
  const { id } = await context.params
  const exercise = getExerciseRecord(id)
  if (!exercise) return routeError("Exercise not found", 404)
  const actor = await resolveExerciseActor(session, request)
  const member = actor.isAdmin ? null : getExerciseMember(id, actor.username)
  if (!actor.isAdmin && !member) return routeError("Exercise not found", 404)
  if (opts.writes && isExerciseClosed(id)) return routeError("This exercise is closed and archived.", 409)
  return {
    exercise,
    actor,
    member,
    cell: member?.cell ?? null,
    adminKey: actor.isAdmin ? session.apiKey : undefined,
    audit: (detail) => logLuxRouteAction(request, session, { detail: `exercise=${id} ${detail}` }),
  }
}

export const bodyText = (value: unknown, max = 500) => (typeof value === "string" ? value.trim().slice(0, max) || null : null)
export const errorText = (err: unknown, fallback: string) => (err instanceof Error ? err.message : fallback)
