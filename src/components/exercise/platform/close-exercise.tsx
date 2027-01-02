"use client"

import { useCallback, useEffect, useState, type FormEvent } from "react"
import { Archive, Loader2 } from "lucide-react"
import { JOBS_CHANGED, announceJobs, api, errorText, exerciseApi, formatWhen } from "@/components/exercise/platform/client"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import { Checkbox } from "@/components/ui/checkbox"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Textarea } from "@/components/ui/textarea"
import { cn } from "@/lib/core/utils"
import { formatDurationShort } from "@/lib/exercise/format-time"
import type { CloseDisposition, CloseView, ExerciseClosure, TeamDebrief } from "@/lib/exercise/platform/types"
import type { ExerciseRecord, ExerciseSlot } from "@/lib/exercise/types"
import { statusBadge, type StatusKind } from "@/lib/ui/status-colors"
import { useVisibleInterval } from "@/lib/ui/use-visible-interval"

const OPTIONS: Array<{ id: CloseDisposition; title: string; detail: string; done: string }> = [
  { id: "power_off", title: "Power off", detail: "Shut down every team range and keep it on Ludus.", done: "Ranges were powered off." },
  { id: "next_cohort", title: "Reset for the next cohort", detail: "Restore each clean snapshot and start a new draft exercise with the same setup.", done: "Ranges were reset for the next cohort." },
  { id: "destroy", title: "Destroy", detail: "Delete every team range and its VMs from Ludus.", done: "Ranges were destroyed." },
  { id: "keep", title: "Leave running", detail: "Detach the ranges without touching them.", done: "Ranges were left as they were." },
]

export function useClosure(exerciseId: string, status: string) {
  const [state, setState] = useState<{ id: string; view: CloseView } | null>(null)
  const load = useCallback(async () => {
    if (!exerciseId) return
    const view = await api<CloseView>(exerciseApi(exerciseId, "close"))
    setState({ id: exerciseId, view })
  }, [exerciseId])
  useEffect(() => {
    const refresh = () => void load().catch(() => null)
    refresh()
    window.addEventListener(JOBS_CHANGED, refresh)
    return () => window.removeEventListener(JOBS_CHANGED, refresh)
  }, [load, status])
  const view = state?.id === exerciseId ? state.view : null
  useVisibleInterval(load, status === "ended" ? 20_000 : null)
  return { view, reload: load }
}

export function CloseExerciseButton({ exercise, slots }: { exercise: ExerciseRecord; slots: ExerciseSlot[] }) {
  const [open, setOpen] = useState(false)
  const [nextCohortProblem, setProblem] = useState<string | null>(null)
  async function show() {
    const view = await api<CloseView>(exerciseApi(exercise.id, "close")).catch(() => null)
    setProblem(view?.nextCohortProblem ?? null)
    setOpen(true)
  }
  return (
    <>
      <Button type="button" size="sm" variant="outline" onClick={() => void show()}>
        <Archive /> Close out
      </Button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="max-h-[90dvh] max-w-xl overflow-y-auto">
          {open && <CloseForm exercise={exercise} slots={slots} nextCohortProblem={nextCohortProblem} onClose={() => setOpen(false)} />}
        </DialogContent>
      </Dialog>
    </>
  )
}

function Check({ id, checked, onChange, children }: { id: string; checked: boolean; onChange: (v: boolean) => void; children: React.ReactNode }) {
  return (
    <div className="flex items-center gap-2">
      <Checkbox id={id} checked={checked} onCheckedChange={(v) => onChange(v === true)} />
      <Label htmlFor={id} className="font-normal">
        {children}
      </Label>
    </div>
  )
}

function CloseForm({ exercise, slots, nextCohortProblem, onClose }: { exercise: ExerciseRecord; slots: ExerciseSlot[]; nextCohortProblem: string | null; onClose: () => void }) {
  const [disposition, setDisposition] = useState<CloseDisposition>("power_off")
  const [release, setRelease] = useState(true)
  const [note, setNote] = useState("")
  const [disable, setDisable] = useState(false)
  const [ignore, setIgnore] = useState(false)
  const [nextName, setNextName] = useState(`${exercise.name} (next cohort)`)
  const [keepStaff, setKeepStaff] = useState(true)
  const [confirmName, setConfirmName] = useState("")
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const valid = (disposition !== "destroy" || confirmName === exercise.name) && (disposition !== "next_cohort" || nextName.trim() !== "")

  async function submit(e: FormEvent) {
    e.preventDefault()
    setBusy(true)
    setError(null)
    try {
      await api(exerciseApi(exercise.id, "close"), "POST", {
        disposition,
        releaseDebrief: release,
        debriefNote: note,
        disableAccounts: disable,
        ignoreSweepErrors: ignore,
        nextName,
        keepStaff,
        confirmName,
      })
      announceJobs()
      onClose()
    } catch (err) {
      setError(errorText(err))
      setBusy(false)
    }
  }

  return (
    <form className="grid gap-4" onSubmit={submit}>
      <DialogHeader>
        <DialogTitle>Close out {exercise.name}</DialogTitle>
        <DialogDescription>
          LUX runs a final grading sweep, ends the exercise, and archives the report. The exercise then becomes read-only and gives up its ranges.
        </DialogDescription>
      </DialogHeader>
      <fieldset className="space-y-2">
        <legend className="text-sm font-medium">Team ranges{slots.length > 0 ? ` (${slots.map((s) => s.rangeId).join(", ")})` : ""}</legend>
        <div className="grid gap-2 sm:grid-cols-2">
          {OPTIONS.map((o) => {
            const blocked = o.id === "next_cohort" ? nextCohortProblem : null
            return (
              <label
                key={o.id}
                className={cn(
                  "rounded-md border p-3 focus-within:ring-2 focus-within:ring-ring",
                  blocked ? "cursor-not-allowed opacity-60" : "cursor-pointer",
                  disposition === o.id ? "border-primary bg-accent" : "border-border",
                )}
              >
                <input type="radio" name="close-disposition" className="sr-only" disabled={!!blocked} checked={disposition === o.id} onChange={() => setDisposition(o.id)} />
                <span className="text-sm font-medium">{o.title}</span>
                <span className="mt-0.5 block text-xs text-muted-foreground">{blocked ?? o.detail}</span>
              </label>
            )
          })}
        </div>
        <p className="text-xs text-muted-foreground">The shared Control Zone is not changed.</p>
      </fieldset>
      {disposition === "next_cohort" && (
        <div className="space-y-2">
          <Label htmlFor="close-next">Name of the next exercise</Label>
          <Input id="close-next" value={nextName} onChange={(e) => setNextName(e.target.value)} />
          <Check id="close-staff" checked={keepStaff} onChange={setKeepStaff}>
            Keep red, white, and control members who use LUX accounts
          </Check>
        </div>
      )}
      {disposition === "destroy" && (
        <div className="space-y-2">
          <Label htmlFor="close-confirm">Type {exercise.name} to confirm</Label>
          <Input id="close-confirm" autoComplete="off" value={confirmName} onChange={(e) => setConfirmName(e.target.value)} />
        </div>
      )}
      <div className="space-y-2">
        <Label htmlFor="close-note">Debrief note for participants</Label>
        <Textarea id="close-note" rows={3} value={note} onChange={(e) => setNote(e.target.value)} />
      </div>
      <div className="space-y-2">
        <Check id="close-release" checked={release} onChange={setRelease}>
          Release each team&apos;s debrief now
        </Check>
        <Check id="close-disable" checked={disable} onChange={setDisable}>
          Disable exercise accounts (they can no longer read the debrief)
        </Check>
        <Check id="close-ignore" checked={ignore} onChange={setIgnore}>
          Continue even if some final checks fail
        </Check>
      </div>
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
      <DialogFooter className="gap-2">
        <Button type="button" variant="outline" onClick={onClose}>
          Cancel
        </Button>
        <Button type="submit" variant={disposition === "destroy" ? "destructive" : "default"} disabled={!valid || busy}>
          {busy && <Loader2 className="animate-spin" />} {disposition === "destroy" ? "Close out and destroy" : "Close out exercise"}
        </Button>
      </DialogFooter>
    </form>
  )
}

const OUTCOME: Record<string, { label: string; tone: StatusKind }> = {
  prevented: { label: "Prevented", tone: "success" },
  blocked: { label: "Remediated", tone: "success" },
  in_effect: { label: "Not remediated", tone: "error" },
  awaiting: { label: "Never observed", tone: "neutral" },
  unknown: { label: "Unknown", tone: "neutral" },
  stopped: { label: "Stopped by staff", tone: "neutral" },
}

function TeamCard({ team }: { team: TeamDebrief }) {
  const stats: Array<[string, string]> = [
    ["Score", team.percent != null ? `${Math.round(team.percent)}%` : `${team.score} / ${team.startingScore}`],
    ["Remediated", `${team.effectsBlocked} of ${team.effectsSent}`],
    ["Mean time to remediate", team.meanTimeToRemediateMs == null ? "—" : formatDurationShort(team.meanTimeToRemediateMs)],
    ["Notifications answered", `${team.notificationsAcknowledged} of ${team.notificationsDelivered}`],
  ]
  if (team.roePointsDeducted > 0) stats.push(["Rule penalties", `−${team.roePointsDeducted}`])
  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base font-semibold">{team.teamName} debrief</CardTitle>
      </CardHeader>
      <CardContent className="space-y-4">
        <dl className="grid grid-cols-2 gap-3 md:grid-cols-5">
          {stats.map(([k, v]) => (
            <div key={k}>
              <dt className="text-xs text-muted-foreground">{k}</dt>
              <dd className="text-lg font-semibold">{v}</dd>
            </div>
          ))}
        </dl>
        {team.effects.length === 0 ? (
          <p className="text-sm text-muted-foreground">No attacks ran against this team.</p>
        ) : (
          <ol className="divide-y divide-border rounded-md border border-border">
            {team.effects.map((fx, i) => {
              const o = OUTCOME[fx.outcome] ?? OUTCOME.unknown!
              return (
                <li key={i} className="flex flex-wrap items-start justify-between gap-2 px-3 py-2 text-sm">
                  <div className="min-w-0">
                    <p className="font-medium">{fx.label}</p>
                    <p className="text-xs text-muted-foreground">
                      {[fx.sentAt ? formatWhen(fx.sentAt) : null, fx.target, fx.tactic, fx.technique, fx.blockedAt && fx.sentAt ? `fixed in ${formatDurationShort(fx.blockedAt - fx.sentAt)}` : null]
                        .filter(Boolean)
                        .join(" · ")}
                    </p>
                    {fx.note && <p className="mt-1 text-xs">{fx.note}</p>}
                  </div>
                  <Badge className={statusBadge(o.tone)}>{o.label}</Badge>
                </li>
              )
            })}
          </ol>
        )}
      </CardContent>
    </Card>
  )
}

export function ClosedExercise({
  exerciseId,
  closure,
  staff,
  canRelease,
  onChanged,
  onOpen,
}: {
  exerciseId: string
  closure: ExerciseClosure
  staff: boolean
  canRelease: boolean
  onChanged: () => void
  onOpen: (id: string) => void
}) {
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const released = closure.debriefReleasedAt != null

  async function toggle() {
    setBusy(true)
    setError(null)
    try {
      await api(exerciseApi(exerciseId, "close"), "PATCH", { released: !released })
      onChanged()
    } catch (err) {
      setError(errorText(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="space-y-4">
      <Card>
        <CardContent className="space-y-3 pt-6">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <p className="font-semibold">This exercise is closed</p>
              <p className="text-sm text-muted-foreground">
                Archived {formatWhen(closure.archivedAt)}
                {staff && closure.archivedBy ? ` by ${closure.archivedBy}. ${OPTIONS.find((o) => o.id === closure.disposition)?.done ?? ""}` : "."}
              </p>
            </div>
            {staff && (
              <div className="flex flex-wrap gap-2">
                <Button asChild size="sm" variant="outline">
                  <a href={exerciseApi(exerciseId, "report?format=html")} target="_blank" rel="noreferrer">
                    Archived report
                  </a>
                </Button>
                <Button asChild size="sm" variant="outline">
                  <a href={exerciseApi(exerciseId, "report?format=markdown")}>Markdown</a>
                </Button>
                {canRelease && (
                  <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => void toggle()}>
                    {released ? "Withdraw debrief" : "Release debrief"}
                  </Button>
                )}
                {closure.nextExerciseId && (
                  <Button type="button" size="sm" onClick={() => onOpen(closure.nextExerciseId!)}>
                    Open next cohort
                  </Button>
                )}
              </div>
            )}
          </div>
          {staff && <p className="text-xs text-muted-foreground">{released ? "Participants can read their team's debrief." : "Participants cannot see the debrief yet."}</p>}
          {closure.debriefNote && <p className="whitespace-pre-wrap text-sm">{closure.debriefNote}</p>}
          {error && (
            <p role="alert" className="text-sm text-destructive">
              {error}
            </p>
          )}
        </CardContent>
      </Card>
      {closure.teams.map((t) => (
        <TeamCard key={t.slotId} team={t} />
      ))}
    </div>
  )
}
