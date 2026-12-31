"use client"

import { useMemo, useState } from "react"
import Link from "next/link"
import { CheckCircle2, ClipboardCheck, ShieldAlert, XCircle } from "lucide-react"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import { Button } from "@/components/ui/button"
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

export interface ManualRedOpsPanelProps {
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
  cell: ExerciseCell | "admin"
  canChooseEffect: boolean
  canApproveEffect: boolean
  canSendApprovedEffect: boolean
  canKillCaldera: boolean
  canSeeGrading: boolean
  busy: string | null
  onProposeEffect: (input: {
    slotId: string | null
    catalogId: string
    label?: string
    mitreTactic?: string | null
    mitreTechnique?: string | null
    targetProxmoxId: number | null
    params?: Record<string, string>
  }) => Promise<void>
  onEffectAction: (effectId: string, action: "approve" | "reject" | "send" | "kill") => Promise<void>
}

export function ManualRedOpsPanel({
  slots,
  selectedSlotId,
  onSelectSlotId,
  catalog,
  effectTargets,
  effects,
  canChooseEffect,
  canApproveEffect,
  canSendApprovedEffect,
  canKillCaldera,
  canSeeGrading,
  busy,
  onProposeEffect,
  onEffectAction,
}: ManualRedOpsPanelProps) {
  const [proposalMode, setProposalMode] = useState<"custom" | "catalog">(
    catalog.length > 0 ? "catalog" : "custom",
  )
  const [catalogId, setCatalogId] = useState<string>(catalog[0]?.id ?? "")
  const [customTitle, setCustomTitle] = useState("")
  const [customTactic, setCustomTactic] = useState<string>("Execution")
  const [customTechnique, setCustomTechnique] = useState("")
  const [objectiveNote, setObjectiveNote] = useState("")
  const [targetVmId, setTargetVmId] = useState<string>("")
  const [statusFilter, setStatusFilter] = useState<"all" | "pending" | "approved" | "sent">("all")

  const slotTargets = useMemo(
    () => (selectedSlotId ? effectTargets.filter((t) => t.slotId === selectedSlotId) : effectTargets),
    [effectTargets, selectedSlotId],
  )
  const activeCatalogItem = useMemo(
    () => catalog.find((c) => c.id === catalogId) ?? catalog[0] ?? null,
    [catalog, catalogId],
  )
  const resolvedTargetId = useMemo(() => {
    if (targetVmId && slotTargets.some((t) => String(t.proxmoxId) === targetVmId)) return targetVmId
    const suggested = pickDefaultTargetVmId(activeCatalogItem, slotTargets)
    return suggested ? String(suggested) : ""
  }, [targetVmId, slotTargets, activeCatalogItem])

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

  async function handleSubmit() {
    if (proposalMode === "catalog" && activeCatalogItem) {
      await onProposeEffect({
        slotId: selectedSlotId || null,
        catalogId: activeCatalogItem.id,
        targetProxmoxId: resolvedTargetId ? Number(resolvedTargetId) : null,
        params: objectiveNote.trim() ? { objectiveNote: objectiveNote.trim() } : undefined,
      })
      setObjectiveNote("")
      return
    }
    if (!customTitle.trim()) return
    const slug = customTitle
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-|-$/g, "")
      .slice(0, 40)
    await onProposeEffect({
      slotId: selectedSlotId || null,
      catalogId: `manual:${slug || "objective"}`,
      label: customTitle.trim(),
      mitreTactic: customTactic || null,
      mitreTechnique: customTechnique.trim() || null,
      targetProxmoxId: resolvedTargetId ? Number(resolvedTargetId) : null,
      params: objectiveNote.trim() ? { objectiveNote: objectiveNote.trim() } : undefined,
    })
    setCustomTitle("")
    setCustomTechnique("")
    setObjectiveNote("")
  }

  return (
    <div className="space-y-6">
      <Card>
        <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2 space-y-0">
          <div>
            <CardTitle className="flex items-center gap-2 text-base font-semibold">
              <ClipboardCheck className="h-4 w-4 text-muted-foreground" />
              Human-Led Red Operations &amp; White Cell Deconfliction
            </CardTitle>
            <p className="mt-1 text-xs text-muted-foreground">
              No Control Zone or Caldera server is required. Red Cell operators run their own range tools independently while logging planned objectives here for White Cell approval, timestamped execution tracking, out-of-band QEMU verification checks, and After-Action Reports.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {slots.length > 0 && (
              <select
                aria-label="Target blue team slot"
                className="h-9 rounded-md border border-input bg-background px-2.5 text-sm"
                value={selectedSlotId}
                onChange={(e) => onSelectSlotId(e.target.value)}
              >
                {slots.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.name} ({s.rangeId})
                  </option>
                ))}
              </select>
            )}
            {canSeeGrading && (
              <Button asChild size="sm" variant="outline">
                <Link href="/exercise/grading">Open Grading &amp; AAR</Link>
              </Button>
            )}
          </div>
        </CardHeader>
      </Card>

      {canChooseEffect && (
        <Card>
          <CardHeader className="pb-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <CardTitle className="text-base font-semibold">Propose Red Objective for White Cell Approval</CardTitle>
              <div className="flex gap-1.5">
                <Button
                  type="button"
                  size="sm"
                  variant={proposalMode === "catalog" ? "default" : "outline"}
                  disabled={catalog.length === 0}
                  onClick={() => setProposalMode("catalog")}
                >
                  Scenario Objective (with auto-check)
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant={proposalMode === "custom" ? "default" : "outline"}
                  onClick={() => setProposalMode("custom")}
                >
                  Custom Objective
                </Button>
              </div>
            </div>
          </CardHeader>
          <CardContent className="space-y-4">
            {proposalMode === "catalog" && activeCatalogItem ? (
              <div className="grid gap-4 md:grid-cols-2">
                <div className="space-y-2">
                  <Label htmlFor="manual-cat-select">Scenario objective</Label>
                  <select
                    id="manual-cat-select"
                    className={SELECT_CLASS}
                    value={activeCatalogItem.id}
                    onChange={(e) => setCatalogId(e.target.value)}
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
                  <Label htmlFor="manual-cat-target">Target Blue VM</Label>
                  <select
                    id="manual-cat-target"
                    className={SELECT_CLASS}
                    value={resolvedTargetId}
                    onChange={(e) => setTargetVmId(e.target.value)}
                  >
                    <option value="">Slot-wide / unspecified</option>
                    {slotTargets.map((t) => (
                      <option key={t.proxmoxId} value={String(t.proxmoxId)}>
                        {t.name} ({t.zone.toUpperCase()})
                      </option>
                    ))}
                  </select>
                </div>
              </div>
            ) : (
              <div className="grid gap-4 md:grid-cols-4">
                <div className="space-y-2 md:col-span-2">
                  <Label htmlFor="manual-custom-title">Planned objective / activity</Label>
                  <Input
                    id="manual-custom-title"
                    value={customTitle}
                    onChange={(e) => setCustomTitle(e.target.value)}
                    placeholder="e.g. Kerberoasting service accounts from WS01"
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
                    placeholder="e.g. T1558.003"
                  />
                </div>
                <div className="space-y-2 md:col-span-2">
                  <Label htmlFor="manual-custom-target">Target Blue VM</Label>
                  <select
                    id="manual-custom-target"
                    className={SELECT_CLASS}
                    value={resolvedTargetId}
                    onChange={(e) => setTargetVmId(e.target.value)}
                  >
                    <option value="">Slot-wide / unspecified</option>
                    {slotTargets.map((t) => (
                      <option key={t.proxmoxId} value={String(t.proxmoxId)}>
                        {t.name} ({t.zone.toUpperCase()})
                      </option>
                    ))}
                  </select>
                </div>
              </div>
            )}

            <div className="space-y-2">
              <Label htmlFor="manual-objective-note">Deconfliction notes / expected observable artifacts</Label>
              <Input
                id="manual-objective-note"
                value={objectiveNote}
                onChange={(e) => setObjectiveNote(e.target.value)}
                placeholder="Scope notes, expected Sysmon/Zeek telemetry, or rollback criteria for White Cell review"
              />
            </div>

            <div className="flex justify-end">
              <Button
                type="button"
                disabled={busy !== null || (proposalMode === "custom" && !customTitle.trim())}
                onClick={() => void handleSubmit()}
              >
                Submit for White Cell Approval
              </Button>
            </div>
          </CardContent>
        </Card>
      )}

      <Card>
        <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2 space-y-0">
          <div className="flex flex-wrap items-center gap-2">
            <CardTitle className="text-base font-semibold">Deconfliction &amp; Execution Log</CardTitle>
            {pendingCount > 0 && (
              <Badge className={statusBadge("warning")}>{pendingCount} awaiting White approval</Badge>
            )}
            {approvedCount > 0 && (
              <Badge className={statusBadge("info")}>{approvedCount} approved · ready to log</Badge>
            )}
          </div>
          <div className="flex flex-wrap gap-1.5">
            {(["all", "pending", "approved", "sent"] as const).map((f) => (
              <Button
                key={f}
                type="button"
                size="sm"
                variant={statusFilter === f ? "default" : "outline"}
                onClick={() => setStatusFilter(f)}
              >
                {f === "all" ? "All" : f === "pending" ? "Pending" : f === "approved" ? "Approved" : "Executed"}
              </Button>
            ))}
          </div>
        </CardHeader>
        <CardContent>
          {slotEffects.length === 0 ? (
            <p className="text-sm text-muted-foreground">No exercise objectives logged for this filter yet.</p>
          ) : (
            <ul className="space-y-3">
              {slotEffects.map((fx) => {
                const targetName = fx.targetProxmoxId ? targetNameById.get(fx.targetProxmoxId) : null
                const note = fx.params?.objectiveNote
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
                          <Badge
                            className={statusBadge(
                              fx.status === "sent"
                                ? "success"
                                : fx.status === "approved"
                                  ? "info"
                                  : fx.status === "pending"
                                    ? "warning"
                                    : fx.status === "rejected" || fx.status === "failed"
                                      ? "error"
                                      : "neutral",
                            )}
                          >
                            {fx.status === "pending"
                              ? "Pending White approval"
                              : fx.status === "approved"
                                ? "Approved — ready to execute"
                                : fx.status === "sent"
                                  ? "Executed & logged"
                                  : fx.status === "killed"
                                    ? "Ended"
                                    : fx.status}
                          </Badge>
                          {fx.mitreTactic && <Badge variant="outline">{fx.mitreTactic}</Badge>}
                          {fx.mitreTechnique && (
                            <Badge variant="outline" className="font-mono">
                              {fx.mitreTechnique}
                            </Badge>
                          )}
                          {targetName && (
                            <Badge variant="secondary" className="font-mono">
                              {targetName}
                            </Badge>
                          )}
                          {fx.checkSpec && <Badge variant="outline">Auto QEMU check</Badge>}
                        </div>
                        {note && <p className="text-xs text-muted-foreground">{note}</p>}
                        <p className="text-xs text-muted-foreground">
                          Proposed by <strong>{fx.chosenBy}</strong> · {formatActionDateTime(fx.chosenAt)}
                          {fx.decidedBy && fx.decidedAt ? (
                            <>
                              {" "}
                              · {fx.status === "rejected" ? "Rejected" : "Approved"} by{" "}
                              <strong>{fx.decidedBy}</strong> ({formatActionDateTime(fx.decidedAt)})
                            </>
                          ) : null}
                          {fx.sentAt ? (
                            <>
                              {" "}
                              · Logged executed{fx.sentBy ? ` by ${fx.sentBy}` : ""} ({formatActionDateTime(fx.sentAt)})
                            </>
                          ) : null}
                        </p>
                      </div>

                      <div className="flex flex-wrap items-center gap-1.5">
                        {fx.status === "pending" && canApproveEffect && (
                          <>
                            <Button
                              type="button"
                              size="sm"
                              disabled={busy !== null}
                              onClick={() => void onEffectAction(fx.id, "approve")}
                            >
                              <CheckCircle2 className="mr-1 h-3.5 w-3.5" />
                              Approve
                            </Button>
                            <Button
                              type="button"
                              size="sm"
                              variant="outline"
                              disabled={busy !== null}
                              onClick={() => void onEffectAction(fx.id, "reject")}
                            >
                              <XCircle className="mr-1 h-3.5 w-3.5" />
                              Reject
                            </Button>
                          </>
                        )}
                        {fx.status === "approved" && canSendApprovedEffect && (
                          <Button
                            type="button"
                            size="sm"
                            disabled={busy !== null}
                            onClick={() => void onEffectAction(fx.id, "send")}
                          >
                            Log Executed
                          </Button>
                        )}
                        {fx.status === "sent" && canKillCaldera && (
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            disabled={busy !== null}
                            onClick={() => void onEffectAction(fx.id, "kill")}
                          >
                            <ShieldAlert className="mr-1 h-3.5 w-3.5" />
                            Mark Ended
                          </Button>
                        )}
                      </div>
                    </div>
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
