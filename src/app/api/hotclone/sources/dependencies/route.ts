/**
 * GET  /api/hotclone/sources/dependencies?blueprintId=...
 *   Checks blueprint Ansible roles, collections, and Packer templates against the
 *   `hotclone` Ludus account (admin).
 * POST /api/hotclone/sources/dependencies
 *   Installs missing blueprint Ansible roles/collections globally (or for `hotclone`)
 *   and returns the refreshed dependency check (admin, not impersonating).
 */
import { NextResponse, type NextRequest } from "next/server"
import type { BlueprintRequirement } from "@/lib/blueprints/blueprint-dependencies"
import { callerCanUseBlueprint, requireSourceAdmin } from "@/lib/hotclone/access"
import {
  checkHotcloneBlueprintDependencies,
  installHotcloneBlueprintDependencies,
} from "@/lib/hotclone/blueprint-deps"
import { HotcloneError, hotcloneErrorResponse } from "@/lib/hotclone/errors"
import { logLuxRouteAction } from "@/lib/lux/lux-api-audit"
import { finishAdminResponse } from "@/lib/session/require-admin"

export const maxDuration = 300

function parseMissingRequirements(raw: unknown): BlueprintRequirement[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const out: BlueprintRequirement[] = []
  for (const entry of raw) {
    if (!entry || typeof entry !== "object") continue
    const row = entry as Record<string, unknown>
    const kind = row.kind
    const name = typeof row.name === "string" ? row.name.trim() : ""
    if ((kind !== "role" && kind !== "collection" && kind !== "template") || !name) continue
    out.push({
      kind,
      name,
      ...(typeof row.version === "string" && row.version.trim() ? { version: row.version.trim() } : {}),
    })
  }
  return out.length > 0 ? out : undefined
}

export async function GET(request: NextRequest) {
  const gate = await requireSourceAdmin(request, { mutating: false })
  if (!gate.ok) return gate.response
  try {
    const blueprintId = request.nextUrl.searchParams.get("blueprintId")?.trim() ?? ""
    if (!blueprintId || blueprintId.length > 200) {
      throw new HotcloneError("bad_request", "blueprintId is required.")
    }
    if (!(await callerCanUseBlueprint(gate.caller, blueprintId))) {
      throw new HotcloneError("source_not_found", "That blueprint is not in your Ludus account.")
    }
    const check = await checkHotcloneBlueprintDependencies({
      blueprintId,
      adminApiKey: gate.caller.apiKey,
    })
    return finishAdminResponse(NextResponse.json(check), gate.admin)
  } catch (err) {
    return hotcloneErrorResponse("hotclone/sources/dependencies", err)
  }
}

export async function POST(request: NextRequest) {
  const gate = await requireSourceAdmin(request, { mutating: true })
  if (!gate.ok) return gate.response
  const session = gate.admin.session
  try {
    const body = (await request.json().catch(() => null)) as {
      blueprintId?: unknown
      missing?: unknown
    } | null
    const blueprintId = typeof body?.blueprintId === "string" ? body.blueprintId.trim() : ""
    if (!blueprintId || blueprintId.length > 200) {
      throw new HotcloneError("bad_request", "blueprintId is required.")
    }
    if (!(await callerCanUseBlueprint(gate.caller, blueprintId, { fresh: true }))) {
      throw new HotcloneError("source_not_found", "That blueprint is not in your Ludus account.")
    }
    const missing = parseMissingRequirements(body?.missing)
    const result = await installHotcloneBlueprintDependencies({
      blueprintId,
      missing,
      adminApiKey: gate.caller.apiKey,
    })
    const check = await checkHotcloneBlueprintDependencies({
      blueprintId,
      adminApiKey: gate.caller.apiKey,
    })
    logLuxRouteAction(request, session, {
      outcome: result.ok ? "success" : "failure",
      detail: `hotclone-deps blueprint=${blueprintId} installed=${result.installed.length} failed=${result.failed.length}`,
    })
    return finishAdminResponse(
      NextResponse.json({
        ok: result.ok,
        installed: result.installed,
        failed: result.failed,
        check,
      }),
      gate.admin,
    )
  } catch (err) {
    logLuxRouteAction(request, session, {
      outcome: "failure",
      detail: err instanceof HotcloneError ? err.code : "error",
    })
    return hotcloneErrorResponse("hotclone/sources/dependencies", err)
  }
}
