"use client"

import type { ReactNode } from "react"
import { CheckCircle2, Circle, Play, RefreshCw, Camera, Rocket, Server, Users } from "lucide-react"
import { capacityWithSeats } from "@/lib/exercise/platform/types"
import { HostCapacityBanner } from "@/components/host-resources/host-capacity-banner"
import { controlZoneDetail, isSlotDeployed } from "@/components/exercise/exercise-status"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import { Button } from "@/components/ui/button"
import { statusText } from "@/lib/ui/status-colors"
import { cn } from "@/lib/core/utils"
import { isExerciseControlZoneReady, type ExerciseSetupOptions } from "@/lib/exercise/options-helpers"
import type {
  ControlZoneStatus,
  ExerciseMember,
  ExerciseRecord,
  ExerciseSlot,
  ExerciseVm,
} from "@/lib/exercise/types"

interface ExerciseLaunchChecklistProps {
  exercise: ExerciseRecord
  controlZone: ControlZoneStatus | null
  slots: ExerciseSlot[]
  vms: ExerciseVm[]
  members: ExerciseMember[]
  setupOptions?: ExerciseSetupOptions | null
  canManage: boolean
  canManageClock: boolean
  busy: string | null
  onJumpToSetup: () => void
  onProvisionSlots: (slotIds: string[]) => void
  onSyncAllSlots: () => void
  onSnapshotSlots: (slotIds: string[]) => void
  onStartExercise: () => void
  onDeployControlZone?: () => void
  onAttachControlZone?: (rangeId: string) => void
}

type StepKey = "control" | "teams" | "deploy" | "snapshot" | "members" | "start"

const names = (slots: readonly ExerciseSlot[]) => slots.map((s) => s.name).join(", ")

export function ExerciseLaunchChecklist({
  exercise,
  controlZone,
  slots,
  vms,
  members,
  setupOptions,
  canManage,
  canManageClock,
  busy,
  onJumpToSetup,
  onProvisionSlots,
  onSyncAllSlots,
  onSnapshotSlots,
  onStartExercise,
  onDeployControlZone,
  onAttachControlZone,
}: ExerciseLaunchChecklistProps) {
  if (exercise.status !== "draft") return null

  const vmCount = (slotId: string) => vms.filter((vm) => vm.slotId === slotId).length
  // A failed deploy can leave VMs behind. Such a range is not ready to snapshot or play.
  const deployed = slots.filter((s) => s.status !== "error" && isSlotDeployed(s, vmCount(s.id)))
  const deploying = slots.filter((s) => s.status === "provisioning")
  const toDeploy = slots.filter((s) => !deployed.includes(s) && !deploying.includes(s))
  const failed = toDeploy.filter((s) => s.status === "error")
  const notDeployed = toDeploy.filter((s) => s.status !== "error")
  const toSnapshot = deployed.filter((s) => s.cleanSnapshotAt == null)
  const withoutBlue = slots.filter((s) => !members.some((m) => m.cell === "blue" && m.slotId === s.id))
  const count = (cell: ExerciseMember["cell"]) => members.filter((m) => m.cell === cell).length
  const hasRed = count("red") > 0
  const hasJudge = count("white") + count("control") > 0
  const hasLead = hasRed && hasJudge

  const needsControlZone = exercise.redOpsMode !== "manual"
  const controlState = controlZone?.state ?? "unknown"
  const attachable = controlState === "none" || controlState === "missing" || controlState === "no_caldera"
  const readyRangeId = setupOptions?.controlZone.recommendedRangeId ?? null

  const done: Record<StepKey, boolean> = {
    control: isExerciseControlZoneReady(controlZone),
    teams: slots.length > 0,
    deploy: slots.length > 0 && deployed.length === slots.length,
    snapshot: slots.length > 0 && deployed.length === slots.length && toSnapshot.length === 0,
    members: slots.length > 0 && withoutBlue.length === 0 && hasLead,
    start: false,
  }
  const order: StepKey[] = [
    ...(needsControlZone ? (["control"] as const) : []),
    "teams",
    "deploy",
    "snapshot",
    "members",
    "start",
  ]
  // Only the next step gets the primary button (docs/DESIGN.md). A running deploy needs waiting, not a click.
  const waiting = (key: StepKey) =>
    (key === "control" && controlState === "deploying") || (key === "deploy" && toDeploy.length === 0)
  const next = order.find((key) => !done[key] && !waiting(key)) ?? "start"
  const variant = (key: StepKey) => (next === key ? "default" : "outline")
  const idle = busy === null

  const first = toDeploy[0]
  const blueprint = first ? setupOptions?.blueprints.find((b) => b.id === first.blueprintId) : undefined
  const hotclone = first?.hotcloneSourceId
    ? setupOptions?.hotclone.sources.find((s) => s.id === first.hotcloneSourceId)
    : undefined
  const ramGb = hotclone ? hotclone.ramMb / 1024 : blueprint?.ramGb

  const steps: Record<StepKey, { title: string; detail: string; action?: ReactNode }> = {
    control: {
      title: "Connect Caldera",
      detail: controlZoneDetail(controlState, controlZone?.rangeId ?? null),
      action:
        attachable && canManage ? (
          <>
            {readyRangeId && onAttachControlZone && (
              <Button type="button" size="sm" variant={variant("control")} disabled={!idle} onClick={() => onAttachControlZone(readyRangeId)}>
                <Server /> Attach {readyRangeId}
              </Button>
            )}
            {onDeployControlZone && setupOptions?.controlZone.blueprintInstalled !== false && (
              <Button
                type="button"
                size="sm"
                variant={readyRangeId ? "outline" : variant("control")}
                disabled={!idle}
                onClick={onDeployControlZone}
              >
                <Rocket /> Deploy {setupOptions?.controlZone.suggestedNewRangeId || "CTRL1"}
              </Button>
            )}
          </>
        ) : null,
    },
    teams: {
      title: "Add blue teams",
      detail: done.teams
        ? slots.map((s) => `${s.name} (${s.rangeId})`).join(", ")
        : "Each team gets its own Ludus range.",
      action:
        !done.teams && canManage ? (
          <Button type="button" size="sm" variant={variant("teams")} onClick={onJumpToSetup}>
            Add a team
          </Button>
        ) : null,
    },
    deploy: {
      title: "Deploy team ranges",
      detail: !done.teams
        ? "Add a team first."
        : done.deploy
          ? `${vms.length} VMs are ready.`
          : [
              deploying.length > 0 ? `Deploying: ${names(deploying)}.` : "",
              notDeployed.length > 0 ? `Not deployed: ${names(notDeployed)}.` : "",
              failed.length > 0 ? `Deploy failed: ${names(failed)}. The VMs tab says why.` : "",
            ]
              .filter(Boolean)
              .join(" "),
      action:
        canManage && toDeploy.length > 0 ? (
          <>
            <Button
              type="button"
              size="sm"
              variant={variant("deploy")}
              disabled={!idle}
              onClick={() => onProvisionSlots(toDeploy.map((s) => s.id))}
            >
              <Rocket /> Deploy {toDeploy.length === 1 ? toDeploy[0]!.rangeId : `${toDeploy.length} ranges`}
            </Button>
            <Button type="button" size="sm" variant="ghost" disabled={!idle} onClick={onSyncAllSlots}>
              <RefreshCw /> Check Ludus again
            </Button>
          </>
        ) : null,
    },
    snapshot: {
      title: "Take clean snapshots",
      detail: done.snapshot
        ? "Each team can be reset to this point."
        : deployed.length === 0
          ? "Deploy the ranges first."
          : `Lets you reset a team between runs.${toSnapshot.length > 0 ? ` Missing: ${names(toSnapshot)}.` : ""}`,
      action:
        canManage && toSnapshot.length > 0 ? (
          <Button
            type="button"
            size="sm"
            variant={variant("snapshot")}
            disabled={!idle}
            onClick={() => onSnapshotSlots(toSnapshot.map((s) => s.id))}
          >
            <Camera /> Take snapshots
          </Button>
        ) : null,
    },
    members: {
      title: "Assign users",
      detail:
        members.length === 0
          ? "Put users in the blue, red, and white cells."
          : [
              `${(["blue", "red", "white", "control"] as const)
                .filter((cell) => count(cell) > 0)
                .map((cell) => `${count(cell)} ${cell}`)
                .join(", ")}.`,
              withoutBlue.length > 0 ? `No blue user yet: ${names(withoutBlue)}.` : "",
              !hasRed ? "Add a red cell user." : "",
              !hasJudge ? "Add a white or control user." : "",
            ]
              .filter(Boolean)
              .join(" "),
      action: !done.members ? (
        <Button type="button" size="sm" variant={variant("members")} onClick={onJumpToSetup}>
          <Users /> Assign users
        </Button>
      ) : null,
    },
    start: {
      title: "Start the clock",
      detail: "Checks that everything is ready, then turns on automatic grading.",
      action: canManageClock ? (
        <Button type="button" size="sm" variant={variant("start")} disabled={!idle || slots.length === 0} onClick={onStartExercise}>
          <Play /> Start exercise
        </Button>
      ) : null,
    },
  }

  const setupSteps = order.filter((key) => key !== "start")
  return (
    <Card>
      <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2 space-y-0 pb-3">
        <CardTitle className="text-base font-semibold">Before you start</CardTitle>
        <span className="text-xs text-muted-foreground">
          {setupSteps.filter((key) => done[key]).length} of {setupSteps.length} done
        </span>
      </CardHeader>
      <CardContent className="space-y-3">
        {toDeploy.length > 0 && ramGb != null && ramGb > 0 ? (
          <HostCapacityBanner
            {...capacityWithSeats(
              { ramGb, cpus: hotclone ? undefined : blueprint?.cpus, vmCount: hotclone ? hotclone.vmCount : blueprint?.vmCount },
              toDeploy.map((s) => s.extraSeats),
            )}
            label={`${toDeploy.length} range${toDeploy.length === 1 ? "" : "s"} still to deploy`}
          />
        ) : null}
        <ol className="divide-y divide-border rounded-md border border-border">
          {order.map((key) => (
            <li key={key} className="flex flex-wrap items-center justify-between gap-3 px-3.5 py-2.5 text-sm">
              <div className="flex min-w-0 items-start gap-2.5">
                {done[key] ? (
                  <CheckCircle2 aria-label="Done" className={cn("mt-0.5 h-4 w-4 shrink-0", statusText("success"))} />
                ) : (
                  <Circle aria-label="To do" className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" />
                )}
                <div className="min-w-0">
                  <div className="font-medium">{steps[key].title}</div>
                  <p className="text-xs text-muted-foreground">{steps[key].detail}</p>
                </div>
              </div>
              {steps[key].action && <div className="flex shrink-0 flex-wrap gap-1.5">{steps[key].action}</div>}
            </li>
          ))}
        </ol>
      </CardContent>
    </Card>
  )
}
