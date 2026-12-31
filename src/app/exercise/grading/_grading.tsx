"use client"

import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import Link from "next/link"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Badge } from "@/components/ui/badge"
import { statusBadge, statusSurface } from "@/lib/ui/status-colors"
import { cn } from "@/lib/core/utils"
import { formatActionDateTime } from "@/lib/exercise/format-time"
import { EXERCISE_ROE_RULES, getExerciseRoeRule } from "@/lib/exercise/roe"
import type {
  ExerciseCandidateAlert,
  ExerciseCheckRun,
  ExerciseEffect,
  ExerciseGrade,
  ExerciseGradeStatus,
  ExerciseRecord,
  ExerciseRoeViolation,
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
  roeViolations: ExerciseRoeViolation[]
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
  const viewSeqRef = useRef(0)
  const viewAbortRef = useRef<AbortController | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [runningChecks, setRunningChecks] = useState(false)
  const [noteByEffect, setNoteByEffect] = useState<Record<string, string>>({})
  const [effectFilter, setEffectFilter] = useState<"all" | "manual" | "in_effect" | "blocked">("all")
  const [roeNoteById, setRoeNoteById] = useState<Record<string, string>>({})
  const [roePenaltyById, setRoePenaltyById] = useState<Record<string, string>>({})
  const [roeBusyId, setRoeBusyId] = useState<string | null>(null)

  // Manual ROE violation report form (autopopulated from EXERCISE_ROE_RULES)
  const [roeSlotId, setRoeSlotId] = useState("")
  const [roeRuleId, setRoeRuleId] = useState(EXERCISE_ROE_RULES[0]!.id)
  const [roeHost, setRoeHost] = useState("")
  const [roePenalty, setRoePenalty] = useState(String(EXERCISE_ROE_RULES[0]!.defaultPenalty))
  const [roeDetails, setRoeDetails] = useState("")
  const [raisingRoe, setRaisingRoe] = useState(false)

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
    const urlId =
      typeof window !== "undefined"
        ? new URLSearchParams(window.location.search).get("exerciseId")?.trim() || ""
        : ""
    setSelectedId((current) => {
      if (current && list.some((e) => e.id === current)) return current
      if (urlId && list.some((e) => e.id === urlId)) return urlId
      return list[0]?.id || ""
    })
  }, [])

  const loadView = useCallback(async (id: string) => {
    viewAbortRef.current?.abort()
    const seq = ++viewSeqRef.current
    if (!id) {
      setView(null)
      return
    }
    const controller = new AbortController()
    viewAbortRef.current = controller
    try {
      const res = await fetch(`/api/exercise/${encodeURIComponent(id)}`, { signal: controller.signal })
      const data = (await res.json().catch(() => ({}))) as ExerciseView & { error?: string }
      if (seq !== viewSeqRef.current) return
      if (!res.ok || !data.canSeeGrading) {
        setError(data.error || "Grading is not available to this cell.")
        setView(null)
        return
      }
      setError(null)
      setView(data)
      const slots = data.slots ?? []
      setAlertSlotId((cur) => (cur && slots.some((s) => s.id === cur) ? cur : (slots[0]?.id ?? "")))
      setRoeSlotId((cur) => (cur && slots.some((s) => s.id === cur) ? cur : (slots[0]?.id ?? "")))
    } catch (err) {
      if (err instanceof DOMException && err.name === "AbortError") return
      if (seq !== viewSeqRef.current) return
      setError(err instanceof Error ? err.message : "Could not load grading view.")
    }
  }, [])

  useEffect(() => {
    void loadList()
    return () => viewAbortRef.current?.abort()
  }, [loadList])

  useEffect(() => {
    setView((cur) => (cur && cur.exercise.id !== selectedId ? null : cur))
    void loadView(selectedId)
  }, [loadView, selectedId])

  const blueHostsForAlertSlot = useMemo(() => {
    if (!view || !alertSlotId) return []
    return view.vms.filter((v) => v.slotId === alertSlotId && v.cell === "blue")
  }, [view, alertSlotId])

  const blueHostsForRoeSlot = useMemo(() => {
    if (!view || !roeSlotId) return []
    return view.vms.filter((v) => v.slotId === roeSlotId && v.cell === "blue")
  }, [view, roeSlotId])

  useEffect(() => {
    setAlertHost((cur) => {
      if (cur && blueHostsForAlertSlot.some((v) => v.name === cur)) return cur
      return blueHostsForAlertSlot[0]?.name || ""
    })
  }, [blueHostsForAlertSlot])

  useEffect(() => {
    setRoeHost((cur) => {
      if (cur && blueHostsForRoeSlot.some((v) => v.name === cur)) return cur
      return blueHostsForRoeSlot[0]?.name || ""
    })
  }, [blueHostsForRoeSlot])

  function handleSelectRoeRule(nextRuleId: string) {
    setRoeRuleId(nextRuleId)
    const rule = getExerciseRoeRule(nextRuleId)
    if (rule) setRoePenalty(String(rule.defaultPenalty))
  }

  async function reportRoeViolation() {
    if (!selectedId || !roeSlotId) return
    setRaisingRoe(true)
    setError(null)
    setNotice(null)
    try {
      const res = await fetch(`/api/exercise/${encodeURIComponent(selectedId)}/roe`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          slotId: roeSlotId,
          ruleId: roeRuleId,
          targetHost: roeHost || null,
          pointsPenalty: Number(roePenalty),
          details: roeDetails.trim() || undefined,
        }),
      })
      const data = (await res.json().catch(() => ({}))) as { error?: string }
      if (!res.ok) {
        setError(data.error || "Could not raise ROE violation.")
        return
      }
      setRoeDetails("")
      setNotice("Off-limit action raised to White Cell review queue.")
      await loadView(selectedId)
    } finally {
      setRaisingRoe(false)
    }
  }

  async function reviewRoe(
    violationId: string,
    decision: "confirm" | "dismiss",
    queueBranchNotification = false,
  ) {
    if (!selectedId) return
    setRoeBusyId(violationId)
    setError(null)
    setNotice(null)
    try {
      const rawPen = roePenaltyById[violationId]
      const res = await fetch(`/api/exercise/${encodeURIComponent(selectedId)}/roe`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          violationId,
          decision,
          pointsPenalty: rawPen !== undefined && rawPen.trim() !== "" ? Number(rawPen) : undefined,
          reviewNote: roeNoteById[violationId] || null,
          queueBranchNotification,
        }),
      })
      const data = (await res.json().catch(() => ({}))) as {
        violation?: ExerciseRoeViolation
        branchInject?: { title: string } | null
        error?: string
      }
      if (!res.ok) {
        setError(data.error || "Could not review ROE violation.")
        return
      }
      if (decision === "confirm") {
        setNotice(
          data.branchInject
            ? `ROE penalty applied (-${data.violation?.pointsPenalty ?? 0} pts) and playbook branch notification "${data.branchInject.title}" queued in Notifications.`
            : `ROE penalty confirmed (-${data.violation?.pointsPenalty ?? 0} pts).`,
        )
      } else {
        setNotice("ROE flag dismissed (no penalty applied).")
      }
      await loadView(selectedId)
    } finally {
      setRoeBusyId(null)
    }
  }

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
        sweep?: {
          checked: number
          inEffect: number
          blocked: number
          errors: number
          skippedManual?: number
          manualPendingReview?: number
        }
        error?: string
      }
      if (!res.ok) {
        setError(data.error || "Out-of-band guest-agent check sweep failed.")
        return
      }
      await loadView(selectedId)
      if (data.sweep) {
        const pendingManual = data.sweep.manualPendingReview ?? data.sweep.skippedManual ?? 0
        const alreadyGradedManual = Math.max(0, (data.sweep.skippedManual ?? 0) - pendingManual)
        const manualParts: string[] = []
        if (pendingManual > 0) {
          manualParts.push(
            `${pendingManual} sent action${pendingManual === 1 ? "" : "s"} without an automated check require manual grading`,
          )
        }
        if (alreadyGradedManual > 0) {
          manualParts.push(`${alreadyGradedManual} manual already graded`)
        }
        const manualNote = manualParts.length > 0 ? ` ${manualParts.join(" (")}${manualParts.length > 1 ? ")" : ""}.` : ""
        setNotice(
          `Guest-agent sweep complete: ${data.sweep.checked} automated checks run (${data.sweep.inEffect} in effect, ${data.sweep.blocked} blocked, ${data.sweep.errors} errors).${manualNote}`,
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

  const gradeByEffect = useMemo(
    () => new Map((view?.grades || []).map((grade) => [grade.effectId, grade])),
    [view?.grades],
  )
  const slotById = useMemo(() => new Map((view?.slots || []).map((s) => [s.id, s])), [view?.slots])
  const vmByProxmoxId = useMemo(
    () => new Map((view?.vms || []).map((v) => [v.proxmoxId, v])),
    [view?.vms],
  )
  const sentEffects = useMemo(
    () => (view?.effects || []).filter((effect) => effect.status === "sent"),
    [view?.effects],
  )
  const manualPendingCount = useMemo(
    () =>
      sentEffects.filter((fx) => {
        const g = gradeByEffect.get(fx.id)
        const isAuto = fx.checkSpec != null && fx.targetProxmoxId != null
        return !isAuto && (!g || g.status === "in_effect")
      }).length,
    [sentEffects, gradeByEffect],
  )
  const filteredSentEffects = useMemo(() => {
    return sentEffects.filter((fx) => {
      const g = gradeByEffect.get(fx.id)
      const status = g?.status ?? "in_effect"
      const isAuto = fx.checkSpec != null && fx.targetProxmoxId != null
      if (effectFilter === "manual") return !isAuto && status === "in_effect"
      if (effectFilter === "in_effect") return status === "in_effect"
      if (effectFilter === "blocked") return status === "blocked"
      return true
    })
  }, [sentEffects, effectFilter, gradeByEffect])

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
                <Link href={selectedId ? `/exercise?exerciseId=${encodeURIComponent(selectedId)}` : "/exercise"}>
                  Back to Exercise
                </Link>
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
                    {team.effectsInEffectManual > 0 ? (
                      <>
                        <Badge className={statusBadge(team.effectsInEffectAuto > 0 ? "warning" : "neutral")}>
                          In effect (auto): {team.effectsInEffectAuto}
                        </Badge>
                        <Badge className={statusBadge("warning")}>
                          Manual review: {team.effectsInEffectManual}
                        </Badge>
                      </>
                    ) : (
                      <Badge className={statusBadge(team.effectsInEffect > 0 ? "warning" : "neutral")}>
                        In effect: {team.effectsInEffect}
                      </Badge>
                    )}
                    <Badge className={statusBadge("success")}>Blocked: {team.effectsBlocked}</Badge>
                    {team.roePointsDeducted > 0 && (
                      <Badge className={statusBadge("error")}>
                        ROE: -{team.roePointsDeducted} pts ({team.roePenaltiesApplied})
                      </Badge>
                    )}
                    {team.roePendingReview > 0 && (
                      <Badge className={statusBadge("warning")}>
                        {team.roePendingReview} ROE pending
                      </Badge>
                    )}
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
            <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2 space-y-0">
              <div>
                <CardTitle className="flex items-center gap-2 text-base font-semibold">
                  Off-limit actions &amp; ROE violation review
                  {(view.roeViolations || []).filter((v) => v.status === "pending_review").length > 0 && (
                    <Badge className={statusBadge("warning")}>
                      {(view.roeViolations || []).filter((v) => v.status === "pending_review").length} pending review
                    </Badge>
                  )}
                </CardTitle>
                <p className="mt-1 text-xs text-muted-foreground">
                  Off-limit actions detected by LUX (PAUSEX attempts, out-of-scope access, uncoordinated OT/core power events, guest-agent loss) or reported by White/Red Cell appear here for White Cell review. Confirmed violations deduct grading points and can trigger branching playbook notifications (e.g., forced OT outage &amp; system-owner recovery).
                </p>
              </div>
            </CardHeader>
            <CardContent className="space-y-4">
              <div className="rounded-md border border-border bg-muted/20 p-3 space-y-3">
                <p className="text-xs font-medium text-foreground">Report observed off-limit action</p>
                <div className="grid gap-3 md:grid-cols-6">
                  <select
                    aria-label="ROE team slot"
                    className="h-9 rounded-md border border-input bg-background px-2 text-sm disabled:opacity-50"
                    disabled={view.slots.length === 0}
                    value={roeSlotId}
                    onChange={(e) => setRoeSlotId(e.target.value)}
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
                    aria-label="Off-limit rule"
                    className="h-9 rounded-md border border-input bg-background px-2 text-sm md:col-span-2"
                    value={roeRuleId}
                    onChange={(e) => handleSelectRoeRule(e.target.value)}
                  >
                    {EXERCISE_ROE_RULES.map((r) => (
                      <option key={r.id} value={r.id}>
                        {r.label} (-{r.defaultPenalty} pts{r.playbookBranch ? ` · ${r.playbookBranch.id}` : ""})
                      </option>
                    ))}
                  </select>
                  <select
                    aria-label="ROE target host"
                    className="h-9 rounded-md border border-input bg-background px-2 text-sm"
                    disabled={blueHostsForRoeSlot.length === 0}
                    value={roeHost}
                    onChange={(e) => setRoeHost(e.target.value)}
                  >
                    {blueHostsForRoeSlot.length === 0 ? (
                      <option value="">Any host</option>
                    ) : (
                      blueHostsForRoeSlot.map((v) => (
                        <option key={v.proxmoxId} value={v.name}>
                          {v.name} ({v.zone.toUpperCase()})
                        </option>
                      ))
                    )}
                  </select>
                  <Input
                    aria-label="Penalty points"
                    type="number"
                    min={0}
                    max={500}
                    className="h-9 text-sm"
                    value={roePenalty}
                    onChange={(e) => setRoePenalty(e.target.value)}
                  />
                  <Button
                    type="button"
                    size="sm"
                    className="h-9"
                    disabled={!roeSlotId || raisingRoe}
                    onClick={() => void reportRoeViolation()}
                  >
                    {raisingRoe ? "Raising…" : "Raise for review"}
                  </Button>
                </div>
                <Input
                  className="h-8 text-xs"
                  placeholder="Evidence / details (e.g., Blue ran OpenVAS/Nmap against 10.9.40.0/24 from ANALYST01)"
                  value={roeDetails}
                  onChange={(e) => setRoeDetails(e.target.value)}
                />
                {getExerciseRoeRule(roeRuleId)?.playbookBranch && (
                  <p className="text-xs text-muted-foreground">
                    <strong>Playbook branch ({getExerciseRoeRule(roeRuleId)!.playbookBranch!.id}):</strong>{" "}
                    {getExerciseRoeRule(roeRuleId)!.playbookBranch!.summary}
                  </p>
                )}
              </div>

              {(view.roeViolations || []).length === 0 ? (
                <p className="text-sm text-muted-foreground">No off-limit actions or ROE violations raised yet.</p>
              ) : (
                <ul className="space-y-3">
                  {(view.roeViolations || []).map((v) => {
                    const slot = v.slotId ? slotById.get(v.slotId) : undefined
                    const rule = getExerciseRoeRule(v.ruleId)
                    const isPending = v.status === "pending_review"
                    const penaltyValue = roePenaltyById[v.id] ?? String(v.pointsPenalty)
                    return (
                      <li
                        key={v.id}
                        className={cn(
                          "rounded-md border p-3 text-sm",
                          isPending ? statusSurface("warning") : "border-border",
                        )}
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="font-medium text-foreground">{v.label}</span>
                            {slot && <Badge variant="outline">{slot.name}</Badge>}
                            <Badge variant="secondary">{v.source === "auto" ? "Auto-flagged" : "Reported"}</Badge>
                            <Badge
                              className={statusBadge(
                                v.severity === "critical" ? "error" : v.severity === "high" ? "warning" : "neutral",
                              )}
                            >
                              {v.severity}
                            </Badge>
                            <Badge
                              className={statusBadge(
                                v.status === "confirmed"
                                  ? "error"
                                  : v.status === "dismissed"
                                    ? "neutral"
                                    : "warning",
                              )}
                            >
                              {v.status === "confirmed"
                                ? `Confirmed (-${v.pointsPenalty} pts)`
                                : v.status === "dismissed"
                                  ? "Dismissed"
                                  : "Pending White Cell review"}
                            </Badge>
                            {v.playbookBranchApplied && v.playbookBranchId && (
                              <Badge className={statusBadge("info")}>Branch queued: {v.playbookBranchId}</Badge>
                            )}
                          </div>
                          <span className="text-xs text-muted-foreground">
                            {formatActionDateTime(v.createdAt)}
                            {v.actorUsername ? ` · Actor: ${v.actorUsername}` : ""}
                            {v.targetHost ? ` · Target: ${v.targetHost}` : ""}
                          </span>
                        </div>
                        {v.details && <p className="mt-1.5 text-xs text-muted-foreground">{v.details}</p>}
                        {rule?.playbookBranch && (
                          <p className="mt-1.5 rounded border border-border bg-background/60 px-2.5 py-1.5 text-xs text-muted-foreground">
                            <strong>Playbook Branch {rule.playbookBranch.id}: {rule.playbookBranch.title}</strong> —{" "}
                            {rule.playbookBranch.summary}
                          </p>
                        )}
                        {v.reviewNote && (
                          <p className="mt-1 text-xs text-muted-foreground">
                            Reviewed by <strong>{v.reviewedBy}</strong>: {v.reviewNote}
                          </p>
                        )}
                        {isPending && (
                          <div className="mt-3 flex flex-wrap items-center gap-2">
                            <Label htmlFor={`roe-pen-${v.id}`} className="text-xs text-muted-foreground">
                              Penalty pts
                            </Label>
                            <Input
                              id={`roe-pen-${v.id}`}
                              type="number"
                              min={0}
                              max={500}
                              className="h-8 w-20 text-xs"
                              value={penaltyValue}
                              onChange={(e) =>
                                setRoePenaltyById((prev) => ({ ...prev, [v.id]: e.target.value }))
                              }
                            />
                            <Input
                              className="h-8 max-w-xs text-xs"
                              placeholder="White Cell review note"
                              value={roeNoteById[v.id] ?? ""}
                              onChange={(e) =>
                                setRoeNoteById((prev) => ({ ...prev, [v.id]: e.target.value }))
                              }
                            />
                            <Button
                              type="button"
                              size="sm"
                              variant="destructive"
                              disabled={roeBusyId === v.id}
                              onClick={() => void reviewRoe(v.id, "confirm", false)}
                            >
                              Confirm penalty
                            </Button>
                            {rule?.playbookBranch && (
                              <Button
                                type="button"
                                size="sm"
                                disabled={roeBusyId === v.id}
                                onClick={() => void reviewRoe(v.id, "confirm", true)}
                              >
                                Confirm + Queue {rule.playbookBranch.id}
                              </Button>
                            )}
                            <Button
                              type="button"
                              size="sm"
                              variant="outline"
                              disabled={roeBusyId === v.id}
                              onClick={() => void reviewRoe(v.id, "dismiss", false)}
                            >
                              Dismiss
                            </Button>
                          </div>
                        )}
                      </li>
                    )
                  })}
                </ul>
              )}
            </CardContent>
          </Card>

          <Card>
            <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2 space-y-0">
              <div>
                <CardTitle className="text-base font-semibold">Red ground truth — Sent effects</CardTitle>
                <p className="mt-0.5 text-xs text-muted-foreground">
                  Effects with a guest-agent check are graded automatically during sweeps. Effects without a check (such as discovery or ad-hoc Caldera steps) stay in effect until graded manually by White Cell.
                </p>
              </div>
              <div className="flex flex-wrap gap-1">
                <Button type="button" size="sm" variant={effectFilter === "all" ? "default" : "outline"} className="h-8 text-xs" onClick={() => setEffectFilter("all")}>
                  All ({sentEffects.length})
                </Button>
                <Button type="button" size="sm" variant={effectFilter === "manual" ? "default" : "outline"} className="h-8 text-xs" onClick={() => setEffectFilter("manual")}>
                  Needs manual grading ({manualPendingCount})
                </Button>
                <Button type="button" size="sm" variant={effectFilter === "in_effect" ? "default" : "outline"} className="h-8 text-xs" onClick={() => setEffectFilter("in_effect")}>
                  In effect
                </Button>
                <Button type="button" size="sm" variant={effectFilter === "blocked" ? "default" : "outline"} className="h-8 text-xs" onClick={() => setEffectFilter("blocked")}>
                  Blocked
                </Button>
              </div>
            </CardHeader>
            <CardContent>
              {filteredSentEffects.length === 0 ? (
                <p className="text-sm text-muted-foreground">
                  {sentEffects.length === 0 ? "No approved red effect has been sent yet." : "No sent effects match this filter."}
                </p>
              ) : (
                <ul className="space-y-3">
                  {filteredSentEffects.map((effect) => {
                      const grade = gradeByEffect.get(effect.id)
                      const slot = effect.slotId ? slotById.get(effect.slotId) : undefined
                      const targetVm = effect.targetProxmoxId ? vmByProxmoxId.get(effect.targetProxmoxId) : undefined
                      const hasAutoCheck = effect.checkSpec != null && effect.targetProxmoxId != null
                      return (
                        <li key={effect.id} className="rounded-md border border-border p-3 text-sm">
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <div className="flex flex-wrap items-center gap-2">
                              <span className="font-medium">{effect.label}</span>
                              {targetVm && (
                                <Badge variant="secondary" className="font-mono text-xs">
                                  {targetVm.name}
                                </Badge>
                              )}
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
                                    : hasAutoCheck
                                      ? "Still in effect"
                                      : "Manual review (in effect)"}
                              </Badge>
                              <Badge variant="outline">
                                {hasAutoCheck
                                  ? grade?.lastCheckSource === "auto"
                                    ? "QEMU auto-check"
                                    : "Auto-check ready"
                                  : "Manual grading only"}
                              </Badge>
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
