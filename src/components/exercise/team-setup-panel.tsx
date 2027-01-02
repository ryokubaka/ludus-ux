"use client"

import { useEffect, useMemo, useState, type FormEvent } from "react"
import Link from "next/link"
import { CloneSourceNotice } from "@/components/exercise/platform/range-plan"
import { Camera, Loader2, MoreVertical, Pencil, Plus, RefreshCw, Rocket, RotateCcw, ShieldCheck } from "lucide-react"
import { CellBoard, type CellBoardTarget } from "@/components/exercise/cell-board"
import { ControlZoneBadge, SlotStatusBadge, controlZoneDetail, isSlotDeployed } from "@/components/exercise/exercise-status"
import { ExercisePrerequisites } from "@/components/exercise/exercise-prerequisites"
import { SlotFailureDetails } from "@/components/exercise/slot-failure-details"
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
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { useConfirm } from "@/hooks/use-confirm"
import { cn } from "@/lib/core/utils"
import { formatActionDateTime } from "@/lib/exercise/format-time"
import { generateNextRangeId, isAttachableRange, type ExerciseSetupOptions } from "@/lib/exercise/options-helpers"
import type {
  ControlZoneStatus,
  ExerciseCalderaTransport,
  ExerciseMember,
  ExerciseRecord,
  ExerciseSlot,
  ExerciseVm,
  ExerciseVmCell,
} from "@/lib/exercise/types"
import { statusBadge } from "@/lib/ui/status-colors"
import { SELECT_CLASS } from "@/components/exercise/select-class"

const DEFAULT_BLUEPRINT = "ryokubaka-ludus-source-meow/training-range"

export type SlotAction = "sync_vms" | "provision" | "cancel_queued" | "clean_snapshot" | "reset" | "enable_testing"

export interface NewTeamInput {
  mode: "hotclone" | "new" | "existing"
  name: string
  rangeId: string
  blueprintId?: string
  hotcloneSourceId?: string
}

export interface CalderaConnectionInput {
  url?: string | null
  apiKey?: string
  transport?: ExerciseCalderaTransport
  vmProxmoxId?: number | null
}

interface TeamSetupPanelProps {
  exercise: ExerciseRecord
  controlZone: ControlZoneStatus | null
  slots: ExerciseSlot[]
  vms: ExerciseVm[]
  members: ExerciseMember[]
  memberSlotId: string | null
  setupOptions: ExerciseSetupOptions | null
  canManage: boolean
  busy: string | null
  pendingMembers: ReadonlySet<string>
  onSlotAction: (slotId: string, action: SlotAction) => void
  onAddTeam: (input: NewTeamInput) => Promise<boolean>
  onRenameTeam: (slotId: string, name: string) => Promise<boolean>
  onRemoveTeam: (slotId: string) => void
  onMoveMember: (username: string, target: CellBoardTarget) => void
  onMapVm: (input: { slotId: string; proxmoxId: number; name: string; cell: ExerciseVmCell }) => void
  onAttachControlZone: (rangeId: string | null) => void
  onDeployControlZone: () => void
  onSaveCaldera: (input: CalderaConnectionInput) => Promise<boolean>
  onRediscoverCaldera: () => void
}

export function TeamSetupPanel(props: TeamSetupPanelProps) {
  const { exercise, canManage, slots, members, setupOptions, memberSlotId, pendingMembers, onMoveMember } = props
  // A team that still has to deploy from a blueprint. Hot Clone copies what is already built.
  const needsBlueprint = slots.find(
    (s) => !s.hotcloneSourceId && (s.status === "not_deployed" || s.status === "error"),
  )
  return (
    <div className="space-y-6">
      {canManage && needsBlueprint && (
        <ExercisePrerequisites
          blueprintId={needsBlueprint.blueprintId || undefined}
          exact
          controlZone={exercise.redOpsMode === "caldera"}
          hideWhenReady
        />
      )}

      {canManage && <BlueTeamsCard {...props} />}

      <Card>
        <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2 space-y-0">
          <div>
            <CardTitle className="text-base font-semibold">Users</CardTitle>
            <p className="text-xs text-muted-foreground">Drag a user to a cell. Changes save right away.</p>
          </div>
          {canManage && (
            <Button asChild size="sm" variant="ghost">
              <Link href="/users">Create a user</Link>
            </Button>
          )}
        </CardHeader>
        <CardContent>
          <CellBoard
            users={setupOptions?.users ?? []}
            members={members}
            teams={slots}
            lockedTeamId={memberSlotId}
            pending={pendingMembers}
            onMove={onMoveMember}
          />
        </CardContent>
      </Card>

      {canManage && exercise.redOpsMode !== "manual" && <CalderaCard {...props} />}
      {canManage && <UnmappedVmsCard {...props} />}
    </div>
  )
}

// ── Blue teams ────────────────────────────────────────────────────────────────

function BlueTeamsCard(props: TeamSetupPanelProps) {
  const { slots, vms, busy, onSlotAction, onRemoveTeam, onRenameTeam } = props
  const [adding, setAdding] = useState(slots.length === 0)
  const { pendingAction, confirm, cancelConfirm, commitConfirm } = useConfirm()
  return (
    <Card>
      <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2 space-y-0">
        <div>
          <CardTitle className="text-base font-semibold">Blue teams</CardTitle>
          <p className="text-xs text-muted-foreground">Each team defends its own Ludus range.</p>
        </div>
        {!adding && (
          <Button type="button" size="sm" variant="outline" onClick={() => setAdding(true)}>
            <Plus /> Add team
          </Button>
        )}
      </CardHeader>
      <CardContent className="space-y-4">
        {slots.length > 0 && (
          <ul className="divide-y divide-border rounded-md border border-border">
            {slots.map((slot) => (
              <li key={slot.id} className="space-y-2 p-3 text-sm">
                <TeamRow
                  slot={slot}
                  vmCount={vms.filter((vm) => vm.slotId === slot.id).length}
                  busy={busy}
                  onRename={(name) => onRenameTeam(slot.id, name)}
                  onAction={(action) => {
                    const ask: Partial<Record<SlotAction, string>> = {
                      reset: `Reset ${slot.name}? Every VM in ${slot.rangeId} goes back to the clean snapshot, and work since then is lost. Its Caldera operations stop and its attacks and scores are cleared.`,
                      provision: isSlotDeployed(slot, vms.filter((vm) => vm.slotId === slot.id).length)
                        ? `Redeploy ${slot.rangeId}? Ludus deploys over the existing VMs, and you need to take a new clean snapshot afterwards.`
                        : undefined,
                    }
                    const question = ask[action]
                    if (question) confirm(question, () => onSlotAction(slot.id, action), slot.id)
                    else onSlotAction(slot.id, action)
                  }}
                  onRemove={() =>
                    confirm(
                      `Remove ${slot.name} from the exercise? Its attacks and grades are deleted. Range ${slot.rangeId} stays on Ludus.`,
                      () => onRemoveTeam(slot.id),
                      slot.id,
                    )
                  }
                />
                <ConfirmBar pending={pendingAction} scope={slot.id} onConfirm={commitConfirm} onCancel={cancelConfirm} />
              </li>
            ))}
          </ul>
        )}
        {adding && <AddTeamForm {...props} onClose={slots.length > 0 ? () => setAdding(false) : undefined} />}
      </CardContent>
    </Card>
  )
}

function TeamRow({
  slot,
  vmCount,
  busy,
  onRename,
  onAction,
  onRemove,
}: {
  slot: ExerciseSlot
  vmCount: number
  busy: string | null
  onRename: (name: string) => Promise<boolean>
  onAction: (action: SlotAction) => void
  onRemove: () => void
}) {
  const [draftName, setDraftName] = useState<string | null>(null)
  const cloneFailed = slot.status === "error" && !!slot.lastError?.startsWith("Post-clone setup failed.")
  const deployed = !cloneFailed && isSlotDeployed(slot, vmCount)
  const deploying = slot.status === "provisioning"
  const queued = !!slot.deployQueuedAt
  const working = busy?.startsWith(`slot-${slot.id}-`) || (deploying && !queued) || slot.status === "resetting"
  const facts = [
    slot.rangeId,
    deployed ? `${vmCount} VM${vmCount === 1 ? "" : "s"}` : slot.hotcloneSourceId ? "Hot Clone" : null,
    deployed && slot.testingEnabled ? "internet blocked" : null,
    deployed && slot.cleanSnapshotAt ? `snapshot ${formatActionDateTime(slot.cleanSnapshotAt)}` : null,
  ].filter(Boolean)

  async function saveName(event: FormEvent) {
    event.preventDefault()
    const next = draftName?.trim()
    if (!next || next === slot.name || (await onRename(next))) setDraftName(null)
  }

  return (
    <div className="flex flex-wrap items-center justify-between gap-3">
      <div className="min-w-0 space-y-0.5">
        {draftName !== null ? (
          <form className="flex items-center gap-1.5" onSubmit={(event) => void saveName(event)}>
            <Input
              autoFocus
              aria-label="Team name"
              className="h-8 w-56"
              value={draftName}
              onChange={(event) => setDraftName(event.target.value)}
              onKeyDown={(event) => event.key === "Escape" && setDraftName(null)}
            />
            <Button type="submit" size="sm" disabled={!draftName.trim() || busy !== null}>
              Save
            </Button>
            <Button type="button" size="sm" variant="ghost" onClick={() => setDraftName(null)}>
              Cancel
            </Button>
          </form>
        ) : (
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-medium">{slot.name}</span>
            <SlotStatusBadge status={slot.status} queued={!!slot.deployQueuedAt} />
            {deployed && !slot.testingEnabled && (
              <Badge className={statusBadge("warning")} title="VMs in this range can reach the internet">
                Testing mode off
              </Badge>
            )}
          </div>
        )}
        <p className="text-xs text-muted-foreground">{facts.join(" · ")}</p>
        {queued && <p className="text-xs text-muted-foreground">The deploy starts by itself once the Control Zone is ready and earlier deploys have made room.</p>}
        {slot.status === "error" ? (
          <SlotFailureDetails exerciseId={slot.exerciseId} slotId={slot.id} lastError={slot.lastError} />
        ) : (
          slot.lastError && (
            <p className={cn("text-xs", slot.status === "not_deployed" ? "text-muted-foreground" : "text-destructive")}>
              {slot.lastError}
            </p>
          )
        )}
      </div>
      <div className="flex flex-wrap items-center gap-1.5">
        {working && <Loader2 aria-label="Working" className="h-4 w-4 animate-spin text-muted-foreground" />}
        {queued && (
          <Button type="button" size="sm" variant="outline" disabled={busy !== null} onClick={() => onAction("cancel_queued")}>
            Cancel deploy
          </Button>
        )}
        {!deployed && !deploying && !cloneFailed && (
          <Button type="button" size="sm" variant="outline" disabled={busy !== null} onClick={() => onAction("provision")}>
            <Rocket /> Deploy
          </Button>
        )}
        {deployed && (!slot.testingEnabled || slot.lastError?.startsWith("Testing mode: ")) && (
          <Button type="button" size="sm" variant="outline" disabled={busy !== null} onClick={() => onAction("enable_testing")}>
            <ShieldCheck /> {slot.testingEnabled ? "Retry now" : "Turn on testing mode"}
          </Button>
        )}
        {deployed &&
          (slot.cleanSnapshotAt ? (
            <Button type="button" size="sm" variant="outline" disabled={busy !== null} onClick={() => onAction("reset")}>
              <RotateCcw /> Reset
            </Button>
          ) : (
            <Button type="button" size="sm" variant="outline" disabled={busy !== null} onClick={() => onAction("clean_snapshot")}>
              <Camera /> Take clean snapshot
            </Button>
          ))}
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button type="button" size="icon-sm" variant="ghost" aria-label={`More actions for ${slot.name}`}>
              <MoreVertical />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            <DropdownMenuItem onSelect={() => setDraftName(slot.name)}>
              <Pencil className="mr-2 h-3.5 w-3.5" /> Rename
            </DropdownMenuItem>
            <DropdownMenuItem disabled={busy !== null} onSelect={() => onAction("sync_vms")}>
              <RefreshCw className="mr-2 h-3.5 w-3.5" /> Sync VMs
            </DropdownMenuItem>
            {deployed && slot.cleanSnapshotAt && (
              <DropdownMenuItem disabled={busy !== null} onSelect={() => onAction("clean_snapshot")}>
                <Camera className="mr-2 h-3.5 w-3.5" /> Retake clean snapshot
              </DropdownMenuItem>
            )}
            {deployed && (
              <DropdownMenuItem disabled={busy !== null} onSelect={() => onAction("provision")}>
                <Rocket className="mr-2 h-3.5 w-3.5" /> Redeploy
              </DropdownMenuItem>
            )}
            <DropdownMenuSeparator />
            <DropdownMenuItem className="text-destructive focus:text-destructive" disabled={busy !== null} onSelect={onRemove}>
              Remove team
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
    </div>
  )
}

function AddTeamForm({
  slots,
  setupOptions,
  busy,
  onAddTeam,
  onClose,
}: TeamSetupPanelProps & { onClose?: () => void }) {
  const hotcloneSources = useMemo(
    () => (setupOptions?.hotclone.pluginReady ? setupOptions.hotclone.sources : []),
    [setupOptions],
  )
  const existingRanges = useMemo(
    () => (setupOptions?.existingRanges ?? []).filter(isAttachableRange),
    [setupOptions],
  )
  const blueprints = setupOptions?.blueprints ?? []
  const usedIds = useMemo(
    () => [...(setupOptions?.usedRangeIds ?? []), ...slots.map((s) => s.rangeId)],
    [setupOptions, slots],
  )
  const suggestedName = useMemo(() => {
    const taken = new Set(slots.map((s) => s.name.trim().toLowerCase()))
    let n = slots.length + 1
    while (taken.has(`blue team ${n}`)) n++
    return `Blue Team ${n}`
  }, [slots])

  const [mode, setMode] = useState<NewTeamInput["mode"]>("new")
  // Empty means "use the suggestion", so a refresh of the Ludus data never overwrites typing.
  const [name, setName] = useState<string | null>(null)
  const [rangeId, setRangeId] = useState<string | null>(null)
  const [pickedRange, setPickedRange] = useState("")
  const [blueprintId, setBlueprintId] = useState("")
  const [sourceId, setSourceId] = useState("")

  const teamName = name ?? suggestedName
  const newRangeId = rangeId ?? generateNextRangeId(usedIds, "EX", slots.length + 1)
  const attachId = existingRanges.some((r) => r.rangeId === pickedRange) ? pickedRange : (existingRanges[0]?.rangeId ?? "")
  const chosenBlueprint = blueprintId || setupOptions?.recommendedBlueprintId || blueprints[0]?.id || DEFAULT_BLUEPRINT
  const chosenSource = sourceId || setupOptions?.hotclone.recommendedSourceId || hotcloneSources[0]?.id || ""
  const finalRangeId = (mode === "existing" ? attachId : newRangeId).trim()
  const taken = mode !== "existing" && usedIds.some((id) => id.toUpperCase() === finalRangeId.toUpperCase())
  const valid = teamName.trim() !== "" && finalRangeId !== "" && !taken && (mode !== "hotclone" || chosenSource !== "")

  async function submit(event: FormEvent) {
    event.preventDefault()
    if (!valid || busy) return
    const added = await onAddTeam({
      mode,
      name: teamName.trim(),
      rangeId: finalRangeId,
      blueprintId: mode === "new" ? chosenBlueprint : undefined,
      hotcloneSourceId: mode === "hotclone" ? chosenSource : undefined,
    })
    if (!added) return
    setName(null)
    setRangeId(null)
    onClose?.()
  }

  return (
    <form className="space-y-4 rounded-md border border-border bg-muted/20 p-4" onSubmit={(event) => void submit(event)}>
      <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-4">
        <div className="space-y-2">
          <Label htmlFor="team-name">Team name</Label>
          <Input id="team-name" value={teamName} onChange={(event) => setName(event.target.value)} />
        </div>
        <div className="space-y-2">
          <Label htmlFor="team-mode">Range</Label>
          <select
            id="team-mode"
            className={SELECT_CLASS}
            value={mode}
            onChange={(event) => setMode(event.target.value as NewTeamInput["mode"])}
          >
            <option value="new">Build from a blueprint</option>
            {hotcloneSources.length > 0 && <option value="hotclone">Copy a Hot Clone source</option>}
            {existingRanges.length > 0 && <option value="existing">Use a range that exists</option>}
          </select>
        </div>
        {mode === "new" && (
          <div className="space-y-2">
            <Label htmlFor="team-blueprint">Blueprint</Label>
            <select
              id="team-blueprint"
              className={SELECT_CLASS}
              value={chosenBlueprint}
              onChange={(event) => setBlueprintId(event.target.value)}
            >
              {blueprints.length === 0 ? (
                <option value={DEFAULT_BLUEPRINT}>training-range (not installed)</option>
              ) : (
                blueprints.map((bp) => (
                  <option key={bp.id} value={bp.id}>
                    {bp.name}
                  </option>
                ))
              )}
            </select>
          </div>
        )}
        {mode === "hotclone" && (
          <div className="space-y-2">
            <Label htmlFor="team-source">Hot Clone source</Label>
            <select
              id="team-source"
              className={SELECT_CLASS}
              value={chosenSource}
              onChange={(event) => setSourceId(event.target.value)}
            >
              {hotcloneSources.map((source) => (
                <option key={source.id} value={source.id}>
                  {source.label} ({source.vmCount} VMs)
                </option>
              ))}
            </select>
            <CloneSourceNotice sourceId={chosenSource} />
          </div>
        )}
        <div className="space-y-2">
          <Label htmlFor="team-range">{mode === "existing" ? "Existing range" : "Range ID"}</Label>
          {mode === "existing" ? (
            <select id="team-range" className={SELECT_CLASS} value={attachId} onChange={(event) => setPickedRange(event.target.value)}>
              {existingRanges.map((r) => (
                <option key={r.rangeId} value={r.rangeId}>
                  {r.rangeId}, {r.name} ({r.vmCount} VMs)
                </option>
              ))}
            </select>
          ) : (
            <Input
              id="team-range"
              className="font-mono"
              value={newRangeId}
              onChange={(event) => setRangeId(event.target.value.toUpperCase())}
            />
          )}
          {taken && <p className="text-sm text-destructive">{finalRangeId} is already in use.</p>}
          {mode === "existing" && <p className="text-xs text-muted-foreground">Only ranges that no regular user can access are listed.</p>}
        </div>
      </div>
      <div className="flex justify-end gap-2">
        {onClose && (
          <Button type="button" variant="outline" onClick={onClose}>
            Cancel
          </Button>
        )}
        <Button type="submit" disabled={!valid || busy !== null}>
          {busy === "add-slot" && <Loader2 className="animate-spin" />} Add team
        </Button>
      </div>
    </form>
  )
}

// ── Caldera ───────────────────────────────────────────────────────────────────

function CalderaCard({
  exercise,
  controlZone,
  setupOptions,
  busy,
  onAttachControlZone,
  onDeployControlZone,
  onSaveCaldera,
  onRediscoverCaldera,
}: TeamSetupPanelProps) {
  const state = controlZone?.state ?? "unknown"
  const attached = exercise.controlRangeId
  const ranges = useMemo(
    () => (setupOptions?.existingRanges ?? []).filter((r) => !r.alreadyAttached && r.rangeId !== attached),
    [setupOptions, attached],
  )
  const [picked, setPicked] = useState("")
  const [advanced, setAdvanced] = useState(false)
  const recommended = setupOptions?.controlZone.recommendedRangeId
  const choice = ranges.some((r) => r.rangeId === picked)
    ? picked
    : (ranges.find((r) => r.rangeId === recommended)?.rangeId ?? ranges[0]?.rangeId ?? "")
  const usable = state === "ready" || state === "deploying" || state === "stopped" || state === "custom"

  return (
    <Card>
      <CardHeader className="flex flex-row flex-wrap items-start justify-between gap-2 space-y-0">
        <div>
          <CardTitle className="flex flex-wrap items-center gap-2 text-base font-semibold">
            Caldera server
            <ControlZoneBadge state={state} />
          </CardTitle>
          <p className="mt-1 text-xs text-muted-foreground">{controlZoneDetail(state, attached)}</p>
        </div>
        <Button type="button" size="sm" variant="ghost" aria-expanded={advanced} onClick={() => setAdvanced((v) => !v)}>
          {advanced ? "Hide connection settings" : "Connection settings"}
        </Button>
      </CardHeader>
      <CardContent className="space-y-4">
        <div className="flex flex-wrap items-end gap-2">
          {ranges.length > 0 && (
            <>
              <div className="w-full max-w-xs space-y-2">
                <Label htmlFor="control-range">{attached ? "Use another range" : "Control Zone range"}</Label>
                <select id="control-range" className={SELECT_CLASS} value={choice} onChange={(event) => setPicked(event.target.value)}>
                  {ranges.map((r) => (
                    <option key={r.rangeId} value={r.rangeId}>
                      {r.rangeId}, {r.name}
                    </option>
                  ))}
                </select>
              </div>
              <Button
                type="button"
                variant={!usable && choice === recommended ? "default" : "outline"}
                disabled={busy !== null || !choice}
                onClick={() => onAttachControlZone(choice)}
              >
                Attach
              </Button>
            </>
          )}
          {!usable && setupOptions?.controlZone.blueprintInstalled !== false && (
            <Button type="button" variant={recommended ? "outline" : "default"} disabled={busy !== null} onClick={onDeployControlZone}>
              <Rocket /> Deploy a new Control Zone ({setupOptions?.controlZone.suggestedNewRangeId || "CTRL1"})
            </Button>
          )}
          {!usable && setupOptions?.controlZone.blueprintInstalled === false && (
            <p className="text-sm text-muted-foreground">
              Install the training-control-zone blueprint under{" "}
              <Link href="/blueprints" className="text-primary underline">
                Blueprints
              </Link>{" "}
              to deploy one.
            </p>
          )}
          {(attached || exercise.controlCalderaUrl) && (
            <Button type="button" variant="ghost" disabled={busy !== null} onClick={() => onAttachControlZone(null)}>
              Detach
            </Button>
          )}
        </div>
        {advanced && (
          <CalderaConnectionForm
            key={`${exercise.controlRangeId}|${exercise.controlCalderaUrl}|${exercise.controlCalderaVmProxmoxId}|${exercise.controlCalderaTransport}`}
            exercise={exercise}
            busy={busy}
            canRediscover={state === "ready"}
            onSave={onSaveCaldera}
            onRediscover={onRediscoverCaldera}
          />
        )}
      </CardContent>
    </Card>
  )
}

function CalderaConnectionForm({
  exercise,
  busy,
  canRediscover,
  onSave,
  onRediscover,
}: {
  exercise: ExerciseRecord
  busy: string | null
  canRediscover: boolean
  onSave: TeamSetupPanelProps["onSaveCaldera"]
  onRediscover: () => void
}) {
  const [url, setUrl] = useState(exercise.controlCalderaUrl ?? "")
  const [apiKey, setApiKey] = useState("")
  const [transport, setTransport] = useState<ExerciseCalderaTransport>(exercise.controlCalderaTransport)
  const [vmId, setVmId] = useState(exercise.controlCalderaVmProxmoxId?.toString() ?? "")
  const vmIdOk = vmId.trim() === "" || /^[1-9]\d*$/.test(vmId.trim())

  async function submit(event: FormEvent) {
    event.preventDefault()
    if (!vmIdOk) return
    const saved = await onSave({
      url: url.trim() || null,
      apiKey: apiKey.trim() || undefined,
      transport,
      vmProxmoxId: vmId.trim() ? Number(vmId.trim()) : null,
    })
    if (saved) setApiKey("")
  }

  return (
    <form className="space-y-4 rounded-md border border-border bg-muted/20 p-4" onSubmit={(event) => void submit(event)}>
      <p className="text-xs text-muted-foreground">
        LUX fills these in from the Control Zone. Change them only for a Caldera server it cannot find.
      </p>
      <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-4">
        <div className="space-y-2">
          <Label htmlFor="caldera-url">Caldera URL</Label>
          <Input id="caldera-url" value={url} placeholder="http://10.1.99.10:8888" onChange={(event) => setUrl(event.target.value)} />
        </div>
        <div className="space-y-2">
          <Label htmlFor="caldera-key">Red API key</Label>
          <Input
            id="caldera-key"
            type="password"
            autoComplete="off"
            value={apiKey}
            placeholder={exercise.controlCalderaHasApiKey ? "Saved. Leave blank to keep it." : ""}
            onChange={(event) => setApiKey(event.target.value)}
          />
        </div>
        <div className="space-y-2">
          <Label htmlFor="caldera-transport">How LUX reaches it</Label>
          <select
            id="caldera-transport"
            className={SELECT_CLASS}
            value={transport}
            onChange={(event) => setTransport(event.target.value as ExerciseCalderaTransport)}
          >
            <option value="guest_agent">Through the VM&apos;s guest agent (no network needed)</option>
            <option value="direct">Directly over HTTP</option>
            <option value="ssh_tunnel">SSH tunnel through the Ludus host</option>
          </select>
        </div>
        <div className="space-y-2">
          <Label htmlFor="caldera-vmid">Caldera VMID</Label>
          <Input id="caldera-vmid" inputMode="numeric" value={vmId} onChange={(event) => setVmId(event.target.value)} />
          {!vmIdOk && <p className="text-sm text-destructive">Enter a VMID from Proxmox.</p>}
        </div>
      </div>
      <div className="flex justify-end gap-2">
        {canRediscover && (
          <Button type="button" variant="outline" disabled={busy !== null} onClick={onRediscover}>
            Read from the VM again
          </Button>
        )}
        <Button type="submit" disabled={busy !== null || !vmIdOk}>
          Save
        </Button>
      </div>
    </form>
  )
}

// ── VMs left out of the exercise ──────────────────────────────────────────────

function UnmappedVmsCard({ slots, vms, setupOptions, busy, onMapVm }: TeamSetupPanelProps) {
  const unmapped = useMemo(() => {
    const mapped = new Set(vms.map((vm) => vm.proxmoxId))
    return slots.flatMap((slot) => {
      if (slot.status === "not_deployed" || slot.status === "provisioning") return []
      const range = setupOptions?.existingRanges.find((r) => r.rangeId.toUpperCase() === slot.rangeId.toUpperCase())
      return (range?.vms ?? []).filter((vm) => !mapped.has(vm.proxmoxId)).map((vm) => ({ slot, vm }))
    })
  }, [slots, vms, setupOptions])
  const [cells, setCells] = useState<Record<number, ExerciseVmCell>>({})

  // Forget choices for VMs that are mapped now.
  useEffect(() => {
    setCells((current) => {
      const keep = Object.entries(current).filter(([id]) => unmapped.some(({ vm }) => String(vm.proxmoxId) === id))
      return keep.length === Object.keys(current).length ? current : Object.fromEntries(keep)
    })
  }, [unmapped])

  if (unmapped.length === 0) return null
  return (
    <Card>
      <CardHeader className="space-y-1">
        <CardTitle className="text-base font-semibold">VMs left out of the exercise</CardTitle>
        <p className="text-xs text-muted-foreground">These are in a team&apos;s range, but no cell can see them.</p>
      </CardHeader>
      <CardContent>
        <ul className="divide-y divide-border rounded-md border border-border">
          {unmapped.map(({ slot, vm }) => {
            const cell = cells[vm.proxmoxId] ?? vm.cell
            return (
              <li key={vm.proxmoxId} className="flex flex-wrap items-center justify-between gap-2 p-3 text-sm">
                <div>
                  <span className="font-medium">{vm.name}</span>
                  <span className="ml-2 text-xs text-muted-foreground">
                    {slot.name} · VMID {vm.proxmoxId}
                  </span>
                </div>
                <div className="flex items-center gap-2">
                  <select
                    aria-label={`Who can use ${vm.name}`}
                    className="h-8 rounded-md border border-input bg-background px-2 text-sm"
                    value={cell}
                    onChange={(event) =>
                      setCells((current) => ({ ...current, [vm.proxmoxId]: event.target.value as ExerciseVmCell }))
                    }
                  >
                    <option value="blue">Blue VM</option>
                    <option value="red">Red VM</option>
                    <option value="control">Support VM</option>
                  </select>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={busy !== null}
                    onClick={() => onMapVm({ slotId: slot.id, proxmoxId: vm.proxmoxId, name: vm.name, cell })}
                  >
                    Add
                  </Button>
                </div>
              </li>
            )
          })}
        </ul>
      </CardContent>
    </Card>
  )
}
