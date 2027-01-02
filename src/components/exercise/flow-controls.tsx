"use client"

import { useState } from "react"
import { ReasonForm } from "@/components/exercise/effect-flow-actions"
import { ClockInput } from "@/components/exercise/exercise-clock"
import { useExerciseAction } from "@/components/exercise/exercise-client"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { cn } from "@/lib/core/utils"
import type { ExerciseCell, ExerciseEffect, ExerciseRecord, ExerciseSlot } from "@/lib/exercise/types"
import { statusSurface } from "@/lib/ui/status-colors"

const timeOfDay = (ms: number) => new Date(ms).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" })

/** The next time the wall clock shows `hh:mm`. */
function nextAt(hhmm: string): number | null {
  const m = /^(\d{2}):(\d{2})$/.exec(hhmm)
  if (!m) return null
  const d = new Date()
  d.setHours(Number(m[1]), Number(m[2]), 0, 0)
  if (d.getTime() < Date.now()) d.setDate(d.getDate() + 1)
  return d.getTime()
}

const sentence = (t: string | null | undefined) => (t && !/[.!?]$/.test(t) ? `${t}.` : t)

const toHhmm = (ms: number | null | undefined) => (ms ? new Date(ms).toTimeString().slice(0, 5) : "")

/** Pause with an optional reason, or edit the reason of the current pause. */
export function PauseDialog({
  exercise,
  open,
  onOpenChange,
  onSubmit,
}: {
  exercise: ExerciseRecord
  open: boolean
  onOpenChange: (open: boolean) => void
  onSubmit: (reason: string, resumeAt: number | null) => Promise<void>
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        {open && <PauseForm exercise={exercise} onClose={() => onOpenChange(false)} onSubmit={onSubmit} />}
      </DialogContent>
    </Dialog>
  )
}

function PauseForm({ exercise, onClose, onSubmit }: { exercise: ExerciseRecord; onClose: () => void; onSubmit: (reason: string, resumeAt: number | null) => Promise<void> }) {
  const editing = exercise.status === "paused"
  const [reason, setReason] = useState(exercise.pauseReason ?? "")
  const [resume, setResume] = useState(toHhmm(exercise.pauseResumeAt))
  const [busy, setBusy] = useState(false)
  return (
    <form
      className="space-y-4"
      onSubmit={async (e) => {
        e.preventDefault()
        setBusy(true)
        await onSubmit(reason.trim(), nextAt(resume))
        setBusy(false)
        onClose()
      }}
    >
      <DialogHeader>
        <DialogTitle>{editing ? "Pause details" : "Pause the exercise?"}</DialogTitle>
        <DialogDescription>
          {editing
            ? "Everyone in the exercise sees this."
            : `Blue cell loses VM access and their open consoles close.${exercise.redOpsMode === "caldera" ? " Queued Caldera steps wait." : ""} Everyone sees the reason.`}
        </DialogDescription>
      </DialogHeader>
      <div className="space-y-2">
        <Label htmlFor="pause-reason">Reason (optional)</Label>
        <Input id="pause-reason" maxLength={300} placeholder="Lunch break" value={reason} onChange={(e) => setReason(e.target.value)} />
      </div>
      <div className="space-y-2">
        <Label htmlFor="pause-resume">Expected back at (optional)</Label>
        <Input id="pause-resume" type="time" className="w-40" value={resume} onChange={(e) => setResume(e.target.value)} />
        <p className="text-xs text-muted-foreground">For information. The exercise stays paused until someone resumes it.</p>
      </div>
      <DialogFooter>
        <Button type="button" variant="ghost" onClick={onClose}>
          Cancel
        </Button>
        <Button type="submit" disabled={busy}>
          {editing ? "Save" : "Pause now"}
        </Button>
      </DialogFooter>
    </form>
  )
}

/** What is paused, held, or frozen. */
export function FlowBanner({ exercise, slots, cell, onEdit }: { exercise: ExerciseRecord; slots: ExerciseSlot[]; cell: ExerciseCell | "admin"; onEdit?: () => void }) {
  const lines: string[] = []
  if (exercise.status === "paused") {
    lines.push(
      ["The exercise is paused.", sentence(exercise.pauseReason), exercise.pauseResumeAt ? `Expected back at ${timeOfDay(exercise.pauseResumeAt)}.` : null].filter(Boolean).join(" "),
    )
  }
  if (exercise.redFrozenAt) lines.push("Red activity is frozen. Blue keeps working.")
  const held = slots.filter((s) => s.heldAt)
  if (cell === "blue") for (const s of held) lines.push(["Your team is on hold.", s.holdReason].filter(Boolean).join(" "))
  else if (held.length) lines.push(`On hold: ${held.map((s) => (s.holdReason ? `${s.name} (${s.holdReason})` : s.name)).join(", ")}.`)
  if (lines.length === 0) return null
  return (
    <div role="status" className={cn("flex flex-wrap items-center justify-between gap-2 rounded-md border px-4 py-2.5 text-sm", statusSurface("warning"), "text-foreground")}>
      <div className="space-y-0.5">
        {lines.map((l) => (
          <p key={l}>{l}</p>
        ))}
      </div>
      {onEdit && exercise.status === "paused" && (
        <Button type="button" size="sm" variant="outline" onClick={onEdit}>
          {exercise.pauseReason || exercise.pauseResumeAt ? "Edit details" : "Add a reason"}
        </Button>
      )}
    </div>
  )
}

export function TeamHold({ exerciseId, slot, refresh }: { exerciseId: string; slot: Pick<ExerciseSlot, "id" | "name" | "heldAt">; refresh: () => Promise<unknown> }) {
  const { busy, run } = useExerciseAction(exerciseId, refresh)
  const [asking, setAsking] = useState(false)
  if (slot.heldAt) {
    return (
      <Button type="button" size="sm" variant="outline" disabled={busy} aria-label={`Release ${slot.name}`} onClick={() => void run("flow", { action: "release_team", slotId: slot.id }, `${slot.name} released`)}>
        Release
      </Button>
    )
  }
  if (!asking) {
    return (
      <Button type="button" size="sm" variant="ghost" aria-label={`Hold ${slot.name}`} title="Pause this team only" onClick={() => setAsking(true)}>
        Hold
      </Button>
    )
  }
  return (
    <div className="space-y-1">
      <p className="text-xs text-muted-foreground">Closes this team&apos;s consoles and stops attacks and grading for it.</p>
      <ReasonForm
        label={`Reason for holding ${slot.name}`}
        placeholder="Reason (optional)"
        confirm="Hold team"
        busy={busy}
        onSubmit={async (reason) => {
          if (await run("flow", { action: "hold_team", slotId: slot.id, reason }, `${slot.name} is on hold`)) setAsking(false)
        }}
        onCancel={() => setAsking(false)}
      />
    </div>
  )
}

/** Exercise-wide controls beyond pause and resume. */
export function FlowControls({
  exercise,
  effects,
  dayMinutes,
  nowMs,
  refresh,
}: {
  exercise: ExerciseRecord
  effects: readonly ExerciseEffect[]
  dayMinutes: number | null
  nowMs: () => number
  refresh: () => Promise<unknown>
}) {
  const { busy, run } = useExerciseAction(exercise.id, refresh)
  const [target, setTarget] = useState<number | null>(null)
  if (exercise.status === "ended") return null
  const live = exercise.status !== "draft"
  const skipped = target == null ? 0 : effects.filter((fx) => fx.status === "approved" && fx.scheduledAtMs != null && fx.scheduledAtMs < target * 60_000 - 10 * 60_000).length
  return (
    <Card>
      <CardHeader className="pb-3">
        <CardTitle className="text-base font-semibold">Controls</CardTitle>
      </CardHeader>
      <CardContent className="flex flex-wrap items-start gap-x-10 gap-y-4 text-sm">
        {live && (
          <div className="max-w-sm space-y-2">
            <p className="text-muted-foreground">
              {exercise.redFrozenAt ? "Red cannot run anything. Blue keeps working and grading continues." : "Stop red activity while blue keeps working, for example to let teams catch up."}
            </p>
            <Button
              type="button"
              size="sm"
              variant={exercise.redFrozenAt ? "default" : "outline"}
              disabled={busy}
              onClick={() => void run("flow", { action: exercise.redFrozenAt ? "release_red" : "freeze_red" }, exercise.redFrozenAt ? "Red activity released" : "Red activity frozen")}
            >
              {exercise.redFrozenAt ? "Release red" : "Freeze red"}
            </Button>
          </div>
        )}
        <div className="max-w-md space-y-2">
          <p className="text-muted-foreground">Move the clock to another point in the plan. Scores and response times stay as they are.</p>
          {target == null ? (
            <Button type="button" size="sm" variant="outline" onClick={() => setTarget(Math.floor(nowMs() / 60_000))}>
              Set clock
            </Button>
          ) : (
            <form
              className="space-y-2"
              onSubmit={async (e) => {
                e.preventDefault()
                if (await run("flow", { action: "set_clock", elapsedMs: target * 60_000 }, "Clock set")) setTarget(null)
              }}
            >
              <div className="flex flex-wrap items-center gap-2">
                <ClockInput minutes={target} dayMinutes={dayMinutes} onChange={setTarget} label="New clock time" />
                <Button type="submit" size="sm" disabled={busy}>
                  Apply
                </Button>
                <Button type="button" size="sm" variant="ghost" onClick={() => setTarget(null)}>
                  Cancel
                </Button>
              </div>
              {skipped > 0 && <p className="text-xs text-status-warning">{skipped} scheduled {skipped === 1 ? "attack" : "attacks"} would be skipped and wait to be run by hand.</p>}
            </form>
          )}
        </div>
      </CardContent>
    </Card>
  )
}
