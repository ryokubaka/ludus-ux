import { NextResponse, type NextRequest } from "next/server"
import { canRecordGrade, memberCanActOnSlot } from "@/lib/exercise/access"
import { bodyText, errorText, exerciseRouteContext, routeError } from "@/lib/exercise/route-context"
import { isSubmissionKind, isSubmissionStatus } from "@/lib/exercise/submission-types"
import { createSubmission, getSubmission, reviewSubmission, setRubricScore } from "@/lib/exercise/submissions"
import { parseJsonBody, requireSession } from "@/lib/session/require-session"

/** Blue files reports. White cell reviews them and records rubric scores. */
export async function POST(request: NextRequest, context: { params: Promise<{ id: string }> }) {
  const gate = await requireSession(request)
  if (!gate.ok) return gate.response
  const ctx = await exerciseRouteContext(gate.session, request, context)
  if (ctx instanceof NextResponse) return ctx
  const { exercise, actor, member, cell } = ctx
  const body = await parseJsonBody<Record<string, unknown>>(request)

  try {
    if (body.action === "submit") {
      if (actor.isAdmin || cell !== "blue" || !member?.slotId) return routeError("Only blue team members file reports.", 403)
      if (exercise.status !== "running" && exercise.status !== "paused") return routeError("Reports can be filed while the exercise is under way.", 409)
      if (!isSubmissionKind(body.kind)) return routeError("Choose a kind of report.")
      const sub = createSubmission({
        exerciseId: exercise.id,
        slotId: member.slotId,
        kind: body.kind,
        title: bodyText(body.title, 200) ?? "",
        body: typeof body.body === "string" ? body.body : "",
        host: bodyText(body.host, 120),
        submittedBy: actor.username,
      })
      ctx.audit(`submit=${sub.id}`)
      return NextResponse.json({ id: sub.id })
    }

    if (!canRecordGrade(actor.isAdmin, cell)) return routeError("Only white cell, exercise control, or admins can review reports.", 403)
    if (body.action === "review") {
      const sub = getSubmission(String(body.submissionId ?? ""))
      if (!sub || sub.exerciseId !== exercise.id) return routeError("Report not found.", 404)
      if (!memberCanActOnSlot(actor.isAdmin, member, sub.slotId)) return routeError("That team is outside your exercise assignment.", 403)
      if (body.status !== undefined && !isSubmissionStatus(body.status)) return routeError("Unknown review status.")
      const reviewed = reviewSubmission({
        id: sub.id,
        status: isSubmissionStatus(body.status) ? body.status : undefined,
        reply: body.reply === undefined ? undefined : bodyText(body.reply, 4000),
        effectId: body.effectId === undefined ? undefined : bodyText(body.effectId, 100),
        reviewedBy: actor.username,
      })
      ctx.audit(`review_submission=${sub.id} status=${reviewed.status}`)
      return NextResponse.json({ submission: reviewed })
    }
    if (body.action === "rubric") {
      const slotId = String(body.slotId ?? "")
      if (!memberCanActOnSlot(actor.isAdmin, member, slotId)) return routeError("That team is outside your exercise assignment.", 403)
      if (body.score !== null && typeof body.score !== "number") return routeError("Enter a score.")
      setRubricScore({
        exerciseId: exercise.id,
        slotId,
        criterion: String(body.criterion ?? ""),
        score: body.score,
        note: bodyText(body.note, 1000),
        scoredBy: actor.username,
      })
      ctx.audit(`rubric slot=${slotId} criterion=${String(body.criterion)}`)
      return NextResponse.json({ ok: true })
    }
    return routeError("Action must be submit, review, or rubric.")
  } catch (err) {
    return routeError(errorText(err, "Could not save that."))
  }
}
