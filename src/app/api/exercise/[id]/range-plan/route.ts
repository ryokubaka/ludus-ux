import { NextRequest, NextResponse } from "next/server"
import { assertExerciseOpen } from "@/lib/exercise/platform/closure-state"
import { getIngressView, startIngressChange } from "@/lib/exercise/platform/ingress"
import { loadManifest, lookupManifest } from "@/lib/exercise/platform/manifest-source"
import { beginPostClone } from "@/lib/exercise/platform/post-clone"
import { exerciseRouteGate, failure, type RouteContext } from "@/lib/exercise/platform/route-gate"
import { registerExerciseJobHandlers } from "@/lib/exercise/platform/slot-jobs"
import { getSlotPlan, setSlotAnalystSeats } from "@/lib/exercise/platform/slot-plans"
import type { SlotPlan } from "@/lib/exercise/platform/types"
import { resolveExerciseLudusApiKey } from "@/lib/exercise/service-auth"
import { getExerciseSlot, listExerciseSlots, listExerciseVms } from "@/lib/exercise/store"
import { parseJsonBody } from "@/lib/session/require-session"

export async function GET(request: NextRequest, context: RouteContext) {
  const gate = await exerciseRouteGate(request, context, "admin")
  if (!gate.ok) return gate.response
  const { exercise, adminKey } = gate.caller
  if (request.nextUrl.searchParams.get("part") === "ingress") {
    return NextResponse.json(await getIngressView(exercise.id, adminKey))
  }
  const apiKey = resolveExerciseLudusApiKey(adminKey)
  const slots = listExerciseSlots(exercise.id)
  const fresh = request.nextUrl.searchParams.get("fresh") === "1"
  const manifests = await Promise.all([...new Set(slots.map((s) => s.blueprintId))].map((id) => lookupManifest(id, apiKey, fresh)))
  return NextResponse.json({
    plans: slots.map((s): SlotPlan => {
      const { slotId, analystSeats, postClone, postCloneError } = getSlotPlan(s.id)
      return { slotId, analystSeats, postClone, postCloneError }
    }),
    manifests,
  })
}

export async function POST(request: NextRequest, context: RouteContext) {
  const gate = await exerciseRouteGate(request, context, "admin")
  if (!gate.ok) return gate.response
  const { exercise, actor, adminKey, audit } = gate.caller
  const body = await parseJsonBody<{ action?: unknown; slotId?: unknown; seats?: unknown; restrict?: unknown }>(request)
  registerExerciseJobHandlers()
  try {
    assertExerciseOpen(exercise.id)
    if (body.action === "ingress") {
      const job = await startIngressChange(exercise.id, body.restrict === true, actor.username, adminKey)
      audit(`control zone ingress restrict=${body.restrict === true}`)
      return NextResponse.json({ job }, { status: 202 })
    }
    const slot = typeof body.slotId === "string" ? getExerciseSlot(body.slotId) : null
    if (!slot || slot.exerciseId !== exercise.id) return failure("Team not found.", 404)
    const apiKey = resolveExerciseLudusApiKey(adminKey)
    if (body.action === "retry_post_clone") {
      const job = beginPostClone(slot.id, apiKey, actor.username)
      audit(`slot ${slot.id} retry post-clone`)
      return NextResponse.json({ job }, { status: 202 })
    }
    if (body.action !== "seats") return failure("Unknown action.")
    if (slot.hotcloneSourceId) return failure("A cloned team has the seats of its source.")
    if (slot.status === "provisioning" || listExerciseVms(exercise.id, slot.id).length > 0) {
      return failure("Choose analyst seats before the range is deployed.", 409)
    }
    const seats = Number(body.seats)
    const limits = (await loadManifest(slot.blueprintId, apiKey)).manifest?.seats
    if (!limits) return failure("This blueprint does not offer extra analyst seats.")
    if (!Number.isInteger(seats) || seats < limits.min || seats > limits.max) {
      return failure(`Choose ${limits.min} to ${limits.max} seats.`)
    }
    setSlotAnalystSeats(slot.id, seats)
    audit(`slot ${slot.id} analyst seats=${seats}`)
    return NextResponse.json({ ok: true })
  } catch (err) {
    return failure(err, 409)
  }
}
