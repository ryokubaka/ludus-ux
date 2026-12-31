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
  restartSlotFakeInternet,
} from "@/lib/exercise/emulation"
import { ensureExerciseSlotTestingMode } from "@/lib/exercise/slot-lifecycle"
import { logLuxRouteAction } from "@/lib/lux/lux-api-audit"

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
  if (!canSeeWhiteViews(actor.isAdmin, member?.cell ?? null)) {
    return NextResponse.json(
      { error: "Emulation and Fake Internet controls are restricted to white cell, control, and admins." },
      { status: 403 },
    )
  }
  if (!memberCanActOnSlot(actor.isAdmin, member, slot.id)) {
    return NextResponse.json({ error: "That slot is outside your exercise assignment." }, { status: 403 })
  }

  const status = await inspectSlotEmulation(slot)
  return NextResponse.json({ status })
}

export async function POST(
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
        "action must be enable_testing, restart_fake_internet, publish_custom_site, start, stop, or update_profile.",
    },
    { status: 400 },
  )
}
