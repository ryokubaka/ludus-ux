"use client"

import { useState } from "react"
import { ExternalLink, MoreVertical, Rocket } from "lucide-react"
import { SlotStatusBadge, isSlotDeployed } from "@/components/exercise/exercise-status"
import { SlotFailureDetails } from "@/components/exercise/slot-failure-details"
import { useExerciseFlow } from "@/components/exercise/flow-context"
import { TeamKitCard } from "@/components/exercise/team-kit-card"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import { ConfirmBar } from "@/components/ui/confirm-bar"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { Label } from "@/components/ui/label"
import { useConfirm } from "@/hooks/use-confirm"
import { cn } from "@/lib/core/utils"
import { isBlueAccessClosed } from "@/lib/exercise/access"
import type { ExerciseAccessPolicy, ExerciseCell, ExerciseSlot, ExerciseStatus, ExerciseVm, ExerciseVmCell } from "@/lib/exercise/types"
import { ROLE_LABELS, ZONE_LABELS, ZONE_ORDER } from "@/lib/exercise/vm-labels"
import { powerActionRule, validPowerActions, VM_POWER_DETAIL, VM_POWER_LABEL, type VmPowerAction } from "@/lib/exercise/vm-power"
import { statusBadge, statusSurface } from "@/lib/ui/status-colors"

export type ExerciseVmView = ExerciseVm & { viewOnly: boolean; canPower: boolean; poweredOn?: boolean | null }
export type { VmPowerAction }

/** Blue VMs by zone, then red and support VMs. */
function groupVms(vms: ExerciseVmView[]) {
  const blue = ZONE_ORDER.map((zone) => ({ key: zone, title: ZONE_LABELS[zone], vms: vms.filter((vm) => vm.cell === "blue" && vm.zone === zone) }))
  const rest = GROUPS.map((g) => ({ key: g.cell, title: g.title, vms: vms.filter((vm) => vm.cell === g.cell) }))
  return [...blue, ...rest].filter((g) => g.vms.length > 0)
}

function powerQuestion(vm: ExerciseVmView, action: VmPowerAction, isBlue: boolean): string {
  const rule = isBlue ? powerActionRule(vm, action) : null
  const question = `${VM_POWER_LABEL[action]} ${vm.name}? ${VM_POWER_DETAIL[action]}`
  return rule ? `${question}\nExercise rule: ${rule.label}. White cell reviews this unless it was agreed beforehand.` : question
}

const GROUPS: ReadonlyArray<{ cell: ExerciseVmCell; title: string }> = [
  { cell: "red", title: "Red VMs (blue cell cannot see these)" },
  { cell: "control", title: "Support VMs" },
]

interface ExerciseVmsPanelProps {
  exerciseStatus: ExerciseStatus
  accessPolicy?: ExerciseAccessPolicy
  cell: ExerciseCell | "admin"
  slots: ExerciseSlot[]
  vms: ExerciseVmView[]
  canManage: boolean
  /** White cell, control, and admins may read why a deploy failed. */
  canReadDeployLog: boolean
  busy: string | null
  onPower: (vm: ExerciseVmView, action: VmPowerAction) => void
  onRemoveVm: (vm: ExerciseVmView) => void
  onAssignVm?: (vm: ExerciseVmView, cell: ExerciseVmCell) => void
  onDeploy: (slotId: string) => void
  onOpenSetup?: () => void
}

export function ExerciseVmsPanel({
  exerciseStatus,
  accessPolicy,
  cell,
  slots,
  vms,
  canManage,
  canReadDeployLog,
  busy,
  onPower,
  onRemoveVm,
  onAssignVm,
  onDeploy,
  onOpenSetup,
}: ExerciseVmsPanelProps) {
  const flow = useExerciseFlow()
  const [ownFilter, setFilter] = useState("all")
  const filter = flow ? flow.team || "all" : ownFilter
  const shown = slots.some((s) => s.id === filter) ? slots.filter((s) => s.id === filter) : slots

  if (cell === "blue" && exerciseStatus === "paused") {
    return (
      <div className={cn("rounded-md border p-4 text-sm", statusSurface("warning"), "text-foreground")}>
        Your VMs are closed while the exercise is paused. They come back when exercise control resumes it.
      </div>
    )
  }

  if (cell === "blue" && slots[0]?.heldAt) {
    return (
      <div className={cn("rounded-md border p-4 text-sm", statusSurface("warning"), "text-foreground")}>
        Your VMs come back when exercise control releases your team.
      </div>
    )
  }

  if (cell === "blue" && isBlueAccessClosed(false, cell, exerciseStatus, accessPolicy)) {
    return (
      <div className={cn("rounded-md border p-4 text-sm", statusSurface("info"), "text-foreground")}>
        {exerciseStatus === "ended"
          ? "The exercise has ended, so your VMs are closed."
          : "Your VMs open when exercise control starts the exercise."}
      </div>
    )
  }

  if (slots.length === 0) {
    return (
      <Card>
        <CardContent className="flex flex-wrap items-center justify-between gap-3 pt-6 text-sm text-muted-foreground">
          <span>{cell === "blue" ? "You are not on a team yet." : "No blue teams yet."}</span>
          {onOpenSetup && (
            <Button type="button" size="sm" variant="outline" onClick={onOpenSetup}>
              Add a team
            </Button>
          )}
        </CardContent>
      </Card>
    )
  }

  return (
    <div className="space-y-4">
      {slots.length > 1 && !flow && (
        <div className="flex items-center gap-2">
          <Label htmlFor="vm-team-filter" className="text-xs text-muted-foreground">
            Team
          </Label>
          <select
            id="vm-team-filter"
            className="h-8 rounded-md border border-input bg-background px-2.5 text-xs"
            value={filter}
            onChange={(event) => setFilter(event.target.value)}
          >
            <option value="all">All teams</option>
            {slots.map((s) => (
              <option key={s.id} value={s.id}>
                {s.name}
              </option>
            ))}
          </select>
        </div>
      )}
      {shown.map((slot) => (
        <TeamVms
          key={slot.id}
          slot={slot}
          cell={cell}
          showKit={!!flow && cell !== "red"}
          vms={vms.filter((vm) => vm.slotId === slot.id)}
          canManage={canManage}
          canReadDeployLog={canReadDeployLog}
          busy={busy}
          onPower={onPower}
          onRemoveVm={onRemoveVm}
          onAssignVm={onAssignVm}
          onDeploy={() => onDeploy(slot.id)}
        />
      ))}
    </div>
  )
}

function emptyText(slot: ExerciseSlot, canManage: boolean): string {
  switch (slot.status) {
    case "not_deployed":
      return canManage ? `${slot.rangeId} is not on Ludus.` : "This team's VMs are not deployed yet."
    case "provisioning":
      return slot.deployQueuedAt
        ? "The deploy starts by itself once the Control Zone is ready and earlier deploys have made room."
        : "VMs appear here when the deploy finishes."
    case "error":
      return slot.lastError || "This range has a problem. Ask a LUX admin to check it."
    default:
      return "No VMs here for your cell."
  }
}

function TeamVms({
  slot,
  cell,
  showKit,
  vms,
  canManage,
  canReadDeployLog,
  busy,
  onPower,
  onRemoveVm,
  onAssignVm,
  onDeploy,
}: {
  slot: ExerciseSlot
  cell: ExerciseCell | "admin"
  showKit: boolean
  vms: ExerciseVmView[]
  canManage: boolean
  canReadDeployLog: boolean
  busy: string | null
  onPower: ExerciseVmsPanelProps["onPower"]
  onRemoveVm: ExerciseVmsPanelProps["onRemoveVm"]
  onAssignVm: ExerciseVmsPanelProps["onAssignVm"]
  onDeploy: () => void
}) {
  const { pendingAction, confirm, cancelConfirm, commitConfirm } = useConfirm()
  const groups = groupVms(vms)
  return (
    <Card>
      <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2 space-y-0">
        <div className="flex flex-wrap items-center gap-2">
          <CardTitle className="text-base font-semibold">{slot.name}</CardTitle>
          <span className="font-mono text-xs text-muted-foreground">{slot.rangeId}</span>
          {/* "Ready" says nothing the VM list does not. */}
          {(vms.length === 0 || slot.status === "resetting" || slot.status === "error") && (
            <SlotStatusBadge status={slot.status} queued={!!slot.deployQueuedAt} />
          )}
          {slot.heldAt ? <Badge className={statusBadge("warning")}>On hold</Badge> : null}
        </div>
        {canManage && !isSlotDeployed(slot, vms.length) && slot.status !== "provisioning" && (
          <Button type="button" size="sm" variant="outline" disabled={busy !== null} onClick={onDeploy}>
            <Rocket /> Deploy
          </Button>
        )}
      </CardHeader>
      <CardContent className="space-y-4">
        {slot.status === "error" && canReadDeployLog ? (
          <SlotFailureDetails exerciseId={slot.exerciseId} slotId={slot.id} lastError={slot.lastError} />
        ) : (
          groups.length === 0 && <p className="text-sm text-muted-foreground">{emptyText(slot, canManage)}</p>
        )}
        {slot.status !== "error" && slot.lastError && canReadDeployLog && groups.length > 0 && (
          <p className={cn("rounded-md border px-3 py-2 text-sm", statusSurface("warning"), "text-foreground")}>{slot.lastError}</p>
        )}
        {showKit && vms.some((vm) => vm.cell === "blue") && <TeamKitCard exerciseId={slot.exerciseId} slotId={slot.id} defaultOpen={cell === "blue"} />}
        {groups.map((group) => (
          <div key={group.key} className="space-y-2">
            {groups.length > 1 && <h3 className="text-xs font-medium text-muted-foreground">{group.title}</h3>}
            <ul className="divide-y divide-border rounded-md border border-border">
              {group.vms.map((vm) => (
                <li key={vm.proxmoxId} className="space-y-2 px-3 py-2 text-sm">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="min-w-0">
                      <div className="flex items-center gap-2 font-medium">
                        {vm.poweredOn != null && (
                          <span
                            role="img"
                            aria-label={vm.poweredOn ? "On" : "Off"}
                            title={vm.poweredOn ? "On" : "Off"}
                            className={cn("h-2 w-2 shrink-0 rounded-full", vm.poweredOn ? "bg-status-success" : "bg-muted-foreground/50")}
                          />
                        )}
                        {vm.name}
                        {vm.poweredOn === false && <span className="text-xs font-normal text-muted-foreground">Off</span>}
                      </div>
                      <p className="text-xs text-muted-foreground">
                        {[
                          vm.roleTag ? (ROLE_LABELS[vm.roleTag] ?? vm.roleTag) : null,
                          vm.os === "windows" ? "Windows" : vm.os === "linux" ? "Linux" : null,
                          vm.ip,
                          canManage ? `VMID ${vm.proxmoxId}` : null,
                        ]
                          .filter(Boolean)
                          .join(" · ")}
                      </p>
                    </div>
                    <div className="flex items-center gap-1.5">
                      {canManage && onAssignVm && vm.roleTag === "unassigned" && (
                        <>
                          <Button type="button" size="sm" variant="outline" disabled={busy !== null} onClick={() => onAssignVm(vm, "blue")}>
                            Give to blue
                          </Button>
                          <Button type="button" size="sm" variant="outline" disabled={busy !== null} onClick={() => onAssignVm(vm, "red")}>
                            Give to red
                          </Button>
                        </>
                      )}
                      <Button asChild variant="outline" size="sm">
                        <a
                          href={`/novnc-console.html?vmId=${vm.proxmoxId}&vmName=${encodeURIComponent(vm.name)}`}
                          target="_blank"
                          rel="noreferrer"
                        >
                          <ExternalLink /> {vm.viewOnly ? "Watch console" : "Open console"}
                        </a>
                      </Button>
                      {(vm.canPower || canManage) && (
                        <DropdownMenu>
                          <DropdownMenuTrigger asChild>
                            <Button type="button" size="icon-sm" variant="ghost" aria-label={`Actions for ${vm.name}`}>
                              <MoreVertical />
                            </Button>
                          </DropdownMenuTrigger>
                          <DropdownMenuContent align="end">
                            {vm.canPower &&
                              validPowerActions(vm.poweredOn).map((action) => (
                                <DropdownMenuItem
                                  key={action}
                                  disabled={busy !== null}
                                  onSelect={() =>
                                    action === "start"
                                      ? onPower(vm, action)
                                      : confirm(powerQuestion(vm, action, cell === "blue"), () => onPower(vm, action), String(vm.proxmoxId))
                                  }
                                >
                                  {VM_POWER_LABEL[action]}
                                </DropdownMenuItem>
                              ))}
                            {vm.canPower && canManage && <DropdownMenuSeparator />}
                            {canManage && (
                              <DropdownMenuItem disabled={busy !== null} onSelect={() => onRemoveVm(vm)}>
                                Leave out of the exercise
                              </DropdownMenuItem>
                            )}
                          </DropdownMenuContent>
                        </DropdownMenu>
                      )}
                    </div>
                  </div>
                  <ConfirmBar
                    pending={pendingAction}
                    scope={String(vm.proxmoxId)}
                    onConfirm={commitConfirm}
                    onCancel={cancelConfirm}
                  />
                </li>
              ))}
            </ul>
          </div>
        ))}
      </CardContent>
    </Card>
  )
}
