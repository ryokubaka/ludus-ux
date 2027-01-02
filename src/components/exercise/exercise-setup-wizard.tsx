"use client"

import { useEffect, useMemo, useRef, useState } from "react"
import Link from "next/link"
import { AnalystSeatsField, CloneSourceNotice } from "@/components/exercise/platform/range-plan"
import {
  AlertTriangle,
  Check,
  ChevronLeft,
  ChevronRight,
  Flame,
  Loader2,
  RefreshCw,
  Rocket,
  Server,
  Shield,
} from "lucide-react"
import { CellBoard, type CellBoardTarget } from "@/components/exercise/cell-board"
import { CELL_LABEL } from "@/components/exercise/exercise-status"
import { RED_OPS_MODES } from "@/components/exercise/exercise-edit-dialog"
import { HostCapacityBanner } from "@/components/host-resources/host-capacity-banner"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import { Button } from "@/components/ui/button"
import { ExercisePrerequisites } from "@/components/exercise/exercise-prerequisites"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Badge } from "@/components/ui/badge"
import { statusBadge, statusSurface, statusText } from "@/lib/ui/status-colors"
import { cn } from "@/lib/core/utils"
import {
  controlZoneSetupState,
  findControlZoneRange,
  generateNextRangeId,
  generateRangeIdBatch,
  isAttachableRange,
  matchScenarioBlueprint,
  type ExerciseScenarioSummary,
  type ExerciseSetupOptions,
} from "@/lib/exercise/options-helpers"
import type {
  ExerciseCell,
  ExerciseRecord,
  ExerciseRedOpsMode,
} from "@/lib/exercise/types"
import { ScenarioSamples } from "@/components/exercise/scenario-samples"
import { clearWizardDraft, markWizardAway, readWizardDraft, summarizeAddedScenario, useBlueprintEstimate, useWizardDraft } from "@/components/exercise/wizard-draft"
import { SELECT_CLASS } from "@/components/exercise/select-class"

const WIZARD_STEPS = [
  { id: 0, label: "Details" },
  { id: 1, label: "Blue teams" },
  { id: 2, label: "Users" },
  { id: 3, label: "Review" },
] as const

const STARTING_SCORE_PRESETS = [100, 200, 500, 1000] as const
const CHECK_INTERVAL_PRESETS = [
  { value: 30, label: "Every 30 seconds" },
  { value: 60, label: "Every minute" },
  { value: 120, label: "Every 2 minutes" },
  { value: 300, label: "Every 5 minutes" },
] as const

type RangeMode = "hotclone" | "new" | "existing"

interface DraftSlot {
  name: string
  rangeId: string
}

interface DraftMember {
  username: string
  cell: ExerciseCell
  slotIndex: number | null
}

interface WizardDraft {
  step: number
  name: string
  scenarioChoice: string
  description: string
  startingScore: number
  checkIntervalSeconds: number
  redOpsMode: ExerciseRedOpsMode
  controlRangeId: string
  rangeMode: RangeMode
  blueprintId: string
  hotcloneSourceId: string
  analystSeats?: number
  slots: DraftSlot[]
  members: DraftMember[]
}

export interface ExerciseWizardCreatedResult {
  exercise: ExerciseRecord
  jobId?: string
  slotResults?: Array<{
    slotId: string
    rangeId: string
    action: "provision" | "hotclone" | "sync_vms" | "none"
    ok: boolean
    syncedCount?: number
    hotcloneJobId?: string
    queued?: boolean
    error?: string
  }>
}

interface ExerciseSetupWizardProps {
  options: ExerciseSetupOptions
  onCreated: (result: ExerciseWizardCreatedResult) => Promise<void> | void
  onCancel?: () => void
  onRefreshOptions?: () => Promise<void> | void
}

const COMPACT_SELECT_CLASS =
  "flex h-8 w-full rounded-md border border-input bg-background px-2.5 py-1 text-sm ring-offset-background focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-50"

export function ExerciseSetupWizard({
  options,
  onCreated,
  onCancel,
  onRefreshOptions,
}: ExerciseSetupWizardProps) {
  const [saved] = useState(() => readWizardDraft<WizardDraft>())
  const [added, setAdded] = useState<ExerciseScenarioSummary[]>([])
  const approvedScenarios = useMemo(
    () => [...added.filter((a) => !options.scenarios.some((s) => s.id === a.id)), ...options.scenarios.filter((s) => s.status !== "archived")],
    [options.scenarios, added],
  )

  const initialScenarioChoice =
    saved.scenarioChoice && (saved.scenarioChoice.startsWith("__") || approvedScenarios.some((s) => s.id === saved.scenarioChoice))
      ? saved.scenarioChoice
      : (approvedScenarios[0]?.id ?? "__seed_default__")
  const initialScenarioMeta = approvedScenarios[0] ?? options.builtInDefaultScenario

  const [step, setStep] = useState(saved.step ?? 0)
  const [submitting, setSubmitting] = useState<"deploy" | "draft" | null>(null)
  const [refreshing, setRefreshing] = useState(false)
  const [submitError, setSubmitError] = useState<string | null>(null)

  // Step 1: Exercise Details & Scenario
  const [name, setName] = useState(() => saved.name ?? options.suggestedExerciseName)
  const [scenarioChoice, setScenarioChoice] = useState<string>(initialScenarioChoice)
  const [description, setDescription] = useState(() => saved.description ?? initialScenarioMeta.description)
  const [startingScore, setStartingScore] = useState<number>(() => saved.startingScore ?? initialScenarioMeta.startingScore)
  const [checkIntervalSeconds, setCheckIntervalSeconds] = useState<number>(
    () => saved.checkIntervalSeconds ?? initialScenarioMeta.checkIntervalSeconds,
  )
  const [redOpsMode, setRedOpsMode] = useState<ExerciseRedOpsMode>(saved.redOpsMode ?? "caldera")
  const [controlRangeId, setControlRangeId] = useState<string>(
    () => saved.controlRangeId ?? (options.controlZone.recommendedRangeId || ""),
  )
  const [deployingControlZone, setDeployingControlZone] = useState(false)
  const [startedControlRangeId, setStartedControlRangeId] = useState<string | null>(null)
  const [controlZoneMessage, setControlZoneMessage] = useState<{ tone: "success" | "error"; text: string } | null>(
    null,
  )

  // Step 2: Blue Team Ranges
  const availableExistingRanges = useMemo(
    () => options.existingRanges.filter((r) => isAttachableRange(r) && r.rangeId !== controlRangeId),
    [options.existingRanges, controlRangeId],
  )
  const hotcloneAvailable = options.hotclone.pluginReady && options.hotclone.sources.length > 0
  const [rangeMode, setRangeMode] = useState<RangeMode>(() => {
    if (saved.rangeMode && (saved.rangeMode !== "hotclone" || hotcloneAvailable)) return saved.rangeMode
    if (options.blueprints.length > 0 || availableExistingRanges.length === 0) return "new"
    return "existing"
  })
  const scenarioBlueprint = approvedScenarios.find((s) => s.id === scenarioChoice)?.blueprint
  const suggestedBlueprint = matchScenarioBlueprint(options.blueprints, scenarioBlueprint)
  const [blueprintId, setBlueprintId] = useState<string>(
    () => saved.blueprintId || suggestedBlueprint?.id || options.recommendedBlueprintId || options.blueprints[0]?.id || options.builtInDefaultScenario.blueprint,
  )
  const pickedBlueprint = useRef(false)
  // An exercise blueprint installed from this wizard replaces whatever was preselected without it.
  useEffect(() => {
    const recommended = options.blueprints.find((b) => b.id === options.recommendedBlueprintId)
    if (!recommended) return
    setBlueprintId((current) => {
      const selected = options.blueprints.find((b) => b.id === current)
      if (selected && (pickedBlueprint.current || selected.id === suggestedBlueprint?.id || selected.id === saved.blueprintId)) return current
      if (suggestedBlueprint) return suggestedBlueprint.id
      return selected && (selected.recommended || !recommended.recommended) ? current : recommended.id
    })
  }, [options.blueprints, options.recommendedBlueprintId, suggestedBlueprint, saved.blueprintId])
  const [seats, setSeats] = useState<{ count: number; extra: { ramGb: number; cpus: number } | null; for?: string }>({ count: saved.analystSeats ?? 1, extra: null })
  const [hotcloneSourceId, setHotcloneSourceId] = useState<string>(
    () => saved.hotcloneSourceId || options.hotclone.recommendedSourceId || options.hotclone.sources[0]?.id || "",
  )
  const [slots, setSlots] = useState<DraftSlot[]>(() => {
    if (saved.slots?.length && saved.rangeMode === rangeMode) return saved.slots
    const firstRangeId = generateNextRangeId(options.usedRangeIds, "EX", 1)
    return [{ name: "Blue Team 1", rangeId: firstRangeId }]
  })

  // Step 3: Cell Assignments
  const [members, setMembers] = useState<DraftMember[]>(saved.members ?? [])
  useWizardDraft({ step, name, scenarioChoice, description, startingScore, checkIntervalSeconds, redOpsMode, controlRangeId, rangeMode, blueprintId, hotcloneSourceId, analystSeats: seats.count, slots, members } satisfies WizardDraft)
  const objectiveScoring = approvedScenarios.find((s) => s.id === scenarioChoice)?.scoringModel === "objectives"
  const userName = (id: string) => options.users.find((u) => u.username.toLowerCase() === id.toLowerCase())?.displayName ?? id

  const activeScenarioPreview = useMemo(() => {
    if (scenarioChoice === "__seed_default__") {
      return {
        label: options.builtInDefaultScenario.name,
        description: options.builtInDefaultScenario.description,
        effectCount: options.builtInDefaultScenario.effectCount,
        injectCount: options.builtInDefaultScenario.injectCount,
        startingScore: options.builtInDefaultScenario.startingScore,
        checkIntervalSeconds: options.builtInDefaultScenario.checkIntervalSeconds,
      }
    }
    if (scenarioChoice === "__builtin__") {
      return {
        label: "Built-in catalog",
        description: "Standard Windows and OT attacks. No timed notifications.",
        effectCount: 5,
        injectCount: 0,
        startingScore: 100,
        checkIntervalSeconds: 60,
      }
    }
    const found = approvedScenarios.find((s) => s.id === scenarioChoice)
    if (!found) return null
    return {
      label: found.name,
      description: found.description,
      effectCount: found.effectCount,
      injectCount: found.injectCount,
      startingScore: found.startingScore,
      checkIntervalSeconds: found.checkIntervalSeconds,
    }
  }, [scenarioChoice, approvedScenarios, options.builtInDefaultScenario])

  function followScenario(found: ExerciseScenarioSummary) {
    setDescription(found.description)
    setStartingScore(found.startingScore)
    setCheckIntervalSeconds(found.checkIntervalSeconds)
    const match = matchScenarioBlueprint(options.blueprints, found.blueprint)
    if (match) {
      pickedBlueprint.current = false
      setBlueprintId(match.id)
      const source = options.hotclone.sources.find((s) => s.blueprintId === match.id)
      if (source) setHotcloneSourceId(source.id)
    }
  }

  function handleScenarioChange(nextChoice: string) {
    setScenarioChoice(nextChoice)
    if (nextChoice === "__seed_default__") {
      setDescription(options.builtInDefaultScenario.description)
      setStartingScore(options.builtInDefaultScenario.startingScore)
      setCheckIntervalSeconds(options.builtInDefaultScenario.checkIntervalSeconds)
    } else if (nextChoice === "__builtin__") {
      setDescription("Cyber defense exercise with built-in IT and OT attacks.")
      setStartingScore(100)
      setCheckIntervalSeconds(60)
    } else {
      const found = approvedScenarios.find((s) => s.id === nextChoice)
      if (found) followScenario(found)
    }
  }

  function handleModeChange(nextMode: RangeMode) {
    setRangeMode(nextMode)
    if (nextMode === "existing") {
      const picked = availableExistingRanges.slice(0, Math.max(1, Math.min(slots.length, availableExistingRanges.length)))
      setSlots(
        picked.map((r, idx) => ({
          name: slots[idx]?.name || `Blue Team ${idx + 1}`,
          rangeId: r.rangeId,
        })),
      )
    } else {
      const ids = generateRangeIdBatch(Math.max(1, slots.length), options.usedRangeIds, "EX")
      setSlots(
        ids.map((rid, idx) => ({
          name: slots[idx]?.name || `Blue Team ${idx + 1}`,
          rangeId: rid,
        })),
      )
    }
  }

  function setTeamCount(count: number) {
    const clamped =
      rangeMode === "existing"
        ? Math.max(1, Math.min(count, Math.max(1, availableExistingRanges.length)))
        : Math.max(1, Math.min(count, 6))

    setSlots((prev) => {
      if (clamped === prev.length) return prev
      if (clamped < prev.length) {
        setMembers((m) =>
          m.filter((entry) => entry.slotIndex == null || entry.slotIndex < clamped),
        )
        return prev.slice(0, clamped)
      }
      const next = [...prev]
      if (rangeMode !== "existing") {
        const used = new Set<string>([
          ...options.usedRangeIds.map((u) => u.toUpperCase()),
          ...next.map((s) => s.rangeId.trim().toUpperCase()),
        ])
        for (let i = prev.length; i < clamped; i++) {
          const rid = generateNextRangeId(used, "EX", i + 1)
          used.add(rid.toUpperCase())
          next.push({
            name: `Blue Team ${i + 1}`,
            rangeId: rid,
          })
        }
      } else {
        const pickedIds = new Set(next.map((s) => s.rangeId))
        for (let i = prev.length; i < clamped; i++) {
          const candidate = availableExistingRanges.find((r) => !pickedIds.has(r.rangeId))
          if (!candidate) break
          pickedIds.add(candidate.rangeId)
          next.push({
            name: `Blue Team ${i + 1}`,
            rangeId: candidate.rangeId,
          })
        }
      }
      return next
    })
  }

  function updateSlot(index: number, patch: Partial<DraftSlot>) {
    setSlots((prev) => prev.map((s, idx) => (idx === index ? { ...s, ...patch } : s)))
  }

  function regenerateSlotRangeId(index: number) {
    const used = new Set<string>([
      ...options.usedRangeIds.map((u) => u.toUpperCase()),
      ...slots.map((s) => s.rangeId.trim().toUpperCase()),
    ])
    const current = slots[index]?.rangeId || ""
    const numMatch = current.match(/(\d+)$/)
    const startFrom = numMatch ? Number(numMatch[1]) + 1 : index + 2
    const nextId = generateNextRangeId(used, "EX", startFrom)
    updateSlot(index, { rangeId: nextId })
  }

  function moveMember(username: string, target: CellBoardTarget) {
    setMembers((prev) => {
      const others = prev.filter((m) => m.username.toLowerCase() !== username.toLowerCase())
      if (!target) return others
      return [...others, { username, cell: target.cell, slotIndex: target.slotId === null ? null : Number(target.slotId) }]
    })
  }

  // Step validation
  const step0Error = useMemo(() => {
    if (!name.trim()) return "Enter an exercise name to continue."
    return null
  }, [name])

  const step1Error = useMemo(() => {
    if (slots.length === 0) return "Add at least one blue team."
    if (rangeMode === "new" && !blueprintId.trim()) {
      return "Choose a blueprint."
    }
    if (rangeMode === "hotclone" && !hotcloneSourceId.trim()) {
      return "Choose a Hot Clone source."
    }
    const seenNames = new Set<string>()
    const seenRanges = new Set<string>()
    const usedLookup = new Set(options.usedRangeIds.map((id) => id.toUpperCase()))
    for (const s of slots) {
      const n = s.name.trim()
      const rid = s.rangeId.trim()
      if (!n) return "Every team needs a name."
      if (!rid) return `Enter a range ID for ${n}.`
      if (seenNames.has(n.toLowerCase())) return `Two teams are named ${n}.`
      seenNames.add(n.toLowerCase())
      if (seenRanges.has(rid.toUpperCase())) return `Two teams use ${rid}.`
      seenRanges.add(rid.toUpperCase())
      if (rangeMode !== "existing" && usedLookup.has(rid.toUpperCase())) {
        return `${rid} already exists on Ludus. Use another range ID.`
      }
    }
    return null
  }, [slots, rangeMode, blueprintId, hotcloneSourceId, options.usedRangeIds])

  const canAdvanceFromStep = (s: number) => {
    if (s === 0) return !step0Error
    if (s === 1) return !step1Error
    return true
  }

  const selectedBlueprint = useBlueprintEstimate(options.blueprints.find((b) => b.id === blueprintId) ?? null)
  const selectedHotcloneSource = useMemo(
    () => options.hotclone.sources.find((s) => s.id === hotcloneSourceId) ?? null,
    [options.hotclone.sources, hotcloneSourceId],
  )
  const matchingHotcloneForBlueprint = useMemo(
    () =>
      hotcloneAvailable && blueprintId
        ? options.hotclone.sources.find((s) => s.kind === "blueprint" && s.blueprintId === blueprintId) ?? null
        : null,
    [hotcloneAvailable, blueprintId, options.hotclone.sources],
  )
  const slotCapacity = useMemo(() => {
    if (rangeMode === "existing") return null
    if (rangeMode === "hotclone" && selectedHotcloneSource) {
      return {
        ramGb: selectedHotcloneSource.ramMb / 1024,
        cpus: undefined as number | undefined,
        vmCount: selectedHotcloneSource.vmCount,
      }
    }
    if (rangeMode === "new" && selectedBlueprint?.ramGb != null) {
      const more = seats.extra ? seats.count - 1 : 0
      return {
        ramGb: selectedBlueprint.ramGb + more * (seats.extra?.ramGb ?? 0),
        cpus: selectedBlueprint.cpus != null ? selectedBlueprint.cpus + more * (seats.extra?.cpus ?? 0) : selectedBlueprint.cpus,
        vmCount: selectedBlueprint.vmCount != null ? selectedBlueprint.vmCount + more : selectedBlueprint.vmCount,
      }
    }
    return null
  }, [rangeMode, selectedHotcloneSource, selectedBlueprint, seats])

  const controlZoneState = controlZoneSetupState({
    detectedRanges: options.controlZone.detectedRanges,
    selectedRangeId: controlRangeId,
    startedRangeId: startedControlRangeId,
    deployRequestPending: deployingControlZone,
  })
  const selectedControlZone = findControlZoneRange(options.controlZone.detectedRanges, controlRangeId)

  // Shown on the last step. Everything that is fine stays out of the way.
  const warnings = [
    options.preflight.proxmoxServiceCredsReady
      ? null
      : (options.preflight.proxmoxServiceError ||
        "Consoles and automatic grading need a Proxmox API token. Set LUX_EXERCISE_PROXMOX_TOKEN in .env."),
    redOpsMode === "manual" || controlZoneState === "ready"
      ? null
      : controlZoneState === "deploying"
        ? "The Control Zone is still deploying. Team deploys that need Caldera wait and start by themselves when it is ready."
        : controlRangeId
          ? `Control Zone ${controlRangeId} is not ready (${selectedControlZone?.rangeState?.toLowerCase() ?? "not on Ludus"}). Team deploys that need Caldera wait for it.`
          : "No Control Zone is selected. Team deploys that need Caldera wait until you attach one.",
  ].filter((text): text is string => text !== null)

  async function handleDeployControlZone() {
    setDeployingControlZone(true)
    setControlZoneMessage(null)
    try {
      const res = await fetch("/api/exercise/control-zone", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          rangeId: options.controlZone.suggestedNewRangeId,
          blueprintId: options.controlZone.blueprintId || undefined,
        }),
      })
      const data = (await res.json().catch(() => ({}))) as { rangeId?: string; error?: string }
      if (!res.ok || !data.rangeId) {
        setControlZoneMessage({
          tone: "error",
          text: data.error || "Could not deploy the Control Zone.",
        })
        return
      }
      setControlRangeId(data.rangeId)
      setStartedControlRangeId(data.rangeId)
      setControlZoneMessage({
        tone: "success",
        text: `${data.rangeId} is deploying.`,
      })
      if (onRefreshOptions) await onRefreshOptions()
    } finally {
      setDeployingControlZone(false)
    }
  }

  async function handleSubmit(autoProvision: boolean) {
    if (step0Error || step1Error) {
      setSubmitError(step0Error || step1Error)
      return
    }
    setSubmitting(autoProvision ? "deploy" : "draft")
    setSubmitError(null)
    try {
      const res = await fetch("/api/exercise", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: name.trim(),
          description: description.trim(),
          redOpsMode,
          controlRangeId: redOpsMode === "caldera" ? controlRangeId.trim() || null : null,
          scenarioId:
            scenarioChoice !== "__seed_default__" && scenarioChoice !== "__builtin__"
              ? scenarioChoice
              : null,
          seedDefaultScenario: scenarioChoice === "__seed_default__",
          startingScore,
          checkIntervalSeconds,
          autoProvision,
          background: true,
          slots: slots.map((s) => ({
            name: s.name.trim(),
            rangeId: s.rangeId.trim(),
            blueprintId:
              rangeMode === "new"
                ? blueprintId
                : rangeMode === "hotclone"
                  ? selectedHotcloneSource?.blueprintId || undefined
                  : undefined,
            hotcloneSourceId: rangeMode === "hotclone" ? hotcloneSourceId : null,
            mode: rangeMode,
            ...(rangeMode === "new" && seats.extra && seats.for === blueprintId ? { analystSeats: seats.count } : {}),
          })),
          members: members.map((m) => ({
            username: m.username,
            cell: m.cell,
            slotIndex: m.slotIndex,
          })),
        }),
      })
      const data = (await res.json().catch(() => ({}))) as ExerciseWizardCreatedResult & {
        error?: string
      }
      if (!res.ok || !data.exercise) {
        setSubmitError(data.error || "Could not create the exercise.")
        return
      }
      clearWizardDraft()
      await onCreated(data)
    } finally {
      setSubmitting(null)
    }
  }

  async function handleRefresh() {
    if (!onRefreshOptions) return
    setRefreshing(true)
    try {
      await onRefreshOptions()
    } finally {
      setRefreshing(false)
    }
  }

  return (
    <Card className="border-border">
      <CardHeader className="space-y-4 border-b border-border pb-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <CardTitle className="text-base font-semibold">New exercise</CardTitle>
            <p className="mt-0.5 text-xs text-muted-foreground">Team ranges are deployed from the last step.</p>
          </div>
          <div className="flex items-center gap-2">
            {onRefreshOptions && (
              <Button type="button" size="sm" variant="ghost" disabled={refreshing} onClick={() => void handleRefresh()}>
                <RefreshCw className={cn(refreshing && "animate-spin")} /> Refresh from Ludus
              </Button>
            )}
            {onCancel && (
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => {
                  clearWizardDraft()
                  onCancel()
                }}
              >
                Cancel
              </Button>
            )}
          </div>
        </div>

        {/* Step Indicator */}
        <nav aria-label="Exercise setup steps" className="grid grid-cols-2 gap-2 sm:grid-cols-4">
          {WIZARD_STEPS.map((item) => {
            const isCurrent = step === item.id
            const isComplete = step > item.id
            const canJump = item.id <= step || (item.id === step + 1 && canAdvanceFromStep(step))
            return (
              <button
                key={item.id}
                type="button"
                disabled={!canJump}
                onClick={() => setStep(item.id)}
                className={cn(
                  "flex items-center gap-2 rounded-md border px-3 py-2 text-left text-xs transition-colors",
                  isCurrent
                    ? "border-primary bg-accent text-foreground font-medium"
                    : isComplete
                      ? "border-border bg-card text-foreground hover:bg-accent/50"
                      : "border-border bg-background/40 text-muted-foreground",
                  !canJump && "cursor-not-allowed opacity-60",
                )}
              >
                <span
                  className={cn(
                    "flex h-5 w-5 shrink-0 items-center justify-center rounded-full text-[11px] font-semibold",
                    isCurrent
                      ? "bg-primary text-primary-foreground"
                      : isComplete
                        ? "bg-status-success/20 text-status-success"
                        : "bg-muted text-muted-foreground",
                  )}
                >
                  {isComplete ? <Check className="h-3 w-3" /> : item.id + 1}
                </span>
                <span className="truncate">{item.label}</span>
              </button>
            )
          })}
        </nav>
      </CardHeader>

      <CardContent className="space-y-6 pt-6">
        {submitError && (
          <div className={cn("rounded-md border px-3 py-2 text-sm", statusSurface("error"), "text-foreground")}>
            {submitError}
          </div>
        )}

        {((step === 0 && redOpsMode === "caldera" && !options.controlZone.blueprintInstalled) ||
          (step === 1 && rangeMode === "new")) && (
          <ExercisePrerequisites
            blueprintId={blueprintId}
            controlZone={redOpsMode === "caldera"}
            hideWhenReady
            onChanged={() => void onRefreshOptions?.()}
          />
        )}

        {/* ── STEP 1: EXERCISE DETAILS & SCENARIO ─────────────────────────────── */}
        {step === 0 && (
          <div className="space-y-5">
            <div className="grid gap-4 md:grid-cols-2">
              <div className="space-y-2">
                <Label htmlFor="wiz-ex-name">Exercise name</Label>
                <Input
                  id="wiz-ex-name"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                />
                {step0Error && <p className="text-sm text-destructive">{step0Error}</p>}
              </div>

              <div className="space-y-2">
                <Label htmlFor="wiz-ex-scenario">Scenario</Label>
                <select
                  id="wiz-ex-scenario"
                  className={SELECT_CLASS}
                  value={scenarioChoice}
                  onChange={(e) => handleScenarioChange(e.target.value)}
                >
                  {approvedScenarios.map((sc) => (
                    <option key={sc.id} value={sc.id}>
                      {sc.name} (version {sc.version})
                    </option>
                  ))}
                  {!approvedScenarios.some((s) => s.slug === "it-ot-cyber-defense-exercise") && (
                    <option value="__seed_default__">
                      {options.builtInDefaultScenario.name}
                    </option>
                  )}
                  <option value="__builtin__">Built-in catalog</option>
                </select>
              </div>
            </div>

            {activeScenarioPreview && (
              <p className="text-xs text-muted-foreground">
                {activeScenarioPreview.description} {activeScenarioPreview.effectCount} attacks
                {activeScenarioPreview.injectCount > 0
                  ? ` and ${activeScenarioPreview.injectCount} timed notifications`
                  : ""}
                .
              </p>
            )}

            <ScenarioSamples
              allowImport
              hide={scenarioChoice === "__seed_default__" ? "starter" : undefined}
              onAdded={(scenario) => {
                const summary = summarizeAddedScenario(scenario)
                setAdded((cur) => [summary, ...cur])
                setScenarioChoice(summary.id)
                followScenario(summary)
                void onRefreshOptions?.()
              }}
            />

            <div className="grid gap-4 md:grid-cols-3">
              <div className="space-y-2">
                <Label htmlFor="wiz-starting-score">{objectiveScoring ? "Scoring" : "Starting score"}</Label>
                {objectiveScoring ? (
                  <Input id="wiz-starting-score" disabled value="Objectives, as a percentage" />
                ) : (
                <select
                  id="wiz-starting-score"
                  className={SELECT_CLASS}
                  value={String(startingScore)}
                  onChange={(e) => setStartingScore(Number(e.target.value))}
                >
                  {STARTING_SCORE_PRESETS.map((pts) => (
                    <option key={pts} value={pts}>
                      {pts} points
                    </option>
                  ))}
                  {!STARTING_SCORE_PRESETS.includes(startingScore as (typeof STARTING_SCORE_PRESETS)[number]) && (
                    <option value={startingScore}>{startingScore} points (from scenario)</option>
                  )}
                </select>
                )}
              </div>

              <div className="space-y-2">
                <Label htmlFor="wiz-check-interval">Automatic grading</Label>
                <select
                  id="wiz-check-interval"
                  className={SELECT_CLASS}
                  value={String(checkIntervalSeconds)}
                  onChange={(e) => setCheckIntervalSeconds(Number(e.target.value))}
                >
                  {CHECK_INTERVAL_PRESETS.map((p) => (
                    <option key={p.value} value={p.value}>
                      {p.label}
                    </option>
                  ))}
                  {!CHECK_INTERVAL_PRESETS.some((p) => p.value === checkIntervalSeconds) && (
                    <option value={checkIntervalSeconds}>Every {checkIntervalSeconds} seconds (from scenario)</option>
                  )}
                </select>
              </div>

              <div className="space-y-2">
                <Label htmlFor="wiz-description">Description</Label>
                <Input
                  id="wiz-description"
                  value={description}
                  onChange={(e) => setDescription(e.target.value)}
                />
              </div>
            </div>

            <div className="space-y-3 rounded-md border border-border p-4">
              <h3 className="text-sm font-semibold">How red cell attacks</h3>
              <div className="grid gap-3 md:grid-cols-2">
                {RED_OPS_MODES.map((option) => (
                  <button
                    key={option.id}
                    type="button"
                    aria-pressed={redOpsMode === option.id}
                    onClick={() => setRedOpsMode(option.id)}
                    className={cn(
                      "rounded-md border p-3 text-left transition-colors",
                      redOpsMode === option.id ? "border-primary bg-accent" : "border-border bg-card hover:bg-accent/40",
                    )}
                  >
                    <span className="text-sm font-medium">{option.title}</span>
                    <span className="mt-1 block text-xs text-muted-foreground">{option.detail}</span>
                  </button>
                ))}
              </div>

              {redOpsMode === "caldera" ? (
                <div
                  className={cn(
                    "space-y-3 rounded-md border p-3 text-xs",
                    controlZoneState === "required" ? statusSurface("warning") : "border-border bg-muted/20",
                  )}
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div>
                      <p className="text-sm font-medium text-foreground">
                        {controlZoneState === "ready"
                          ? `Caldera is ready in ${controlRangeId}`
                          : controlZoneState === "deploying"
                            ? `${controlRangeId || options.controlZone.suggestedNewRangeId} is deploying`
                            : controlRangeId
                              ? `${controlRangeId} is not ready`
                              : "No Control Zone selected"}
                      </p>
                      <p className="mt-0.5 text-muted-foreground">One Control Zone can serve several exercises. Deploying one starts right away.</p>
                    </div>
                    {options.controlZone.blueprintInstalled ? (
                      <Button
                        type="button"
                        size="sm"
                        variant={controlZoneState === "required" ? "default" : "outline"}
                        disabled={deployingControlZone}
                        onClick={() => void handleDeployControlZone()}
                      >
                        {deployingControlZone ? (
                          <Loader2 className="animate-spin" />
                        ) : (
                          <Rocket />
                        )}
                        Deploy {options.controlZone.suggestedNewRangeId}
                      </Button>
                    ) : (
                      <Link href="/blueprints" className="font-medium text-primary underline">
                        Install the training-control-zone blueprint
                      </Link>
                    )}
                  </div>

                  {(options.controlZone.detectedRanges.length > 0 || controlRangeId) && (
                    <div className="grid gap-2 sm:grid-cols-2 sm:items-end">
                      <div className="space-y-1">
                        <Label htmlFor="wiz-control-range" className="text-xs">
                          Control Zone range
                        </Label>
                        <select
                          id="wiz-control-range"
                          className={COMPACT_SELECT_CLASS}
                          value={controlRangeId}
                          onChange={(e) => setControlRangeId(e.target.value)}
                        >
                          <option value="">Choose later</option>
                          {controlRangeId &&
                            !options.controlZone.detectedRanges.some((r) => r.rangeId === controlRangeId) && (
                              <option value={controlRangeId}>{controlRangeId} (deploying)</option>
                            )}
                          {options.controlZone.detectedRanges.map((r) => (
                            <option key={r.rangeId} value={r.rangeId}>
                              {r.rangeId}, {r.name}
                            </option>
                          ))}
                        </select>
                      </div>
                    </div>
                  )}

                  {controlZoneMessage && (
                    <p
                      className={cn(
                        "text-xs font-medium",
                        statusText(controlZoneMessage.tone === "success" ? "success" : "error"),
                      )}
                    >
                      {controlZoneMessage.text}
                    </p>
                  )}
                </div>
              ) : null}
            </div>
          </div>
        )}

        {/* ── STEP 2: BLUE TEAM RANGES & SLOTS ────────────────────────────────── */}
        {step === 1 && (
          <div className="space-y-5">
            <div className="grid gap-3 md:grid-cols-3">
              <button
                type="button"
                disabled={!hotcloneAvailable}
                onClick={() => handleModeChange("hotclone")}
                className={cn(
                  "rounded-md border p-3.5 text-left transition-colors disabled:cursor-not-allowed disabled:opacity-55",
                  rangeMode === "hotclone"
                    ? "border-primary bg-accent"
                    : "border-border bg-card hover:bg-accent/40",
                )}
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="flex items-center gap-2 text-sm font-medium">
                    <Flame className="h-4 w-4 text-primary" />
                    Copy a Hot Clone
                  </span>
                </div>
                <p className="mt-1.5 text-xs text-muted-foreground">
                  {hotcloneAvailable
                    ? "The fastest way. Copies a range that is already built."
                    : options.hotclone.pluginReady
                      ? "No Hot Clone source is ready. Create one under Admin, Hot Clones."
                      : options.hotclone.pluginProblem || "Turn on Hot Clones under Admin to use this."}
                </p>
              </button>

              <button
                type="button"
                onClick={() => handleModeChange("new")}
                className={cn(
                  "rounded-md border p-3.5 text-left transition-colors",
                  rangeMode === "new"
                    ? "border-primary bg-accent"
                    : "border-border bg-card hover:bg-accent/40",
                )}
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="flex items-center gap-2 text-sm font-medium">
                    <Server className="h-4 w-4 text-primary" />
                    Build from a blueprint
                  </span>
                </div>
                <p className="mt-1.5 text-xs text-muted-foreground">
                  Each team gets its own new range. A full build takes a while.
                </p>
              </button>

              <button
                type="button"
                disabled={availableExistingRanges.length === 0}
                onClick={() => handleModeChange("existing")}
                className={cn(
                  "rounded-md border p-3.5 text-left transition-colors disabled:cursor-not-allowed disabled:opacity-55",
                  rangeMode === "existing"
                    ? "border-primary bg-accent"
                    : "border-border bg-card hover:bg-accent/40",
                )}
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="flex items-center gap-2 text-sm font-medium">
                    <Shield className="h-4 w-4 text-primary" />
                    Use ranges that exist
                  </span>
                </div>
                <p className="mt-1.5 text-xs text-muted-foreground">
                  {availableExistingRanges.length > 0
                    ? "Gives each team a range that is already on Ludus. Ranges regular users can access are left out."
                    : "No free range that only admins can access is on Ludus."}
                </p>
              </button>
            </div>

            <div className="grid gap-4 md:grid-cols-2">
              <div className="space-y-2">
                <Label>Number of teams</Label>
                <div className="flex flex-wrap gap-1.5">
                  {[1, 2, 3, 4, 5, 6].map((n) => {
                    const disabled = rangeMode === "existing" && n > availableExistingRanges.length
                    return (
                      <Button
                        key={n}
                        type="button"
                        size="sm"
                        variant={slots.length === n ? "default" : "outline"}
                        disabled={disabled}
                        onClick={() => setTeamCount(n)}
                      >
                        {n}
                      </Button>
                    )
                  })}
                </div>
              </div>

              {rangeMode === "hotclone" && (
                <div className="space-y-2">
                  <Label htmlFor="wiz-hotclone-source">Hot Clone source</Label>
                  <select
                    id="wiz-hotclone-source"
                    className={SELECT_CLASS}
                    value={hotcloneSourceId}
                    onChange={(e) => setHotcloneSourceId(e.target.value)}
                  >
                    {options.hotclone.sources.map((src) => (
                      <option key={src.id} value={src.id}>
                        {src.label} ({src.vmCount} VMs, {Math.round(src.ramMb / 1024)} GB RAM)
                      </option>
                    ))}
                  </select>
                  <CloneSourceNotice sourceId={hotcloneSourceId} />
                </div>
              )}

              {rangeMode === "new" && (
                <div className="space-y-2">
                  <Label htmlFor="wiz-blueprint">Blueprint</Label>
                  {options.blueprints.length > 0 ? (
                    <>
                      <select
                        id="wiz-blueprint"
                        className={SELECT_CLASS}
                        value={blueprintId}
                        onChange={(e) => {
                          pickedBlueprint.current = true
                          setBlueprintId(e.target.value)
                        }}
                      >
                        {options.blueprints.map((bp) => (
                          <option key={bp.id} value={bp.id}>
                            {bp.name}
                          </option>
                        ))}
                      </select>
                      {suggestedBlueprint && suggestedBlueprint.id !== blueprintId && (
                        <p className={cn("text-xs", statusText("warning"))}>
                          The scenario is written for {suggestedBlueprint.name}.{" "}
                          <button type="button" className="underline" onClick={() => setBlueprintId(suggestedBlueprint.id)}>
                            Use it
                          </button>
                        </p>
                      )}
                      {scenarioBlueprint && !suggestedBlueprint && options.blueprints.length > 0 && (
                        <p className={cn("text-xs", statusText("warning"))}>The scenario is written for {scenarioBlueprint}, which is not installed.</p>
                      )}
                      {matchingHotcloneForBlueprint && (
                        <p className="text-xs text-muted-foreground">
                          A Hot Clone of this blueprint is ready and much faster.{" "}
                          <button
                            type="button"
                            className="text-primary underline"
                            onClick={() => {
                              setHotcloneSourceId(matchingHotcloneForBlueprint.id)
                              handleModeChange("hotclone")
                            }}
                          >
                            Use it
                          </button>
                        </p>
                      )}
                    </>
                  ) : (
                    <div className={cn("rounded-md border px-3 py-2 text-xs", statusSurface("warning"), "text-foreground")}>
                      No blueprints on Ludus. Install one under{" "}
                      <Link href="/blueprints" className="underline">
                        Blueprints
                      </Link>{" "}
                      or{" "}
                      <Link href="/sources" className="underline">
                        Sources
                      </Link>
                      .
                    </div>
                  )}
                  <AnalystSeatsField blueprintId={blueprintId} value={seats.count} onChange={(count, extra) => setSeats({ count, extra, for: blueprintId })} />
                </div>
              )}
            </div>

            {/* Auto-populated Slot Table */}
            <div className="space-y-2">
              <Label>Teams</Label>
              <div className="rounded-md border border-border">
                <div className="hidden grid-cols-12 gap-3 border-b border-border bg-muted/30 px-3 py-2 text-xs font-medium text-muted-foreground sm:grid">
                  <div className="col-span-6">Name</div>
                  <div className="col-span-6">Range</div>
                </div>

                <div className="divide-y divide-border">
                  {slots.map((slot, idx) => (
                    <div key={idx} className="space-y-2.5 p-3">
                      <div className="grid gap-3 sm:grid-cols-12 sm:items-center">
                        <div className="sm:col-span-6">
                          <Input
                            aria-label={`Team ${idx + 1} name`}
                            className="h-8 text-sm"
                            value={slot.name}
                            onChange={(e) => updateSlot(idx, { name: e.target.value })}
                          />
                        </div>

                        <div className="sm:col-span-6">
                          {rangeMode !== "existing" ? (
                            <div className="flex items-center gap-1.5">
                              <Input
                                aria-label={`Team ${idx + 1} range ID`}
                                className="h-8 font-mono text-sm"
                                value={slot.rangeId}
                                onChange={(e) => updateSlot(idx, { rangeId: e.target.value.toUpperCase() })}
                              />
                              <Button
                                type="button"
                                size="sm"
                                variant="outline"
                                className="h-8 px-2"
                                title="Use the next free range ID"
                                aria-label={`Use the next free range ID for team ${idx + 1}`}
                                onClick={() => regenerateSlotRangeId(idx)}
                              >
                                <RefreshCw className="h-3.5 w-3.5" />
                              </Button>
                            </div>
                          ) : (
                            <select
                              aria-label={`Team ${idx + 1} existing range`}
                              className={COMPACT_SELECT_CLASS}
                              value={slot.rangeId}
                              onChange={(e) => updateSlot(idx, { rangeId: e.target.value })}
                            >
                              {availableExistingRanges.map((r) => {
                                const usedByOther = slots.some(
                                  (other, otherIdx) => otherIdx !== idx && other.rangeId === r.rangeId,
                                )
                                return (
                                  <option key={r.rangeId} value={r.rangeId} disabled={usedByOther}>
                                    {r.rangeId}, {r.name} ({r.vmCount} VMs)
                                  </option>
                                )
                              })}
                            </select>
                          )}
                        </div>

                      </div>
                    </div>
                  ))}
                </div>
              </div>

              {step1Error && <p className="text-sm text-destructive">{step1Error}</p>}
            </div>

            {slotCapacity ? (
              <HostCapacityBanner
                requiredRamGb={slotCapacity.ramGb}
                requiredCpus={slotCapacity.cpus}
                vmCount={slotCapacity.vmCount}
                multiplier={slots.length}
                label={`${slots.length} range${slots.length === 1 ? "" : "s"}`}
              />
            ) : null}
          </div>
        )}

        {step === 2 && (
          <div className="space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
              <p>Drag each user to a cell. You can also do this later.</p>
              <Link
                href="/users"
                className="text-primary underline"
                title="This form is kept while you are away."
                onClick={markWizardAway}
              >
                Create a user
              </Link>
            </div>
            <CellBoard
              users={options.users}
              members={members.map((m) => ({ ...m, slotId: m.slotIndex === null ? null : String(m.slotIndex) }))}
              teams={slots.map((slot, idx) => ({ id: String(idx), name: slot.name }))}
              onMove={moveMember}
            />
          </div>
        )}

        {/* ── STEP 4: REVIEW, PRE-FLIGHT & LAUNCH ─────────────────────────────── */}
        {step === 3 && (
          <div className="space-y-5">
            <div className="grid gap-4 md:grid-cols-2">
              <div className="space-y-2 rounded-md border border-border p-4 text-sm">
                <h3 className="text-sm font-semibold">Exercise</h3>
                <dl className="space-y-1.5 text-sm">
                  <div className="flex justify-between gap-2">
                    <dt className="text-muted-foreground">Name</dt>
                    <dd className="font-medium">{name}</dd>
                  </div>
                  <div className="flex justify-between gap-2">
                    <dt className="text-muted-foreground">Scenario</dt>
                    <dd className="font-medium text-right">{activeScenarioPreview?.label || "Default"}</dd>
                  </div>
                  <div className="flex justify-between gap-2">
                    <dt className="text-muted-foreground">Red cell</dt>
                    <dd className="font-medium text-right">
                      {redOpsMode === "manual"
                        ? "Hands-on only"
                        : controlRangeId
                          ? `Caldera (${controlRangeId})`
                          : "Caldera, no Control Zone yet"}
                    </dd>
                  </div>
                  <div className="flex justify-between gap-2">
                    <dt className="text-muted-foreground">Scoring</dt>
                    <dd className="text-right">
                      {objectiveScoring ? "Objectives" : `${startingScore} points`}, graded every {checkIntervalSeconds} seconds
                    </dd>
                  </div>
                  {rangeMode === "new" && (
                    <div className="flex justify-between gap-2">
                      <dt className="text-muted-foreground">Blueprint</dt>
                      <dd className="truncate font-mono text-xs" title={blueprintId}>
                        {selectedBlueprint?.name || blueprintId}
                        {seats.extra && seats.count > 1 ? ` · ${seats.count} analyst seats` : ""}
                      </dd>
                    </div>
                  )}
                  {rangeMode === "hotclone" && (
                    <div className="flex justify-between gap-2">
                      <dt className="text-muted-foreground">Hot Clone source</dt>
                      <dd className="truncate font-mono text-xs" title={hotcloneSourceId}>
                        {selectedHotcloneSource?.label || hotcloneSourceId}
                      </dd>
                    </div>
                  )}
                </dl>
                {rangeMode === "hotclone" && <CloneSourceNotice sourceId={hotcloneSourceId} />}
              </div>

              <div className="space-y-2 rounded-md border border-border p-4 text-sm">
                <h3 className="text-sm font-semibold">Teams and users</h3>
                <dl className="space-y-1.5">
                  {[
                    ...slots.map((slot, idx) => ({
                      label: `${slot.name} (${slot.rangeId})`,
                      people: members.filter((m) => m.cell === "blue" && m.slotIndex === idx),
                    })),
                    ...(["red", "white", "control"] as const).map((cell) => ({
                      label: CELL_LABEL[cell],
                      people: members.filter((m) => m.cell === cell),
                    })),
                  ].map((row) => (
                    <div key={row.label} className="flex justify-between gap-2">
                      <dt className="text-muted-foreground">{row.label}</dt>
                      <dd className="text-right">{row.people.map((m) => userName(m.username)).join(", ") || "Nobody yet"}</dd>
                    </div>
                  ))}
                </dl>
              </div>
            </div>

            {warnings.length > 0 && (
              <ul className={cn("space-y-2 rounded-md border p-3 text-sm", statusSurface("warning"), "text-foreground")}>
                {warnings.map((warning) => (
                  <li key={warning} className="flex items-start gap-2">
                    <AlertTriangle aria-hidden className={cn("mt-0.5 h-4 w-4 shrink-0", statusText("warning"))} />
                    {warning}
                  </li>
                ))}
              </ul>
            )}

            {slotCapacity ? (
              <HostCapacityBanner
                requiredRamGb={slotCapacity.ramGb}
                requiredCpus={slotCapacity.cpus}
                vmCount={slotCapacity.vmCount}
                multiplier={slots.length}
                label={`${slots.length} range${slots.length === 1 ? "" : "s"}`}
              />
            ) : null}
          </div>
        )}

        {/* ── WIZARD FOOTER NAVIGATION ────────────────────────────────────────── */}
        <div className="flex flex-wrap items-center justify-between gap-3 border-t border-border pt-4">
          <div>
            {step > 0 && (
              <Button
                type="button"
                variant="outline"
                disabled={submitting !== null}
                onClick={() => setStep((s) => Math.max(0, s - 1))}
              >
                <ChevronLeft />
                Back
              </Button>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {step < WIZARD_STEPS.length - 1 ? (
              <Button
                key="wizard-continue"
                type="button"
                disabled={!canAdvanceFromStep(step)}
                onClick={() => setStep((s) => Math.min(WIZARD_STEPS.length - 1, s + 1))}
              >
                Continue
                <ChevronRight />
              </Button>
            ) : (
              <>
                <Button
                  key="wizard-create-draft"
                  type="button"
                  variant="outline"
                  disabled={submitting !== null}
                  onClick={() => void handleSubmit(false)}
                >
                  {submitting === "draft" && <Loader2 className="animate-spin" />}
                  {rangeMode === "existing" ? "Create only" : "Create without deploying"}
                </Button>
                <Button
                  key="wizard-create-deploy"
                  type="button"
                  disabled={submitting !== null}
                  onClick={() => void handleSubmit(true)}
                >
                  {submitting === "deploy" && <Loader2 className="animate-spin" />}
                  {rangeMode === "existing" ? "Create and find VMs" : "Create and deploy"}
                </Button>
              </>
            )}
          </div>
        </div>
      </CardContent>
    </Card>
  )
}
