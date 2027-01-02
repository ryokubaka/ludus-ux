"use client"

import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import Link from "next/link"
import { replaceEqualDeep } from "@tanstack/react-query"
import { Loader2, Pencil, Plus } from "lucide-react"
import { Card, CardContent } from "@/components/ui/card"
import { Button } from "@/components/ui/button"
import { ConfirmBar } from "@/components/ui/confirm-bar"
import { Label } from "@/components/ui/label"
import { Badge } from "@/components/ui/badge"
import { ToastAction } from "@/components/ui/toast"
import { useConfirm } from "@/hooks/use-confirm"
import { useToast } from "@/hooks/use-toast"
import { statusBadge, statusSurface } from "@/lib/ui/status-colors"
import { useVisibleInterval } from "@/lib/ui/use-visible-interval"
import { cn } from "@/lib/core/utils"
import type { CellBoardTarget } from "@/components/exercise/cell-board"
import type { ExerciseEdit } from "@/components/exercise/exercise-edit-dialog"
import { ExerciseVmsPanel, type ExerciseVmView, type VmPowerAction } from "@/components/exercise/exercise-vms-panel"
import { CELL_LABEL, controlZoneDetail, isSlotDeployed } from "@/components/exercise/exercise-status"
import { takeWizardAway } from "@/lib/exercise/wizard-draft-store"
import { viewedSavedScenario, type ViewedScenario } from "@/lib/exercise/viewed-scenario"
import type { CalderaConnectionInput, NewTeamInput, SlotAction } from "@/components/exercise/team-setup-panel"
import type { ExerciseWizardCreatedResult } from "@/components/exercise/exercise-setup-wizard"
import type { CalderaSlotState } from "@/components/exercise/caldera-connector-panel"
import type { WorkstationActionPayload, SlotEmulationStatus } from "@/components/exercise/emulation-panel"
import {
  CalderaConnectorPanel,
  EmulationPanel,
  EmulationSummaryPanel,
  ExerciseEditDialog,
  ExerciseLaunchChecklist,
  ExerciseSetupWizard,
  FlowControls,
  GatewayBridgeCard,
  isCalderaOperationRunning,
  LiveOpsPanel,
  ManualRedOpsPanel,
  NotificationsQueuePanel,
  PreflightDialog,
  RedInfraPanel,
  ScenarioBuilderWizard,
  ActiveScenarioViewer,
  SubmissionsPanel,
  TeamSetupPanel,
  WaveBoard,
} from "@/components/exercise/lazy-panels"
import { postExercise, useViewLoader, viewPollMs } from "@/components/exercise/exercise-client"
import { clockNow, ExerciseClock, useClockMs, WithClock, type ClockAnchor } from "@/components/exercise/exercise-clock"
import { ExerciseFlowContext, type ExerciseFlow } from "@/components/exercise/flow-context"
import { FlowBanner, PauseDialog } from "@/components/exercise/flow-controls"
import { DesktopAlertsToggle, useDesktopAlerts, useTitleCount } from "@/components/exercise/notification-alerts"
import { canAcknowledgeInject } from "@/lib/exercise/access"
import type { ExerciseCapabilities } from "@/lib/exercise/capabilities"
import { formatOffset, isQueuedNotificationDue } from "@/lib/exercise/clock-format"
import type { PreflightResult } from "@/lib/exercise/preflight-types"
import type { EffectEvent } from "@/lib/exercise/flow-types"
import type { ScenarioScoring } from "@/lib/exercise/scoring-model"
import type { ExerciseSubmission, RubricScore } from "@/lib/exercise/submission-types"
import type { ProposalTemplate } from "@/lib/exercise/proposal-history"
import {
  EXERCISE_INJECT_TEMPLATES,
  isExerciseControlZoneReady,
  type ExerciseSetupOptions,
} from "@/lib/exercise/options-helpers"
import { MemberNamesContext } from "@/components/exercise/member-names"
import type { EffectTargetVm } from "@/lib/exercise/effect-targets"
import { effectIsDelivery, isInjectAcknowledged } from "@/lib/exercise/types"
import type {
  ControlZoneStatus,
  ExerciseCatalogItem,
  ExerciseCell,
  ExerciseEffect,
  ExerciseEffectStatus,
  ExerciseGateway,
  ExerciseGrade,
  ExerciseGatewayProposal,
  ExerciseGatewayWork,
  ExerciseInject,
  ExerciseInjectAudience,
  ExerciseMember,
  ExerciseRecord,
  ExerciseRoeViolation,
  ExerciseScenarioRecord,
  ExerciseScenarioStatus,
  ExerciseSlot,
  ExerciseStatus,
  ExerciseVmCell,
  SlotScoreSummary,
} from "@/lib/exercise/types"
import { SELECT_CLASS } from "@/components/exercise/select-class"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { effectChangeNotice, effectStatuses } from "@/lib/exercise/effect-changes"
import {
  CloseExerciseButton,
  ClosedExercise,
  PlatformSetup,
  PlatformStatus,
  announceJobs,
  runsInBackground,
  startBackgroundSlotJob,
  useClosure,
} from "@/components/exercise/platform"

type ExerciseListItem = ExerciseRecord

type ActiveScenarioSummary = {
  id: string
  slug: string
  name: string
  version: number
  status: ExerciseScenarioStatus
  description: string
}

type ExerciseView = {
  exercise: ExerciseRecord & { elapsedMs: number }
  activeScenario: ActiveScenarioSummary | null
  cell: ExerciseCell | "admin"
  username?: string
  memberSlotId: string | null
  canManage: boolean
  canControl: boolean
  canChooseEffect: boolean
  canApproveEffect: boolean
  canSendApprovedEffect: boolean
  canKillCaldera: boolean
  canSeeEffects: boolean
  canSeeGrading: boolean
  canManageClockAndInjects: boolean
  canManageClock: boolean
  canManageScenarios: boolean
  /** Null for blue cell. */
  controlZone: ControlZoneStatus | null
  slots: ExerciseSlot[]
  members: ExerciseMember[]
  vms: ExerciseVmView[]
  catalog: readonly ExerciseCatalogItem[]
  effectTargets: Array<EffectTargetVm & { slotId: string }>
  displayNames?: Record<string, string>
  effects: Array<ExerciseEffect & { targetName?: string | null }>
  injects: ExerciseInject[]
  scoreboard: SlotScoreSummary[]
  roeViolations?: ExerciseRoeViolation[]
  grades?: ExerciseGrade[]
  dayMinutes?: number | null
  scoring?: ScenarioScoring | null
  capabilities?: ExerciseCapabilities | null
  submissions?: ExerciseSubmission[]
  rubricScores?: RubricScore[]
  effectEvents?: EffectEvent[]
}

type TabId = "vms" | "live" | "effects" | "red-infra" | "injects" | "reports" | "emulation" | "setup" | "scenarios" | "gateway"

function allowedTabs(view: ExerciseView): Record<TabId, boolean> {
  return {
    vms: true,
    effects: view.canSeeEffects,
    "red-infra": view.canSeeEffects && view.capabilities?.redInfra !== false,
    injects: true,
    reports: view.canSeeGrading || view.cell === "blue",
    live: view.canSeeGrading,
    emulation: (view.canSeeGrading || view.canSeeEffects) && view.capabilities?.emulation !== false,
    setup: view.canControl,
    scenarios: view.canManageScenarios,
    gateway: view.canManageScenarios,
  }
}

/** Where each cell starts its work. */
function defaultTab(view: ExerciseView): TabId {
  if (view.cell === "red") return "effects"
  if (view.cell === "white") return "live"
  if (view.cell === "control" && view.exercise.status !== "draft") return "live"
  return "vms"
}

/** Tabs that show one team at a time. */
const ONE_TEAM_TABS: readonly TabId[] = ["red-infra", "emulation"]

const RUNNING_OPERATION_POLL_MS = 6_000
const CALDERA_POLL_MS = 30_000

const TAB_IDS: readonly TabId[] = ["vms", "live", "effects", "red-infra", "injects", "reports", "emulation", "setup", "scenarios", "gateway"]

// A trigger keeps the same size whether it is open or not, so choosing a tab never moves the row.
const TAB_CLASS =
  "group h-8 gap-1.5 rounded-md border border-transparent px-3 text-xs text-foreground hover:bg-accent data-[state=active]:bg-primary data-[state=active]:text-primary-foreground data-[state=active]:hover:bg-primary/90"
// Counts stay on the open tab, so they sit on the page background there to remain readable.
const TAB_BADGE = "px-1.5 py-0 text-[10px] group-data-[state=active]:bg-background"

const STATUS_BADGE: Record<ExerciseStatus, { label: string; tone: Parameters<typeof statusBadge>[0] }> = {
  draft: { label: "Draft", tone: "neutral" },
  running: { label: "Running", tone: "success" },
  paused: { label: "Paused", tone: "warning" },
  ended: { label: "Ended", tone: "neutral" },
}

const SLOT_ACTION_DONE: Record<Exclude<SlotAction, "sync_vms">, string> = {
  provision: "Deploy started",
  cancel_queued: "Deploy cancelled",
  clean_snapshot: "Clean snapshot taken",
  reset: "Team reset",
  enable_testing: "Testing mode is on",
}

const plural = (count: number, noun: string) => `${count} ${noun}${count === 1 ? "" : "s"}`

async function errorFrom(res: Response | null, fallback: string): Promise<string> {
  const data = (await res?.json().catch(() => ({}))) as { error?: string } | undefined
  return data?.error || fallback
}

export function ExercisePageClient() {
  const { toast } = useToast()
  const [exercises, setExercises] = useState<ExerciseListItem[]>([])
  const [listLoaded, setListLoaded] = useState(false)
  const [selectedId, setSelectedId] = useState<string>("")
  const [view, setView] = useState<ExerciseView | null>(null)
  const viewRequestSeqRef = useRef(0)
  const viewAbortRef = useRef<AbortController | null>(null)
  const [isAdmin, setIsAdmin] = useState(false)
  const [showWizard, setShowWizard] = useState(false)
  const [setupOptions, setSetupOptions] = useState<ExerciseSetupOptions | null>(null)
  const [editing, setEditing] = useState(false)
  const [viewedScenario, setViewedScenario] = useState<ViewedScenario | "built-in" | null>(null)
  const [pendingMembers, setPendingMembers] = useState<ReadonlySet<string>>(new Set())
  const { pendingAction, confirm, cancelConfirm, commitConfirm } = useConfirm()
  const [chosenTab, setTab] = useState<TabId | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  // Pausing and stopping attacks stay available while a slow action is running.
  const [clockBusy, setClockBusy] = useState<string | null>(null)
  const [stoppingAll, setStoppingAll] = useState(false)
  const [clock, setClock] = useState<ClockAnchor>({ serverMs: 0, at: 0, running: false })
  const clockRef = useRef(clock)
  const [pausing, setPausing] = useState(false)
  const [starting, setStarting] = useState(false)
  const alerts = useDesktopAlerts()
  const { notify } = alerts
  const [scenariosOpened, setScenariosOpened] = useState(false)
  const [proposalHistoryList, setProposalHistoryList] = useState<ProposalTemplate[]>([])

  // One team choice for every tab. Empty shows all teams where a tab can.
  const [team, setTeam] = useState("")
  const slotId = team || view?.slots[0]?.id || ""
  const tabs = view ? allowedTabs(view) : null
  const tab: TabId = view && tabs ? (chosenTab && tabs[chosenTab] ? chosenTab : defaultTab(view)) : "vms"
  const [caldera, setCaldera] = useState<CalderaSlotState | null>(null)
  const [calderaLoading, setCalderaLoading] = useState(false)
  const calderaCacheRef = useRef<Map<string, CalderaSlotState>>(new Map())
  const calderaRequestSeqRef = useRef(0)
  const calderaInFlightRef = useRef(false)

  // Emulation (GHOSTS) & Fake Internet (Hollownet) state
  const emulationRequestSeqRef = useRef(0)
  const [emulationStatus, setEmulationStatus] = useState<SlotEmulationStatus | null>(null)
  const [emulationLoading, setEmulationLoading] = useState(false)

  const effectSnapshotRef = useRef<{ exerciseId: string; statuses: Map<string, ExerciseEffectStatus> } | null>(null)

  // Track pending notification IDs already toasted so we pop a toast when new ones arrive
  const seenPendingNotifIdsRef = useRef<Set<string>>(new Set())

  // Scenarios & Gateways
  const [scenarios, setScenarios] = useState<ExerciseScenarioRecord[]>([])
  const [defaultTemplateYaml, setDefaultTemplateYaml] = useState("")
  const [gateways, setGateways] = useState<ExerciseGateway[]>([])
  const [gatewayWork, setGatewayWork] = useState<ExerciseGatewayWork[]>([])
  const [gatewayProposals, setGatewayProposals] = useState<ExerciseGatewayProposal[]>([])
  const [createdGatewayToken, setCreatedGatewayToken] = useState<string | null>(null)

  const showSuccessToast = useCallback(
    (title: string, description?: string) => {
      toast({ title, description })
    },
    [toast],
  )

  const showErrorToast = useCallback(
    (description: string, title = "Action failed") => {
      toast({ title, description, variant: "destructive" })
    },
    [toast],
  )

  const loadList = useCallback(async () => {
    const res = await fetch("/api/exercise")
    const data = (await res.json().catch(() => ({}))) as {
      exercises?: ExerciseListItem[]
      isAdmin?: boolean
      error?: string
    }
    if (!res.ok) {
      setLoadError(data.error || "Could not load exercises.")
      setListLoaded(true)
      return
    }
    setIsAdmin(!!data.isAdmin)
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
    setListLoaded(true)
  }, [])

  const loadOptions = useCallback(async (background?: unknown) => {
    const res = await fetch(background === true ? "/api/exercise/options?background=1" : "/api/exercise/options").catch(() => null)
    if (res?.ok) setSetupOptions((await res.json()) as ExerciseSetupOptions)
  }, [])

  const fetchView = useViewLoader<ExerciseView>()
  const loadView = useCallback(async (id: string, { background = false }: { background?: boolean } = {}) => {
    // A background check never cancels a load that is already on its way.
    if (background && viewAbortRef.current) return
    viewAbortRef.current?.abort()
    const seq = ++viewRequestSeqRef.current
    if (!id) {
      setView(null)
      return
    }
    const controller = new AbortController()
    viewAbortRef.current = controller
    try {
      const loaded = await fetchView(id, controller.signal)
      if (seq !== viewRequestSeqRef.current) return
      if (!loaded.ok) {
        // A failed background check keeps what is on screen, unless the exercise was deleted.
        if (background && loaded.status !== 404) return
        setLoadError(loaded.error || "Could not load that exercise.")
        setView(null)
        return
      }
      const data = loaded.view
      setLoadError(null)
      // Unchanged parts keep their identity, so a background check does not reset the panels.
      setView((current) => replaceEqualDeep(current, data))
      if (loaded.changed) {
        clockRef.current = { serverMs: data.exercise.elapsedMs, at: performance.now(), running: data.exercise.clockRunning }
        setClock(clockRef.current)
      }
      setTeam((cur) => (cur && data.slots.some((s) => s.id === cur) ? cur : ""))
    } catch (err) {
      if (err instanceof DOMException && err.name === "AbortError") return
      if (seq !== viewRequestSeqRef.current || background) return
      setLoadError(err instanceof Error ? err.message : "Could not load that exercise.")
    } finally {
      if (viewAbortRef.current === controller) viewAbortRef.current = null
    }
  }, [fetchView])

  const refreshView = useCallback(() => loadView(selectedId), [loadView, selectedId])
  const nowMs = useCallback(() => clockNow(clockRef.current), [])

  const loadScenariosAndGateways = useCallback(async () => {
    const [scRes, gwRes] = await Promise.all([
      fetch("/api/exercise/scenarios"),
      fetch("/api/exercise/gateways"),
    ])
    if (scRes.ok) {
      const scData = (await scRes.json()) as {
        scenarios?: ExerciseScenarioRecord[]
        defaultTemplateYaml?: string
      }
      setScenarios(scData.scenarios || [])
      if (scData.defaultTemplateYaml) {
        setDefaultTemplateYaml(scData.defaultTemplateYaml)
      }
    }
    if (gwRes.ok) {
      const gwData = (await gwRes.json()) as {
        gateways?: ExerciseGateway[]
        work?: ExerciseGatewayWork[]
        proposals?: ExerciseGatewayProposal[]
      }
      setGateways(gwData.gateways || [])
      setGatewayWork(gwData.work || [])
      setGatewayProposals(gwData.proposals || [])
    }
  }, [])

  const loadCaldera = useCallback(
    async (exId: string, forSlot: string, opts?: { fresh?: boolean; silent?: boolean }) => {
      if (!exId || !forSlot) {
        setCaldera(null)
        setCalderaLoading(false)
        return
      }
      if (opts?.silent && calderaInFlightRef.current) return
      const cacheKey = `${exId}:${forSlot}`
      const cached = calderaCacheRef.current.get(cacheKey)
      // Never leave another team's agents on screen while this one loads.
      if (!opts?.silent) setCaldera(cached ?? null)
      const seq = ++calderaRequestSeqRef.current
      calderaInFlightRef.current = true
      if (!opts?.silent) setCalderaLoading(true)
      const failed = (error: string) => {
        if (cached) return
        setCaldera({
          configured: true,
          reachable: false,
          error,
          agents: [],
          adversaries: [],
          abilities: [],
          operations: [],
        })
      }
      try {
        const qs = opts?.fresh ? "?fresh=1" : ""
        const res = await fetch(
          `/api/exercise/${encodeURIComponent(exId)}/slots/${encodeURIComponent(forSlot)}/caldera${qs}`,
        )
        if (seq !== calderaRequestSeqRef.current) return
        if (!res.ok) {
          failed(`HTTP ${res.status}`)
          return
        }
        const data = (await res.json()) as CalderaSlotState
        if (seq !== calderaRequestSeqRef.current) return
        calderaCacheRef.current.set(cacheKey, data)
        setCaldera((current) => replaceEqualDeep(current, data))
      } catch (err) {
        if (seq === calderaRequestSeqRef.current) failed(err instanceof Error ? err.message : String(err))
      } finally {
        if (seq === calderaRequestSeqRef.current) {
          calderaInFlightRef.current = false
          setCalderaLoading(false)
        }
      }
    },
    [],
  )

  useEffect(() => {
    void loadList()
    return () => viewAbortRef.current?.abort()
  }, [loadList])

  useEffect(() => {
    setView((cur) => (cur && cur.exercise.id !== selectedId ? null : cur))
    setCaldera(null)
    void loadView(selectedId)
  }, [loadView, selectedId])

  const liveExercise = view?.exercise.status === "running" || view?.exercise.status === "paused"
  const { view: closeView, reload: reloadClosure } = useClosure(selectedId, view?.exercise.status ?? "")
  const closure = closeView?.closure ?? null
  useVisibleInterval(
    () => {
      // A move that is still saving is shown already. A re-read now would undo it on screen.
      if (pendingMembers.size > 0) return
      return loadView(selectedId, { background: true })
    },
    selectedId && !showWizard ? viewPollMs(view?.exercise.status) : null,
    { runWhenHidden: liveExercise },
  )

  // Keep the exercise and tab in the address, so a reload or a shared link comes back here.
  useEffect(() => {
    const params = new URLSearchParams(window.location.search)
    const wanted = params.get("tab") as TabId | null
    if (wanted && TAB_IDS.includes(wanted)) setTab(wanted)
    setTeam(params.get("team") ?? "")
  }, [])

  useEffect(() => {
    if (!listLoaded) return
    const url = new URL(window.location.href)
    if (selectedId) url.searchParams.set("exerciseId", selectedId)
    else url.searchParams.delete("exerciseId")
    if (chosenTab) url.searchParams.set("tab", chosenTab)
    else url.searchParams.delete("tab")
    if (team) url.searchParams.set("team", team)
    else url.searchParams.delete("team")
    if (url.href !== window.location.href) window.history.replaceState(null, "", url)
  }, [listLoaded, selectedId, chosenTab, team])

  // A half-written scenario survives a visit to another tab.
  useEffect(() => {
    if (tab === "scenarios") setScenariosOpened(true)
  }, [tab])
  useEffect(() => setScenariosOpened(false), [selectedId])

  // Ranges and VMs offered in the forms follow what the server last saw on Ludus.
  const ludusStateKey = view
    ? [view.controlZone?.state, ...view.slots.map((s) => `${s.rangeId}:${s.status}`), view.vms.length].join("|")
    : ""
  const wantsOptions = isAdmin || !!view?.canControl
  const waitingForView = selectedId !== "" && !view
  const optionsLoadedRef = useRef(false)
  useEffect(() => {
    if (!wantsOptions || waitingForView) return
    if (!optionsLoadedRef.current) {
      optionsLoadedRef.current = true
      void loadOptions()
      return
    }
    // Several teams often change together.
    const timer = setTimeout(() => void loadOptions(true), 3_000)
    return () => clearTimeout(timer)
  }, [wantsOptions, waitingForView, ludusStateKey, loadOptions])

  useEffect(() => {
    if (isAdmin || view?.canManageScenarios) {
      void loadScenariosAndGateways()
    }
  }, [isAdmin, view?.canManageScenarios, loadScenariosAndGateways])

  const showWaves = !!view && view.slots.length > 1 && !team
  const calderaOnScreen =
    tab === "effects" &&
    !showWaves &&
    !!selectedId &&
    !!slotId &&
    !!view?.canSeeEffects &&
    view.exercise.redOpsMode !== "manual"

  useEffect(() => {
    if (calderaOnScreen) void loadCaldera(selectedId, slotId)
  }, [calderaOnScreen, selectedId, slotId, loadCaldera])

  // Earlier proposals, for red cell to start from. Re-read when a new attack appears.
  const wantsProposalHistory =
    tab === "effects" && !!selectedId && !!view?.canChooseEffect
  const effectCount = view?.effects.length ?? 0
  useEffect(() => setProposalHistoryList([]), [selectedId])
  useEffect(() => {
    if (!wantsProposalHistory) return
    let stale = false
    void fetch(`/api/exercise/${encodeURIComponent(selectedId)}/proposal-history`)
      .then((res) => (res.ok ? res.json() : null))
      .then((data: { proposals?: ProposalTemplate[] } | null) => {
        if (!stale && data?.proposals) setProposalHistoryList(data.proposals)
      })
      .catch(() => {})
    return () => {
      stale = true
    }
  }, [wantsProposalHistory, selectedId, effectCount])

  // Follow running operations, and agents that check in.
  const operationRunning = !!caldera?.operations.some(isCalderaOperationRunning)
  useVisibleInterval(
    () => loadCaldera(selectedId, slotId, { silent: true }),
    calderaOnScreen ? (operationRunning ? RUNNING_OPERATION_POLL_MS : CALDERA_POLL_MS) : null,
  )

  useEffect(() => {
    if (listLoaded && isAdmin && exercises.length === 0) setShowWizard(true)
  }, [listLoaded, isAdmin, exercises.length])
  // Coming back from creating a user mid-setup.
  useEffect(() => {
    if (isAdmin && takeWizardAway()) setShowWizard(true)
  }, [isAdmin])

  const clockDisplayMs = useClockMs(clock, 15_000)

  // Say what another cell did: a proposal to approve, or a decision on yours.
  useEffect(() => {
    if (!view) return
    const before = effectSnapshotRef.current
    effectSnapshotRef.current = { exerciseId: view.exercise.id, statuses: effectStatuses(view.effects) }
    if (!before || before.exerciseId !== view.exercise.id || tab === "effects") return
    const notice = effectChangeNotice(before.statuses, view.effects, {
      username: view.username ?? "",
      canApprove: view.canApproveEffect,
      canSend: view.canSendApprovedEffect,
    })
    if (!notice) return
    notify("effects", notice)
    toast({
      title: notice,
      action: (
        <ToastAction altText="Open Red operations" onClick={() => setTab("effects")}>
          Open
        </ToastAction>
      ),
    })
  }, [view, tab, toast, notify])

  const pendingRoeCount = useMemo(
    () => (view?.roeViolations || []).filter((v) => v.status === "pending_review").length,
    [view?.roeViolations],
  )

  const seenDueQueuedIdsRef = useRef<Set<string>>(new Set())

  // Only what this person is expected to answer.
  const pendingNotifications = useMemo(() => {
    if (!view) return []
    const cell = view.cell === "admin" ? null : view.cell
    return (view.injects || []).filter(
      (inj) => inj.status === "delivered" && canAcknowledgeInject(cell === null, cell, inj) && !isInjectAcknowledged(inj, view.slots.length),
    )
  }, [view])
  const pendingNotificationCount = pendingNotifications.length

  const dueQueuedNotifications = useMemo(
    () =>
      view?.canManageClockAndInjects
        ? (view.injects || []).filter((inj) =>
            isQueuedNotificationDue(inj, clockDisplayMs, view.exercise.status),
          )
        : [],
    [view?.canManageClockAndInjects, view?.injects, view?.exercise.status, clockDisplayMs],
  )
  const dueQueuedNotificationCount = dueQueuedNotifications.length

  // Pop a toast notification instead of a top-of-page banner when pending notifications arrive
  useEffect(() => {
    if (!view || pendingNotifications.length === 0) return
    const unseen = pendingNotifications.filter((n) => !seenPendingNotifIdsRef.current.has(n.id))
    if (unseen.length === 0) return
    for (const n of unseen) seenPendingNotifIdsRef.current.add(n.id)
    const latest = unseen[0]!
    notify(latest.id, latest.title, latest.body.slice(0, 200))
    if (tab === "injects") return
    toast({
      title:
        unseen.length === 1
          ? `Notification: ${latest.title}`
          : `${unseen.length} team notifications awaiting acknowledgement`,
      description:
        unseen.length === 1
          ? latest.body.length > 140 ? `${latest.body.slice(0, 139).trimEnd()}…` : latest.body
          : `Latest: ${latest.title}`,
      action: (
        <ToastAction altText="Open Notifications" onClick={() => setTab("injects")}>
          Open
        </ToastAction>
      ),
    })
  }, [view, pendingNotifications, tab, toast, notify])
  useTitleCount(pendingNotificationCount + dueQueuedNotificationCount)

  // Pop a toast for White Cell / Control / Admin when a queued notification reaches its target send time
  useEffect(() => {
    if (!view?.canManageClockAndInjects || dueQueuedNotifications.length === 0) return
    const unseen = dueQueuedNotifications.filter((n) => !seenDueQueuedIdsRef.current.has(n.id))
    if (unseen.length === 0) return
    for (const n of unseen) seenDueQueuedIdsRef.current.add(n.id)
    const latest = unseen[0]!
    notify(latest.id, `Ready to send: ${latest.title}`)
    if (tab === "injects") return
    toast({
      title:
        unseen.length === 1
          ? `Ready to send (${formatOffset(latest.offsetMinutes ?? 0, view.dayMinutes)}): ${latest.title}`
          : `${unseen.length} queued notifications are due to send`,
      action: (
        <ToastAction altText="Open Notifications" onClick={() => setTab("injects")}>
          Review
        </ToastAction>
      ),
    })
  }, [view?.canManageClockAndInjects, view?.dayMinutes, dueQueuedNotifications, tab, toast, notify])

  const pendingEffectCount = useMemo(
    () => (view?.effects || []).filter((e) => e.status === "pending").length,
    [view?.effects],
  )
  const approvedEffectCount = useMemo(
    () => (view?.effects || []).filter((e) => e.status === "approved" && e.scheduledAtMs == null).length,
    [view?.effects],
  )

  async function runAction(key: string, fn: () => Promise<void>) {
    setBusy(key)
    try {
      await fn()
    } finally {
      setBusy(null)
    }
  }

  async function handleWizardCreated(result: ExerciseWizardCreatedResult) {
    setShowWizard(false)
    await Promise.all([loadList(), loadOptions(), loadScenariosAndGateways()])
    setSelectedId(result.exercise.id)
    await loadView(result.exercise.id)
    setTab(null)

    const results = result.slotResults || []
    if (result.jobId) {
      announceJobs()
      showSuccessToast(`${result.exercise.name} created`, "Deploys are starting in the background.")
      return
    }
    const failed = results.filter((r) => !r.ok)
    const queued = results.filter((r) => r.ok && r.queued).length
    const deploying = results.filter((r) => r.ok && !r.queued && r.action !== "sync_vms").length
    if (failed.length > 0) {
      showErrorToast(
        failed.map((f) => `${f.rangeId}: ${f.error}`).join("; "),
        `${result.exercise.name} was created, but not every range is ready`,
      )
    } else {
      showSuccessToast(
        `${result.exercise.name} created`,
        queued > 0
          ? `${plural(queued, "deploy")} will start once the Control Zone is ready and earlier deploys have made room.`
          : deploying > 0 ? `${deploying} range${deploying === 1 ? " is" : "s are"} deploying.` : undefined,
      )
    }
  }

  /** PATCH the exercise. Resolves to an error message, or null. */
  async function patchExercise(body: Record<string, unknown>, fallback: string): Promise<string | null> {
    const res = await fetch(`/api/exercise/${encodeURIComponent(selectedId)}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }).catch(() => null)
    if (!res?.ok) return errorFrom(res, fallback)
    await loadView(selectedId)
    return null
  }

  async function saveExercise(edit: ExerciseEdit): Promise<string | null> {
    const problem = await patchExercise({ ...edit }, "Could not save the exercise.")
    if (problem) return problem
    await loadList()
    showSuccessToast("Exercise saved")
    return null
  }

  async function deleteExercise(): Promise<string | null> {
    const res = await fetch(`/api/exercise/${encodeURIComponent(selectedId)}`, { method: "DELETE" }).catch(() => null)
    if (!res?.ok) return errorFrom(res, "Could not delete the exercise.")
    setEditing(false)
    setSelectedId("")
    await Promise.all([loadList(), loadOptions()])
    showSuccessToast("Exercise deleted")
    return null
  }

  async function controlClock(clockAction: "start" | "pause" | "resume" | "end" | "reset_clock", extra: Record<string, unknown> = {}) {
    if (!selectedId) return
    setClockBusy(`clock-${clockAction}`)
    try {
      const res = await fetch(`/api/exercise/${encodeURIComponent(selectedId)}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ clockAction, ...extra }),
      })
      const data = (await res.json().catch(() => ({}))) as {
        error?: string
        disconnectedBlueConsoles?: number
        warning?: string
        preflight?: PreflightResult
      }
      if (!res.ok) {
        if (data.preflight) return data.preflight
        showErrorToast(data.error || "Could not update exercise clock.")
        return
      }
      await loadView(selectedId)
      if (data.warning) showErrorToast(data.warning, "Check Caldera")
      if (clockAction === "pause") {
        const cut = data.disconnectedBlueConsoles ?? 0
        showSuccessToast(
          "Exercise paused",
          cut > 0
            ? `Blue cell lost VM access. ${cut} open console${cut === 1 ? " was" : "s were"} closed.`
            : "Blue cell has no VM access until you resume.",
        )
      } else {
        showSuccessToast(
          { start: "Exercise started", resume: "Exercise resumed", end: "Exercise ended", reset_clock: "Clock reset" }[
            clockAction
          ],
        )
      }
    } finally {
      setClockBusy(null)
    }
  }

  /** The kill switch: every team's Caldera operations, whichever tab is open. */
  async function stopAllAttacks() {
    if (!view) return
    setStoppingAll(true)
    try {
      let stopped = 0
      const problems: string[] = []
      await Promise.all(
        view.slots.map(async (slot) => {
          const res = await fetch(
            `/api/exercise/${encodeURIComponent(selectedId)}/slots/${encodeURIComponent(slot.id)}/caldera`,
            {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ action: "kill_all" }),
            },
          ).catch(() => null)
          const data = (await res?.json().catch(() => ({}))) as
            | { killed?: string[]; errors?: string[]; error?: string }
            | undefined
          stopped += data?.killed?.length ?? 0
          if (!res?.ok) problems.push(`${slot.name}: ${data?.error || data?.errors?.[0] || "Caldera did not answer."}`)
        }),
      )
      calderaCacheRef.current.clear()
      await loadView(selectedId)
      if (calderaOnScreen) void loadCaldera(selectedId, slotId, { fresh: true })
      if (problems.length > 0) showErrorToast(problems.join(" "), "Not every operation stopped")
      else showSuccessToast(`${plural(stopped, "operation")} stopped`)
    } finally {
      setStoppingAll(false)
    }
  }

  async function deployControlZone() {
    await runAction("deploy-control-zone", async () => {
      const res = await fetch("/api/exercise/control-zone", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          rangeId: setupOptions?.controlZone.suggestedNewRangeId || "CTRL1",
          blueprintId: setupOptions?.controlZone.blueprintId || undefined,
          exerciseId: selectedId || undefined,
        }),
      })
      const data = (await res.json().catch(() => ({}))) as { rangeId?: string; error?: string }
      if (!res.ok || !data.rangeId) {
        showErrorToast(data.error || "Could not deploy the Control Zone.")
        return
      }
      calderaCacheRef.current.clear()
      await Promise.all([loadOptions(), loadView(selectedId)])
      showSuccessToast(`${data.rangeId} is deploying`, "LUX connects to Caldera when it finishes.")
    })
  }

  async function saveCaldera(key: string, body: Record<string, unknown>, done: string): Promise<boolean> {
    let ok = false
    await runAction(key, async () => {
      const problem = await patchExercise(body, "Could not save the Caldera connection.")
      if (problem) {
        showErrorToast(problem)
        return
      }
      ok = true
      calderaCacheRef.current.clear()
      if (slotId) void loadCaldera(selectedId, slotId, { fresh: true })
      showSuccessToast(done)
    })
    return ok
  }

  function attachControlZone(rangeId: string | null) {
    // The server drops the old range's URL, key, and VM, then finds the new ones.
    void saveCaldera(
      "attach-control-zone",
      rangeId
        ? { controlRangeId: rangeId }
        : { controlRangeId: null, controlCalderaUrl: null, controlCalderaApiKey: null, controlCalderaVmProxmoxId: null },
      rangeId ? `${rangeId} attached` : "Control Zone detached",
    )
  }

  function saveCalderaConnection(input: CalderaConnectionInput): Promise<boolean> {
    return saveCaldera(
      "save-caldera",
      {
        controlCalderaUrl: input.url,
        controlCalderaApiKey: input.apiKey,
        controlCalderaTransport: input.transport,
        controlCalderaVmProxmoxId: input.vmProxmoxId,
      },
      "Caldera connection saved",
    )
  }

  async function addTeam(input: NewTeamInput): Promise<boolean> {
    let added = false
    await runAction("add-slot", async () => {
      const slotsUrl = `/api/exercise/${encodeURIComponent(selectedId)}/slots`
      const res = await fetch(slotsUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: input.name,
          rangeId: input.rangeId,
          blueprintId: input.blueprintId,
          hotcloneSourceId: input.hotcloneSourceId,
        }),
      })
      const data = (await res.json().catch(() => ({}))) as { error?: string; slot?: ExerciseSlot }
      if (!res.ok) {
        showErrorToast(data.error || "Could not add the team.")
        return
      }
      added = true
      if (input.mode === "existing" && data.slot) {
        await fetch(`${slotsUrl}/${encodeURIComponent(data.slot.id)}`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action: "sync_vms" }),
        }).catch(() => null)
      }
      await Promise.all([loadView(selectedId), loadOptions()])
      showSuccessToast(`${input.name} added`)
    })
    return added
  }

  async function renameTeam(slotId: string, name: string): Promise<boolean> {
    let ok = false
    await runAction(`slot-${slotId}-rename`, async () => {
      const res = await fetch(
        `/api/exercise/${encodeURIComponent(selectedId)}/slots/${encodeURIComponent(slotId)}`,
        { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name }) },
      ).catch(() => null)
      if (!res?.ok) {
        showErrorToast(await errorFrom(res, "Could not rename the team."))
        return
      }
      ok = true
      await loadView(selectedId)
    })
    return ok
  }

  const loadEmulationStatus = useCallback(async (exerciseId: string, forSlot: string, fresh = false) => {
    if (!exerciseId || !forSlot) return
    const seq = ++emulationRequestSeqRef.current
    setEmulationLoading(true)
    try {
      const res = await fetch(
        `/api/exercise/${encodeURIComponent(exerciseId)}/slots/${encodeURIComponent(forSlot)}/emulation${fresh ? "?fresh=1" : ""}`,
      )
      const data = (await res.json().catch(() => ({}))) as { status?: SlotEmulationStatus; error?: string }
      if (seq === emulationRequestSeqRef.current && res.ok && data.status) {
        setEmulationStatus(data.status)
      }
    } finally {
      if (seq === emulationRequestSeqRef.current) setEmulationLoading(false)
    }
  }, [])

  const emulationSlot = view?.slots.find((s) => s.id === slotId)
  const emulationDeployed =
    !!emulationSlot && isSlotDeployed(emulationSlot, view!.vms.filter((vm) => vm.slotId === emulationSlot.id).length)

  // One team's status is never shown under another's name.
  useEffect(() => {
    emulationRequestSeqRef.current++
    setEmulationStatus(null)
    setEmulationLoading(false)
  }, [selectedId, slotId])

  useEffect(() => {
    if (tab !== "emulation" || !selectedId || !slotId || !view?.canSeeGrading || !emulationDeployed) return
    void loadEmulationStatus(selectedId, slotId)
  }, [tab, selectedId, slotId, emulationDeployed, view?.canSeeGrading, loadEmulationStatus])

  /** Run one action on each team in turn. */
  async function slotLifecycle(slotIds: readonly string[], action: SlotAction) {
    const teams = (view?.slots ?? []).filter((s) => slotIds.includes(s.id))
    if (!selectedId || teams.length === 0) return
    if (runsInBackground(action, teams.length)) {
      await runAction(`slots-${action}`, async () => {
        try {
          await startBackgroundSlotJob(selectedId, action, teams.map((s) => s.id))
        } catch (err) {
          showErrorToast(err instanceof Error ? err.message : "That did not work.", "Action failed")
        }
      })
      return
    }
    await runAction(teams.length === 1 ? `slot-${teams[0]!.id}-${action}` : `slots-${action}`, async () => {
      const problems: string[] = []
      let vmCount = 0
      let queued = false
      for (const slot of teams) {
        const res = await fetch(
          `/api/exercise/${encodeURIComponent(selectedId)}/slots/${encodeURIComponent(slot.id)}`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ action }),
          },
        ).catch(() => null)
        if (!res?.ok) {
          problems.push(`${slot.name}: ${await errorFrom(res, "That did not work.")}`)
          continue
        }
        const data = (await res.json().catch(() => ({}))) as { synced?: unknown[]; missing?: boolean; queued?: boolean }
        if (data.queued) queued = true
        if (data.missing) problems.push(`${slot.name}: ${slot.rangeId} is not on Ludus. Deploy it to use this team.`)
        vmCount += data.synced?.length ?? 0
      }
      await Promise.all([loadView(selectedId), loadOptions()])
      if (problems.length > 0) {
        showErrorToast(problems.join(" "), action === "sync_vms" ? "Range not found" : "Action failed")
      } else if (queued) {
        showSuccessToast("Deploy queued", "It starts by itself once the Control Zone is ready and earlier deploys have made room.")
      } else {
        showSuccessToast(
          action === "sync_vms" ? `Found ${plural(vmCount, "VM")}` : SLOT_ACTION_DONE[action],
        )
      }
    })
  }

  async function handleEmulationEnableTesting(slotId: string) {
    if (!selectedId) return
    await runAction(`emul-testing-${slotId}`, async () => {
      const res = await fetch(
        `/api/exercise/${encodeURIComponent(selectedId)}/slots/${encodeURIComponent(slotId)}/emulation`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action: "enable_testing" }),
        },
      )
      const data = (await res.json().catch(() => ({}))) as { error?: string; alreadyEnabled?: boolean }
      if (!res.ok) {
        showErrorToast(data.error || "Could not enable testing mode.")
        return
      }
      await Promise.all([loadView(selectedId), loadEmulationStatus(selectedId, slotId)])
      showSuccessToast(
        data.alreadyEnabled ? "Testing mode already active" : "Testing mode enabled (no external Internet)",
      )
    })
  }

  async function handleRestartFakeInternet(slotId: string) {
    if (!selectedId) return
    await runAction(`emul-restart-inet-${slotId}`, async () => {
      const res = await fetch(
        `/api/exercise/${encodeURIComponent(selectedId)}/slots/${encodeURIComponent(slotId)}/emulation`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action: "restart_fake_internet" }),
        },
      )
      const data = (await res.json().catch(() => ({}))) as { error?: string }
      if (!res.ok) {
        showErrorToast(data.error || "Could not restart the fake internet.")
        return
      }
      await loadEmulationStatus(selectedId, slotId)
      showSuccessToast("Fake internet restarted")
    })
  }

  async function handlePublishCustomSite(
    slotId: string,
    payload: { domain: string; title: string; headline: string; body: string },
  ): Promise<boolean> {
    if (!selectedId) return false
    let ok = false
    await runAction(`emul-publish-${slotId}`, async () => {
      const res = await fetch(
        `/api/exercise/${encodeURIComponent(selectedId)}/slots/${encodeURIComponent(slotId)}/emulation`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action: "publish_custom_site", ...payload }),
        },
      )
      const data = (await res.json().catch(() => ({}))) as { error?: string; domain?: string }
      if (!res.ok) {
        showErrorToast(data.error || "Could not add that website.")
        return
      }
      ok = true
      await loadEmulationStatus(selectedId, slotId)
      showSuccessToast(`https://${data.domain || payload.domain}/ is live`)
    })
    return ok
  }

  async function handleWorkstationEmulationAction(
    slotId: string,
    payload: WorkstationActionPayload,
  ): Promise<boolean> {
    if (!selectedId) return false
    let ok = false
    await runAction(`emul-ws-${payload.vmProxmoxId}-${payload.action}`, async () => {
      const res = await fetch(
        `/api/exercise/${encodeURIComponent(selectedId)}/slots/${encodeURIComponent(slotId)}/emulation`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
        },
      )
      const data = (await res.json().catch(() => ({}))) as { error?: string; account?: string }
      if (!res.ok) {
        showErrorToast(data.error || `Workstation emulation ${payload.action} failed.`)
        return
      }
      ok = true
      await loadEmulationStatus(selectedId, slotId)
      showSuccessToast(
        payload.action === "set_user"
          ? `Restarting. It will sign in as ${data.account}.`
          : payload.action === "stop"
          ? "User emulation paused"
          : payload.action === "start"
            ? "User emulation started"
            : "GHOSTS emulation profile updated",
      )
    })
    return ok
  }

  async function removeTeam(slotId: string) {
    await runAction(`slot-${slotId}-remove`, async () => {
      const res = await fetch(
        `/api/exercise/${encodeURIComponent(selectedId)}/slots/${encodeURIComponent(slotId)}`,
        { method: "DELETE" },
      ).catch(() => null)
      if (!res?.ok) {
        showErrorToast(await errorFrom(res, "Could not remove the team."))
        return
      }
      await Promise.all([loadView(selectedId), loadOptions()])
      showSuccessToast("Team removed")
    })
  }

  /** Show the move at once, then save it. A failed save puts the user back. */
  async function moveMember(username: string, target: CellBoardTarget) {
    if (!view) return
    const exerciseId = view.exercise.id
    const key = username.toLowerCase()
    const same = (m: ExerciseMember) => m.username.toLowerCase() === key
    const before = view.members.find(same)
    const place = (member: ExerciseMember | undefined) =>
      setView((current) =>
        current?.exercise.id === exerciseId
          ? { ...current, members: [...current.members.filter((m) => !same(m)), ...(member ? [member] : [])] }
          : current,
      )
    // A view that is still loading holds the old assignment.
    viewAbortRef.current?.abort()
    viewRequestSeqRef.current++
    setPendingMembers((current) => new Set(current).add(key))
    place(target ? { ...before, exerciseId, username, ...target } : undefined)

    const url = `/api/exercise/${encodeURIComponent(exerciseId)}/members`
    const res = await (
      target
        ? fetch(url, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ username, ...target }),
          })
        : fetch(`${url}?username=${encodeURIComponent(username)}`, { method: "DELETE" })
    ).catch(() => null)
    if (!res?.ok) {
      place(before)
      showErrorToast(await errorFrom(res, "Could not move that user."), `${username} was not moved`)
    }
    setPendingMembers((current) => {
      const next = new Set(current)
      next.delete(key)
      return next
    })
  }

  async function mapVm(input: { slotId: string; proxmoxId: number; name: string; cell: ExerciseVmCell }) {
    await runAction("add-vm", async () => {
      const res = await fetch(`/api/exercise/${encodeURIComponent(selectedId)}/vms`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(input),
      }).catch(() => null)
      if (!res?.ok) {
        showErrorToast(await errorFrom(res, "Could not add that VM."))
        return
      }
      await loadView(selectedId)
      showSuccessToast(`${input.name} added`)
    })
  }

  async function removeVm(vm: ExerciseVmView) {
    await runAction(`rm-vm-${vm.proxmoxId}`, async () => {
      const res = await fetch(
        `/api/exercise/${encodeURIComponent(selectedId)}/vms?proxmoxId=${vm.proxmoxId}`,
        { method: "DELETE" },
      ).catch(() => null)
      if (!res?.ok) {
        showErrorToast(await errorFrom(res, "Could not take that VM out."))
        return
      }
      await Promise.all([loadView(selectedId), loadOptions()])
      showSuccessToast(`${vm.name} left out`, "Add it back under Teams & users.")
    })
  }

  async function powerVm(vm: ExerciseVmView, action: VmPowerAction) {
    await runAction(`power-${vm.proxmoxId}-${action}`, async () => {
      const res = await fetch(`/api/exercise/${encodeURIComponent(selectedId)}/vms/${vm.proxmoxId}/power`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action }),
      }).catch(() => null)
      if (!res?.ok) {
        showErrorToast(await errorFrom(res, "VM power action failed."), vm.name)
        return
      }
      showSuccessToast(
        { start: `Starting ${vm.name}`, shutdown: `Shutting down ${vm.name}`, reboot: `Restarting ${vm.name}`, reset: `Restarting ${vm.name}`, stop: `${vm.name} powered off` }[action],
      )
      await loadView(selectedId)
    })
  }

  async function proposeCatalogEffect(input: {
    slotId: string | null
    catalogId: string
    label?: string
    mitreTactic?: string | null
    mitreTechnique?: string | null
    targetProxmoxId: number | null
    params?: Record<string, string>
    byHand?: boolean
  }): Promise<boolean> {
    if (!selectedId) return false
    let queued = false
    await runAction("choose-effect", async () => {
      const res = await fetch(`/api/exercise/${encodeURIComponent(selectedId)}/effects`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(input),
      }).catch(() => null)
      const data = (await res?.json().catch(() => ({}))) as { error?: string } | undefined
      if (!res?.ok) {
        showErrorToast(data?.error || "Could not propose that attack.")
        return
      }
      queued = true
      await loadView(selectedId)
      showSuccessToast("Sent for approval")
    })
    return queued
  }

  async function proposeCalderaAbility(input: {
    slotId: string | null
    abilityId: string
    agentPaw: string
  }) {
    if (!selectedId) return
    await runAction("choose-caldera-ability", async () => {
      const res = await fetch(`/api/exercise/${encodeURIComponent(selectedId)}/effects`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          slotId: input.slotId,
          catalogId: `caldera:${input.abilityId}`,
          calderaAbilityId: input.abilityId,
          calderaAgentPaw: input.agentPaw,
        }),
      })
      const data = (await res.json().catch(() => ({}))) as { error?: string; effect?: ExerciseEffect }
      if (!res.ok) {
        showErrorToast(data.error || "Could not propose that ability.")
        return
      }
      await loadView(selectedId)
      showSuccessToast("Sent for approval", data.effect?.label)
    })
  }

  async function handleEffectAction(effectId: string, action: "approve" | "reject" | "send" | "kill", note?: string) {
    if (!selectedId) return
    await runAction(`effect-${effectId}-${action}`, async () => {
      const res = await fetch(
        `/api/exercise/${encodeURIComponent(selectedId)}/effects/${encodeURIComponent(effectId)}`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action, note }),
        },
      )
      const data = (await res.json().catch(() => ({}))) as {
        error?: string
        effect?: ExerciseEffect
        warning?: string
        dispatchedViaCaldera?: boolean
      }
      if (!res.ok) {
        showErrorToast(data.error || `Could not ${action === "send" ? "run" : action === "kill" ? "stop" : action} that attack.`)
        await loadView(selectedId)
        return
      }
      await Promise.all([
        loadView(selectedId),
        calderaOnScreen ? loadCaldera(selectedId, slotId, { fresh: true }) : Promise.resolve(),
      ])
      if (action === "approve") {
        showSuccessToast("Attack approved", "Red cell can run it now.")
      } else if (action === "send") {
        showSuccessToast(
          data.dispatchedViaCaldera
            ? "Sent to Caldera"
            : data.effect && effectIsDelivery(data.effect) ? "File delivered" : "Marked as done",
        )
      } else if (action === "reject") {
        showSuccessToast("Attack rejected")
      } else if (data.warning) {
        showErrorToast(data.warning, "Marked stopped in LUX only")
      } else {
        showSuccessToast("Attack stopped")
      }
    })
  }

  async function handleCalderaAction(
    slotId: string,
    action: "start_manual_operation" | "sync_pending_links" | "import_link" | "kill" | "kill_all",
    opts?: {
      adversaryId?: string
      operationId?: string
      linkId?: string
      group?: string
      targetPaws?: string[]
    },
  ) {
    if (!selectedId || !slotId) return
    await runAction(`caldera-${action}-${opts?.operationId || opts?.linkId || "slot"}`, async () => {
      const res = await fetch(
        `/api/exercise/${encodeURIComponent(selectedId)}/slots/${encodeURIComponent(slotId)}/caldera`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action,
            adversaryId: opts?.adversaryId,
            operationId: opts?.operationId,
            linkId: opts?.linkId,
            group: opts?.group,
            targetPaws: opts?.targetPaws,
          }),
        },
      )
      const data = (await res.json().catch(() => ({}))) as {
        error?: string
        imported?: unknown[]
        killed?: string[]
        alreadyImported?: boolean
        operation?: { name?: string }
      }
      if (!res.ok) {
        showErrorToast(data.error || "Caldera did not do that.")
        return
      }
      await Promise.all([loadView(selectedId), loadCaldera(selectedId, slotId, { fresh: true })])
      if (action === "sync_pending_links") {
        showSuccessToast(`${plural(data.imported?.length ?? 0, "step")} sent for approval`)
      } else if (action === "import_link") {
        showSuccessToast(
          data.alreadyImported ? "Already waiting for approval" : "Sent for approval",
        )
      } else if (action === "kill_all") {
        showSuccessToast(`${plural(data.killed?.length ?? 0, "operation")} stopped`)
      } else if (action === "kill") {
        showSuccessToast("Operation stopped")
      } else {
        const count = data.imported?.length ?? 0
        showSuccessToast(
          `${data.operation?.name || "Operation"} started`,
          count > 0
            ? `${plural(count, "step")} sent for approval.`
            : "Each step waits for white cell approval.",
        )
      }
    })
  }

  async function fetchCalderaLinkOutput(slotId: string, operationId: string, linkId: string) {
    if (!selectedId) {
      return { ok: false, stdout: "", stderr: "", exitCode: null, error: "No exercise selected." }
    }
    const res = await fetch(
      `/api/exercise/${encodeURIComponent(selectedId)}/slots/${encodeURIComponent(slotId)}/caldera`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "link_result", operationId, linkId }),
      },
    )
    const data = (await res.json().catch(() => ({}))) as {
      stdout?: string
      stderr?: string
      exitCode?: number | null
      error?: string
    }
    if (!res.ok) {
      return {
        ok: false,
        stdout: "",
        stderr: "",
        exitCode: null,
        error: data.error || `HTTP ${res.status}`,
      }
    }
    return {
      ok: true,
      stdout: data.stdout || "",
      stderr: data.stderr || "",
      exitCode: data.exitCode ?? null,
    }
  }

  async function createNotification(input: {
    slotId: string | null
    title: string
    body: string
    audience: ExerciseInjectAudience
    deliverImmediately: boolean
    offsetMinutes?: number | null
  }): Promise<boolean> {
    if (!selectedId) return false
    let ok = false
    await runAction("create-inject", async () => {
      const res = await fetch(`/api/exercise/${encodeURIComponent(selectedId)}/injects`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(input),
      })
      const data = (await res.json().catch(() => ({}))) as { error?: string }
      if (!res.ok) {
        showErrorToast(data.error || "Could not send notification.")
        return
      }
      ok = true
      await loadView(selectedId)
      showSuccessToast(input.deliverImmediately ? "Notification sent" : "Notification saved")
    })
    return ok
  }

  async function updateNotification(
    injectId: string,
    action: "deliver" | "cancel" | "acknowledge" | "rescind_ack",
    teamSlotId?: string,
  ) {
    if (!selectedId) return
    await runAction(`inject-${injectId}-${action}`, async () => {
      const res = await fetch(`/api/exercise/${encodeURIComponent(selectedId)}/injects`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ injectId, action, slotId: teamSlotId }),
      })
      if (!res.ok) {
        const d = (await res.json().catch(() => ({}))) as { error?: string }
        showErrorToast(d.error || "Could not update notification.")
        return
      }
      await loadView(selectedId)
      if (action === "acknowledge") showSuccessToast("Marked as read")
      else if (action === "rescind_ack") showSuccessToast("Marked as unread")
      else if (action === "deliver") showSuccessToast("Notification sent")
      else showSuccessToast("Notification cancelled")
    })
  }

  async function saveScenarioVersion(yamlContent: string, opts?: { status?: "draft" | "in_review" | "approved" }) {
    await runAction("save-scenario", async () => {
      const res = await fetch("/api/exercise/scenarios", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ yamlContent, status: opts?.status ?? "approved" }),
      })
      const data = (await res.json().catch(() => ({}))) as { error?: string; scenario?: ExerciseScenarioRecord }
      if (!res.ok) {
        showErrorToast(data.error || "Invalid scenario YAML.")
        throw new Error(data.error || "Invalid scenario YAML.")
      }
      await Promise.all([loadScenariosAndGateways(), loadOptions()])
      showSuccessToast(
        `Saved ${data.scenario?.name || "scenario"} v${data.scenario?.version ?? 1}`,
        data.scenario?.status === "archived"
          ? "Saved as archived."
          : "Ready to attach to any draft or paused exercise.",
      )
    })
  }

  async function sampleAdded(scenario: ExerciseScenarioRecord) {
    await Promise.all([loadScenariosAndGateways(), loadOptions()])
    showSuccessToast(`${scenario.name} added`, "It is ready to attach.")
  }

  async function reviewScenario(scenarioId: string, status: ExerciseScenarioStatus) {
    await runAction(`review-${scenarioId}`, async () => {
      const res = await fetch("/api/exercise/scenarios", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "review", scenarioId, status }),
      })
      if (!res.ok) {
        const d = (await res.json().catch(() => ({}))) as { error?: string }
        showErrorToast(d.error || "Could not update scenario status.")
        return
      }
      await Promise.all([loadScenariosAndGateways(), loadOptions(), selectedId ? loadView(selectedId) : Promise.resolve()])
      showSuccessToast(status === "archived" ? "Scenario archived" : "Scenario updated")
    })
  }

  async function attachScenario(scenarioId: string | null) {
    if (!selectedId) return
    await runAction("attach-scenario", async () => {
      const res = await fetch(`/api/exercise/${encodeURIComponent(selectedId)}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ scenarioId }),
      })
      if (!res.ok) {
        const d = (await res.json().catch(() => ({}))) as { error?: string }
        showErrorToast(d.error || "Could not change the scenario.")
        return
      }
      await loadView(selectedId)
      showSuccessToast(
        scenarioId ? "Scenario changed" : "Using the built-in catalog",
      )
    })
  }

  async function registerGateway(name: string) {
    await runAction("create-gw", async () => {
      const res = await fetch("/api/exercise/gateways", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "create", name }),
      })
      const data = (await res.json().catch(() => ({}))) as { token?: string; error?: string }
      if (!res.ok) {
        showErrorToast(data.error || "Could not register gateway.")
        throw new Error(data.error || "Could not register gateway.")
      }
      setCreatedGatewayToken(data.token || null)
      await loadScenariosAndGateways()
      showSuccessToast("Gateway registered", "Copy its token now. LUX shows it once.")
    })
  }

  async function toggleGatewayPlug(gatewayId: string, action: "unplug" | "replug") {
    await runAction(`gw-${gatewayId}`, async () => {
      const res = await fetch("/api/exercise/gateways", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action, gatewayId }),
      })
      if (!res.ok) {
        const d = (await res.json().catch(() => ({}))) as { error?: string }
        showErrorToast(d.error || "Could not update gateway state.")
        return
      }
      await loadScenariosAndGateways()
      showSuccessToast(action === "unplug" ? "Gateway unplugged" : "Gateway reconnected")
    })
  }

  async function decideProposal(proposalId: string, decision: "accept" | "reject") {
    await runAction(`prop-${proposalId}`, async () => {
      const res = await fetch("/api/exercise/gateways", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "decide_proposal", proposalId, decision }),
      })
      if (!res.ok) {
        const d = (await res.json().catch(() => ({}))) as { error?: string }
        showErrorToast(d.error || "Could not decide proposal.")
        return
      }
      await loadScenariosAndGateways()
      if (selectedId) await loadView(selectedId)
      showSuccessToast(decision === "accept" ? "Proposal accepted" : "Proposal rejected")
    })
  }

  function handleCopyText(label: string, value: string) {
    if (typeof navigator !== "undefined" && navigator.clipboard) {
      void navigator.clipboard.writeText(value).then(
        () => showSuccessToast(`Copied ${label}`),
        () => showErrorToast(`Could not copy ${label}`),
      )
    }
  }

  const injectTemplates = setupOptions?.injectTemplates || EXERCISE_INJECT_TEMPLATES
  const controlZoneState = view?.controlZone?.state ?? "unknown"
  const calderaMissing =
    view?.exercise.redOpsMode !== "manual" &&
    // An older range can carry its own Caldera VM.
    !caldera?.configured &&
    !isExerciseControlZoneReady(view?.controlZone) &&
    controlZoneState !== "unknown"

  function viewActiveScenario() {
    const saved = scenarios.find((s) => s.id === view?.exercise.scenarioId)
    if (saved) setViewedScenario(viewedSavedScenario(saved))
    else if (view?.activeScenario) showErrorToast("Try again in a moment.", "The scenario is still loading")
    else setViewedScenario("built-in")
  }

  const flow = useMemo<ExerciseFlow | null>(
    () =>
      view && {
        exercise: view.exercise,
        slots: view.slots,
        catalog: view.catalog,
        dayMinutes: view.dayMinutes ?? null,
        scoring: view.scoring ?? null,
        events: view.effectEvents ?? [],
        canChoose: view.canChooseEffect,
        canApprove: view.canApproveEffect,
        canSend: view.canSendApprovedEffect,
        team,
        nowMs,
        refresh: refreshView,
      },
    [view, team, nowMs, refreshView],
  )
  const openReports = view?.canSeeGrading ? (view.submissions ?? []).filter((s) => s.status === "open").length : 0
  const pendingGateway = gatewayProposals.filter((p) => p.status === "pending").length
  const gradingHref = (forTeam?: string) =>
    `/exercise/grading?exerciseId=${encodeURIComponent(selectedId)}${forTeam ? `&team=${encodeURIComponent(forTeam)}` : ""}`
  const oneTeamOnly = ONE_TEAM_TABS.includes(tab)
  const teamMatters = tab !== "live" && tab !== "setup" && tab !== "scenarios" && tab !== "gateway"

  return (
    <div className="space-y-6">
      {loadError && (
        <div className={cn("rounded-md border px-3 py-2 text-sm", statusSurface("error"), "text-foreground")}>
          {loadError}
        </div>
      )}

      {/* ── TOP CONTROL BAR ─────────────────────────────────────────────────── */}
      {!showWizard && (
        <div className="flex flex-wrap items-end justify-between gap-4">
          <div className="flex flex-wrap items-end gap-3">
            {exercises.length > 0 && (
              <div className="space-y-1.5">
                <Label htmlFor="exercise-exercise">Exercise</Label>
                <select
                  id="exercise-exercise"
                  className={cn(SELECT_CLASS, "min-w-[260px] max-w-md")}
                  value={selectedId}
                  onChange={(e) => {
                    setShowWizard(false)
                    setSelectedId(e.target.value)
                    setTeam("")
                  }}
                >
                  {exercises.map((exercise) => (
                    <option key={exercise.id} value={exercise.id}>
                      {exercise.name}
                    </option>
                  ))}
                </select>
              </div>
            )}

            {view?.canManageScenarios && (
              <Button type="button" variant="outline" onClick={() => setEditing(true)}>
                <Pencil /> Edit
              </Button>
            )}

            {isAdmin && (
              <Button
                type="button"
                variant={exercises.length > 0 ? "outline" : "default"}
                onClick={() => {
                  setLoadError(null)
                  setShowWizard(true)
                  void loadOptions()
                }}
              >
                <Plus /> New exercise
              </Button>
            )}
          </div>

          {view && (
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-xs text-muted-foreground">{CELL_LABEL[view.cell]}</span>
              {view.canManageScenarios && (
                <Button type="button" size="sm" variant="ghost" onClick={viewActiveScenario}>
                  Scenario: {view.activeScenario?.name ?? "built-in catalog"}
                </Button>
              )}
              {!view.canManageScenarios && view.activeScenario && (
                <span className="text-xs text-muted-foreground">Scenario: {view.activeScenario.name}</span>
              )}
              <span role="status">
                <Badge className={statusBadge(STATUS_BADGE[view.exercise.status].tone)}>
                  {STATUS_BADGE[view.exercise.status].label}
                </Badge>
              </span>
              {view.exercise.status !== "draft" && (
                <ExerciseClock anchor={clock} dayMinutes={view.dayMinutes} />
              )}
              {view.canManageClock && !closure && (
                <div className="flex items-center gap-1">
                  {view.exercise.status === "running" ? (
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      disabled={clockBusy !== null}
                      onClick={() => setPausing(true)}
                    >
                      Pause
                    </Button>
                  ) : // The launch checklist has the Start button for a draft.
                  view.exercise.status === "draft" && view.canControl ? null : (
                    <Button
                      type="button"
                      size="sm"
                      variant={view.exercise.status === "ended" ? "outline" : "default"}
                      disabled={clockBusy !== null}
                      onClick={() => (view.exercise.status === "paused" ? void controlClock("resume") : setStarting(true))}
                    >
                      {{ draft: "Start", paused: "Resume", ended: "Start again" }[view.exercise.status]}
                    </Button>
                  )}
                  {(view.exercise.status === "running" || view.exercise.status === "paused") && (
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      disabled={clockBusy !== null}
                      onClick={() =>
                        confirm(
                          view.exercise.redOpsMode === "caldera"
                            ? "End the exercise? This stops the clock, automatic grading, and every Caldera operation."
                            : "End the exercise? This stops the clock and automatic grading.",
                          () => void controlClock("end"),
                        )
                      }
                    >
                      End
                    </Button>
                  )}
                </div>
              )}
              {view.canManage && closeView && !closure && view.exercise.status !== "draft" && (
                <CloseExerciseButton exercise={view.exercise} slots={view.slots} />
              )}
              {view.canKillCaldera &&
                view.exercise.redOpsMode !== "manual" &&
                liveExercise &&
                !calderaMissing &&
                view.slots.length > 0 && (
                  <Button
                    type="button"
                    size="sm"
                    variant="destructive"
                    disabled={stoppingAll}
                    onClick={() =>
                      confirm(
                        `Stop every Caldera operation against ${
                          view.slots.length === 1 ? view.slots[0]!.name : "all teams"
                        }? Attacks waiting for approval or to be run are cancelled too.`,
                        () => void stopAllAttacks(),
                      )
                    }
                  >
                    {stoppingAll ? "Stopping…" : "Stop all attacks"}
                  </Button>
                )}
              {view.canSeeGrading && (
                <Button
                  asChild
                  variant="outline"
                  size="sm"
                  className={cn(pendingRoeCount > 0 && cn("border", statusSurface("warning")))}
                >
                  <Link
                    href={gradingHref(team)}
                    className="flex items-center gap-1.5"
                  >
                    Grading
                    {pendingRoeCount > 0 && (
                      <Badge className={cn("px-1.5 py-0 text-[10px]", statusBadge("warning"))}>
                        {pendingRoeCount} to review
                      </Badge>
                    )}
                  </Link>
                </Button>
              )}
            </div>
          )}
        </div>
      )}

      <ConfirmBar pending={pendingAction} onConfirm={commitConfirm} onCancel={cancelConfirm} />

      {/* ── GUIDED NEW EXERCISE WIZARD ──────────────────────────────────────── */}
      {isAdmin && showWizard && (
        setupOptions ? (
          <ExerciseSetupWizard
            options={setupOptions}
            onCreated={handleWizardCreated}
            onCancel={exercises.length > 0 ? () => setShowWizard(false) : undefined}
            onRefreshOptions={loadOptions}
          />
        ) : (
          <Card>
            <CardContent className="flex items-center gap-2 py-8 text-sm text-muted-foreground">
              <Loader2 className="h-4 w-4 animate-spin" />
              Loading Ludus blueprints, ranges, and users…
            </CardContent>
          </Card>
        )
      )}

      {!showWizard && listLoaded && exercises.length === 0 && !isAdmin && (
        <p className="text-sm text-muted-foreground">No exercise is assigned to this account.</p>
      )}

      {/* ── ACTIVE EXERCISE WORKSPACE ───────────────────────────────────────── */}
      {!showWizard && view && (
        <MemberNamesContext.Provider value={view.displayNames ?? {}}>
          <ExerciseFlowContext.Provider value={flow}>
          {!closure && <FlowBanner exercise={view.exercise} slots={view.slots} cell={view.cell} onEdit={view.canManageClock ? () => setPausing(true) : undefined} />}
          {view.canManage && (
            <PlatformStatus
              exerciseId={view.exercise.id}
              slots={view.slots}
              onChanged={() => void Promise.all([loadView(view.exercise.id, { background: true }), loadList()])}
            />
          )}
          {closure && (
            <ClosedExercise
              exerciseId={view.exercise.id}
              closure={closure}
              staff={view.canSeeGrading && !view.memberSlotId}
              canRelease={view.canControl}
              onChanged={() => void reloadClosure()}
              onOpen={(id) => void loadList().then(() => setSelectedId(id))}
            />
          )}
          {view.canControl && !closure && (
            <ExerciseLaunchChecklist
              exercise={view.exercise}
              controlZone={view.controlZone}
              slots={view.slots}
              vms={view.vms}
              members={view.members}
              setupOptions={setupOptions}
              canManage={view.canManage}
              canManageClock={view.canManageClock}
              busy={busy ?? clockBusy}
              onJumpToSetup={() => setTab("setup")}
              onProvisionSlots={(ids) => void slotLifecycle(ids, "provision")}
              onSyncAllSlots={() => void slotLifecycle(view.slots.map((s) => s.id), "sync_vms")}
              onSnapshotSlots={(ids) => void slotLifecycle(ids, "clean_snapshot")}
              onStartExercise={() => setStarting(true)}
              onDeployControlZone={() => void deployControlZone()}
              onAttachControlZone={attachControlZone}
            />
          )}

          {/* At least a screen tall, so switching to a shorter tab cannot pull the page out from under the pointer. */}
          <Tabs
            hidden={!!closure}
            value={tab}
            onValueChange={(next) => setTab(next as TabId)}
            className="min-h-[calc(100dvh-4rem)] space-y-6"
          >
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border pb-2">
          <TabsList className="flex h-auto flex-wrap justify-start gap-2 rounded-none bg-transparent p-0">
            <TabsTrigger value="vms" className={TAB_CLASS}>
              VMs
            </TabsTrigger>
            {view.canSeeGrading && (
              <TabsTrigger value="live" className={TAB_CLASS}>
                Live
              </TabsTrigger>
            )}
            {view.canSeeEffects && (
              <TabsTrigger
                value="effects"
                className={cn(
                  TAB_CLASS,
                  (pendingEffectCount > 0 || approvedEffectCount > 0) &&
                    tab !== "effects" &&
                    statusSurface(pendingEffectCount > 0 ? "warning" : "info"),
                )}
              >
                Red operations
                {pendingEffectCount > 0 && (
                  <Badge className={cn(TAB_BADGE, statusBadge("warning"))}>
                    {pendingEffectCount} to approve
                  </Badge>
                )}
                {approvedEffectCount > 0 && (
                  <Badge className={cn(TAB_BADGE, statusBadge("info"))}>
                    {approvedEffectCount} to run
                  </Badge>
                )}
              </TabsTrigger>
            )}
            {tabs?.["red-infra"] && (
              <TabsTrigger value="red-infra" className={TAB_CLASS}>
                Red infrastructure
              </TabsTrigger>
            )}
            <TabsTrigger
              value="injects"
              className={cn(
                TAB_CLASS,
                (pendingNotificationCount > 0 || dueQueuedNotificationCount > 0) &&
                  tab !== "injects" &&
                  statusSurface("warning"),
              )}
            >
              Notifications
              {dueQueuedNotificationCount > 0 && (
                <Badge className={cn(TAB_BADGE, statusBadge("warning"))}>
                  {dueQueuedNotificationCount} to send
                </Badge>
              )}
              {pendingNotificationCount > 0 && (
                <Badge className={cn(TAB_BADGE, statusBadge("warning"))}>
                  {pendingNotificationCount} unread
                </Badge>
              )}
            </TabsTrigger>
            {tabs?.reports && (
              <TabsTrigger value="reports" className={cn(TAB_CLASS, openReports > 0 && tab !== "reports" && statusSurface("warning"))}>
                Reports
                {openReports > 0 && <Badge className={cn(TAB_BADGE, statusBadge("warning"))}>{openReports} to review</Badge>}
              </TabsTrigger>
            )}
            {tabs?.emulation && (
              <TabsTrigger value="emulation" className={TAB_CLASS}>
                Emulation
              </TabsTrigger>
            )}
            {view.canControl && (
              <TabsTrigger value="setup" className={TAB_CLASS}>
                Teams &amp; users
              </TabsTrigger>
            )}
            {view.canManageScenarios && (
              <TabsTrigger value="scenarios" className={TAB_CLASS}>
                Scenarios
              </TabsTrigger>
            )}
            {view.canManageScenarios && (tab === "gateway" || pendingGateway > 0) && (
              <TabsTrigger value="gateway" className={TAB_CLASS}>
                Gateway
                {pendingGateway > 0 && <Badge className={cn(TAB_BADGE, statusBadge("warning"))}>{pendingGateway}</Badge>}
              </TabsTrigger>
            )}
          </TabsList>
          {view.slots.length > 1 && teamMatters && (
            <div className="flex items-center gap-2">
              <Label htmlFor="exercise-team" className="text-xs text-muted-foreground">
                Team
              </Label>
              <select
                id="exercise-team"
                className="h-8 min-w-40 rounded-md border border-input bg-background px-2.5 text-xs"
                value={oneTeamOnly ? slotId : team}
                onChange={(e) => setTeam(e.target.value)}
              >
                {!oneTeamOnly && <option value="">All teams</option>}
                {view.slots.map((s) => {
                  const waiting = tab === "effects" ? view.effects.filter((fx) => fx.slotId === s.id && (fx.status === "pending" || (fx.status === "approved" && fx.scheduledAtMs == null))).length : 0
                  return (
                    <option key={s.id} value={s.id}>
                      {s.name}
                      {waiting > 0 ? ` (${waiting} waiting)` : ""}
                      {s.heldAt ? " (on hold)" : ""}
                    </option>
                  )
                })}
              </select>
            </div>
          )}
          </div>

          <TabsContent value="vms" className="mt-0">
            <ExerciseVmsPanel
              exerciseStatus={view.exercise.status}
              accessPolicy={view.exercise.accessPolicy}
              cell={view.cell}
              slots={view.slots}
              vms={view.vms}
              canManage={view.canManage}
              canReadDeployLog={view.canSeeGrading}
              busy={busy}
              onPower={(vm, action) => void powerVm(vm, action)}
              onRemoveVm={(vm) => void removeVm(vm)}
              onAssignVm={(vm, cell) => void mapVm({ slotId: vm.slotId, proxmoxId: vm.proxmoxId, name: vm.name, cell })}
              onDeploy={(slotId) => void slotLifecycle([slotId], "provision")}
              onOpenSetup={view.canControl ? () => setTab("setup") : undefined}
            />
          </TabsContent>

          {view.canSeeGrading && (
            <TabsContent value="live" className="mt-0">
              <WithClock anchor={clock}>
                {(ms) => (
                  <LiveOpsPanel
                    slots={view.slots}
                    scoreboard={view.scoreboard}
                    effects={view.effects}
                    injects={view.injects}
                    elapsedClockMs={ms}
                    exerciseStatus={view.exercise.status}
                    canSend={view.canManageClockAndInjects}
                    busy={busy}
                    onSend={(injectId) => void updateNotification(injectId, "deliver")}
                    onOpenTeam={(id, next) => {
                      setTeam(id)
                      setTab(next)
                    }}
                    gradingHref={gradingHref}
                  >
                    {view.canManageClock && (
                      <FlowControls exercise={view.exercise} effects={view.effects} dayMinutes={view.dayMinutes ?? null} nowMs={nowMs} refresh={refreshView} />
                    )}
                  </LiveOpsPanel>
                )}
              </WithClock>
            </TabsContent>
          )}

          {view.canSeeEffects && (
            <TabsContent value="effects" className="mt-0">
            {showWaves ? (
              <WaveBoard effects={view.effects} grades={view.grades ?? []} onOpenTeam={setTeam} />
            ) : view.exercise.redOpsMode === "manual" ? (
              <ManualRedOpsPanel
                key={view.exercise.id}
                slots={view.slots}
                selectedSlotId={slotId}
                onSelectSlotId={setTeam}
                catalog={view.catalog}
                effectTargets={view.effectTargets}
                exerciseStatus={view.exercise.status}
                effects={view.effects}
                cell={view.cell}
                canChooseEffect={view.canChooseEffect}
                canApproveEffect={view.canApproveEffect}
                canSendApprovedEffect={view.canSendApprovedEffect}
                canKillCaldera={view.canKillCaldera}
                busy={busy}
                history={proposalHistoryList}
                onProposeEffect={proposeCatalogEffect}
                onEffectAction={handleEffectAction}
              />
            ) : (
              <div className="space-y-4">
                {calderaMissing && (
                  <div
                    className={cn(
                      "flex flex-wrap items-center justify-between gap-3 rounded-md border px-4 py-3 text-sm",
                      statusSurface(controlZoneState === "deploying" ? "info" : "warning"),
                      "text-foreground",
                    )}
                  >
                    <p>
                      {view.canManage || controlZoneState === "deploying"
                        ? controlZoneDetail(controlZoneState, view.controlZone?.rangeId ?? null)
                        : "Caldera is not running, so attacks that use it cannot run yet. Ask a LUX admin to set it up."}
                    </p>
                    {view.canManage && controlZoneState !== "deploying" && (
                      <Button type="button" size="sm" onClick={() => setTab("setup")}>
                        Set up Caldera
                      </Button>
                    )}
                  </div>
                )}
                <CalderaConnectorPanel
                  slots={view.slots}
                  selectedSlotId={slotId}
                  onSelectSlotId={setTeam}
                  catalog={view.catalog}
                  effectTargets={view.effectTargets}
                  exerciseStatus={view.exercise.status}
                  effects={view.effects}
                  caldera={caldera}
                  calderaLoading={calderaLoading}
                  serverAvailable={!calderaMissing}
                  cell={view.cell}
                  isAdmin={isAdmin}
                  canChooseEffect={view.canChooseEffect}
                  canApproveEffect={view.canApproveEffect}
                  canSendApprovedEffect={view.canSendApprovedEffect}
                  canKillCaldera={view.canKillCaldera}
                  canManageScenarios={view.canManageScenarios}
                  busy={busy}
                  onRefreshCaldera={(forSlot, fresh) => loadCaldera(selectedId, forSlot, { fresh })}
                  onProposeCatalogEffect={proposeCatalogEffect}
                  handsOnForm={
                    <ManualRedOpsPanel
                      formOnly
                      slots={view.slots}
                      selectedSlotId={slotId}
                      onSelectSlotId={setTeam}
                      catalog={view.catalog}
                      effectTargets={view.effectTargets}
                      exerciseStatus={view.exercise.status}
                      effects={view.effects}
                      cell={view.cell}
                      canChooseEffect={view.canChooseEffect}
                      canApproveEffect={false}
                      canSendApprovedEffect={false}
                      canKillCaldera={false}
                      busy={busy}
                      history={proposalHistoryList.filter((p) => p.catalogId.startsWith("manual:"))}
                      onProposeEffect={proposeCatalogEffect}
                      onEffectAction={handleEffectAction}
                    />
                  }
                  onProposeCalderaAbility={proposeCalderaAbility}
                  onEffectAction={handleEffectAction}
                  onCalderaAction={handleCalderaAction}
                  onFetchLinkOutput={fetchCalderaLinkOutput}
                  onCopyText={handleCopyText}
                  onJumpToScenarios={() => setTab("scenarios")}
                  onJumpToSetup={view.canControl ? () => setTab("setup") : undefined}
                />
              </div>
            )}
            </TabsContent>
          )}

          {tabs?.["red-infra"] && (
            <TabsContent value="red-infra" className="mt-0">
            <RedInfraPanel
              exerciseId={selectedId}
              slots={view.slots}
              selectedSlotId={slotId}
              onSelectSlotId={setTeam}
              canAct={view.canChooseEffect}
              canDownload={view.cell === "admin"}
              onDeliveryProposed={() => void loadView(selectedId)}
            />
            </TabsContent>
          )}

          <TabsContent value="injects" className="mt-0">
            <WithClock anchor={clock}>
            {(ms) => (
            <NotificationsQueuePanel
              toolbar={<DesktopAlertsToggle alerts={alerts} />}
              injects={view.injects}
              slots={view.slots}
              templates={injectTemplates}
              canManageClockAndInjects={view.canManageClockAndInjects}
              isAdmin={isAdmin}
              cell={view.cell}
              currentUsername={view.username}
              elapsedClockMs={ms}
              exerciseStatus={view.exercise.status}
              busy={busy}
              onCreateNotification={createNotification}
              onUpdateNotification={updateNotification}
            />
            )}
            </WithClock>
          </TabsContent>

          {tabs?.reports && (
            <TabsContent value="reports" className="mt-0">
              <SubmissionsPanel
                key={view.exercise.id}
                exerciseId={view.exercise.id}
                status={view.exercise.status}
                reviewer={view.canSeeGrading}
                slots={view.slots}
                team={team}
                submissions={view.submissions ?? []}
                effects={view.effects}
                hosts={view.vms.map((vm) => vm.hostname || vm.name)}
                rubric={view.scoring?.rubric ?? []}
                rubricScores={view.rubricScores ?? []}
                refresh={refreshView}
              />
            </TabsContent>
          )}

          {tabs?.emulation && !view.canSeeGrading && (
            <TabsContent value="emulation" className="mt-0">
              <EmulationSummaryPanel
                exerciseId={selectedId}
                slots={view.slots}
                selectedSlotId={slotId}
                onSelectSlot={setTeam}
              />
            </TabsContent>
          )}

          {tabs?.emulation && view.canSeeGrading && (
            <TabsContent value="emulation" className="mt-0">
            <EmulationPanel
              slots={view.slots.map((s) => ({ ...s, vmCount: view.vms.filter((vm) => vm.slotId === s.id).length }))}
              selectedSlotId={slotId}
              onSelectSlot={setTeam}
              status={emulationStatus}
              loading={emulationLoading}
              busyAction={busy}
              canManage={view.canManageClockAndInjects}
              onRefresh={(sid) => (selectedId ? loadEmulationStatus(selectedId, sid, true) : Promise.resolve())}
              onEnableTesting={handleEmulationEnableTesting}
              onRestartFakeInternet={handleRestartFakeInternet}
              onPublishCustomSite={handlePublishCustomSite}
              onWorkstationAction={handleWorkstationEmulationAction}
            />
            </TabsContent>
          )}

          {view.canControl && (
            <TabsContent value="setup" className="mt-0">
            <TeamSetupPanel
              key={view.exercise.id}
              exercise={view.exercise}
              controlZone={view.controlZone}
              slots={view.slots}
              vms={view.vms}
              members={view.members}
              memberSlotId={view.memberSlotId}
              setupOptions={setupOptions}
              canManage={view.canManage}
              busy={busy}
              pendingMembers={pendingMembers}
              onSlotAction={(slotId, action) => void slotLifecycle([slotId], action)}
              onAddTeam={addTeam}
              onRenameTeam={renameTeam}
              onRemoveTeam={(slotId) => void removeTeam(slotId)}
              onMoveMember={(username, target) => void moveMember(username, target)}
              onMapVm={(input) => void mapVm(input)}
              onAttachControlZone={attachControlZone}
              onDeployControlZone={() => void deployControlZone()}
              onSaveCaldera={saveCalderaConnection}
              onRediscoverCaldera={() =>
                void saveCaldera("save-caldera", { discoverControlCaldera: true }, "Caldera connection updated")
              }
            />
            {view.canManageScenarios && (
              <PlatformSetup
                exercise={view.exercise}
                slots={view.slots}
                members={view.members}
                isAdmin={view.canManage}
                onChanged={() => void loadView(view.exercise.id)}
              />
            )}
            </TabsContent>
          )}

          {view.canManageScenarios && (
            <TabsContent value="scenarios" className="mt-0" forceMount={scenariosOpened || undefined}>
            <ScenarioBuilderWizard
              key={view.exercise.id}
              scenarios={scenarios}
              activeScenarioId={view.exercise.scenarioId}
              exerciseStatus={view.exercise.status}
              defaultTemplateYaml={defaultTemplateYaml}
              blueprints={(setupOptions?.blueprints || []).map((bp) => ({
                id: bp.id,
                name: bp.name,
                recommended: bp.recommended,
              }))}
              canManageScenarios={view.canManageScenarios}
              isAdmin={isAdmin}
              busy={busy}
              onSaveScenario={saveScenarioVersion}
              onSampleAdded={sampleAdded}
              onReviewScenario={reviewScenario}
              onAttachScenario={attachScenario}
            />
            </TabsContent>
          )}

          {view.canManageScenarios && (
            <TabsContent value="gateway" className="mt-0">
            <GatewayBridgeCard
              gateways={gateways}
              work={gatewayWork}
              proposals={gatewayProposals}
              isAdmin={isAdmin}
              canControl={view.canControl}
              busy={busy}
              createdToken={createdGatewayToken}
              onDismissToken={() => setCreatedGatewayToken(null)}
              onRegisterGateway={registerGateway}
              onToggleGateway={toggleGatewayPlug}
              onDecideProposal={decideProposal}
            />
            </TabsContent>
          )}
          </Tabs>
          {view.canManageClock && (
            <>
              <PauseDialog
                exercise={view.exercise}
                open={pausing}
                onOpenChange={setPausing}
                onSubmit={async (reason, resumeAt) => {
                  if (view.exercise.status !== "paused") {
                    await controlClock("pause", { pauseReason: reason, pauseResumeAt: resumeAt })
                    return
                  }
                  try {
                    await postExercise(view.exercise.id, "flow", { action: "pause_details", reason, resumeAt })
                  } catch (err) {
                    showErrorToast(err instanceof Error ? err.message : String(err))
                  }
                  await refreshView()
                }}
              />
              {starting && (
                <PreflightDialog
                  exerciseId={view.exercise.id}
                  slots={view.slots}
                  open
                  onOpenChange={setStarting}
                  onStart={(override) => controlClock("start", override ? { preflightOverride: override } : {})}
                />
              )}
            </>
          )}
          {view.canManageScenarios && (
          <ExerciseEditDialog
            exercise={view.exercise}
            onOpenGateway={() => {
              setEditing(false)
              setTab("gateway")
            }}
            open={editing}
            canDelete={view.canManage}
            onOpenChange={setEditing}
            onSave={saveExercise}
            onDelete={deleteExercise}
          />
          )}
          {viewedScenario && (
            <ActiveScenarioViewer scenario={viewedScenario === "built-in" ? null : viewedScenario} onClose={() => setViewedScenario(null)} />
          )}
          </ExerciseFlowContext.Provider>
        </MemberNamesContext.Provider>
      )}
    </div>
  )
}
