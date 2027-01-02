"use client"

import { useMemberName } from "@/components/exercise/member-names"
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react"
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
import { ConfirmBar } from "@/components/ui/confirm-bar"
import { EffectFlowActions } from "@/components/exercise/effect-flow-actions"
import { useExerciseFlow, useScoringText, useSendBlock } from "@/components/exercise/flow-context"
import { ProposeForAll } from "@/components/exercise/wave-board"
import { catalogItemUsesCaldera } from "@/lib/exercise/flow-types"
import { EffectDetails, RejectEffect, readableKey, sendLabel, type EffectAction } from "@/components/exercise/effect-details"
import { EffectStatusBadge, EffectWaiting } from "@/components/exercise/exercise-status"
import { useConfirm } from "@/hooks/use-confirm"
import { statusBadge, statusSurface } from "@/lib/ui/status-colors"
import { cn } from "@/lib/core/utils"
import { formatActionDateTime } from "@/lib/exercise/format-time"
import { allowedEffectTargets, findVmForHost, editableEffectParams, type EffectTargetVm } from "@/lib/exercise/effect-targets"
import { pickDefaultTargetVmId } from "@/lib/exercise/options-helpers"
import {
  effectCanStop,
  effectExecutes,
  effectProposalBlock,
  type ExerciseStatus,
} from "@/lib/exercise/types"
import type {
  ExerciseCatalogItem,
  ExerciseCell,
  ExerciseEffect,
  ExerciseSlot,
} from "@/lib/exercise/types"
import { SELECT_CLASS } from "@/components/exercise/select-class"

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
      return { label: "Waiting", tone: "warning" }
    case -2:
      return { label: "Discarded", tone: "neutral" }
    case -3:
      return { label: "Queued", tone: "info" }
    case 0:
      return { label: "Done", tone: "success" }
    default:
      return status > 0
        ? { label: `Failed (${status})`, tone: "error" }
        : { label: `Status ${status}`, tone: "neutral" }
  }
}

export function isCalderaOperationRunning(operation: CalderaSlotState["operations"][number]): boolean {
  return operation.state !== "finished" && operation.state !== "cleanup" && operation.state !== "out_of_time"
}

export interface CalderaConnectorPanelProps {
  slots: Array<Pick<ExerciseSlot, "id" | "name" | "rangeId">>
  selectedSlotId: string
  onSelectSlotId: (slotId: string) => void
  catalog: readonly ExerciseCatalogItem[]
  effectTargets: Array<EffectTargetVm & { slotId: string }>
  exerciseStatus: ExerciseStatus
  effects: Array<ExerciseEffect & { targetName?: string | null }>
  caldera: CalderaSlotState | null
  calderaLoading: boolean
  /** False when the exercise has no Caldera server. Its actions are hidden then. */
  serverAvailable: boolean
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
    byHand?: boolean
  }) => Promise<boolean>
  /** Form for an attack red carries out by hand. */
  handsOnForm?: ReactNode
  onProposeCalderaAbility: (input: {
    slotId: string | null
    abilityId: string
    agentPaw: string
  }) => Promise<void>
  onEffectAction: EffectAction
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
  exerciseStatus,
  effects,
  caldera,
  calderaLoading,
  serverAvailable,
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
  handsOnForm,
  onProposeCalderaAbility,
  onEffectAction,
  onCalderaAction,
  onFetchLinkOutput,
  onCopyText,
  onJumpToScenarios,
  onJumpToSetup,
}: CalderaConnectorPanelProps) {
  const who = useMemberName()
  const flow = useExerciseFlow()
  const scoringText = useScoringText()
  const [pickedEffectMode, setEffectMode] = useState<"catalog" | "caldera_ability" | "hands_on">("catalog")
  const effectMode = serverAvailable || pickedEffectMode === "hands_on" ? pickedEffectMode : "catalog"
  const [byHand, setByHand] = useState(false)
  const { pendingAction, confirm, cancelConfirm, commitConfirm } = useConfirm()
  const [catalogId, setCatalogId] = useState(() => catalog[0]?.id ?? "")
  const [pickedTarget, setPickedTarget] = useState("")
  const blockFor = useSendBlock(exerciseStatus)
  const sendBlock = blockFor(selectedSlotId)
  const proposalBlock = effectProposalBlock({ status: exerciseStatus })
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
  const [ownQueueFilter, setQueueSlotFilter] = useState<string>("all")
  const queueSlotFilter = flow ? flow.team || "all" : ownQueueFilter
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

  const teamTargets = useMemo(
    () => (selectedSlotId ? effectTargets.filter((t) => t.slotId === selectedSlotId) : effectTargets),
    [effectTargets, selectedSlotId],
  )
  const filteredEffectTargets = useMemo(
    () => (selectedCatalogItem ? allowedEffectTargets(selectedCatalogItem, teamTargets) : teamTargets),
    [selectedCatalogItem, teamTargets],
  )
  const catalogById = useMemo(() => new Map(catalog.map((c) => [c.id, c])), [catalog])
  const canAutomate = !!selectedCatalogItem && catalogItemUsesCaldera(selectedCatalogItem, "caldera")
  const automated = canAutomate && !byHand

  const firstParamKey = selectedCatalogItem?.defaultParams
    ? Object.keys(selectedCatalogItem.defaultParams).find((key) => editableEffectParams(selectedCatalogItem, automated).includes(key))
    : undefined

  const suggestedTarget = pickDefaultTargetVmId(selectedCatalogItem, teamTargets)
  const targetVm = filteredEffectTargets.some((t) => String(t.proxmoxId) === pickedTarget)
    ? pickedTarget
    : suggestedTarget != null
      ? String(suggestedTarget)
      : ""

  useEffect(() => {
    if (!firstParamKey || !selectedCatalogItem?.defaultParams) {
      setParamValue("")
      return
    }
    setParamValue(selectedCatalogItem.defaultParams[firstParamKey] || "")
  }, [catalogId, firstParamKey, selectedCatalogItem])

  const visibleAgents = useMemo(() => caldera?.agents || [], [caldera])
  const agentTarget = findVmForHost(teamTargets, visibleAgents.find((a) => a.paw === selectedAgentPaw)?.host)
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
    const rank = (fx: ExerciseEffect) => (fx.status === "pending" ? 0 : fx.status === "approved" || fx.status === "sending" ? 1 : 2)
    return [...effects].sort((a, b) => rank(a) - rank(b)).filter((fx) => {
      if (queueSlotFilter !== "all" && fx.slotId !== queueSlotFilter) return false
      if (queueStatusFilter === "pending") return fx.status === "pending"
      if (queueStatusFilter === "approved") return fx.status === "approved" || fx.status === "sending"
      if (queueStatusFilter === "sent") return fx.status === "sent"
      if (queueStatusFilter === "closed") {
        return ["rejected", "killed", "failed", "withdrawn", "voided"].includes(fx.status)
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

  const queue = (
    <Card>
      <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-3 space-y-0">
        <div>
          <CardTitle className="text-base font-semibold">Attacks</CardTitle>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {slots.length > 1 && !flow && (
            <select
              aria-label="Filter attacks by blue team"
              className="h-8 rounded-md border border-input bg-background px-2 text-xs"
              value={queueSlotFilter}
              onChange={(e) => setQueueSlotFilter(e.target.value)}
            >
              <option value="all">
                All teams
              </option>
              {slots.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name}
                </option>
              ))}
            </select>
          )}
          <div className="flex flex-wrap gap-1">
            {(
              [
                ["all", "All", 0],
                ["pending", "To approve", countsBySlot.totalPending],
                ["approved", "To run", countsBySlot.totalApproved],
                ["sent", "Run", 0],
                ["closed", "Closed", 0],
              ] as const
            ).map(([id, label, count]) => (
              <Button
                key={id}
                type="button"
                size="sm"
                variant={queueStatusFilter === id ? "secondary" : "ghost"}
                aria-pressed={queueStatusFilter === id}
                onClick={() => setQueueStatusFilter(id)}
              >
                {label}
                {count > 0 ? ` (${count})` : ""}
              </Button>
            ))}
          </div>
        </div>
      </CardHeader>
      <CardContent>
        {sendBlock && (countsBySlot.totalApproved > 0 || proposalBlock) && (
          <p className="mb-3 text-sm text-muted-foreground">
            {proposalBlock ? "This exercise has ended." : sendBlock}
          </p>
        )}
        {filteredQueueEffects.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            {effects.length === 0 ? "None proposed yet." : "None match this filter."}
          </p>
        ) : (
          <ul className="space-y-3">
            {filteredQueueEffects.map((effect) => {
              const slot = effect.slotId ? slotById.get(effect.slotId) : undefined
              const canViewEffectOutput = Boolean(
                serverAvailable && effect.status === "sent" && effect.slotId && effect.calderaOperationId && effect.calderaLinkId,
              )
              const outKey =
                effect.calderaOperationId && effect.calderaLinkId
                  ? `${effect.calderaOperationId}:${effect.calderaLinkId}`
                  : ""
              const outState = outKey ? linkOutputs[outKey] : undefined
              const targetVmInfo = effect.targetProxmoxId ? targetVmByProxmoxId.get(effect.targetProxmoxId) : undefined
              const agentInfo = effect.calderaAgentPaw ? agentByPaw.get(effect.calderaAgentPaw) : undefined
              const hostDisplay = targetVmInfo?.name || effect.targetName || effect.calderaHost || agentInfo?.host || null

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
                      {hostDisplay && (
                        <Badge className="gap-1 border border-primary/30 bg-primary/15 font-mono text-xs font-semibold text-primary">
                          <Monitor className="h-3 w-3" />
                          {hostDisplay}
                        </Badge>
                      )}
                      <span className="font-medium text-foreground">{effect.label}</span>
                      <EffectStatusBadge effect={effect} />
                      <EffectWaiting effect={effect} />
                    </div>
                    <div className="flex flex-wrap items-center gap-1.5">
                      {/* Stage 1: White Cell / Control / Admin approves ONLY (never sends!) */}
                      {canApproveEffect && effect.status === "pending" && (
                        <>
                          <Button
                            type="button"
                            size="sm"
                            disabled={busy !== null || !!proposalBlock}
                            title={proposalBlock ?? undefined}
                            onClick={() => void onEffectAction(effect.id, "approve")}
                          >
                            <CheckCircle2 /> Approve
                          </Button>
                          <RejectEffect effectId={effect.id} disabled={busy !== null} onEffectAction={onEffectAction} />
                        </>
                      )}

                      {/* Stage 2: Red Cell / Admin executes approved effect */}
                      {canSendApprovedEffect && effect.status === "approved" && (
                        <Button
                          type="button"
                          size="sm"
                          disabled={busy !== null || !!blockFor(effect.slotId)}
                          title={blockFor(effect.slotId) ?? undefined}
                          onClick={() => void onEffectAction(effect.id, "send")}
                        >
                          {effectExecutes(effect) ? <Play /> : <CheckCircle2 />} {sendLabel(effect)}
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

                      <EffectFlowActions effect={effect} />

                      {/* Kill switch */}
                      {canKillCaldera && effectCanStop(effect) && (
                          <Button
                            type="button"
                            size="sm"
                            variant="ghost"
                            disabled={busy !== null}
                            onClick={() => void onEffectAction(effect.id, "kill")}
                          >
                            <ShieldAlert /> Stop
                          </Button>
                        )}
                    </div>
                  </div>

                  <EffectDetails effect={effect} targetName={hostDisplay} catalogItem={catalogById.get(effect.catalogId)} />

                  {/* Full Date/Time Action Audit Trail */}
                  <div className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted-foreground">
                    {slot && slots.length > 1 && <span>{slot.name}</span>}
                    {effect.mitreTechnique && <span>{effect.mitreTechnique}</span>}
                    <span>
                      Proposed by <strong>{who(effect.chosenBy)}</strong> · {formatActionDateTime(effect.chosenAt)}
                    </span>
                    {effect.decidedBy && (
                      <span>
                        {effect.status === "rejected" ? "Rejected" : "Approved"} by <strong>{who(effect.decidedBy)}</strong> ·{" "}
                        {formatActionDateTime(effect.decidedAt)}
                      </span>
                    )}
                    {effect.sentAt && (
                      <span>
                        {effectExecutes(effect) ? "Run" : "Marked done"}{effect.sentBy ? ` by ${who(effect.sentBy)}` : ""} · {formatActionDateTime(effect.sentAt)}
                      </span>
                    )}
                    {effect.killedAt && (
                      <span>
                        Stopped{effect.killedBy ? ` by ${who(effect.killedBy)}` : ""} · {formatActionDateTime(effect.killedAt)}
                      </span>
                    )}
                  </div>

                  {effect.errorMessage && !(flow && (effect.status === "voided" || effect.status === "withdrawn")) && (
                    <p className="mt-1 text-xs text-destructive">{effect.errorMessage}</p>
                  )}

                  {outState && (
                    <div className="mt-2 rounded border border-border bg-background p-2 font-mono text-[11px]">
                      {outState.loading ? (
                        <span className="inline-flex items-center gap-1.5 text-muted-foreground">
                          <Loader2 className="h-3 w-3 animate-spin" />
                          Loading output…
                        </span>
                      ) : outState.error ? (
                        <span className="text-destructive">{outState.error}</span>
                      ) : (
                        <div className="space-y-1.5">
                          <div className="flex items-center justify-between text-[10px] text-muted-foreground">
                            <span>Output</span>
                            {outState.exitCode != null && <span>Exit code {outState.exitCode}</span>}
                          </div>
                          {outState.stdout ? (
                            <pre className="max-h-56 overflow-auto whitespace-pre-wrap break-all text-foreground">
                              {outState.stdout}
                            </pre>
                          ) : (
                            <span className="text-muted-foreground">No output</span>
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
  )

  return (
    <div className="space-y-6">
      {slots.length > 1 && !flow && (
        <div className="flex items-center gap-2">
          <Label htmlFor="active-red-slot">Team</Label>
          <select
            id="active-red-slot"
            className="h-9 min-w-56 rounded-md border border-input bg-background px-2.5 text-sm"
            value={selectedSlotId}
            onChange={(e) => onSelectSlotId(e.target.value)}
          >
            {slots.map((s) => {
              const c = countsBySlot.map.get(s.id)
              const waiting = [
                c?.pending ? `${c.pending} to approve` : "",
                c?.approved ? `${c.approved} to run` : "",
              ].filter(Boolean)
              return (
                <option key={s.id} value={s.id}>
                  {s.name}
                  {waiting.length > 0 ? `: ${waiting.join(", ")}` : ""}
                </option>
              )
            })}
          </select>
        </div>
      )}

      {canApproveEffect && queue}

      {/* ── PROPOSE RED EFFECT (CATALOG OR DIRECT CALDERA ABILITY) ─────────── */}
      {canChooseEffect && (
        <Card>
          <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2 space-y-0">
            <div>
              <CardTitle className="text-base font-semibold">
                Propose an attack{activeSlot ? ` on ${activeSlot.name}` : ""}
              </CardTitle>
              <p className="text-xs text-muted-foreground">
                White cell approves it, then red cell runs it.
              </p>
            </div>
            {(serverAvailable || handsOnForm) && (
              <div className="flex flex-wrap gap-1.5">
                <Button
                  type="button"
                  size="sm"
                  variant={effectMode === "catalog" ? "secondary" : "ghost"}
                  aria-pressed={effectMode === "catalog"}
                  onClick={() => setEffectMode("catalog")}
                >
                  From the scenario
                </Button>
                {serverAvailable && <Button
                  type="button"
                  size="sm"
                  variant={effectMode === "caldera_ability" ? "secondary" : "ghost"}
                  aria-pressed={effectMode === "caldera_ability"}
                  title="Caldera abilities are not graded automatically"
                  onClick={() => setEffectMode("caldera_ability")}
                >
                  Any Caldera ability
                </Button>}
                {handsOnForm && (
                  <Button
                    type="button"
                    size="sm"
                    variant={effectMode === "hands_on" ? "secondary" : "ghost"}
                    aria-pressed={effectMode === "hands_on"}
                    title="Something you carry out yourself. White cell grades it by hand."
                    onClick={() => setEffectMode("hands_on")}
                  >
                    Something else
                  </Button>
                )}
              </div>
            )}
          </CardHeader>
          <CardContent className="space-y-4">
            {effectMode === "hands_on" ? handsOnForm : effectMode === "catalog" ? (
              <>
                <div className="grid gap-4 md:grid-cols-3">
                  <div className="space-y-2">
                    <Label htmlFor="exercise-effect">Attack</Label>
                    <select
                      id="exercise-effect"
                      className={SELECT_CLASS}
                      value={catalogId}
                      onChange={(e) => {
                        setCatalogId(e.target.value)
                        setPickedTarget("")
                        setByHand(false)
                      }}
                    >
                      {catalog.map((item) => (
                        <option key={item.id} value={item.id}>
                          {item.label} {item.mitreTechnique ? `(${item.mitreTechnique})` : ""}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div className="space-y-2">
                    <Label htmlFor="exercise-target">Target VM</Label>
                    <select
                      id="exercise-target"
                      className={SELECT_CLASS}
                      disabled={filteredEffectTargets.length === 0}
                      value={targetVm}
                      onChange={(e) => setPickedTarget(e.target.value)}
                    >
                      {filteredEffectTargets.length === 0 ? (
                        <option value="">{teamTargets.length === 0 ? "This team has no VMs yet" : "No VM fits this attack"}</option>
                      ) : (
                        filteredEffectTargets.map((vm) => (
                          <option key={vm.proxmoxId} value={vm.proxmoxId}>
                            {vm.name}
                          </option>
                        ))
                      )}
                    </select>
                  </div>
                  {firstParamKey && (
                    <div className="space-y-2">
                      <Label htmlFor="exercise-param">
                        {selectedCatalogItem?.paramLabels?.[firstParamKey] || readableKey(firstParamKey)}
                      </Label>
                      <Input
                        id="exercise-param"
                        value={paramValue}
                        onChange={(e) => setParamValue(e.target.value)}
                        placeholder={selectedCatalogItem?.defaultParams?.[firstParamKey] || ""}
                      />
                    </div>
                  )}
                </div>
                {canAutomate && (
                  <label className="flex w-fit items-center gap-2 text-sm">
                    <input type="checkbox" className="h-4 w-4 accent-primary" checked={byHand} onChange={(e) => setByHand(e.target.checked)} />
                    I will carry this out by hand
                  </label>
                )}
                {selectedCatalogItem && (
                  <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-muted/30 px-3 py-2 text-xs text-muted-foreground">
                    <span>
                      {selectedCatalogItem.summary}{" "}
                      <strong className="font-medium text-foreground">
                        {automated ? "LUX runs this through Caldera." : "Recorded only. Red carries it out by hand."}
                      </strong>{" "}
                      {scoringText({
                        catalogId: selectedCatalogItem.id,
                        pointsPenalty: selectedCatalogItem.pointsPenalty,
                        pointsRecovery: selectedCatalogItem.pointsRecovery,
                        autoChecked: !!selectedCatalogItem.check,
                        hardening: selectedCatalogItem.check?.objective === "hardening",
                      })}
                      {canManageScenarios && (
                        <>
                          {" "}
                          <button type="button" className="text-primary underline" onClick={onJumpToScenarios}>
                            Edit the scenario
                          </button>
                        </>
                      )}
                    </span>
                    <div className="flex flex-wrap gap-2">
                    <ProposeForAll
                      disabled={busy !== null || !!proposalBlock}
                      input={{
                        catalogId,
                        targetProxmoxId: pickedTarget && targetVm ? Number(targetVm) : null,
                        params: firstParamKey && paramValue.trim() ? { [firstParamKey]: paramValue.trim() } : undefined,
                        byHand: canAutomate && byHand,
                      }}
                    />
                    <Button
                      type="button"
                      disabled={busy !== null || !!proposalBlock || !selectedSlotId || filteredEffectTargets.length === 0}
                      title={proposalBlock ?? undefined}
                      onClick={() =>
                        void onProposeCatalogEffect({
                          slotId: selectedSlotId || null,
                          catalogId,
                          targetProxmoxId: targetVm ? Number(targetVm) : null,
                          params: firstParamKey && paramValue.trim() ? { [firstParamKey]: paramValue.trim() } : undefined,
                          byHand: canAutomate && byHand,
                        })
                      }
                    >
                      Ask for approval
                    </Button>
                    </div>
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
                Caldera is not answering. See below.
              </p>
            ) : (
              <>
                <div className="grid gap-4 md:grid-cols-3">
                  <div className="space-y-2">
                    <Label htmlFor="caldera-agent-paw">Target VM</Label>
                    <select
                      id="caldera-agent-paw"
                      className={SELECT_CLASS}
                      disabled={visibleAgents.length === 0}
                      value={selectedAgentPaw}
                      onChange={(e) => setSelectedAgentPaw(e.target.value)}
                    >
                      {visibleAgents.length === 0 ? (
                        <option value="">No agents connected</option>
                      ) : (
                        visibleAgents.map((ag) => (
                          <option key={ag.paw} value={ag.paw}>
                            {ag.host}
                            {ag.platform ? ` (${ag.platform})` : ""}
                          </option>
                        ))
                      )}
                    </select>
                  </div>
                  <div className="space-y-2">
                    <Label htmlFor="caldera-ability-filter">Find an ability</Label>
                    <Input
                      id="caldera-ability-filter"
                      value={abilityFilter}
                      onChange={(e) => setAbilityFilter(e.target.value)}
                      placeholder="Name, tactic, or technique"
                    />
                  </div>
                  <div className="space-y-2">
                    <Label htmlFor="caldera-ability-select">
                      Ability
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
                        {selectedCalderaAbility.description ? `: ${selectedCalderaAbility.description}` : ""}
                      </>
                    ) : (
                      "Pick an ability."
                    )}
                  </span>
                  <div className="flex flex-wrap gap-2">
                  {agentTarget && (
                    <ProposeForAll
                      disabled={busy !== null || !!proposalBlock || !selectedAbilityId}
                      input={{ catalogId: `caldera:${selectedAbilityId}`, calderaAbilityId: selectedAbilityId, targetProxmoxId: agentTarget.proxmoxId }}
                    />
                  )}
                  <Button
                    type="button"
                    disabled={busy !== null || !!proposalBlock || !selectedAbilityId || !selectedAgentPaw}
                    onClick={() => {
                      if (!selectedCalderaAbility) return
                      void onProposeCalderaAbility({
                        slotId: selectedSlotId || null,
                        abilityId: selectedCalderaAbility.ability_id,
                        agentPaw: selectedAgentPaw,
                      })
                    }}
                  >
                    Ask for approval
                  </Button>
                  </div>
                </div>
              </>
            )}
          </CardContent>
        </Card>
      )}

      {serverAvailable && (
      <Card>
        <CardHeader className="flex flex-row flex-wrap items-start justify-between gap-3 space-y-0">
          <div className="space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <CardTitle className="text-base font-semibold">
                Caldera operations
              </CardTitle>
            </div>
            <p className="text-xs text-muted-foreground">
              Every step waits for white cell approval before it runs.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            {caldera?.calderaUrl && (
              <>
                <Button asChild type="button" size="sm" variant="outline">
                  <a href={caldera.calderaUrl} target="_blank" rel="noreferrer">
                    <ExternalLink /> Open Caldera
                  </a>
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  title="Copy Caldera URL"
                  aria-label="Copy Caldera URL"
                  onClick={() => onCopyText("Caldera URL", caldera.calderaUrl!)}
                >
                  <Copy className="h-3.5 w-3.5" />
                </Button>
              </>
            )}
            {caldera?.calderaVmProxmoxId && (isAdmin || (cell === "red" && caldera.source === "slot")) && (
              <Button asChild type="button" size="sm" variant="outline">
                <a
                  href={`/novnc-console.html?vmId=${caldera.calderaVmProxmoxId}&vmName=${encodeURIComponent("Caldera Server")}`}
                  target="_blank"
                  rel="noreferrer"
                >
                  <Monitor /> VM console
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
              <RefreshCw className={cn(calderaLoading && "animate-spin")} /> Refresh
            </Button>
            {caldera?.reachable && operationsNewestFirst.length > 0 && (
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={busy !== null || !selectedSlotId}
                title="Ask for approval of every waiting step"
                onClick={() => void onCalderaAction(selectedSlotId, "sync_pending_links")}
              >
                Send waiting steps for approval
              </Button>
            )}
            {canKillCaldera && operationsNewestFirst.some(isCalderaOperationRunning) && (
              <Button
                type="button"
                size="sm"
                variant="destructive"
                disabled={busy !== null || !selectedSlotId}
                onClick={() =>
                  confirm(`Stop every Caldera operation against ${activeSlot?.name ?? "this team"}? Attacks waiting for approval or to be run are cancelled too.`, () =>
                    void onCalderaAction(selectedSlotId, "kill_all"),
                  )
                }
              >
                Stop all
              </Button>
            )}
          </div>
        </CardHeader>
        <CardContent className="space-y-4 text-sm">
          <ConfirmBar pending={pendingAction} onConfirm={commitConfirm} onCancel={cancelConfirm} />
          {calderaLoading && !caldera ? (
            <div className="flex items-center gap-2 py-2 text-muted-foreground">
              <Loader2 className="h-4 w-4 animate-spin" />
              Connecting to Caldera…
            </div>
          ) : !caldera || !caldera.configured ? (
            <p className="text-muted-foreground">
              LUX has not connected to Caldera yet. It keeps trying while the server starts.
            </p>
          ) : !caldera.reachable ? (
            <p className="text-destructive">Caldera did not answer: {caldera.error || "connection failed"}</p>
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
                    Caldera runs inside this team&apos;s range, where blue cell can find it. Use a separate Control Zone.
                  </span>
                  {onJumpToSetup && (
                    <Button type="button" size="sm" variant="outline" className="h-7 text-xs" onClick={onJumpToSetup}>
                      Set up Caldera
                    </Button>
                  )}
                </div>
              )}
              {/* Connected Sandcat Agents */}
              <div className="space-y-1.5">
                <h3 className="text-sm font-medium">Connected VMs</h3>
                {visibleAgents.length === 0 ? (
                  <p className="text-xs text-muted-foreground">
                    None yet. Check that the Caldera agent runs on the target VMs.
                  </p>
                ) : (
                  <ul className="grid gap-2 md:grid-cols-2">
                    {visibleAgents.map((ag) => (
                      <li
                        key={ag.paw}
                        className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-muted/20 px-3 py-2 text-xs"
                      >
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="font-medium">{ag.host}</span>
                          {ag.platform && <span className="text-muted-foreground">{ag.platform}</span>}
                          {ag.trusted === false && <Badge className={statusBadge("warning")}>Lost contact</Badge>}
                        </div>
                        {ag.last_seen && (
                          <span className="text-muted-foreground">Seen {formatActionDateTime(ag.last_seen)}</span>
                        )}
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
                      <Label htmlFor="caldera-adv">Adversary</Label>
                      <select
                        id="caldera-adv"
                        className={SELECT_CLASS}
                        value={selectedAdversaryId}
                        onChange={(e) => setSelectedAdversaryId(e.target.value)}
                      >
                        {caldera.adversaries.map((adv) => (
                          <option key={adv.adversary_id} value={adv.adversary_id}>
                            {adv.name}
                            {adv.description ? `: ${adv.description.slice(0, 60)}` : ""}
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
                            ? "No connected VMs"
                            : selectedTargetAgents.length === 0
                              ? "Choose VMs"
                              : selectedTargetAgents.length === visibleAgents.length
                                ? `All ${visibleAgents.length} VMs`
                                : selectedTargetAgents.length === 1
                                  ? selectedTargetAgents[0]!.host
                                  : `${selectedTargetAgents.length} of ${visibleAgents.length} VMs`}
                        </span>
                        <ChevronDown className={cn("ml-2 h-4 w-4 shrink-0 opacity-60 transition-transform", targetDropdownOpen && "rotate-180")} />
                      </Button>
                      {targetDropdownOpen && visibleAgents.length > 0 && (
                        <div className="absolute left-0 right-0 z-30 mt-1 min-w-[260px] rounded-md border border-border bg-popover p-2 shadow-lg">
                          <div className="mb-1.5 flex items-center justify-between border-b border-border/60 pb-1.5 text-[11px]">
                            <span className="font-medium text-muted-foreground">Targets</span>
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
                        disabled={busy !== null || !!sendBlock || selectedTargetAgents.length === 0 || !selectedSlotId}
                        title={sendBlock ?? undefined}
                        onClick={() => {
                          setTargetDropdownOpen(false)
                          void onCalderaAction(selectedSlotId, "start_manual_operation", {
                            adversaryId: selectedAdversaryId,
                            group: resolvedOpGroup,
                            targetPaws: selectedTargetPaws,
                          })
                        }}
                      >
                        Start operation
                      </Button>
                    </div>
                  </div>
                </div>
              )}

              {/* Caldera Operations Selector & Step Chain */}
              <div className="space-y-2.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h3 className="text-sm font-medium">Operation</h3>
                  {operationsNewestFirst.length > 1 && (
                    <select
                      aria-label="Operation"
                      className="h-8 min-w-[260px] rounded-md border border-input bg-background px-2 text-xs"
                      value={activeOperation?.id || ""}
                      onChange={(e) => setSelectedOperationId(e.target.value)}
                    >
                      {operationsNewestFirst.map((op) => {
                        const paused = (op.chain || []).filter((l) => l.status === -1).length
                        return (
                          <option key={op.id} value={op.id}>
                            {op.name} ({op.state}
                            {paused > 0 ? `, ${paused} waiting` : ""})
                          </option>
                        )
                      })}
                    </select>
                  )}
                </div>

                {!activeOperation ? (
                  <p className="text-xs text-muted-foreground">
                    None started for this team.
                  </p>
                ) : (
                  <div className="rounded-md border border-border p-3 text-xs">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="text-sm font-medium text-foreground">{activeOperation.name}</span>
                        <Badge className={statusBadge(isCalderaOperationRunning(activeOperation) ? "success" : "neutral")}>
                          {activeOperation.state}
                        </Badge>
                        {activeOperation.start && (
                          <span className="text-muted-foreground">
                            Started {formatActionDateTime(activeOperation.start)}
                          </span>
                        )}
                      </div>
                      <div className="flex items-center gap-1.5">
                        {canKillCaldera &&
                          isCalderaOperationRunning(activeOperation) && (
                            <Button
                              type="button"
                              size="sm"
                              variant="ghost"
                              disabled={busy !== null}
                              onClick={() =>
                                void onCalderaAction(selectedSlotId, "kill", { operationId: activeOperation.id })
                              }
                            >
                              Stop
                            </Button>
                          )}
                      </div>
                    </div>

                    {(activeOperation.chain || []).length === 0 ? (
                      <p className="mt-2 text-muted-foreground">
                        No steps yet.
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
                                      {linkedEffect.status === "sent" ? (
                                        <Badge className={statusBadge(meta.tone)}>{meta.label}</Badge>
                                      ) : (
                                        <EffectStatusBadge effect={linkedEffect} />
                                      )}
                                      {linkedEffect.status === "approved" && canSendApprovedEffect && (
                                        <Button
                                          type="button"
                                          size="sm"
                                          className="h-7 px-2 text-xs"
                                          disabled={busy !== null || !!sendBlock}
                                          title={sendBlock ?? undefined}
                                          onClick={() => void onEffectAction(linkedEffect.id, "send")}
                                        >
                                          <Play /> Run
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
                                      Ask for approval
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
                                      Loading output…
                                    </span>
                                  ) : outputState.error ? (
                                    <span className="text-destructive">{outputState.error}</span>
                                  ) : (
                                    <div className="space-y-1.5">
                                      <div className="flex items-center justify-between text-[10px] text-muted-foreground">
                                        <span>Output</span>
                                        {outputState.exitCode != null && <span>Exit code {outputState.exitCode}</span>}
                                      </div>
                                      {outputState.stdout ? (
                                        <pre className="max-h-56 overflow-auto whitespace-pre-wrap break-all text-foreground">
                                          {outputState.stdout}
                                        </pre>
                                      ) : (
                                        <span className="text-muted-foreground">No output</span>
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
      )}

      {!canApproveEffect && queue}
    </div>
  )
}
