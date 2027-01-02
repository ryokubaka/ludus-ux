import { NextRequest, NextResponse } from "next/server"
import { exerciseDisabledResponse } from "@/lib/exercise/enabled"
import { inspectExerciseProxmoxScope } from "@/lib/exercise/proxmox-scope"
import { resolveExerciseProxmoxCredentials } from "@/lib/exercise/service-auth"
import { finishAdminResponse, requireAdmin } from "@/lib/session/require-admin"

export async function GET(request: NextRequest) {
  const admin = await requireAdmin(request)
  if (!admin.ok) return admin.response
  const disabled = exerciseDisabledResponse()
  if (disabled) return finishAdminResponse(disabled, admin)
  let creds
  try {
    creds = resolveExerciseProxmoxCredentials()
  } catch (err) {
    return finishAdminResponse(
      NextResponse.json({
        mode: "none",
        identity: "",
        ok: false,
        problems: [err instanceof Error ? err.message : String(err)],
        warnings: [],
        pools: [],
      }),
      admin,
    )
  }
  return finishAdminResponse(NextResponse.json(await inspectExerciseProxmoxScope(creds)), admin)
}
