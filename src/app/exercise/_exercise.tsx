"use client"

import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import Link from "next/link"
import { ClipboardCheck, Loader2, Plus, RefreshCw, Rocket, Server } from "lucide-react"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Badge } from "@/components/ui/badge"
import { ToastAction } from "@/components/ui/toast"
import { useToast } from "@/hooks/use-toast"
import { statusBadge, statusSurface } from "@/lib/ui/status-colors"
import { cn } from "@/lib/core/utils"
import {
  ExerciseSetupWizard,
  type ExerciseWizardCreatedResult,
} from "@/components/exercise/exercise-setup-wizard"
import { ExerciseLaunchChecklist } from "@/components/exercise/exercise-launch-checklist"
import {
  CalderaConnectorPanel,
  type CalderaSlotState,
} from "@/components/exercise/caldera-connector-panel"
import { ManualRedOpsPanel } from "@/components/exercise/manual-red-ops-panel"
import { RedInfraPanel } from "@/components/exercise/red-infra-panel"
import {
  isQueuedNotificationDue,
  NotificationsQueuePanel,
} from "@/components/exercise/notifications-queue-panel"
import { ScenarioBuilderWizard } from "@/components/exercise/scenario-builder-wizard"
import { GatewayBridgeCard } from "@/components/exercise/gateway-bridge-card"
import {
  EmulationPanel,
  type EmulationProfileId,
  type SlotEmulationStatus,
} from "@/components/exercise/emulation-panel"
import {
  EXERCISE_INJECT_TEMPLATES,
  generateNextRangeId,
  type ExerciseSetupOptions,
} from "@/lib/exercise/options-helpers"
import type {
  ExerciseCalderaTransport,
  ExerciseCatalogItem,
  ExerciseCell,
  ExerciseEffect,
  ExerciseGateway,
  ExerciseGatewayProposal,
  ExerciseGatewayWork,
  ExerciseInject,
  ExerciseInjectAudience,
  ExerciseMember,
  ExerciseRecord,
  ExerciseRedOpsMode,
  ExerciseRoeViolation,
  ExerciseScenarioRecord,
  ExerciseScenarioStatus,
  ExerciseSlot,
  ExerciseVm,
  ExerciseVmCell,
} from "@/lib/exercise/types"

type ExerciseListItem = ExerciseRecord
type VmView = ExerciseVm & { viewOnly: boolean; canPower: boolean }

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
  slots: ExerciseSlot[]
  members: ExerciseMember[]
  vms: VmView[]
  catalog: readonly ExerciseCatalogItem[]
  effectTargets: Array<{
    proxmoxId: number
    slotId: string
    name: string
    zone: string
    roleTag: string | null
  }>
  effects: ExerciseEffect[]
  injects: ExerciseInject[]
  roeViolations?: ExerciseRoeViolation[]
}

type TabId = "vms" | "effects" | "red-infra" | "injects" | "emulation" | "setup" | "scenarios" | "gateway"

const SELECT_CLASS =
  "flex h-10 w-full rounded-md border border-input bg-background px-3 py-2 text-sm ring-offset-background focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-50"

function cellLabel(cell: ExerciseCell | "admin"): string {
  switch (cell) {
    case "admin":
      return "LUX admin"
    case "control":
      return "Exercise control"
    case "blue":
      return "Blue cell"
    case "red":
      return "Red cell"
    case "white":
      return "White cell"
  }
}

function formatClock(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000))
  const h = Math.floor(totalSec / 3600)
  const m = Math.floor((totalSec % 3600) / 60)
  const s = totalSec % 60
  return `T+${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`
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
  const [optionsLoading, setOptionsLoading] = useState(false)
  const [tab, setTab] = useState<TabId>("vms")
  const [loadError, setLoadError] = useState<string | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const [clockDisplayMs, setClockDisplayMs] = useState(0)

  // VMs tab multi-team filter
  const [vmFilterSlotId, setVmFilterSlotId] = useState<string>("all")

  // Shared Control Range (out-of-scope Caldera) form
  const [ctrlRangeId, setCtrlRangeId] = useState("")
  const [ctrlCalderaUrl, setCtrlCalderaUrl] = useState("")
  const [ctrlCalderaKey, setCtrlCalderaKey] = useState("")
  const [ctrlCalderaTransport, setCtrlCalderaTransport] = useState<ExerciseCalderaTransport>("guest_agent")
  const [ctrlCalderaVmId, setCtrlCalderaVmId] = useState("")
  const [showCtrlAdv, setShowCtrlAdv] = useState(false)

  // Add slot form (autopopulated)
  const [slotMode, setSlotMode] = useState<"hotclone" | "new" | "existing">("new")
  const [slotName, setSlotName] = useState("")
  const [slotRangeId, setSlotRangeId] = useState("")
  const [slotBlueprint, setSlotBlueprint] = useState("")
  const [slotHotcloneSourceId, setSlotHotcloneSourceId] = useState("")
  const [slotCalderaUrl, setSlotCalderaUrl] = useState("")
  const [slotCalderaKey, setSlotCalderaKey] = useState("")
  const [slotCalderaTransport, setSlotCalderaTransport] = useState<ExerciseCalderaTransport>("guest_agent")
  const [showSlotCalderaAdv, setShowSlotCalderaAdv] = useState(false)

  // Member & VM mapping forms (autopopulated from Ludus)
  const [memberName, setMemberName] = useState("")
  const [memberCell, setMemberCell] = useState<ExerciseCell>("blue")
  const [memberSlotId, setMemberSlotId] = useState("")
  const [showManualVmOverride, setShowManualVmOverride] = useState(false)
  const [vmSlotId, setVmSlotId] = useState("")
  const [vmSelectedProxmoxId, setVmSelectedProxmoxId] = useState("")
  const [vmCell, setVmCell] = useState<ExerciseVmCell>("blue")

  // Active Caldera slot state + client cache
  const [calderaSlotId, setCalderaSlotId] = useState("")
  const [caldera, setCaldera] = useState<CalderaSlotState | null>(null)
  const [calderaLoading, setCalderaLoading] = useState(false)
  const calderaCacheRef = useRef<Map<string, CalderaSlotState>>(new Map())
  const calderaRequestSeqRef = useRef(0)

  // Emulation (GHOSTS) & Fake Internet (Hollownet) state
  const [emulationSlotId, setEmulationSlotId] = useState("")
  const [emulationStatus, setEmulationStatus] = useState<SlotEmulationStatus | null>(null)
  const [emulationLoading, setEmulationLoading] = useState(false)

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

  const loadOptions = useCallback(async () => {
    setOptionsLoading(true)
    try {
      const res = await fetch("/api/exercise/options")
      if (!res.ok) return
      const data = (await res.json()) as ExerciseSetupOptions
      setSetupOptions(data)
    } finally {
      setOptionsLoading(false)
    }
  }, [])

  const loadView = useCallback(async (id: string) => {
    viewAbortRef.current?.abort()
    const seq = ++viewRequestSeqRef.current
    if (!id) {
      setView(null)
      return
    }
    const controller = new AbortController()
    viewAbortRef.current = controller
    try {
      const res = await fetch(`/api/exercise/${encodeURIComponent(id)}`, { signal: controller.signal })
      const data = (await res.json().catch(() => ({}))) as ExerciseView & { error?: string }
      if (seq !== viewRequestSeqRef.current) return
      if (!res.ok) {
        setLoadError(data.error || "Could not load that exercise.")
        setView(null)
        return
      }
      setLoadError(null)
      setView(data)
      setClockDisplayMs(data.exercise.elapsedMs)
      setCtrlRangeId(data.exercise.controlRangeId || "")
      setCtrlCalderaUrl(data.exercise.controlCalderaUrl || "")
      setCtrlCalderaTransport(data.exercise.controlCalderaTransport || "guest_agent")
      setCtrlCalderaVmId(
        data.exercise.controlCalderaVmProxmoxId != null ? String(data.exercise.controlCalderaVmProxmoxId) : "",
      )
      const firstSlot = data.slots[0]?.id ?? ""
      const keepSlot = (cur: string) => (cur && data.slots.some((s) => s.id === cur) ? cur : firstSlot)
      setVmSlotId(keepSlot)
      setCalderaSlotId(keepSlot)
    } catch (err) {
      if (err instanceof DOMException && err.name === "AbortError") return
      if (seq !== viewRequestSeqRef.current) return
      setLoadError(err instanceof Error ? err.message : "Could not load that exercise.")
    }
  }, [])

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

  const loadCaldera = useCallback(async (exId: string, slotId: string, opts?: { fresh?: boolean }) => {
    if (!exId || !slotId) {
      setCaldera(null)
      setCalderaLoading(false)
      return
    }
    const cacheKey = `${exId}:${slotId}`
    const cached = calderaCacheRef.current.get(cacheKey)
    if (cached) setCaldera(cached)
    const seq = ++calderaRequestSeqRef.current
    setCalderaLoading(true)
    try {
      const qs = opts?.fresh ? "?fresh=1" : ""
      const res = await fetch(
        `/api/exercise/${encodeURIComponent(exId)}/slots/${encodeURIComponent(slotId)}/caldera${qs}`,
      )
      if (seq !== calderaRequestSeqRef.current) return
      if (!res.ok) {
        if (!cached) {
          setCaldera({
            configured: true,
            reachable: false,
            error: `HTTP ${res.status}`,
            agents: [],
            adversaries: [],
            abilities: [],
            operations: [],
          })
        }
        return
      }
      const data = (await res.json()) as CalderaSlotState
      if (seq !== calderaRequestSeqRef.current) return
      calderaCacheRef.current.set(cacheKey, data)
      setCaldera(data)
    } finally {
      if (seq === calderaRequestSeqRef.current) {
        setCalderaLoading(false)
      }
    }
  }, [])

  useEffect(() => {
    void loadList()
    return () => viewAbortRef.current?.abort()
  }, [loadList])

  useEffect(() => {
    seenPendingNotifIdsRef.current.clear()
    setView((cur) => (cur && cur.exercise.id !== selectedId ? null : cur))
    setCaldera(null)
    void loadView(selectedId)
  }, [loadView, selectedId])

  useEffect(() => {
    if (isAdmin || view?.canControl) void loadOptions()
  }, [isAdmin, view?.canControl, loadOptions])

  useEffect(() => {
    if (isAdmin || view?.canSeeGrading || view?.canManageScenarios) {
      void loadScenariosAndGateways()
    }
  }, [isAdmin, view?.canSeeGrading, view?.canManageScenarios, loadScenariosAndGateways])

  useEffect(() => {
    if (
      tab === "effects" &&
      selectedId &&
      calderaSlotId &&
      view?.canSeeEffects &&
      view.exercise.redOpsMode !== "manual"
    ) {
      void loadCaldera(selectedId, calderaSlotId)
    }
  }, [tab, selectedId, calderaSlotId, view?.canSeeEffects, view?.exercise.redOpsMode, loadCaldera])

  useEffect(() => {
    if (listLoaded && isAdmin && exercises.length === 0) setShowWizard(true)
  }, [listLoaded, isAdmin, exercises.length])

  useEffect(() => {
    if (!view?.exercise.clockRunning) return
    const interval = setInterval(() => setClockDisplayMs((ms) => ms + 1000), 1000)
    return () => clearInterval(interval)
  }, [view?.exercise.clockRunning])

  const pendingRoeCount = useMemo(
    () => (view?.roeViolations || []).filter((v) => v.status === "pending_review").length,
    [view?.roeViolations],
  )

  const seenDueQueuedIdsRef = useRef<Set<string>>(new Set())

  const pendingNotifications = useMemo(
    () => (view?.injects || []).filter((inj) => inj.status === "delivered" && !inj.acknowledgedBy),
    [view?.injects],
  )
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
    if (!view || pendingNotifications.length === 0 || tab === "injects") return
    const unseen = pendingNotifications.filter((n) => !seenPendingNotifIdsRef.current.has(n.id))
    if (unseen.length === 0) return
    for (const n of unseen) seenPendingNotifIdsRef.current.add(n.id)
    const latest = unseen[0]!
    toast({
      title:
        unseen.length === 1
          ? `Notification: ${latest.title}`
          : `${unseen.length} team notifications awaiting acknowledgement`,
      description:
        unseen.length === 1
          ? latest.body.slice(0, 140)
          : `Latest: ${latest.title}`,
      action: (
        <ToastAction altText="Open Notifications" onClick={() => setTab("injects")}>
          Open
        </ToastAction>
      ),
    })
  }, [view, pendingNotifications, tab, toast])

  // Pop a toast for White Cell / Control / Admin when a queued notification reaches its target send time
  useEffect(() => {
    if (!view?.canManageClockAndInjects || dueQueuedNotifications.length === 0 || tab === "injects") return
    const unseen = dueQueuedNotifications.filter((n) => !seenDueQueuedIdsRef.current.has(n.id))
    if (unseen.length === 0) return
    for (const n of unseen) seenDueQueuedIdsRef.current.add(n.id)
    const latest = unseen[0]!
    toast({
      title:
        unseen.length === 1
          ? `Ready to send (T+${latest.offsetMinutes ?? 0}m): ${latest.title}`
          : `${unseen.length} queued notifications are due to send`,
      description: "Open Notifications to send now or hold until ready.",
      action: (
        <ToastAction altText="Open Notifications" onClick={() => setTab("injects")}>
          Review &amp; Send
        </ToastAction>
      ),
    })
  }, [view?.canManageClockAndInjects, dueQueuedNotifications, tab, toast])

  const slotById = useMemo(() => new Map((view?.slots || []).map((s) => [s.id, s])), [view?.slots])

  const pendingEffectCount = useMemo(
    () => (view?.effects || []).filter((e) => e.status === "pending").length,
    [view?.effects],
  )
  const approvedEffectCount = useMemo(
    () => (view?.effects || []).filter((e) => e.status === "approved").length,
    [view?.effects],
  )

  const availableExistingRanges = useMemo(
    () => (setupOptions?.existingRanges || []).filter((r) => !r.alreadyAttached),
    [setupOptions?.existingRanges],
  )
  const hotcloneSources = useMemo(
    () => (setupOptions?.hotclone?.pluginReady ? setupOptions.hotclone.sources : []),
    [setupOptions?.hotclone],
  )

  const allUsedRangeIds = useMemo(() => {
    const set = new Set<string>(setupOptions?.usedRangeIds || [])
    for (const s of view?.slots || []) set.add(s.rangeId.toUpperCase())
    return [...set]
  }, [setupOptions?.usedRangeIds, view?.slots])

  useEffect(() => {
    if (!view || !setupOptions) return
    const takenNames = new Set(view.slots.map((s) => s.name.trim().toLowerCase()))
    let nextNum = view.slots.length + 1
    while (takenNames.has(`blue team ${nextNum}`)) nextNum++
    setSlotName((cur) => (cur && !takenNames.has(cur.trim().toLowerCase()) ? cur : `Blue Team ${nextNum}`))
    if (!slotBlueprint && setupOptions.recommendedBlueprintId) {
      setSlotBlueprint(setupOptions.recommendedBlueprintId)
    } else if (!slotBlueprint && setupOptions.blueprints[0]?.id) {
      setSlotBlueprint(setupOptions.blueprints[0].id)
    }
    if (!slotHotcloneSourceId && setupOptions.hotclone?.recommendedSourceId) {
      setSlotHotcloneSourceId(setupOptions.hotclone.recommendedSourceId)
    } else if (!slotHotcloneSourceId && hotcloneSources[0]?.id) {
      setSlotHotcloneSourceId(hotcloneSources[0].id)
    }
    if (slotMode !== "existing") {
      setSlotRangeId((cur) => {
        if (cur && !allUsedRangeIds.includes(cur.toUpperCase())) return cur
        return generateNextRangeId(allUsedRangeIds, "EX", nextNum)
      })
    } else {
      setSlotRangeId((cur) => {
        if (cur && availableExistingRanges.some((r) => r.rangeId === cur)) return cur
        return availableExistingRanges[0]?.rangeId || ""
      })
    }
  }, [
    view,
    setupOptions,
    slotMode,
    slotBlueprint,
    slotHotcloneSourceId,
    hotcloneSources,
    allUsedRangeIds,
    availableExistingRanges,
  ])

  const unassignedUsersForExercise = useMemo(() => {
    const allUsers = setupOptions?.users || []
    const existing = new Set((view?.members || []).map((m) => m.username.toLowerCase()))
    return allUsers.filter((u) => !existing.has(u.username.toLowerCase()))
  }, [setupOptions?.users, view?.members])

  useEffect(() => {
    setMemberName((cur) => {
      if (cur && unassignedUsersForExercise.some((u) => u.username === cur)) return cur
      return unassignedUsersForExercise[0]?.username || ""
    })
  }, [unassignedUsersForExercise])

  const unmappedVmsForSelectedSlot = useMemo(() => {
    if (!view || !setupOptions || !vmSlotId) return []
    const slot = slotById.get(vmSlotId)
    if (!slot) return []
    const rangeInfo = setupOptions.existingRanges.find(
      (r) => r.rangeId.toUpperCase() === slot.rangeId.toUpperCase(),
    )
    if (!rangeInfo) return []
    const mappedIds = new Set(view.vms.map((v) => v.proxmoxId))
    return rangeInfo.vms.filter((v) => !mappedIds.has(v.proxmoxId))
  }, [view, setupOptions, vmSlotId, slotById])

  useEffect(() => {
    const first = unmappedVmsForSelectedSlot[0]
    if (!first) {
      setVmSelectedProxmoxId("")
      return
    }
    setVmSelectedProxmoxId((cur) => {
      if (cur && unmappedVmsForSelectedSlot.some((v) => String(v.proxmoxId) === cur)) return cur
      setVmCell(first.cell)
      return String(first.proxmoxId)
    })
  }, [unmappedVmsForSelectedSlot])

  const effectiveMemberSlotId = !view
    ? ""
    : view.memberSlotId
      ? view.memberSlotId
      : memberSlotId && view.slots.some((s) => s.id === memberSlotId)
        ? memberSlotId
        : memberCell === "blue"
          ? (view.slots[0]?.id ?? "")
          : ""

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
    setTab("vms")

    const results = result.slotResults || []
    const failed = results.filter((r) => !r.ok)
    if (failed.length > 0) {
      showErrorToast(
        `${failed.length} slot action(s) failed: ${failed.map((f) => `${f.rangeId}: ${f.error}`).join("; ")}`,
        `Exercise "${result.exercise.name}" created with warnings`,
      )
    } else if (results.length > 0) {
      const hotcloned = results.filter((r) => r.action === "hotclone").length
      const deployed = results.filter((r) => r.action === "provision").length
      const synced = results.filter((r) => r.action === "sync_vms").length
      const parts: string[] = []
      if (hotcloned > 0) parts.push(`Hot Clone started for ${hotcloned} range(s)`)
      if (deployed > 0) parts.push(`blueprint deployment started for ${deployed} range(s)`)
      if (synced > 0) parts.push(`synced VMs for ${synced} existing range(s)`)
      showSuccessToast(`Exercise "${result.exercise.name}" created`, parts.join(", "))
    } else {
      showSuccessToast(`Exercise "${result.exercise.name}" created`, "Use the launch checklist to deploy and start.")
    }
  }

  async function deleteExercise() {
    if (!selectedId || !window.confirm("Delete this exercise and all its slots, effects, and grades?")) return
    await runAction("delete-exercise", async () => {
      const res = await fetch(`/api/exercise/${encodeURIComponent(selectedId)}`, { method: "DELETE" })
      if (!res.ok) {
        const d = (await res.json().catch(() => ({}))) as { error?: string }
        showErrorToast(d.error || "Could not delete exercise.")
        return
      }
      setSelectedId("")
      await Promise.all([loadList(), loadOptions()])
      showSuccessToast("Exercise deleted")
    })
  }

  async function controlClock(clockAction: "start" | "pause" | "resume" | "end" | "reset_clock") {
    if (!selectedId) return
    await runAction(`clock-${clockAction}`, async () => {
      const res = await fetch(`/api/exercise/${encodeURIComponent(selectedId)}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ clockAction }),
      })
      const data = (await res.json().catch(() => ({}))) as {
        error?: string
        disconnectedBlueConsoles?: number
      }
      if (!res.ok) {
        showErrorToast(data.error || "Could not update exercise clock.")
        return
      }
      await loadView(selectedId)
      if (clockAction === "pause") {
        const cut = data.disconnectedBlueConsoles ?? 0
        showSuccessToast(
          "Exercise paused (PAUSEX)",
          cut > 0
            ? `Blue Team VM access suspended; ${cut} active Blue console${cut === 1 ? "" : "s"} disconnected.`
            : "Blue Team VM and console access suspended until resumed.",
        )
      } else {
        showSuccessToast(`Exercise clock: ${clockAction}`)
      }
    })
  }

  async function saveControlRange(opts: { discover?: boolean; clear?: boolean } = {}) {
    if (!selectedId) return
    // The form still holds the previous range's URL and VM ID after the range ID
    // is edited. Leave untouched values out so the server clears them.
    const rangeChanged =
      ctrlRangeId.trim().toUpperCase() !== (view?.exercise.controlRangeId || "").toUpperCase()
    const savedVmId =
      view?.exercise.controlCalderaVmProxmoxId != null ? String(view.exercise.controlCalderaVmProxmoxId) : ""
    const skipUrl =
      opts.discover || (rangeChanged && ctrlCalderaUrl.trim() === (view?.exercise.controlCalderaUrl || ""))
    const skipVmId = opts.discover || (rangeChanged && ctrlCalderaVmId.trim() === savedVmId)
    await runAction("save-control-range", async () => {
      const body = opts.clear
        ? {
            controlRangeId: null,
            controlCalderaUrl: null,
            controlCalderaApiKey: null,
            controlCalderaVmProxmoxId: null,
          }
        : {
            controlRangeId: ctrlRangeId.trim() || null,
            controlCalderaUrl: skipUrl ? undefined : ctrlCalderaUrl.trim() || null,
            controlCalderaApiKey: opts.discover ? undefined : ctrlCalderaKey.trim() || undefined,
            controlCalderaTransport: ctrlCalderaTransport,
            controlCalderaVmProxmoxId:
              skipVmId ? undefined : ctrlCalderaVmId.trim() ? Number(ctrlCalderaVmId.trim()) : null,
            discoverControlCaldera: opts.discover === true,
          }
      const res = await fetch(`/api/exercise/${encodeURIComponent(selectedId)}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      })
      const data = (await res.json().catch(() => ({}))) as {
        error?: string
        discovered?: { vmName?: string | null; calderaUrl?: string | null; calderaApiKey?: string | null } | null
      }
      if (!res.ok) {
        showErrorToast(data.error || "Could not save shared Control Range Caldera settings.")
        return
      }
      setCtrlCalderaKey("")
      calderaCacheRef.current.clear()
      await loadView(selectedId)
      if (calderaSlotId) void loadCaldera(selectedId, calderaSlotId, { fresh: true })
      if (opts.clear) {
        showSuccessToast("Shared Control Range cleared")
      } else if (opts.discover) {
        showSuccessToast(
          "Shared Control Range Caldera discovered",
          data.discovered?.calderaApiKey
            ? `${data.discovered.vmName || "Caldera"} (${data.discovered.calderaUrl || "found"}) + API key loaded.`
            : `${data.discovered?.vmName || "Caldera"} found. Enter the Caldera red API key if not auto-read.`,
        )
      } else {
        showSuccessToast("Shared Control Range Caldera saved")
      }
    })
  }

  async function updateRedOpsMode(nextMode: ExerciseRedOpsMode) {
    if (!selectedId || view?.exercise.redOpsMode === nextMode) return
    await runAction("update-red-ops-mode", async () => {
      const res = await fetch(`/api/exercise/${encodeURIComponent(selectedId)}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ redOpsMode: nextMode }),
      })
      const data = (await res.json().catch(() => ({}))) as { error?: string }
      if (!res.ok) {
        showErrorToast(data.error || "Could not update Red operations mode.")
        return
      }
      await loadView(selectedId)
      showSuccessToast(
        nextMode === "manual"
          ? "Switched to Human-Led / Manual Red Cell mode"
          : "Switched to Caldera Automated mode",
      )
    })
  }

  async function deployControlZone() {
    const targetRangeId = setupOptions?.controlZone.suggestedNewRangeId || "CTRL1"
    const targetBlueprintId = setupOptions?.controlZone.blueprintId || undefined
    await runAction("deploy-control-zone", async () => {
      const res = await fetch("/api/exercise/control-zone", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          rangeId: targetRangeId,
          blueprintId: targetBlueprintId,
          exerciseId: selectedId || undefined,
        }),
      })
      const data = (await res.json().catch(() => ({}))) as { rangeId?: string; error?: string }
      if (!res.ok || !data.rangeId) {
        showErrorToast(data.error || "Could not deploy Control Zone range.")
        return
      }
      calderaCacheRef.current.clear()
      await Promise.all([loadOptions(), selectedId ? loadView(selectedId) : Promise.resolve()])
      showSuccessToast(
        `Control Zone ${data.rangeId} deploy started`,
        selectedId
          ? "Attached to this exercise. Click Auto-discover Caldera once deployment completes."
          : "Monitor deployment under Ranges.",
      )
    })
  }

  async function attachDetectedControlZone(rangeId: string) {
    if (!selectedId || !rangeId) return
    await runAction("attach-control-zone", async () => {
      const res = await fetch(`/api/exercise/${encodeURIComponent(selectedId)}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          controlRangeId: rangeId,
          discoverControlCaldera: true,
        }),
      })
      const data = (await res.json().catch(() => ({}))) as { error?: string }
      if (!res.ok) {
        showErrorToast(data.error || `Could not attach Control Zone ${rangeId}.`)
        return
      }
      calderaCacheRef.current.clear()
      await loadView(selectedId)
      if (calderaSlotId) void loadCaldera(selectedId, calderaSlotId, { fresh: true })
      showSuccessToast(`Attached Control Zone ${rangeId}`)
    })
  }

  async function addSlot() {
    if (!selectedId || !slotName.trim() || !slotRangeId.trim()) return
    await runAction("add-slot", async () => {
      const res = await fetch(`/api/exercise/${encodeURIComponent(selectedId)}/slots`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: slotName,
          rangeId: slotRangeId,
          blueprintId: slotMode === "new" ? slotBlueprint : undefined,
          hotcloneSourceId: slotMode === "hotclone" ? slotHotcloneSourceId || undefined : undefined,
          ...(view?.exercise.redOpsMode === "manual"
            ? {}
            : {
                calderaUrl: slotCalderaUrl || undefined,
                calderaApiKey: slotCalderaKey || undefined,
                calderaTransport: slotCalderaTransport,
              }),
        }),
      })
      const data = (await res.json().catch(() => ({}))) as { error?: string; slot?: ExerciseSlot }
      if (!res.ok) {
        showErrorToast(data.error || "Could not add slot.")
        return
      }
      setSlotCalderaUrl("")
      setSlotCalderaKey("")
      setShowSlotCalderaAdv(false)
      if (slotMode === "existing" && data.slot) {
        await fetch(
          `/api/exercise/${encodeURIComponent(selectedId)}/slots/${encodeURIComponent(data.slot.id)}`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ action: "sync_vms" }),
          },
        ).catch(() => {})
      }
      await Promise.all([loadView(selectedId), loadOptions()])
      showSuccessToast(
        slotMode === "existing"
          ? `Attached range ${slotRangeId} and synced VMs`
          : `Blue-team slot "${slotName}" added`,
      )
    })
  }

  const loadEmulationStatus = useCallback(async (exerciseId: string, slotId: string) => {
    if (!exerciseId || !slotId) return
    setEmulationLoading(true)
    try {
      const res = await fetch(
        `/api/exercise/${encodeURIComponent(exerciseId)}/slots/${encodeURIComponent(slotId)}/emulation`,
      )
      const data = (await res.json().catch(() => ({}))) as { status?: SlotEmulationStatus; error?: string }
      if (res.ok && data.status) {
        setEmulationStatus(data.status)
      }
    } finally {
      setEmulationLoading(false)
    }
  }, [])

  useEffect(() => {
    if (!view || view.slots.length === 0) {
      setEmulationSlotId("")
      setEmulationStatus(null)
      return
    }
    setEmulationSlotId((cur) => (cur && view.slots.some((s) => s.id === cur) ? cur : view.slots[0].id))
  }, [view])

  useEffect(() => {
    if (tab !== "emulation" || !selectedId || !emulationSlotId || !view?.canSeeGrading) return
    void loadEmulationStatus(selectedId, emulationSlotId)
  }, [tab, selectedId, emulationSlotId, view?.canSeeGrading, loadEmulationStatus])

  async function slotLifecycle(
    slotId: string,
    action: "sync_vms" | "provision" | "clean_snapshot" | "reset" | "enable_testing",
  ) {
    if (!selectedId) return
    if (action === "reset" && !window.confirm("Roll back every VM in this slot to its clean baseline snapshot?")) {
      return
    }
    await runAction(`slot-${slotId}-${action}`, async () => {
      const res = await fetch(
        `/api/exercise/${encodeURIComponent(selectedId)}/slots/${encodeURIComponent(slotId)}`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action }),
        },
      )
      const data = (await res.json().catch(() => ({}))) as {
        error?: string
        synced?: unknown[]
        hotcloneJobId?: string
        testingAutoStarted?: boolean
        alreadyEnabled?: boolean
      }
      if (!res.ok) {
        showErrorToast(data.error || `Slot ${action} failed.`)
        return
      }
      await Promise.all([loadView(selectedId), loadOptions()])
      showSuccessToast(
        action === "sync_vms"
          ? `Synced ${data.synced?.length ?? 0} VM(s) from Ludus${data.testingAutoStarted ? " · Testing mode enabled" : ""}`
          : action === "provision"
            ? data.hotcloneJobId
              ? "Hot Clone deploy started (testing mode will auto-enable on completion)"
              : "Ludus blueprint deploy started (testing mode will auto-enable on completion)"
            : action === "clean_snapshot"
              ? "Clean baseline snapshot captured"
              : action === "enable_testing"
                ? data.alreadyEnabled
                  ? "Testing mode is already active (external Internet blocked)"
                  : "Testing mode enabled (external Internet blocked)"
                : "Slot rolled back to clean baseline",
      )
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
        showErrorToast(data.error || "Could not restart Hollownet Fake Internet.")
        return
      }
      await loadEmulationStatus(selectedId, slotId)
      showSuccessToast("Fake Internet restarted")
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
        showErrorToast(data.error || "Could not publish custom Fake Internet page.")
        return
      }
      ok = true
      await loadEmulationStatus(selectedId, slotId)
      showSuccessToast(`Published https://${data.domain || payload.domain}/`, "Hollownet serves the overlay within 5 seconds.")
    })
    return ok
  }

  async function handleWorkstationEmulationAction(
    slotId: string,
    payload: {
      vmProxmoxId: number
      action: "start" | "stop" | "update_profile"
      profile?: EmulationProfileId
      browseEnabled?: boolean
      officeEnabled?: boolean
      intervalMinutes?: number
    },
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
      const data = (await res.json().catch(() => ({}))) as { error?: string }
      if (!res.ok) {
        showErrorToast(data.error || `Workstation emulation ${payload.action} failed.`)
        return
      }
      ok = true
      await loadEmulationStatus(selectedId, slotId)
      showSuccessToast(
        payload.action === "stop"
          ? "User emulation paused"
          : payload.action === "start"
            ? "User emulation started"
            : "GHOSTS emulation profile updated",
      )
    })
    return ok
  }

  async function runAllSlotsLifecycle(action: "sync_vms" | "provision" | "clean_snapshot") {
    if (!selectedId || !view || view.slots.length === 0) return
    await runAction(`all-slots-${action}`, async () => {
      const failures: string[] = []
      let totalSynced = 0
      for (const slot of view.slots) {
        const res = await fetch(
          `/api/exercise/${encodeURIComponent(selectedId)}/slots/${encodeURIComponent(slot.id)}`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ action }),
          },
        )
        const data = (await res.json().catch(() => ({}))) as { synced?: unknown[]; error?: string }
        if (!res.ok) failures.push(`${slot.name} (${slot.rangeId}): ${data.error || "failed"}`)
        else if (action === "sync_vms") totalSynced += data.synced?.length ?? 0
      }
      await Promise.all([loadView(selectedId), loadOptions()])
      if (failures.length > 0) showErrorToast(failures.join(" · "))
      else {
        showSuccessToast(
          action === "sync_vms"
            ? `Synced ${totalSynced} VM(s) across ${view.slots.length} slot(s)`
            : action === "provision"
              ? `Deployment started for ${view.slots.length} slot(s)`
              : `Clean snapshots captured for ${view.slots.length} slot(s)`,
        )
      }
    })
  }

  async function deleteSlot(slotId: string) {
    if (!selectedId || !window.confirm("Remove this blue-team slot from the exercise?")) return
    await runAction(`del-slot-${slotId}`, async () => {
      const res = await fetch(
        `/api/exercise/${encodeURIComponent(selectedId)}/slots/${encodeURIComponent(slotId)}`,
        { method: "DELETE" },
      )
      if (!res.ok) {
        const d = (await res.json().catch(() => ({}))) as { error?: string }
        showErrorToast(d.error || "Could not remove slot.")
        return
      }
      await Promise.all([loadView(selectedId), loadOptions()])
      showSuccessToast("Slot removed")
    })
  }

  async function addMember() {
    if (!selectedId || !memberName) return
    await runAction("add-member", async () => {
      const res = await fetch(`/api/exercise/${encodeURIComponent(selectedId)}/members`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          username: memberName,
          cell: memberCell,
          slotId: effectiveMemberSlotId || null,
        }),
      })
      const data = (await res.json().catch(() => ({}))) as { error?: string }
      if (!res.ok) {
        showErrorToast(data.error || "Could not assign that user.")
        return
      }
      await loadView(selectedId)
      showSuccessToast(`Assigned ${memberName} to ${cellLabel(memberCell)}`)
    })
  }

  async function removeMember(username: string) {
    if (!selectedId) return
    await runAction(`rm-member-${username}`, async () => {
      await fetch(
        `/api/exercise/${encodeURIComponent(selectedId)}/members?username=${encodeURIComponent(username)}`,
        { method: "DELETE" },
      )
      await loadView(selectedId)
      showSuccessToast(`Removed ${username}`)
    })
  }

  async function addDiscoveredVm() {
    if (!selectedId || !vmSelectedProxmoxId) return
    const chosen = unmappedVmsForSelectedSlot.find((v) => String(v.proxmoxId) === vmSelectedProxmoxId)
    if (!chosen) return
    await runAction("add-vm", async () => {
      const res = await fetch(`/api/exercise/${encodeURIComponent(selectedId)}/vms`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          slotId: vmSlotId || undefined,
          name: chosen.name,
          proxmoxId: chosen.proxmoxId,
          cell: vmCell,
        }),
      })
      const data = (await res.json().catch(() => ({}))) as { error?: string }
      if (!res.ok) {
        showErrorToast(data.error || "Could not map that VM.")
        return
      }
      await loadView(selectedId)
      showSuccessToast(`Mapped ${chosen.name} as ${vmCell}`)
    })
  }

  async function removeVm(proxmoxId: number) {
    if (!selectedId) return
    await runAction(`rm-vm-${proxmoxId}`, async () => {
      await fetch(`/api/exercise/${encodeURIComponent(selectedId)}/vms?proxmoxId=${proxmoxId}`, { method: "DELETE" })
      await loadView(selectedId)
      showSuccessToast(`Unmapped VMID ${proxmoxId}`)
    })
  }

  async function powerVm(proxmoxId: number, action: "start" | "shutdown" | "reset" | "stop") {
    if (!selectedId) return
    if (action === "stop" && !window.confirm(`Force power off VM ${proxmoxId}?`)) return
    await runAction(`power-${proxmoxId}-${action}`, async () => {
      const res = await fetch(`/api/exercise/${encodeURIComponent(selectedId)}/vms/${proxmoxId}/power`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action }),
      })
      const data = (await res.json().catch(() => ({}))) as { error?: string }
      if (!res.ok) {
        showErrorToast(data.error || "VM power action failed.")
        return
      }
      showSuccessToast(`Power "${action}" sent to VM ${proxmoxId}`)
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
        showErrorToast(data?.error || "Could not queue that effect.")
        return
      }
      queued = true
      await loadView(selectedId)
      showSuccessToast("Effect queued", "Awaiting White Cell or Admin approval.")
    })
    return queued
  }

  async function proposeCalderaAbility(input: {
    slotId: string | null
    abilityId: string
    label: string
    mitreTactic?: string | null
    mitreTechnique?: string | null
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
          label: input.label,
          mitreTactic: input.mitreTactic || null,
          mitreTechnique: input.mitreTechnique || null,
          calderaAbilityId: input.abilityId,
          calderaAgentPaw: input.agentPaw,
        }),
      })
      const data = (await res.json().catch(() => ({}))) as { error?: string }
      if (!res.ok) {
        showErrorToast(data.error || "Could not queue that Caldera ability.")
        return
      }
      await loadView(selectedId)
      showSuccessToast(`Queued "${input.label}"`, "Awaiting White Cell or Admin approval.")
    })
  }

  async function handleEffectAction(effectId: string, action: "approve" | "reject" | "send" | "kill") {
    if (!selectedId) return
    await runAction(`effect-${effectId}-${action}`, async () => {
      const res = await fetch(
        `/api/exercise/${encodeURIComponent(selectedId)}/effects/${encodeURIComponent(effectId)}`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action }),
        },
      )
      const data = (await res.json().catch(() => ({}))) as { error?: string; dispatchedViaCaldera?: boolean }
      if (!res.ok) {
        showErrorToast(data.error || `Could not ${action} that effect.`)
        await loadView(selectedId)
        return
      }
      await Promise.all([
        loadView(selectedId),
        calderaSlotId ? loadCaldera(selectedId, calderaSlotId, { fresh: true }) : Promise.resolve(),
      ])
      if (action === "approve") {
        showSuccessToast("Effect approved", "Ready for Red Cell or Admin to execute.")
      } else if (action === "send") {
        showSuccessToast(
          data.dispatchedViaCaldera ? "Dispatched to Caldera" : "Effect recorded as sent",
        )
      } else if (action === "reject") {
        showSuccessToast("Effect rejected")
      } else {
        showSuccessToast("Effect killed")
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
    if (action === "kill_all" && !window.confirm("Immediately stop all active Caldera operations in this slot?")) {
      return
    }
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
        showErrorToast(data.error || `Caldera ${action} failed.`)
        return
      }
      await Promise.all([loadView(selectedId), loadCaldera(selectedId, slotId, { fresh: true })])
      if (action === "sync_pending_links") {
        showSuccessToast(`Imported ${data.imported?.length ?? 0} paused step(s) for approval`)
      } else if (action === "import_link") {
        showSuccessToast(
          data.alreadyImported ? "Already in approval queue" : "Step imported to approval queue",
        )
      } else if (action === "kill_all") {
        showSuccessToast(`Stopped ${data.killed?.length ?? 0} active Caldera operation(s)`)
      } else if (action === "kill") {
        showSuccessToast("Caldera operation stopped")
      } else {
        const count = data.imported?.length ?? 0
        showSuccessToast(
          `Started manual op "${data.operation?.name || ""}"`,
          count > 0
            ? `Imported ${count} paused step(s) into the approval queue.`
            : "Steps will pause for White Cell approval.",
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
      showSuccessToast(input.deliverImmediately ? "Notification sent" : "Notification added to send queue")
    })
    return ok
  }

  async function updateNotification(
    injectId: string,
    action: "deliver" | "cancel" | "acknowledge" | "rescind_ack",
  ) {
    if (!selectedId) return
    await runAction(`inject-${injectId}-${action}`, async () => {
      const res = await fetch(`/api/exercise/${encodeURIComponent(selectedId)}/injects`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ injectId, action }),
      })
      if (!res.ok) {
        const d = (await res.json().catch(() => ({}))) as { error?: string }
        showErrorToast(d.error || "Could not update notification.")
        return
      }
      await loadView(selectedId)
      if (action === "acknowledge") showSuccessToast("Notification acknowledged")
      else if (action === "rescind_ack") showSuccessToast("Acknowledgement rescinded")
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

  async function seedDefaultScenario() {
    await runAction("seed-scenario", async () => {
      const res = await fetch("/api/exercise/scenarios", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "seed_default" }),
      })
      if (!res.ok) {
        const d = (await res.json().catch(() => ({}))) as { error?: string }
        showErrorToast(d.error || "Could not seed default scenario.")
        return
      }
      await Promise.all([loadScenariosAndGateways(), loadOptions()])
      showSuccessToast("Default IT + OT scenario seeded")
    })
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
      showSuccessToast(`Scenario status updated to ${status}`)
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
        showErrorToast(d.error || "Could not attach scenario to this exercise.")
        return
      }
      await loadView(selectedId)
      showSuccessToast(
        scenarioId ? "Scenario attached to exercise" : "Reverted to built-in default catalog",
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
      showSuccessToast("Gateway registered", "Copy the one-time bearer token shown below.")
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
  const visibleSlotsForVmTab = useMemo(() => {
    const slots = view?.slots || []
    if (vmFilterSlotId === "all") return slots
    return slots.filter((s) => s.id === vmFilterSlotId)
  }, [view?.slots, vmFilterSlotId])

  return (
    <div className="space-y-6">
      {loadError && (
        <div className={cn("rounded-md border px-3 py-2 text-sm text-foreground", statusSurface("error"))}>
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
                  }}
                >
                  {exercises.map((exercise) => (
                    <option key={exercise.id} value={exercise.id}>
                      {exercise.name} ({exercise.status})
                    </option>
                  ))}
                </select>
              </div>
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
                <Plus className="mr-1.5 h-4 w-4" />
                New Exercise
              </Button>
            )}
          </div>

          {view && (
            <div className="flex flex-wrap items-center gap-2">
              <Badge variant="outline">{cellLabel(view.cell)}</Badge>
              <Badge
                className={statusBadge(
                  view.exercise.status === "running"
                    ? "success"
                    : view.exercise.status === "paused"
                      ? "warning"
                      : "neutral",
                )}
              >
                {view.exercise.status}
              </Badge>
              <Badge variant="outline">
                {view.exercise.redOpsMode === "manual" ? "Manual Red Ops" : "Caldera Mode"}
              </Badge>
              {view.canManageScenarios ? (
                <button
                  type="button"
                  onClick={() => setTab("scenarios")}
                  className="inline-flex items-center rounded-md border border-border bg-muted/40 px-2 py-0.5 text-xs text-muted-foreground hover:text-foreground"
                  title="Manage exercise scenario"
                >
                  {view.activeScenario
                    ? `Scenario: ${view.activeScenario.name} v${view.activeScenario.version}`
                    : "Scenario: Built-in catalog"}
                </button>
              ) : view.activeScenario ? (
                <Badge variant="secondary">
                  {view.activeScenario.name} v{view.activeScenario.version}
                </Badge>
              ) : null}
              <span className="rounded-md border border-border px-2.5 py-1 font-mono text-xs">
                {formatClock(clockDisplayMs)}
              </span>
              {view.canManageClock && (
                <div className="flex items-center gap-1">
                  {view.exercise.status !== "running" && (
                    <Button
                      type="button"
                      size="sm"
                      variant={view.exercise.status === "draft" && view.canControl ? "outline" : "default"}
                      disabled={busy !== null}
                      onClick={() => void controlClock(view.exercise.status === "paused" ? "resume" : "start")}
                    >
                      {view.exercise.status === "paused" ? "Resume" : "Start"}
                    </Button>
                  )}
                  {view.exercise.status === "running" && (
                    <Button type="button" size="sm" variant="outline" disabled={busy !== null} onClick={() => void controlClock("pause")}>
                      Pause
                    </Button>
                  )}
                  {view.exercise.status !== "ended" && (
                    <Button type="button" size="sm" variant="outline" disabled={busy !== null} onClick={() => void controlClock("end")}>
                      End
                    </Button>
                  )}
                </div>
              )}
              {view.canSeeGrading && (
                <Button
                  asChild
                  variant="outline"
                  size="sm"
                  className={cn(pendingRoeCount > 0 && cn("border", statusSurface("warning")))}
                >
                  <Link
                    href={selectedId ? `/exercise/grading?exerciseId=${encodeURIComponent(selectedId)}` : "/exercise/grading"}
                    className="flex items-center gap-1.5"
                  >
                    Grading &amp; AAR
                    {pendingRoeCount > 0 && (
                      <Badge className={cn("px-1.5 py-0 text-[10px]", statusBadge("warning"))}>
                        {pendingRoeCount} ROE review
                      </Badge>
                    )}
                  </Link>
                </Button>
              )}
            </div>
          )}
        </div>
      )}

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
        <>
          {view.canControl && (
            <ExerciseLaunchChecklist
              exercise={view.exercise}
              slots={view.slots}
              vms={view.vms}
              members={view.members}
              setupOptions={setupOptions}
              canManage={view.canManage}
              canManageClock={view.canManageClock}
              busy={busy}
              onJumpToSetup={() => setTab("setup")}
              onProvisionAllSlots={() => void runAllSlotsLifecycle("provision")}
              onSyncAllSlots={() => void runAllSlotsLifecycle("sync_vms")}
              onSnapshotAllSlots={() => void runAllSlotsLifecycle("clean_snapshot")}
              onStartExercise={() => void controlClock("start")}
              onDeployControlZone={() => void deployControlZone()}
              onAttachControlZone={(rid) => void attachDetectedControlZone(rid)}
            />
          )}

          <div className="flex flex-wrap gap-2 border-b border-border pb-2">
            <Button type="button" size="sm" variant={tab === "vms" ? "default" : "ghost"} onClick={() => setTab("vms")}>
              VMs &amp; Consoles ({view.vms.length})
            </Button>
            {view.canSeeEffects && (
              <Button
                type="button"
                size="sm"
                variant={tab === "effects" ? "default" : "ghost"}
                className={cn(
                  (pendingEffectCount > 0 || approvedEffectCount > 0) &&
                    tab !== "effects" &&
                    cn("border", statusSurface(pendingEffectCount > 0 ? "warning" : "info")),
                )}
                onClick={() => setTab("effects")}
              >
                <span className="flex items-center gap-1.5">
                  {view.exercise.redOpsMode === "manual" ? "Red Operations & Approvals" : "Red Effects & Caldera"}
                  {pendingEffectCount > 0 && (
                    <Badge className={cn("px-1.5 py-0 text-[10px]", statusBadge("warning"))}>
                      {pendingEffectCount} pending
                    </Badge>
                  )}
                  {approvedEffectCount > 0 && (
                    <Badge className={cn("px-1.5 py-0 text-[10px]", statusBadge("info"))}>
                      {approvedEffectCount} ready
                    </Badge>
                  )}
                </span>
              </Button>
            )}
            {view.canSeeEffects && (
              <Button
                type="button"
                size="sm"
                variant={tab === "red-infra" ? "default" : "ghost"}
                onClick={() => setTab("red-infra")}
              >
                Red Infrastructure
              </Button>
            )}
            <Button
              type="button"
              size="sm"
              variant={tab === "injects" ? "default" : "ghost"}
              className={cn(
                (pendingNotificationCount > 0 || dueQueuedNotificationCount > 0) &&
                  tab !== "injects" &&
                  cn("border", statusSurface("warning")),
              )}
              onClick={() => setTab("injects")}
            >
              <span className="flex items-center gap-1.5">
                {(pendingNotificationCount > 0 || dueQueuedNotificationCount > 0) && (
                  <span className="relative flex h-2 w-2">
                    <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-amber-400 opacity-75" />
                    <span className="relative inline-flex h-2 w-2 rounded-full bg-amber-500" />
                  </span>
                )}
                Notifications
                {dueQueuedNotificationCount > 0 && (
                  <Badge className={cn("ml-0.5 px-1.5 py-0 text-[10px]", statusBadge("warning"))}>
                    {dueQueuedNotificationCount} ready to send
                  </Badge>
                )}
                {pendingNotificationCount > 0 ? (
                  <Badge className={cn("ml-0.5 px-1.5 py-0 text-[10px]", statusBadge("warning"))}>
                    {pendingNotificationCount} pending
                  </Badge>
                ) : dueQueuedNotificationCount === 0 ? (
                  <span>({view.injects.length})</span>
                ) : null}
              </span>
            </Button>
            {view.canSeeGrading && (
              <Button type="button" size="sm" variant={tab === "emulation" ? "default" : "ghost"} onClick={() => setTab("emulation")}>
                Emulation &amp; Fake Internet
              </Button>
            )}
            {view.canControl && (
              <Button type="button" size="sm" variant={tab === "setup" ? "default" : "ghost"} onClick={() => setTab("setup")}>
                User &amp; Team Management ({view.slots.length})
              </Button>
            )}
            {view.canManageScenarios && (
              <Button type="button" size="sm" variant={tab === "scenarios" ? "default" : "ghost"} onClick={() => setTab("scenarios")}>
                Scenarios
              </Button>
            )}
            {view.canManageScenarios && (
              <Button type="button" size="sm" variant={tab === "gateway" ? "default" : "ghost"} onClick={() => setTab("gateway")}>
                Gateway Bridge
              </Button>
            )}
          </div>

          {/* ── TAB: VMS & CONSOLES ─────────────────────────────────────────── */}
          {tab === "vms" && (
            <div className="space-y-4">
              {view.cell === "blue" && view.exercise.status === "paused" ? (
                <div className={cn("rounded-md border p-4 text-sm", statusSurface("warning"))}>
                  <p className="font-semibold">Exercise Paused (PAUSEX)</p>
                  <p className="mt-1 text-xs text-muted-foreground">
                    Blue Team VM and console access is suspended while the exercise is paused. Any active VM consoles have been disconnected and will be restored when Exercise Control resumes the exercise.
                  </p>
                </div>
              ) : (
                <>
              {view.slots.length > 1 && (
                <div className="flex flex-wrap items-center gap-2">
                  <Label htmlFor="vm-team-filter" className="text-xs text-muted-foreground">
                    Filter by team
                  </Label>
                  <select
                    id="vm-team-filter"
                    className="h-8 rounded-md border border-input bg-background px-2.5 text-xs"
                    value={vmFilterSlotId}
                    onChange={(e) => setVmFilterSlotId(e.target.value)}
                  >
                    <option value="all">All blue teams ({view.slots.length})</option>
                    {view.slots.map((s) => (
                      <option key={s.id} value={s.id}>
                        {s.name} ({s.rangeId})
                      </option>
                    ))}
                  </select>
                </div>
              )}

              {view.slots.length === 0 ? (
                <Card>
                  <CardContent className="flex flex-wrap items-center justify-between gap-3 pt-6 text-sm text-muted-foreground">
                    <span>No blue-team slots are configured for this exercise yet.</span>
                    {view.canControl && (
                      <Button type="button" size="sm" onClick={() => setTab("setup")}>
                        Configure Blue Team Slots
                      </Button>
                    )}
                  </CardContent>
                </Card>
              ) : (
                visibleSlotsForVmTab.map((slot) => {
                  const slotVms = view.vms.filter((v) => v.slotId === slot.id)
                  const blueVms = slotVms.filter((v) => v.cell === "blue")
                  const redVms = slotVms.filter((v) => v.cell === "red")
                  const showCellGroups = blueVms.length > 0 && redVms.length > 0
                  const renderVmRow = (vm: VmView) => (
                    <li key={vm.proxmoxId} className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border px-3 py-2 text-sm">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-medium">{vm.name}</span>
                        <span className="font-mono text-xs text-muted-foreground">VMID {vm.proxmoxId}</span>
                        {vm.ip && <span className="font-mono text-xs text-muted-foreground">{vm.ip}</span>}
                        <Badge variant="outline">{vm.zone.toUpperCase()}</Badge>
                        <Badge variant="outline">{vm.cell}</Badge>
                        {vm.roleTag && <Badge variant="secondary">{vm.roleTag}</Badge>}
                        {vm.viewOnly && <Badge className={statusBadge("info")}>View only (server enforced)</Badge>}
                      </div>
                      <div className="flex flex-wrap items-center gap-1.5">
                        <Button asChild variant="outline" size="sm">
                          <a
                            href={`/novnc-console.html?vmId=${vm.proxmoxId}&vmName=${encodeURIComponent(vm.name)}`}
                            target="_blank"
                            rel="noreferrer"
                          >
                            {vm.viewOnly ? "View console" : "Open console"}
                          </a>
                        </Button>
                        {vm.canPower && (
                          <>
                            <Button type="button" size="sm" variant="ghost" disabled={busy !== null} onClick={() => void powerVm(vm.proxmoxId, "start")}>
                              Start
                            </Button>
                            <Button type="button" size="sm" variant="ghost" disabled={busy !== null} onClick={() => void powerVm(vm.proxmoxId, "reset")}>
                              Restart
                            </Button>
                            <Button type="button" size="sm" variant="ghost" disabled={busy !== null} onClick={() => void powerVm(vm.proxmoxId, "stop")}>
                              Stop
                            </Button>
                          </>
                        )}
                        {view.canManage && (
                          <Button type="button" size="sm" variant="ghost" onClick={() => void removeVm(vm.proxmoxId)}>
                            Unmap
                          </Button>
                        )}
                      </div>
                    </li>
                  )
                  return (
                    <Card key={slot.id}>
                      <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2 space-y-0">
                        <div className="flex flex-wrap items-center gap-2">
                          <CardTitle className="text-base font-semibold">{slot.name}</CardTitle>
                          <Badge variant="outline" className="font-mono">
                            Range {slot.rangeId}
                          </Badge>
                          <Badge
                            className={statusBadge(
                              slot.status === "error"
                                ? "error"
                                : slot.status === "provisioning" || slot.status === "resetting"
                                  ? "warning"
                                  : slotVms.length === 0
                                    ? "neutral"
                                    : "success",
                            )}
                          >
                            {slot.status === "ready" && slotVms.length === 0 ? "awaiting deploy / sync" : slot.status}
                          </Badge>
                        </div>
                        {view.canManage && (
                          <Button type="button" size="sm" variant="outline" disabled={busy !== null} onClick={() => void slotLifecycle(slot.id, "sync_vms")}>
                            Sync VMs from Ludus
                          </Button>
                        )}
                      </CardHeader>
                      <CardContent>
                        {slotVms.length === 0 ? (
                          <p className="text-sm text-muted-foreground">
                            No VMs are mapped for your cell in this slot yet.{view.canManage ? " Deploy the range or click Sync VMs from Ludus." : ""}
                          </p>
                        ) : showCellGroups ? (
                          <div className="space-y-4">
                            <div className="space-y-2">
                              <p className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                                Blue Team Infrastructure (visible to Blue &amp; White)
                              </p>
                              <ul className="space-y-2">{blueVms.map(renderVmRow)}</ul>
                            </div>
                            <div className="space-y-2">
                              <p className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                                Red Zone Infrastructure (VLAN 99 — hidden from Blue)
                              </p>
                              <ul className="space-y-2">{redVms.map(renderVmRow)}</ul>
                            </div>
                          </div>
                        ) : (
                          <ul className="space-y-2">{slotVms.map(renderVmRow)}</ul>
                        )}
                      </CardContent>
                    </Card>
                  )
                })
              )}
                </>
              )}
            </div>
          )}

          {/* ── TAB: RED EFFECTS & CALDERA / MANUAL RED OPS ─────────────────── */}
          {tab === "effects" && view.canSeeEffects && (
            view.exercise.redOpsMode === "manual" ? (
              <ManualRedOpsPanel
                key={view.exercise.id}
                slots={view.slots}
                selectedSlotId={calderaSlotId}
                onSelectSlotId={setCalderaSlotId}
                catalog={view.catalog}
                effectTargets={view.effectTargets}
                effects={view.effects}
                cell={view.cell}
                canChooseEffect={view.canChooseEffect}
                canApproveEffect={view.canApproveEffect}
                canSendApprovedEffect={view.canSendApprovedEffect}
                canKillCaldera={view.canKillCaldera}
                canSeeGrading={view.canSeeGrading}
                busy={busy}
                onProposeEffect={proposeCatalogEffect}
                onEffectAction={handleEffectAction}
              />
            ) : (
              <div className="space-y-4">
                {!view.exercise.controlRangeId && !view.exercise.controlCalderaUrl && view.canManage && (
                  <div
                    className={cn(
                      "flex flex-wrap items-center justify-between gap-3 rounded-md border px-4 py-3 text-sm",
                      statusSurface("warning"),
                    )}
                  >
                    <div>
                      <p className="font-medium text-foreground">
                        Control Zone prerequisite: no shared Caldera Control Zone is attached
                      </p>
                      <p className="text-xs text-muted-foreground">
                        Deploy or attach a <code className="font-mono">training-control-zone</code> range for automated Caldera operations, or switch this exercise to Human-Led / Manual Red mode under User &amp; Team Management.
                      </p>
                    </div>
                    <div className="flex flex-wrap items-center gap-2">
                      {setupOptions?.controlZone.recommendedRangeId && (
                        <Button
                          type="button"
                          size="sm"
                          disabled={busy !== null}
                          onClick={() => void attachDetectedControlZone(setupOptions.controlZone.recommendedRangeId!)}
                        >
                          <Server className="mr-1.5 h-3.5 w-3.5" />
                          Attach {setupOptions.controlZone.recommendedRangeId}
                        </Button>
                      )}
                      <Button
                        type="button"
                        size="sm"
                        variant={setupOptions?.controlZone.recommendedRangeId ? "outline" : "default"}
                        disabled={busy !== null || setupOptions?.controlZone.blueprintInstalled === false}
                        onClick={() => void deployControlZone()}
                      >
                        <Rocket className="mr-1.5 h-3.5 w-3.5" />
                        Deploy Control Zone ({setupOptions?.controlZone.suggestedNewRangeId || "CTRL1"})
                      </Button>
                    </div>
                  </div>
                )}
                <CalderaConnectorPanel
                  slots={view.slots}
                  selectedSlotId={calderaSlotId}
                  onSelectSlotId={setCalderaSlotId}
                  catalog={view.catalog}
                  effectTargets={view.effectTargets}
                  effects={view.effects}
                  caldera={caldera}
                  calderaLoading={calderaLoading}
                  cell={view.cell}
                  isAdmin={isAdmin}
                  canChooseEffect={view.canChooseEffect}
                  canApproveEffect={view.canApproveEffect}
                  canSendApprovedEffect={view.canSendApprovedEffect}
                  canKillCaldera={view.canKillCaldera}
                  canManageScenarios={view.canManageScenarios}
                  busy={busy}
                  onRefreshCaldera={(slotId, fresh) => loadCaldera(selectedId, slotId, { fresh })}
                  onProposeCatalogEffect={proposeCatalogEffect}
                  onProposeCalderaAbility={proposeCalderaAbility}
                  onEffectAction={handleEffectAction}
                  onCalderaAction={handleCalderaAction}
                  onFetchLinkOutput={fetchCalderaLinkOutput}
                  onCopyText={handleCopyText}
                  onJumpToScenarios={() => setTab("scenarios")}
                  onJumpToSetup={view.canControl ? () => setTab("setup") : undefined}
                />
              </div>
            )
          )}

          {/* ── TAB: RED INFRASTRUCTURE (ADAPTIX / REDIRECTOR / REFLECTRA) ─── */}
          {tab === "red-infra" && view.canSeeEffects && (
            <RedInfraPanel
              exerciseId={selectedId}
              slots={view.slots}
              selectedSlotId={calderaSlotId}
              onSelectSlotId={setCalderaSlotId}
              canAct={view.canChooseEffect}
            />
          )}

          {/* ── TAB: NOTIFICATIONS QUEUE ────────────────────────────────────── */}
          {tab === "injects" && (
            <NotificationsQueuePanel
              injects={view.injects}
              slots={view.slots}
              templates={injectTemplates}
              canManageClockAndInjects={view.canManageClockAndInjects}
              isAdmin={isAdmin}
              cell={view.cell}
              currentUsername={view.username}
              elapsedClockMs={clockDisplayMs}
              exerciseStatus={view.exercise.status}
              busy={busy}
              onCreateNotification={createNotification}
              onUpdateNotification={updateNotification}
            />
          )}

          {/* ── TAB: EMULATION & FAKE INTERNET ──────────────────────────────── */}
          {tab === "emulation" && view.canSeeGrading && (
            <EmulationPanel
              slots={view.slots}
              selectedSlotId={emulationSlotId}
              onSelectSlot={(sid) => {
                setEmulationSlotId(sid)
                if (selectedId) void loadEmulationStatus(selectedId, sid)
              }}
              status={emulationStatus}
              loading={emulationLoading}
              busyAction={busy}
              canManage={view.canManageClockAndInjects}
              onRefresh={(sid) => (selectedId ? loadEmulationStatus(selectedId, sid) : Promise.resolve())}
              onEnableTesting={handleEmulationEnableTesting}
              onRestartFakeInternet={handleRestartFakeInternet}
              onPublishCustomSite={handlePublishCustomSite}
              onWorkstationAction={handleWorkstationEmulationAction}
            />
          )}

          {/* ── TAB: SLOTS & CELLS ──────────────────────────────────────────── */}
          {tab === "setup" && view.canControl && (
            <div className="space-y-6">
              {/* RED OPERATIONS MODE SWITCHER */}
              {view.canManage && (
                <Card>
                  <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2 space-y-0 pb-3">
                    <div>
                      <CardTitle className="flex items-center gap-2 text-base font-semibold">
                        <ClipboardCheck className="h-4 w-4 text-muted-foreground" />
                        Red Cell Operations Mode
                      </CardTitle>
                      <p className="text-xs text-muted-foreground">
                        Caldera mode requires a dedicated Control Zone range. Human-Led / Manual Red mode skips the Control Zone and tracks White Cell approvals and execution logs directly in LUX.
                      </p>
                    </div>
                    <div className="flex flex-wrap gap-2">
                      <Button
                        type="button"
                        size="sm"
                        variant={view.exercise.redOpsMode !== "manual" ? "default" : "outline"}
                        disabled={busy !== null}
                        onClick={() => void updateRedOpsMode("caldera")}
                      >
                        <Server className="mr-1.5 h-3.5 w-3.5" />
                        Caldera Automated
                      </Button>
                      <Button
                        type="button"
                        size="sm"
                        variant={view.exercise.redOpsMode === "manual" ? "default" : "outline"}
                        disabled={busy !== null}
                        onClick={() => void updateRedOpsMode("manual")}
                      >
                        <ClipboardCheck className="mr-1.5 h-3.5 w-3.5" />
                        Human-Led / Manual Red
                      </Button>
                    </div>
                  </CardHeader>
                </Card>
              )}

              {/* SHARED OUT-OF-SCOPE CONTROL RANGE (CALDERA) */}
              {view.canManage && view.exercise.redOpsMode !== "manual" && (
                <Card>
                  <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2 space-y-0">
                    <div>
                      <CardTitle className="flex items-center gap-2 text-base font-semibold">
                        <Server className="h-4 w-4 text-muted-foreground" />
                        Shared Control Range — Out-of-Scope Caldera
                      </CardTitle>
                      <p className="text-xs text-muted-foreground">
                        Prerequisite for Caldera mode: point this exercise at a dedicated <code className="font-mono">training-control-zone</code> range hosting Caldera so Blue Teams performing recon inside their own ranges never discover a Caldera VM.
                      </p>
                    </div>
                    <div className="flex flex-wrap items-center gap-2">
                      {view.exercise.controlCalderaUrl ? (
                        <Badge className={statusBadge("success")}>
                          Connected ({view.exercise.controlRangeId || "custom"})
                        </Badge>
                      ) : view.exercise.controlRangeId ? (
                        <Badge className={statusBadge("info")}>
                          Attached ({view.exercise.controlRangeId})
                        </Badge>
                      ) : (
                        <Badge className={statusBadge("warning")}>Control Zone not attached</Badge>
                      )}
                      <Button
                        type="button"
                        size="sm"
                        variant={view.exercise.controlRangeId ? "outline" : "default"}
                        disabled={busy !== null || setupOptions?.controlZone.blueprintInstalled === false}
                        onClick={() => void deployControlZone()}
                      >
                        <Rocket className="mr-1.5 h-3.5 w-3.5" />
                        Deploy Control Zone ({setupOptions?.controlZone.suggestedNewRangeId || "CTRL1"})
                      </Button>
                    </div>
                  </CardHeader>
                  <CardContent className="space-y-4">
                    <div className="grid gap-4 md:grid-cols-3">
                      <div className="space-y-2">
                        <Label htmlFor="ctrl-range-id">Control Zone Range ID</Label>
                        <div className="flex gap-2">
                          <Input
                            id="ctrl-range-id"
                            className="font-mono"
                            value={ctrlRangeId}
                            onChange={(e) => setCtrlRangeId(e.target.value.toUpperCase())}
                            placeholder="e.g. CTRL1"
                          />
                          {availableExistingRanges.length > 0 && (
                            <select
                              aria-label="Pick existing range as Control Zone"
                              className="h-10 max-w-[160px] rounded-md border border-input bg-background px-2 text-xs"
                              value=""
                              onChange={(e) => {
                                if (e.target.value) setCtrlRangeId(e.target.value)
                              }}
                            >
                              <option value="">Pick range…</option>
                              {availableExistingRanges.map((r) => (
                                <option key={r.rangeId} value={r.rangeId}>
                                  {r.rangeId} ({r.vmCount} VMs)
                                </option>
                              ))}
                            </select>
                          )}
                        </div>
                      </div>
                      <div className="space-y-2">
                        <Label htmlFor="ctrl-transport">Caldera transport</Label>
                        <select
                          id="ctrl-transport"
                          className={SELECT_CLASS}
                          value={ctrlCalderaTransport}
                          onChange={(e) => setCtrlCalderaTransport(e.target.value as ExerciseCalderaTransport)}
                        >
                          <option value="guest_agent">QEMU guest-agent relay (air-gapped)</option>
                          <option value="direct">Direct HTTP(S)</option>
                          <option value="ssh_tunnel">SSH tunnel via Ludus host</option>
                        </select>
                      </div>
                      <div className="flex flex-wrap items-end gap-2">
                        <Button
                          type="button"
                          size="sm"
                          disabled={busy !== null || !ctrlRangeId.trim()}
                          onClick={() => void saveControlRange({ discover: true })}
                        >
                          Auto-discover Caldera
                        </Button>
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          disabled={busy !== null}
                          onClick={() => setShowCtrlAdv((v) => !v)}
                        >
                          {showCtrlAdv ? "Hide details" : "Manual fields"}
                        </Button>
                        {view.exercise.controlCalderaUrl && (
                          <Button
                            type="button"
                            size="sm"
                            variant="ghost"
                            disabled={busy !== null}
                            onClick={() => void saveControlRange({ clear: true })}
                          >
                            Clear
                          </Button>
                        )}
                      </div>
                    </div>

                    {showCtrlAdv && (
                      <div className="grid gap-4 rounded-md border border-border bg-muted/20 p-3 md:grid-cols-3">
                        <div className="space-y-1.5">
                          <Label htmlFor="ctrl-url">Caldera URL</Label>
                          <Input
                            id="ctrl-url"
                            value={ctrlCalderaUrl}
                            onChange={(e) => setCtrlCalderaUrl(e.target.value)}
                            placeholder="http://10.1.99.10:8888"
                          />
                        </div>
                        <div className="space-y-1.5">
                          <Label htmlFor="ctrl-key">Caldera red API key</Label>
                          <Input
                            id="ctrl-key"
                            type="password"
                            value={ctrlCalderaKey}
                            onChange={(e) => setCtrlCalderaKey(e.target.value)}
                            placeholder={view.exercise.controlCalderaHasApiKey ? "Saved (leave blank to keep)" : "Encrypted at rest"}
                          />
                        </div>
                        <div className="space-y-1.5">
                          <Label htmlFor="ctrl-vmid">Caldera VM Proxmox ID</Label>
                          <div className="flex gap-2">
                            <Input
                              id="ctrl-vmid"
                              value={ctrlCalderaVmId}
                              onChange={(e) => setCtrlCalderaVmId(e.target.value)}
                              placeholder="e.g. 125"
                            />
                            <Button type="button" size="sm" disabled={busy !== null} onClick={() => void saveControlRange()}>
                              Save
                            </Button>
                          </div>
                        </div>
                      </div>
                    )}
                  </CardContent>
                </Card>
              )}

              {/* BLUE TEAM SLOTS */}
              {view.canManage && (
                <Card>
                  <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2 space-y-0">
                    <div>
                      <CardTitle className="text-base font-semibold">Blue team slots (1 Ludus range per team)</CardTitle>
                      <p className="text-xs text-muted-foreground">
                        Range IDs and blueprints are autopopulated from your live Ludus server.
                      </p>
                    </div>
                    <div className="flex items-center gap-2">
                      <Button type="button" size="sm" variant="ghost" disabled={optionsLoading} onClick={() => void loadOptions()}>
                        <RefreshCw className={cn("mr-1.5 h-3.5 w-3.5", optionsLoading && "animate-spin")} />
                        Refresh
                      </Button>
                      <Button type="button" size="sm" variant="destructive" onClick={() => void deleteExercise()}>
                        Delete exercise
                      </Button>
                    </div>
                  </CardHeader>
                  <CardContent className="space-y-5">
                    <div className="flex flex-wrap gap-2">
                      <Button
                        type="button"
                        size="sm"
                        variant={slotMode === "hotclone" ? "default" : "outline"}
                        disabled={hotcloneSources.length === 0}
                        onClick={() => {
                          setSlotMode("hotclone")
                          setSlotRangeId(generateNextRangeId(allUsedRangeIds, "EX", view.slots.length + 1))
                        }}
                      >
                        New from Hot Clone ({hotcloneSources.length} ready)
                      </Button>
                      <Button
                        type="button"
                        size="sm"
                        variant={slotMode === "new" ? "default" : "outline"}
                        onClick={() => {
                          setSlotMode("new")
                          setSlotRangeId(generateNextRangeId(allUsedRangeIds, "EX", view.slots.length + 1))
                        }}
                      >
                        New from Blueprint
                      </Button>
                      <Button
                        type="button"
                        size="sm"
                        variant={slotMode === "existing" ? "default" : "outline"}
                        disabled={availableExistingRanges.length === 0}
                        onClick={() => {
                          setSlotMode("existing")
                          setSlotRangeId(availableExistingRanges[0]?.rangeId || "")
                        }}
                      >
                        Attach existing range ({availableExistingRanges.length} available)
                      </Button>
                    </div>

                    <div className="grid gap-4 md:grid-cols-4">
                      <div className="space-y-2">
                        <Label htmlFor="slot-name">Team name</Label>
                        <Input id="slot-name" value={slotName} onChange={(e) => setSlotName(e.target.value)} />
                      </div>

                      <div className="space-y-2">
                        <Label htmlFor="slot-range">
                          {slotMode === "existing" ? "Existing Ludus range" : "Range ID (auto-assigned)"}
                        </Label>
                        {slotMode !== "existing" ? (
                          <div className="flex gap-1.5">
                            <Input
                              id="slot-range"
                              className="font-mono"
                              value={slotRangeId}
                              onChange={(e) => setSlotRangeId(e.target.value.toUpperCase())}
                            />
                            <Button
                              type="button"
                              variant="outline"
                              size="icon"
                              title="Generate another available Range ID"
                              onClick={() =>
                                setSlotRangeId(
                                  generateNextRangeId([...allUsedRangeIds, slotRangeId], "EX", view.slots.length + 2),
                                )
                              }
                            >
                              <RefreshCw className="h-4 w-4" />
                            </Button>
                          </div>
                        ) : (
                          <select
                            id="slot-range"
                            className={SELECT_CLASS}
                            value={slotRangeId}
                            onChange={(e) => setSlotRangeId(e.target.value)}
                          >
                            {availableExistingRanges.map((r) => (
                              <option key={r.rangeId} value={r.rangeId}>
                                {r.rangeId} — {r.name} ({r.rangeState}, {r.vmCount} VMs)
                              </option>
                            ))}
                          </select>
                        )}
                      </div>

                      {slotMode === "hotclone" && (
                        <div className="space-y-2">
                          <Label htmlFor="slot-hc-source">Hot Clone source</Label>
                          <select
                            id="slot-hc-source"
                            className={SELECT_CLASS}
                            value={slotHotcloneSourceId}
                            onChange={(e) => setSlotHotcloneSourceId(e.target.value)}
                          >
                            {hotcloneSources.map((src) => (
                              <option key={src.id} value={src.id}>
                                {src.recommended ? "★ " : ""}
                                {src.label} ({src.vmCount} VMs)
                              </option>
                            ))}
                          </select>
                        </div>
                      )}

                      {slotMode === "new" && (
                        <div className="space-y-2">
                          <Label htmlFor="slot-bp">Blueprint</Label>
                          <select
                            id="slot-bp"
                            className={SELECT_CLASS}
                            value={slotBlueprint}
                            onChange={(e) => setSlotBlueprint(e.target.value)}
                          >
                            {(setupOptions?.blueprints || []).length === 0 ? (
                              <option value="ryokubaka-ludus-source-meow/training-range">
                                training-range (install in Blueprints)
                              </option>
                            ) : (
                              setupOptions!.blueprints.map((bp) => (
                                <option key={bp.id} value={bp.id}>
                                  {bp.recommended ? "★ " : ""}
                                  {bp.name}
                                </option>
                              ))
                            )}
                          </select>
                        </div>
                      )}

                      {view.exercise.redOpsMode !== "manual" && (
                        <div className="space-y-2">
                          <Label htmlFor="slot-caldera-transport">Caldera transport</Label>
                          <select
                            id="slot-caldera-transport"
                            className={SELECT_CLASS}
                            value={slotCalderaTransport}
                            onChange={(e) => setSlotCalderaTransport(e.target.value as ExerciseCalderaTransport)}
                          >
                            <option value="guest_agent">QEMU guest-agent relay (air-gapped)</option>
                            <option value="direct">Direct HTTP(S)</option>
                            <option value="ssh_tunnel">SSH tunnel via Ludus host</option>
                          </select>
                        </div>
                      )}
                    </div>

                    <div className="flex flex-wrap items-center justify-between gap-2">
                      {view.exercise.redOpsMode !== "manual" && (
                        <button
                          type="button"
                          className="text-xs text-muted-foreground underline hover:text-foreground"
                          onClick={() => setShowSlotCalderaAdv((v) => !v)}
                        >
                          {showSlotCalderaAdv ? "Hide Caldera override fields" : "Optional: custom per-slot Caldera URL / API key"}
                        </button>
                      )}
                      <Button type="button" className="ml-auto" disabled={busy !== null || !slotName.trim() || !slotRangeId.trim()} onClick={() => void addSlot()}>
                        Add blue-team slot
                      </Button>
                    </div>

                    {view.exercise.redOpsMode !== "manual" && showSlotCalderaAdv && (
                      <div className="grid gap-4 rounded-md border border-border bg-muted/20 p-3 md:grid-cols-2">
                        <div className="space-y-2">
                          <Label htmlFor="slot-caldera-url">Caldera URL override</Label>
                          <Input
                            id="slot-caldera-url"
                            value={slotCalderaUrl}
                            onChange={(e) => setSlotCalderaUrl(e.target.value)}
                            placeholder="Leave blank to use Shared Control Range or VLAN 99 auto-discovery"
                          />
                        </div>
                        <div className="space-y-2">
                          <Label htmlFor="slot-caldera-key">Caldera red API key</Label>
                          <Input
                            id="slot-caldera-key"
                            type="password"
                            value={slotCalderaKey}
                            onChange={(e) => setSlotCalderaKey(e.target.value)}
                            placeholder="Encrypted at rest"
                          />
                        </div>
                      </div>
                    )}

                    {view.slots.length > 0 && (
                      <ul className="space-y-3 pt-2">
                        {view.slots.map((slot) => (
                          <li key={slot.id} className="rounded-md border border-border p-3 text-sm">
                            <div className="flex flex-wrap items-center justify-between gap-2">
                              <div className="flex flex-wrap items-center gap-2">
                                <span className="font-medium">{slot.name}</span>
                                <Badge variant="outline" className="font-mono">
                                  {slot.rangeId}
                                </Badge>
                                <Badge className={statusBadge(slot.hotcloneSourceId ? "success" : "neutral")}>
                                  {slot.hotcloneSourceId ? "Hot Clone" : "Blueprint"}
                                </Badge>
                                <Badge className={statusBadge(slot.testingEnabled ? "success" : "warning")}>
                                  {slot.testingEnabled ? "Testing Mode (No Internet)" : "Testing Mode Off"}
                                </Badge>
                                {view.exercise.redOpsMode !== "manual" && (
                                  <>
                                    <Badge variant="secondary">{slot.calderaTransport}</Badge>
                                    {slot.calderaUrl ? (
                                      <span className="font-mono text-xs text-muted-foreground">{slot.calderaUrl}</span>
                                    ) : view.exercise.controlCalderaUrl ? (
                                      <Badge className={statusBadge("info")}>Shared Control Caldera</Badge>
                                    ) : null}
                                  </>
                                )}
                              </div>
                              <div className="flex flex-wrap gap-1.5">
                                <Button type="button" size="sm" variant="outline" disabled={busy !== null} onClick={() => void slotLifecycle(slot.id, "provision")}>
                                  {slot.hotcloneSourceId ? "Hot Clone deploy" : "Build / deploy"}
                                </Button>
                                <Button type="button" size="sm" variant="outline" disabled={busy !== null} onClick={() => void slotLifecycle(slot.id, "sync_vms")}>
                                  Sync VMs
                                </Button>
                                {!slot.testingEnabled && (
                                  <Button type="button" size="sm" variant="outline" disabled={busy !== null} onClick={() => void slotLifecycle(slot.id, "enable_testing")}>
                                    Enable Testing Mode
                                  </Button>
                                )}
                                <Button type="button" size="sm" variant="outline" disabled={busy !== null} onClick={() => void slotLifecycle(slot.id, "clean_snapshot")}>
                                  Clean snapshot
                                </Button>
                                <Button type="button" size="sm" variant="outline" disabled={busy !== null} onClick={() => void slotLifecycle(slot.id, "reset")}>
                                  Reset slot
                                </Button>
                                <Button type="button" size="sm" variant="ghost" onClick={() => void deleteSlot(slot.id)}>
                                  Remove
                                </Button>
                              </div>
                            </div>
                            {slot.lastError && <p className="mt-1 text-xs text-destructive">{slot.lastError}</p>}
                          </li>
                        ))}
                      </ul>
                    )}
                  </CardContent>
                </Card>
              )}

              {/* ASSIGN USERS TO CELLS */}
              <Card>
                <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2 space-y-0">
                  <div>
                    <CardTitle className="text-base font-semibold">Assign users to cells</CardTitle>
                    <p className="text-xs text-muted-foreground">
                      Select an existing Ludus user to grant cell-scoped access.{" "}
                      <Link href="/users" className="text-primary underline">
                        Create new Ludus users
                      </Link>
                    </p>
                  </div>
                </CardHeader>
                <CardContent className="space-y-4">
                  <div className="grid gap-4 md:grid-cols-4">
                    <div className="space-y-2">
                      <Label htmlFor="exercise-user">Ludus user</Label>
                      <select
                        id="exercise-user"
                        className={SELECT_CLASS}
                        disabled={unassignedUsersForExercise.length === 0}
                        value={memberName}
                        onChange={(e) => setMemberName(e.target.value)}
                      >
                        {unassignedUsersForExercise.length === 0 ? (
                          <option value="">All Ludus users are already assigned</option>
                        ) : (
                          unassignedUsersForExercise.map((u) => (
                            <option key={u.username} value={u.username}>
                              {u.displayName}
                              {u.isAdmin ? " (admin)" : ""}
                            </option>
                          ))
                        )}
                      </select>
                    </div>
                    <div className="space-y-2">
                      <Label htmlFor="exercise-cell">Cell</Label>
                      <select
                        id="exercise-cell"
                        className={SELECT_CLASS}
                        value={memberCell}
                        onChange={(e) => setMemberCell(e.target.value as ExerciseCell)}
                      >
                        <option value="blue">Blue (team defender)</option>
                        <option value="white">White (trainer / assessor)</option>
                        <option value="red">Red (offensive operator)</option>
                        <option value="control">Exercise control</option>
                      </select>
                    </div>
                    <div className="space-y-2">
                      <Label htmlFor="exercise-member-slot">Team slot</Label>
                      <select
                        id="exercise-member-slot"
                        disabled={Boolean(view.memberSlotId)}
                        className={SELECT_CLASS}
                        value={effectiveMemberSlotId}
                        onChange={(e) => setMemberSlotId(e.target.value)}
                      >
                        {memberCell !== "blue" && !view.memberSlotId ? <option value="">All slots</option> : null}
                        {memberCell === "blue" && view.slots.length === 0 ? (
                          <option value="">Add a blue-team slot first</option>
                        ) : null}
                        {view.slots.map((s) => (
                          <option key={s.id} value={s.id}>
                            {s.name} ({s.rangeId})
                          </option>
                        ))}
                      </select>
                    </div>
                    <div className="flex items-end">
                      <Button
                        type="button"
                        disabled={busy !== null || !memberName || (memberCell === "blue" && !effectiveMemberSlotId)}
                        onClick={() => void addMember()}
                      >
                        Assign user
                      </Button>
                    </div>
                  </div>
                  {view.members.length === 0 ? (
                    <p className="text-sm text-muted-foreground">No users are assigned to this exercise yet.</p>
                  ) : (
                    <ul className="space-y-1.5 text-sm">
                      {view.members.map((member) => (
                        <li key={member.username} className="flex items-center justify-between rounded-md border border-border px-3 py-1.5">
                          <div className="flex flex-wrap items-center gap-2">
                            <strong>{member.username}</strong>
                            <Badge variant="outline">{cellLabel(member.cell)}</Badge>
                            <span className="text-xs text-muted-foreground">
                              {member.slotId ? slotById.get(member.slotId)?.name ?? member.slotId : "All slots"}
                            </span>
                          </div>
                          <Button type="button" size="sm" variant="ghost" onClick={() => void removeMember(member.username)}>
                            Remove
                          </Button>
                        </li>
                      ))}
                    </ul>
                  )}
                </CardContent>
              </Card>

              {/* MANUAL VM MAPPING OVERRIDE */}
              {view.canManage && view.slots.length > 0 && (
                <Card>
                  <CardHeader className="flex flex-row items-center justify-between space-y-0">
                    <div>
                      <CardTitle className="text-base font-semibold">Manual VM mapping override</CardTitle>
                      <p className="text-xs text-muted-foreground">
                        Sync VMs maps every VM automatically. Open this only to add an individual unmapped VM from Ludus.
                      </p>
                    </div>
                    <Button type="button" size="sm" variant="outline" onClick={() => setShowManualVmOverride((v) => !v)}>
                      {showManualVmOverride ? "Hide" : "Show override"}
                    </Button>
                  </CardHeader>
                  {showManualVmOverride && (
                    <CardContent className="grid gap-4 md:grid-cols-4">
                      <div className="space-y-2">
                        <Label htmlFor="exercise-vm-slot">Slot</Label>
                        <select
                          id="exercise-vm-slot"
                          className={SELECT_CLASS}
                          value={vmSlotId}
                          onChange={(e) => setVmSlotId(e.target.value)}
                        >
                          {view.slots.map((s) => (
                            <option key={s.id} value={s.id}>
                              {s.name} ({s.rangeId})
                            </option>
                          ))}
                        </select>
                      </div>
                      <div className="space-y-2 md:col-span-2">
                        <Label htmlFor="exercise-vm-picker">Unmapped VM in Ludus range</Label>
                        <select
                          id="exercise-vm-picker"
                          className={SELECT_CLASS}
                          disabled={unmappedVmsForSelectedSlot.length === 0}
                          value={vmSelectedProxmoxId}
                          onChange={(e) => {
                            setVmSelectedProxmoxId(e.target.value)
                            const picked = unmappedVmsForSelectedSlot.find((v) => String(v.proxmoxId) === e.target.value)
                            if (picked) setVmCell(picked.cell)
                          }}
                        >
                          {unmappedVmsForSelectedSlot.length === 0 ? (
                            <option value="">All discovered VMs in this slot are already mapped</option>
                          ) : (
                            unmappedVmsForSelectedSlot.map((v) => (
                              <option key={v.proxmoxId} value={v.proxmoxId}>
                                {v.name} — VMID {v.proxmoxId}
                                {v.ip ? ` (${v.ip})` : ""} · suggested: {v.cell}
                              </option>
                            ))
                          )}
                        </select>
                      </div>
                      <div className="flex items-end gap-2">
                        <div className="flex-1 space-y-2">
                          <Label htmlFor="exercise-vm-cell">Cell</Label>
                          <select
                            id="exercise-vm-cell"
                            className={SELECT_CLASS}
                            value={vmCell}
                            onChange={(e) => setVmCell(e.target.value as ExerciseVmCell)}
                          >
                            <option value="blue">Blue</option>
                            <option value="red">Red</option>
                            <option value="control">Control Infra (Fake Internet / GHOSTS)</option>
                          </select>
                        </div>
                        <Button type="button" disabled={busy !== null || !vmSelectedProxmoxId} onClick={() => void addDiscoveredVm()}>
                          Map VM
                        </Button>
                      </div>
                    </CardContent>
                  )}
                </Card>
              )}
            </div>
          )}

          {/* ── TAB: SCENARIOS ──────────────────────────────────────────────── */}
          {tab === "scenarios" && view.canManageScenarios && (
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
              onSeedDefault={seedDefaultScenario}
              onReviewScenario={reviewScenario}
              onAttachScenario={attachScenario}
            />
          )}

          {/* ── TAB: GATEWAY BRIDGE ─────────────────────────────────────────── */}
          {tab === "gateway" && view.canManageScenarios && (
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
          )}
        </>
      )}
    </div>
  )
}
