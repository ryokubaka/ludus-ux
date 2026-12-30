"use client"

import { useCallback, useEffect, useMemo, useState } from "react"
import Link from "next/link"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Badge } from "@/components/ui/badge"
import { statusBadge, statusSurface } from "@/lib/ui/status-colors"
import { cn } from "@/lib/core/utils"
import { formatActionDateTime } from "@/lib/exercise/format-time"
import type {
  ExerciseCandidateAlert,
  ExerciseCheckRun,
  ExerciseEffect,
  ExerciseGrade,
  ExerciseGradeStatus,
  ExerciseRecord,
  ExerciseSlot,
  ExerciseVm,
  SlotScoreSummary,
} from "@/lib/exercise/types"

type ExerciseView = {
  exercise: ExerciseRecord & { elapsedMs: number }
  canSeeGrading: boolean
  slots: ExerciseSlot[]
  vms: ExerciseVm[]
  effects: ExerciseEffect[]
  grades: ExerciseGrade[]
  scoreboard: SlotScoreSummary[]
  checkRuns: ExerciseCheckRun[]
  candidateAlerts: ExerciseCandidateAlert[]
}

const SELECT_CLASS =
  "flex h-10 w-full rounded-md border border-input bg-background px-3 py-2 text-sm ring-offset-background focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-50"

function formatMs(ms: number | null): string {
  if (ms == null) return "—"
  const sec = Math.round(ms / 1000)
  const m = Math.floor(sec / 60)
  const s = sec % 60
  return m > 0 ? `${m}m ${s}s` : `${s}s`
}

export function ExerciseGradingPageClient() {
  const [exercises, setExercises] = useState<ExerciseRecord[]>([])
  const [selectedId, setSelectedId] = useState("")
  const [view, setView] = useState<ExerciseView | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [runningChecks, setRunningChecks] = useState(false)
  const [noteByEffect, setNoteByEffect] = useState<Record<string, string>>({})

  // Candidate alert manual log (autopopulated slot + blue host selector)
  const [alertSlotId, setAlertSlotId] = useState("")
  const [alertSource, setAlertSource] = useState("security_onion")
  const [alertHost, setAlertHost] = useState("")
  const [alertSeverity, setAlertSeverity] = useState<"low" | "medium" | "high" | "critical">("medium")
  const [alertTitle, setAlertTitle] = useState("")

  const loadList = useCallback(async () => {
    const res = await fetch("/api/exercise")
    const data = (await res.json().catch(() => ({}))) as { exercises?: ExerciseRecord[]; error?: string }
    if (!res.ok) {
      setError(data.error || "Could not load exercises.")
      return
    }
    const list = data.exercises || []
    setExercises(list)
    setSelectedId((current) => current || list[0]?.id || "")
  }, [])

  const loadView = useCallback(async (id: string) => {
    if (!id) {
      setView(null)
      return
    }
    const res = await fetch(`/api/exercise/${encodeURIComponent(id)}`)
    const data = (await res.json().catch(() => ({}))) as ExerciseView & { error?: string }
    if (!res.ok || !data.canSeeGrading) {
      setError(data.error || "Grading is not available to this cell.")
      setView(null)
      return
    }
    setError(null)
    setView(data)
    const slots = data.slots ?? []
    setAlertSlotId((cur) => (cur && slots.some((s) => s.id === cur) ? cur : (slots[0]?.id ?? "")))
  }, [])

  useEffect(() => {
    void loadList()
  }, [loadList])

  useEffect(() => {
    void loadView(selectedId)
  }, [loadView, selectedId])

  const blueHostsForAlertSlot = useMemo(() => {
    if (!view || !alertSlotId) return []
    return view.vms.filter((v) => v.slotId === alertSlotId && v.cell === "blue")
  }, [view, alertSlotId])

  useEffect(() => {
    setAlertHost((cur) => {
      if (cur && blueHostsForAlertSlot.some((v) => v.name === cur)) return cur
      return blueHostsForAlertSlot[0]?.name || ""
    })
  }, [blueHostsForAlertSlot])

  async function runGuestChecks(slotId?: string) {
    if (!selectedId) return
    setRunningChecks(true)
    setError(null)
    setNotice(null)
    try {
      const res = await fetch(`/api/exercise/${encodeURIComponent(selectedId)}/grades`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "run_checks", slotId }),
      })
      const data = (await res.json().catch(() => ({}))) as {
        sweep?: { checked: number; inEffect: number; blocked: number; errors: number }
        error?: string
      }
      if (!res.ok) {
        setError(data.error || "Out-of-band guest-agent check sweep failed.")
        return
      }
      await loadView(selectedId)
      if (data.sweep) {
        setNotice(
          `Guest-agent sweep complete: ${data.sweep.checked} checked (${data.sweep.inEffect} in effect, ${data.sweep.blocked} blocked, ${data.sweep.errors} errors).`,
        )
      }
    } finally {
      setRunningChecks(false)
    }
  }

  async function setGrade(effectId: string, status: ExerciseGradeStatus) {
    if (!selectedId) return
    setError(null)
    const res = await fetch(`/api/exercise/${encodeURIComponent(selectedId)}/grades`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ effectId, status, note: noteByEffect[effectId] || null }),
    })
    const data = (await res.json().catch(() => ({}))) as { error?: string }
    if (!res.ok) {
      setError(data.error || "Could not record that grade.")
      return
    }
    await loadView(selectedId)
  }

  async function logCandidateAlert() {
    if (!selectedId || !alertSlotId || !alertTitle.trim()) return
    const res = await fetch(`/api/exercise/${encodeURIComponent(selectedId)}/alerts`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        slotId: alertSlotId,
        source: alertSource,
        severity: alertSeverity,
        host: alertHost || null,
        title: alertTitle,
      }),
    })
    if (!res.ok) {
      const d = (await res.json().catch(() => ({}))) as { error?: string }
      setError(d.error || "Could not log candidate alert.")
      return
    }
    setAlertTitle("")
    await loadView(selectedId)
  }

  const gradeByEffect = new Map((view?.grades || []).map((grade) => [grade.effectId, grade]))
  const slotById = new Map((view?.slots || []).map((s) => [s.id, s]))

  return (
    <div className="space-y-6">
      {error && (
        <div className={cn("rounded-md border px-3 py-2 text-sm text-foreground", statusSurface("error"))}>
          {error}
        </div>
      )}
      {notice && (
        <div className={cn("rounded-md border px-3 py-2 text-sm text-foreground", statusSurface("success"))}>
          {notice}
        </div>
      )}

      {exercises.length === 0 ? (
        <p className="text-sm text-muted-foreground">No exercise is assigned to this account.</p>
      ) : (
        <div className="flex flex-wrap items-end justify-between gap-4">
          <div className="space-y-2">
            <Label htmlFor="exercise-grade-exercise">Exercise</Label>
            <select
              id="exercise-grade-exercise"
              className={cn(SELECT_CLASS, "min-w-[260px] max-w-md")}
              value={selectedId}
              onChange={(e) => setSelectedId(e.target.value)}
            >
              {exercises.map((exercise) => (
                <option key={exercise.id} value={exercise.id}>
                  {exercise.name} ({exercise.status})
                </option>
              ))}
            </select>
          </div>
          {view && (
            <div className="flex flex-wrap items-center gap-2">
              <Button type="button" size="sm" disabled={runningChecks} onClick={() => void runGuestChecks()}>
                {runningChecks ? "Running QEMU checks…" : "Run out-of-band checks now"}
              </Button>
              <Button asChild size="sm" variant="outline">
                <a href={`/api/exercise/${encodeURIComponent(selectedId)}/report?format=markdown`}>Export AAR (.md)</a>
              </Button>
              <Button asChild size="sm" variant="outline">
                <a href={`/api/exercise/${encodeURIComponent(selectedId)}/report?format=html`} target="_blank" rel="noreferrer">
                  Printable AAR (.html)
                </a>
              </Button>
              <Button asChild size="sm" variant="ghost">
                <Link href="/exercise">Back to Exercise</Link>
              </Button>
            </div>
          )}
        </div>
      )}

      {view && (
        <>
          <div className="grid gap-4 md:grid-cols-2 lg:grid-cols-3">
            {view.scoreboard.map((team) => (
              <Card key={team.slotId}>
                <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
                  <div>
                    <CardTitle className="text-base font-semibold">{team.slotName}</CardTitle>
                    <p className="font-mono text-xs text-muted-foreground">Range {team.rangeId}</p>
                  </div>
                  <div className="text-right">
                    <div className="text-2xl font-bold">{team.currentScore}</div>
                    <div className="text-xs text-muted-foreground">/ {team.startingScore} pts</div>
                  </div>
                </CardHeader>
                <CardContent className="space-y-2 text-xs text-muted-foreground">
                  <div className="flex flex-wrap gap-2">
                    <Badge variant="outline">Sent: {team.effectsSent}</Badge>
                    <Badge className={statusBadge(team.effectsInEffect > 0 ? "warning" : "neutral")}>
                      In effect: {team.effectsInEffect}
                    </Badge>
                    <Badge className={statusBadge("success")}>Blocked: {team.effectsBlocked}</Badge>
                  </div>
                  <p>Mean time to remediate (MTTR): <strong>{formatMs(team.meanTimeToRemediateMs)}</strong></p>
                  <p>
                    Notification response (MTTA):{" "}
                    <strong>{formatMs(team.meanTimeToAckMs)}</strong>{" "}
                    ({team.notificationsAcknowledged}/{team.notificationsDelivered} ack
                    {team.notificationsPending > 0 ? `, ${team.notificationsPending} pending` : ""})
                  </p>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={runningChecks}
                    onClick={() => void runGuestChecks(team.slotId)}
                  >
                    Check {team.slotName}
                  </Button>
                </CardContent>
              </Card>
            ))}
          </div>

          <Card>
            <CardHeader>
              <CardTitle className="text-base font-semibold">Red ground truth — Sent effects</CardTitle>
            </CardHeader>
            <CardContent>
              {view.effects.filter((effect) => effect.status === "sent").length === 0 ? (
                <p className="text-sm text-muted-foreground">No approved red effect has been sent yet.</p>
              ) : (
                <ul className="space-y-3">
                  {view.effects
                    .filter((effect) => effect.status === "sent")
                    .map((effect) => {
                      const grade = gradeByEffect.get(effect.id)
                      const slot = effect.slotId ? slotById.get(effect.slotId) : undefined
                      return (
                        <li key={effect.id} className="rounded-md border border-border p-3 text-sm">
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <div className="flex flex-wrap items-center gap-2">
                              <span className="font-medium">{effect.label}</span>
                              {slot && <Badge variant="outline">{slot.name}</Badge>}
                              {effect.mitreTechnique && <Badge variant="secondary">{effect.mitreTechnique}</Badge>}
                              <Badge
                                className={statusBadge(
                                  grade?.status === "blocked"
                                    ? "success"
                                    : grade?.status === "unknown"
                                      ? "neutral"
                                      : "warning",
                                )}
                              >
                                {grade?.status === "blocked"
                                  ? "Blocked"
                                  : grade?.status === "unknown"
                                    ? "Unknown"
                                    : "Still in effect"}
                              </Badge>
                              {grade && (
                                <Badge variant="outline">
                                  {grade.lastCheckSource === "auto" ? "QEMU auto-check" : "Manual"}
                                </Badge>
                              )}
                            </div>
                            <span className="text-xs text-muted-foreground">
                              -{effect.pointsPenalty} / +{effect.pointsRecovery} pts
                              {effect.sentAt ? ` · Sent ${formatActionDateTime(effect.sentAt)}` : ""}
                            </span>
                          </div>
                          {grade?.lastOutput && (
                            <p className="mt-1 font-mono text-xs text-muted-foreground">
                              Last probe: {grade.lastOutput}
                            </p>
                          )}
                          <div className="mt-2 flex flex-wrap items-center gap-2">
                            <Input
                              className="h-8 max-w-xs text-xs"
                              placeholder="Optional assessor note"
                              value={noteByEffect[effect.id] ?? ""}
                              onChange={(e) =>
                                setNoteByEffect((prev) => ({ ...prev, [effect.id]: e.target.value }))
                              }
                            />
                            <Button type="button" size="sm" variant="outline" onClick={() => void setGrade(effect.id, "in_effect")}>
                              Mark still in effect
                            </Button>
                            <Button type="button" size="sm" onClick={() => void setGrade(effect.id, "blocked")}>
                              Mark blocked
                            </Button>
                          </div>
                        </li>
                      )
                    })}
                </ul>
              )}
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle className="text-base font-semibold">Recent QEMU guest-agent check runs</CardTitle>
            </CardHeader>
            <CardContent>
              {view.checkRuns.length === 0 ? (
                <p className="text-sm text-muted-foreground">No out-of-band check runs recorded yet.</p>
              ) : (
                <ul className="space-y-1.5 font-mono text-xs">
                  {view.checkRuns.slice(0, 25).map((run) => (
                    <li key={run.id} className="flex flex-wrap items-center justify-between gap-2 rounded border border-border px-2.5 py-1.5">
                      <span>
                        {formatActionDateTime(run.checkedAt)} · VM {run.targetProxmoxId ?? "?"} ·{" "}
                        <strong>{run.status}</strong> (exit {run.exitCode ?? "?"})
                      </span>
                      <span className="truncate text-muted-foreground">{run.outputSnippet || "—"}</span>
                    </li>
                  ))}
                </ul>
              )}
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle className="text-base font-semibold">
                Blue candidate alerts (informational — never feeds red ground truth)
              </CardTitle>
            </CardHeader>
            <CardContent className="space-y-4">
              <div className="grid gap-3 md:grid-cols-6">
                <select
                  aria-label="Alert team slot"
                  className="h-9 rounded-md border border-input bg-background px-2 text-sm disabled:opacity-50"
                  disabled={view.slots.length === 0}
                  value={alertSlotId}
                  onChange={(e) => setAlertSlotId(e.target.value)}
                >
                  {view.slots.length === 0 ? (
                    <option value="">No team slots yet</option>
                  ) : (
                    view.slots.map((s) => (
                      <option key={s.id} value={s.id}>
                        {s.name}
                      </option>
                    ))
                  )}
                </select>
                <select
                  aria-label="Alert source"
                  className="h-9 rounded-md border border-input bg-background px-2 text-sm"
                  value={alertSource}
                  onChange={(e) => setAlertSource(e.target.value)}
                >
                  <option value="security_onion">Security Onion</option>
                  <option value="velociraptor">Velociraptor</option>
                  <option value="sysmon">Sysmon</option>
                  <option value="manual">Manual observation</option>
                </select>
                <select
                  aria-label="Alert host"
                  className="h-9 rounded-md border border-input bg-background px-2 text-sm"
                  disabled={blueHostsForAlertSlot.length === 0}
                  value={alertHost}
                  onChange={(e) => setAlertHost(e.target.value)}
                >
                  {blueHostsForAlertSlot.length === 0 ? (
                    <option value="">Any host</option>
                  ) : (
                    blueHostsForAlertSlot.map((v) => (
                      <option key={v.proxmoxId} value={v.name}>
                        {v.name}
                      </option>
                    ))
                  )}
                </select>
                <select
                  aria-label="Alert severity"
                  className="h-9 rounded-md border border-input bg-background px-2 text-sm"
                  value={alertSeverity}
                  onChange={(e) => setAlertSeverity(e.target.value as "low" | "medium" | "high" | "critical")}
                >
                  <option value="low">Low</option>
                  <option value="medium">Medium</option>
                  <option value="high">High</option>
                  <option value="critical">Critical</option>
                </select>
                <Input
                  className="h-9 md:col-span-2"
                  placeholder="Observed blue-side alert or hunt finding"
                  value={alertTitle}
                  onChange={(e) => setAlertTitle(e.target.value)}
                />
              </div>
              <div className="flex justify-end">
                <Button type="button" size="sm" variant="outline" disabled={!alertSlotId || !alertTitle.trim()} onClick={() => void logCandidateAlert()}>
                  Record candidate alert
                </Button>
              </div>
              {view.candidateAlerts.length === 0 ? (
                <p className="text-xs text-muted-foreground">No candidate alerts recorded.</p>
              ) : (
                <ul className="space-y-1.5 text-sm">
                  {view.candidateAlerts.map((a) => (
                    <li key={a.id} className="flex flex-wrap items-center gap-2 rounded border border-border px-2.5 py-1.5">
                      <Badge variant="outline">{a.source}</Badge>
                      <Badge variant="secondary">{a.severity}</Badge>
                      {a.host && <span className="font-mono text-xs text-muted-foreground">{a.host}</span>}
                      <span>{a.title}</span>
                    </li>
                  ))}
                </ul>
              )}
            </CardContent>
          </Card>
        </>
      )}
    </div>
  )
}
