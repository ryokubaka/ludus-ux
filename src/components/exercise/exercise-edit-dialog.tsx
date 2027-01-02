"use client"

import { useState, type FormEvent } from "react"
import { Loader2, Trash2 } from "lucide-react"
import { Button } from "@/components/ui/button"
import { ConfirmBar } from "@/components/ui/confirm-bar"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Textarea } from "@/components/ui/textarea"
import { useConfirm } from "@/hooks/use-confirm"
import { cn } from "@/lib/core/utils"
import { SCENARIO_LIMITS } from "@/lib/exercise/scenario-builder"
import { isExerciseAccessPolicy, type ExerciseAccessPolicy, type ExerciseRecord, type ExerciseRedOpsMode } from "@/lib/exercise/types"
import { useExerciseFlow } from "@/components/exercise/flow-context"
import { SELECT_CLASS } from "@/components/exercise/select-class"

export interface ExerciseEdit {
  name: string
  description: string
  startingScore: number
  checkIntervalSeconds: number
  redOpsMode: ExerciseRedOpsMode
  accessPolicy: ExerciseAccessPolicy
}

export const RED_OPS_MODES: ReadonlyArray<{ id: ExerciseRedOpsMode; title: string; detail: string }> = [
  {
    id: "caldera",
    title: "Caldera and hands-on",
    detail: "Attacks with a Caldera ability run through a server in a separate Control Zone. Red can also carry out any attack by hand.",
  },
  {
    id: "manual",
    title: "Hands-on only",
    detail: "Red cell runs its own tools, such as Adaptix. LUX records what white cell approved and when it ran.",
  },
]

interface ExerciseEditDialogProps {
  exercise: ExerciseRecord
  open: boolean
  canDelete: boolean
  onOpenChange: (open: boolean) => void
  /** Resolve to an error message, or null when saved. */
  onSave: (edit: ExerciseEdit) => Promise<string | null>
  onDelete: () => Promise<string | null>
  onOpenGateway?: () => void
}

export function ExerciseEditDialog({ open, onOpenChange, ...props }: ExerciseEditDialogProps) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[90dvh] overflow-y-auto">{open && <ExerciseEditForm {...props} onClose={() => onOpenChange(false)} />}</DialogContent>
    </Dialog>
  )
}

function inRange(text: string, { min, max }: { min: number; max: number }): boolean {
  const value = Number(text)
  return text.trim() !== "" && Number.isInteger(value) && value >= min && value <= max
}

function ExerciseEditForm({
  exercise,
  canDelete,
  onSave,
  onDelete,
  onOpenGateway,
  onClose,
}: Omit<ExerciseEditDialogProps, "open" | "onOpenChange"> & { onClose: () => void }) {
  const [name, setName] = useState(exercise.name)
  const [description, setDescription] = useState(exercise.description)
  const [score, setScore] = useState(String(exercise.startingScore))
  const [interval, setInterval] = useState(String(exercise.checkIntervalSeconds))
  const [mode, setMode] = useState<ExerciseRedOpsMode>(exercise.redOpsMode)
  const [access, setAccess] = useState<ExerciseAccessPolicy>(exercise.accessPolicy ?? "always")
  const [busy, setBusy] = useState<"save" | "delete" | null>(null)
  const [error, setError] = useState<string | null>(null)
  const { pendingAction, confirm, cancelConfirm, commitConfirm } = useConfirm()
  const flow = useExerciseFlow()
  const objectives = flow?.scoring?.model === "objectives"
  const deployed = !!flow?.slots.some((s) => s.status !== "not_deployed")

  const { startingScore: scoreLimits, checkIntervalSeconds: intervalLimits } = SCENARIO_LIMITS
  const scoreOk = inRange(score, scoreLimits)
  const intervalOk = inRange(interval, intervalLimits)
  const valid = name.trim() !== "" && scoreOk && intervalOk

  async function run(kind: "save" | "delete", action: () => Promise<string | null>) {
    setBusy(kind)
    setError(null)
    const problem = await action().catch((err: unknown) => (err instanceof Error ? err.message : "That did not work."))
    setBusy(null)
    if (problem) setError(problem)
    else onClose()
  }

  function submit(event: FormEvent) {
    event.preventDefault()
    if (!valid || busy) return
    void run("save", () =>
      onSave({
        name: name.trim(),
        description: description.trim(),
        startingScore: Number(score),
        checkIntervalSeconds: Number(interval),
        redOpsMode: mode,
        accessPolicy: access,
      }),
    )
  }

  return (
    <form className="grid gap-4" onSubmit={submit}>
      <DialogHeader>
        <DialogTitle>Edit exercise</DialogTitle>
        <DialogDescription className="sr-only">Change the name, scoring, and red cell mode, or delete it.</DialogDescription>
      </DialogHeader>
      <div className="space-y-2">
        <Label htmlFor="edit-ex-name">Name</Label>
        <Input id="edit-ex-name" value={name} onChange={(e) => setName(e.target.value)} />
        {name.trim() === "" && <p className="text-sm text-destructive">Enter a name.</p>}
      </div>
      <div className="space-y-2">
        <Label htmlFor="edit-ex-description">Description</Label>
        <Textarea id="edit-ex-description" rows={3} value={description} onChange={(e) => setDescription(e.target.value)} />
      </div>
      <div className="grid gap-4 sm:grid-cols-2">
        <div className="space-y-2">
          <Label htmlFor="edit-ex-score">Starting score</Label>
          <Input id="edit-ex-score" inputMode="numeric" disabled={objectives} value={objectives ? "100%" : score} onChange={(e) => setScore(e.target.value)} />
          {objectives && <p className="text-xs text-muted-foreground">This scenario scores objectives as a percentage.</p>}
          {!scoreOk && (
            <p className="text-sm text-destructive">
              Enter {scoreLimits.min} to {scoreLimits.max} points.
            </p>
          )}
        </div>
        <div className="space-y-2">
          <Label htmlFor="edit-ex-interval">Seconds between checks</Label>
          <Input id="edit-ex-interval" inputMode="numeric" value={interval} onChange={(e) => setInterval(e.target.value)} />
          {!intervalOk && (
            <p className="text-sm text-destructive">
              Enter {intervalLimits.min} to {intervalLimits.max} seconds.
            </p>
          )}
        </div>
      </div>
      <fieldset className="space-y-2">
        <legend className="text-sm font-medium">Red cell mode</legend>
        <div className="grid gap-2 sm:grid-cols-2">
          {RED_OPS_MODES.map((option) => (
            <label
              key={option.id}
              className={cn(
                "cursor-pointer rounded-md border p-3 focus-within:ring-2 focus-within:ring-ring",
                mode === option.id ? "border-primary bg-accent" : "border-border hover:bg-accent/40",
              )}
            >
              <input
                type="radio"
                name="edit-ex-mode"
                className="sr-only"
                checked={mode === option.id}
                onChange={() => setMode(option.id)}
              />
              <span className="text-sm font-medium">{option.title}</span>
              <span className="mt-0.5 block text-xs text-muted-foreground">{option.detail}</span>
            </label>
          ))}
        </div>
        {deployed && exercise.redOpsMode === "manual" && mode === "caldera" && (
          <p className="text-xs text-status-warning">Ranges deployed in hands-on mode have no Caldera agents. Redeploy them to use Caldera.</p>
        )}
      </fieldset>
      <div className="space-y-2">
        <Label htmlFor="edit-ex-access">Blue team VM access</Label>
        <select
          id="edit-ex-access"
          className={SELECT_CLASS}
          value={access}
          onChange={(e) => isExerciseAccessPolicy(e.target.value) && setAccess(e.target.value)}
        >
          <option value="always">Always, except while paused</option>
          <option value="running_only">Only while the exercise is running</option>
        </select>
      </div>
      {onOpenGateway && (
        <div className="flex items-center justify-between gap-3 rounded-md border border-border px-3 py-2">
          <div>
            <div className="text-sm font-medium">Gateway</div>
            <p className="text-xs text-muted-foreground">Let an outside tool propose scenarios and notifications.</p>
          </div>
          <Button type="button" size="sm" variant="outline" onClick={onOpenGateway}>
            Open gateway
          </Button>
        </div>
      )}
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
      <ConfirmBar pending={pendingAction} onConfirm={commitConfirm} onCancel={cancelConfirm} />
      {!pendingAction && (
        <DialogFooter className="gap-2 sm:justify-between">
          {canDelete ? (
            <Button
              type="button"
              variant="destructive"
              disabled={busy !== null}
              onClick={() =>
                confirm(
                  `Delete "${exercise.name}"? Its teams, user assignments, attacks, grades, and notifications are deleted. The ranges on Ludus stay.`,
                  () => void run("delete", onDelete),
                )
              }
            >
              {busy === "delete" ? <Loader2 className="animate-spin" /> : <Trash2 />} Delete
            </Button>
          ) : (
            <span />
          )}
          <div className="flex gap-2">
            <Button type="button" variant="outline" onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" disabled={!valid || busy !== null}>
              {busy === "save" && <Loader2 className="animate-spin" />} Save
            </Button>
          </div>
        </DialogFooter>
      )}
    </form>
  )
}
