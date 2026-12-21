/**
 * GET  /api/settings/lux-host — live lux-host status on the Ludus host using saved Settings (admin).
 * POST /api/settings/lux-host — check, sync, or install/reinstall lux-host using saved Settings (admin).
 */
import { NextRequest, NextResponse } from "next/server"
import { logLuxRouteAction } from "@/lib/lux/lux-api-audit"
import {
  getLuxHostStatus,
  installLuxHostFromSavedSettings,
  syncLuxHostFromSavedSettings,
} from "@/lib/lux/lux-host-status"
import type { LuxHostAction } from "@/lib/lux/lux-host-types"
import { finishAdminResponse, requireAdmin } from "@/lib/session/require-admin"
import { parseJsonBody } from "@/lib/session/require-session"

const ACTIONS: readonly LuxHostAction[] = ["check", "sync", "install"]

type Body = {
  action?: unknown
  rootPassword?: unknown
}

export async function GET(request: NextRequest) {
  const admin = await requireAdmin(request)
  if (!admin.ok) return admin.response
  const status = await getLuxHostStatus()
  return finishAdminResponse(NextResponse.json(status), admin)
}

export async function POST(request: NextRequest) {
  const admin = await requireAdmin(request)
  if (!admin.ok) return admin.response

  const body = await parseJsonBody<Body>(request, {})
  const action = typeof body?.action === "string" ? (body.action as LuxHostAction) : null
  if (!action || !ACTIONS.includes(action)) {
    return finishAdminResponse(
      NextResponse.json({ error: "The action must be check, sync, or install." }, { status: 400 }),
      admin,
    )
  }

  switch (action) {
    case "check": {
      const status = await getLuxHostStatus()
      logLuxRouteAction(request, admin.session, { detail: "lux-host check" })
      return finishAdminResponse(NextResponse.json({ ok: true, status }), admin)
    }
    case "sync": {
      const result = await syncLuxHostFromSavedSettings()
      logLuxRouteAction(request, admin.session, {
        detail: result.ok ? "lux-host sync" : `lux-host sync: ${(result.error || "failed").slice(0, 200)}`,
        outcome: result.ok ? "success" : "failure",
      })
      const httpStatus = result.ok ? 200 : /requires root SSH|not configured|empty/i.test(result.error || "") ? 400 : 502
      return finishAdminResponse(NextResponse.json(result, { status: httpStatus }), admin)
    }
    case "install": {
      const rootPassword = typeof body?.rootPassword === "string" ? body.rootPassword : ""
      const result = await installLuxHostFromSavedSettings(rootPassword)
      logLuxRouteAction(request, admin.session, {
        detail: result.ok ? "lux-host install" : `lux-host install: ${(result.error || "failed").slice(0, 200)}`,
        outcome: result.ok ? "success" : "failure",
      })
      const httpStatus = result.ok
        ? 200
        : /required|empty|newline|plain Linux|Could not SSH as root|cannot install this rule|authentication|incorrect password/i.test(
              result.error || "",
            )
          ? 400
          : 500
      return finishAdminResponse(NextResponse.json(result, { status: httpStatus }), admin)
    }
    default: {
      const exhaustive: never = action
      return exhaustive
    }
  }
}
