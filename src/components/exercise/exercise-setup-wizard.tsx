"use client"

import { useMemo, useState } from "react"
import Link from "next/link"
import {
  Check,
  ChevronLeft,
  ChevronRight,
  ClipboardCheck,
  Flame,
  Loader2,
  RefreshCw,
  Rocket,
  Server,
  Shield,
  Users,
  CheckCircle2,
  AlertTriangle,
  Plus,
  X,
} from "lucide-react"
import { HostCapacityBanner } from "@/components/host-resources/host-capacity-banner"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import { Button } from "@/components/ui/button"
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
  type ExerciseSetupOptions,
} from "@/lib/exercise/options-helpers"
import type {
  ExerciseCalderaTransport,
  ExerciseCell,
  ExerciseRecord,
  ExerciseRedOpsMode,
} from "@/lib/exercise/types"

const WIZARD_STEPS = [
  { id: 0, label: "Exercise Details" },
  { id: 1, label: "Blue Team Ranges" },
  { id: 2, label: "Assign Cells" },
  { id: 3, label: "Review & Launch" },
] as const

const STARTING_SCORE_PRESETS = [100, 200, 500, 1000] as const
const CHECK_INTERVAL_PRESETS = [
  { value: 30, label: "Every 30 seconds" },
  { value: 60, label: "Every 60 seconds (Recommended)" },
  { value: 120, label: "Every 2 minutes" },
  { value: 300, label: "Every 5 minutes" },
] as const

type RangeMode = "hotclone" | "new" | "existing"

interface DraftSlot {
  name: string
  rangeId: string
  calderaTransport: ExerciseCalderaTransport
  calderaUrl: string
  calderaApiKey: string
}

interface DraftMember {
  username: string
  cell: ExerciseCell
  slotIndex: number | null
}

export interface ExerciseWizardCreatedResult {
  exercise: ExerciseRecord
  slotResults?: Array<{
    slotId: string
    rangeId: string
    action: "provision" | "hotclone" | "sync_vms" | "none"
    ok: boolean
    syncedCount?: number
    hotcloneJobId?: string
    error?: string
  }>
}

interface ExerciseSetupWizardProps {
  options: ExerciseSetupOptions
  onCreated: (result: ExerciseWizardCreatedResult) => Promise<void> | void
  onCancel?: () => void
  onRefreshOptions?: () => Promise<void> | void
}

const SELECT_CLASS =
  "flex h-10 w-full rounded-md border border-input bg-background px-3 py-2 text-sm ring-offset-background focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-50"

const COMPACT_SELECT_CLASS =
  "flex h-8 w-full rounded-md border border-input bg-background px-2.5 py-1 text-sm ring-offset-background focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-50"

export function ExerciseSetupWizard({
  options,
  onCreated,
  onCancel,
  onRefreshOptions,
}: ExerciseSetupWizardProps) {
  const approvedScenarios = useMemo(
    () => options.scenarios.filter((s) => s.status !== "archived"),
    [options.scenarios],
  )
  const availableExistingRanges = useMemo(
    () => options.existingRanges.filter((r) => !r.alreadyAttached),
    [options.existingRanges],
  )

  const initialScenarioChoice = approvedScenarios[0]?.id ?? "__seed_default__"
  const initialScenarioMeta = approvedScenarios[0] ?? options.builtInDefaultScenario

  const [step, setStep] = useState(0)
  const [submitting, setSubmitting] = useState<"deploy" | "draft" | null>(null)
  const [refreshing, setRefreshing] = useState(false)
  const [submitError, setSubmitError] = useState<string | null>(null)

  // Step 1: Exercise Details & Scenario
  const [name, setName] = useState(() => options.suggestedExerciseName)
  const [scenarioChoice, setScenarioChoice] = useState<string>(initialScenarioChoice)
  const [description, setDescription] = useState(() => initialScenarioMeta.description)
  const [startingScore, setStartingScore] = useState<number>(() => initialScenarioMeta.startingScore)
  const [checkIntervalSeconds, setCheckIntervalSeconds] = useState<number>(
    () => initialScenarioMeta.checkIntervalSeconds,
  )
  const [redOpsMode, setRedOpsMode] = useState<ExerciseRedOpsMode>("caldera")
  const [controlRangeId, setControlRangeId] = useState<string>(
    () => options.controlZone.recommendedRangeId || "",
  )
  const [deployingControlZone, setDeployingControlZone] = useState(false)
  const [startedControlRangeId, setStartedControlRangeId] = useState<string | null>(null)
  const [controlZoneMessage, setControlZoneMessage] = useState<{ tone: "success" | "error"; text: string } | null>(
    null,
  )

  // Step 2: Blue Team Ranges
  const hotcloneAvailable = options.hotclone.pluginReady && options.hotclone.sources.length > 0
  const hotcloneHasRecommended = hotcloneAvailable && options.hotclone.sources.some((s) => s.recommended)
  const [rangeMode, setRangeMode] = useState<RangeMode>(() => {
    if (hotcloneHasRecommended) return "hotclone"
    if (options.blueprints.length > 0 || availableExistingRanges.length === 0) return "new"
    return "existing"
  })
  const [blueprintId, setBlueprintId] = useState<string>(
    () => options.recommendedBlueprintId || options.blueprints[0]?.id || options.builtInDefaultScenario.blueprint,
  )
  const [hotcloneSourceId, setHotcloneSourceId] = useState<string>(
    () => options.hotclone.recommendedSourceId || options.hotclone.sources[0]?.id || "",
  )
  const [slots, setSlots] = useState<DraftSlot[]>(() => {
    const firstRangeId = generateNextRangeId(options.usedRangeIds, "EX", 1)
    return [
      {
        name: "Blue Team 1",
        rangeId: firstRangeId,
        calderaTransport: "guest_agent",
        calderaUrl: "",
        calderaApiKey: "",
      },
    ]
  })
  const [showAdvancedCaldera, setShowAdvancedCaldera] = useState(false)

  // Step 3: Cell Assignments
  const [members, setMembers] = useState<DraftMember[]>([])
  const [pickerSelection, setPickerSelection] = useState<Record<string, string>>({})

  const activeScenarioPreview = useMemo(() => {
    if (scenarioChoice === "__seed_default__") {
      return {
        label: options.builtInDefaultScenario.name,
        description: options.builtInDefaultScenario.description,
        effectCount: options.builtInDefaultScenario.effectCount,
        injectCount: options.builtInDefaultScenario.injectCount,
        startingScore: options.builtInDefaultScenario.startingScore,
        checkIntervalSeconds: options.builtInDefaultScenario.checkIntervalSeconds,
        sourceNote: "Auto-seeds and approves the built-in IT + OT scenario on creation.",
      }
    }
    if (scenarioChoice === "__builtin__") {
      return {
        label: "Built-in default effect catalog",
        description: "Standard Windows + OT red effects with QEMU guest-agent checks and no pre-scheduled injects.",
        effectCount: 5,
        injectCount: 0,
        startingScore: 100,
        checkIntervalSeconds: 60,
        sourceNote: "Uses the default 5-effect catalog; add custom injects after creation.",
      }
    }
    const found = approvedScenarios.find((s) => s.id === scenarioChoice)
    if (!found) return null
    return {
      label: `${found.name} (v${found.version})`,
      description: found.description,
      effectCount: found.effectCount,
      injectCount: found.injectCount,
      startingScore: found.startingScore,
      checkIntervalSeconds: found.checkIntervalSeconds,
      sourceNote: `Approved scenario version ${found.version}.`,
    }
  }, [scenarioChoice, approvedScenarios, options.builtInDefaultScenario])

  function handleScenarioChange(nextChoice: string) {
    setScenarioChoice(nextChoice)
    if (nextChoice === "__seed_default__") {
      setDescription(options.builtInDefaultScenario.description)
      setStartingScore(options.builtInDefaultScenario.startingScore)
      setCheckIntervalSeconds(options.builtInDefaultScenario.checkIntervalSeconds)
    } else if (nextChoice === "__builtin__") {
      setDescription("Cyber defense exercise with built-in IT and OT red effects.")
      setStartingScore(100)
      setCheckIntervalSeconds(60)
    } else {
      const found = approvedScenarios.find((s) => s.id === nextChoice)
      if (found) {
        setDescription(found.description)
        setStartingScore(found.startingScore)
        setCheckIntervalSeconds(found.checkIntervalSeconds)
      }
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
          calderaTransport: slots[idx]?.calderaTransport || "guest_agent",
          calderaUrl: "",
          calderaApiKey: "",
        })),
      )
    } else {
      const ids = generateRangeIdBatch(Math.max(1, slots.length), options.usedRangeIds, "EX")
      setSlots(
        ids.map((rid, idx) => ({
          name: slots[idx]?.name || `Blue Team ${idx + 1}`,
          rangeId: rid,
          calderaTransport: slots[idx]?.calderaTransport || "guest_agent",
          calderaUrl: "",
          calderaApiKey: "",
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
            calderaTransport: "guest_agent",
            calderaUrl: "",
            calderaApiKey: "",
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
            calderaTransport: "guest_agent",
            calderaUrl: "",
            calderaApiKey: "",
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

  const assignedUsernames = useMemo(
    () => new Set(members.map((m) => m.username.toLowerCase())),
    [members],
  )
  const unassignedUsers = useMemo(
    () => options.users.filter((u) => !assignedUsernames.has(u.username.toLowerCase())),
    [options.users, assignedUsernames],
  )

  function addCellMember(pickerKey: string, cell: ExerciseCell, slotIndex: number | null) {
    const selected = pickerSelection[pickerKey] || unassignedUsers[0]?.username || ""
    if (!selected) return
    setMembers((prev) => {
      if (prev.some((m) => m.username.toLowerCase() === selected.toLowerCase())) return prev
      return [...prev, { username: selected, cell, slotIndex }]
    })
    setPickerSelection((prev) => ({ ...prev, [pickerKey]: "" }))
  }

  function removeCellMember(username: string) {
    setMembers((prev) => prev.filter((m) => m.username !== username))
  }

  // Step validation
  const step0Error = useMemo(() => {
    if (!name.trim()) return "Enter an exercise name to continue."
    return null
  }, [name])

  const step1Error = useMemo(() => {
    if (slots.length === 0) return "Configure at least one blue-team range slot."
    if (rangeMode === "new" && !blueprintId.trim()) {
      return "Select a Ludus blueprint for the new blue-team ranges."
    }
    if (rangeMode === "hotclone" && !hotcloneSourceId.trim()) {
      return "Select a ready Hot Clone source."
    }
    const seenNames = new Set<string>()
    const seenRanges = new Set<string>()
    const usedLookup = new Set(options.usedRangeIds.map((id) => id.toUpperCase()))
    for (const s of slots) {
      const n = s.name.trim()
      const rid = s.rangeId.trim()
      if (!n) return "Every blue team needs a team name."
      if (!rid) return `Select or generate a Range ID for ${n}.`
      if (seenNames.has(n.toLowerCase())) return `Duplicate team name "${n}".`
      seenNames.add(n.toLowerCase())
      if (seenRanges.has(rid.toUpperCase())) return `Range "${rid}" is selected for more than one team.`
      seenRanges.add(rid.toUpperCase())
      if (rangeMode !== "existing" && usedLookup.has(rid.toUpperCase())) {
        return `Range ID "${rid}" already exists on Ludus. Click Regenerate to pick a free ID.`
      }
    }
    return null
  }, [slots, rangeMode, blueprintId, hotcloneSourceId, options.usedRangeIds])

  const canAdvanceFromStep = (s: number) => {
    if (s === 0) return !step0Error
    if (s === 1) return !step1Error
    return true
  }

  const selectedBlueprint = useMemo(
    () => options.blueprints.find((b) => b.id === blueprintId) ?? null,
    [options.blueprints, blueprintId],
  )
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
      return {
        ramGb: selectedBlueprint.ramGb,
        cpus: selectedBlueprint.cpus,
        vmCount: selectedBlueprint.vmCount,
      }
    }
    return null
  }, [rangeMode, selectedHotcloneSource, selectedBlueprint])

  const controlZoneState = controlZoneSetupState({
    detectedRanges: options.controlZone.detectedRanges,
    selectedRangeId: controlRangeId,
    startedRangeId: startedControlRangeId,
    deployRequestPending: deployingControlZone,
  })
  const selectedControlZone = findControlZoneRange(options.controlZone.detectedRanges, controlRangeId)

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
          text: data.error || "Could not start Control Zone deployment.",
        })
        return
      }
      setControlRangeId(data.rangeId)
      setStartedControlRangeId(data.rangeId)
      setControlZoneMessage({
        tone: "success",
        text: `Control Zone ${data.rangeId} deploy started on Ludus and selected for this exercise.`,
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
            calderaTransport: s.calderaTransport,
            calderaUrl: redOpsMode === "manual" ? null : s.calderaUrl.trim() || null,
            calderaApiKey: redOpsMode === "manual" ? null : s.calderaApiKey.trim() || null,
            mode: rangeMode,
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
            <CardTitle className="text-base font-semibold">New Exercise Setup</CardTitle>
            <p className="mt-0.5 text-xs text-muted-foreground">
              Follow the four steps below to configure details, blue-team ranges, and cell rosters. Nothing is deployed until the final step.
            </p>
          </div>
          <div className="flex items-center gap-2">
            {onRefreshOptions && (
              <Button type="button" size="sm" variant="ghost" disabled={refreshing} onClick={() => void handleRefresh()}>
                <RefreshCw className={cn("mr-1.5 h-3.5 w-3.5", refreshing && "animate-spin")} />
                Refresh Ludus data
              </Button>
            )}
            {onCancel && (
              <Button type="button" size="sm" variant="outline" onClick={onCancel}>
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
          <div className={cn("rounded-md border px-3 py-2 text-sm text-foreground", statusSurface("error"))}>
            {submitError}
          </div>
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
                <Label htmlFor="wiz-ex-scenario">Scenario &amp; effect catalog</Label>
                <select
                  id="wiz-ex-scenario"
                  className={SELECT_CLASS}
                  value={scenarioChoice}
                  onChange={(e) => handleScenarioChange(e.target.value)}
                >
                  {approvedScenarios.map((sc) => (
                    <option key={sc.id} value={sc.id}>
                      {sc.name} (v{sc.version} · {sc.effectCount} effects, {sc.injectCount} injects)
                    </option>
                  ))}
                  {!approvedScenarios.some((s) => s.slug === "it-ot-cyber-defense-exercise") && (
                    <option value="__seed_default__">
                      {options.builtInDefaultScenario.name} (Recommended — {options.builtInDefaultScenario.effectCount} effects, {options.builtInDefaultScenario.injectCount} injects)
                    </option>
                  )}
                  <option value="__builtin__">Built-in default effect catalog (5 effects, manual injects)</option>
                </select>
              </div>
            </div>

            {activeScenarioPreview && (
              <div className="rounded-md border border-border bg-muted/30 p-3.5 text-sm">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="font-medium">{activeScenarioPreview.label}</span>
                  <div className="flex flex-wrap items-center gap-1.5">
                    <Badge variant="outline">{activeScenarioPreview.effectCount} red effects</Badge>
                    <Badge variant="outline">{activeScenarioPreview.injectCount} timed injects</Badge>
                    <Badge className={statusBadge("info")}>QEMU out-of-band checks</Badge>
                  </div>
                </div>
                {activeScenarioPreview.description && (
                  <p className="mt-1 text-xs text-muted-foreground">{activeScenarioPreview.description}</p>
                )}
                <p className="mt-1.5 text-xs text-muted-foreground">{activeScenarioPreview.sourceNote}</p>
              </div>
            )}

            <div className="grid gap-4 md:grid-cols-3">
              <div className="space-y-2">
                <Label htmlFor="wiz-starting-score">Starting blue-team score</Label>
                <select
                  id="wiz-starting-score"
                  className={SELECT_CLASS}
                  value={String(startingScore)}
                  onChange={(e) => setStartingScore(Number(e.target.value))}
                >
                  {STARTING_SCORE_PRESETS.map((pts) => (
                    <option key={pts} value={pts}>
                      {pts} points{pts === 100 ? " (Standard)" : ""}
                    </option>
                  ))}
                  {!STARTING_SCORE_PRESETS.includes(startingScore as (typeof STARTING_SCORE_PRESETS)[number]) && (
                    <option value={startingScore}>{startingScore} points (from scenario)</option>
                  )}
                </select>
              </div>

              <div className="space-y-2">
                <Label htmlFor="wiz-check-interval">Out-of-band grading sweep</Label>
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
                <Label htmlFor="wiz-description">Mission summary</Label>
                <Input
                  id="wiz-description"
                  value={description}
                  onChange={(e) => setDescription(e.target.value)}
                />
              </div>
            </div>

            {/* Red Operations Mode + Control Zone Prerequisite */}
            <div className="space-y-3 rounded-md border border-border p-4">
              <div>
                <h3 className="text-sm font-semibold">Red Cell operations mode</h3>
                <p className="text-xs text-muted-foreground">
                  Choose whether Red Cell dispatches automated adversary actions through a dedicated Caldera Control Zone or runs human-led operations outside LUX with White Cell approval tracking.
                </p>
              </div>
              <div className="grid gap-3 md:grid-cols-2">
                <button
                  type="button"
                  onClick={() => setRedOpsMode("caldera")}
                  className={cn(
                    "rounded-md border p-3 text-left transition-colors",
                    redOpsMode === "caldera"
                      ? "border-primary bg-accent"
                      : "border-border bg-card hover:bg-accent/40",
                  )}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="flex items-center gap-2 text-sm font-medium">
                      <Server className="h-4 w-4 text-primary" />
                      Caldera Automated
                    </span>
                    <Badge
                      className={statusBadge(
                        controlZoneState === "ready" ? "success" : controlZoneState === "deploying" ? "info" : "warning",
                      )}
                    >
                      {controlZoneState === "ready"
                        ? "Control Zone ready"
                        : controlZoneState === "deploying"
                          ? "Control Zone deploying"
                          : "Requires Control Zone"}
                    </Badge>
                  </div>
                  <p className="mt-1 text-xs text-muted-foreground">
                    Uses a dedicated out-of-scope <code className="font-mono">training-control-zone</code> range hosting Caldera with two-stage White Cell approval and Sandcat execution.
                  </p>
                </button>

                <button
                  type="button"
                  onClick={() => setRedOpsMode("manual")}
                  className={cn(
                    "rounded-md border p-3 text-left transition-colors",
                    redOpsMode === "manual"
                      ? "border-primary bg-accent"
                      : "border-border bg-card hover:bg-accent/40",
                  )}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="flex items-center gap-2 text-sm font-medium">
                      <ClipboardCheck className="h-4 w-4 text-primary" />
                      Human-Led / Manual Red Cell
                    </span>
                    <Badge className={statusBadge("success")}>No Control Zone needed</Badge>
                  </div>
                  <p className="mt-1 text-xs text-muted-foreground">
                    Red Cell operates independently outside LUX; LUX provides White Cell deconfliction approvals, timestamped execution logging, QEMU grading checks, and AARs.
                  </p>
                </button>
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
                      <p className="font-medium text-foreground">
                        {options.controlZone.detectedRanges.length > 0 || controlRangeId
                          ? "Shared Control Zone (Caldera prerequisite)"
                          : "Prerequisite: no Control Zone range detected on Ludus"}
                      </p>
                      <p className="mt-0.5 text-muted-foreground">
                        {options.controlZone.detectedRanges.length > 0
                          ? "Caldera runs in an isolated Control Zone outside Blue Team subnets so defender recon never discovers it."
                          : "Deploy a dedicated training-control-zone range once and share it across all Caldera-backed exercises."}
                      </p>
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
                          <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />
                        ) : (
                          <Rocket className="mr-1.5 h-3.5 w-3.5" />
                        )}
                        Deploy Control Zone ({options.controlZone.suggestedNewRangeId})
                      </Button>
                    ) : (
                      <Link href="/blueprints" className="font-medium text-primary underline">
                        Install training-control-zone blueprint
                      </Link>
                    )}
                  </div>

                  {(options.controlZone.detectedRanges.length > 0 || controlRangeId) && (
                    <div className="grid gap-2 sm:grid-cols-2 sm:items-end">
                      <div className="space-y-1">
                        <Label htmlFor="wiz-control-range" className="text-xs">
                          Attached Control Zone range
                        </Label>
                        <select
                          id="wiz-control-range"
                          className={COMPACT_SELECT_CLASS}
                          value={controlRangeId}
                          onChange={(e) => setControlRangeId(e.target.value)}
                        >
                          <option value="">Attach later in Slots &amp; Cells</option>
                          {controlRangeId &&
                            !options.controlZone.detectedRanges.some((r) => r.rangeId === controlRangeId) && (
                              <option value={controlRangeId}>{controlRangeId} (deploying)</option>
                            )}
                          {options.controlZone.detectedRanges.map((r) => (
                            <option key={r.rangeId} value={r.rangeId}>
                              {r.rangeId} — {r.name} ({r.rangeState}
                              {r.calderaUrl ? ` · ${r.calderaUrl}` : ""})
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
              ) : (
                <div className={cn("rounded-md border px-3 py-2 text-xs text-foreground", statusSurface("info"))}>
                  Control Zone is not required for Human-Led / Manual Red Cell mode. Red Cell can submit objectives for White Cell approval and log execution timestamps directly in LUX.
                </div>
              )}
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
                    Deploy from Hot Clone
                  </span>
                  <Badge className={statusBadge(hotcloneAvailable ? "success" : "neutral")}>
                    {hotcloneAvailable ? `${options.hotclone.sources.length} ready` : "Not ready"}
                  </Badge>
                </div>
                <p className="mt-1.5 text-xs text-muted-foreground">
                  {hotcloneAvailable
                    ? "Instant clone from a warm Hot Clone source instead of waiting for full Ansible builds."
                    : options.hotclone.pluginReady
                      ? "No ready Hot Clone sources yet. Create one under Admin → Hot Clones."
                      : options.hotclone.pluginProblem || "Enable Hot Clone under Admin → Hot Clones for instant deploys."}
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
                    Deploy from Blueprint
                  </span>
                  {!hotcloneHasRecommended && (
                    <Badge className={statusBadge("success")}>Recommended</Badge>
                  )}
                </div>
                <p className="mt-1.5 text-xs text-muted-foreground">
                  Creates one isolated Ludus range per blue team from an installed blueprint using service credentials.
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
                    Attach Existing Range
                  </span>
                  <Badge variant="outline">{availableExistingRanges.length} available</Badge>
                </div>
                <p className="mt-1.5 text-xs text-muted-foreground">
                  {availableExistingRanges.length > 0
                    ? "Bind already-created ranges (excluding Hot Clone sources) and sync their VMs automatically."
                    : "No unassigned non-Hot-Clone Ludus ranges are available right now."}
                </p>
              </button>
            </div>

            {!hotcloneAvailable && (
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-muted/20 px-3 py-2 text-xs text-muted-foreground">
                <span>
                  Want instant blue-team deploys? Configure a warm source in{" "}
                  <Link href="/admin/hotclones" className="text-primary underline">
                    Admin → Hot Clones
                  </Link>
                  .
                </span>
              </div>
            )}

            <div className="grid gap-4 md:grid-cols-2">
              <div className="space-y-2">
                <Label>Number of blue teams</Label>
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
                        {n} {n === 1 ? "Team" : "Teams"}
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
                        {src.recommended ? "★ " : ""}
                        {src.label} ({src.vmCount} VMs · {Math.round(src.ramMb / 1024)} GB RAM · {src.kind})
                      </option>
                    ))}
                  </select>
                </div>
              )}

              {rangeMode === "new" && (
                <div className="space-y-2">
                  <Label htmlFor="wiz-blueprint">Range blueprint</Label>
                  {options.blueprints.length > 0 ? (
                    <>
                      <select
                        id="wiz-blueprint"
                        className={SELECT_CLASS}
                        value={blueprintId}
                        onChange={(e) => setBlueprintId(e.target.value)}
                      >
                        {options.blueprints.map((bp) => (
                          <option key={bp.id} value={bp.id}>
                            {bp.recommended ? "★ " : ""}
                            {bp.name} ({bp.id})
                          </option>
                        ))}
                      </select>
                      {matchingHotcloneForBlueprint && (
                        <p className="text-xs text-muted-foreground">
                          A ready Hot Clone source exists for this blueprint.{" "}
                          <button
                            type="button"
                            className="text-primary underline"
                            onClick={() => {
                              setHotcloneSourceId(matchingHotcloneForBlueprint.id)
                              handleModeChange("hotclone")
                            }}
                          >
                            Switch to Hot Clone
                          </button>
                        </p>
                      )}
                    </>
                  ) : (
                    <div className={cn("rounded-md border px-3 py-2 text-xs text-foreground", statusSurface("warning"))}>
                      No blueprints found on Ludus. Install the training blueprint under{" "}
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
                </div>
              )}
            </div>

            {/* Auto-populated Slot Table */}
            <div className="space-y-2">
              <div className="flex items-center justify-between">
                <Label>Blue team slot configuration</Label>
                {redOpsMode === "caldera" && (
                  <button
                    type="button"
                    className="text-xs text-muted-foreground underline hover:text-foreground"
                    onClick={() => setShowAdvancedCaldera((v) => !v)}
                  >
                    {showAdvancedCaldera ? "Hide Caldera override fields" : "Optional: custom Caldera URL/key"}
                  </button>
                )}
              </div>
              <p className="text-xs text-muted-foreground sm:hidden">
                {redOpsMode === "caldera"
                  ? "Columns: Team name, Range ID, Caldera transport."
                  : "Columns: Team name, Range ID."}
              </p>

              <div className="rounded-md border border-border">
                <div className="hidden grid-cols-12 gap-3 border-b border-border bg-muted/30 px-3 py-2 text-xs font-medium text-muted-foreground sm:grid">
                  <div className={redOpsMode === "caldera" ? "col-span-4" : "col-span-6"}>Team name</div>
                  <div className={redOpsMode === "caldera" ? "col-span-4" : "col-span-6"}>
                    {rangeMode === "existing" ? "Existing Ludus range" : "Ludus range ID (auto-assigned)"}
                  </div>
                  {redOpsMode === "caldera" && <div className="col-span-4">Caldera transport</div>}
                </div>

                <div className="divide-y divide-border">
                  {slots.map((slot, idx) => (
                    <div key={idx} className="space-y-2.5 p-3">
                      <div className="grid gap-3 sm:grid-cols-12 sm:items-center">
                        <div className={redOpsMode === "caldera" ? "sm:col-span-4" : "sm:col-span-6"}>
                          <Input
                            aria-label={`Team ${idx + 1} name`}
                            className="h-8 text-sm"
                            value={slot.name}
                            onChange={(e) => updateSlot(idx, { name: e.target.value })}
                          />
                        </div>

                        <div className={redOpsMode === "caldera" ? "sm:col-span-4" : "sm:col-span-6"}>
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
                                title="Generate another available Range ID"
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
                                    {r.rangeId} — {r.name} ({r.rangeState}, {r.vmCount} VMs)
                                  </option>
                                )
                              })}
                            </select>
                          )}
                        </div>

                        {redOpsMode === "caldera" && (
                          <div className="sm:col-span-4">
                            <select
                              aria-label={`Team ${idx + 1} Caldera transport`}
                              className={COMPACT_SELECT_CLASS}
                              value={slot.calderaTransport}
                              onChange={(e) =>
                                updateSlot(idx, {
                                  calderaTransport: e.target.value as ExerciseCalderaTransport,
                                })
                              }
                            >
                              <option value="direct">Direct HTTP(S) (auto-discovered on VLAN 99)</option>
                              <option value="ssh_tunnel">SSH tunnel via Ludus host</option>
                              <option value="guest_agent">QEMU guest-agent relay (air-gapped)</option>
                            </select>
                          </div>
                        )}
                      </div>

                      {redOpsMode === "caldera" && showAdvancedCaldera && (
                        <div className="grid gap-3 rounded border border-border/60 bg-muted/20 p-2.5 sm:grid-cols-2">
                          <div className="space-y-1">
                            <Label className="text-xs">Caldera URL override (optional — auto-detected on Sync VMs)</Label>
                            <Input
                              className="h-8 font-mono text-xs"
                              value={slot.calderaUrl}
                              onChange={(e) => updateSlot(idx, { calderaUrl: e.target.value })}
                              placeholder="Auto-detected from VLAN 99 Caldera VM"
                            />
                          </div>
                          <div className="space-y-1">
                            <Label className="text-xs">Caldera red API key (optional — can be set after deploy)</Label>
                            <Input
                              className="h-8 text-xs"
                              type="password"
                              value={slot.calderaApiKey}
                              onChange={(e) => updateSlot(idx, { calderaApiKey: e.target.value })}
                              placeholder="Stored encrypted at rest"
                            />
                          </div>
                        </div>
                      )}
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
                label={`${slots.length} blue-team range${slots.length === 1 ? "" : "s"}`}
              />
            ) : null}
          </div>
        )}

        {/* ── STEP 3: ASSIGN CELLS ────────────────────────────────────────────── */}
        {step === 2 && (
          <div className="space-y-5">
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-muted/30 px-3.5 py-2.5 text-xs text-muted-foreground">
              <span>
                <Users className="mr-1.5 inline h-3.5 w-3.5 align-text-bottom text-foreground" />
                Select from your {options.users.length} Ludus account{options.users.length === 1 ? "" : "s"}. LUX admins always retain full oversight across every cell.
              </span>
              <Link href="/users" className="font-medium text-primary underline">
                Manage Ludus users
              </Link>
            </div>

            {options.preflight.nonAdminUsersCount === 0 && (
              <div className={cn("rounded-md border px-3.5 py-2.5 text-xs text-foreground", statusSurface("info"))}>
                Only admin accounts currently exist on Ludus. You can finish creating the exercise now and assign Blue, Red, and White participant accounts later in <strong>Slots &amp; Cells</strong> after creating them on{" "}
                <Link href="/users" className="underline">
                  Users
                </Link>
                .
              </div>
            )}

            <div className="grid gap-4 lg:grid-cols-2">
              {/* BLUE CELL — Per-team assignment */}
              <div className="space-y-3 rounded-md border border-border p-4">
                <div className="flex items-center justify-between">
                  <div>
                    <h3 className="text-sm font-semibold">Blue Cell (Defenders)</h3>
                    <p className="text-xs text-muted-foreground">
                      Interactive access to their assigned team&apos;s blue VMs only. No red, white, or grading access.
                    </p>
                  </div>
                  <Badge className={statusBadge("info")}>
                    {members.filter((m) => m.cell === "blue").length} assigned
                  </Badge>
                </div>

                <div className="space-y-3 pt-1">
                  {slots.map((slot, idx) => {
                    const key = `blue-${idx}`
                    const teamMembers = members.filter((m) => m.cell === "blue" && m.slotIndex === idx)
                    const chosen = pickerSelection[key] || unassignedUsers[0]?.username || ""
                    return (
                      <div key={idx} className="space-y-2 rounded border border-border/70 bg-muted/20 p-2.5">
                        <div className="flex items-center justify-between text-xs font-medium">
                          <span>{slot.name}</span>
                          <span className="font-mono text-muted-foreground">{slot.rangeId}</span>
                        </div>
                        <div className="flex gap-2">
                          <select
                            aria-label={`Select user for ${slot.name}`}
                            className={COMPACT_SELECT_CLASS}
                            disabled={unassignedUsers.length === 0}
                            value={chosen}
                            onChange={(e) => setPickerSelection((prev) => ({ ...prev, [key]: e.target.value }))}
                          >
                            {unassignedUsers.length === 0 ? (
                              <option value="">All Ludus users assigned</option>
                            ) : (
                              unassignedUsers.map((u) => (
                                <option key={u.username} value={u.username}>
                                  {u.displayName}
                                  {u.isAdmin ? " (admin)" : ""}
                                </option>
                              ))
                            )}
                          </select>
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            className="h-8 shrink-0"
                            disabled={!chosen || unassignedUsers.length === 0}
                            onClick={() => addCellMember(key, "blue", idx)}
                          >
                            <Plus className="mr-1 h-3.5 w-3.5" />
                            Add
                          </Button>
                        </div>
                        {teamMembers.length > 0 && (
                          <div className="flex flex-wrap gap-1.5">
                            {teamMembers.map((m) => (
                              <Badge key={m.username} variant="secondary" className="gap-1 pr-1">
                                {m.username}
                                <button
                                  type="button"
                                  aria-label={`Remove ${m.username}`}
                                  onClick={() => removeCellMember(m.username)}
                                  className="rounded hover:bg-background/40"
                                >
                                  <X className="h-3 w-3" />
                                </button>
                              </Badge>
                            ))}
                          </div>
                        )}
                      </div>
                    )
                  })}
                </div>
              </div>

              {/* RED, WHITE, CONTROL CELLS */}
              <div className="space-y-3">
                {(
                  [
                    {
                      cell: "white" as const,
                      title: "White Cell (Trainers / Assessors)",
                      desc: "Server-enforced view-only consoles on all blue VMs, approves red effects, sends injects, views grading.",
                      tone: "success" as const,
                    },
                    {
                      cell: "red" as const,
                      title: "Red Cell (Offensive Operators)",
                      desc: "Interactive access to red VMs (Kali/Caldera) across all teams; queues offensive effects for approval.",
                      tone: "error" as const,
                    },
                    {
                      cell: "control" as const,
                      title: "Exercise Control (Leads)",
                      desc: "Manages cell rosters, exercise clock, injects, and scenario versions across the exercise.",
                      tone: "warning" as const,
                    },
                  ] as const
                ).map((group) => {
                  const key = `cell-${group.cell}`
                  const cellMembers = members.filter((m) => m.cell === group.cell)
                  const chosen = pickerSelection[key] || unassignedUsers[0]?.username || ""
                  return (
                    <div key={group.cell} className="space-y-2 rounded-md border border-border p-3.5">
                      <div className="flex items-center justify-between gap-2">
                        <div>
                          <h3 className="text-sm font-semibold">{group.title}</h3>
                          <p className="text-xs text-muted-foreground">{group.desc}</p>
                        </div>
                        <Badge className={statusBadge(group.tone)}>{cellMembers.length}</Badge>
                      </div>
                      <div className="flex gap-2">
                        <select
                          aria-label={`Select user for ${group.title}`}
                          className={COMPACT_SELECT_CLASS}
                          disabled={unassignedUsers.length === 0}
                          value={chosen}
                          onChange={(e) => setPickerSelection((prev) => ({ ...prev, [key]: e.target.value }))}
                        >
                          {unassignedUsers.length === 0 ? (
                            <option value="">All Ludus users assigned</option>
                          ) : (
                            unassignedUsers.map((u) => (
                              <option key={u.username} value={u.username}>
                                {u.displayName}
                                {u.isAdmin ? " (admin)" : ""}
                              </option>
                            ))
                          )}
                        </select>
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          className="h-8 shrink-0"
                          disabled={!chosen || unassignedUsers.length === 0}
                          onClick={() => addCellMember(key, group.cell, null)}
                        >
                          <Plus className="mr-1 h-3.5 w-3.5" />
                          Add
                        </Button>
                      </div>
                      {cellMembers.length > 0 && (
                        <div className="flex flex-wrap gap-1.5">
                          {cellMembers.map((m) => (
                            <Badge key={m.username} variant="secondary" className="gap-1 pr-1">
                              {m.username}
                              <button
                                type="button"
                                aria-label={`Remove ${m.username}`}
                                onClick={() => removeCellMember(m.username)}
                                className="rounded hover:bg-background/40"
                              >
                                <X className="h-3 w-3" />
                              </button>
                            </Badge>
                          ))}
                        </div>
                      )}
                    </div>
                  )
                })}
              </div>
            </div>
          </div>
        )}

        {/* ── STEP 4: REVIEW, PRE-FLIGHT & LAUNCH ─────────────────────────────── */}
        {step === 3 && (
          <div className="space-y-5">
            <div className="grid gap-4 md:grid-cols-2">
              <div className="space-y-2 rounded-md border border-border p-4 text-sm">
                <h3 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                  Exercise summary
                </h3>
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
                    <dt className="text-muted-foreground">Red operations</dt>
                    <dd className="font-medium text-right">
                      {redOpsMode === "manual"
                        ? "Human-Led / Manual Red Cell"
                        : controlRangeId
                          ? `Caldera (${controlRangeId})`
                          : "Caldera (Control Zone pending)"}
                    </dd>
                  </div>
                  <div className="flex justify-between gap-2">
                    <dt className="text-muted-foreground">Scoring</dt>
                    <dd className="font-mono text-xs">
                      {startingScore} pts · sweep every {checkIntervalSeconds}s
                    </dd>
                  </div>
                  {rangeMode === "new" && (
                    <div className="flex justify-between gap-2">
                      <dt className="text-muted-foreground">Blueprint</dt>
                      <dd className="truncate font-mono text-xs" title={blueprintId}>
                        {selectedBlueprint?.name || blueprintId}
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
              </div>

              <div className="space-y-2 rounded-md border border-border p-4 text-sm">
                <h3 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                  Environment pre-flight
                </h3>
                <ul className="space-y-2 text-xs">
                  <li className="flex items-start gap-2">
                    {options.preflight.ludusServiceKeyReady ? (
                      <CheckCircle2 className={cn("mt-0.5 h-4 w-4 shrink-0", statusText("success"))} />
                    ) : (
                      <AlertTriangle className={cn("mt-0.5 h-4 w-4 shrink-0", statusText("warning"))} />
                    )}
                    <span>
                      <strong>Ludus service API key:</strong>{" "}
                      {options.preflight.ludusServiceKeyReady
                        ? "Ready to broker exercise ranges."
                        : "Will fall back to your admin session key."}
                    </span>
                  </li>
                  <li className="flex items-start gap-2">
                    {options.preflight.proxmoxServiceCredsReady ? (
                      <CheckCircle2 className={cn("mt-0.5 h-4 w-4 shrink-0", statusText("success"))} />
                    ) : (
                      <AlertTriangle className={cn("mt-0.5 h-4 w-4 shrink-0", statusText("warning"))} />
                    )}
                    <span>
                      <strong>Proxmox service credentials:</strong>{" "}
                      {options.preflight.proxmoxServiceCredsReady ? (
                        "Ready for brokered consoles & automatic QEMU grading."
                      ) : (
                        <>
                          Not set yet — configure Proxmox SSH password in{" "}
                          <Link href="/settings" className="underline">
                            Settings
                          </Link>{" "}
                          (or <code>LUX_EXERCISE_PROXMOX_PASSWORD</code>) before running view-only consoles or auto-grading.
                        </>
                      )}
                    </span>
                  </li>
                  <li className="flex items-start gap-2">
                    {redOpsMode === "manual" || controlZoneState === "ready" ? (
                      <CheckCircle2 className={cn("mt-0.5 h-4 w-4 shrink-0", statusText("success"))} />
                    ) : (
                      <AlertTriangle className={cn("mt-0.5 h-4 w-4 shrink-0", statusText("warning"))} />
                    )}
                    <span>
                      <strong>Control Zone (Caldera):</strong>{" "}
                      {redOpsMode === "manual"
                        ? "Not required in Human-Led / Manual Red Cell mode."
                        : controlRangeId
                          ? controlZoneState === "ready"
                            ? `Attached to ${controlRangeId}.`
                            : controlZoneState === "deploying"
                              ? `${controlRangeId} is still deploying. Run Auto-discover Caldera under User & Team Management when it finishes.`
                              : `${controlRangeId} is not ready (${selectedControlZone?.rangeState ?? "not found on Ludus"}). Finish or repair its deploy before running automated Caldera ops.`
                          : options.preflight.controlZoneReady
                            ? "Ready on Ludus (select in Step 1 or attach in User & Team Management)."
                            : "No Control Zone deployed yet — deploy one from Step 1 or the Launch Checklist before running automated Caldera ops."}
                    </span>
                  </li>
                  <li className="flex items-start gap-2">
                    {options.preflight.trainingBlueprintInstalled ? (
                      <CheckCircle2 className={cn("mt-0.5 h-4 w-4 shrink-0", statusText("success"))} />
                    ) : (
                      <AlertTriangle className={cn("mt-0.5 h-4 w-4 shrink-0", statusText("info"))} />
                    )}
                    <span>
                      <strong>Training range blueprint:</strong>{" "}
                      {options.preflight.trainingBlueprintInstalled
                        ? "Installed and selected."
                        : "Using selected blueprint from Ludus."}
                    </span>
                  </li>
                </ul>
              </div>
            </div>

            <div className="space-y-2 rounded-md border border-border p-4">
              <h3 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                Blue team slots ({slots.length}) &amp; cell roster ({members.length} assigned)
              </h3>
              <ul className="space-y-2 text-sm">
                {slots.map((slot, idx) => {
                  const blueList = members.filter((m) => m.cell === "blue" && m.slotIndex === idx)
                  return (
                    <li
                      key={idx}
                      className="flex flex-wrap items-center justify-between gap-2 rounded border border-border/70 px-3 py-2"
                    >
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-medium">{slot.name}</span>
                        <Badge variant="outline" className="font-mono">
                          {slot.rangeId}
                        </Badge>
                        <Badge className={statusBadge(rangeMode === "hotclone" ? "success" : rangeMode === "new" ? "info" : "neutral")}>
                          {rangeMode === "hotclone"
                            ? "Hot Clone deploy"
                            : rangeMode === "new"
                              ? "Blueprint deploy"
                              : "Attach existing range"}
                        </Badge>
                        {redOpsMode === "caldera" && <Badge variant="secondary">{slot.calderaTransport}</Badge>}
                      </div>
                      <span className="text-xs text-muted-foreground">
                        Blue cell:{" "}
                        {blueList.length > 0 ? blueList.map((m) => m.username).join(", ") : "assign later"}
                      </span>
                    </li>
                  )
                })}
              </ul>
              <div className="flex flex-wrap gap-4 pt-1 text-xs text-muted-foreground">
                <span>
                  White cell:{" "}
                  <strong className="text-foreground">
                    {members.filter((m) => m.cell === "white").map((m) => m.username).join(", ") || "none yet"}
                  </strong>
                </span>
                <span>
                  Red cell:{" "}
                  <strong className="text-foreground">
                    {members.filter((m) => m.cell === "red").map((m) => m.username).join(", ") || "none yet"}
                  </strong>
                </span>
                <span>
                  Exercise control:{" "}
                  <strong className="text-foreground">
                    {members.filter((m) => m.cell === "control").map((m) => m.username).join(", ") || "admins only"}
                  </strong>
                </span>
              </div>
            </div>

            {slotCapacity ? (
              <HostCapacityBanner
                requiredRamGb={slotCapacity.ramGb}
                requiredCpus={slotCapacity.cpus}
                vmCount={slotCapacity.vmCount}
                multiplier={slots.length}
                label={`${slots.length} blue-team range${slots.length === 1 ? "" : "s"}`}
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
                <ChevronLeft className="mr-1.5 h-4 w-4" />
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
                <ChevronRight className="ml-1.5 h-4 w-4" />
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
                  {submitting === "draft" && <Loader2 className="mr-1.5 h-4 w-4 animate-spin" />}
                  Create Draft Only
                </Button>
                <Button
                  key="wizard-create-deploy"
                  type="button"
                  disabled={submitting !== null}
                  onClick={() => void handleSubmit(true)}
                >
                  {submitting === "deploy" && <Loader2 className="mr-1.5 h-4 w-4 animate-spin" />}
                  {rangeMode === "hotclone"
                    ? "Create Exercise & Hot Clone Ranges"
                    : rangeMode === "new"
                      ? "Create Exercise & Deploy Ranges"
                      : "Create Exercise & Sync VMs"}
                </Button>
              </>
            )}
          </div>
        </div>
      </CardContent>
    </Card>
  )
}
