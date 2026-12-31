import { NextRequest, NextResponse } from "next/server"
import { bustAdminCache } from "@/lib/admin/admin-data"
import { exerciseDisabledResponse } from "@/lib/exercise/enabled"
import { resolveExerciseLudusApiKey } from "@/lib/exercise/service-auth"
import { discoverControlRangeCaldera } from "@/lib/exercise/slot-lifecycle"
import { getExerciseRecord, updateExerciseSettings } from "@/lib/exercise/store"
import { rangeExists } from "@/lib/hotclone/ludus-range"
import { ludusBlueprintApiPath } from "@/lib/ludus/ludus-blueprint-proxy-path"
import { ludusRequest } from "@/lib/ludus/ludus-client"
import { ludusCallerFromGetUser } from "@/lib/ludus/ludus-user-from-profile"
import { logLuxRouteAction } from "@/lib/lux/lux-api-audit"
import { setOwnership } from "@/lib/range/range-ownership-store"
import { finishAdminResponse, requireAdmin } from "@/lib/session/require-admin"
import { parseJsonBody } from "@/lib/session/require-session"
import { substituteRangeIdInConfig } from "@/lib/templates/range-config-templates"

const RANGE_ID_RE = /^[A-Za-z][A-Za-z0-9_-]{1,31}$/

/**
 * POST /api/exercise/control-zone
 * One-click provisioning of a dedicated `training-control-zone` Ludus range for
 * automated Caldera exercises (admin only). Optionally attaches `controlRangeId`
 * to an existing exercise.
 */
export async function POST(request: NextRequest) {
  const admin = await requireAdmin(request)
  if (!admin.ok) return admin.response
  const disabled = exerciseDisabledResponse()
  if (disabled) return finishAdminResponse(disabled, admin)

  const body = await parseJsonBody<{
    rangeId?: unknown
    blueprintId?: unknown
    exerciseId?: unknown
  }>(request)

  const rangeId = typeof body.rangeId === "string" && body.rangeId.trim() ? body.rangeId.trim().toUpperCase() : "CTRL1"
  if (!RANGE_ID_RE.test(rangeId)) {
    return finishAdminResponse(
      NextResponse.json(
        { error: "Control range ID must start with a letter and use 2-32 letters, digits, hyphens, or underscores." },
        { status: 400 },
      ),
      admin,
    )
  }

  const blueprintId =
    typeof body.blueprintId === "string" && body.blueprintId.trim()
      ? body.blueprintId.trim()
      : "ryokubaka-ludus-source-meow/training-control-zone"

  const exerciseId = typeof body.exerciseId === "string" && body.exerciseId.trim() ? body.exerciseId.trim() : null
  if (exerciseId && !getExerciseRecord(exerciseId)) {
    return finishAdminResponse(NextResponse.json({ error: "Exercise not found" }, { status: 404 }), admin)
  }

  const apiKey = resolveExerciseLudusApiKey(admin.session.apiKey)
  if (!apiKey) {
    return finishAdminResponse(
      NextResponse.json({ error: "No service or admin Ludus API key is configured." }, { status: 500 }),
      admin,
    )
  }

  try {
    let created = false
    const exists = await rangeExists(apiKey, rangeId)
    if (!exists) {
      const who = await ludusRequest<unknown>("/user", { apiKey })
      const caller = who.data ? ludusCallerFromGetUser(who.data, "") : null
      const createBody: Record<string, unknown> = {
        rangeID: rangeId,
        name: `Exercise Control Zone (${rangeId})`,
        description: "Dedicated out-of-scope Control Zone hosting shared Caldera for LUX cyber exercises",
      }
      if (caller?.userId) createBody.userID = [caller.userId]
      const res = await ludusRequest("/ranges/create", {
        method: "POST",
        apiKey,
        useAdminEndpoint: true,
        body: createBody,
      })
      if (res.error && res.status !== 409) {
        throw new Error(`Could not create Control Zone range ${rangeId}: ${res.error}`)
      }
      if (caller?.userId) {
        await ludusRequest(
          `/ranges/assign/${encodeURIComponent(caller.userId)}/${encodeURIComponent(rangeId)}`,
          { method: "POST", apiKey },
        ).catch(() => null)
        setOwnership(rangeId, caller.userId, caller.userId)
        bustAdminCache()
      }
      created = true
    }

    const applyPath = `${ludusBlueprintApiPath(blueprintId, "apply")}?rangeID=${encodeURIComponent(rangeId)}`
    const apply = await ludusRequest(applyPath, { method: "POST", apiKey, timeout: 60_000 })
    if (apply.error) {
      const isNotFound = apply.status === 404 || /\b404\b/i.test(apply.error)
      if (!isNotFound) {
        throw new Error(`Could not apply blueprint ${blueprintId}: ${apply.error}`)
      }
      const cfgRes = await ludusRequest<{ result?: string } | string>(
        ludusBlueprintApiPath(blueprintId, "config"),
        { apiKey, timeout: 30_000 },
      )
      const rawYaml =
        typeof cfgRes.data === "string"
          ? cfgRes.data
          : typeof cfgRes.data?.result === "string"
            ? cfgRes.data.result
            : ""
      if (cfgRes.error || !rawYaml.trim()) {
        throw new Error(`Could not load Control Zone blueprint ${blueprintId}: ${apply.error}`)
      }
      const resolvedYaml = substituteRangeIdInConfig(rawYaml, rangeId)
      const formData = new FormData()
      formData.append("file", new Blob([resolvedYaml], { type: "application/x-yaml" }), "range-config.yml")
      formData.append("force", "true")
      const upload = await ludusRequest(`/range/config?rangeID=${encodeURIComponent(rangeId)}`, {
        method: "PUT",
        apiKey,
        body: formData,
        timeout: 60_000,
      })
      if (upload.error) {
        throw new Error(`Could not upload Control Zone config for ${rangeId}: ${upload.error}`)
      }
    }

    const deploy = await ludusRequest(`/range/deploy?rangeID=${encodeURIComponent(rangeId)}`, {
      method: "POST",
      apiKey,
      body: { tags: "all", force: false },
      timeout: 60_000,
    })
    if (deploy.error) {
      throw new Error(`Could not start deploy for ${rangeId}: ${deploy.error}`)
    }

    if (exerciseId) {
      const discovered = await discoverControlRangeCaldera(rangeId, apiKey).catch(() => null)
      updateExerciseSettings(exerciseId, {
        controlRangeId: rangeId,
        ...(discovered?.calderaUrl ? { controlCalderaUrl: discovered.calderaUrl } : {}),
        ...(discovered?.calderaApiKey ? { controlCalderaApiKey: discovered.calderaApiKey } : {}),
        ...(discovered?.calderaVmProxmoxId != null ? { controlCalderaVmProxmoxId: discovered.calderaVmProxmoxId } : {}),
      })
    }

    bustAdminCache()
    logLuxRouteAction(request, admin.session, {
      detail: `deploy_control_zone range=${rangeId} blueprint=${blueprintId}${exerciseId ? ` exercise=${exerciseId}` : ""}`,
    })
    return finishAdminResponse(
      NextResponse.json({ ok: true, rangeId, blueprintId, created, deployStarted: true }),
      admin,
    )
  } catch (err) {
    const message = err instanceof Error ? err.message : "Could not deploy Control Zone."
    logLuxRouteAction(request, admin.session, { outcome: "failure", detail: `deploy_control_zone ${rangeId}: ${message}` })
    return finishAdminResponse(NextResponse.json({ error: message }, { status: 500 }), admin)
  }
}
