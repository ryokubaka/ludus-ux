import { NextRequest, NextResponse } from "next/server"
import { finishAdminResponse, requireAdmin } from "@/lib/session/require-admin"
import { parseJsonBody } from "@/lib/session/require-session"
import { isExerciseCell } from "@/lib/exercise/types"
import { getExerciseRecord, removeExerciseMember, setExerciseMember } from "@/lib/exercise/store"

export async function POST(
  request: NextRequest,
  context: { params: Promise<{ id: string }> },
) {
  const admin = await requireAdmin(request)
  if (!admin.ok) return admin.response
  const { id } = await context.params
  if (!getExerciseRecord(id)) {
    return finishAdminResponse(NextResponse.json({ error: "Exercise not found" }, { status: 404 }), admin)
  }
  const body = await parseJsonBody<{ username?: unknown; cell?: unknown }>(request)
  const username = typeof body.username === "string" ? body.username : ""
  if (!isExerciseCell(body.cell)) {
    return finishAdminResponse(NextResponse.json({ error: "Cell must be blue, red, or white." }, { status: 400 }), admin)
  }
  try {
    const member = setExerciseMember(id, username, body.cell)
    return finishAdminResponse(NextResponse.json({ member }), admin)
  } catch (err) {
    const message = err instanceof Error ? err.message : "Could not assign that user."
    return finishAdminResponse(NextResponse.json({ error: message }, { status: 400 }), admin)
  }
}

export async function DELETE(
  request: NextRequest,
  context: { params: Promise<{ id: string }> },
) {
  const admin = await requireAdmin(request)
  if (!admin.ok) return admin.response
  const { id } = await context.params
  const username = request.nextUrl.searchParams.get("username") || ""
  removeExerciseMember(id, username)
  return finishAdminResponse(NextResponse.json({ ok: true }), admin)
}
