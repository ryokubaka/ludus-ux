"use client"

import { CheckCircle2, Circle, Play, RefreshCw, Camera, Rocket, Users } from "lucide-react"
import { HostCapacityBanner } from "@/components/host-resources/host-capacity-banner"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import { Button } from "@/components/ui/button"
import { Badge } from "@/components/ui/badge"
import { statusBadge, statusText } from "@/lib/ui/status-colors"
import { cn } from "@/lib/core/utils"
import type { ExerciseSetupOptions } from "@/lib/exercise/options-helpers"
import type { ExerciseMember, ExerciseRecord, ExerciseSlot, ExerciseVm } from "@/lib/exercise/types"

interface ExerciseLaunchChecklistProps {
  exercise: ExerciseRecord
  slots: ExerciseSlot[]
  vms: ExerciseVm[]
  members: ExerciseMember[]
  setupOptions?: ExerciseSetupOptions | null
  canManage: boolean
  canManageClock: boolean
  busy: string | null
  onJumpToSetup: () => void
  onProvisionAllSlots: () => void
  onSyncAllSlots: () => void
  onSnapshotAllSlots: () => void
  onStartExercise: () => void
}

export function ExerciseLaunchChecklist({
  exercise,
  slots,
  vms,
  members,
  setupOptions,
  canManage,
  canManageClock,
  busy,
  onJumpToSetup,
  onProvisionAllSlots,
  onSyncAllSlots,
  onSnapshotAllSlots,
  onStartExercise,
}: ExerciseLaunchChecklistProps) {
  if (exercise.status === "running" || exercise.status === "ended") {
    return null
  }

  const hasSlots = slots.length > 0
  const hasVms = vms.length > 0
  const blueCount = members.filter((m) => m.cell === "blue").length
  const redCount = members.filter((m) => m.cell === "red").length
  const whiteCount = members.filter((m) => m.cell === "white").length
  const hasMembers = members.length > 0
  const slotsReady = hasSlots && slots.every((s) => s.status === "ready" || s.status === "running")
  const pendingSlots = slots.filter((s) => s.status !== "ready" && s.status !== "running")
  const firstPending = pendingSlots[0] ?? slots[0] ?? null
  const pendingBlueprint = firstPending
    ? setupOptions?.blueprints.find((b) => b.id === firstPending.blueprintId) ?? null
    : null
  const pendingHotclone = firstPending?.hotcloneSourceId
    ? setupOptions?.hotclone.sources.find((s) => s.id === firstPending.hotcloneSourceId) ?? null
    : null
  const slotRamGb = pendingHotclone ? pendingHotclone.ramMb / 1024 : pendingBlueprint?.ramGb
  const slotCpus = pendingHotclone ? undefined : pendingBlueprint?.cpus
  const slotVmCount = pendingHotclone ? pendingHotclone.vmCount : pendingBlueprint?.vmCount
  const showCapacity = pendingSlots.length > 0 && slotRamGb != null && slotRamGb > 0

  // Highlight ONLY the single next recommended step as primary per docs/DESIGN.md
  const nextPrimaryStep = !hasSlots ? 1 : !hasVms ? 2 : !slotsReady ? 3 : !hasMembers ? 4 : 5

  const steps = [
    {
      num: 1,
      title: "Define blue-team ranges",
      done: hasSlots,
      detail: hasSlots
        ? `${slots.length} team slot${slots.length === 1 ? "" : "s"} configured (${slots.map((s) => s.rangeId).join(", ")}).`
        : "Add at least one blue-team slot range before deploying or assigning users.",
      action: !hasSlots && canManage ? (
        <Button type="button" size="sm" variant={nextPrimaryStep === 1 ? "default" : "outline"} onClick={onJumpToSetup}>
          Add Blue Team Slot
        </Button>
      ) : null,
    },
    {
      num: 2,
      title: "Deploy ranges, isolate Internet & sync VMs",
      done: hasSlots && hasVms,
      detail: hasVms
        ? `${vms.length} VM${vms.length === 1 ? "" : "s"} mapped across ${slots.length} slot${slots.length === 1 ? "" : "s"} · Testing mode (no external Internet): ${slots.filter((s) => s.testingEnabled).length}/${slots.length} active.`
        : hasSlots
          ? "Deploy the blueprint or Hot Clone to each slot range. LUX automatically places deployed Blue ranges into Ludus testing mode (no external Internet) and syncs VMs."
          : "Waiting on Step 1.",
      action:
        hasSlots && canManage ? (
          <div className="flex flex-wrap gap-1.5">
            <Button
              type="button"
              size="sm"
              variant={nextPrimaryStep === 2 ? "default" : "outline"}
              disabled={busy !== null}
              onClick={onProvisionAllSlots}
            >
              <Rocket className="mr-1.5 h-3.5 w-3.5" />
              Deploy All
            </Button>
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={busy !== null}
              onClick={onSyncAllSlots}
            >
              <RefreshCw className="mr-1.5 h-3.5 w-3.5" />
              Sync All VMs
            </Button>
          </div>
        ) : null,
    },
    {
      num: 3,
      title: "Take clean baseline snapshots",
      done: hasVms && slotsReady,
      detail: hasVms
        ? "Capture a clean snapshot so any slot can be rolled back between runs."
        : "Sync VMs first so LUX knows which VMIDs to snapshot.",
      action:
        hasVms && canManage ? (
          <Button
            type="button"
            size="sm"
            variant={nextPrimaryStep === 3 ? "default" : "outline"}
            disabled={busy !== null}
            onClick={onSnapshotAllSlots}
          >
            <Camera className="mr-1.5 h-3.5 w-3.5" />
            Snapshot All
          </Button>
        ) : null,
    },
    {
      num: 4,
      title: "Assign Blue, Red & White cells",
      done: hasMembers,
      detail: hasMembers
        ? `${blueCount} Blue · ${redCount} Red · ${whiteCount} White assigned.`
        : "Assign Ludus users to Blue (per team), Red, and White cells.",
      action: (
        <Button type="button" size="sm" variant={nextPrimaryStep === 4 ? "default" : "outline"} onClick={onJumpToSetup}>
          <Users className="mr-1.5 h-3.5 w-3.5" />
          {hasMembers ? "Edit Roster" : "Assign Cells"}
        </Button>
      ),
    },
    {
      num: 5,
      title: "Launch exercise clock",
      done: false,
      detail: "Starts the session timer and enables scheduled scenario injects and automatic grading sweeps.",
      action: canManageClock ? (
        <Button
          type="button"
          size="sm"
          variant={nextPrimaryStep === 5 ? "default" : "outline"}
          disabled={busy !== null || !hasSlots}
          onClick={onStartExercise}
        >
          <Play className="mr-1.5 h-3.5 w-3.5" />
          Start Exercise
        </Button>
      ) : null,
    },
  ]

  const completedCount = steps.filter((s) => s.done).length

  return (
    <Card className="border-border">
      <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2 space-y-0 pb-3">
        <div>
          <CardTitle className="text-base font-semibold">Exercise Launch Checklist</CardTitle>
          <p className="text-xs text-muted-foreground">
            Complete each stage in order to bring this exercise live.
          </p>
        </div>
        <Badge className={statusBadge(completedCount >= 4 ? "success" : "info")}>
          {completedCount} of {steps.length - 1} setup steps ready
        </Badge>
      </CardHeader>
      <CardContent className="space-y-3">
        {showCapacity && slotRamGb != null ? (
          <HostCapacityBanner
            requiredRamGb={slotRamGb}
            requiredCpus={slotCpus}
            vmCount={slotVmCount}
            multiplier={pendingSlots.length}
            label={`${pendingSlots.length} range${pendingSlots.length === 1 ? "" : "s"} still to deploy`}
          />
        ) : null}
        <ol className="divide-y divide-border rounded-md border border-border">
          {steps.map((s) => (
            <li
              key={s.num}
              className="flex flex-wrap items-center justify-between gap-3 px-3.5 py-2.5 text-sm"
            >
              <div className="flex items-start gap-2.5">
                {s.done ? (
                  <CheckCircle2 className={cn("mt-0.5 h-4 w-4 shrink-0", statusText("success"))} />
                ) : (
                  <Circle className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" />
                )}
                <div>
                  <div className="font-medium">
                    {s.num}. {s.title}
                  </div>
                  <p className="text-xs text-muted-foreground">{s.detail}</p>
                </div>
              </div>
              {s.action && <div className="shrink-0">{s.action}</div>}
            </li>
          ))}
        </ol>
      </CardContent>
    </Card>
  )
}
