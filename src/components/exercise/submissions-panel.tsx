"use client"

import { useState } from "react"
import { useExerciseAction } from "@/components/exercise/exercise-client"
import { useMemberName } from "@/components/exercise/member-names"
import { SELECT_CLASS } from "@/components/exercise/select-class"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Textarea } from "@/components/ui/textarea"
import { cn } from "@/lib/core/utils"
import { formatActionDateTime, formatDurationShort } from "@/lib/exercise/format-time"
import type { RubricCriterion } from "@/lib/exercise/scoring-model"
import { SUBMISSION_KINDS, SUBMISSION_KIND_LABEL, SUBMISSION_STATUS_LABEL, type ExerciseSubmission, type RubricScore, type SubmissionKind, type SubmissionStatus } from "@/lib/exercise/submission-types"
import type { ExerciseEffect, ExerciseSlot, ExerciseStatus } from "@/lib/exercise/types"
import { statusBadge, type StatusKind } from "@/lib/ui/status-colors"

const TONE: Record<SubmissionStatus, StatusKind> = { open: "warning", accepted: "success", needs_work: "error", approved: "success", denied: "error" }
const HINT: Record<SubmissionKind, string> = {
  incident: "What happened, when you saw it, the evidence, and what you did about it.",
  sitrep: "Current state, affected hosts, actions taken, and next steps.",
  request: "What you want to do, on which systems, and why.",
  other: "",
}

type Team = Pick<ExerciseSlot, "id" | "name">
type Fx = ExerciseEffect & { targetName?: string | null }

export function SubmissionsPanel({
  exerciseId,
  status,
  reviewer,
  slots,
  team,
  submissions,
  effects,
  hosts,
  rubric,
  rubricScores,
  refresh,
}: {
  exerciseId: string
  status: ExerciseStatus
  reviewer: boolean
  slots: Team[]
  team: string
  submissions: ExerciseSubmission[]
  effects: Fx[]
  hosts: string[]
  rubric: RubricCriterion[]
  rubricScores: RubricScore[]
  refresh: () => Promise<unknown>
}) {
  const [onlyOpen, setOnlyOpen] = useState(false)
  const inTeam = submissions.filter((s) => !team || s.slotId === team)
  const shown = onlyOpen ? inTeam.filter((s) => s.status === "open") : inTeam
  const canFile = status === "running" || status === "paused"
  return (
    <div className="space-y-6">
      {!reviewer &&
        (canFile ? (
          <NewReport exerciseId={exerciseId} hosts={hosts} refresh={refresh} />
        ) : (
          <p className="text-sm text-muted-foreground">{status === "ended" ? "The exercise has ended, so reports are closed." : "You can file reports once the exercise starts."}</p>
        ))}
      <Card>
        <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2 space-y-0">
          <div>
            <CardTitle className="text-base font-semibold">{reviewer ? "Team reports" : "Your team's reports"}</CardTitle>
            {reviewer && <p className="text-xs text-muted-foreground">Match a report to the attack it describes to measure time to detect. Blue never sees the match.</p>}
          </div>
          {reviewer && (
            <Button type="button" size="sm" variant={onlyOpen ? "secondary" : "ghost"} aria-pressed={onlyOpen} onClick={() => setOnlyOpen(!onlyOpen)}>
              Waiting for review
            </Button>
          )}
        </CardHeader>
        <CardContent>
          {shown.length === 0 ? (
            <p className="text-sm text-muted-foreground">{onlyOpen ? "Nothing is waiting." : "No reports yet."}</p>
          ) : (
            <ul className="space-y-3">
              {shown.map((s) => (
                <Report key={s.id} sub={s} reviewer={reviewer} teamName={reviewer ? slots.find((t) => t.id === s.slotId)?.name : undefined} effects={effects.filter((fx) => fx.slotId === s.slotId && fx.status === "sent")} refresh={refresh} />
              ))}
            </ul>
          )}
        </CardContent>
      </Card>
      {reviewer && rubric.length > 0 && slots.length > 0 && <Rubric exerciseId={exerciseId} slots={slots} team={team} rubric={rubric} scores={rubricScores} refresh={refresh} />}
    </div>
  )
}

function NewReport({ exerciseId, hosts, refresh }: { exerciseId: string; hosts: string[]; refresh: () => Promise<unknown> }) {
  const { busy, run } = useExerciseAction(exerciseId, refresh)
  const [kind, setKind] = useState<SubmissionKind>("incident")
  const [title, setTitle] = useState("")
  const [host, setHost] = useState("")
  const [body, setBody] = useState("")
  return (
    <Card>
      <CardHeader className="pb-3">
        <CardTitle className="text-base font-semibold">New report</CardTitle>
        <p className="text-xs text-muted-foreground">Goes to exercise staff. The time you send it is recorded.</p>
      </CardHeader>
      <CardContent>
        <form
          className="space-y-4"
          onSubmit={async (e) => {
            e.preventDefault()
            if (await run("submissions", { action: "submit", kind, title, host, body }, "Report sent")) {
              setTitle("")
              setHost("")
              setBody("")
            }
          }}
        >
          <div className="grid gap-4 md:grid-cols-4">
            <div className="space-y-2">
              <Label htmlFor="report-kind">Kind</Label>
              <select id="report-kind" className={SELECT_CLASS} value={kind} onChange={(e) => setKind(e.target.value as SubmissionKind)}>
                {SUBMISSION_KINDS.map((k) => (
                  <option key={k} value={k}>
                    {SUBMISSION_KIND_LABEL[k]}
                  </option>
                ))}
              </select>
            </div>
            <div className="space-y-2 md:col-span-2">
              <Label htmlFor="report-title">Title</Label>
              <Input id="report-title" maxLength={200} value={title} onChange={(e) => setTitle(e.target.value)} />
            </div>
            <div className="space-y-2">
              <Label htmlFor="report-host">Host (optional)</Label>
              <Input id="report-host" list="report-hosts" maxLength={120} value={host} onChange={(e) => setHost(e.target.value)} />
              <datalist id="report-hosts">
                {hosts.map((h) => (
                  <option key={h} value={h} />
                ))}
              </datalist>
            </div>
          </div>
          <div className="space-y-2">
            <Label htmlFor="report-body">Details</Label>
            <Textarea id="report-body" rows={6} maxLength={20000} placeholder={HINT[kind]} value={body} onChange={(e) => setBody(e.target.value)} />
          </div>
          <div className="flex justify-end">
            <Button type="submit" disabled={busy || !title.trim() || !body.trim()}>
              Send report
            </Button>
          </div>
        </form>
      </CardContent>
    </Card>
  )
}

function Report({ sub, reviewer, teamName, effects, refresh }: { sub: ExerciseSubmission; reviewer: boolean; teamName?: string; effects: Fx[]; refresh: () => Promise<unknown> }) {
  const who = useMemberName()
  const { busy, run } = useExerciseAction(sub.exerciseId, refresh)
  const [editing, setEditing] = useState(false)
  const [effectId, setEffectId] = useState(sub.effectId ?? "")
  const [reply, setReply] = useState(sub.reply ?? "")
  const matched = effects.find((fx) => fx.id === sub.effectId)
  const choices: SubmissionStatus[] = sub.kind === "request" ? ["approved", "denied"] : ["accepted", "needs_work"]
  const form = reviewer && (editing || sub.status === "open")
  const save = async (status: SubmissionStatus) => {
    if (await run("submissions", { action: "review", submissionId: sub.id, status, reply, effectId: effectId || null }, "Review saved")) setEditing(false)
  }
  return (
    <li className="space-y-2 rounded-md border border-border p-3 text-sm">
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-medium">{sub.title}</span>
        <Badge variant="outline">{SUBMISSION_KIND_LABEL[sub.kind]}</Badge>
        <Badge className={statusBadge(TONE[sub.status])}>{SUBMISSION_STATUS_LABEL[sub.status]}</Badge>
      </div>
      <p className="text-xs text-muted-foreground">{[teamName, sub.host, who(sub.submittedBy), formatActionDateTime(sub.submittedAt)].filter(Boolean).join(" · ")}</p>
      <p className="whitespace-pre-wrap break-words">{sub.body}</p>
      {matched && !form && (
        <p className="text-xs text-muted-foreground">
          Matches <span className="text-foreground">{matched.label}</span>
          {matched.sentAt != null && sub.submittedAt >= matched.sentAt ? `, ${formatDurationShort(sub.submittedAt - matched.sentAt)} after it ran` : ""}
        </p>
      )}
      {sub.reply && !form && (
        <p className="whitespace-pre-wrap rounded-md bg-muted/50 px-3 py-2">
          <span className="font-medium">Reply{reviewer && sub.reviewedBy ? ` from ${who(sub.reviewedBy)}` : ""}:</span> {sub.reply}
        </p>
      )}
      {reviewer && !form && (
        <Button
          type="button"
          size="sm"
          variant="ghost"
          onClick={() => {
            setEffectId(sub.effectId ?? "")
            setReply(sub.reply ?? "")
            setEditing(true)
          }}
        >
          Change review
        </Button>
      )}
      {form && (
        <div className="space-y-2 border-t border-border pt-3">
          <div className="grid gap-2 md:grid-cols-2">
            <select aria-label="Matching attack" className={cn(SELECT_CLASS, "h-9 py-1")} value={effectId} onChange={(e) => setEffectId(e.target.value)}>
              <option value="">No matching attack</option>
              {effects.map((fx) => (
                <option key={fx.id} value={fx.id}>
                  {fx.label}
                  {fx.targetName ? ` on ${fx.targetName}` : ""} ({formatActionDateTime(fx.sentAt)})
                </option>
              ))}
            </select>
            <Input aria-label="Reply to the team" className="h-9" placeholder="Reply to the team (optional)" maxLength={4000} value={reply} onChange={(e) => setReply(e.target.value)} />
          </div>
          <div className="flex flex-wrap gap-2">
            {choices.map((c, i) => (
              <Button key={c} type="button" size="sm" variant={i === 0 ? "default" : "outline"} disabled={busy} onClick={() => void save(c)}>
                {{ accepted: "Accept", needs_work: "Ask for more", approved: "Approve", denied: "Deny", open: "" }[c]}
              </Button>
            ))}
            {editing && (
              <Button type="button" size="sm" variant="ghost" onClick={() => setEditing(false)}>
                Cancel
              </Button>
            )}
          </div>
        </div>
      )}
    </li>
  )
}

function Rubric({ exerciseId, slots, team, rubric, scores, refresh }: { exerciseId: string; slots: Team[]; team: string; rubric: RubricCriterion[]; scores: RubricScore[]; refresh: () => Promise<unknown> }) {
  const [picked, setPicked] = useState(slots[0]!.id)
  const slotId = team || (slots.some((s) => s.id === picked) ? picked : slots[0]!.id)
  const mine = scores.filter((s) => s.slotId === slotId)
  const total = rubric.reduce((sum, c) => sum + (mine.find((s) => s.criterion === c.id)?.score ?? 0), 0)
  const max = rubric.reduce((sum, c) => sum + c.max, 0)
  return (
    <Card>
      <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2 space-y-0">
        <div>
          <CardTitle className="text-base font-semibold">Assessment rubric</CardTitle>
          <p className="text-xs text-muted-foreground">Your judgement of each team. It appears in the after-action report.</p>
        </div>
        <div className="flex items-center gap-3">
          {!team && slots.length > 1 && (
            <select aria-label="Team to assess" className={cn(SELECT_CLASS, "h-9 w-48 py-1")} value={slotId} onChange={(e) => setPicked(e.target.value)}>
              {slots.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name}
                </option>
              ))}
            </select>
          )}
          <span className="text-sm font-semibold tabular-nums">
            {total} / {max}
          </span>
        </div>
      </CardHeader>
      <CardContent>
        <ul className="divide-y divide-border">
          {rubric.map((c) => {
            const saved = mine.find((s) => s.criterion === c.id)
            return <Criterion key={`${slotId}:${c.id}:${saved?.scoredAt ?? 0}`} exerciseId={exerciseId} slotId={slotId} criterion={c} saved={saved} refresh={refresh} />
          })}
        </ul>
      </CardContent>
    </Card>
  )
}

function Criterion({ exerciseId, slotId, criterion, saved, refresh }: { exerciseId: string; slotId: string; criterion: RubricCriterion; saved?: RubricScore; refresh: () => Promise<unknown> }) {
  const { busy, run } = useExerciseAction(exerciseId, refresh)
  const [score, setScore] = useState(saved ? String(saved.score) : "")
  const [note, setNote] = useState(saved?.note ?? "")
  const value = score.trim() === "" ? null : Number(score)
  const valid = value == null || (Number.isFinite(value) && value >= 0 && value <= criterion.max)
  const dirty = value !== (saved?.score ?? null) || (value != null && note.trim() !== (saved?.note ?? ""))
  return (
    <li className="py-3">
      <form
        className="flex flex-wrap items-center gap-3 text-sm"
        onSubmit={(e) => {
          e.preventDefault()
          void run("submissions", { action: "rubric", slotId, criterion: criterion.id, score: value, note }, "Score saved")
        }}
      >
        <div className="min-w-48 flex-1">
          <div className="font-medium">{criterion.label}</div>
          {criterion.description && <p className="text-xs text-muted-foreground">{criterion.description}</p>}
        </div>
        <div className="flex items-center gap-1.5">
          <Input type="number" min={0} max={criterion.max} step="any" aria-label={`Score for ${criterion.label}`} className="h-9 w-20" value={score} onChange={(e) => setScore(e.target.value)} />
          <span className="text-muted-foreground">/ {criterion.max}</span>
        </div>
        <Input aria-label={`Note for ${criterion.label}`} placeholder="Note (optional)" className="h-9 min-w-48 flex-1" maxLength={1000} value={note} onChange={(e) => setNote(e.target.value)} />
        <Button type="submit" size="sm" variant="outline" disabled={busy || !valid || !dirty}>
          Save
        </Button>
      </form>
    </li>
  )
}
