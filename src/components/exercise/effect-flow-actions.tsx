"use client"

import { useState } from "react"
import { ClockInput } from "@/components/exercise/exercise-clock"
import { useExerciseAction } from "@/components/exercise/exercise-client"
import { useExerciseFlow, useOffsetText, type ExerciseFlow } from "@/components/exercise/flow-context"
import { useMemberName } from "@/components/exercise/member-names"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { EFFECT_EVENT_LABEL, effectCanRetry, effectCanVoid, effectCanWithdraw } from "@/lib/exercise/flow-types"
import { formatActionDateTime } from "@/lib/exercise/format-time"
import { effectExecutes, type ExerciseEffect } from "@/lib/exercise/types"

/** The planned time when it is still ahead, else ten minutes from now. */
export function suggestedRunMinute(flow: ExerciseFlow, catalogId?: string): number {
  const now = Math.floor(flow.nowMs() / 60_000)
  const planned = flow.catalog.find((c) => c.id === catalogId)?.offsetMinutes
  return planned != null && planned > now ? planned : now + 10
}

export function ScheduleForm({
  initial,
  dayMinutes,
  busy,
  byHand,
  onSubmit,
  onClear,
  onCancel,
}: {
  initial: number
  dayMinutes: number | null
  busy: boolean
  byHand: boolean
  onSubmit: (atMs: number) => void
  onClear?: () => void
  onCancel: () => void
}) {
  const [minutes, setMinutes] = useState(initial)
  return (
    <form
      className="flex flex-wrap items-center gap-1.5"
      onSubmit={(e) => {
        e.preventDefault()
        onSubmit(minutes * 60_000)
      }}
    >
      <ClockInput minutes={minutes} dayMinutes={dayMinutes} onChange={setMinutes} label="Run at" />
      <Button type="submit" size="sm" disabled={busy} title={byHand ? "LUX marks it done at that time." : "LUX runs it at that time."}>
        {byHand ? "Mark done then" : "Run then"}
      </Button>
      {onClear && (
        <Button type="button" size="sm" variant="outline" disabled={busy} onClick={onClear}>
          Remove schedule
        </Button>
      )}
      <Button type="button" size="sm" variant="ghost" onClick={onCancel}>
        Cancel
      </Button>
    </form>
  )
}

export function ReasonForm({
  label,
  placeholder,
  confirm,
  required,
  destructive,
  busy,
  onSubmit,
  onCancel,
}: {
  label: string
  placeholder: string
  confirm: string
  required?: boolean
  destructive?: boolean
  busy: boolean
  onSubmit: (reason: string) => void
  onCancel: () => void
}) {
  const [reason, setReason] = useState("")
  return (
    <form
      className="flex flex-wrap items-center gap-1.5"
      onSubmit={(e) => {
        e.preventDefault()
        onSubmit(reason.trim())
      }}
    >
      <Input autoFocus aria-label={label} placeholder={placeholder} className="h-8 w-60 text-xs" maxLength={300} value={reason} onChange={(e) => setReason(e.target.value)} />
      <Button type="submit" size="sm" variant={destructive ? "destructive" : "default"} disabled={busy || (required && !reason.trim())}>
        {confirm}
      </Button>
      <Button type="button" size="sm" variant="ghost" onClick={onCancel}>
        Cancel
      </Button>
    </form>
  )
}

/** Schedule, withdraw, retry, and void for one effect. */
export function EffectFlowActions({ effect }: { effect: ExerciseEffect }) {
  const flow = useExerciseFlow()
  return flow ? <Actions flow={flow} effect={effect} /> : null
}

function Actions({ flow, effect }: { flow: ExerciseFlow; effect: ExerciseEffect }) {
  const { busy, run } = useExerciseAction(flow.exercise.id, flow.refresh)
  const [open, setOpen] = useState<"schedule" | "withdraw" | "void" | "retry" | null>(null)
  const ended = flow.exercise.status === "ended"
  const act = async (body: Record<string, unknown>, done: string) => {
    if (await run(`effects/${encodeURIComponent(effect.id)}`, body, done)) setOpen(null)
  }
  const close = () => setOpen(null)

  if (open === "schedule") {
    return (
      <ScheduleForm
        initial={effect.scheduledAtMs != null ? Math.floor(effect.scheduledAtMs / 60_000) : suggestedRunMinute(flow, effect.catalogId)}
        dayMinutes={flow.dayMinutes}
        busy={busy}
        byHand={!effectExecutes(effect)}
        onSubmit={(atMs) => void act({ action: "schedule", atMs }, "Scheduled")}
        onClear={effect.scheduledAtMs != null ? () => void act({ action: "schedule", atMs: null }, "Schedule removed") : undefined}
        onCancel={close}
      />
    )
  }
  if (open === "withdraw") {
    return <ReasonForm label="Reason for withdrawing" placeholder="Reason (optional)" confirm="Confirm withdraw" busy={busy} onSubmit={(note) => void act({ action: "withdraw", note }, "Withdrawn")} onCancel={close} />
  }
  if (open === "void") {
    return <ReasonForm label="Reason for voiding" placeholder="Why it should not count" confirm="Void attack" required destructive busy={busy} onSubmit={(note) => void act({ action: "void", note }, "Voided. It no longer counts.")} onCancel={close} />
  }
  if (open === "retry") {
    return (
      <div className="flex flex-wrap items-center gap-1.5 text-xs text-foreground">
        <span>Part of it may have run. Check the target first.</span>
        <Button type="button" size="sm" disabled={busy} onClick={() => void act({ action: "retry" }, "Ready to run again")}>
          Reopen
        </Button>
        <Button type="button" size="sm" variant="ghost" onClick={close}>
          Cancel
        </Button>
      </div>
    )
  }
  return (
    <>
      {effect.status === "approved" && flow.canSend && !ended && (
        <Button type="button" size="sm" variant="outline" onClick={() => setOpen("schedule")}>
          {effect.scheduledAtMs != null ? "Reschedule" : "Schedule"}
        </Button>
      )}
      {effectCanWithdraw(effect) && flow.canChoose && (
        <Button type="button" size="sm" variant="ghost" onClick={() => setOpen("withdraw")}>
          Withdraw
        </Button>
      )}
      {effectCanRetry(effect) && (flow.canChoose || flow.canApprove) && !ended && (
        <Button type="button" size="sm" variant="outline" onClick={() => setOpen("retry")}>
          Try again
        </Button>
      )}
      {effectCanVoid(effect) && flow.canApprove && (
        <Button type="button" size="sm" variant="ghost" onClick={() => setOpen("void")}>
          Void
        </Button>
      )}
    </>
  )
}

/** The schedule and later changes of one effect. */
export function EffectFlowNotes({ effect, showError }: { effect: ExerciseEffect; showError?: boolean }) {
  const flow = useExerciseFlow()
  const at = useOffsetText()
  const who = useMemberName()
  if (!flow) return null
  const events = flow.events.filter((e) => e.effectId === effect.id).reverse()
  const error = showError && effect.errorMessage && effect.status !== "voided" && effect.status !== "withdrawn" ? effect.errorMessage : null
  if (events.length === 0 && !error) return null
  return (
    <div className="mt-1.5 space-y-0.5 text-xs text-muted-foreground">
      {effect.status === "approved" && effect.scheduledAtMs != null && (
        <p className="font-medium text-foreground">
          {effectExecutes(effect) ? "Runs" : "Marked done"} at {at(effect.scheduledAtMs / 60_000)}
        </p>
      )}
      {error && <p className="text-destructive">{error}</p>}
      {events.map((e) => (
        <p key={e.id}>
          {EFFECT_EVENT_LABEL[e.kind]}
          {e.actor !== "scheduler" ? ` by ${who(e.actor)}` : ""} · {formatActionDateTime(e.at)}
          {e.note ? `: ${e.note}` : ""}
        </p>
      ))}
    </div>
  )
}
