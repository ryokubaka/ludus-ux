"use client"

import { useEffect, useState } from "react"
import { Badge } from "@/components/ui/badge"
import { formatDurationShort } from "@/lib/exercise/format-time"
import { statusBadge } from "@/lib/ui/status-colors"
import { calderaLinkOutcome, effectExecutes, effectUsesCaldera } from "@/lib/exercise/types"
import type {
  ControlZoneState,
  ExerciseCell,
  ExerciseEffect,
  ExerciseEffectStatus,
  ExerciseSlot,
  ExerciseSlotStatus,
} from "@/lib/exercise/types"

type Tone = Parameters<typeof statusBadge>[0]

const SLOT_STATUS: Record<ExerciseSlotStatus, { label: string; tone: Tone }> = {
  not_deployed: { label: "Not deployed", tone: "neutral" },
  provisioning: { label: "Deploying", tone: "info" },
  ready: { label: "Ready", tone: "success" },
  running: { label: "Ready", tone: "success" },
  resetting: { label: "Resetting", tone: "info" },
  error: { label: "Error", tone: "error" },
}

/** How long an attack has waited for approval, or to be run. */
export function EffectWaiting({
  effect,
}: {
  effect: Pick<ExerciseEffect, "status" | "chosenAt" | "decidedAt" | "scheduledAtMs">
}) {
  const since =
    effect.status === "pending" ? effect.chosenAt : effect.status === "approved" && effect.scheduledAtMs == null ? effect.decidedAt : null
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (since == null) return
    setNow(Date.now())
    const timer = setInterval(() => setNow(Date.now()), 15_000)
    return () => clearInterval(timer)
  }, [since])
  if (since == null) return null
  return <span className="text-xs text-muted-foreground">for {formatDurationShort(Math.max(0, now - since))}</span>
}

export function SlotStatusBadge({ status, queued }: { status: ExerciseSlotStatus; queued?: boolean }) {
  const { label, tone } = queued ? { label: "Waiting for Control Zone", tone: "warning" as const } : SLOT_STATUS[status]
  return <Badge className={statusBadge(tone)}>{label}</Badge>
}

/** The team's range has VMs on Ludus. Testing mode, snapshots, and resets mean nothing before that. */
export function isSlotDeployed(slot: Pick<ExerciseSlot, "status">, vmCount: number): boolean {
  if (slot.status === "error") return vmCount > 0
  return slot.status === "ready" || slot.status === "running" || slot.status === "resetting"
}

const CONTROL_ZONE: Record<ControlZoneState, { label: string; tone: Tone; detail: string }> = {
  none: { label: "No Control Zone", tone: "warning", detail: "Attach or deploy a Control Zone to run Caldera." },
  custom: { label: "Custom server", tone: "neutral", detail: "Uses a Caldera URL you entered. LUX does not track its VM." },
  unknown: { label: "Not checked", tone: "neutral", detail: "Ludus has not answered yet. LUX keeps checking." },
  missing: { label: "Deleted", tone: "error", detail: "is no longer on Ludus. Deploy it again or attach another range." },
  not_deployed: { label: "Not deployed", tone: "warning", detail: "has no VMs yet. Deploy it to start Caldera." },
  deploying: { label: "Deploying", tone: "info", detail: "is deploying. LUX connects to Caldera when it finishes." },
  failed: { label: "Deploy failed", tone: "error", detail: "failed to deploy. Select it and open Range Logs to see why." },
  no_caldera: { label: "No Caldera VM", tone: "error", detail: "has no Caldera VM. Redeploy it or attach another range." },
  stopped: { label: "Caldera is off", tone: "warning", detail: "has Caldera powered off. Start the VM." },
  ready: { label: "Ready", tone: "success", detail: "is running Caldera." },
}

export function ControlZoneBadge({ state }: { state: ControlZoneState }) {
  const { label, tone } = CONTROL_ZONE[state]
  return <Badge className={statusBadge(tone)}>{label}</Badge>
}

/** One sentence about the exercise's Caldera server. */
export function controlZoneDetail(state: ControlZoneState, rangeId: string | null): string {
  const { detail } = CONTROL_ZONE[state]
  return state === "none" || state === "custom" || state === "unknown" ? detail : `${rangeId ?? "The range"} ${detail}`
}

const EFFECT_STATUS: Record<ExerciseEffectStatus, { label: string; tone: Tone }> = {
  pending: { label: "Needs approval", tone: "warning" },
  approved: { label: "Approved", tone: "info" },
  sending: { label: "Sending", tone: "info" },
  sent: { label: "Done", tone: "success" },
  rejected: { label: "Rejected", tone: "neutral" },
  killed: { label: "Stopped", tone: "neutral" },
  failed: { label: "Failed", tone: "error" },
  withdrawn: { label: "Withdrawn", tone: "neutral" },
  voided: { label: "Voided", tone: "neutral" },
}

function effectStatusMeta(effect: ExerciseEffect): { label: string; tone: Tone } {
  if (effect.status === "approved" && effect.scheduledAtMs != null) return { label: "Scheduled", tone: "info" }
  if (effect.status !== "sent") return EFFECT_STATUS[effect.status]
  if (!effectExecutes(effect)) return { label: "Recorded", tone: "success" }
  if (!effectUsesCaldera(effect)) return EFFECT_STATUS.sent
  if (effect.killedAt) return EFFECT_STATUS.killed
  if (!effect.calderaLinkId) return { label: "Started in Caldera", tone: "info" }
  const outcome = calderaLinkOutcome(effect.calderaLinkStatus)
  return { label: outcome.label, tone: outcome.failed ? "error" : outcome.done ? "success" : "info" }
}

export function EffectStatusBadge({ effect }: { effect: ExerciseEffect }) {
  const { label, tone } = effectStatusMeta(effect)
  return <Badge className={statusBadge(tone)}>{label}</Badge>
}

export const CELL_LABEL: Record<ExerciseCell | "admin", string> = {
  admin: "LUX admin",
  control: "Exercise control",
  blue: "Blue cell",
  red: "Red cell",
  white: "White cell",
}
