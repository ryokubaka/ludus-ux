/**
 * GET  /api/hotclone/deploys — recent deploy jobs. A user sees their own; an admin who is not impersonating sees all.
 * POST /api/hotclone/deploys — deploy a range from a Hot Clone source. Impersonation is honored.
 */
import { NextResponse, type NextRequest } from "next/server"
import { resolveCaller } from "@/lib/hotclone/access"
import { parseDeployRequest, startHotcloneDeploy } from "@/lib/hotclone/deploy-service"
import { HotcloneError, hotcloneErrorResponse } from "@/lib/hotclone/errors"
import { listJobs } from "@/lib/hotclone/store"
import type { HotcloneDeploysResponse } from "@/lib/hotclone/types"
import { logLuxRouteAction } from "@/lib/lux/lux-api-audit"
import { resolveSession } from "@/lib/session/session"

const DEFAULT_LIMIT = 20
const MAX_LIMIT = 100

function parseLimit(raw: string | null): number {
  if (raw == null || raw.trim() === "") return DEFAULT_LIMIT
  if (!/^\d{1,4}$/.test(raw.trim())) throw new HotcloneError("bad_request", "limit must be a number from 1 to 100.")
  return Math.max(1, Math.min(MAX_LIMIT, Number(raw.trim())))
}

function parseTargetRangeId(raw: string | null): string | undefined {
  if (raw == null || raw.trim() === "") return undefined
  const value = raw.trim()
  if (!/^[A-Za-z0-9._-]{1,64}$/.test(value)) {
    throw new HotcloneError("bad_request", "targetRangeId is not valid.")
  }
  return value
}

export async function GET(request: NextRequest) {
  const session = await resolveSession(request)
  if (!session) return NextResponse.json({ error: "Not authenticated" }, { status: 401 })
  try {
    const limit = parseLimit(request.nextUrl.searchParams.get("limit"))
    const targetRangeId = parseTargetRangeId(request.nextUrl.searchParams.get("targetRangeId"))
    const caller = await resolveCaller(session, request)
    const seeAll = caller.isAdmin && !caller.impersonating
    const body: HotcloneDeploysResponse = {
      jobs: listJobs({
        kind: "deploy",
        limit,
        ...(targetRangeId ? { targetRangeId } : {}),
        ...(seeAll ? {} : { username: caller.ownerUsername }),
      }),
    }
    return NextResponse.json(body)
  } catch (err) {
    return hotcloneErrorResponse("hotclone/deploys", err)
  }
}

export async function POST(request: NextRequest) {
  const session = await resolveSession(request)
  if (!session) return NextResponse.json({ error: "Not authenticated" }, { status: 401 })
  try {
    const body = parseDeployRequest(await request.json().catch(() => null))
    const caller = await resolveCaller(session, request)
    const started = await startHotcloneDeploy(caller, body)
    logLuxRouteAction(request, session, {
      detail: `job=${started.jobId} source=${started.sourceId} target=${started.targetRangeId}`,
    })
    return NextResponse.json(started, { status: 202 })
  } catch (err) {
    logLuxRouteAction(request, session, {
      outcome: "failure",
      detail: err instanceof HotcloneError ? err.code : "error",
    })
    return hotcloneErrorResponse("hotclone/deploys", err)
  }
}
