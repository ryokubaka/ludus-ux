import { NextRequest, NextResponse } from "next/server"
import { exerciseDisabledResponse } from "@/lib/exercise/enabled"
import { requireSession } from "@/lib/session/require-session"
import { resolveExerciseActor } from "@/lib/exercise/actor"
import { canSeeGrading } from "@/lib/exercise/access"
import { getExerciseMember, getExerciseRecord } from "@/lib/exercise/store"
import {
  buildExerciseReportData,
  renderExerciseReportHtml,
  renderExerciseReportMarkdown,
} from "@/lib/exercise/report"
import { archivedReport } from "@/lib/exercise/platform/closure-state"
import { logLuxRouteAction } from "@/lib/lux/lux-api-audit"

export async function GET(
  request: NextRequest,
  context: { params: Promise<{ id: string }> },
) {
  const gate = await requireSession(request)
  if (!gate.ok) return gate.response
  const disabled = exerciseDisabledResponse()
  if (disabled) return disabled
  const { id } = await context.params
  const exercise = getExerciseRecord(id)
  if (!exercise) return NextResponse.json({ error: "Exercise not found" }, { status: 404 })
  const actor = await resolveExerciseActor(gate.session, request)
  const member = actor.isAdmin ? null : getExerciseMember(id, actor.username)
  if (!canSeeGrading(actor.isAdmin, member?.cell ?? null)) {
    return NextResponse.json({ error: "Reports are restricted to white cell, exercise control, and admins." }, { status: 403 })
  }
  if (member?.slotId) {
    return NextResponse.json({ error: "The cross-team report is not available to slot-scoped members." }, { status: 403 })
  }

  const format = (request.nextUrl.searchParams.get("format") || "json").toLowerCase()
  const safeSlug = exercise.name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "exercise"
  logLuxRouteAction(request, gate.session, { detail: `exercise=${id} report format=${format}` })

  const archived = archivedReport(id)
  if (format === "markdown" || format === "md") {
    const md = archived?.markdown ?? renderExerciseReportMarkdown(id)
    if (!md) return NextResponse.json({ error: "Exercise not found" }, { status: 404 })
    return new Response(md, {
      headers: {
        "Content-Type": "text/markdown; charset=utf-8",
        "Content-Disposition": `attachment; filename="${safeSlug}-aar.md"`,
        "Cache-Control": "no-store",
      },
    })
  }

  if (format === "html") {
    const html = archived?.html ?? renderExerciseReportHtml(id)
    if (!html) return NextResponse.json({ error: "Exercise not found" }, { status: 404 })
    return new Response(html, {
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Content-Disposition": `inline; filename="${safeSlug}-aar.html"`,
        "Cache-Control": "no-store",
      },
    })
  }

  const data = archived ? (JSON.parse(archived.json) as unknown) : buildExerciseReportData(id)
  if (!data) return NextResponse.json({ error: "Exercise not found" }, { status: 404 })
  return NextResponse.json(data)
}
