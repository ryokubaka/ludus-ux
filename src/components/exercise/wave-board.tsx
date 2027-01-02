"use client"

import { useMemo, useState } from "react"
import { ScheduleForm, suggestedRunMinute } from "@/components/exercise/effect-flow-actions"
import { bulkProblems, useExerciseAction } from "@/components/exercise/exercise-client"
import { useExerciseFlow, useOffsetText, type ExerciseFlow } from "@/components/exercise/flow-context"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import { ConfirmBar } from "@/components/ui/confirm-bar"
import { useConfirm } from "@/hooks/use-confirm"
import { cn } from "@/lib/core/utils"
import { catalogItemUsesCaldera, type BulkOutcome } from "@/lib/exercise/flow-types"
import { effectExecutes, effectSendBlock, type ExerciseEffect, type ExerciseGrade } from "@/lib/exercise/types"
import { statusBadge, type StatusKind } from "@/lib/ui/status-colors"

type Results = { results: BulkOutcome[] }
const count = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`
const LIVE = new Set(["pending", "approved", "sending", "sent"])

type Row = { key: string; label: string; catalogId: string; offset: number | null; cells: Map<string, ExerciseEffect> }

/** One row per scenario effect, plus one per wave of other effects. */
export function waveRows(flow: Pick<ExerciseFlow, "catalog">, effects: readonly ExerciseEffect[]): Row[] {
  const rows = new Map<string, Row>()
  for (const item of flow.catalog) rows.set(item.id, { key: item.id, label: item.label, catalogId: item.id, offset: item.offsetMinutes ?? null, cells: new Map() })
  const oldestFirst = [...effects].sort((a, b) => a.chosenAt - b.chosenAt)
  for (const fx of oldestFirst) {
    if (!fx.slotId) continue
    const key = rows.has(fx.catalogId) ? fx.catalogId : fx.waveId
    if (!key) continue
    const row = rows.get(key) ?? { key, label: fx.label, catalogId: fx.catalogId, offset: null, cells: new Map() }
    rows.set(key, row)
    const held = row.cells.get(fx.slotId)
    if (!held || LIVE.has(fx.status) || !LIVE.has(held.status)) row.cells.set(fx.slotId, fx)
  }
  return [...rows.values()].sort((a, b) => (a.offset ?? Infinity) - (b.offset ?? Infinity))
}

function cellState(fx: ExerciseEffect, grade: ExerciseGrade | undefined, at: (m: number) => string): { label: string; tone: StatusKind } {
  switch (fx.status) {
    case "pending":
      return { label: "To approve", tone: "warning" }
    case "approved":
      return fx.scheduledAtMs != null ? { label: at(fx.scheduledAtMs / 60_000), tone: "info" } : { label: fx.errorMessage ? "Did not run" : "Approved", tone: fx.errorMessage ? "error" : "info" }
    case "sending":
      return { label: "Sending", tone: "info" }
    case "sent":
      if (!grade) return { label: effectExecutes(fx) ? "Ran" : "Done", tone: "success" }
      if (grade.status === "awaiting") return { label: "Not seen yet", tone: "neutral" }
      if (grade.status === "in_effect") return { label: "In effect", tone: "error" }
      if (grade.status === "blocked") return { label: fx.prevented || grade.firstInEffectAt == null ? "Prevented" : "Blocked", tone: "success" }
      return { label: "Unknown", tone: "neutral" }
    case "failed":
      return { label: "Failed", tone: "error" }
    case "rejected":
      return { label: "Rejected", tone: "neutral" }
    case "killed":
      return { label: "Stopped", tone: "neutral" }
    case "withdrawn":
      return { label: "Withdrawn", tone: "neutral" }
    case "voided":
      return { label: "Voided", tone: "neutral" }
    default: {
      const never: never = fx.status
      return never
    }
  }
}

export function WaveBoard(props: { effects: readonly ExerciseEffect[]; grades: readonly ExerciseGrade[]; onOpenTeam: (slotId: string) => void }) {
  const flow = useExerciseFlow()
  return flow ? <Board flow={flow} {...props} /> : null
}

function Board({ flow, effects, grades, onOpenTeam }: { flow: ExerciseFlow; effects: readonly ExerciseEffect[]; grades: readonly ExerciseGrade[]; onOpenTeam: (slotId: string) => void }) {
  const { busy, run } = useExerciseAction(flow.exercise.id, flow.refresh)
  const { pendingAction, confirm, cancelConfirm, commitConfirm } = useConfirm()
  const at = useOffsetText()
  const [scheduling, setScheduling] = useState<string | null>(null)
  const [onlyActive, setOnlyActive] = useState(false)
  const rows = useMemo(() => waveRows(flow, effects), [flow, effects])
  const gradeOf = useMemo(() => new Map(grades.map((g) => [g.effectId, g])), [grades])
  const teamName = (id: string | null) => flow.slots.find((s) => s.id === id)?.name ?? "Team"
  const effectName = (id: string) => {
    const fx = effects.find((e) => e.id === id)
    return fx ? `${teamName(fx.slotId)} (${fx.label})` : id
  }
  const ended = flow.exercise.status === "ended"
  const sendBlock = effectSendBlock(flow.exercise)

  const summary = (verb: string, nameOf: (id: string) => string) => ({ results }: Results) => {
    const ok = results.filter((r) => r.ok).length
    return ok === results.length ? { title: `${verb} ${ok}` } : { title: `${verb} ${ok} of ${results.length}`, problem: bulkProblems(results, nameOf) }
  }
  const bulk = (action: string, list: ExerciseEffect[], verb: string, extra: Record<string, unknown> = {}) =>
    run<Results>("effects/bulk", { action, effectIds: list.map((fx) => fx.id), ...extra }, summary(verb, effectName))
  const propose = (row: Row, slotIds: string[]) =>
    run<Results>("effects/bulk", { action: "propose", catalogId: row.catalogId, slotIds }, summary("Proposed for", teamName))

  const allPending = effects.filter((fx) => fx.status === "pending")
  const shown = onlyActive ? rows.filter((r) => r.cells.size > 0) : rows

  return (
    <Card>
      <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2 space-y-0">
        <div>
          <CardTitle className="text-base font-semibold">All teams</CardTitle>
          <p className="text-xs text-muted-foreground">
            Propose, approve, and run one attack across every team. Each team gets the host the scenario suggests.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button type="button" size="sm" variant={onlyActive ? "secondary" : "ghost"} aria-pressed={onlyActive} onClick={() => setOnlyActive(!onlyActive)}>
            Only proposed
          </Button>
          {flow.canApprove && allPending.length > 0 && !ended && (
            <Button type="button" size="sm" disabled={busy} onClick={() => confirm(`Approve ${count(allPending.length, "attack")}? Check their targets and commands in the list first.`, () => void bulk("approve", allPending, "Approved"), "all")}>
              Approve all {allPending.length}
            </Button>
          )}
        </div>
      </CardHeader>
      <CardContent className="space-y-3">
        <ConfirmBar pending={pendingAction} scope="all" onConfirm={commitConfirm} onCancel={cancelConfirm} />
        {sendBlock && effects.some((fx) => fx.status === "approved") && <p className="text-sm text-muted-foreground">{sendBlock}</p>}
        {shown.length === 0 ? (
          <p className="text-sm text-muted-foreground">Nothing proposed yet.</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-sm" aria-label="Attacks by team">
              <thead className="text-xs text-muted-foreground">
                <tr className="border-b border-border">
                  <th className="py-2 pr-4 font-medium">Attack</th>
                  {flow.slots.map((s) => (
                    <th key={s.id} className="px-2 py-2 font-medium">
                      <button type="button" className="hover:underline" onClick={() => onOpenTeam(s.id)}>
                        {s.name}
                      </button>
                      {s.heldAt ? <span className="ml-1">(on hold)</span> : null}
                    </th>
                  ))}
                  <th className="py-2 pl-4 text-right font-medium">Actions</th>
                </tr>
              </thead>
              <tbody>
                {shown.map((row) => {
                  const item = flow.catalog.find((c) => c.id === row.catalogId)
                  const cells = [...row.cells.values()]
                  const pending = cells.filter((fx) => fx.status === "pending")
                  const approved = cells.filter((fx) => fx.status === "approved")
                  const open = flow.slots.filter((s) => !LIVE.has(row.cells.get(s.id)?.status ?? "")).map((s) => s.id)
                  const byHand = approved.every((fx) => !effectExecutes(fx))
                  const due = row.offset != null && flow.exercise.status === "running" && row.offset * 60_000 <= flow.nowMs() && open.length > 0
                  return (
                    <tr key={row.key} className="border-b border-border align-middle last:border-0">
                      <td className="min-w-56 py-2 pr-4">
                        <div className="font-medium">{row.label}</div>
                        <div className="text-xs text-muted-foreground">
                          {[row.offset != null ? `${due ? "Due" : "Planned"} ${at(row.offset)}` : null, item ? (catalogItemUsesCaldera(item, flow.exercise.redOpsMode) ? "Caldera" : "By hand") : null].filter(Boolean).join(" · ")}
                        </div>
                        {item?.summary && item.summary !== item.label && (
                          <details className="mt-1 max-w-md text-xs text-muted-foreground">
                            <summary className="cursor-pointer">Details</summary>
                            <p className="mt-1 whitespace-pre-wrap">{item.summary}</p>
                          </details>
                        )}
                        <ConfirmBar className="mt-2" pending={pendingAction} scope={row.key} onConfirm={commitConfirm} onCancel={cancelConfirm} />
                        {scheduling === row.key && (
                          <div className="mt-2">
                            <ScheduleForm
                              initial={suggestedRunMinute(flow, row.catalogId)}
                              dayMinutes={flow.dayMinutes}
                              busy={busy}
                              byHand={byHand}
                              onSubmit={async (atMs) => {
                                if (await bulk("schedule", approved, "Scheduled", { atMs })) setScheduling(null)
                              }}
                              onClear={approved.some((fx) => fx.scheduledAtMs != null) ? async () => {
                                if (await bulk("schedule", approved, "Unscheduled", { atMs: null })) setScheduling(null)
                              } : undefined}
                              onCancel={() => setScheduling(null)}
                            />
                          </div>
                        )}
                      </td>
                      {flow.slots.map((s) => {
                        const fx = row.cells.get(s.id)
                        const state = fx ? cellState(fx, gradeOf.get(fx.id), at) : null
                        return (
                          <td key={s.id} className="px-2 py-2">
                            {fx && state ? (
                              <button type="button" title={fx.errorMessage ?? `Open ${s.name}`} onClick={() => onOpenTeam(s.id)}>
                                <Badge className={cn("whitespace-nowrap", statusBadge(state.tone))}>{state.label}</Badge>
                              </button>
                            ) : item && flow.canChoose && !ended ? (
                              <button type="button" disabled={busy} aria-label={`Propose ${row.label} for ${s.name}`} className="rounded px-2 text-muted-foreground hover:bg-accent" onClick={() => void propose(row, [s.id])}>
                                +
                              </button>
                            ) : (
                              <span className="px-2 text-muted-foreground">—</span>
                            )}
                          </td>
                        )
                      })}
                      <td className="py-2 pl-4">
                        <div className="flex flex-wrap justify-end gap-1.5">
                          {item && flow.canChoose && !ended && open.length > 0 && (
                            <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => void propose(row, open)}>
                              {open.length === flow.slots.length ? "Propose for all" : `Propose for ${open.length} more`}
                            </Button>
                          )}
                          {flow.canApprove && !ended && pending.length > 0 && (
                            <Button type="button" size="sm" disabled={busy} onClick={() => void bulk("approve", pending, "Approved")}>
                              Approve {pending.length}
                            </Button>
                          )}
                          {flow.canSend && !ended && approved.length > 0 && (
                            <>
                              <Button
                                type="button"
                                size="sm"
                                disabled={busy || !!sendBlock}
                                title={sendBlock ?? undefined}
                                onClick={() => confirm(`${byHand ? "Mark" : "Run"} "${row.label}"${byHand ? " done" : ""} for ${count(approved.length, "team")}?`, () => void bulk("send", approved, byHand ? "Marked done" : "Started"), row.key)}
                              >
                                {byHand ? "Mark done" : "Run"} {approved.length}
                              </Button>
                              <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => setScheduling(row.key)}>
                                Schedule
                              </Button>
                            </>
                          )}
                        </div>
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
        )}
      </CardContent>
    </Card>
  )
}

/** Ask for approval on every team, using the same host name in each. */
export function ProposeForAll({ input, disabled, onDone }: { input: Record<string, unknown>; disabled?: boolean; onDone?: () => void }) {
  const flow = useExerciseFlow()
  return flow && flow.slots.length > 1 ? <ForAll flow={flow} input={input} disabled={disabled} onDone={onDone} /> : null
}

function ForAll({ flow, input, disabled, onDone }: { flow: ExerciseFlow; input: Record<string, unknown>; disabled?: boolean; onDone?: () => void }) {
  const { busy, run } = useExerciseAction(flow.exercise.id, flow.refresh)
  return (
    <Button
      type="button"
      variant="outline"
      disabled={disabled || busy}
      title="Each team gets the host with the same name."
      onClick={async () => {
        await run<Results>("effects/bulk", { ...input, action: "propose" }, ({ results }) => {
          const ok = results.filter((r) => r.ok).length
          if (ok > 0) onDone?.()
          const title = `Proposed for ${ok} of ${count(results.length, "team")}`
          return ok === results.length ? { title } : { title, problem: bulkProblems(results, (id) => flow.slots.find((s) => s.id === id)?.name ?? id) }
        })
      }}
    >
      Ask for all teams
    </Button>
  )
}
