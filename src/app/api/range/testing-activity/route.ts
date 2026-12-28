/**
 * POST /api/range/testing-activity
 * Body: { rangeId, opType: "testing_allow_add" | "testing_allow_remove", detail, success }
 * Appends a row to lux_range_testing_events for the Testing page activity list.
 */

import { NextRequest, NextResponse } from "next/server"
import { resolveAdminImpersonationFromRequest } from "@/lib/admin/admin-impersonation-request"
import { requireSession } from "@/lib/session/require-session"
import { denyExerciseRangeIfNeeded } from "@/lib/exercise/guard"
import { insertLuxTestingEvent, pruneLuxRangeLogMarkers } from "@/lib/logs/range-log-markers-store"
import type { LuxTestingOpType } from "@/lib/logs/range-log-marker-types"
import { logLuxRouteAction } from "@/lib/lux/lux-api-audit"

const DETAIL_MAX = 500

function isAllowlistTestingOpType(s: string): s is "testing_allow_add" | "testing_allow_remove" {
  return s === "testing_allow_add" || s === "testing_allow_remove"
}

async function getEffective(
  request: NextRequest,
  session: {
    username: string
    isAdmin: boolean
    impersonationApiKey?: string
    impersonationUserId?: string
    impersonationLudusUserId?: string
    impersonationSshLogin?: string
  },
) {
  const imp = await resolveAdminImpersonationFromRequest(session, request)
  return {
    effectiveUsername:
      imp.apiKey
        ? (imp.sshLogin || imp.ludusPrincipal || session.username).trim()
        : session.username,
  }
}

export async function POST(request: NextRequest) {
  try {
    pruneLuxRangeLogMarkers()
  } catch (err) {
    console.warn("[testing-activity] pruneLuxRangeLogMarkers:", (err as Error).message)
  }

  const gate = await requireSession(request)
  if (!gate.ok) return gate.response
  const session = gate.session

  let body: { rangeId?: unknown; opType?: unknown; detail?: unknown; success?: unknown }
  try {
    body = await request.json()
  } catch {
    return NextResponse.json({ error: "Invalid JSON" }, { status: 400 })
  }

  const rangeId = typeof body.rangeId === "string" ? body.rangeId.trim() : ""
  if (!rangeId) return NextResponse.json({ error: "rangeId required" }, { status: 400 })
  const exerciseDenied = await denyExerciseRangeIfNeeded(session, request, rangeId, true)
  if (exerciseDenied) return exerciseDenied

  const opTypeRaw = typeof body.opType === "string" ? body.opType.trim() : ""
  if (!isAllowlistTestingOpType(opTypeRaw)) {
    return NextResponse.json({ error: "opType must be testing_allow_add or testing_allow_remove" }, { status: 400 })
  }
  const opType: LuxTestingOpType = opTypeRaw

  let detail: string | null =
    typeof body.detail === "string" ? body.detail.trim().slice(0, DETAIL_MAX) : null
  if (!detail) detail = null

  const success = body.success === true

  const { effectiveUsername } = await getEffective(request, session)
  const now = Date.now()

  const id = insertLuxTestingEvent({
    rangeId,
    username: effectiveUsername,
    opType,
    rangeOpId: null,
    requestedAt: now,
    completedAt: now,
    success,
    ludusLogId: null,
    detail,
  })

  logLuxRouteAction(request, session, { detail: `${opType} success=${success}` })
  return NextResponse.json({ id })
}
