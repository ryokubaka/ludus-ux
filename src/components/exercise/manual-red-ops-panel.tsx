"use client"

import { useMemberName } from "@/components/exercise/member-names"
import { useMemo, useRef, useState } from "react"
import { CheckCircle2 } from "lucide-react"
import { EffectDetails, RejectEffect, sendLabel, type EffectAction } from "@/components/exercise/effect-details"
import { EffectFlowActions } from "@/components/exercise/effect-flow-actions"
import { useExerciseFlow, useSendBlock } from "@/components/exercise/flow-context"
import { ProposeForAll } from "@/components/exercise/wave-board"
import { EffectStatusBadge, EffectWaiting } from "@/components/exercise/exercise-status"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { statusSurface } from "@/lib/ui/status-colors"
import { cn } from "@/lib/core/utils"
import { formatActionDateTime } from "@/lib/exercise/format-time"
import { allowedEffectTargets, type EffectTargetVm } from "@/lib/exercise/effect-targets"
import { AUTO_TARGET_VM, resolveTargetVmSelection } from "@/lib/exercise/options-helpers"
import { effectCanStop, effectExecutes, effectProposalBlock, type ExerciseStatus } from "@/lib/exercise/types"
import type {
  ExerciseCatalogItem,
  ExerciseCell,
  ExerciseEffect,
  ExerciseSlot,
} from "@/lib/exercise/types"
import { SELECT_CLASS } from "@/components/exercise/select-class"
import { sameSeat, type ProposalTemplate } from "@/lib/exercise/proposal-history"

const MITRE_TACTICS = [
  "Reconnaissance",
  "Initial Access",
  "Execution",
  "Persistence",
  "Privilege Escalation",
  "Defense Evasion",
  "Credential Access",
  "Discovery",
  "Lateral Movement",
  "Collection",
  "Command and Control",
  "Exfiltration",
  "Impact",
] as const

export function manualCatalogId(title: string): string {
  const slug = title.trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40)
  return `manual:${slug || "objective"}`
}

export interface ManualRedOpsPanelProps {
  /** Only the form for a free-form attack, for use beside the Caldera panel. */
  formOnly?: boolean
  slots: Array<Pick<ExerciseSlot, "id" | "name" | "rangeId">>
  selectedSlotId: string
  onSelectSlotId: (slotId: string) => void
  catalog: readonly ExerciseCatalogItem[]
  effectTargets: Array<EffectTargetVm & { slotId: string }>
  exerciseStatus: ExerciseStatus
  effects: Array<ExerciseEffect & { targetName?: string | null }>
  cell: ExerciseCell | "admin"
  canChooseEffect: boolean
  canApproveEffect: boolean
  canSendApprovedEffect: boolean
  canKillCaldera: boolean
  busy: string | null
  /** Attacks proposed before, here or in earlier exercises. */
  history?: readonly ProposalTemplate[]
  onProposeEffect: (input: {
    slotId: string | null
    catalogId: string
    label?: string
    mitreTactic?: string | null
    mitreTechnique?: string | null
    targetProxmoxId: number | null
    params?: Record<string, string>
  }) => Promise<boolean>
  onEffectAction: EffectAction
}

export function ManualRedOpsPanel({
  formOnly = false,
  slots,
  selectedSlotId,
  onSelectSlotId,
  catalog,
  effectTargets,
  exerciseStatus,
  effects,
  canChooseEffect,
  canApproveEffect,
  canSendApprovedEffect,
  canKillCaldera,
  busy,
  history = [],
  onProposeEffect,
  onEffectAction,
}: ManualRedOpsPanelProps) {
  const who = useMemberName()
  const flow = useExerciseFlow()
  const [proposalMode, setProposalMode] = useState<"custom" | "catalog">(
    catalog.length > 0 && !formOnly ? "catalog" : "custom",
  )
  const [catalogId, setCatalogId] = useState<string>(catalog[0]?.id ?? "")
  const [customTitle, setCustomTitle] = useState("")
  const [customTactic, setCustomTactic] = useState<string>("Execution")
  const [customTechnique, setCustomTechnique] = useState("")
  const [objectiveNote, setObjectiveNote] = useState("")
  const [targetVmId, setTargetVmId] = useState<string>(AUTO_TARGET_VM)
  const [statusFilter, setStatusFilter] = useState<"all" | "pending" | "approved" | "sent">("all")

  const formRef = useRef<HTMLDivElement>(null)
  const slotTargets = useMemo(
    () => (selectedSlotId ? effectTargets.filter((t) => t.slotId === selectedSlotId) : effectTargets),
    [effectTargets, selectedSlotId],
  )
  const activeCatalogItem = useMemo(
    () => catalog.find((c) => c.id === catalogId) ?? catalog[0] ?? null,
    [catalog, catalogId],
  )
  const blockFor = useSendBlock(exerciseStatus)
  const sendBlock = blockFor(selectedSlotId)
  const proposalBlock = effectProposalBlock({ status: exerciseStatus })
  const formItem = proposalMode === "catalog" ? activeCatalogItem : null
  const formTargets = useMemo(() => (formItem ? allowedEffectTargets(formItem, slotTargets) : slotTargets), [formItem, slotTargets])
  const resolvedTargetId = useMemo(
    () => resolveTargetVmSelection(targetVmId, formItem, formTargets),
    [targetVmId, formTargets, formItem],
  )

  const slotEffects = useMemo(() => {
    const base = selectedSlotId ? effects.filter((e) => !e.slotId || e.slotId === selectedSlotId) : effects
    if (statusFilter === "all") return base
    return base.filter((e) => e.status === statusFilter)
  }, [effects, selectedSlotId, statusFilter])

  const pendingCount = useMemo(
    () => effects.filter((e) => (!selectedSlotId || !e.slotId || e.slotId === selectedSlotId) && e.status === "pending").length,
    [effects, selectedSlotId],
  )
  const approvedCount = useMemo(
    () => effects.filter((e) => (!selectedSlotId || !e.slotId || e.slotId === selectedSlotId) && e.status === "approved").length,
    [effects, selectedSlotId],
  )

  const targetNameById = useMemo(() => {
    const map = new Map<number, string>()
    for (const t of effectTargets) map.set(t.proxmoxId, t.name)
    return map
  }, [effectTargets])

  /** Fill the form from an earlier attack. Nothing is sent until the person asks for approval. */
  function reuse(template: Omit<ProposalTemplate, "exerciseName" | "usedAt">) {
    const inCatalog = catalog.some((c) => c.id === template.catalogId)
    setProposalMode(inCatalog ? "catalog" : "custom")
    if (inCatalog) {
      setCatalogId(template.catalogId)
    } else {
      setCustomTitle(template.label)
      setCustomTactic(template.mitreTactic || "Execution")
      setCustomTechnique(template.mitreTechnique ?? "")
    }
    setObjectiveNote(template.objectiveNote)
    const target = template.targetName
      ? slotTargets.find((t) => sameSeat(t.name, template.targetName!))
      : undefined
    setTargetVmId(target ? String(target.proxmoxId) : AUTO_TARGET_VM)
    formRef.current?.scrollIntoView({ behavior: "smooth", block: "nearest" })
  }

  async function handleSubmit() {
    if (proposalMode === "catalog" && activeCatalogItem) {
      const queued = await onProposeEffect({
        slotId: selectedSlotId || null,
        catalogId: activeCatalogItem.id,
        targetProxmoxId: resolvedTargetId ? Number(resolvedTargetId) : null,
        params: objectiveNote.trim() ? { objectiveNote: objectiveNote.trim() } : undefined,
      })
      if (queued) setObjectiveNote("")
      return
    }
    if (!customTitle.trim()) return
    const queued = await onProposeEffect({
      slotId: selectedSlotId || null,
      catalogId: manualCatalogId(customTitle),
      label: customTitle.trim(),
      mitreTactic: customTactic || null,
      mitreTechnique: customTechnique.trim() || null,
      targetProxmoxId: resolvedTargetId ? Number(resolvedTargetId) : null,
      params: objectiveNote.trim() ? { objectiveNote: objectiveNote.trim() } : undefined,
    })
    if (!queued) return
    setCustomTitle("")
    setCustomTechnique("")
    setObjectiveNote("")
  }

  const queue = (
    <Card>
      <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2 space-y-0">
        <div className="flex flex-wrap items-center gap-2">
          <CardTitle className="text-base font-semibold">Attacks</CardTitle>
        </div>
        <div className="flex flex-wrap gap-1.5">
          {(["all", "pending", "approved", "sent"] as const).map((f) => (
            <Button
              key={f}
              type="button"
              size="sm"
              variant={statusFilter === f ? "secondary" : "ghost"}
              aria-pressed={statusFilter === f}
              onClick={() => setStatusFilter(f)}
            >
              {
                {
                  all: "All",
                  pending: pendingCount > 0 ? `To approve (${pendingCount})` : "To approve",
                  approved: approvedCount > 0 ? `To run (${approvedCount})` : "To run",
                  sent: "Done",
                }[f]
              }
            </Button>
          ))}
        </div>
      </CardHeader>
      <CardContent>
        {sendBlock && (approvedCount > 0 || proposalBlock) && (
          <p className="mb-3 text-sm text-muted-foreground">
            {proposalBlock ? "This exercise has ended." : sendBlock}
          </p>
        )}
        {slotEffects.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            {statusFilter === "all" ? "None proposed yet." : "None match this filter."}
          </p>
        ) : (
          <ul className="space-y-3">
            {slotEffects.map((fx) => {
              const targetName = fx.targetProxmoxId
                ? (targetNameById.get(fx.targetProxmoxId) ?? fx.targetName ?? null)
                : null
              const facts = [targetName, fx.mitreTactic, fx.mitreTechnique].filter(Boolean)
              return (
                <li
                  key={fx.id}
                  className={cn(
                    "rounded-md border p-3 text-sm",
                    fx.status === "pending"
                      ? statusSurface("warning")
                      : fx.status === "approved"
                        ? statusSurface("info")
                        : "border-border",
                  )}
                >
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div className="space-y-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-medium text-foreground">{fx.label}</span>
                        <EffectStatusBadge effect={fx} />
                        <EffectWaiting effect={fx} />
                      </div>
                      {facts.length > 0 && <p className="text-xs text-muted-foreground">{facts.join(" · ")}</p>}
                      <p className="text-xs text-muted-foreground">
                        Proposed by <strong>{who(fx.chosenBy)}</strong> · {formatActionDateTime(fx.chosenAt)}
                        {fx.decidedBy && fx.decidedAt ? (
                          <>
                            {" "}
                            · {fx.status === "rejected" ? "Rejected" : "Approved"} by{" "}
                            <strong>{who(fx.decidedBy)}</strong> ({formatActionDateTime(fx.decidedAt)})
                          </>
                        ) : null}
                        {fx.sentAt ? (
                          <>
                            {" "}
                            · {effectExecutes(fx) ? "Run" : "Marked done"}{fx.sentBy ? ` by ${who(fx.sentBy)}` : ""} ({formatActionDateTime(fx.sentAt)})
                          </>
                        ) : null}
                      </p>
                    </div>

                    <div className="flex flex-wrap items-center gap-1.5">
                      {canChooseEffect && !fx.catalogId.startsWith("caldera:") && !fx.catalogId.startsWith("delivery:") && (
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          aria-label={`Use again: ${fx.label}`}
                          onClick={() =>
                            reuse({
                              catalogId: fx.catalogId,
                              label: fx.label,
                              mitreTactic: fx.mitreTactic,
                              mitreTechnique: fx.mitreTechnique,
                              objectiveNote: fx.params?.objectiveNote ?? "",
                              targetName: fx.targetName ?? null,
                            })
                          }
                        >
                          Use again
                        </Button>
                      )}
                      {fx.status === "pending" && canApproveEffect && (
                        <>
                          <Button
                            type="button"
                            size="sm"
                            disabled={busy !== null || !!proposalBlock}
                            onClick={() => void onEffectAction(fx.id, "approve")}
                          >
                            <CheckCircle2 /> Approve
                          </Button>
                          <RejectEffect effectId={fx.id} disabled={busy !== null} onEffectAction={onEffectAction} />
                        </>
                      )}
                      {fx.status === "approved" && canSendApprovedEffect && (
                        <Button
                          type="button"
                          size="sm"
                          disabled={busy !== null || !!sendBlock}
                          title={sendBlock ?? undefined}
                          onClick={() => void onEffectAction(fx.id, "send")}
                        >
                          {sendLabel(fx)}
                        </Button>
                      )}
                      <EffectFlowActions effect={fx} />
                      {effectCanStop(fx) && canKillCaldera && (
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          disabled={busy !== null}
                          onClick={() => void onEffectAction(fx.id, "kill")}
                        >
                          Cancel attack
                        </Button>
                      )}
                    </div>
                  </div>
                  <EffectDetails effect={fx} targetName={targetName} catalogItem={catalog.find((c) => c.id === fx.catalogId)} showError />
                </li>
              )
            })}
          </ul>
        )}
      </CardContent>
    </Card>
  )

  const noteParams = objectiveNote.trim() ? { objectiveNote: objectiveNote.trim() } : undefined
  const forAll =
    proposalMode === "catalog" && activeCatalogItem
      ? { catalogId: activeCatalogItem.id, targetProxmoxId: targetVmId !== AUTO_TARGET_VM && resolvedTargetId ? Number(resolvedTargetId) : null, params: noteParams, byHand: true }
      : { catalogId: manualCatalogId(customTitle), label: customTitle.trim(), mitreTactic: customTactic || null, mitreTechnique: customTechnique.trim() || null, targetProxmoxId: resolvedTargetId ? Number(resolvedTargetId) : null, params: noteParams }

  return (
    <div className="space-y-6">
      {slots.length > 1 && !flow && (
        <div className="flex items-center gap-2">
          <Label htmlFor="manual-team">Team</Label>
          <select
            id="manual-team"
            className="h-9 min-w-56 rounded-md border border-input bg-background px-2.5 text-sm"
            value={selectedSlotId}
            onChange={(e) => onSelectSlotId(e.target.value)}
          >
            {slots.map((s) => (
              <option key={s.id} value={s.id}>
                {s.name}
              </option>
            ))}
          </select>
        </div>
      )}

      {canApproveEffect && !formOnly && queue}

      {canChooseEffect && (
        <Card ref={formRef} className={formOnly ? "border-0 shadow-none" : undefined}>
          <CardHeader className={formOnly ? "hidden" : "pb-3"}>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <CardTitle className="text-base font-semibold">Propose an attack</CardTitle>
                <p className="text-xs text-muted-foreground">
                  White cell approves it. Run it with your own tools, then mark it done here.
                </p>
              </div>
              <div className="flex gap-1.5">
                {catalog.length > 0 && (
                  <Button
                    type="button"
                    size="sm"
                    variant={proposalMode === "catalog" ? "secondary" : "ghost"}
                    aria-pressed={proposalMode === "catalog"}
                    title="Graded automatically"
                    onClick={() => setProposalMode("catalog")}
                  >
                    From the scenario
                  </Button>
                )}
                <Button
                  type="button"
                  size="sm"
                  variant={proposalMode === "custom" ? "secondary" : "ghost"}
                  aria-pressed={proposalMode === "custom"}
                  title="White cell grades it by hand"
                  onClick={() => setProposalMode("custom")}
                >
                  Something else
                </Button>
              </div>
            </div>
          </CardHeader>
          <CardContent className={cn("space-y-4", formOnly && "p-0")}>
            {history.length > 0 && (
              <div className="space-y-2">
                <Label htmlFor="manual-reuse">Start from an earlier proposal</Label>
                <select
                  id="manual-reuse"
                  className={SELECT_CLASS}
                  value=""
                  onChange={(e) => {
                    const picked = history[Number(e.target.value)]
                    if (e.target.value && picked) reuse(picked)
                  }}
                >
                  <option value="">Choose one…</option>
                  {history.map((t, index) => (
                    <option key={`${t.usedAt}-${index}`} value={String(index)}>
                      {[t.label, t.mitreTechnique, t.targetName, t.exerciseName].filter(Boolean).join(" · ")}
                    </option>
                  ))}
                </select>
              </div>
            )}
            {proposalMode === "catalog" && activeCatalogItem ? (
              <div className="grid gap-4 md:grid-cols-2">
                <div className="space-y-2">
                  <Label htmlFor="manual-cat-select">Attack</Label>
                  <select
                    id="manual-cat-select"
                    className={SELECT_CLASS}
                    value={activeCatalogItem.id}
                    onChange={(e) => {
                      setCatalogId(e.target.value)
                      setTargetVmId(AUTO_TARGET_VM)
                    }}
                  >
                    {catalog.map((c) => (
                      <option key={c.id} value={c.id}>
                        {c.label}
                        {c.mitreTechnique ? ` (${c.mitreTechnique})` : ""}
                      </option>
                    ))}
                  </select>
                  <p className="text-xs text-muted-foreground">{activeCatalogItem.summary}</p>
                </div>
                <div className="space-y-2">
                  <Label htmlFor="manual-cat-target">Target VM</Label>
                  <select
                    id="manual-cat-target"
                    className={SELECT_CLASS}
                    value={resolvedTargetId}
                    onChange={(e) => setTargetVmId(e.target.value)}
                  >
                    {!activeCatalogItem.targetHost && <option value="">Any VM</option>}
                    {formTargets.map((t) => (
                      <option key={t.proxmoxId} value={String(t.proxmoxId)}>
                        {t.name}
                      </option>
                    ))}
                  </select>
                </div>
              </div>
            ) : (
              <div className="grid gap-4 md:grid-cols-4">
                <div className="space-y-2 md:col-span-2">
                  <Label htmlFor="manual-custom-title">What you plan to do</Label>
                  <Input
                    id="manual-custom-title"
                    value={customTitle}
                    onChange={(e) => setCustomTitle(e.target.value)}
                    placeholder="Kerberoast service accounts from WS01"
                  />
                </div>
                <div className="space-y-2">
                  <Label htmlFor="manual-custom-tactic">MITRE tactic</Label>
                  <select
                    id="manual-custom-tactic"
                    className={SELECT_CLASS}
                    value={customTactic}
                    onChange={(e) => setCustomTactic(e.target.value)}
                  >
                    {MITRE_TACTICS.map((t) => (
                      <option key={t} value={t}>
                        {t}
                      </option>
                    ))}
                  </select>
                </div>
                <div className="space-y-2">
                  <Label htmlFor="manual-custom-tech">MITRE technique</Label>
                  <Input
                    id="manual-custom-tech"
                    value={customTechnique}
                    onChange={(e) => setCustomTechnique(e.target.value)}
                    placeholder="T1558.003"
                  />
                </div>
                <div className="space-y-2 md:col-span-2">
                  <Label htmlFor="manual-custom-target">Target VM</Label>
                  <select
                    id="manual-custom-target"
                    className={SELECT_CLASS}
                    value={resolvedTargetId}
                    onChange={(e) => setTargetVmId(e.target.value)}
                  >
                    <option value="">Any VM</option>
                    {slotTargets.map((t) => (
                      <option key={t.proxmoxId} value={String(t.proxmoxId)}>
                        {t.name}
                      </option>
                    ))}
                  </select>
                </div>
              </div>
            )}

            <div className="space-y-2">
              <Label htmlFor="manual-objective-note">Notes for white cell (optional)</Label>
              <Input
                id="manual-objective-note"
                value={objectiveNote}
                onChange={(e) => setObjectiveNote(e.target.value)}
                placeholder="Scope, what blue should be able to see, how to undo it"
              />
            </div>

            <div className="flex flex-wrap justify-end gap-2">
              <ProposeForAll
                input={forAll}
                disabled={busy !== null || !!proposalBlock || (proposalMode === "custom" && !customTitle.trim())}
                onDone={() => {
                  setCustomTitle("")
                  setCustomTechnique("")
                  setObjectiveNote("")
                }}
              />
              <Button
                type="button"
                disabled={busy !== null || !!proposalBlock || (proposalMode === "custom" && !customTitle.trim())}
                title={proposalBlock ?? undefined}
                onClick={() => void handleSubmit()}
              >
                Ask for approval
              </Button>
            </div>
          </CardContent>
        </Card>
      )}

      {!canApproveEffect && !formOnly && queue}
    </div>
  )
}
