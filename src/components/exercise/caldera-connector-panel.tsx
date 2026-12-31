"use client"

import { useEffect, useMemo, useRef, useState } from "react"
import {
  CheckCircle2,
  ChevronDown,
  Copy,
  ExternalLink,
  Loader2,
  Monitor,
  Play,
  RefreshCw,
  Server,
  ShieldAlert,
  Terminal,
} from "lucide-react"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Badge } from "@/components/ui/badge"
import { statusBadge, statusSurface } from "@/lib/ui/status-colors"
import { cn } from "@/lib/core/utils"
import { formatActionDateTime } from "@/lib/exercise/format-time"
import { pickDefaultTargetVmId } from "@/lib/exercise/options-helpers"
import type {
  ExerciseCatalogItem,
  ExerciseCell,
  ExerciseEffect,
  ExerciseSlot,
} from "@/lib/exercise/types"

const SELECT_CLASS =
  "flex h-10 w-full rounded-md border border-input bg-background px-3 py-2 text-sm ring-offset-background focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-50"

export interface CalderaSlotState {
  configured: boolean
  source?: "slot" | "control_range" | null
  calderaUrl?: string | null
  calderaVmProxmoxId?: number | null
  slotAgentGroup?: string | null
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
      decide?: string
      finish?: string
      host?: string
      ability?: { ability_id?: string; name?: string; tactic?: string; technique_id?: string }
    }>
  }>
}

export interface CalderaLinkResultData {
  loading: boolean
  error?: string
  stdout: string
  stderr: string
  exitCode: number | null
}

function calderaLinkStatusMeta(status: number): {
  label: string
  tone: "warning" | "neutral" | "info" | "success" | "error"
} {
  switch (status) {
    case -1:
      return { label: "Paused in Caldera", tone: "warning" }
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

export interface CalderaConnectorPanelProps {
  slots: Array<Pick<ExerciseSlot, "id" | "name" | "rangeId">>
  selectedSlotId: string
  onSelectSlotId: (slotId: string) => void
  catalog: readonly ExerciseCatalogItem[]
  effectTargets: Array<{
    proxmoxId: number
    slotId: string
    name: string
    zone: string
    roleTag: string | null
  }>
  effects: ExerciseEffect[]
  caldera: CalderaSlotState | null
  calderaLoading: boolean
  cell: ExerciseCell | "admin" | null
  isAdmin: boolean
  canChooseEffect: boolean
  canApproveEffect: boolean
  canSendApprovedEffect: boolean
  canKillCaldera: boolean
  canManageScenarios: boolean
  busy: string | null
  onRefreshCaldera: (slotId: string, fresh?: boolean) => Promise<void>
  onProposeCatalogEffect: (input: {
    slotId: string | null
    catalogId: string
    targetProxmoxId: number | null
    params?: Record<string, string>
  }) => Promise<boolean>
  onProposeCalderaAbility: (input: {
    slotId: string | null
    abilityId: string
    label: string
    mitreTactic?: string | null
    mitreTechnique?: string | null
    agentPaw: string
  }) => Promise<void>
  onEffectAction: (effectId: string, action: "approve" | "reject" | "send" | "kill") => Promise<void>
  onCalderaAction: (
    slotId: string,
    action: "start_manual_operation" | "sync_pending_links" | "import_link" | "kill" | "kill_all",
    opts?: {
      adversaryId?: string
      operationId?: string
      linkId?: string
      group?: string
      targetPaws?: string[]
    },
  ) => Promise<void>
  onFetchLinkOutput: (
    slotId: string,
    operationId: string,
    linkId: string,
  ) => Promise<{ ok: boolean; stdout: string; stderr: string; exitCode: number | null; error?: string }>
  onCopyText: (label: string, value: string) => void
  onJumpToScenarios: () => void
  onJumpToSetup?: () => void
}

export function CalderaConnectorPanel({
  slots,
  selectedSlotId,
  onSelectSlotId,
  catalog,
  effectTargets,
  effects,
  caldera,
  calderaLoading,
  cell,
  isAdmin,
  canChooseEffect,
  canApproveEffect,
  canSendApprovedEffect,
  canKillCaldera,
  canManageScenarios,
  busy,
  onRefreshCaldera,
  onProposeCatalogEffect,
  onProposeCalderaAbility,
  onEffectAction,
  onCalderaAction,
  onFetchLinkOutput,
  onCopyText,
  onJumpToScenarios,
  onJumpToSetup,
}: CalderaConnectorPanelProps) {
  const [effectMode, setEffectMode] = useState<"catalog" | "caldera_ability">("catalog")
  const [catalogId, setCatalogId] = useState(() => catalog[0]?.id ?? "")
  const [targetVm, setTargetVm] = useState("")
  const [paramValue, setParamValue] = useState("")

  const [selectedAdversaryId, setSelectedAdversaryId] = useState("")
  const [selectedTargetPaws, setSelectedTargetPaws] = useState<string[]>([])
  const [targetDropdownOpen, setTargetDropdownOpen] = useState(false)
  const targetDropdownRef = useRef<HTMLDivElement>(null)
  const userCustomizedTargetsRef = useRef(false)
  const [abilityFilter, setAbilityFilter] = useState("")
  const [selectedAbilityId, setSelectedAbilityId] = useState("")
  const [selectedAgentPaw, setSelectedAgentPaw] = useState("")
  const [selectedOperationId, setSelectedOperationId] = useState<string>("")

  // Queue filters (multi-team friendly!)
  const [queueSlotFilter, setQueueSlotFilter] = useState<string>("all")
  const [queueStatusFilter, setQueueStatusFilter] = useState<
    "all" | "pending" | "approved" | "sent" | "closed"
  >("all")

  // Cached Caldera link outputs keyed by `${opId}:${linkId}`
  const [linkOutputs, setLinkOutputs] = useState<Record<string, CalderaLinkResultData>>({})

  const slotById = useMemo(() => new Map(slots.map((s) => [s.id, s])), [slots])
  const activeSlot = slotById.get(selectedSlotId) ?? slots[0] ?? null

  // Per-slot effect status counts for multi-team dropdown labels
  const countsBySlot = useMemo(() => {
    const map = new Map<string, { pending: number; approved: number; sent: number }>()
    let totalPending = 0
    let totalApproved = 0
    let totalSent = 0
    for (const fx of effects) {
      const k = fx.slotId || "__none__"
      const cur = map.get(k) || { pending: 0, approved: 0, sent: 0 }
      if (fx.status === "pending") {
        cur.pending++
        totalPending++
      } else if (fx.status === "approved") {
        cur.approved++
        totalApproved++
      } else if (fx.status === "sent") {
        cur.sent++
        totalSent++
      }
      map.set(k, cur)
    }
    return { map, totalPending, totalApproved, totalSent }
  }, [effects])

  // Lookup map from Caldera linkId -> LUX ExerciseEffect (to hide duplicate import buttons!)
  const effectByCalderaLinkId = useMemo(() => {
    const map = new Map<string, ExerciseEffect>()
    for (const fx of effects) {
      if (fx.calderaLinkId) map.set(fx.calderaLinkId, fx)
    }
    return map
  }, [effects])

  // Keep catalog selection valid
  useEffect(() => {
    if (catalog.length === 0) return
    setCatalogId((cur) => (cur && catalog.some((c) => c.id === cur) ? cur : catalog[0]!.id))
  }, [catalog])

  const selectedCatalogItem = useMemo(
    () => catalog.find((c) => c.id === catalogId) ?? null,
    [catalog, catalogId],
  )

  const filteredEffectTargets = useMemo(
    () => (selectedSlotId ? effectTargets.filter((t) => t.slotId === selectedSlotId) : effectTargets),
    [effectTargets, selectedSlotId],
  )

  const firstParamKey = selectedCatalogItem?.defaultParams
    ? Object.keys(selectedCatalogItem.defaultParams)[0]
    : undefined

  useEffect(() => {
    if (!selectedCatalogItem) return
    const best = pickDefaultTargetVmId(selectedCatalogItem, filteredEffectTargets)
    setTargetVm((cur) => {
      if (cur && filteredEffectTargets.some((t) => String(t.proxmoxId) === cur)) {
        const curVm = filteredEffectTargets.find((t) => String(t.proxmoxId) === cur)
        if (!selectedCatalogItem.targetRoles?.length || (curVm?.roleTag && selectedCatalogItem.targetRoles.includes(curVm.roleTag))) {
          return cur
        }
      }
      return best ? String(best) : ""
    })
  }, [selectedCatalogItem, filteredEffectTargets])

  useEffect(() => {
    if (!firstParamKey || !selectedCatalogItem?.defaultParams) {
      setParamValue("")
      return
    }
    setParamValue(selectedCatalogItem.defaultParams[firstParamKey] || "")
  }, [catalogId, firstParamKey, selectedCatalogItem])

  const visibleAgents = useMemo(() => caldera?.agents || [], [caldera])
  const agentByPaw = useMemo(() => new Map(visibleAgents.map((a) => [a.paw, a])), [visibleAgents])
  const targetVmByProxmoxId = useMemo(
    () => new Map(effectTargets.map((t) => [t.proxmoxId, t])),
    [effectTargets],
  )

  useEffect(() => {
    if (!caldera?.adversaries?.length) return
    setSelectedAdversaryId((cur) =>
      cur && caldera.adversaries.some((a) => a.adversary_id === cur)
        ? cur
        : caldera.adversaries[0]!.adversary_id,
    )
  }, [caldera?.adversaries])

  // Reset explicit target customization when switching team slots
  useEffect(() => {
    userCustomizedTargetsRef.current = false
  }, [selectedSlotId])

  // Keep selected target VMs synced to live enrolled agents without overriding explicit Clear/custom choices
  useEffect(() => {
    const allPaws = visibleAgents.map((a) => a.paw)
    setSelectedTargetPaws((cur) => {
      if (allPaws.length === 0) return []
      if (!userCustomizedTargetsRef.current) return allPaws
      return cur.filter((p) => allPaws.includes(p))
    })
  }, [visibleAgents])

  useEffect(() => {
    if (!targetDropdownOpen) return
    function onDocClick(ev: MouseEvent) {
      if (targetDropdownRef.current && !targetDropdownRef.current.contains(ev.target as Node)) {
        setTargetDropdownOpen(false)
      }
    }
    document.addEventListener("mousedown", onDocClick)
    return () => document.removeEventListener("mousedown", onDocClick)
  }, [targetDropdownOpen])

  const selectedTargetAgents = useMemo(
    () => visibleAgents.filter((a) => selectedTargetPaws.includes(a.paw)),
    [visibleAgents, selectedTargetPaws],
  )

  const resolvedOpGroup = useMemo(() => {
    if (caldera?.source === "control_range" && caldera.slotAgentGroup) {
      return caldera.slotAgentGroup
    }
    const groups = new Set(
      selectedTargetAgents.map((a) => (a.group || "").trim()).filter(Boolean),
    )
    return groups.size === 1 ? [...groups][0] : undefined
  }, [caldera?.source, caldera?.slotAgentGroup, selectedTargetAgents])

  function toggleTargetPaw(paw: string) {
    userCustomizedTargetsRef.current = true
    setSelectedTargetPaws((prev) =>
      prev.includes(paw) ? prev.filter((p) => p !== paw) : [...prev, paw],
    )
  }

  useEffect(() => {
    if (!visibleAgents.length) {
      setSelectedAgentPaw("")
      return
    }
    setSelectedAgentPaw((cur) =>
      cur && visibleAgents.some((a) => a.paw === cur) ? cur : visibleAgents[0]!.paw,
    )
  }, [visibleAgents])

  // Sort operations newest-first and keep a clean dropdown selection
  const operationsNewestFirst = useMemo(
    () => [...(caldera?.operations || [])].reverse(),
    [caldera?.operations],
  )

  useEffect(() => {
    if (operationsNewestFirst.length === 0) {
      setSelectedOperationId("")
      return
    }
    setSelectedOperationId((cur) =>
      cur && operationsNewestFirst.some((o) => o.id === cur) ? cur : operationsNewestFirst[0]!.id,
    )
  }, [operationsNewestFirst])

  const activeOperation = useMemo(
    () => operationsNewestFirst.find((o) => o.id === selectedOperationId) ?? operationsNewestFirst[0] ?? null,
    [operationsNewestFirst, selectedOperationId],
  )

  const filteredCalderaAbilities = useMemo(() => {
    const all = caldera?.abilities || []
    const agentPlatform = visibleAgents.find((a) => a.paw === selectedAgentPaw)?.platform?.toLowerCase()
    const q = abilityFilter.trim().toLowerCase()
    const filtered = all.filter((ab) => {
      if (!q) return true
      const hay = `${ab.name} ${ab.tactic || ""} ${ab.technique_id || ""} ${ab.description || ""}`.toLowerCase()
      return hay.includes(q)
    })
    if (!agentPlatform) return filtered
    return [...filtered].sort((a, b) => {
      const aMatch = a.platforms?.some((p) => p.toLowerCase() === agentPlatform) ? 0 : 1
      const bMatch = b.platforms?.some((p) => p.toLowerCase() === agentPlatform) ? 0 : 1
      return aMatch - bMatch
    })
  }, [caldera?.abilities, visibleAgents, selectedAgentPaw, abilityFilter])

  useEffect(() => {
    if (filteredCalderaAbilities.length === 0) return
    setSelectedAbilityId((cur) =>
      cur && filteredCalderaAbilities.some((a) => a.ability_id === cur)
        ? cur
        : filteredCalderaAbilities[0]!.ability_id,
    )
  }, [filteredCalderaAbilities])

  const selectedCalderaAbility = useMemo(
    () => (caldera?.abilities || []).find((a) => a.ability_id === selectedAbilityId) ?? null,
    [caldera?.abilities, selectedAbilityId],
  )

  const filteredQueueEffects = useMemo(() => {
    return effects.filter((fx) => {
      if (queueSlotFilter !== "all" && fx.slotId !== queueSlotFilter) return false
      if (queueStatusFilter === "pending") return fx.status === "pending"
      if (queueStatusFilter === "approved") return fx.status === "approved"
      if (queueStatusFilter === "sent") return fx.status === "sent"
      if (queueStatusFilter === "closed") {
        return fx.status === "rejected" || fx.status === "killed" || fx.status === "failed"
      }
      return true
    })
  }, [effects, queueSlotFilter, queueStatusFilter])

  async function toggleOutput(slotId: string, operationId: string, linkId: string) {
    const key = `${operationId}:${linkId}`
    if (linkOutputs[key] && !linkOutputs[key].loading) {
      setLinkOutputs((prev) => {
        const next = { ...prev }
        delete next[key]
        return next
      })
      return
    }
    setLinkOutputs((prev) => ({
      ...prev,
      [key]: { loading: true, stdout: "", stderr: "", exitCode: null },
    }))
    const res = await onFetchLinkOutput(slotId, operationId, linkId)
    setLinkOutputs((prev) => ({
      ...prev,
      [key]: {
        loading: false,
        error: res.ok ? undefined : res.error || "Failed to load output.",
        stdout: res.stdout,
        stderr: res.stderr,
        exitCode: res.exitCode,
      },
    }))
  }

  return (
    <div className="space-y-6">
      {/* ── TEAM SCOPE HEADER BAR (1..N BLUE TEAMS) ────────────────────────── */}
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border bg-muted/20 p-3">
        <div className="flex flex-wrap items-center gap-3">
          <div className="flex items-center gap-2">
            <Label htmlFor="active-red-slot" className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
              Active Blue Team
            </Label>
            <select
              id="active-red-slot"
              className="h-9 min-w-[230px] rounded-md border border-input bg-background px-2.5 text-sm font-medium"
              value={selectedSlotId}
              onChange={(e) => onSelectSlotId(e.target.value)}
            >
              {slots.length === 0 ? (
                <option value="">No blue-team slots configured</option>
              ) : (
                slots.map((s) => {
                  const c = countsBySlot.map.get(s.id)
                  const summaryParts: string[] = []
                  if (c?.pending) summaryParts.push(`${c.pending} pending`)
                  if (c?.approved) summaryParts.push(`${c.approved} ready`)
                  return (
                    <option key={s.id} value={s.id}>
                      {s.name} ({s.rangeId}){summaryParts.length ? ` — ${summaryParts.join(", ")}` : ""}
                    </option>
                  )
                })
              )}
            </select>
          </div>
          <div className="flex flex-wrap items-center gap-1.5 text-xs">
            <Badge className={statusBadge(countsBySlot.totalPending > 0 ? "warning" : "neutral")}>
              {countsBySlot.totalPending} pending approval
            </Badge>
            <Badge className={statusBadge(countsBySlot.totalApproved > 0 ? "info" : "neutral")}>
              {countsBySlot.totalApproved} approved / ready to send
            </Badge>
            <Badge className={statusBadge("success")}>{countsBySlot.totalSent} sent</Badge>
          </div>
        </div>
        <span className="text-xs text-muted-foreground">
          Workflow: <strong>Red proposes</strong> → <strong>White/Admin approves</strong> → <strong>Red/Admin sends</strong>
        </span>
      </div>

      {/* ── PROPOSE RED EFFECT (CATALOG OR DIRECT CALDERA ABILITY) ─────────── */}
      {canChooseEffect && (
        <Card>
          <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2 space-y-0">
            <div>
              <CardTitle className="text-base font-semibold">
                Propose red effect{activeSlot ? ` — ${activeSlot.name} (${activeSlot.rangeId})` : ""}
              </CardTitle>
              <p className="text-xs text-muted-foreground">
                Queue a graded scenario effect (with automated QEMU checks) or any live MITRE ATT&amp;CK ability from Caldera for White Cell approval.
              </p>
            </div>
            <div className="flex gap-1.5">
              <Button
                type="button"
                size="sm"
                variant={effectMode === "catalog" ? "default" : "outline"}
                onClick={() => setEffectMode("catalog")}
              >
                Graded Catalog ({catalog.length})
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
                <div className="grid gap-4 md:grid-cols-3">
                  <div className="space-y-2">
                    <Label htmlFor="exercise-effect">Graded effect</Label>
                    <select
                      id="exercise-effect"
                      className={SELECT_CLASS}
                      value={catalogId}
                      onChange={(e) => setCatalogId(e.target.value)}
                    >
                      {catalog.map((item) => (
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
                      placeholder={
                        firstParamKey ? selectedCatalogItem?.defaultParams?.[firstParamKey] || "" : "No parameter required"
                      }
                    />
                  </div>
                </div>
                {selectedCatalogItem && (
                  <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-muted/30 px-3 py-2 text-xs text-muted-foreground">
                    <span>
                      {selectedCatalogItem.summary} (Penalty: -{selectedCatalogItem.pointsPenalty} pts · Recovery: +
                      {selectedCatalogItem.pointsRecovery} pts)
                      {canManageScenarios && (
                        <>
                          {" · "}
                          <button type="button" className="text-primary underline" onClick={onJumpToScenarios}>
                            Build custom scenario effects
                          </button>
                        </>
                      )}
                    </span>
                    <Button
                      type="button"
                      disabled={busy !== null || !selectedSlotId}
                      onClick={() =>
                        void onProposeCatalogEffect({
                          slotId: selectedSlotId || null,
                          catalogId,
                          targetProxmoxId: targetVm ? Number(targetVm) : null,
                          params: firstParamKey && paramValue.trim() ? { [firstParamKey]: paramValue.trim() } : undefined,
                        })
                      }
                    >
                      Queue for approval
                    </Button>
                  </div>
                )}
              </>
            ) : calderaLoading && !caldera ? (
              <div className="flex items-center gap-2 text-sm text-muted-foreground">
                <Loader2 className="h-4 w-4 animate-spin" />
                Loading Caldera agents and abilities…
              </div>
            ) : !caldera?.reachable ? (
              <p className="text-sm text-muted-foreground">
                Caldera is not reachable for this slot yet. Check the Caldera connector card below.
              </p>
            ) : (
              <>
                <div className="grid gap-4 md:grid-cols-3">
                  <div className="space-y-2">
                    <Label htmlFor="caldera-agent-paw">Target Sandcat agent</Label>
                    <select
                      id="caldera-agent-paw"
                      className={SELECT_CLASS}
                      disabled={visibleAgents.length === 0}
                      value={selectedAgentPaw}
                      onChange={(e) => setSelectedAgentPaw(e.target.value)}
                    >
                      {visibleAgents.length === 0 ? (
                        <option value="">No Sandcat agents connected</option>
                      ) : (
                        visibleAgents.map((ag) => (
                          <option key={ag.paw} value={ag.paw}>
                            {ag.host} ({ag.platform || "unknown"} · paw {ag.paw}
                            {ag.group ? ` · ${ag.group}` : ""})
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
                      "Queueing creates a pending request; after White Cell approves, Red Cell can execute it on the chosen agent."
                    )}
                  </span>
                  <Button
                    type="button"
                    disabled={busy !== null || !selectedAbilityId || !selectedAgentPaw}
                    onClick={() => {
                      if (!selectedCalderaAbility) return
                      void onProposeCalderaAbility({
                        slotId: selectedSlotId || null,
                        abilityId: selectedCalderaAbility.ability_id,
                        label: selectedCalderaAbility.name,
                        mitreTactic: selectedCalderaAbility.tactic || null,
                        mitreTechnique: selectedCalderaAbility.technique_id || null,
                        agentPaw: selectedAgentPaw,
                      })
                    }}
                  >
                    Queue Caldera ability for approval
                  </Button>
                </div>
              </>
            )}
          </CardContent>
        </Card>
      )}

      {/* ── CALDERA CONNECTOR CARD ─────────────────────────────────────────── */}
      <Card>
        <CardHeader className="flex flex-row flex-wrap items-start justify-between gap-3 space-y-0">
          <div className="space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <CardTitle className="text-base font-semibold">
                Caldera connector{activeSlot ? ` — ${activeSlot.name}` : ""}
              </CardTitle>
              {caldera?.source === "control_range" && (
                <Badge className={statusBadge("info")}>Shared Control Range (Out-of-Scope)</Badge>
              )}
              {caldera?.source === "slot" && (
                <Badge variant="outline">Per-slot Caldera</Badge>
              )}
            </div>
            <p className="text-xs text-muted-foreground">
              Manual-mode operations pause every step in Caldera (`autonomous: 0`). Red queues steps for White Cell approval, then executes approved steps and inspects output here.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            {caldera?.calderaUrl && (
              <>
                <Button asChild type="button" size="sm" variant="outline">
                  <a href={caldera.calderaUrl} target="_blank" rel="noreferrer">
                    <ExternalLink className="mr-1.5 h-3.5 w-3.5" />
                    Open Caldera UI
                  </a>
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  title="Copy Caldera URL"
                  onClick={() => onCopyText("Caldera URL", caldera.calderaUrl!)}
                >
                  <Copy className="h-3.5 w-3.5" />
                </Button>
              </>
            )}
            {caldera?.calderaVmProxmoxId && (isAdmin || cell === "red") && (
              <Button asChild type="button" size="sm" variant="outline">
                <a
                  href={`/novnc-console.html?vmId=${caldera.calderaVmProxmoxId}&vmName=${encodeURIComponent("Caldera Server")}`}
                  target="_blank"
                  rel="noreferrer"
                >
                  <Monitor className="mr-1.5 h-3.5 w-3.5" />
                  Caldera Console
                </a>
              </Button>
            )}
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={calderaLoading || !selectedSlotId}
              onClick={() => void onRefreshCaldera(selectedSlotId, true)}
            >
              <RefreshCw className={cn("mr-1.5 h-3.5 w-3.5", calderaLoading && "animate-spin")} />
              Refresh
            </Button>
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={busy !== null || !caldera?.reachable || !selectedSlotId}
              onClick={() => void onCalderaAction(selectedSlotId, "sync_pending_links")}
            >
              Sync paused steps
            </Button>
            {canKillCaldera && (
              <Button
                type="button"
                size="sm"
                variant="destructive"
                disabled={busy !== null || !caldera?.configured || !selectedSlotId}
                onClick={() => void onCalderaAction(selectedSlotId, "kill_all")}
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
              Connecting to Caldera for {activeSlot?.name || "selected slot"}…
            </div>
          ) : !caldera || !caldera.configured ? (
            <p className="text-muted-foreground">
              No Caldera server is attached yet. Configure a <strong>Shared Control Range</strong> (recommended — keeps Caldera out of Blue&apos;s range) or sync a slot&apos;s Caldera under <strong>User &amp; Team Management</strong>.
            </p>
          ) : !caldera.reachable ? (
            <p className="text-destructive">Caldera unreachable: {caldera.error || "connection failed"}</p>
          ) : (
            <>
              {caldera.source === "slot" && (
                <div
                  className={cn(
                    "flex flex-wrap items-center justify-between gap-2 rounded-md border px-3 py-2 text-xs",
                    statusSurface("info"),
                  )}
                >
                  <span>
                    This slot is connected to an <strong>in-range Caldera VM</strong> from an older blueprint. Deploy or attach a <strong>Shared Control Zone</strong> under <strong>User &amp; Team Management</strong> so Blue Teams cannot discover Caldera during recon.
                  </span>
                  {onJumpToSetup && (
                    <Button type="button" size="sm" variant="outline" className="h-7 text-xs" onClick={onJumpToSetup}>
                      <Server className="mr-1.5 h-3 w-3" />
                      User &amp; Team Management
                    </Button>
                  )}
                </div>
              )}
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
                <div className="flex flex-wrap items-center gap-3">
                  <span>Agents: <strong>{visibleAgents.length}</strong>{caldera.agents.length !== visibleAgents.length ? ` of ${caldera.agents.length}` : ""}</span>
                  <span>Adversaries: <strong>{caldera.adversaries.length}</strong></span>
                  <span>Abilities: <strong>{caldera.abilities.length}</strong></span>
                  <span>Operations: <strong>{caldera.operations.length}</strong></span>
                  {calderaLoading && (
                    <span className="inline-flex items-center gap-1">
                      <Loader2 className="h-3 w-3 animate-spin" />
                      Refreshing…
                    </span>
                  )}
                </div>
              </div>

              {/* Connected Sandcat Agents */}
              <div className="space-y-1.5">
                <p className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                  Connected Sandcat Agents ({visibleAgents.length})
                </p>
                {visibleAgents.length === 0 ? (
                  <p className="text-xs text-muted-foreground">
                    No Sandcat agents have beaconed in yet. Ensure the target blue VM&apos;s Caldera agent service is running.
                  </p>
                ) : (
                  <ul className="grid gap-2 md:grid-cols-2">
                    {visibleAgents.map((ag) => (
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
                        <div className="flex flex-wrap items-center gap-2 font-mono text-[11px] text-muted-foreground">
                          {ag.executors && ag.executors.length > 0 && <span>{ag.executors.join(", ")}</span>}
                          {ag.last_seen && <span>seen {formatActionDateTime(ag.last_seen)}</span>}
                        </div>
                      </li>
                    ))}
                  </ul>
                )}
              </div>

              {/* Start manual-mode adversary operation */}
              {canChooseEffect && caldera.adversaries.length > 0 && (
                <div className="space-y-2 rounded-md border border-border bg-muted/20 p-3">
                  <div className="grid gap-3 md:grid-cols-4">
                    <div className="space-y-1 md:col-span-2">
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
                    <div className="relative space-y-1" ref={targetDropdownRef}>
                      <Label>Target VMs</Label>
                      <Button
                        type="button"
                        variant="outline"
                        aria-expanded={targetDropdownOpen}
                        disabled={visibleAgents.length === 0}
                        className="h-10 w-full justify-between px-3 font-normal"
                        onClick={() => setTargetDropdownOpen((v) => !v)}
                      >
                        <span className="truncate text-sm">
                          {visibleAgents.length === 0
                            ? "No enrolled VMs"
                            : selectedTargetAgents.length === 0
                              ? "Select target VMs…"
                              : selectedTargetAgents.length === visibleAgents.length
                                ? `All enrolled VMs (${visibleAgents.length})`
                                : selectedTargetAgents.length === 1
                                  ? `${selectedTargetAgents[0]!.host} (1 of ${visibleAgents.length})`
                                  : `${selectedTargetAgents.length} of ${visibleAgents.length} VMs`}
                        </span>
                        <ChevronDown className={cn("ml-2 h-4 w-4 shrink-0 opacity-60 transition-transform", targetDropdownOpen && "rotate-180")} />
                      </Button>
                      {targetDropdownOpen && visibleAgents.length > 0 && (
                        <div className="absolute left-0 right-0 z-30 mt-1 min-w-[260px] rounded-md border border-border bg-popover p-2 shadow-lg">
                          <div className="mb-1.5 flex items-center justify-between border-b border-border/60 pb-1.5 text-[11px]">
                            <span className="font-medium text-muted-foreground">Choose target hosts</span>
                            <div className="flex gap-2">
                              <button
                                type="button"
                                className="text-primary hover:underline"
                                onClick={() => {
                                  userCustomizedTargetsRef.current = false
                                  setSelectedTargetPaws(visibleAgents.map((a) => a.paw))
                                }}
                              >
                                All
                              </button>
                              <button
                                type="button"
                                className="text-muted-foreground hover:underline"
                                onClick={() => {
                                  userCustomizedTargetsRef.current = true
                                  setSelectedTargetPaws([])
                                }}
                              >
                                Clear
                              </button>
                            </div>
                          </div>
                          <ul className="max-h-56 space-y-1 overflow-y-auto">
                            {visibleAgents.map((ag) => {
                              const checked = selectedTargetPaws.includes(ag.paw)
                              const ip = ag.host_ip_addrs?.find((x) => !x.startsWith("127."))
                              return (
                                <li key={ag.paw}>
                                  <label className="flex cursor-pointer items-center gap-2 rounded px-1.5 py-1 text-xs hover:bg-muted/60">
                                    <Checkbox
                                      checked={checked}
                                      onCheckedChange={() => toggleTargetPaw(ag.paw)}
                                    />
                                    <Monitor className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                                    <span className="font-mono font-medium text-foreground">{ag.host}</span>
                                    {ag.platform && (
                                      <Badge variant="outline" className="px-1 py-0 text-[10px]">
                                        {ag.platform}
                                      </Badge>
                                    )}
                                    {ip && <span className="ml-auto font-mono text-[10px] text-muted-foreground">{ip}</span>}
                                  </label>
                                </li>
                              )
                            })}
                          </ul>
                        </div>
                      )}
                    </div>
                    <div className="flex items-end">
                      <Button
                        type="button"
                        className="w-full"
                        disabled={busy !== null || selectedTargetAgents.length === 0 || !selectedSlotId}
                        onClick={() => {
                          setTargetDropdownOpen(false)
                          void onCalderaAction(selectedSlotId, "start_manual_operation", {
                            adversaryId: selectedAdversaryId,
                            group: resolvedOpGroup,
                            targetPaws: selectedTargetPaws,
                          })
                        }}
                      >
                        Start manual op
                      </Button>
                    </div>
                  </div>
                  <p className="text-[11px] text-muted-foreground">
                    Starts a paused Caldera operation scoped to your selected target VM(s). LUX automatically maps the agent group{resolvedOpGroup ? ` (${resolvedOpGroup})` : ""} and imports only paused steps for the checked hosts into the approval queue.
                  </p>
                </div>
              )}

              {/* Caldera Operations Selector & Step Chain */}
              <div className="space-y-2.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <p className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                    Caldera Operations &amp; Step Chain ({operationsNewestFirst.length})
                  </p>
                  {operationsNewestFirst.length > 0 && (
                    <select
                      aria-label="Select Caldera operation"
                      className="h-8 min-w-[260px] rounded-md border border-input bg-background px-2 text-xs"
                      value={activeOperation?.id || ""}
                      onChange={(e) => setSelectedOperationId(e.target.value)}
                    >
                      {operationsNewestFirst.map((op) => {
                        const paused = (op.chain || []).filter((l) => l.status === -1).length
                        return (
                          <option key={op.id} value={op.id}>
                            {op.name} [{op.state}] ({(op.chain || []).length} steps
                            {paused > 0 ? `, ${paused} paused` : ""})
                          </option>
                        )
                      })}
                    </select>
                  )}
                </div>

                {!activeOperation ? (
                  <p className="text-xs text-muted-foreground">
                    No Caldera operations yet. Start a manual adversary operation above, or propose a single Caldera ability.
                  </p>
                ) : (
                  <div className="rounded-md border border-border p-3 text-xs">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="text-sm font-medium text-foreground">{activeOperation.name}</span>
                        <Badge
                          className={statusBadge(
                            activeOperation.state !== "finished" && activeOperation.state !== "cleanup"
                              ? "success"
                              : "neutral",
                          )}
                        >
                          {activeOperation.state}
                        </Badge>
                        {activeOperation.autonomous === 0 && <Badge variant="outline">manual approval</Badge>}
                        {activeOperation.adversary?.name && (
                          <Badge variant="secondary">{activeOperation.adversary.name}</Badge>
                        )}
                        {activeOperation.group && <Badge variant="outline">group: {activeOperation.group}</Badge>}
                        {activeOperation.start && (
                          <span className="text-muted-foreground">
                            Started {formatActionDateTime(activeOperation.start)}
                          </span>
                        )}
                      </div>
                      <div className="flex items-center gap-1.5">
                        {canKillCaldera &&
                          activeOperation.state !== "finished" &&
                          activeOperation.state !== "cleanup" && (
                            <Button
                              type="button"
                              size="sm"
                              variant="ghost"
                              disabled={busy !== null}
                              onClick={() =>
                                void onCalderaAction(selectedSlotId, "kill", { operationId: activeOperation.id })
                              }
                            >
                              Stop op
                            </Button>
                          )}
                      </div>
                    </div>

                    {(activeOperation.chain || []).length === 0 ? (
                      <p className="mt-2 text-muted-foreground">
                        No steps queued in this operation yet (waiting for planner or compatible Sandcat agent).
                      </p>
                    ) : (
                      <ul className="mt-2.5 space-y-2 border-t border-border/60 pt-2.5">
                        {(activeOperation.chain || []).map((lk) => {
                          const meta = calderaLinkStatusMeta(lk.status)
                          const linkedEffect = effectByCalderaLinkId.get(lk.id)
                          const outputKey = `${activeOperation.id}:${lk.id}`
                          const outputState = linkOutputs[outputKey]
                          const canInspectOutput = lk.status === 0 || lk.status > 0

                          return (
                            <li
                              key={lk.id}
                              className="flex flex-col gap-1.5 rounded-md border border-border/60 bg-muted/20 px-2.5 py-2"
                            >
                              <div className="flex flex-wrap items-center justify-between gap-2">
                                <div className="flex flex-wrap items-center gap-2">
                                  {(() => {
                                    const ag = agentByPaw.get(lk.paw)
                                    const hostLabel = lk.host || ag?.host
                                    return hostLabel ? (
                                      <Badge className="gap-1 border border-primary/30 bg-primary/15 font-mono text-xs font-semibold text-primary">
                                        <Monitor className="h-3 w-3" />
                                        {hostLabel}
                                      </Badge>
                                    ) : null
                                  })()}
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
                                  </span>
                                  {lk.finish ? (
                                    <span className="text-[11px] text-muted-foreground">
                                      · Finished {formatActionDateTime(lk.finish)}
                                    </span>
                                  ) : lk.decide ? (
                                    <span className="text-[11px] text-muted-foreground">
                                      · Queued {formatActionDateTime(lk.decide)}
                                    </span>
                                  ) : null}
                                </div>
                                <div className="flex flex-wrap items-center gap-1.5">
                                  {linkedEffect ? (
                                    <>
                                      <Badge
                                        className={statusBadge(
                                          linkedEffect.status === "pending"
                                            ? "warning"
                                            : linkedEffect.status === "approved"
                                              ? "info"
                                              : linkedEffect.status === "sent"
                                                ? "success"
                                                : "neutral",
                                        )}
                                      >
                                        {linkedEffect.status === "pending"
                                          ? "Pending White Cell approval"
                                          : linkedEffect.status === "approved"
                                            ? "Approved — ready to send"
                                            : linkedEffect.status === "sent"
                                              ? "Sent"
                                              : linkedEffect.status}
                                      </Badge>
                                      {linkedEffect.status === "approved" && canSendApprovedEffect && (
                                        <Button
                                          type="button"
                                          size="sm"
                                          className="h-7 px-2 text-xs"
                                          disabled={busy !== null}
                                          onClick={() => void onEffectAction(linkedEffect.id, "send")}
                                        >
                                          <Play className="mr-1 h-3 w-3" />
                                          Send now
                                        </Button>
                                      )}
                                    </>
                                  ) : lk.status === -1 && canChooseEffect ? (
                                    <Button
                                      type="button"
                                      size="sm"
                                      variant="outline"
                                      className="h-7 px-2 text-xs"
                                      disabled={busy !== null}
                                      onClick={() =>
                                        void onCalderaAction(selectedSlotId, "import_link", {
                                          operationId: activeOperation.id,
                                          linkId: lk.id,
                                        })
                                      }
                                    >
                                      Import to approval queue
                                    </Button>
                                  ) : (
                                    <Badge className={statusBadge(meta.tone)}>{meta.label}</Badge>
                                  )}
                                  {canInspectOutput && (
                                    <Button
                                      type="button"
                                      size="sm"
                                      variant="outline"
                                      className="h-7 px-2 text-xs"
                                      onClick={() => void toggleOutput(selectedSlotId, activeOperation.id, lk.id)}
                                    >
                                      <Terminal className="mr-1 h-3 w-3" />
                                      {outputState ? "Hide output" : "View output"}
                                    </Button>
                                  )}
                                </div>
                              </div>
                              {lk.command && (
                                <code className="block truncate font-mono text-[11px] text-muted-foreground">
                                  $ {lk.command}
                                </code>
                              )}
                              {outputState && (
                                <div className="mt-1 rounded border border-border bg-background p-2 font-mono text-[11px]">
                                  {outputState.loading ? (
                                    <span className="inline-flex items-center gap-1.5 text-muted-foreground">
                                      <Loader2 className="h-3 w-3 animate-spin" />
                                      Fetching execution output from Caldera…
                                    </span>
                                  ) : outputState.error ? (
                                    <span className="text-destructive">{outputState.error}</span>
                                  ) : (
                                    <div className="space-y-1.5">
                                      <div className="flex items-center justify-between text-[10px] text-muted-foreground">
                                        <span>Caldera execution output</span>
                                        {outputState.exitCode != null && <span>exit_code={outputState.exitCode}</span>}
                                      </div>
                                      {outputState.stdout ? (
                                        <pre className="max-h-56 overflow-auto whitespace-pre-wrap break-all text-foreground">
                                          {outputState.stdout}
                                        </pre>
                                      ) : (
                                        <span className="text-muted-foreground">(no stdout)</span>
                                      )}
                                      {outputState.stderr && (
                                        <pre className="max-h-40 overflow-auto whitespace-pre-wrap break-all text-destructive">
                                          {outputState.stderr}
                                        </pre>
                                      )}
                                    </div>
                                  )}
                                </div>
                              )}
                            </li>
                          )
                        })}
                      </ul>
                    )}
                  </div>
                )}
              </div>
            </>
          )}
        </CardContent>
      </Card>

      {/* ── RED EFFECTS APPROVAL QUEUE & AUDIT LOG ─────────────────────────── */}
      <Card>
        <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-3 space-y-0">
          <div>
            <CardTitle className="text-base font-semibold">Red effects approval queue &amp; action log</CardTitle>
            <p className="text-xs text-muted-foreground">
              White Cell (or LUX Admin on behalf of White Cell) approves pending requests; Red Cell (or Admin) then executes approved actions.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {slots.length > 1 && (
              <select
                aria-label="Filter effects by blue team"
                className="h-8 rounded-md border border-input bg-background px-2 text-xs"
                value={queueSlotFilter}
                onChange={(e) => setQueueSlotFilter(e.target.value)}
              >
                <option value="all">
                  All blue teams ({countsBySlot.totalPending} pending, {countsBySlot.totalApproved} ready)
                </option>
                {slots.map((s) => {
                  const c = countsBySlot.map.get(s.id)
                  return (
                    <option key={s.id} value={s.id}>
                      {s.name} ({s.rangeId}){c?.pending ? ` — ${c.pending} pending` : ""}
                      {c?.approved ? `, ${c.approved} ready` : ""}
                    </option>
                  )
                })}
              </select>
            )}
            <div className="flex flex-wrap gap-1">
              <Button
                type="button"
                size="sm"
                variant={queueStatusFilter === "all" ? "default" : "outline"}
                className="h-8 text-xs"
                onClick={() => setQueueStatusFilter("all")}
              >
                All ({effects.length})
              </Button>
              <Button
                type="button"
                size="sm"
                variant={queueStatusFilter === "pending" ? "default" : "outline"}
                className="h-8 text-xs"
                onClick={() => setQueueStatusFilter("pending")}
              >
                Pending ({countsBySlot.totalPending})
              </Button>
              <Button
                type="button"
                size="sm"
                variant={queueStatusFilter === "approved" ? "default" : "outline"}
                className="h-8 text-xs"
                onClick={() => setQueueStatusFilter("approved")}
              >
                Approved ({countsBySlot.totalApproved})
              </Button>
              <Button
                type="button"
                size="sm"
                variant={queueStatusFilter === "sent" ? "default" : "outline"}
                className="h-8 text-xs"
                onClick={() => setQueueStatusFilter("sent")}
              >
                Sent ({countsBySlot.totalSent})
              </Button>
              <Button
                type="button"
                size="sm"
                variant={queueStatusFilter === "closed" ? "default" : "outline"}
                className="h-8 text-xs"
                onClick={() => setQueueStatusFilter("closed")}
              >
                Closed
              </Button>
            </div>
          </div>
        </CardHeader>
        <CardContent>
          {filteredQueueEffects.length === 0 ? (
            <p className="text-sm text-muted-foreground">No red effects match this filter.</p>
          ) : (
            <ul className="space-y-3">
              {filteredQueueEffects.map((effect) => {
                const slot = effect.slotId ? slotById.get(effect.slotId) : undefined
                const canViewEffectOutput = Boolean(
                  effect.status === "sent" && effect.slotId && effect.calderaOperationId && effect.calderaLinkId,
                )
                const outKey =
                  effect.calderaOperationId && effect.calderaLinkId
                    ? `${effect.calderaOperationId}:${effect.calderaLinkId}`
                    : ""
                const outState = outKey ? linkOutputs[outKey] : undefined

                return (
                  <li
                    key={effect.id}
                    className={cn(
                      "rounded-md border p-3 text-sm",
                      effect.status === "pending"
                        ? statusSurface("warning")
                        : effect.status === "approved"
                          ? statusSurface("info")
                          : "border-border",
                    )}
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex flex-wrap items-center gap-2">
                        {(() => {
                          const targetVmInfo = effect.targetProxmoxId
                            ? targetVmByProxmoxId.get(effect.targetProxmoxId)
                            : undefined
                          const agentInfo = effect.calderaAgentPaw
                            ? agentByPaw.get(effect.calderaAgentPaw)
                            : undefined
                          const hostDisplay = targetVmInfo?.name || agentInfo?.host || null
                          return hostDisplay ? (
                            <Badge className="gap-1 border border-primary/30 bg-primary/15 font-mono text-xs font-semibold text-primary">
                              <Monitor className="h-3 w-3" />
                              {hostDisplay}
                            </Badge>
                          ) : null
                        })()}
                        <span className="font-medium text-foreground">{effect.label}</span>
                        {slot && <Badge variant="outline">{slot.name}</Badge>}
                        {effect.mitreTechnique && <Badge variant="secondary">{effect.mitreTechnique}</Badge>}
                        <Badge
                          className={statusBadge(
                            effect.status === "pending"
                              ? "warning"
                              : effect.status === "approved"
                                ? "info"
                                : effect.status === "rejected" || effect.status === "killed"
                                  ? "neutral"
                                  : effect.status === "failed"
                                    ? "error"
                                    : "success",
                          )}
                        >
                          {effect.status === "pending"
                            ? "Pending approval"
                            : effect.status === "approved"
                              ? "Approved — ready to send"
                              : effect.status}
                        </Badge>
                      </div>
                      <div className="flex flex-wrap items-center gap-1.5">
                        {/* Stage 1: White Cell / Control / Admin approves ONLY (never sends!) */}
                        {canApproveEffect && effect.status === "pending" && (
                          <>
                            <Button
                              type="button"
                              size="sm"
                              disabled={busy !== null}
                              title={isAdmin ? "Approve on behalf of White Cell (does not send yet)" : "Approve for Red Cell execution"}
                              onClick={() => void onEffectAction(effect.id, "approve")}
                            >
                              <CheckCircle2 className="mr-1.5 h-3.5 w-3.5" />
                              {isAdmin ? "Approve (White Cell)" : "Approve"}
                            </Button>
                            <Button
                              type="button"
                              size="sm"
                              variant="outline"
                              disabled={busy !== null}
                              onClick={() => void onEffectAction(effect.id, "reject")}
                            >
                              Reject
                            </Button>
                          </>
                        )}

                        {/* Stage 2: Red Cell / Admin executes approved effect */}
                        {canSendApprovedEffect && effect.status === "approved" && (
                          <Button
                            type="button"
                            size="sm"
                            disabled={busy !== null}
                            onClick={() => void onEffectAction(effect.id, "send")}
                          >
                            <Play className="mr-1.5 h-3.5 w-3.5" />
                            Send / Execute
                          </Button>
                        )}

                        {/* View Caldera Output */}
                        {canViewEffectOutput && (
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            onClick={() =>
                              void toggleOutput(effect.slotId!, effect.calderaOperationId!, effect.calderaLinkId!)
                            }
                          >
                            <Terminal className="mr-1.5 h-3.5 w-3.5" />
                            {outState ? "Hide output" : "View output"}
                          </Button>
                        )}

                        {/* Kill switch */}
                        {canKillCaldera &&
                          (effect.status === "pending" || effect.status === "approved" || effect.status === "sent") && (
                            <Button
                              type="button"
                              size="sm"
                              variant="ghost"
                              disabled={busy !== null}
                              onClick={() => void onEffectAction(effect.id, "kill")}
                            >
                              <ShieldAlert className="mr-1 h-3.5 w-3.5" />
                              Kill
                            </Button>
                          )}
                      </div>
                    </div>

                    {/* Full Date/Time Action Audit Trail */}
                    <div className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted-foreground">
                      <span>
                        Proposed by <strong>{effect.chosenBy}</strong> · {formatActionDateTime(effect.chosenAt)}
                      </span>
                      {effect.decidedBy && (
                        <span>
                          {effect.status === "rejected" ? "Rejected" : "Approved"} by <strong>{effect.decidedBy}</strong> ·{" "}
                          {formatActionDateTime(effect.decidedAt)}
                        </span>
                      )}
                      {effect.sentAt && (
                        <span>
                          Sent{effect.sentBy ? ` by ${effect.sentBy}` : ""} · {formatActionDateTime(effect.sentAt)}
                        </span>
                      )}
                      {effect.killedAt && (
                        <span>
                          Killed{effect.killedBy ? ` by ${effect.killedBy}` : ""} · {formatActionDateTime(effect.killedAt)}
                        </span>
                      )}
                      {effect.targetProxmoxId && <span>Target VMID {effect.targetProxmoxId}</span>}
                      {effect.calderaAgentPaw && <span className="font-mono">paw {effect.calderaAgentPaw}</span>}
                      {effect.calderaOperationId && (
                        <span className="font-mono">op {effect.calderaOperationId.slice(0, 8)}</span>
                      )}
                    </div>

                    {effect.errorMessage && (
                      <p className="mt-1 text-xs text-destructive">{effect.errorMessage}</p>
                    )}

                    {outState && (
                      <div className="mt-2 rounded border border-border bg-background p-2 font-mono text-[11px]">
                        {outState.loading ? (
                          <span className="inline-flex items-center gap-1.5 text-muted-foreground">
                            <Loader2 className="h-3 w-3 animate-spin" />
                            Fetching execution output from Caldera…
                          </span>
                        ) : outState.error ? (
                          <span className="text-destructive">{outState.error}</span>
                        ) : (
                          <div className="space-y-1.5">
                            <div className="flex items-center justify-between text-[10px] text-muted-foreground">
                              <span>Caldera execution output</span>
                              {outState.exitCode != null && <span>exit_code={outState.exitCode}</span>}
                            </div>
                            {outState.stdout ? (
                              <pre className="max-h-56 overflow-auto whitespace-pre-wrap break-all text-foreground">
                                {outState.stdout}
                              </pre>
                            ) : (
                              <span className="text-muted-foreground">(no stdout)</span>
                            )}
                            {outState.stderr && (
                              <pre className="max-h-40 overflow-auto whitespace-pre-wrap break-all text-destructive">
                                {outState.stderr}
                              </pre>
                            )}
                          </div>
                        )}
                      </div>
                    )}
                  </li>
                )
              })}
            </ul>
          )}
        </CardContent>
      </Card>
    </div>
  )
}
