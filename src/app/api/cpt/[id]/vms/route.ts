import { NextRequest, NextResponse } from "next/server"
import { finishAdminResponse, requireAdmin } from "@/lib/session/require-admin"
import { parseJsonBody } from "@/lib/session/require-session"
import { isCptVmCell } from "@/lib/cpt/types"
import { getCptExercise, removeCptVm, upsertCptVm } from "@/lib/cpt/store"

export async function POST(
  request: NextRequest,
  context: { params: Promise<{ id: string }> },
) {
  const admin = await requireAdmin(request)
  if (!admin.ok) return admin.response
  const { id } = await context.params
  if (!getCptExercise(id)) {
    return finishAdminResponse(NextResponse.json({ error: "Exercise not found" }, { status: 404 }), admin)
  }
  const body = await parseJsonBody<{
    proxmoxId?: unknown
    ludusId?: unknown
    name?: unknown
    cell?: unknown
  }>(request)
  if (!isCptVmCell(body.cell)) {
    return finishAdminResponse(NextResponse.json({ error: "VM cell must be blue or red." }, { status: 400 }), admin)
  }
  try {
    const vm = upsertCptVm({
      exerciseId: id,
      proxmoxId: Number(body.proxmoxId),
      ludusId: body.ludusId == null || body.ludusId === "" ? null : Number(body.ludusId),
      name: typeof body.name === "string" ? body.name : "",
      cell: body.cell,
    })
    return finishAdminResponse(NextResponse.json({ vm }), admin)
  } catch (err) {
    const message = err instanceof Error ? err.message : "Could not map that VM."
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
  const proxmoxId = Number(request.nextUrl.searchParams.get("proxmoxId"))
  if (!Number.isInteger(proxmoxId)) {
    return finishAdminResponse(NextResponse.json({ error: "proxmoxId is required." }, { status: 400 }), admin)
  }
  removeCptVm(id, proxmoxId)
  return finishAdminResponse(NextResponse.json({ ok: true }), admin)
}
