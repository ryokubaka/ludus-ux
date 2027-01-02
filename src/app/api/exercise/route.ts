import { NextRequest, NextResponse } from "next/server"
import { exerciseDisabledResponse } from "@/lib/exercise/enabled"
import { requireSession, parseJsonBody } from "@/lib/session/require-session"
import { requireAdmin, finishAdminResponse } from "@/lib/session/require-admin"
import { resolveExerciseActor } from "@/lib/exercise/actor"
import { assertExerciseHotcloneAllowed } from "@/lib/exercise/hotclone-support"
import { checkCloneSource } from "@/lib/exercise/platform/clone-source"
import { startSlotJob } from "@/lib/exercise/platform/slot-jobs"
import { setSlotAnalystSeats } from "@/lib/exercise/platform/slot-plans"
import { resolveExerciseLudusApiKey } from "@/lib/exercise/service-auth"
import { assertRangesAttachable } from "@/lib/exercise/range-attach"
import { seedDefaultTrainingScenario } from "@/lib/exercise/gateway-store"
import {
  discoverControlRangeCaldera,
  provisionExerciseSlotRange,
  syncSlotVmsFromLudus,
} from "@/lib/exercise/slot-lifecycle"
import {
  createExerciseRecord,
  createExerciseSlot,
  deleteExerciseRecord,
  getExerciseRecord,
  getExerciseSlot,
  setExerciseMember,
  updateExerciseSettings,
} from "@/lib/exercise/store"
import {
  isExerciseCalderaTransport,
  isExerciseCell,
  isExerciseRedOpsMode,
  type ExerciseSlot,
} from "@/lib/exercise/types"
import { exercisesForActor } from "@/lib/exercise/view"
import { logLuxRouteAction } from "@/lib/lux/lux-api-audit"

interface WizardSlotInput {
  name?: unknown
  rangeId?: unknown
  blueprintId?: unknown
  hotcloneSourceId?: unknown
  calderaTransport?: unknown
  calderaUrl?: unknown
  calderaApiKey?: unknown
  mode?: unknown
  analystSeats?: unknown
}

interface WizardMemberInput {
  username?: unknown
  cell?: unknown
  slotIndex?: unknown
}

export async function GET(request: NextRequest) {
  const gate = await requireSession(request)
  if (!gate.ok) return gate.response
  const disabled = exerciseDisabledResponse()
  if (disabled) return disabled
  const actor = await resolveExerciseActor(gate.session, request)
  return NextResponse.json({ exercises: exercisesForActor(actor), isAdmin: actor.isAdmin })
}

export async function POST(request: NextRequest) {
  const admin = await requireAdmin(request)
  if (!admin.ok) return admin.response
  const disabled = exerciseDisabledResponse()
  if (disabled) return finishAdminResponse(disabled, admin)
  const body = await parseJsonBody<{
    name?: unknown
    description?: unknown
    rangeId?: unknown
    initialSlotName?: unknown
    scenarioId?: unknown
    seedDefaultScenario?: unknown
    startingScore?: unknown
    checkIntervalSeconds?: unknown
    redOpsMode?: unknown
    controlRangeId?: unknown
    slots?: unknown
    members?: unknown
    autoProvision?: unknown
    background?: unknown
  }>(request)

  const name = typeof body.name === "string" ? body.name : ""
  const rangeId = typeof body.rangeId === "string" ? body.rangeId : ""
  const rawSlots = Array.isArray(body.slots) ? (body.slots as WizardSlotInput[]) : []
  const rawMembers = Array.isArray(body.members) ? (body.members as WizardMemberInput[]) : []
  const autoProvision = body.autoProvision === true

  let createdExerciseId: string | null = null
  try {
    if (rawSlots.some((s) => s.mode === "hotclone")) assertExerciseHotcloneAllowed()
    for (const sourceId of new Set(rawSlots.flatMap((s) => (s.mode === "hotclone" && typeof s.hotcloneSourceId === "string" ? [s.hotcloneSourceId.trim()] : [])))) {
      if (!sourceId) continue
      const { problem } = await checkCloneSource(sourceId, resolveExerciseLudusApiKey(admin.session.apiKey))
      if (problem) throw new Error(problem)
    }
    await assertRangesAttachable(
      rawSlots.length === 0 ? [rangeId] : rawSlots.map((s) => (typeof s.rangeId === "string" ? s.rangeId : "")),
      admin.session.apiKey,
      typeof body.controlRangeId === "string" ? body.controlRangeId : null,
    )

    let resolvedScenarioId =
      typeof body.scenarioId === "string" && body.scenarioId.trim() ? body.scenarioId.trim() : null

    if (!resolvedScenarioId && body.seedDefaultScenario === true) {
      const seeded = seedDefaultTrainingScenario(admin.session.username)
      resolvedScenarioId = seeded.id
    }

    const exercise = createExerciseRecord({
      name,
      description: typeof body.description === "string" ? body.description : "",
      rangeId: rawSlots.length === 0 ? rangeId || undefined : undefined,
      initialSlotName:
        rawSlots.length === 0 && typeof body.initialSlotName === "string"
          ? body.initialSlotName
          : undefined,
      scenarioId: resolvedScenarioId,
      startingScore: body.startingScore != null ? Number(body.startingScore) : undefined,
      checkIntervalSeconds:
        body.checkIntervalSeconds != null ? Number(body.checkIntervalSeconds) : undefined,
      redOpsMode: isExerciseRedOpsMode(body.redOpsMode) ? body.redOpsMode : "caldera",
      controlRangeId:
        typeof body.controlRangeId === "string" && body.controlRangeId.trim()
          ? body.controlRangeId.trim()
          : null,
      createdBy: admin.session.username,
    })
    createdExerciseId = exercise.id

    if (exercise.redOpsMode === "caldera" && exercise.controlRangeId) {
      const discovered = await discoverControlRangeCaldera(
        exercise.controlRangeId,
        admin.session.apiKey,
      ).catch(() => null)
      if (discovered && (discovered.calderaUrl || discovered.calderaApiKey || discovered.calderaVmProxmoxId != null)) {
        updateExerciseSettings(exercise.id, {
          ...(discovered.calderaUrl ? { controlCalderaUrl: discovered.calderaUrl } : {}),
          ...(discovered.calderaApiKey ? { controlCalderaApiKey: discovered.calderaApiKey } : {}),
          ...(discovered.calderaVmProxmoxId != null
            ? { controlCalderaVmProxmoxId: discovered.calderaVmProxmoxId }
            : {}),
        })
      }
    }

    const createdSlots: Array<{ slot: ExerciseSlot; mode: "new" | "hotclone" | "existing" }> = []
    for (const s of rawSlots) {
      const slotName = typeof s.name === "string" ? s.name.trim() : ""
      const slotRangeId = typeof s.rangeId === "string" ? s.rangeId.trim() : ""
      if (!slotName || !slotRangeId) {
        throw new Error("Each blue-team slot requires both a team name and a range ID.")
      }
      const mode: "new" | "hotclone" | "existing" =
        s.mode === "existing" ? "existing" : s.mode === "hotclone" ? "hotclone" : "new"
      const hotcloneSourceId =
        typeof s.hotcloneSourceId === "string" && s.hotcloneSourceId.trim()
          ? s.hotcloneSourceId.trim()
          : null
      if (mode === "hotclone" && !hotcloneSourceId) {
        throw new Error(`Select a Hot Clone source for ${slotName}.`)
      }
      const slot = createExerciseSlot({
        exerciseId: exercise.id,
        name: slotName,
        rangeId: slotRangeId,
        blueprintId: typeof s.blueprintId === "string" && s.blueprintId.trim() ? s.blueprintId.trim() : undefined,
        hotcloneSourceId: mode === "hotclone" ? hotcloneSourceId : null,
        calderaTransport: isExerciseCalderaTransport(s.calderaTransport) ? s.calderaTransport : "guest_agent",
        calderaUrl: typeof s.calderaUrl === "string" && s.calderaUrl.trim() ? s.calderaUrl.trim() : null,
        calderaApiKey: typeof s.calderaApiKey === "string" && s.calderaApiKey.trim() ? s.calderaApiKey.trim() : null,
      })
      if (mode === "new" && s.analystSeats != null && Number(s.analystSeats) !== 1) setSlotAnalystSeats(slot.id, Number(s.analystSeats))
      createdSlots.push({ slot, mode })
    }

    const assignedMembers = []
    for (const m of rawMembers) {
      const username = typeof m.username === "string" ? m.username.trim() : ""
      if (!username || !isExerciseCell(m.cell)) continue
      let slotId: string | null = null
      if (m.cell === "blue") {
        const idx = typeof m.slotIndex === "number" ? m.slotIndex : 0
        slotId = createdSlots[idx]?.slot.id ?? createdSlots[0]?.slot.id ?? null
      } else if (typeof m.slotIndex === "number" && createdSlots[m.slotIndex]) {
        slotId = createdSlots[m.slotIndex]!.slot.id
      }
      assignedMembers.push(setExerciseMember(exercise.id, username, m.cell, slotId))
    }

    const slotResults: Array<{
      slotId: string
      rangeId: string
      action: "provision" | "hotclone" | "sync_vms" | "none"
      ok: boolean
      syncedCount?: number
      hotcloneJobId?: string
      queued?: boolean
      error?: string
    }> = []

    let jobId: string | undefined
    const toDeploy = createdSlots.filter((c) => c.mode !== "existing").map((c) => c.slot.id)
    if (autoProvision && body.background === true && toDeploy.length > 0) {
      jobId = startSlotJob(exercise.id, "provision", toDeploy, admin.session.username, admin.session.apiKey).id
    } else if (autoProvision && createdSlots.length > 0) {
      for (const entry of createdSlots) {
        if (entry.mode === "existing") {
          try {
            const sync = await syncSlotVmsFromLudus(entry.slot, admin.session.apiKey, { manual: true })
            slotResults.push({
              slotId: entry.slot.id,
              rangeId: entry.slot.rangeId,
              action: "sync_vms",
              ok: !sync.missing,
              syncedCount: sync.synced.length,
              ...(sync.missing ? { error: `Range ${entry.slot.rangeId} does not exist on Ludus.` } : {}),
            })
          } catch (err) {
            slotResults.push({
              slotId: entry.slot.id,
              rangeId: entry.slot.rangeId,
              action: "sync_vms",
              ok: false,
              error: err instanceof Error ? err.message : "Could not sync VMs.",
            })
          }
        } else {
          try {
            const res = await provisionExerciseSlotRange(
              entry.slot,
              admin.session.apiKey,
              admin.session.username,
            )
            slotResults.push({
              slotId: entry.slot.id,
              rangeId: entry.slot.rangeId,
              action: entry.mode === "hotclone" ? "hotclone" : "provision",
              ok: true,
              hotcloneJobId: res.hotcloneJobId,
              ...(res.queued ? { queued: true } : {}),
            })
          } catch (err) {
            slotResults.push({
              slotId: entry.slot.id,
              rangeId: entry.slot.rangeId,
              action: entry.mode === "hotclone" ? "hotclone" : "provision",
              ok: false,
              error: err instanceof Error ? err.message : "Could not deploy slot range.",
            })
          }
        }
      }
    }

    logLuxRouteAction(request, admin.session, {
      detail: `exercise=${exercise.id} name=${exercise.name} slots=${createdSlots.length} members=${assignedMembers.length}`,
    })
    return finishAdminResponse(
      NextResponse.json({
        exercise: getExerciseRecord(exercise.id) ?? exercise,
        slots: createdSlots.map((c) => getExerciseSlot(c.slot.id) ?? c.slot),
        members: assignedMembers,
        slotResults,
        ...(jobId ? { jobId } : {}),
      }),
      admin,
    )
  } catch (err) {
    if (createdExerciseId) {
      try {
        deleteExerciseRecord(createdExerciseId)
      } catch {
        // best-effort rollback
      }
    }
    const message = err instanceof Error ? err.message : "Could not create the exercise."
    logLuxRouteAction(request, admin.session, { outcome: "failure", detail: message })
    return finishAdminResponse(NextResponse.json({ error: message }, { status: 400 }), admin)
  }
}
