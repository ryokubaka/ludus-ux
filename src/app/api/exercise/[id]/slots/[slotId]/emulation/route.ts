import { NextRequest, NextResponse } from "next/server"
import { exerciseDisabledResponse } from "@/lib/exercise/enabled"
import { parseJsonBody, requireSession } from "@/lib/session/require-session"
import { resolveExerciseActor } from "@/lib/exercise/actor"
import { canManageClockAndInjects, canSeeWhiteViews, memberCanActOnSlot } from "@/lib/exercise/access"
import { getExerciseMember, getExerciseRecord, getExerciseSlot } from "@/lib/exercise/store"
import {
  controlWorkstationEmulation,
  inspectSlotEmulation,
  isEmulationProfileId,
  publishFakeInternetCustomSite,
  readSlotEmulationSummary,
  restartSlotFakeInternet,
} from "@/lib/exercise/emulation"
import { setWorkstationUser } from "@/lib/exercise/emulation-users"
import { ensureExerciseSlotTestingMode } from "@/lib/exercise/slot-lifecycle"
import { sharedRead } from "@/lib/exercise/shared-read"
import { logLuxRouteAction } from "@/lib/lux/lux-api-audit"

// Each inspection runs commands in several VMs.
const inspections = sharedRead<Awaited<ReturnType<typeof inspectSlotEmulation>>>(15_000)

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
  if (!slot || slot.exerciseId !== id) return NextResponse.json({ error: "Slot not found" }, { status: 404 })

  const actor = await resolveExerciseActor(gate.session, request)
  const member = actor.isAdmin ? null : getExerciseMember(id, actor.username)
  const cell = member?.cell ?? null
  if (!canSeeWhiteViews(actor.isAdmin, cell) && cell !== "red") {
    return NextResponse.json(
      { error: "Emulation status is not available to blue cell." },
      { status: 403 },
    )
  }
  if (!memberCanActOnSlot(actor.isAdmin, member, slot.id)) {
    return NextResponse.json({ error: "That slot is outside your exercise assignment." }, { status: 403 })
  }

  if (!canSeeWhiteViews(actor.isAdmin, cell)) {
    return NextResponse.json({ summary: await readSlotEmulationSummary(slot) })
  }

  const status = await inspections.get(slot.id, () => inspectSlotEmulation(slot, { withDirectory: true }), request.nextUrl.searchParams.get("fresh") === "1")
  return NextResponse.json({ status })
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
  if (!slot || slot.exerciseId !== id) return NextResponse.json({ error: "Slot not found" }, { status: 404 })

  const actor = await resolveExerciseActor(gate.session, request)
  const member = actor.isAdmin ? null : getExerciseMember(id, actor.username)
  if (!canManageClockAndInjects(actor.isAdmin, member?.cell ?? null)) {
    return NextResponse.json(
      { error: "Only white cell, exercise control, or admins can control emulation and fake internet." },
      { status: 403 },
    )
  }
  if (!memberCanActOnSlot(actor.isAdmin, member, slot.id)) {
    return NextResponse.json({ error: "That slot is outside your exercise assignment." }, { status: 403 })
  }

  const body = await parseJsonBody<{
    action?: unknown
    domain?: unknown
    title?: unknown
    headline?: unknown
    body?: unknown
    vmProxmoxId?: unknown
    profile?: unknown
    browseEnabled?: unknown
    officeEnabled?: unknown
    intervalMinutes?: unknown
    username?: unknown
  }>(request)

  const action = typeof body.action === "string" ? body.action : ""
  if (action === "enable_testing") {
    const res = await ensureExerciseSlotTestingMode(slot, gate.session.apiKey)
    logLuxRouteAction(request, gate.session, {
      outcome: res.ok ? "success" : "failure",
      detail: `exercise=${id} slot=${slotId} enable_testing`,
    })
    if (!res.ok) return NextResponse.json({ error: res.error || "Could not enable testing mode." }, { status: 502 })
    return NextResponse.json(res)
  }

  if (action === "restart_fake_internet") {
    const res = await restartSlotFakeInternet(slot)
    logLuxRouteAction(request, gate.session, {
      outcome: res.ok ? "success" : "failure",
      detail: `exercise=${id} slot=${slotId} restart_fake_internet`,
    })
    if (!res.ok) return NextResponse.json({ error: res.error || "Restart failed." }, { status: 502 })
    return NextResponse.json(res)
  }

  if (action === "publish_custom_site") {
    const res = await publishFakeInternetCustomSite(slot, {
      domain: typeof body.domain === "string" ? body.domain : "",
      title: typeof body.title === "string" ? body.title : "",
      headline: typeof body.headline === "string" ? body.headline : "",
      body: typeof body.body === "string" ? body.body : "",
    })
    logLuxRouteAction(request, gate.session, {
      outcome: res.ok ? "success" : "failure",
      detail: `exercise=${id} slot=${slotId} publish_custom_site=${res.domain || ""}`,
    })
    if (!res.ok) return NextResponse.json({ error: res.error || "Publish failed." }, { status: 400 })
    return NextResponse.json(res)
  }

  if (action === "set_user") {
    const vmProxmoxId = Number(body.vmProxmoxId)
    const username = typeof body.username === "string" ? body.username : ""
    if (!Number.isInteger(vmProxmoxId) || vmProxmoxId <= 0 || !username) {
      return NextResponse.json({ error: "Valid vmProxmoxId and username are required." }, { status: 400 })
    }
    const res = await setWorkstationUser(slot, { vmProxmoxId, username })
    logLuxRouteAction(request, gate.session, {
      outcome: res.ok ? "success" : "failure",
      detail: `exercise=${id} slot=${slotId} emulation=set_user vm=${vmProxmoxId} user=${username.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 64)}`,
    })
    if (!res.ok) return NextResponse.json({ error: res.error }, { status: 502 })
    return NextResponse.json(res)
  }

  if (action === "start" || action === "stop" || action === "update_profile") {
    const vmProxmoxId = Number(body.vmProxmoxId)
    if (!Number.isInteger(vmProxmoxId) || vmProxmoxId <= 0) {
      return NextResponse.json({ error: "Valid vmProxmoxId is required." }, { status: 400 })
    }
    const res = await controlWorkstationEmulation(slot, {
      vmProxmoxId,
      action,
      profile: isEmulationProfileId(body.profile) ? body.profile : undefined,
      browseEnabled: typeof body.browseEnabled === "boolean" ? body.browseEnabled : undefined,
      officeEnabled: typeof body.officeEnabled === "boolean" ? body.officeEnabled : undefined,
      intervalMinutes:
        body.intervalMinutes != null && Number.isFinite(Number(body.intervalMinutes))
          ? Number(body.intervalMinutes)
          : undefined,
    })
    logLuxRouteAction(request, gate.session, {
      outcome: res.ok ? "success" : "failure",
      detail: `exercise=${id} slot=${slotId} emulation=${action} vm=${vmProxmoxId}`,
    })
    if (!res.ok) return NextResponse.json({ error: res.error || "Workstation action failed." }, { status: 502 })
    return NextResponse.json(res)
  }

  return NextResponse.json(
    {
      error:
        "action must be enable_testing, restart_fake_internet, publish_custom_site, set_user, start, stop, or update_profile.",
    },
    { status: 400 },
  )
}
