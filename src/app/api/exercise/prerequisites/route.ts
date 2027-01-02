import { NextRequest, NextResponse } from "next/server"
import { exerciseDisabledResponse } from "@/lib/exercise/enabled"
import {
  checkExercisePrerequisites,
  installExercisePrerequisites,
  type PrerequisiteOptions,
} from "@/lib/exercise/prerequisites"
import { resolveExerciseLudusApiKey } from "@/lib/exercise/service-auth"
import { revalidateAfterSourceMutation } from "@/lib/ludus/ludus-cache-revalidate"
import { logLuxRouteAction } from "@/lib/lux/lux-api-audit"
import { finishAdminResponse, requireAdmin, type RequireAdminOk } from "@/lib/session/require-admin"
import { parseJsonBody } from "@/lib/session/require-session"
import { effectiveScopeTagFromSession } from "@/lib/session/effective-scope"
import { assertSafeTemplateRepoUrl } from "@/lib/templates/safe-template-repo-url"
import { logAndSafeError } from "@/lib/ui/safe-client-error"

export const maxDuration = 600

/** One install at a time: a second click would add the same things again. */
let installing = false

const text = (value: unknown) => (typeof value === "string" ? value.trim() : "")

function respond(admin: RequireAdminOk, body: unknown, status = 200) {
  return finishAdminResponse(NextResponse.json(body, { status }), admin)
}

/**
 * GET /api/exercise/prerequisites?blueprintId=&exact=1&controlZone=1
 * What exercise ranges still need before they can deploy (admin only).
 */
export async function GET(request: NextRequest) {
  const admin = await requireAdmin(request)
  if (!admin.ok) return admin.response
  const disabled = exerciseDisabledResponse()
  if (disabled) return finishAdminResponse(disabled, admin)

  const apiKey = resolveExerciseLudusApiKey(admin.session.apiKey)
  const query = request.nextUrl.searchParams
  const opts: PrerequisiteOptions = {
    blueprintId: text(query.get("blueprintId")),
    exact: query.get("exact") === "1",
    controlZone: query.get("controlZone") === "1",
  }
  try {
    const status = await checkExercisePrerequisites(apiKey, opts)
    return respond(admin, { ...status, installing })
  } catch (err) {
    return respond(admin, { error: logAndSafeError("exercise/prerequisites", err, "Could not check prerequisites") }, 502)
  }
}

/**
 * POST /api/exercise/prerequisites
 * Add the source, blueprints, roles and templates that are missing (admin only).
 */
export async function POST(request: NextRequest) {
  const admin = await requireAdmin(request)
  if (!admin.ok) return admin.response
  const disabled = exerciseDisabledResponse()
  if (disabled) return finishAdminResponse(disabled, admin)

  const body = await parseJsonBody<{
    blueprintId?: unknown
    exact?: unknown
    controlZone?: unknown
    sourceUrl?: unknown
    sourceRef?: unknown
  }>(request)
  const sourceUrl = text(body.sourceUrl)
  if (sourceUrl) {
    const safe = assertSafeTemplateRepoUrl(sourceUrl)
    if (!safe.ok) return respond(admin, { error: safe.error }, 400)
  }
  if (installing) return respond(admin, { error: "Prerequisites are already being installed." }, 409)

  installing = true
  try {
    const result = await installExercisePrerequisites(resolveExerciseLudusApiKey(admin.session.apiKey), {
      blueprintId: text(body.blueprintId),
      exact: body.exact === true,
      controlZone: body.controlZone === true,
      sourceUrl,
      sourceRef: text(body.sourceRef),
    })
    revalidateAfterSourceMutation(effectiveScopeTagFromSession(admin.session))
    const failed = result.steps.filter((s) => !s.ok).map((s) => s.label)
    logLuxRouteAction(request, admin.session, {
      outcome: failed.length > 0 ? "failure" : "success",
      detail: `exercise_prerequisites steps=${result.steps.length}${failed.length ? ` failed=${failed.join(",")}` : ""}`,
    })
    return respond(admin, result)
  } catch (err) {
    logLuxRouteAction(request, admin.session, { outcome: "failure", detail: "exercise_prerequisites" })
    return respond(admin, { error: logAndSafeError("exercise/prerequisites", err, "Could not install prerequisites") }, 502)
  } finally {
    installing = false
  }
}
