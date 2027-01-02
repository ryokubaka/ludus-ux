import { NextRequest, NextResponse } from "next/server"
import { exerciseDisabledResponse } from "@/lib/exercise/enabled"
import { checkCloneSource } from "@/lib/exercise/platform/clone-source"
import { lookupManifest } from "@/lib/exercise/platform/manifest-source"
import type { HotcloneSourceCheck } from "@/lib/exercise/platform/types"
import { resolveExerciseLudusApiKey } from "@/lib/exercise/service-auth"
import { finishAdminResponse, requireAdmin } from "@/lib/session/require-admin"

export async function GET(request: NextRequest) {
  const admin = await requireAdmin(request)
  if (!admin.ok) return admin.response
  const disabled = exerciseDisabledResponse()
  if (disabled) return finishAdminResponse(disabled, admin)
  const apiKey = resolveExerciseLudusApiKey(admin.session.apiKey)
  const sourceId = request.nextUrl.searchParams.get("sourceId")?.trim()
  if (sourceId) {
    const { blueprintId, problem, warnings, seats } = await checkCloneSource(sourceId, apiKey)
    const check: HotcloneSourceCheck = { sourceId, blueprintId, problem, warnings, seats }
    return finishAdminResponse(NextResponse.json(check), admin)
  }
  const blueprintId = request.nextUrl.searchParams.get("blueprintId")?.trim()
  if (!blueprintId) return finishAdminResponse(NextResponse.json({ error: "blueprintId is required." }, { status: 400 }), admin)
  return finishAdminResponse(NextResponse.json(await lookupManifest(blueprintId, apiKey)), admin)
}
