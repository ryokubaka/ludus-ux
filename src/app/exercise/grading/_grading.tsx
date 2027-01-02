"use client"

import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import Link from "next/link"
import { replaceEqualDeep } from "@tanstack/react-query"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Badge } from "@/components/ui/badge"
import { statusBadge, statusSurface } from "@/lib/ui/status-colors"
import { cn } from "@/lib/core/utils"
import { formatActionDateTime, formatDurationShort as formatMs } from "@/lib/exercise/format-time"
import { useViewLoader, viewPollMs } from "@/components/exercise/exercise-client"
import { ReasonForm } from "@/components/exercise/effect-flow-actions"
import { checkChanges, ScoreChart } from "@/components/exercise/score-chart"
import { isPrevented } from "@/lib/exercise/objective-score"
import { isAdhocEffect, roePenalty, type ScenarioScoring } from "@/lib/exercise/scoring-model"
import { EXERCISE_ROE_RULES, getExerciseRoeRule } from "@/lib/exercise/roe"
import { calderaLinkOutcome, effectHasAutoCheck } from "@/lib/exercise/types"
import type {
  ExerciseCandidateAlert,
  ExerciseCatalogItem,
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
import { SELECT_CLASS } from "@/components/exercise/select-class"
import { useToast } from "@/hooks/use-toast"
import { useVisibleInterval } from "@/lib/ui/use-visible-interval"

type ExerciseView = {
  exercise: ExerciseRecord & { elapsedMs: number }
  canSeeGrading: boolean
  slots: ExerciseSlot[]
  vms: ExerciseVm[]
  effects: Array<ExerciseEffect & { targetName?: string | null }>
  grades: ExerciseGrade[]
  scoreboard: SlotScoreSummary[]
  checkRuns: ExerciseCheckRun[]
  candidateAlerts: ExerciseCandidateAlert[]
  roeViolations: ExerciseRoeViolation[]
  displayNames?: Record<string, string>
  catalog: ExerciseCatalogItem[]
  scoring?: ScenarioScoring | null
}

const CHECK_LABEL: Record<string, string> = {
  in_effect: "still working",
  blocked: "not present",
  unknown: "could not tell",
  error: "check failed",
}

function gradeBadge(effect: ExerciseEffect, grade: ExerciseGrade | undefined): { label: string; tone: "success" | "neutral" | "warning" | "info" } {
  switch (grade?.status) {
    case "awaiting":
      return { label: "Not seen yet", tone: "info" }
    case "blocked":
      return { label: isPrevented(effect, grade) ? "Prevented" : "Blocked", tone: "success" }
    case "unknown":
      return { label: "Unknown", tone: "neutral" }
    default:
      return { label: effectHasAutoCheck(effect) ? "Still working" : "Needs a grade", tone: "warning" }
  }
}

const AUTOMATIC = new Set(["grading-scheduler", "grading-engine", "system"])
const SEED_NOTES = new Set(["Recorded when the approved effect was sent.", "Approved effect recorded as sent"])

export function ExerciseGradingPageClient() {
  const { toast } = useToast()
  const [exercises, setExercises] = useState<ExerciseRecord[]>([])
  const [selectedId, setSelectedId] = useState("")
  const [view, setView] = useState<ExerciseView | null>(null)
  const viewSeqRef = useRef(0)
  const viewAbortRef = useRef<AbortController | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [gradingIds, setGradingIds] = useState<ReadonlySet<string>>(new Set())
  const [savingFinding, setSavingFinding] = useState(false)
  const [runningChecks, setRunningChecks] = useState(false)
  const [noteByEffect, setNoteByEffect] = useState<Record<string, string>>({})
  const [effectFilter, setEffectFilter] = useState<"all" | "manual" | "awaiting" | "in_effect" | "blocked" | "errors">("all")
  const [teamId, setTeamId] = useState("")
  const [voiding, setVoiding] = useState<string | null>(null)
  const [allChecks, setAllChecks] = useState(false)
  const [roeNoteById, setRoeNoteById] = useState<Record<string, string>>({})
  const [roePenaltyById, setRoePenaltyById] = useState<Record<string, string>>({})
  const [roeBusyId, setRoeBusyId] = useState<string | null>(null)

  // Manual ROE violation report form (autopopulated from EXERCISE_ROE_RULES)
  const [roeSlotId, setRoeSlotId] = useState("")
  const [roeRuleId, setRoeRuleId] = useState(EXERCISE_ROE_RULES[0]!.id)
  const [roeHost, setRoeHost] = useState("")
  // Null follows the scenario default for the chosen rule.
  const [roePenaltyEdit, setRoePenaltyEdit] = useState<string | null>(null)
  const roePenaltyValue = roePenaltyEdit ?? String(roePenalty(view?.scoring, roeRuleId))
  const [roeDetails, setRoeDetails] = useState("")
  const [raisingRoe, setRaisingRoe] = useState(false)
  const [showRoeForm, setShowRoeForm] = useState(false)
  const [showAlertForm, setShowAlertForm] = useState(false)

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

  const say = useCallback((title: string) => toast({ title }), [toast])
  const complain = useCallback(
    (description: string) => toast({ title: "Action failed", description, variant: "destructive" }),
    [toast],
  )

  const fetchView = useViewLoader<ExerciseView>()
  const loadView = useCallback(async (id: string, { background = false }: { background?: boolean } = {}) => {
    // A background check never cancels a load that is already on its way.
    if (background && viewAbortRef.current) return
    viewAbortRef.current?.abort()
    const seq = ++viewSeqRef.current
    if (!id) {
      setView(null)
      return
    }
    const controller = new AbortController()
    viewAbortRef.current = controller
    try {
      const loaded = await fetchView(id, controller.signal)
      if (seq !== viewSeqRef.current) return
      if (!loaded.ok || !loaded.view.canSeeGrading) {
        // A failed background check keeps what is on screen, unless access is gone.
        if (background && !loaded.ok && loaded.status !== 404) return
        setError((!loaded.ok && loaded.error) || "Grading is not available to this cell.")
        setView(null)
        return
      }
      const data = loaded.view
      setTeamId((cur) => (cur && data.slots.some((s) => s.id === cur) ? cur : ""))
      setError(null)
      setView((current) => replaceEqualDeep(current, data))
      const slots = data.slots ?? []
      setAlertSlotId((cur) => (cur && slots.some((s) => s.id === cur) ? cur : (slots[0]?.id ?? "")))
      setRoeSlotId((cur) => (cur && slots.some((s) => s.id === cur) ? cur : (slots[0]?.id ?? "")))
    } catch (err) {
      if (err instanceof DOMException && err.name === "AbortError") return
      if (seq !== viewSeqRef.current || background) return
      setError(err instanceof Error ? err.message : "Could not load grading view.")
    } finally {
      if (viewAbortRef.current === controller) viewAbortRef.current = null
    }
  }, [fetchView])

  useEffect(() => setTeamId(new URLSearchParams(window.location.search).get("team") ?? ""), [])
  useEffect(() => {
    if (!teamId) return
    setRoeSlotId(teamId)
    setAlertSlotId(teamId)
  }, [teamId])

  useEffect(() => {
    void loadList()
    return () => viewAbortRef.current?.abort()
  }, [loadList])

  useEffect(() => {
    setView((cur) => (cur && cur.exercise.id !== selectedId ? null : cur))
    void loadView(selectedId)
  }, [loadView, selectedId])

  useVisibleInterval(() => loadView(selectedId, { background: true }), selectedId ? viewPollMs(view?.exercise.status) : null)

  useEffect(() => {
    if (!selectedId) return
    const url = new URL(window.location.href)
    url.searchParams.set("exerciseId", selectedId)
    if (teamId) url.searchParams.set("team", teamId)
    else url.searchParams.delete("team")
    if (url.href !== window.location.href) window.history.replaceState(null, "", url)
  }, [selectedId, teamId])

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
    setRoePenaltyEdit(null)
  }

  async function reportRoeViolation() {
    if (!selectedId || !roeSlotId) return
    setRaisingRoe(true)
    try {
      const res = await fetch(`/api/exercise/${encodeURIComponent(selectedId)}/roe`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          slotId: roeSlotId,
          ruleId: roeRuleId,
          targetHost: roeHost || null,
          pointsPenalty: roePenaltyEdit == null ? undefined : Number(roePenaltyEdit),
          details: roeDetails.trim() || undefined,
        }),
      })
      const data = (await res.json().catch(() => ({}))) as { error?: string }
      if (!res.ok) {
        complain(data.error || "Could not report the violation.")
        return
      }
      setRoeDetails("")
      setRoePenaltyEdit(null)
      setShowRoeForm(false)
      say("Violation reported. Confirm or dismiss it below.")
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
        complain(data.error || "Could not save the review.")
        return
      }
      if (decision === "confirm") {
        say(
          data.branchInject
            ? `${data.violation?.pointsPenalty ?? 0} points taken off. The notification "${data.branchInject.title}" is ready to send.`
            : `${data.violation?.pointsPenalty ?? 0} points taken off.`,
        )
      } else {
        say("Dismissed. No points taken off.")
      }
      await loadView(selectedId)
    } finally {
      setRoeBusyId(null)
    }
  }

  async function runGuestChecks(slotId?: string) {
    if (!selectedId) return
    setRunningChecks(true)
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
          awaiting?: number
          skippedManual?: number
          manualPendingReview?: number
        }
        error?: string
      }
      if (!res.ok) {
        complain(data.error || "The checks failed.")
        return
      }
      await loadView(selectedId)
      if (data.sweep) {
        const pendingManual = data.sweep.manualPendingReview ?? data.sweep.skippedManual ?? 0
        const { checked, inEffect, blocked, errors } = data.sweep
        const results = [
          data.sweep.awaiting ? `${data.sweep.awaiting} not seen yet` : "",
          inEffect > 0 ? `${inEffect} still working` : "",
          blocked > 0 ? `${blocked} blocked` : "",
          errors > 0 ? `${errors} could not be checked` : "",
        ].filter(Boolean)
        say(
          [
            checked === 0
              ? "No attack needs an automatic check."
              : `Checked ${checked} attack${checked === 1 ? "" : "s"}${results.length > 0 ? `: ${results.join(", ")}` : ""}.`,
            pendingManual > 0 ? `${pendingManual} to grade by hand.` : "",
          ]
            .filter(Boolean)
            .join(" "),
        )
      }
    } finally {
      setRunningChecks(false)
    }
  }

  async function setGrade(effectId: string, status: ExerciseGradeStatus | "auto" | "prevent" | "void", label?: string, reason?: string) {
    if (!selectedId || gradingIds.has(effectId)) return
    const setSaving = (saving: boolean) =>
      setGradingIds((current) => {
        const next = new Set(current)
        if (saving) next.add(effectId)
        else next.delete(effectId)
        return next
      })
    setSaving(true)
    try {
      const onEffect = status === "prevent" || status === "void"
      const note = reason || noteByEffect[effectId] || null
      const res = await fetch(`/api/exercise/${encodeURIComponent(selectedId)}/${onEffect ? `effects/${encodeURIComponent(effectId)}` : "grades"}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(
          onEffect ? { action: status, note } : status === "auto" ? { action: "clear_override", effectId } : { effectId, status, note },
        ),
      }).catch(() => null)
      const data = (await res?.json().catch(() => ({}))) as { error?: string } | undefined
      if (!res?.ok) {
        complain(data?.error || "Could not save that grade.")
        return
      }
      setNoteByEffect((prev) => ({ ...prev, [effectId]: "" }))
      const graded = { blocked: "blocked", unknown: "cannot tell", in_effect: "still working", awaiting: "not seen yet", auto: "graded automatically again", prevent: "prevented", void: "voided" }[status]
      setVoiding(null)
      say(`${label ?? "Attack"}: ${graded}.`)
      await loadView(selectedId)
    } finally {
      setSaving(false)
    }
  }

  async function logCandidateAlert() {
    if (!selectedId || !alertSlotId || !alertTitle.trim() || savingFinding) return
    setSavingFinding(true)
    try {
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
      }).catch(() => null)
      if (!res?.ok) {
        const d = (await res?.json().catch(() => ({}))) as { error?: string } | undefined
        complain(d?.error || "Could not save the finding.")
        return
      }
      setAlertTitle("")
      setShowAlertForm(false)
      say("Finding saved")
      await loadView(selectedId)
    } finally {
      setSavingFinding(false)
    }
  }

  const gradeByEffect = useMemo(
    () => new Map((view?.grades || []).map((grade) => [grade.effectId, grade])),
    [view?.grades],
  )
  const slotById = useMemo(() => new Map((view?.slots || []).map((s) => [s.id, s])), [view?.slots])
  const effectNames = useMemo(() => new Map((view?.effects || []).map((fx) => [fx.id, fx.label])), [view?.effects])
  const vmByProxmoxId = useMemo(
    () => new Map((view?.vms || []).map((v) => [v.proxmoxId, v])),
    [view?.vms],
  )
  const sentEffects = useMemo(
    () => (view?.effects || []).filter((effect) => effect.status === "sent" && (!teamId || effect.slotId === teamId)),
    [view?.effects, teamId],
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
      if (effectFilter === "awaiting") return status === "awaiting"
      if (effectFilter === "in_effect") return status === "in_effect"
      if (effectFilter === "blocked") return status === "blocked"
      if (effectFilter === "errors") return !!g?.lastError && !g.override
      return true
    })
  }, [sentEffects, effectFilter, gradeByEffect])

  const who = (id: string | null) => (id ? (view?.displayNames?.[id] ?? id) : "")
  const mine = <T extends { slotId: string | null }>(rows: T[] | undefined) => (rows ?? []).filter((r) => !teamId || r.slotId === teamId)
  const scores = mine(view?.scoreboard)
  const violations = mine(view?.roeViolations)
  const findings = mine(view?.candidateAlerts)
  const teamRuns = mine(view?.checkRuns)
  const runs = allChecks ? teamRuns : checkChanges(teamRuns)
  const errorCount = scores.reduce((n, s) => n + (s.checkErrors ?? 0), 0)
  const objectives = view?.scoring?.model === "objectives"
  const pointsText = (fx: ExerciseEffect) => {
    if (!objectives) return `-${fx.pointsPenalty} / +${fx.pointsRecovery} points`
    const weight = isAdhocEffect(fx.catalogId) ? 0 : (view?.catalog.find((c) => c.id === fx.catalogId)?.weight ?? fx.pointsPenalty)
    return weight > 0 ? `weight ${weight}` : "not scored"
  }
  const showOnly = (id: string, filter: typeof effectFilter) => {
    setTeamId(id)
    setEffectFilter(filter)
    const card = document.getElementById("sent-effects-grading")
    card?.focus({ preventScroll: true })
    card?.scrollIntoView({ behavior: "smooth" })
  }
  const backQuery = `exerciseId=${encodeURIComponent(selectedId)}${teamId ? `&team=${encodeURIComponent(teamId)}` : ""}`

  return (
    <div className="space-y-6">
      {error && (
        <div className={cn("rounded-md border px-3 py-2 text-sm", statusSurface("error"), "text-foreground")}>
          {error}
        </div>
      )}

      {exercises.length === 0 ? (
        <p className="text-sm text-muted-foreground">No exercise is assigned to this account.</p>
      ) : (
        <div className="flex flex-wrap items-end justify-between gap-4">
          <div className="flex flex-wrap items-end gap-3">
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
                  {exercise.name}
                </option>
              ))}
            </select>
          </div>
          {view && view.slots.length > 1 && (
            <div className="space-y-2">
              <Label htmlFor="grade-team">Team</Label>
              <select id="grade-team" className={cn(SELECT_CLASS, "min-w-44")} value={teamId} onChange={(e) => setTeamId(e.target.value)}>
                <option value="">All teams</option>
                {view.slots.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.name}
                  </option>
                ))}
              </select>
            </div>
          )}
          </div>
          {view && (
            <div className="flex flex-wrap items-center gap-2">
              <Button type="button" size="sm" disabled={runningChecks} onClick={() => void runGuestChecks(teamId || undefined)}>
                {runningChecks ? "Checking…" : teamId ? "Check this team now" : "Check all teams now"}
              </Button>
              <Button asChild size="sm" variant="outline">
                <Link href={`/exercise?${backQuery}&tab=reports`}>Reports and rubric</Link>
              </Button>
              <Button asChild size="sm" variant="outline">
                <a href={`/api/exercise/${encodeURIComponent(selectedId)}/report?format=markdown`}>Report (Markdown)</a>
              </Button>
              <Button asChild size="sm" variant="outline">
                <a href={`/api/exercise/${encodeURIComponent(selectedId)}/report?format=html`} target="_blank" rel="noreferrer">
                  Printable report
                </a>
              </Button>
              <Button asChild size="sm" variant="ghost">
                <Link href={selectedId ? `/exercise?${backQuery}` : "/exercise"}>
                  Back to the exercise
                </Link>
              </Button>
            </div>
          )}
        </div>
      )}

      {view && (
        <>
          <div className="grid gap-4 md:grid-cols-2 lg:grid-cols-3">
            {scores.map((team) => (
              <Card key={team.slotId}>
                <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
                  <div>
                    <CardTitle className="text-base font-semibold">
                      {view.slots.length > 1 ? (
                        <button type="button" className="text-left hover:underline" title={teamId ? "Show all teams" : "Show only this team"} onClick={() => setTeamId(teamId ? "" : team.slotId)}>
                          {team.slotName}
                        </button>
                      ) : (
                        team.slotName
                      )}
                    </CardTitle>
                    <p className="font-mono text-xs text-muted-foreground">{team.rangeId}</p>
                  </div>
                  <div className="text-right">
                    <div className="text-2xl font-bold">{team.currentScore}{team.scoringModel === "objectives" ? "%" : ""}</div>
                    <div className="text-xs text-muted-foreground">
                      {team.scoringModel === "objectives" ? `over ${team.objectivesScored ?? 0} objective${team.objectivesScored === 1 ? "" : "s"}` : `of ${team.startingScore} points`}
                    </div>
                  </div>
                </CardHeader>
                <CardContent className="space-y-2 text-xs text-muted-foreground">
                  <div className="flex flex-wrap gap-2">
                    {team.effectsSent === 0 && <span>No attacks run yet.</span>}
                    {!!team.effectsAwaiting && (
                      <Badge className={statusBadge("info")}>{team.effectsAwaiting} not seen yet</Badge>
                    )}
                    {team.effectsInEffectAuto > 0 && (
                      <Badge className={statusBadge("warning")}>{team.effectsInEffectAuto} still working</Badge>
                    )}
                    {team.effectsInEffectManual > 0 && (
                      <button
                        type="button"
                        onClick={() => showOnly(view.slots.length > 1 ? team.slotId : "", "manual")}
                        className="cursor-pointer rounded-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                        aria-controls="sent-effects-grading"
                      >
                        <Badge className={cn(statusBadge("warning"), "hover:opacity-90")}>
                          {team.effectsInEffectManual} to grade
                        </Badge>
                      </button>
                    )}
                    {!!team.checkErrors && (
                      <button type="button" onClick={() => showOnly(view.slots.length > 1 ? team.slotId : "", "errors")} aria-controls="sent-effects-grading">
                        <Badge className={cn(statusBadge("error"), "hover:opacity-90")}>
                          {team.checkErrors} check{team.checkErrors === 1 ? "" : "s"} failing
                        </Badge>
                      </button>
                    )}
                    {!!team.effectsPrevented && <Badge className={statusBadge("success")}>{team.effectsPrevented} prevented</Badge>}
                    {team.effectsBlocked - (team.effectsPrevented ?? 0) > 0 && (
                      <Badge className={statusBadge("success")}>{team.effectsBlocked - (team.effectsPrevented ?? 0)} blocked</Badge>
                    )}
                    {slotById.get(team.slotId)?.heldAt ? <Badge className={statusBadge("warning")}>On hold</Badge> : null}
                    {team.roePointsDeducted > 0 && (
                      <Badge className={statusBadge("error")}>-{team.roePointsDeducted} for rule violations</Badge>
                    )}
                    {team.roePendingReview > 0 && (
                      <Badge className={statusBadge("warning")}>{team.roePendingReview} to review</Badge>
                    )}
                  </div>
                  {team.meanTimeToDetectMs != null && <p>Average time to report an attack: {formatMs(team.meanTimeToDetectMs)}</p>}
                  {team.meanTimeToRemediateMs != null && (
                    <p title="Measured on the exercise clock. Attacks still working count with the time they have been open.">
                      Average time to fix an attack: {formatMs(team.meanTimeToRemediateMs)}
                    </p>
                  )}
                  {team.notificationsDelivered > 0 && (
                    <p>
                      Read {team.notificationsAcknowledged} of {team.notificationsDelivered} notifications
                      {team.meanTimeToAckMs != null ? `, after ${formatMs(team.meanTimeToAckMs)} on average` : ""}
                    </p>
                  )}
                  {team.rubricScore != null && (
                    <p>
                      Rubric {team.rubricScore} of {team.rubricMax}
                      {team.combinedScore != null ? ` · combined score ${team.combinedScore}%` : ""}
                    </p>
                  )}
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={runningChecks}
                    onClick={() => void runGuestChecks(team.slotId)}
                  >
                    Check now
                  </Button>
                </CardContent>
              </Card>
            ))}
          </div>

          <ScoreChart teams={scores} all={view.scoreboard} />

          <Card>
            <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2 space-y-0">
              <div>
                <CardTitle className="flex items-center gap-2 text-base font-semibold">
                  Rule violations
                  {violations.filter((v) => v.status === "pending_review").length > 0 && (
                    <Badge className={statusBadge("warning")}>
                      {violations.filter((v) => v.status === "pending_review").length} to review
                    </Badge>
                  )}
                </CardTitle>
                <p className="mt-1 text-xs text-muted-foreground">
                  A confirmed violation takes points off the team&apos;s score.
                </p>
              </div>
              {view.slots.length > 0 && (
                <Button type="button" size="sm" variant="outline" aria-expanded={showRoeForm} onClick={() => setShowRoeForm((v) => !v)}>
                  {showRoeForm ? "Cancel" : "Report a violation"}
                </Button>
              )}
            </CardHeader>
            <CardContent className="space-y-4">
              {showRoeForm && (
              <div className="rounded-md border border-border bg-muted/20 p-3 space-y-3">
                <div className="grid gap-3 md:grid-cols-6">
                  <select
                    aria-label="Team"
                    className="h-9 rounded-md border border-input bg-background px-2 text-sm disabled:opacity-50"
                    disabled={view.slots.length === 0}
                    value={roeSlotId}
                    onChange={(e) => setRoeSlotId(e.target.value)}
                  >
                    {view.slots.length === 0 ? (
                      <option value="">No teams yet</option>
                    ) : (
                      view.slots.map((s) => (
                        <option key={s.id} value={s.id}>
                          {s.name}
                        </option>
                      ))
                    )}
                  </select>
                  <select
                    aria-label="Rule"
                    className="h-9 rounded-md border border-input bg-background px-2 text-sm md:col-span-2"
                    value={roeRuleId}
                    onChange={(e) => handleSelectRoeRule(e.target.value)}
                  >
                    {EXERCISE_ROE_RULES.map((r) => (
                      <option key={r.id} value={r.id}>
                        {r.label} (-{roePenalty(view.scoring, r.id)})
                      </option>
                    ))}
                  </select>
                  <select
                    aria-label="VM"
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
                          {v.name}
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
                    value={roePenaltyValue}
                    onChange={(e) => setRoePenaltyEdit(e.target.value)}
                  />
                  <Button
                    type="button"
                    size="sm"
                    className="h-9"
                    disabled={!roeSlotId || raisingRoe}
                    onClick={() => void reportRoeViolation()}
                  >
                    {raisingRoe ? "Saving…" : "Report"}
                  </Button>
                </div>
                <Input
                  className="h-8 text-xs"
                  placeholder="What happened"
                  value={roeDetails}
                  onChange={(e) => setRoeDetails(e.target.value)}
                />
                {getExerciseRoeRule(roeRuleId)?.playbookBranch && (
                  <p className="text-xs text-muted-foreground">
                    Consequence:{" "}
                    {getExerciseRoeRule(roeRuleId)!.playbookBranch!.summary}
                  </p>
                )}
              </div>
              )}

              {violations.length === 0 ? (
                <p className="text-sm text-muted-foreground">None.</p>
              ) : (
                <ul className="space-y-3">
                  {violations.map((v) => {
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
                                ? `Confirmed, -${v.pointsPenalty} points`
                                : v.status === "dismissed"
                                  ? "Dismissed"
                                  : "Needs review"}
                            </Badge>
                            {v.playbookBranchApplied && v.playbookBranchId && (
                              <Badge className={statusBadge("info")}>Consequence queued</Badge>
                            )}
                          </div>
                          <span className="text-xs text-muted-foreground">
                            {[
                              slot?.name,
                              v.targetHost,
                              v.actorUsername ? `by ${who(v.actorUsername)}` : null,
                              v.source === "auto" ? "found by LUX" : "reported",
                              formatActionDateTime(v.createdAt),
                            ]
                              .filter(Boolean)
                              .join(" · ")}
                          </span>
                        </div>
                        {v.details && <p className="mt-1.5 text-xs text-muted-foreground">{v.details}</p>}
                        {rule?.playbookBranch && (
                          <p className="mt-1.5 rounded border border-border bg-background/60 px-2.5 py-1.5 text-xs text-muted-foreground">
                            Consequence: {rule.playbookBranch.title}.{" "}
                            {rule.playbookBranch.summary}
                          </p>
                        )}
                        {v.reviewNote && (
                          <p className="mt-1 text-xs text-muted-foreground">
                            Reviewed by <strong>{who(v.reviewedBy)}</strong>: {v.reviewNote}
                          </p>
                        )}
                        {isPending && (
                          <div className="mt-3 flex flex-wrap items-center gap-2">
                            <Label htmlFor={`roe-pen-${v.id}`} className="text-xs text-muted-foreground">
                              Points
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
                              placeholder="Note (optional)"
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
                              Confirm
                            </Button>
                            {rule?.playbookBranch && (
                              <Button
                                type="button"
                                size="sm"
                                disabled={roeBusyId === v.id}
                                onClick={() => void reviewRoe(v.id, "confirm", true)}
                              >
                                Confirm with consequence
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

          <Card
            id="sent-effects-grading"
            role="region"
            aria-labelledby="sent-effects-grading-title"
            tabIndex={-1}
          >
            <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2 space-y-0">
              <div>
                <CardTitle id="sent-effects-grading-title" className="text-base font-semibold">
                  Attacks
                </CardTitle>
                <p className="mt-0.5 text-xs text-muted-foreground">
                  LUX checks most of these by itself, and points count once a check sees the attack. A grade you set by hand stays until you hand it back.
                </p>
              </div>
              <div className="flex flex-wrap gap-1">
                {(
                  [
                    ["all", "All"],
                    ["manual", manualPendingCount > 0 ? `To grade (${manualPendingCount})` : "To grade"],
                    ["awaiting", "Not seen yet"],
                    ["in_effect", "Still working"],
                    ["blocked", "Blocked"],
                    ...(errorCount > 0 || effectFilter === "errors" ? ([["errors", `Failing checks (${errorCount})`]] as const) : []),
                  ] as const
                ).map(([id, label]) => (
                  <Button
                    key={id}
                    type="button"
                    size="sm"
                    variant={effectFilter === id ? "secondary" : "ghost"}
                    aria-pressed={effectFilter === id}
                    onClick={() => setEffectFilter(id)}
                  >
                    {label}
                  </Button>
                ))}
              </div>
            </CardHeader>
            <CardContent>
              {filteredSentEffects.length === 0 ? (
                <p className="text-sm text-muted-foreground">
                  {sentEffects.length === 0 ? "Red cell has not run any yet." : "None match this filter."}
                </p>
              ) : (
                <ul className="space-y-3">
                  {filteredSentEffects.map((effect) => {
                      const grade = gradeByEffect.get(effect.id)
                      const slot = effect.slotId ? slotById.get(effect.slotId) : undefined
                      const targetName = effect.targetProxmoxId
                        ? (vmByProxmoxId.get(effect.targetProxmoxId)?.name ?? effect.targetName)
                        : null
                      const badge = gradeBadge(effect, grade)
                      const outcome = effect.calderaLinkId ? calderaLinkOutcome(effect.calderaLinkStatus) : null
                      return (
                        <li key={effect.id} className="rounded-md border border-border p-3 text-sm">
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <div className="flex flex-wrap items-center gap-2">
                              <span className="font-medium">{effect.label}</span>
                              <Badge className={statusBadge(badge.tone)}>{badge.label}</Badge>
                              {grade?.override && <Badge variant="outline">Set by hand</Badge>}
                            </div>
                            <span className="text-xs text-muted-foreground">
                              {[
                                targetName,
                                slot?.name,
                                effect.mitreTechnique,
                                pointsText(effect),
                                effect.sentAt ? `run ${formatActionDateTime(effect.sentAt)}` : null,
                              ]
                                .filter(Boolean)
                                .join(" · ")}
                            </span>
                          </div>
                          {grade?.lastOutput && (
                            <p className="mt-1 font-mono text-xs text-muted-foreground">
                              Last check{grade.lastCheckedAt ? ` ${formatActionDateTime(grade.lastCheckedAt)}` : ""}: {grade.lastOutput}
                            </p>
                          )}
                          {grade?.lastError && <p className="mt-1 text-xs text-destructive">Check failed: {grade.lastError}</p>}
                          {grade?.status === "awaiting" && (
                            <p className={cn("mt-1 text-xs", outcome?.failed ? "text-destructive" : "text-muted-foreground")}>
                              {outcome ? `${outcome.label}. ` : ""}No points count until a check sees this on the target.
                            </p>
                          )}
                          {effect.detectedAt != null && effect.sentAt != null && (
                            <p className="mt-1 text-xs text-muted-foreground">Reported by blue {formatActionDateTime(effect.detectedAt)}</p>
                          )}
                          {grade && grade.status !== "awaiting" && !(grade.note && SEED_NOTES.has(grade.note) && grade.lastCheckSource !== "auto") && (
                            <p className="mt-1 text-xs text-muted-foreground">
                              {AUTOMATIC.has(grade.recordedBy) || (grade.lastCheckSource === "auto" && !grade.override)
                                ? `Checked automatically ${formatActionDateTime(grade.recordedAt)}`
                                : `Graded ${formatActionDateTime(grade.recordedAt)} by ${who(grade.recordedBy)}`}
                              {grade.note && !SEED_NOTES.has(grade.note) ? `: ${grade.note}` : ""}
                            </p>
                          )}
                          <div className="mt-2 flex flex-wrap items-center gap-2">
                            <Input
                              className="h-8 max-w-xs text-xs"
                              placeholder="Note (optional)"
                              value={noteByEffect[effect.id] ?? ""}
                              onChange={(e) =>
                                setNoteByEffect((prev) => ({ ...prev, [effect.id]: e.target.value }))
                              }
                            />
                            <Button
                              type="button"
                              size="sm"
                              variant="outline"
                              disabled={gradingIds.has(effect.id)}
                              onClick={() => void setGrade(effect.id, "in_effect", effect.label)}
                            >
                              Still working
                            </Button>
                            <Button
                              type="button"
                              size="sm"
                              disabled={gradingIds.has(effect.id)}
                              onClick={() => void setGrade(effect.id, "blocked", effect.label)}
                            >
                              Blocked
                            </Button>
                            {!isPrevented(effect, grade) && (
                              <Button
                                type="button"
                                size="sm"
                                variant="outline"
                                title="Blue stopped this before it took hold"
                                disabled={gradingIds.has(effect.id)}
                                onClick={() => void setGrade(effect.id, "prevent", effect.label)}
                              >
                                Prevented
                              </Button>
                            )}
                            <Button
                              type="button"
                              size="sm"
                              variant="ghost"
                              disabled={gradingIds.has(effect.id)}
                              onClick={() => void setGrade(effect.id, "unknown", effect.label)}
                            >
                              Cannot tell
                            </Button>
                            {grade?.override && (
                              <Button
                                type="button"
                                size="sm"
                                variant="outline"
                                disabled={gradingIds.has(effect.id)}
                                onClick={() => void setGrade(effect.id, "auto", effect.label)}
                              >
                                Return to automatic
                              </Button>
                            )}
                            {voiding !== effect.id && (
                              <Button type="button" size="sm" variant="ghost" className="ml-auto" onClick={() => setVoiding(effect.id)}>
                                Void
                              </Button>
                            )}
                          </div>
                          {voiding === effect.id && (
                            <div className="mt-2 space-y-1">
                              <p className="text-xs text-muted-foreground">A voided attack stops counting and stays in the report.</p>
                              <ReasonForm
                                label="Reason for voiding"
                                placeholder="Why it should not count"
                                confirm="Void attack"
                                required
                                destructive
                                busy={gradingIds.has(effect.id)}
                                onSubmit={(reason) => void setGrade(effect.id, "void", effect.label, reason)}
                                onCancel={() => setVoiding(null)}
                              />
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
              <CardTitle className="text-base font-semibold">{allChecks ? "Recent checks" : "Changes found by checks"}</CardTitle>
              {teamRuns.length > 0 && (
                <Button type="button" size="sm" variant="ghost" aria-pressed={allChecks} onClick={() => setAllChecks(!allChecks)}>
                  {allChecks ? "Only changes" : "Every check"}
                </Button>
              )}
            </CardHeader>
            <CardContent>
              {runs.length === 0 ? (
                <p className="text-sm text-muted-foreground">None yet.</p>
              ) : (
                <ul className="space-y-1.5 text-xs">
                  {runs.slice(0, 25).map((run) => (
                    <li key={run.id} className="flex flex-wrap items-center justify-between gap-2 rounded border border-border px-2.5 py-1.5">
                      <span>
                        {formatActionDateTime(run.checkedAt)} ·{" "}
                        {!teamId && view.slots.length > 1 ? `${slotById.get(run.slotId)?.name ?? ""} · ` : ""}
                        {effectNames.get(run.effectId) ?? "Attack"}:{" "}
                        <strong>{CHECK_LABEL[run.status] ?? run.status}</strong>
                      </span>
                      <span className="truncate font-mono text-muted-foreground">{run.outputSnippet}</span>
                    </li>
                  ))}
                </ul>
              )}
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <CardTitle className="text-base font-semibold">What blue cell noticed</CardTitle>
                  <p className="text-xs text-muted-foreground">For the report only. It does not change the score.</p>
                </div>
                {view.slots.length > 0 && (
                  <Button type="button" size="sm" variant="outline" aria-expanded={showAlertForm} onClick={() => setShowAlertForm((v) => !v)}>
                    {showAlertForm ? "Cancel" : "Add a finding"}
                  </Button>
                )}
              </div>
            </CardHeader>
            <CardContent className="space-y-4">
              {showAlertForm && (
              <>
              <div className="grid gap-3 md:grid-cols-6">
                <select
                  aria-label="Team"
                  className="h-9 rounded-md border border-input bg-background px-2 text-sm disabled:opacity-50"
                  disabled={view.slots.length === 0}
                  value={alertSlotId}
                  onChange={(e) => setAlertSlotId(e.target.value)}
                >
                  {view.slots.length === 0 ? (
                    <option value="">No teams yet</option>
                  ) : (
                    view.slots.map((s) => (
                      <option key={s.id} value={s.id}>
                        {s.name}
                      </option>
                    ))
                  )}
                </select>
                <select
                  aria-label="Found in"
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
                  aria-label="VM"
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
                  aria-label="Severity"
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
                  placeholder="What they found"
                  value={alertTitle}
                  onChange={(e) => setAlertTitle(e.target.value)}
                />
              </div>
              <div className="flex justify-end">
                <Button type="button" size="sm" variant="outline" disabled={savingFinding || !alertSlotId || !alertTitle.trim()} onClick={() => void logCandidateAlert()}>
                  Save
                </Button>
              </div>
              </>
              )}
              {findings.length === 0 ? (
                <p className="text-sm text-muted-foreground">None recorded.</p>
              ) : (
                <ul className="space-y-1.5 text-sm">
                  {findings.map((a) => (
                    <li key={a.id} className="flex flex-wrap items-center gap-2 rounded border border-border px-2.5 py-1.5">
                      <span>{a.title}</span>
                      <span className="text-xs text-muted-foreground">
                        {[a.host, a.source.replace(/_/g, " "), a.severity].filter(Boolean).join(" · ")}
                      </span>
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
