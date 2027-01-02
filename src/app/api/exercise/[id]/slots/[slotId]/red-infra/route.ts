import { NextRequest, NextResponse } from "next/server"
import { exerciseDisabledResponse } from "@/lib/exercise/enabled"
import { parseJsonBody, requireSession } from "@/lib/session/require-session"
import { resolveExerciseActor } from "@/lib/exercise/actor"
import { canChooseEffect, canSeeEffects, memberCanActOnSlot } from "@/lib/exercise/access"
import {
  applyRedirector,
  createAdaptixListener,
  downloadPayloadArtifact,
  generateReflectraPayload,
  inspectSlotRedInfra,
  publishPayloadArtifact,
  removeRedirector,
  stopAdaptixListener,
  type RedInfraErrorCode,
} from "@/lib/exercise/red-infra"
import { proposeDelivery } from "@/lib/exercise/effect-actions"
import { getExerciseMember, getExerciseRecord, getExerciseSlot } from "@/lib/exercise/store"
import { sharedRead } from "@/lib/exercise/shared-read"
import { logLuxRouteAction } from "@/lib/lux/lux-api-audit"

function statusForCode(code: RedInfraErrorCode): number {
  switch (code) {
    case "invalid":
      return 400
    case "conflict":
    case "not_published":
      return 409
    case "not_found":
      return 404
    case "upstream":
      return 502
  }
}

function safeLogToken(value: unknown, max = 80): string {
  if (typeof value !== "string") return ""
  return value
    .trim()
    .replace(/[^A-Za-z0-9._-]/g, "_")
    .slice(0, max)
}

// Each inspection runs commands in several VMs.
const inspections = sharedRead<Awaited<ReturnType<typeof inspectSlotRedInfra>>>(15_000)

export async function GET(
  request: NextRequest,
  context: { params: Promise<{ id: string; slotId: string }> },
) {
  const gate = await requireSession(request)
  if (!gate.ok) return gate.response
  const disabled = exerciseDisabledResponse()
  if (disabled) return disabled
  const { id, slotId } = await context.params
  if (!getExerciseRecord(id)) return NextResponse.json({ error: "Exercise not found" }, { status: 404 })
  const slot = getExerciseSlot(slotId)
  if (!slot || slot.exerciseId !== id) {
    return NextResponse.json({ error: "Slot not found" }, { status: 404 })
  }
  const actor = await resolveExerciseActor(gate.session, request)
  const member = actor.isAdmin ? null : getExerciseMember(id, actor.username)
  const cell = member?.cell ?? null
  if (!canSeeEffects(actor.isAdmin, cell) || !memberCanActOnSlot(actor.isAdmin, member, slotId)) {
    return NextResponse.json(
      { error: "Red infrastructure controls are restricted to red cell, white cell, control, and admins." },
      { status: 403 },
    )
  }

  const params = request.nextUrl.searchParams
  if (params.get("download") === "1") {
    if (!actor.isAdmin) {
      return NextResponse.json({ error: "Only LUX admins can download payloads." }, { status: 403 })
    }
    const artifactId = params.get("artifactId") ?? ""
    const fileName = params.get("file") ?? ""
    const downloaded = await downloadPayloadArtifact(slot, { artifactId, fileName })
    if (!downloaded.ok) {
      return NextResponse.json({ error: downloaded.error, code: downloaded.code }, { status: statusForCode(downloaded.code) })
    }
    logLuxRouteAction(request, gate.session, {
      detail: `exercise=${id} slot=${slotId} download_artifact=${safeLogToken(artifactId)} file=${safeLogToken(fileName)}`,
    })
    return new NextResponse(new Uint8Array(downloaded.buffer), {
      status: 200,
      headers: {
        "Content-Type": "application/octet-stream",
        "Content-Disposition": `attachment; filename="${downloaded.fileName}"`,
        "Content-Length": String(downloaded.buffer.length),
        "Cache-Control": "no-store",
        "X-Content-SHA256": downloaded.sha256,
      },
    })
  }

  const inspection = await inspections.get(slot.id, () => inspectSlotRedInfra(slot), request.nextUrl.searchParams.get("fresh") === "1")
  return NextResponse.json(inspection)
}

export async function POST(request: NextRequest, context: { params: Promise<{ id: string; slotId: string }> }) {
  try {
    return await act(request, context)
  } finally {
    inspections.drop((await context.params).slotId)
  }
}

async function act(
  request: NextRequest,
  context: { params: Promise<{ id: string; slotId: string }> },
) {
  const gate = await requireSession(request)
  if (!gate.ok) return gate.response
  const disabled = exerciseDisabledResponse()
  if (disabled) return disabled
  const { id, slotId } = await context.params
  if (!getExerciseRecord(id)) return NextResponse.json({ error: "Exercise not found" }, { status: 404 })
  const slot = getExerciseSlot(slotId)
  if (!slot || slot.exerciseId !== id) {
    return NextResponse.json({ error: "Slot not found" }, { status: 404 })
  }
  const actor = await resolveExerciseActor(gate.session, request)
  const member = actor.isAdmin ? null : getExerciseMember(id, actor.username)
  const cell = member?.cell ?? null
  if (!memberCanActOnSlot(actor.isAdmin, member, slotId)) {
    return NextResponse.json({ error: "That slot is outside your exercise assignment." }, { status: 403 })
  }
  if (!canChooseEffect(actor.isAdmin, cell)) {
    return NextResponse.json(
      { error: "Only red cell or admins can deploy redirectors, listeners, and payloads." },
      { status: 403 },
    )
  }

  const body = await parseJsonBody<Record<string, unknown>>(request)
  const action = typeof body.action === "string" ? body.action : ""
  let result:
    | Awaited<ReturnType<typeof applyRedirector>>
    | Awaited<ReturnType<typeof removeRedirector>>
    | Awaited<ReturnType<typeof createAdaptixListener>>
    | Awaited<ReturnType<typeof stopAdaptixListener>>
    | Awaited<ReturnType<typeof generateReflectraPayload>>
    | Awaited<ReturnType<typeof publishPayloadArtifact>>
    | Awaited<ReturnType<typeof proposeDelivery>> = {
    ok: false,
    code: "invalid",
    error:
      "action must be apply_redirector, remove_redirector, create_listener, stop_listener, generate_payload, publish_artifact, or deliver_payload.",
  }
  let detail = `exercise=${id} slot=${slotId} action=${safeLogToken(action)}`

  switch (action) {
    case "apply_redirector":
      result = await applyRedirector(slot, body)
      detail += ` domain=${safeLogToken(body.domain)}`
      break
    case "remove_redirector":
      result = await removeRedirector(slot, { domain: body.domain })
      detail += ` domain=${safeLogToken(body.domain)}`
      break
    case "create_listener":
      result = await createAdaptixListener(slot, {
        domain: body.domain,
        listenerName: body.listenerName,
        listenerPort: body.listenerPort,
        allowedPaths: body.allowedPaths,
        userAgents: body.userAgents,
      })
      detail += ` listener=${safeLogToken(body.listenerName)} domain=${safeLogToken(body.domain)}`
      break
    case "stop_listener":
      result = await stopAdaptixListener(slot, { listenerName: body.listenerName })
      detail += ` listener=${safeLogToken(body.listenerName)}`
      break
    case "generate_payload":
      result = await generateReflectraPayload(slot, {
        listenerName: body.listenerName,
        sleepSeconds: body.sleepSeconds,
        jitter: body.jitter,
        userAgent: body.userAgent,
      })
      detail += ` listener=${safeLogToken(body.listenerName)}`
      if (result.ok && "artifact" in result && result.artifact) {
        detail += ` artifact=${safeLogToken(result.artifact.id)}`
      }
      break
    case "publish_artifact":
      result = await publishPayloadArtifact(slot, {
        artifactId: body.artifactId,
        fileName: body.fileName,
      })
      detail += ` artifact=${safeLogToken(body.artifactId)} file=${safeLogToken(body.fileName)}`
      break
    case "deliver_payload":
      // Delivery waits in the approval queue and runs when the approved effect is sent.
      result = await proposeDelivery(
        slot,
        {
          targetProxmoxId: body.targetProxmoxId,
          artifactId: body.artifactId,
          fileName: body.fileName,
          domain: body.domain,
        },
        actor.username,
      )
      detail += ` artifact=${safeLogToken(body.artifactId)} file=${safeLogToken(body.fileName)} target=${safeLogToken(String(body.targetProxmoxId ?? ""))}`
      break
    default:
      result = {
        ok: false,
        code: "invalid",
        error:
          "action must be apply_redirector, remove_redirector, create_listener, stop_listener, generate_payload, publish_artifact, or deliver_payload.",
      }
      break
  }

  logLuxRouteAction(request, gate.session, {
    outcome: result.ok ? "success" : "failure",
    detail,
  })

  if (!result.ok) {
    return NextResponse.json(
      { error: result.error, code: result.code },
      { status: statusForCode(result.code) },
    )
  }
  return NextResponse.json(result)
}
