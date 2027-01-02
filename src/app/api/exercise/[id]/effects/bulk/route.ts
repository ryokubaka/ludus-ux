import { NextResponse, type NextRequest } from "next/server"
import { canApproveEffect, canChooseEffect, canSendApprovedEffect, memberCanActOnSlot } from "@/lib/exercise/access"
import { bulkEffectAction, decideEffect, proposeEffectWave, scheduleEffect, sendEffectOrThrow, withdrawEffect } from "@/lib/exercise/effect-flow"
import { bodyText, errorText, exerciseRouteContext, routeError } from "@/lib/exercise/route-context"
import { getExerciseEffect, listExerciseSlots } from "@/lib/exercise/store"
import type { ExerciseEffect } from "@/lib/exercise/types"
import { parseJsonBody, requireSession } from "@/lib/session/require-session"

const ids = (value: unknown) => (Array.isArray(value) ? [...new Set(value.filter((v): v is string => typeof v === "string"))].slice(0, 200) : [])

/** Propose one effect for several teams, or act on several effects at once. */
export async function POST(request: NextRequest, context: { params: Promise<{ id: string }> }) {
  const gate = await requireSession(request)
  if (!gate.ok) return gate.response
  const ctx = await exerciseRouteContext(gate.session, request, context)
  if (ctx instanceof NextResponse) return ctx
  const { exercise, actor, member, cell } = ctx
  const body = await parseJsonBody<Record<string, unknown>>(request)
  const by = actor.username
  const note = bodyText(body.note)

  try {
    if (body.action === "propose") {
      if (!canChooseEffect(actor.isAdmin, cell)) return routeError("Only red cell or LUX admins can choose an effect.", 403)
      const wanted = Array.isArray(body.slotIds) ? ids(body.slotIds) : listExerciseSlots(exercise.id).map((s) => s.id)
      const slotIds = wanted.filter((slotId) => memberCanActOnSlot(actor.isAdmin, member, slotId))
      const params =
        body.params && typeof body.params === "object" && !Array.isArray(body.params)
          ? Object.fromEntries(Object.entries(body.params).map(([k, v]) => [k, String(v ?? "").trim()]).filter(([k, v]) => k && v))
          : null
      const wave = await proposeEffectWave({
        exerciseId: exercise.id,
        slotIds,
        catalogId: bodyText(body.catalogId) ?? "",
        chosenBy: by,
        targetProxmoxId: body.targetProxmoxId == null || body.targetProxmoxId === "" ? null : Number(body.targetProxmoxId),
        params,
        label: bodyText(body.label, 200) ?? undefined,
        mitreTactic: bodyText(body.mitreTactic, 120),
        mitreTechnique: bodyText(body.mitreTechnique, 120),
        calderaAbilityId: bodyText(body.calderaAbilityId, 200),
        calderaAdversaryId: bodyText(body.calderaAdversaryId, 200),
        byHand: body.byHand === true,
      })
      ctx.audit(`propose_wave=${wave.waveId} teams=${wave.results.filter((r) => r.ok).length}`)
      return NextResponse.json(wave)
    }

    const effects = ids(body.effectIds).map((id) => getExerciseEffect(id))
    if (effects.length === 0) return routeError("Choose at least one effect.")
    if (effects.some((fx) => !fx || fx.exerciseId !== exercise.id || fx.archivedAt)) return routeError("Effect not found", 404)
    const list = effects as ExerciseEffect[]
    if (list.some((fx) => !memberCanActOnSlot(actor.isAdmin, member, fx.slotId))) {
      return routeError("An effect is outside your exercise assignment.", 403)
    }

    let run: (fx: ExerciseEffect) => unknown
    let allowed: boolean
    switch (body.action) {
      case "approve":
      case "reject": {
        const decision = body.action
        allowed = canApproveEffect(actor.isAdmin, cell)
        run = (fx) => decideEffect(fx, decision, by, note)
        break
      }
      case "send":
        allowed = canSendApprovedEffect(actor.isAdmin, cell)
        run = (fx) => sendEffectOrThrow(fx, by)
        break
      case "schedule": {
        const at = body.atMs == null ? null : Number(body.atMs)
        allowed = canSendApprovedEffect(actor.isAdmin, cell)
        run = (fx) => scheduleEffect(fx, at, by)
        break
      }
      case "withdraw":
        allowed = canChooseEffect(actor.isAdmin, cell)
        run = (fx) => withdrawEffect(fx, by, note)
        break
      default:
        return routeError("Action must be propose, approve, reject, send, schedule, or withdraw.")
    }
    if (!allowed) return routeError("Your cell cannot do that.", 403)
    const results = await bulkEffectAction(list, run)
    ctx.audit(`bulk_${String(body.action)} ok=${results.filter((r) => r.ok).length}/${results.length}`)
    return NextResponse.json({ results })
  } catch (err) {
    return routeError(errorText(err, "Could not apply that action."), 409)
  }
}
