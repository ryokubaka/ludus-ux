"use client"

import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import Link from "next/link"
import { Bell, Plus, RefreshCw, Loader2 } from "lucide-react"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Badge } from "@/components/ui/badge"
import { statusBadge, statusSurface, statusText } from "@/lib/ui/status-colors"
import { cn } from "@/lib/core/utils"
import {
  ExerciseSetupWizard,
  type ExerciseWizardCreatedResult,
} from "@/components/exercise/exercise-setup-wizard"
import { ExerciseLaunchChecklist } from "@/components/exercise/exercise-launch-checklist"
import {
  EXERCISE_INJECT_TEMPLATES,
  generateNextRangeId,
  pickDefaultTargetVmId,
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
  ExerciseScenarioRecord,
  ExerciseScenarioStatus,
  ExerciseSlot,
  ExerciseVm,
} from "@/lib/exercise/types"

type ExerciseListItem = ExerciseRecord
type VmView = ExerciseVm & { viewOnly: boolean; canPower: boolean }

type ExerciseView = {
  exercise: ExerciseRecord & { elapsedMs: number }
  cell: ExerciseCell | "admin"
  memberSlotId: string | null
  canManage: boolean
  canControl: boolean
  canChooseEffect: boolean
  canApproveEffect: boolean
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
}

type CalderaState = {
  configured: boolean
  reachable?: boolean
  error?: string | null
  agents: Array<{
    paw: string
    host: string
    username?: string
    platform?: string
    group?: string
    trusted?: boolean
    last_seen?: string
    executors?: string[]
    host_ip_addrs?: string[]
  }>
  adversaries: Array<{ adversary_id: string; name: string; description?: string }>
  abilities: Array<{
    ability_id: string
    name: string
    tactic?: string
    technique_id?: string
    technique_name?: string
    description?: string
    platforms?: string[]
  }>
  operations: Array<{
    id: string
    name: string
    state: string
    autonomous?: number
    group?: string
    start?: string
    adversary?: { adversary_id?: string; name?: string }
    chain?: Array<{
      id: string
      paw: string
      status: number
      command?: string
      host?: string
      ability?: { ability_id?: string; name?: string; tactic?: string; technique_id?: string }
    }>
  }>
}

function calderaLinkStatusMeta(status: number): {
  label: string
  tone: "warning" | "neutral" | "info" | "success" | "error"
} {
  switch (status) {
    case -1:
      return { label: "Paused — needs approval", tone: "warning" }
    case -2:
      return { label: "Discarded", tone: "neutral" }
    case -3:
      return { label: "Approved — queued", tone: "info" }
    case 0:
      return { label: "Completed", tone: "success" }
    default:
      return status > 0
        ? { label: `Exited (${status})`, tone: "error" }
        : { label: `Status ${status}`, tone: "neutral" }
  }
}

type TabId = "vms" | "effects" | "injects" | "setup" | "scenarios"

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
  const [exercises, setExercises] = useState<ExerciseListItem[]>([])
  const [listLoaded, setListLoaded] = useState(false)
  const [selectedId, setSelectedId] = useState<string>("")
  const [view, setView] = useState<ExerciseView | null>(null)
  const [isAdmin, setIsAdmin] = useState(false)
  const [showWizard, setShowWizard] = useState(false)
  const [setupOptions, setSetupOptions] = useState<ExerciseSetupOptions | null>(null)
  const [optionsLoading, setOptionsLoading] = useState(false)
  const [tab, setTab] = useState<TabId>("vms")
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const [clockDisplayMs, setClockDisplayMs] = useState(0)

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
  const [vmCell, setVmCell] = useState<"blue" | "red">("blue")

  // Red effects + Caldera forms (autopopulated)
  const [effectMode, setEffectMode] = useState<"catalog" | "caldera_ability">("catalog")
  const [effectSlotId, setEffectSlotId] = useState("")
  const [catalogId, setCatalogId] = useState("")
  const [targetVm, setTargetVm] = useState("")
  const [paramValue, setParamValue] = useState("")
  const [calderaSlotId, setCalderaSlotId] = useState("")
  const [caldera, setCaldera] = useState<CalderaState | null>(null)
  const [calderaLoading, setCalderaLoading] = useState(false)
  const calderaCacheRef = useRef<Map<string, CalderaState>>(new Map())
  const calderaRequestSeqRef = useRef(0)
  const [selectedAdversaryId, setSelectedAdversaryId] = useState("")
  const [abilityFilter, setAbilityFilter] = useState("")
  const [selectedAbilityId, setSelectedAbilityId] = useState("")
  const [selectedAgentPaw, setSelectedAgentPaw] = useState("")

  // Injects form (with quick preset templates)
  const [injectPresetId, setInjectPresetId] = useState("")
  const [injectTitle, setInjectTitle] = useState("")
  const [injectBody, setInjectBody] = useState("")
  const [injectAudience, setInjectAudience] = useState<ExerciseInjectAudience>("blue")
  const [injectSlotId, setInjectSlotId] = useState("")
  const [injectDeliverNow, setInjectDeliverNow] = useState(true)

  // Scenarios & Gateways
  const [scenarios, setScenarios] = useState<ExerciseScenarioRecord[]>([])
  const [scenarioYaml, setScenarioYaml] = useState("")
  const [gateways, setGateways] = useState<ExerciseGateway[]>([])
  const [gatewayWork, setGatewayWork] = useState<ExerciseGatewayWork[]>([])
  const [gatewayProposals, setGatewayProposals] = useState<ExerciseGatewayProposal[]>([])
  const [newGatewayName, setNewGatewayName] = useState("")
  const [createdGatewayToken, setCreatedGatewayToken] = useState<string | null>(null)

  const loadList = useCallback(async () => {
    const res = await fetch("/api/exercise")
    const data = (await res.json().catch(() => ({}))) as {
      exercises?: ExerciseListItem[]
      isAdmin?: boolean
      error?: string
    }
    if (!res.ok) {
      setError(data.error || "Could not load exercises.")
      setListLoaded(true)
      return
    }
    setIsAdmin(!!data.isAdmin)
    const list = data.exercises || []
    setExercises(list)
    setSelectedId((current) => (current && list.some((e) => e.id === current) ? current : list[0]?.id || ""))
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
    if (!id) {
      setView(null)
      return
    }
    const res = await fetch(`/api/exercise/${encodeURIComponent(id)}`)
    const data = (await res.json().catch(() => ({}))) as ExerciseView & { error?: string }
    if (!res.ok) {
      setError(data.error || "Could not load that exercise.")
      setView(null)
      return
    }
    setError(null)
    setView(data)
    setClockDisplayMs(data.exercise.elapsedMs)
    const firstSlot = data.slots[0]?.id ?? ""
    const keepSlot = (cur: string) => (cur && data.slots.some((s) => s.id === cur) ? cur : firstSlot)
    setVmSlotId(keepSlot)
    setEffectSlotId(keepSlot)
    setCalderaSlotId(keepSlot)
    if (data.catalog.length > 0) {
      setCatalogId((cur) => (cur && data.catalog.some((c) => c.id === cur) ? cur : data.catalog[0]!.id))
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
        setScenarioYaml((cur) => cur || scData.defaultTemplateYaml!)
      }
    }
    if (gwRes.ok) {
      const gwData = (await gwRes.json()) as {
        gateways?: ExerciseGateway[]
        work?: ExerciseGatewayWork[]
        proposals?: ExerciseGatewayProposal[]
      }
      const list = gwData.gateways || []
      setGateways(list)
      setGatewayWork(gwData.work || [])
      setGatewayProposals(gwData.proposals || [])
      setNewGatewayName((cur) => cur || `unit-gateway-${String(list.length + 1).padStart(2, "0")}`)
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
    if (cached) {
      setCaldera(cached)
    }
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
      const data = (await res.json()) as CalderaState
      if (seq !== calderaRequestSeqRef.current) return
      calderaCacheRef.current.set(cacheKey, data)
      setCaldera(data)
      if (data.adversaries?.length) {
        setSelectedAdversaryId((cur) =>
          cur && data.adversaries.some((a) => a.adversary_id === cur) ? cur : data.adversaries[0]!.adversary_id,
        )
      }
      if (data.agents?.length) {
        setSelectedAgentPaw((cur) =>
          cur && data.agents.some((a) => a.paw === cur) ? cur : data.agents[0]!.paw,
        )
      }
      if (data.abilities?.length) {
        const primaryPlatform = data.agents?.[0]?.platform?.toLowerCase()
        const firstCompatible =
          (primaryPlatform &&
            data.abilities.find((ab) => ab.platforms?.some((p) => p.toLowerCase() === primaryPlatform))) ||
          data.abilities[0]
        setSelectedAbilityId((cur) =>
          cur && data.abilities.some((ab) => ab.ability_id === cur) ? cur : firstCompatible?.ability_id || "",
        )
      }
    } finally {
      if (seq === calderaRequestSeqRef.current) {
        setCalderaLoading(false)
      }
    }
  }, [])

  useEffect(() => {
    void loadList()
  }, [loadList])

  useEffect(() => {
    void loadView(selectedId)
  }, [loadView, selectedId])

  useEffect(() => {
    if (isAdmin || view?.canControl) {
      void loadOptions()
    }
  }, [isAdmin, view?.canControl, loadOptions])

  useEffect(() => {
    if (isAdmin || view?.canSeeGrading || view?.canManageScenarios) {
      void loadScenariosAndGateways()
    }
  }, [isAdmin, view?.canSeeGrading, view?.canManageScenarios, loadScenariosAndGateways])

  useEffect(() => {
    if (tab === "effects" && selectedId && calderaSlotId && view?.canSeeEffects) {
      void loadCaldera(selectedId, calderaSlotId)
    }
  }, [tab, selectedId, calderaSlotId, view?.canSeeEffects, loadCaldera])

  // Auto-open the wizard when an admin has no exercises yet
  useEffect(() => {
    if (listLoaded && isAdmin && exercises.length === 0) {
      setShowWizard(true)
    }
  }, [listLoaded, isAdmin, exercises.length])

  // Live exercise clock tick when running
  useEffect(() => {
    if (!view?.exercise.clockRunning) return
    const interval = setInterval(() => {
      setClockDisplayMs((ms) => ms + 1000)
    }, 1000)
    return () => clearInterval(interval)
  }, [view?.exercise.clockRunning])

  const slotById = useMemo(
    () => new Map((view?.slots || []).map((s) => [s.id, s])),
    [view?.slots],
  )

  const filteredCalderaAbilities = useMemo(() => {
    const all = caldera?.abilities || []
    const agentPlatform = caldera?.agents?.find((a) => a.paw === selectedAgentPaw)?.platform?.toLowerCase()
    const q = abilityFilter.trim().toLowerCase()
    const filtered = all.filter((ab) => {
      if (q) {
        const hay = `${ab.name} ${ab.tactic || ""} ${ab.technique_id || ""} ${ab.description || ""}`.toLowerCase()
        if (!hay.includes(q)) return false
      }
      return true
    })
    if (!agentPlatform) return filtered
    // Sort abilities compatible with the selected Sandcat agent's OS to the top.
    return [...filtered].sort((a, b) => {
      const aMatch = a.platforms?.some((p) => p.toLowerCase() === agentPlatform) ? 0 : 1
      const bMatch = b.platforms?.some((p) => p.toLowerCase() === agentPlatform) ? 0 : 1
      return aMatch - bMatch
    })
  }, [caldera?.abilities, caldera?.agents, selectedAgentPaw, abilityFilter])

  const selectedCalderaAbility = useMemo(
    () => (caldera?.abilities || []).find((a) => a.ability_id === selectedAbilityId) ?? null,
    [caldera?.abilities, selectedAbilityId],
  )

  useEffect(() => {
    if (filteredCalderaAbilities.length === 0) return
    setSelectedAbilityId((cur) =>
      cur && filteredCalderaAbilities.some((ab) => ab.ability_id === cur)
        ? cur
        : filteredCalderaAbilities[0]!.ability_id,
    )
  }, [filteredCalderaAbilities])

  const pendingNotificationCount = useMemo(
    () => (view?.injects || []).filter((inj) => inj.status === "delivered" && !inj.acknowledgedBy).length,
    [view?.injects],
  )

  const selectedCatalogItem = useMemo(
    () => view?.catalog.find((c) => c.id === catalogId) ?? null,
    [view?.catalog, catalogId],
  )

  const filteredEffectTargets = useMemo(() => {
    if (!view) return []
    return effectSlotId ? view.effectTargets.filter((t) => t.slotId === effectSlotId) : view.effectTargets
  }, [view, effectSlotId])

  const firstParamKey = selectedCatalogItem?.defaultParams
    ? Object.keys(selectedCatalogItem.defaultParams)[0]
    : undefined

  // Autopopulate Red Effect target VM and default parameter whenever effect or slot changes
  useEffect(() => {
    if (!selectedCatalogItem) return
    const bestTarget = pickDefaultTargetVmId(selectedCatalogItem, filteredEffectTargets)
    setTargetVm((cur) => {
      if (cur && filteredEffectTargets.some((t) => String(t.proxmoxId) === cur)) {
        // Keep current selection only if it matches the effect's target roles
        const curVm = filteredEffectTargets.find((t) => String(t.proxmoxId) === cur)
        if (
          !selectedCatalogItem.targetRoles?.length ||
          (curVm?.roleTag && selectedCatalogItem.targetRoles.includes(curVm.roleTag))
        ) {
          return cur
        }
      }
      return bestTarget ? String(bestTarget) : ""
    })
  }, [selectedCatalogItem, filteredEffectTargets])

  useEffect(() => {
    if (!firstParamKey || !selectedCatalogItem?.defaultParams) {
      setParamValue("")
      return
    }
    setParamValue(selectedCatalogItem.defaultParams[firstParamKey] || "")
  }, [catalogId, firstParamKey, selectedCatalogItem])

  // Autopopulate Add Slot defaults (team name, unique range ID, recommended blueprint / Hot Clone source)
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
  }, [view, setupOptions, slotMode, slotBlueprint, slotHotcloneSourceId, hotcloneSources, allUsedRangeIds, availableExistingRanges])

  // Autopopulate Assign User dropdown (exclude users already in this exercise)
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

  // Discover unmapped VMs for Manual VM Override dropdown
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
    setError(null)
    setNotice(null)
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
      setError(
        `Exercise "${result.exercise.name}" created, but ${failed.length} slot action(s) failed: ${failed
          .map((f) => `${f.rangeId}: ${f.error}`)
          .join("; ")}`,
      )
    } else if (results.length > 0) {
      const hotcloned = results.filter((r) => r.action === "hotclone").length
      const deployed = results.filter((r) => r.action === "provision").length
      const synced = results.filter((r) => r.action === "sync_vms").length
      const parts: string[] = []
      if (hotcloned > 0) parts.push(`Hot Clone started for ${hotcloned} range(s)`)
      if (deployed > 0) parts.push(`blueprint deployment started for ${deployed} range(s)`)
      if (synced > 0) parts.push(`synced VMs for ${synced} existing range(s)`)
      setNotice(`Exercise "${result.exercise.name}" created — ${parts.join(", ")}.`)
    } else {
      setNotice(`Exercise "${result.exercise.name}" created in draft mode. Use the checklist below to deploy and launch.`)
    }
  }

  async function deleteExercise() {
    if (!selectedId || !window.confirm("Delete this exercise and all its slots, effects, and grades?")) return
    await runAction("delete-exercise", async () => {
      const res = await fetch(`/api/exercise/${encodeURIComponent(selectedId)}`, { method: "DELETE" })
      if (!res.ok) {
        const d = (await res.json().catch(() => ({}))) as { error?: string }
        setError(d.error || "Could not delete exercise.")
        return
      }
      setSelectedId("")
      await Promise.all([loadList(), loadOptions()])
      setNotice("Exercise deleted.")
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
      const data = (await res.json().catch(() => ({}))) as { error?: string }
      if (!res.ok) {
        setError(data.error || "Could not update clock.")
        return
      }
      await Promise.all([loadView(selectedId), loadList()])
    })
  }

  async function addSlot() {
    if (!selectedId) return
    await runAction("add-slot", async () => {
      const chosenHc = hotcloneSources.find((s) => s.id === slotHotcloneSourceId)
      const res = await fetch(`/api/exercise/${encodeURIComponent(selectedId)}/slots`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: slotName,
          rangeId: slotRangeId,
          blueprintId:
            slotMode === "new"
              ? slotBlueprint
              : slotMode === "hotclone"
                ? chosenHc?.blueprintId || undefined
                : undefined,
          hotcloneSourceId: slotMode === "hotclone" ? slotHotcloneSourceId : null,
          calderaUrl: slotCalderaUrl.trim() || null,
          calderaApiKey: slotCalderaKey.trim() || null,
          calderaTransport: slotCalderaTransport,
        }),
      })
      const data = (await res.json().catch(() => ({}))) as { slot?: ExerciseSlot; error?: string }
      if (!res.ok) {
        setError(data.error || "Could not add blue-team slot.")
        return
      }
      setSlotName("")
      setSlotRangeId("")
      setSlotCalderaUrl("")
      setSlotCalderaKey("")
      await Promise.all([loadView(selectedId), loadOptions()])
      setNotice(`Blue team slot "${data.slot?.name ?? ""}" added (${data.slot?.rangeId ?? ""}).`)
    })
  }

  async function slotLifecycle(slotId: string, action: "sync_vms" | "provision" | "clean_snapshot" | "reset") {
    if (!selectedId) return
    if (action === "reset" && !window.confirm("Roll back all VMs in this slot to the clean baseline snapshot?")) return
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
        synced?: unknown[]
        hotcloneJobId?: string
        error?: string
      }
      if (!res.ok) {
        setError(data.error || `Slot ${action} failed.`)
        return
      }
      await Promise.all([loadView(selectedId), loadOptions()])
      setNotice(
        action === "sync_vms"
          ? `Synced ${data.synced?.length ?? 0} VMs from Ludus.`
          : action === "provision"
            ? data.hotcloneJobId
              ? `Hot Clone deploy queued (job ${data.hotcloneJobId}).`
              : "Ludus blueprint deploy started for this slot."
            : action === "clean_snapshot"
              ? "Clean baseline snapshot captured."
              : "Slot rolled back to clean baseline snapshot.",
      )
    })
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
        if (!res.ok) {
          failures.push(`${slot.name} (${slot.rangeId}): ${data.error || "failed"}`)
        } else if (action === "sync_vms") {
          totalSynced += data.synced?.length ?? 0
        }
      }
      await Promise.all([loadView(selectedId), loadOptions()])
      if (failures.length > 0) {
        setError(failures.join(" · "))
      } else {
        setNotice(
          action === "sync_vms"
            ? `Synced ${totalSynced} VM(s) across ${view.slots.length} slot(s).`
            : action === "provision"
              ? `Started deployment for ${view.slots.length} slot(s).`
              : `Captured clean snapshots for ${view.slots.length} slot(s).`,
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
        setError(d.error || "Could not remove slot.")
        return
      }
      await Promise.all([loadView(selectedId), loadOptions()])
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
        setError(data.error || "Could not assign that user.")
        return
      }
      await loadView(selectedId)
      setNotice(`Assigned ${memberName} to ${cellLabel(memberCell)}.`)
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
        setError(data.error || "Could not map that VM.")
        return
      }
      await loadView(selectedId)
      setNotice(`Mapped ${chosen.name} (VMID ${chosen.proxmoxId}) as ${vmCell}.`)
    })
  }

  async function removeVm(proxmoxId: number) {
    if (!selectedId) return
    await runAction(`rm-vm-${proxmoxId}`, async () => {
      await fetch(`/api/exercise/${encodeURIComponent(selectedId)}/vms?proxmoxId=${proxmoxId}`, { method: "DELETE" })
      await loadView(selectedId)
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
        setError(data.error || "VM power action failed.")
        return
      }
      setNotice(`Power "${action}" sent to VM ${proxmoxId}.`)
    })
  }

  async function chooseEffect() {
    if (!selectedId) return
    await runAction("choose-effect", async () => {
      if (effectMode === "caldera_ability") {
        const ability = (caldera?.abilities || []).find((a) => a.ability_id === selectedAbilityId)
        if (!ability) {
          setError("Select a Caldera ability first.")
          return
        }
        if (!selectedAgentPaw) {
          setError("Wait for a Sandcat agent to check in before proposing a direct Caldera ability.")
          return
        }
        const res = await fetch(`/api/exercise/${encodeURIComponent(selectedId)}/effects`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            slotId: effectSlotId || calderaSlotId || null,
            catalogId: `caldera:${ability.ability_id}`,
            label: ability.name,
            mitreTactic: ability.tactic || null,
            mitreTechnique: ability.technique_id || null,
            calderaAbilityId: ability.ability_id,
            calderaAgentPaw: selectedAgentPaw,
          }),
        })
        const data = (await res.json().catch(() => ({}))) as { error?: string }
        if (!res.ok) {
          setError(data.error || "Could not queue that Caldera ability.")
          return
        }
        await loadView(selectedId)
        setNotice(`Caldera ability "${ability.name}" queued for white-cell approval.`)
        return
      }
      const params = firstParamKey && paramValue.trim() ? { [firstParamKey]: paramValue.trim() } : undefined
      const res = await fetch(`/api/exercise/${encodeURIComponent(selectedId)}/effects`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          slotId: effectSlotId || null,
          catalogId,
          targetProxmoxId: targetVm ? Number(targetVm) : null,
          params,
        }),
      })
      const data = (await res.json().catch(() => ({}))) as { error?: string }
      if (!res.ok) {
        setError(data.error || "Could not record that effect.")
        return
      }
      await loadView(selectedId)
      setNotice("Effect queued as pending approval.")
    })
  }

  async function decideEffect(effectId: string, action: "approve" | "reject" | "kill") {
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
        setError(data.error || "Could not decide that effect.")
        await loadView(selectedId)
        return
      }
      await Promise.all([
        loadView(selectedId),
        calderaSlotId ? loadCaldera(selectedId, calderaSlotId, { fresh: true }) : Promise.resolve(),
      ])
      if (action === "approve") {
        setNotice(
          data.dispatchedViaCaldera
            ? "Effect approved and dispatched to Caldera."
            : "Effect approved and recorded as sent.",
        )
      }
    })
  }

  async function calderaAction(
    slotId: string,
    action: "start_manual_operation" | "sync_pending_links" | "kill" | "kill_all",
    operationId?: string,
  ) {
    if (!selectedId || !slotId) return
    if (action === "kill_all" && !window.confirm("Immediately stop all active Caldera operations in this slot?")) return
    await runAction(`caldera-${action}-${operationId || "slot"}`, async () => {
      const res = await fetch(
        `/api/exercise/${encodeURIComponent(selectedId)}/slots/${encodeURIComponent(slotId)}/caldera`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action,
            operationId,
            adversaryId: action === "start_manual_operation" ? selectedAdversaryId : undefined,
          }),
        },
      )
      const data = (await res.json().catch(() => ({}))) as {
        error?: string
        imported?: unknown[]
        killed?: string[]
        operation?: { name?: string }
      }
      if (!res.ok) {
        setError(data.error || `Caldera ${action} failed.`)
        return
      }
      await Promise.all([loadView(selectedId), loadCaldera(selectedId, slotId, { fresh: true })])
      if (action === "sync_pending_links") {
        setNotice(`Imported ${data.imported?.length ?? 0} paused Caldera step(s) for white-cell approval.`)
      } else if (action === "kill_all") {
        setNotice(`Stopped ${data.killed?.length ?? 0} active Caldera operation(s).`)
      } else if (action === "kill") {
        setNotice("Stopped Caldera operation.")
      } else {
        const importedCount = data.imported?.length ?? 0
        setNotice(
          importedCount > 0
            ? `Started manual-mode Caldera operation "${data.operation?.name || ""}" and imported ${importedCount} paused step(s) into the approval queue below.`
            : `Started manual-mode Caldera operation "${data.operation?.name || ""}". Click "Sync paused steps" once Caldera queues the first step for approval.`,
        )
      }
    })
  }

  function applyInjectPreset(presetId: string) {
    setInjectPresetId(presetId)
    const templates = setupOptions?.injectTemplates || EXERCISE_INJECT_TEMPLATES
    const preset = templates.find((t) => t.id === presetId)
    if (!preset) return
    setInjectTitle(preset.title)
    setInjectAudience(preset.audience)
    setInjectBody(preset.body)
  }

  async function createInject() {
    if (!selectedId) return
    await runAction("create-inject", async () => {
      const res = await fetch(`/api/exercise/${encodeURIComponent(selectedId)}/injects`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          slotId: injectSlotId || null,
          title: injectTitle,
          body: injectBody,
          audience: injectAudience,
          deliverImmediately: injectDeliverNow,
        }),
      })
      const data = (await res.json().catch(() => ({}))) as { error?: string }
      if (!res.ok) {
        setError(data.error || "Could not send notification.")
        return
      }
      setInjectPresetId("")
      setInjectTitle("")
      setInjectBody("")
      await loadView(selectedId)
      setNotice(injectDeliverNow ? "Notification sent to queue." : "Notification scheduled.")
    })
  }

  async function updateInject(injectId: string, action: "deliver" | "cancel" | "acknowledge") {
    if (!selectedId) return
    await runAction(`inject-${injectId}-${action}`, async () => {
      const res = await fetch(`/api/exercise/${encodeURIComponent(selectedId)}/injects`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ injectId, action }),
      })
      if (!res.ok) {
        const d = (await res.json().catch(() => ({}))) as { error?: string }
        setError(d.error || "Could not update notification.")
        return
      }
      await loadView(selectedId)
      if (action === "acknowledge") setNotice("Notification acknowledged.")
    })
  }

  async function saveScenarioVersion() {
    await runAction("save-scenario", async () => {
      const res = await fetch("/api/exercise/scenarios", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ yamlContent: scenarioYaml }),
      })
      const data = (await res.json().catch(() => ({}))) as { error?: string; scenario?: ExerciseScenarioRecord }
      if (!res.ok) {
        setError(data.error || "Invalid scenario YAML.")
        return
      }
      await Promise.all([loadScenariosAndGateways(), loadOptions()])
      setNotice(`Saved scenario ${data.scenario?.slug} v${data.scenario?.version}.`)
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
        setError(d.error || "Could not seed default scenario.")
        return
      }
      await Promise.all([loadScenariosAndGateways(), loadOptions()])
      setNotice("Default IT + OT training scenario seeded.")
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
        setError(d.error || "Could not update scenario status.")
        return
      }
      await Promise.all([loadScenariosAndGateways(), loadOptions()])
    })
  }

  async function createGateway() {
    await runAction("create-gw", async () => {
      const res = await fetch("/api/exercise/gateways", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "create", name: newGatewayName }),
      })
      const data = (await res.json().catch(() => ({}))) as { token?: string; error?: string }
      if (!res.ok) {
        setError(data.error || "Could not create gateway.")
        return
      }
      setNewGatewayName("")
      setCreatedGatewayToken(data.token || null)
      await loadScenariosAndGateways()
    })
  }

  async function toggleGatewayPlug(gatewayId: string, unplug: boolean) {
    await runAction(`gw-${gatewayId}`, async () => {
      const res = await fetch("/api/exercise/gateways", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: unplug ? "unplug" : "replug", gatewayId }),
      })
      if (!res.ok) {
        const d = (await res.json().catch(() => ({}))) as { error?: string }
        setError(d.error || "Could not update gateway state.")
        return
      }
      await loadScenariosAndGateways()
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
        setError(d.error || "Could not decide proposal.")
        return
      }
      await loadScenariosAndGateways()
      if (selectedId) await loadView(selectedId)
    })
  }

  const injectTemplates = setupOptions?.injectTemplates || EXERCISE_INJECT_TEMPLATES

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
                setError(null)
                setNotice(null)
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
              <Button asChild variant="outline" size="sm">
                <Link href="/exercise/grading">Grading &amp; AAR</Link>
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
            />
          )}

          {pendingNotificationCount > 0 && tab !== "injects" && (
            <div
              className={cn(
                "flex flex-wrap items-center justify-between gap-2 rounded-md border px-3 py-2 text-sm",
                statusSurface("warning"),
              )}
            >
              <span className="flex items-center gap-2 font-medium text-foreground">
                <Bell className="h-4 w-4 shrink-0" />
                {pendingNotificationCount === 1
                  ? "1 team notification is awaiting your acknowledgement."
                  : `${pendingNotificationCount} team notifications are awaiting your acknowledgement.`}
              </span>
              <Button type="button" size="sm" variant="outline" onClick={() => setTab("injects")}>
                Open Notifications
              </Button>
            </div>
          )}

          <div className="flex flex-wrap gap-2 border-b border-border pb-2">
            <Button type="button" size="sm" variant={tab === "vms" ? "default" : "ghost"} onClick={() => setTab("vms")}>
              VMs &amp; Consoles ({view.vms.length})
            </Button>
            {view.canSeeEffects && (
              <Button type="button" size="sm" variant={tab === "effects" ? "default" : "ghost"} onClick={() => setTab("effects")}>
                Red Effects &amp; Caldera ({view.effects.filter((e) => e.status === "pending").length} pending)
              </Button>
            )}
            <Button
              type="button"
              size="sm"
              variant={tab === "injects" ? "default" : "ghost"}
              className={cn(
                pendingNotificationCount > 0 &&
                  tab !== "injects" &&
                  cn("border", statusSurface("warning")),
              )}
              onClick={() => setTab("injects")}
            >
              <span className="flex items-center gap-1.5">
                {pendingNotificationCount > 0 && (
                  <span className="relative flex h-2 w-2">
                    <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-amber-400 opacity-75" />
                    <span className="relative inline-flex h-2 w-2 rounded-full bg-amber-500" />
                  </span>
                )}
                Notifications
                {pendingNotificationCount > 0 ? (
                  <Badge className={cn("ml-0.5 px-1.5 py-0 text-[10px]", statusBadge("warning"))}>
                    {pendingNotificationCount} pending
                  </Badge>
                ) : (
                  <span>({view.injects.length})</span>
                )}
              </span>
            </Button>
            {view.canControl && (
              <Button type="button" size="sm" variant={tab === "setup" ? "default" : "ghost"} onClick={() => setTab("setup")}>
                Slots &amp; Cells ({view.slots.length})
              </Button>
            )}
            {view.canManageScenarios && (
              <Button type="button" size="sm" variant={tab === "scenarios" ? "default" : "ghost"} onClick={() => setTab("scenarios")}>
                Scenarios &amp; Gateway
              </Button>
            )}
          </div>

          {/* ── TAB: VMS & CONSOLES ─────────────────────────────────────────── */}
          {tab === "vms" && (
            <div className="space-y-4">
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
                view.slots.map((slot) => {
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
            </div>
          )}

          {/* ── TAB: RED EFFECTS & CALDERA ──────────────────────────────────── */}
          {tab === "effects" && view.canSeeEffects && (
            <div className="space-y-6">
              {view.canChooseEffect && (
                <Card>
                  <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2 space-y-0">
                    <div>
                      <CardTitle className="text-base font-semibold">Propose red effect</CardTitle>
                      <p className="text-xs text-muted-foreground">
                        Queue a graded scenario effect (with automated QEMU checks) or any live MITRE ATT&amp;CK ability from Caldera for white-cell approval.
                      </p>
                    </div>
                    <div className="flex gap-1.5">
                      <Button
                        type="button"
                        size="sm"
                        variant={effectMode === "catalog" ? "default" : "outline"}
                        onClick={() => setEffectMode("catalog")}
                      >
                        Graded Catalog ({view.catalog.length})
                      </Button>
                      <Button
                        type="button"
                        size="sm"
                        variant={effectMode === "caldera_ability" ? "default" : "outline"}
                        onClick={() => setEffectMode("caldera_ability")}
                      >
                        Caldera Ability ({caldera?.abilities?.length ?? 0})
                      </Button>
                    </div>
                  </CardHeader>
                  <CardContent className="space-y-4">
                    {effectMode === "catalog" ? (
                      <>
                        <div className="grid gap-4 md:grid-cols-4">
                          <div className="space-y-2">
                            <Label htmlFor="effect-slot">Target blue team</Label>
                            <select
                              id="effect-slot"
                              className={SELECT_CLASS}
                              value={effectSlotId}
                              onChange={(e) => {
                                setEffectSlotId(e.target.value)
                                setCalderaSlotId(e.target.value)
                              }}
                            >
                              {view.slots.length === 0 ? (
                                <option value="">No slots configured</option>
                              ) : (
                                view.slots.map((s) => (
                                  <option key={s.id} value={s.id}>
                                    {s.name} ({s.rangeId})
                                  </option>
                                ))
                              )}
                            </select>
                          </div>
                          <div className="space-y-2">
                            <Label htmlFor="exercise-effect">Graded effect</Label>
                            <select
                              id="exercise-effect"
                              className={SELECT_CLASS}
                              value={catalogId}
                              onChange={(e) => setCatalogId(e.target.value)}
                            >
                              {view.catalog.map((item) => (
                                <option key={item.id} value={item.id}>
                                  {item.label} {item.mitreTechnique ? `(${item.mitreTechnique})` : ""}
                                </option>
                              ))}
                            </select>
                          </div>
                          <div className="space-y-2">
                            <Label htmlFor="exercise-target">Blue target VM</Label>
                            <select
                              id="exercise-target"
                              className={SELECT_CLASS}
                              disabled={filteredEffectTargets.length === 0}
                              value={targetVm}
                              onChange={(e) => setTargetVm(e.target.value)}
                            >
                              {filteredEffectTargets.length === 0 ? (
                                <option value="">Sync slot VMs to populate targets</option>
                              ) : (
                                filteredEffectTargets.map((vm) => (
                                  <option key={vm.proxmoxId} value={vm.proxmoxId}>
                                    {vm.name} ({vm.zone.toUpperCase()}
                                    {vm.roleTag ? ` · ${vm.roleTag}` : ""})
                                  </option>
                                ))
                              )}
                            </select>
                          </div>
                          <div className="space-y-2">
                            <Label htmlFor="exercise-param">
                              {firstParamKey ? selectedCatalogItem?.paramLabels?.[firstParamKey] || firstParamKey : "Parameter"}
                            </Label>
                            <Input
                              id="exercise-param"
                              disabled={!firstParamKey}
                              value={paramValue}
                              onChange={(e) => setParamValue(e.target.value)}
                              placeholder={firstParamKey ? selectedCatalogItem?.defaultParams?.[firstParamKey] || "" : "No parameter required"}
                            />
                          </div>
                        </div>

                        {selectedCatalogItem && (
                          <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-muted/30 px-3 py-2 text-xs text-muted-foreground">
                            <span>
                              {selectedCatalogItem.summary} (Penalty: -{selectedCatalogItem.pointsPenalty} pts · Recovery: +{selectedCatalogItem.pointsRecovery} pts)
                              {view.canManageScenarios && (
                                <>
                                  {" · "}
                                  <button
                                    type="button"
                                    className="text-primary underline"
                                    onClick={() => setTab("scenarios")}
                                  >
                                    Add custom effects in Scenarios
                                  </button>
                                </>
                              )}
                            </span>
                            <Button type="button" disabled={busy !== null || view.slots.length === 0} onClick={() => void chooseEffect()}>
                              Queue effect for approval
                            </Button>
                          </div>
                        )}
                      </>
                    ) : (
                      <>
                        {calderaLoading && !caldera ? (
                          <div className="flex items-center gap-2 text-sm text-muted-foreground">
                            <Loader2 className="h-4 w-4 animate-spin" />
                            Loading Caldera agents and abilities…
                          </div>
                        ) : !caldera?.reachable ? (
                          <p className="text-sm text-muted-foreground">
                            Caldera is not reachable for this slot yet. Check the Per-slot Caldera panel below.
                          </p>
                        ) : (
                          <>
                            <div className="grid gap-4 md:grid-cols-4">
                              <div className="space-y-2">
                                <Label htmlFor="caldera-effect-slot">Target blue team</Label>
                                <select
                                  id="caldera-effect-slot"
                                  className={SELECT_CLASS}
                                  value={calderaSlotId}
                                  onChange={(e) => {
                                    setEffectSlotId(e.target.value)
                                    setCalderaSlotId(e.target.value)
                                  }}
                                >
                                  {view.slots.map((s) => (
                                    <option key={s.id} value={s.id}>
                                      {s.name} ({s.rangeId})
                                    </option>
                                  ))}
                                </select>
                              </div>
                              <div className="space-y-2">
                                <Label htmlFor="caldera-agent-paw">Target Sandcat agent</Label>
                                <select
                                  id="caldera-agent-paw"
                                  className={SELECT_CLASS}
                                  disabled={caldera.agents.length === 0}
                                  value={selectedAgentPaw}
                                  onChange={(e) => setSelectedAgentPaw(e.target.value)}
                                >
                                  {caldera.agents.length === 0 ? (
                                    <option value="">No Sandcat agents connected</option>
                                  ) : (
                                    caldera.agents.map((ag) => (
                                      <option key={ag.paw} value={ag.paw}>
                                        {ag.host} ({ag.platform || "unknown"} · paw {ag.paw})
                                      </option>
                                    ))
                                  )}
                                </select>
                              </div>
                              <div className="space-y-2">
                                <Label htmlFor="caldera-ability-filter">Filter abilities</Label>
                                <Input
                                  id="caldera-ability-filter"
                                  value={abilityFilter}
                                  onChange={(e) => setAbilityFilter(e.target.value)}
                                  placeholder="Search tactic, technique, name…"
                                />
                              </div>
                              <div className="space-y-2">
                                <Label htmlFor="caldera-ability-select">
                                  Caldera ability ({filteredCalderaAbilities.length})
                                </Label>
                                <select
                                  id="caldera-ability-select"
                                  className={SELECT_CLASS}
                                  disabled={filteredCalderaAbilities.length === 0}
                                  value={selectedAbilityId}
                                  onChange={(e) => setSelectedAbilityId(e.target.value)}
                                >
                                  {filteredCalderaAbilities.length === 0 ? (
                                    <option value="">No matching abilities</option>
                                  ) : (
                                    filteredCalderaAbilities.map((ab) => (
                                      <option key={ab.ability_id} value={ab.ability_id}>
                                        {ab.name}
                                        {ab.technique_id ? ` (${ab.technique_id})` : ""}
                                        {ab.platforms?.length ? ` [${ab.platforms.join("/")}]` : ""}
                                      </option>
                                    ))
                                  )}
                                </select>
                              </div>
                            </div>
                            <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-muted/30 px-3 py-2 text-xs text-muted-foreground">
                              <span>
                                {selectedCalderaAbility ? (
                                  <>
                                    <strong>{selectedCalderaAbility.tactic || "ATT&CK"}</strong>
                                    {selectedCalderaAbility.technique_id ? ` · ${selectedCalderaAbility.technique_id}` : ""}
                                    {selectedCalderaAbility.description ? ` — ${selectedCalderaAbility.description}` : ""}
                                  </>
                                ) : (
                                  "When approved by white cell, LUX submits and executes this ability directly on the chosen Sandcat agent."
                                )}
                              </span>
                              <Button
                                type="button"
                                disabled={busy !== null || !selectedAbilityId || !selectedAgentPaw}
                                onClick={() => void chooseEffect()}
                              >
                                Queue Caldera ability for approval
                              </Button>
                            </div>
                          </>
                        )}
                      </>
                    )}
                  </CardContent>
                </Card>
              )}

              <Card>
                <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2 space-y-0">
                  <div>
                    <CardTitle className="text-base font-semibold">Per-slot Caldera connector</CardTitle>
                    <p className="text-xs text-muted-foreground">
                      Manual-mode operations run an adversary profile step-by-step against connected Sandcat agents; every step pauses until White Cell approves it in the queue below.
                    </p>
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    <select
                      className="h-9 rounded-md border border-input bg-background px-2 text-sm"
                      value={calderaSlotId}
                      onChange={(e) => {
                        setCalderaSlotId(e.target.value)
                        setEffectSlotId(e.target.value)
                      }}
                    >
                      {view.slots.map((s) => (
                        <option key={s.id} value={s.id}>
                          {s.name} ({s.rangeId})
                        </option>
                      ))}
                    </select>
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      disabled={calderaLoading}
                      onClick={() => void loadCaldera(selectedId, calderaSlotId, { fresh: true })}
                    >
                      <RefreshCw className={cn("mr-1.5 h-3.5 w-3.5", calderaLoading && "animate-spin")} />
                      Refresh
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      disabled={busy !== null || !caldera?.reachable}
                      onClick={() => void calderaAction(calderaSlotId, "sync_pending_links")}
                    >
                      Sync paused steps
                    </Button>
                    {view.canKillCaldera && (
                      <Button
                        type="button"
                        size="sm"
                        variant="destructive"
                        disabled={busy !== null || !caldera?.configured}
                        onClick={() => void calderaAction(calderaSlotId, "kill_all")}
                      >
                        Kill all ops
                      </Button>
                    )}
                  </div>
                </CardHeader>
                <CardContent className="space-y-4 text-sm">
                  {calderaLoading && !caldera ? (
                    <div className="flex items-center gap-2 py-2 text-muted-foreground">
                      <Loader2 className="h-4 w-4 animate-spin" />
                      Connecting to Caldera on {slotById.get(calderaSlotId)?.name || "selected slot"}…
                    </div>
                  ) : !caldera || !caldera.configured ? (
                    <p className="text-muted-foreground">
                      Caldera is auto-discovered from VLAN 99 when you sync VMs for a slot. Add the slot&apos;s Caldera API key under <strong>Slots &amp; Cells</strong> if needed.
                    </p>
                  ) : !caldera.reachable ? (
                    <p className="text-destructive">Caldera unreachable: {caldera.error || "connection failed"}</p>
                  ) : (
                    <>
                      <div className="flex flex-wrap items-center gap-3 text-xs text-muted-foreground">
                        <span>Agents: <strong>{caldera.agents.length}</strong></span>
                        <span>Adversaries: <strong>{caldera.adversaries.length}</strong></span>
                        <span>Abilities: <strong>{caldera.abilities.length}</strong></span>
                        <span>Operations: <strong>{caldera.operations.length}</strong></span>
                        {calderaLoading && (
                          <span className="inline-flex items-center gap-1 text-muted-foreground">
                            <Loader2 className="h-3 w-3 animate-spin" />
                            Refreshing…
                          </span>
                        )}
                      </div>

                      {/* Connected Sandcat Agents */}
                      <div className="space-y-1.5">
                        <p className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                          Connected Sandcat Agents ({caldera.agents.length})
                        </p>
                        {caldera.agents.length === 0 ? (
                          <p className="text-xs text-muted-foreground">
                            No Sandcat agents have beaconed in yet. Ensure the target blue VM&apos;s Caldera agent service is running.
                          </p>
                        ) : (
                          <ul className="grid gap-2 md:grid-cols-2">
                            {caldera.agents.map((ag) => (
                              <li
                                key={ag.paw}
                                className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-muted/20 px-3 py-2 text-xs"
                              >
                                <div className="flex flex-wrap items-center gap-2">
                                  <Badge className={statusBadge(ag.trusted === false ? "warning" : "success")}>
                                    {ag.host}
                                  </Badge>
                                  <span className="font-mono text-muted-foreground">paw {ag.paw}</span>
                                  {ag.platform && <Badge variant="outline">{ag.platform}</Badge>}
                                  {ag.group && <Badge variant="secondary">{ag.group}</Badge>}
                                </div>
                                {ag.executors && ag.executors.length > 0 && (
                                  <span className="font-mono text-[11px] text-muted-foreground">
                                    {ag.executors.join(", ")}
                                  </span>
                                )}
                              </li>
                            ))}
                          </ul>
                        )}
                      </div>

                      {/* Start manual-mode adversary operation */}
                      {view.canChooseEffect && caldera.adversaries.length > 0 && (
                        <div className="flex flex-wrap items-end gap-2 rounded-md border border-border bg-muted/20 p-3">
                          <div className="min-w-[260px] flex-1 space-y-1">
                            <Label htmlFor="caldera-adv">Start manual-mode adversary operation</Label>
                            <select
                              id="caldera-adv"
                              className={SELECT_CLASS}
                              value={selectedAdversaryId}
                              onChange={(e) => setSelectedAdversaryId(e.target.value)}
                            >
                              {caldera.adversaries.map((adv) => (
                                <option key={adv.adversary_id} value={adv.adversary_id}>
                                  {adv.name}
                                  {adv.description ? ` — ${adv.description.slice(0, 60)}` : ""}
                                </option>
                              ))}
                            </select>
                          </div>
                          <Button
                            type="button"
                            size="sm"
                            disabled={busy !== null || caldera.agents.length === 0}
                            onClick={() => void calderaAction(calderaSlotId, "start_manual_operation")}
                          >
                            Start manual op
                          </Button>
                        </div>
                      )}

                      {/* Live Operations & Step Chain */}
                      <div className="space-y-2">
                        <p className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                          Caldera Operations &amp; Step Chain ({caldera.operations.length})
                        </p>
                        {caldera.operations.length === 0 ? (
                          <p className="text-xs text-muted-foreground">
                            No Caldera operations yet. Start a manual adversary operation above, or propose a single Caldera ability in the card above.
                          </p>
                        ) : (
                          <ul className="space-y-2.5">
                            {caldera.operations.map((op) => {
                              const links = op.chain || []
                              const pausedCount = links.filter((l) => l.status === -1).length
                              const isActive = op.state !== "finished" && op.state !== "cleanup"
                              return (
                                <li key={op.id} className="rounded-md border border-border p-3 text-xs">
                                  <div className="flex flex-wrap items-center justify-between gap-2">
                                    <div className="flex flex-wrap items-center gap-2">
                                      <span className="text-sm font-medium">{op.name}</span>
                                      <Badge className={statusBadge(isActive ? "success" : "neutral")}>{op.state}</Badge>
                                      {op.autonomous === 0 && <Badge variant="outline">manual approval</Badge>}
                                      {op.adversary?.name && <Badge variant="secondary">{op.adversary.name}</Badge>}
                                      {pausedCount > 0 && (
                                        <Badge className={statusBadge("warning")}>
                                          {pausedCount} paused step{pausedCount === 1 ? "" : "s"}
                                        </Badge>
                                      )}
                                    </div>
                                    <div className="flex items-center gap-1.5">
                                      {pausedCount > 0 && (
                                        <Button
                                          type="button"
                                          size="sm"
                                          variant="outline"
                                          disabled={busy !== null}
                                          onClick={() => void calderaAction(calderaSlotId, "sync_pending_links")}
                                        >
                                          Import paused to queue
                                        </Button>
                                      )}
                                      {view.canKillCaldera && isActive && (
                                        <Button
                                          type="button"
                                          size="sm"
                                          variant="ghost"
                                          disabled={busy !== null}
                                          onClick={() => void calderaAction(calderaSlotId, "kill", op.id)}
                                        >
                                          Stop op
                                        </Button>
                                      )}
                                    </div>
                                  </div>
                                  {links.length === 0 ? (
                                    <p className="mt-2 text-muted-foreground">
                                      No steps queued in this operation yet (waiting for planner or compatible agent).
                                    </p>
                                  ) : (
                                    <ul className="mt-2 space-y-1.5 border-t border-border/60 pt-2">
                                      {links.map((lk) => {
                                        const meta = calderaLinkStatusMeta(lk.status)
                                        return (
                                          <li
                                            key={lk.id}
                                            className="flex flex-col gap-1 rounded bg-muted/30 px-2.5 py-1.5"
                                          >
                                            <div className="flex flex-wrap items-center justify-between gap-2">
                                              <div className="flex flex-wrap items-center gap-1.5">
                                                <span className="font-medium text-foreground">
                                                  {lk.ability?.name || `Step ${lk.id.slice(0, 8)}`}
                                                </span>
                                                {lk.ability?.technique_id && (
                                                  <Badge variant="outline" className="text-[10px]">
                                                    {lk.ability.technique_id}
                                                  </Badge>
                                                )}
                                                <span className="font-mono text-[11px] text-muted-foreground">
                                                  paw {lk.paw}
                                                  {lk.host ? ` (${lk.host})` : ""}
                                                </span>
                                              </div>
                                              <Badge className={statusBadge(meta.tone)}>{meta.label}</Badge>
                                            </div>
                                            {lk.command && (
                                              <code className="block truncate font-mono text-[11px] text-muted-foreground">
                                                $ {lk.command}
                                              </code>
                                            )}
                                          </li>
                                        )
                                      })}
                                    </ul>
                                  )}
                                </li>
                              )
                            })}
                          </ul>
                        )}
                      </div>
                    </>
                  )}
                </CardContent>
              </Card>

              <Card>
                <CardHeader>
                  <CardTitle className="text-base font-semibold">Red effects approval queue &amp; log</CardTitle>
                </CardHeader>
                <CardContent>
                  {view.effects.length === 0 ? (
                    <p className="text-sm text-muted-foreground">No red effects have been proposed yet.</p>
                  ) : (
                    <ul className="space-y-3">
                      {view.effects.map((effect) => {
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
                                    effect.status === "pending"
                                      ? "warning"
                                      : effect.status === "rejected" || effect.status === "killed"
                                        ? "neutral"
                                        : effect.status === "failed"
                                          ? "error"
                                          : "success",
                                  )}
                                >
                                  {effect.status}
                                </Badge>
                              </div>
                              <div className="flex gap-2">
                                {view.canApproveEffect && effect.status === "pending" && (
                                  <>
                                    <Button type="button" size="sm" disabled={busy !== null} onClick={() => void decideEffect(effect.id, "approve")}>
                                      Approve &amp; send
                                    </Button>
                                    <Button type="button" size="sm" variant="outline" disabled={busy !== null} onClick={() => void decideEffect(effect.id, "reject")}>
                                      Reject
                                    </Button>
                                  </>
                                )}
                                {view.canKillCaldera && (effect.status === "pending" || effect.status === "sent") && (
                                  <Button type="button" size="sm" variant="ghost" disabled={busy !== null} onClick={() => void decideEffect(effect.id, "kill")}>
                                    Kill
                                  </Button>
                                )}
                              </div>
                            </div>
                            <p className="mt-1 text-xs text-muted-foreground">
                              Proposed by {effect.chosenBy}
                              {effect.decidedBy ? ` · Decided by ${effect.decidedBy}` : ""}
                              {effect.targetProxmoxId ? ` · Target VMID ${effect.targetProxmoxId}` : ""}
                              {effect.calderaOperationId ? ` · Caldera op ${effect.calderaOperationId.slice(0, 8)}` : ""}
                            </p>
                            {effect.errorMessage && (
                              <p className="mt-1 text-xs text-destructive">{effect.errorMessage}</p>
                            )}
                          </li>
                        )
                      })}
                    </ul>
                  )}
                </CardContent>
              </Card>
            </div>
          )}

          {/* ── TAB: NOTIFICATIONS QUEUE ────────────────────────────────────── */}
          {tab === "injects" && (
            <div className="space-y-6">
              {view.canManageClockAndInjects && (
                <Card>
                  <CardHeader>
                    <CardTitle className="text-base font-semibold">Send team notification</CardTitle>
                  </CardHeader>
                  <CardContent className="space-y-4">
                    <div className="grid gap-4 md:grid-cols-4">
                      <div className="space-y-2">
                        <Label htmlFor="inj-preset">Message template</Label>
                        <select
                          id="inj-preset"
                          className={SELECT_CLASS}
                          value={injectPresetId}
                          onChange={(e) => applyInjectPreset(e.target.value)}
                        >
                          <option value="">Choose a template…</option>
                          {injectTemplates.map((tpl) => (
                            <option key={tpl.id} value={tpl.id}>
                              {tpl.label} ({tpl.audience})
                            </option>
                          ))}
                        </select>
                      </div>
                      <div className="space-y-2">
                        <Label htmlFor="inj-title">Title</Label>
                        <Input id="inj-title" value={injectTitle} onChange={(e) => setInjectTitle(e.target.value)} />
                      </div>
                      <div className="space-y-2">
                        <Label htmlFor="inj-audience">Audience</Label>
                        <select
                          id="inj-audience"
                          className={SELECT_CLASS}
                          value={injectAudience}
                          onChange={(e) => setInjectAudience(e.target.value as ExerciseInjectAudience)}
                        >
                          <option value="blue">Blue cell</option>
                          <option value="red">Red cell</option>
                          <option value="white">White cell</option>
                          <option value="all">All cells</option>
                        </select>
                      </div>
                      <div className="space-y-2">
                        <Label htmlFor="inj-slot">Target team</Label>
                        <select
                          id="inj-slot"
                          className={SELECT_CLASS}
                          value={injectSlotId}
                          onChange={(e) => setInjectSlotId(e.target.value)}
                        >
                          <option value="">All blue teams</option>
                          {view.slots.map((s) => (
                            <option key={s.id} value={s.id}>
                              {s.name}
                            </option>
                          ))}
                        </select>
                      </div>
                    </div>
                    <div className="space-y-2">
                      <Label htmlFor="inj-body">Message</Label>
                      <textarea
                        id="inj-body"
                        rows={3}
                        className="w-full rounded-md border border-input bg-background px-3 py-2 text-sm"
                        value={injectBody}
                        onChange={(e) => setInjectBody(e.target.value)}
                      />
                    </div>
                    <div className="flex items-center justify-between">
                      <label className="flex items-center gap-2 text-sm">
                        <input
                          type="checkbox"
                          checked={injectDeliverNow}
                          onChange={(e) => setInjectDeliverNow(e.target.checked)}
                        />
                        Send immediately
                      </label>
                      <Button type="button" disabled={busy !== null || !injectTitle.trim()} onClick={() => void createInject()}>
                        {injectDeliverNow ? "Send notification" : "Schedule notification"}
                      </Button>
                    </div>
                  </CardContent>
                </Card>
              )}

              <Card>
                <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2 space-y-0">
                  <CardTitle className="text-base font-semibold">Notification queue</CardTitle>
                  {pendingNotificationCount > 0 && (
                    <Badge className={statusBadge("warning")}>
                      {pendingNotificationCount} pending acknowledgement
                    </Badge>
                  )}
                </CardHeader>
                <CardContent>
                  {view.injects.length === 0 ? (
                    <p className="text-sm text-muted-foreground">No notifications yet.</p>
                  ) : (
                    <ul className="space-y-3">
                      {view.injects.map((inj) => {
                        const needsAck = inj.status === "delivered" && !inj.acknowledgedBy
                        return (
                          <li
                            key={inj.id}
                            className={cn(
                              "rounded-md border p-3 text-sm",
                              needsAck ? statusSurface("warning") : "border-border",
                            )}
                          >
                            <div className="flex flex-wrap items-center justify-between gap-2">
                              <div className="flex flex-wrap items-center gap-2">
                                <span className="font-medium">{inj.title}</span>
                                <Badge variant="outline">{inj.audience}</Badge>
                                <Badge className={statusBadge(inj.status === "delivered" ? "success" : inj.status === "cancelled" ? "neutral" : "warning")}>
                                  {inj.status === "delivered" ? "sent" : inj.status}
                                </Badge>
                                {needsAck && (
                                  <Badge className={statusBadge("warning")}>Pending acknowledgement</Badge>
                                )}
                                {inj.offsetMinutes != null && (
                                  <span className="font-mono text-xs text-muted-foreground">T+{inj.offsetMinutes}m</span>
                                )}
                              </div>
                              <div className="flex gap-2">
                                {view.canManageClockAndInjects && inj.status === "scheduled" && (
                                  <>
                                    <Button type="button" size="sm" onClick={() => void updateInject(inj.id, "deliver")}>
                                      Send now
                                    </Button>
                                    <Button type="button" size="sm" variant="outline" onClick={() => void updateInject(inj.id, "cancel")}>
                                      Cancel
                                    </Button>
                                  </>
                                )}
                                {needsAck && (
                                  <Button type="button" size="sm" onClick={() => void updateInject(inj.id, "acknowledge")}>
                                    Acknowledge
                                  </Button>
                                )}
                              </div>
                            </div>
                            <p className="mt-2 whitespace-pre-wrap text-sm text-muted-foreground">{inj.body}</p>
                            {inj.acknowledgedBy && (
                              <p className={cn("mt-1 text-xs", statusText("success"))}>Acknowledged by {inj.acknowledgedBy}</p>
                            )}
                          </li>
                        )
                      })}
                    </ul>
                  )}
                </CardContent>
              </Card>
            </div>
          )}

          {/* ── TAB: SLOTS & CELLS (AUTOPOPULATED) ──────────────────────────── */}
          {tab === "setup" && view.canControl && (
            <div className="space-y-6">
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
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        disabled={optionsLoading}
                        onClick={() => void loadOptions()}
                      >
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
                        <Input
                          id="slot-name"
                          value={slotName}
                          onChange={(e) => setSlotName(e.target.value)}
                        />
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
                                  generateNextRangeId(
                                    [...allUsedRangeIds, slotRangeId],
                                    "EX",
                                    view.slots.length + 2,
                                  ),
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

                      <div className="space-y-2">
                        <Label htmlFor="slot-caldera-transport">Caldera transport</Label>
                        <select
                          id="slot-caldera-transport"
                          className={SELECT_CLASS}
                          value={slotCalderaTransport}
                          onChange={(e) => setSlotCalderaTransport(e.target.value as ExerciseCalderaTransport)}
                        >
                          <option value="direct">Direct HTTP(S) (auto-discovered)</option>
                          <option value="ssh_tunnel">SSH tunnel via Ludus host</option>
                          <option value="guest_agent">QEMU guest-agent relay (air-gapped)</option>
                        </select>
                      </div>
                    </div>

                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <button
                        type="button"
                        className="text-xs text-muted-foreground underline hover:text-foreground"
                        onClick={() => setShowSlotCalderaAdv((v) => !v)}
                      >
                        {showSlotCalderaAdv ? "Hide Caldera override fields" : "Optional: custom Caldera URL / API key"}
                      </button>
                      <Button type="button" disabled={busy !== null || !slotName.trim() || !slotRangeId.trim()} onClick={() => void addSlot()}>
                        Add blue-team slot
                      </Button>
                    </div>

                    {showSlotCalderaAdv && (
                      <div className="grid gap-4 rounded-md border border-border bg-muted/20 p-3 md:grid-cols-2">
                        <div className="space-y-2">
                          <Label htmlFor="slot-caldera-url">Caldera URL override (auto-discovered on Sync VMs)</Label>
                          <Input
                            id="slot-caldera-url"
                            value={slotCalderaUrl}
                            onChange={(e) => setSlotCalderaUrl(e.target.value)}
                            placeholder="Leave blank to auto-discover VLAN 99 Caldera VM"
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
                                <Badge variant="secondary">{slot.calderaTransport}</Badge>
                                {slot.calderaUrl && <span className="font-mono text-xs text-muted-foreground">{slot.calderaUrl}</span>}
                              </div>
                              <div className="flex flex-wrap gap-1.5">
                                <Button type="button" size="sm" variant="outline" disabled={busy !== null} onClick={() => void slotLifecycle(slot.id, "provision")}>
                                  {slot.hotcloneSourceId ? "Hot Clone deploy" : "Build / deploy"}
                                </Button>
                                <Button type="button" size="sm" variant="outline" disabled={busy !== null} onClick={() => void slotLifecycle(slot.id, "sync_vms")}>
                                  Sync VMs
                                </Button>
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

              {/* ASSIGN USERS TO CELLS (POPULATED LUDUS USER PICKER) */}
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
                        {memberCell !== "blue" && !view.memberSlotId ? (
                          <option value="">All slots</option>
                        ) : null}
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
                        disabled={
                          busy !== null ||
                          !memberName ||
                          (memberCell === "blue" && !effectiveMemberSlotId)
                        }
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

              {/* ADVANCED: DISCOVERED VM OVERRIDE (POPULATED FROM LUDUS RANGE) */}
              {view.canManage && view.slots.length > 0 && (
                <Card>
                  <CardHeader className="flex flex-row items-center justify-between space-y-0">
                    <div>
                      <CardTitle className="text-base font-semibold">Manual VM mapping override</CardTitle>
                      <p className="text-xs text-muted-foreground">
                        Sync VMs maps every VM automatically. Open this only to add an individual unmapped VM from Ludus.
                      </p>
                    </div>
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      onClick={() => setShowManualVmOverride((v) => !v)}
                    >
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
                            const picked = unmappedVmsForSelectedSlot.find(
                              (v) => String(v.proxmoxId) === e.target.value,
                            )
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
                            onChange={(e) => setVmCell(e.target.value as "blue" | "red")}
                          >
                            <option value="blue">Blue</option>
                            <option value="red">Red</option>
                          </select>
                        </div>
                        <Button
                          type="button"
                          disabled={busy !== null || !vmSelectedProxmoxId}
                          onClick={() => void addDiscoveredVm()}
                        >
                          Map VM
                        </Button>
                      </div>
                    </CardContent>
                  )}
                </Card>
              )}
            </div>
          )}

          {/* ── TAB: SCENARIOS & GATEWAY ────────────────────────────────────── */}
          {tab === "scenarios" && view.canManageScenarios && (
            <div className="space-y-6">
              <Card>
                <CardHeader className="flex flex-row items-center justify-between space-y-0">
                  <CardTitle className="text-base font-semibold">Versioned scenarios (YAML)</CardTitle>
                  {view.canControl && (
                    <Button type="button" size="sm" variant="outline" disabled={busy !== null} onClick={() => void seedDefaultScenario()}>
                      Seed default IT + OT scenario
                    </Button>
                  )}
                </CardHeader>
                <CardContent className="space-y-4">
                  {scenarios.length > 0 && (
                    <ul className="space-y-2 text-sm">
                      {scenarios.map((sc) => (
                        <li key={sc.id} className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border p-2.5">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="font-medium">{sc.name}</span>
                            <Badge variant="outline">v{sc.version}</Badge>
                            <Badge className={statusBadge(sc.status === "approved" ? "success" : sc.status === "in_review" ? "warning" : "neutral")}>
                              {sc.status}
                            </Badge>
                          </div>
                          <div className="flex gap-1.5">
                            <Button type="button" size="sm" variant="ghost" onClick={() => setScenarioYaml(sc.yamlContent)}>
                              Load into editor
                            </Button>
                            {sc.status !== "approved" && (
                              <Button type="button" size="sm" variant="outline" onClick={() => void reviewScenario(sc.id, "approved")}>
                                Approve
                              </Button>
                            )}
                            {sc.status !== "archived" && (
                              <Button type="button" size="sm" variant="ghost" onClick={() => void reviewScenario(sc.id, "archived")}>
                                Archive
                              </Button>
                            )}
                          </div>
                        </li>
                      ))}
                    </ul>
                  )}

                  {view.canControl && (
                    <div className="space-y-2">
                      <Label htmlFor="scenario-yaml">Author new scenario YAML version</Label>
                      <textarea
                        id="scenario-yaml"
                        rows={10}
                        className="w-full rounded-md border border-input bg-background p-3 font-mono text-xs"
                        value={scenarioYaml}
                        onChange={(e) => setScenarioYaml(e.target.value)}
                      />
                      <Button type="button" disabled={busy !== null} onClick={() => void saveScenarioVersion()}>
                        Validate &amp; save new version
                      </Button>
                    </div>
                  )}
                </CardContent>
              </Card>

              <Card>
                <CardHeader>
                  <CardTitle className="text-base font-semibold">Gateway inbox (air-gap bridge)</CardTitle>
                </CardHeader>
                <CardContent className="space-y-4 text-sm">
                  {view.canManage && (
                    <div className="flex flex-wrap items-end gap-2">
                      <div className="space-y-1">
                        <Label htmlFor="gw-name">Register gateway mini PC</Label>
                        <Input
                          id="gw-name"
                          value={newGatewayName}
                          onChange={(e) => setNewGatewayName(e.target.value)}
                        />
                      </div>
                      <Button type="button" disabled={busy !== null || !newGatewayName.trim()} onClick={() => void createGateway()}>
                        Register &amp; issue token
                      </Button>
                    </div>
                  )}
                  {createdGatewayToken && (
                    <div className={cn("rounded-md border p-3 font-mono text-xs text-foreground", statusSurface("warning"))}>
                      Gateway token (shown once — copy now): <strong>{createdGatewayToken}</strong>
                    </div>
                  )}

                  {gateways.length > 0 && (
                    <ul className="space-y-2">
                      {gateways.map((gw) => (
                        <li key={gw.id} className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border p-2.5">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="font-medium">{gw.name}</span>
                            <Badge className={statusBadge(gw.status === "active" ? "success" : "error")}>
                              {gw.status}
                            </Badge>
                            <span className="text-xs text-muted-foreground">
                              Cap: {gw.maxProposalsPerHour}/hr · {Math.round(gw.maxPayloadBytes / 1024)} KiB
                            </span>
                          </div>
                          {view.canManage && (
                            <Button
                              type="button"
                              size="sm"
                              variant={gw.status === "active" ? "destructive" : "outline"}
                              onClick={() => void toggleGatewayPlug(gw.id, gw.status === "active")}
                            >
                              {gw.status === "active" ? "Unplug gateway" : "Replug gateway"}
                            </Button>
                          )}
                        </li>
                      ))}
                    </ul>
                  )}

                  <div className="space-y-2">
                    <h4 className="font-medium">Incoming proposals ({gatewayProposals.filter((p) => p.status === "pending").length} pending)</h4>
                    {gatewayProposals.length === 0 ? (
                      <p className="text-xs text-muted-foreground">No proposals in the inbox. ({gatewayWork.length} work items tracked.)</p>
                    ) : (
                      <ul className="space-y-2">
                        {gatewayProposals.map((prop) => (
                          <li key={prop.id} className="rounded-md border border-border p-2.5">
                            <div className="flex flex-wrap items-center justify-between gap-2">
                              <div className="flex flex-wrap items-center gap-2">
                                <span className="font-medium">{prop.title}</span>
                                <Badge variant="outline">{prop.kind}</Badge>
                                <Badge className={statusBadge(prop.status === "pending" ? "warning" : prop.status === "accepted" ? "success" : "neutral")}>
                                  {prop.status}
                                </Badge>
                              </div>
                              {prop.status === "pending" && (
                                <div className="flex gap-1.5">
                                  <Button type="button" size="sm" onClick={() => void decideProposal(prop.id, "accept")}>
                                    Accept
                                  </Button>
                                  <Button type="button" size="sm" variant="outline" onClick={() => void decideProposal(prop.id, "reject")}>
                                    Reject
                                  </Button>
                                </div>
                              )}
                            </div>
                            {prop.summary && <p className="mt-1 text-xs text-muted-foreground">{prop.summary}</p>}
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>
                </CardContent>
              </Card>
            </div>
          )}
        </>
      )}
    </div>
  )
}
