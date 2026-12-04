/**
 * GET    /api/hotclone/sources/[sourceId] — source, clones, jobs, facts (admin).
 * PATCH  /api/hotclone/sources/[sourceId] — publish or relabel (admin, not impersonating).
 * DELETE /api/hotclone/sources/[sourceId] — queue `source_delete` (admin, not impersonating).
 */
import { NextResponse, type NextRequest } from "next/server"
import { requireSourceAdmin } from "@/lib/hotclone/access"
import { HotcloneError, hotcloneErrorResponse } from "@/lib/hotclone/errors"
import { getSourceDetail, patchSource, startSourceDelete } from "@/lib/hotclone/source-service"
import type { HotcloneSourcePatchRequest } from "@/lib/hotclone/types"
import { logLuxRouteAction } from "@/lib/lux/lux-api-audit"
import { finishAdminResponse } from "@/lib/session/require-admin"

type Ctx = { params: Promise<{ sourceId: string }> }

export async function GET(request: NextRequest, { params }: Ctx) {
  const gate = await requireSourceAdmin(request, { mutating: false })
  if (!gate.ok) return gate.response
  try {
    const { sourceId } = await params
    return finishAdminResponse(NextResponse.json(getSourceDetail(sourceId)), gate.admin)
  } catch (err) {
    return hotcloneErrorResponse("hotclone/source", err)
  }
}

export async function PATCH(request: NextRequest, { params }: Ctx) {
  const gate = await requireSourceAdmin(request, { mutating: true })
  if (!gate.ok) return gate.response
  const { sourceId } = await params
  try {
    const body = (await request.json().catch(() => null)) as HotcloneSourcePatchRequest | null
    if (!body || typeof body !== "object") throw new HotcloneError("bad_request", "Send published or label.")
    if (body.published !== undefined && typeof body.published !== "boolean") {
      throw new HotcloneError("bad_request", "published must be true or false.")
    }
    const source = patchSource(sourceId, { published: body.published, label: body.label })
    logLuxRouteAction(request, gate.admin.session, { detail: `source=${sourceId} published=${source.published}` })
    return finishAdminResponse(NextResponse.json({ source }), gate.admin)
  } catch (err) {
    logLuxRouteAction(request, gate.admin.session, { outcome: "failure", detail: `source=${sourceId}` })
    return hotcloneErrorResponse("hotclone/source", err)
  }
}

export async function DELETE(request: NextRequest, { params }: Ctx) {
  const gate = await requireSourceAdmin(request, { mutating: true })
  if (!gate.ok) return gate.response
  const { sourceId } = await params
  try {
    const { jobId } = await startSourceDelete(gate.caller, sourceId)
    logLuxRouteAction(request, gate.admin.session, { detail: `source=${sourceId} job=${jobId}` })
    return finishAdminResponse(NextResponse.json({ jobId }, { status: 202 }), gate.admin)
  } catch (err) {
    logLuxRouteAction(request, gate.admin.session, {
      outcome: "failure",
      detail: `source=${sourceId} ${err instanceof HotcloneError ? err.code : "error"}`,
    })
    return hotcloneErrorResponse("hotclone/source", err)
  }
}
