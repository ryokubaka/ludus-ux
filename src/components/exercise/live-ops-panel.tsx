"use client"

import { useEffect, useMemo, useState, type ReactNode } from "react"
import Link from "next/link"
import { useExerciseFlow, useOffsetText } from "@/components/exercise/flow-context"
import { TeamHold } from "@/components/exercise/flow-controls"
import { useMemberName } from "@/components/exercise/member-names"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import { Button } from "@/components/ui/button"
import { Badge } from "@/components/ui/badge"
import { SlotStatusBadge } from "@/components/exercise/exercise-status"
import { statusBadge, statusSurface, statusText } from "@/lib/ui/status-colors"
import { cn } from "@/lib/core/utils"
import { formatActionDateTime, formatDurationShort } from "@/lib/exercise/format-time"
import { ACK_TARGET_MS, runOfShow, teamBoard } from "@/lib/exercise/live-ops"
import type {
  ExerciseEffect,
  ExerciseInject,
  ExerciseSlot,
  ExerciseStatus,
  SlotScoreSummary,
} from "@/lib/exercise/types"

export interface LiveOpsPanelProps {
  slots: Array<Pick<ExerciseSlot, "id" | "name" | "status" | "deployQueuedAt" | "heldAt" | "holdReason">>
  scoreboard: readonly SlotScoreSummary[]
  effects: readonly Pick<ExerciseEffect, "slotId" | "status">[]
  injects: readonly ExerciseInject[]
  elapsedClockMs: number
  exerciseStatus: ExerciseStatus
  canSend: boolean
  busy: string | null
  onSend: (injectId: string) => void
  onOpenTeam?: (slotId: string, tab: "vms" | "effects" | "injects") => void
  gradingHref?: (slotId: string) => string
  children?: ReactNode
}

const minutesText = (minutes: number) =>
  minutes < 60 ? `${minutes}m` : `${Math.floor(minutes / 60)}h ${minutes % 60}m`

const LINK = "text-left underline-offset-2 hover:underline"

export function scoreText(score: Pick<SlotScoreSummary, "currentScore" | "startingScore" | "scoringModel">): string {
  return score.scoringModel === "objectives" ? `${score.currentScore}%` : `${score.currentScore} / ${score.startingScore}`
}

/** The running exercise on one screen, for the people facilitating it. */
export function LiveOpsPanel({
  slots,
  scoreboard,
  effects,
  injects,
  elapsedClockMs,
  exerciseStatus,
  canSend,
  busy,
  onSend,
  onOpenTeam,
  gradingHref,
  children,
}: LiveOpsPanelProps) {
  const flow = useExerciseFlow()
  const clockText = useOffsetText()
  const who = useMemberName()
  const canHold = !!flow && canSend && (exerciseStatus === "running" || exerciseStatus === "paused")
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 5_000)
    return () => clearInterval(timer)
  }, [])

  const teams = useMemo(() => teamBoard(scoreboard, effects, now), [scoreboard, effects, now])
  const rows = useMemo(
    () => runOfShow(injects, elapsedClockMs, exerciseStatus),
    [injects, elapsedClockMs, exerciseStatus],
  )
  const slotById = useMemo(() => new Map(slots.map((s) => [s.id, s])), [slots])
  const overdue = rows.filter((row) => row.state === "overdue").length
  const next = rows.find((row) => row.state === "upcoming")

  return (
    <div className="space-y-6">
      <Card>
        <CardHeader className="pb-3">
          <CardTitle className="text-base font-semibold">Teams</CardTitle>
        </CardHeader>
        <CardContent className="overflow-x-auto">
          {teams.length === 0 ? (
            <p className="text-sm text-muted-foreground">No blue teams yet.</p>
          ) : (
            <table className="w-full text-left text-sm" aria-label="Team status">
              <thead className="text-xs text-muted-foreground">
                <tr className="border-b border-border">
                  <th className="py-2 pr-4 font-medium">Team</th>
                  <th className="py-2 pr-4 font-medium">Score</th>
                  <th className="py-2 pr-4 font-medium">Attacks</th>
                  <th className="py-2 pr-4 font-medium">Unread</th>
                  <th className="py-2 font-medium">Time to acknowledge</th>
                  {canHold && <th className="py-2"><span className="sr-only">Hold</span></th>}
                </tr>
              </thead>
              <tbody>
                {teams.map(({ score, proposalsWaiting, readyToRun, unreadForMs }) => {
                  const slot = slotById.get(score.slotId)
                  const late = unreadForMs != null && unreadForMs >= ACK_TARGET_MS
                  const attacks = [
                    proposalsWaiting && `${proposalsWaiting} to approve`,
                    readyToRun && `${readyToRun} to run`,
                    score.effectsInEffect && `${score.effectsInEffect} in effect`,
                    score.effectsAwaiting && `${score.effectsAwaiting} not seen yet`,
                    score.effectsBlocked && `${score.effectsBlocked} blocked`,
                    score.checkErrors && `${score.checkErrors} check ${score.checkErrors === 1 ? "error" : "errors"}`,
                  ].filter(Boolean)
                  return (
                    <tr key={score.slotId} className="border-b border-border align-top last:border-0">
                      <td className="py-2 pr-4">
                        <div className="flex flex-wrap items-center gap-2">
                          {onOpenTeam ? (
                            <button type="button" className={cn(LINK, "font-medium")} title="Show VMs" onClick={() => onOpenTeam(score.slotId, "vms")}>
                              {score.slotName}
                            </button>
                          ) : (
                            <span className="font-medium">{score.slotName}</span>
                          )}
                          {slot?.heldAt ? <Badge className={statusBadge("warning")} title={slot.holdReason ?? undefined}>On hold</Badge> : null}
                          {slot && slot.status !== "ready" && <SlotStatusBadge status={slot.status} queued={!!slot.deployQueuedAt} />}
                        </div>
                      </td>
                      <td className="py-2 pr-4 tabular-nums">
                        {gradingHref ? <Link className={LINK} href={gradingHref(score.slotId)}>{scoreText(score)}</Link> : scoreText(score)}
                      </td>
                      <td className="py-2 pr-4">
                        {attacks.length && onOpenTeam ? (
                          <button type="button" className={LINK} onClick={() => onOpenTeam(score.slotId, "effects")}>{attacks.join(", ")}</button>
                        ) : attacks.length ? attacks.join(", ") : "None"}
                      </td>
                      <td className={cn("py-2 pr-4", late && statusText("warning"))}>
                        {unreadForMs == null ? (
                          "None"
                        ) : onOpenTeam ? (
                          <button type="button" className={LINK} onClick={() => onOpenTeam(score.slotId, "injects")}>
                            {`${score.notificationsPending}, oldest ${formatDurationShort(unreadForMs)}`}
                          </button>
                        ) : (
                          `${score.notificationsPending}, oldest ${formatDurationShort(unreadForMs)}`
                        )}
                      </td>
                      <td className="py-2">
                        {score.meanTimeToAckMs == null
                          ? "—"
                          : `${formatDurationShort(score.meanTimeToAckMs)} average of ${score.notificationsAcknowledged}`}
                      </td>
                      {canHold && (
                        <td className="py-1 pl-2 text-right">
                          {slot && <div className="flex justify-end text-left"><TeamHold exerciseId={flow.exercise.id} slot={slot} refresh={flow.refresh} /></div>}
                        </td>
                      )}
                    </tr>
                  )
                })}
              </tbody>
            </table>
          )}
        </CardContent>
      </Card>

      {children}

      <Card>
        <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2 space-y-0 pb-3">
          <CardTitle className="text-base font-semibold">Run of show</CardTitle>
          <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
            {overdue > 0 && <Badge className={statusBadge("warning")}>{overdue} overdue</Badge>}
            {next?.minutes != null && <span>Next in {minutesText(next.minutes)}</span>}
          </div>
        </CardHeader>
        <CardContent>
          {rows.length === 0 ? (
            <p className="text-sm text-muted-foreground">No notifications are planned or sent.</p>
          ) : (
            <ol className="max-h-[28rem] space-y-1.5 overflow-y-auto" aria-label="Run of show">
              {rows.map(({ inject, state, minutes }) => (
                <li
                  key={inject.id}
                  className={cn(
                    "flex flex-wrap items-center justify-between gap-2 rounded-md border px-3 py-2 text-sm",
                    state === "overdue" ? statusSurface("warning") : "border-border",
                  )}
                >
                  <div className="flex min-w-0 flex-wrap items-baseline gap-x-3 gap-y-1">
                    <span className={cn("shrink-0 font-mono text-xs text-muted-foreground", flow?.dayMinutes ? "w-28" : "w-14")}>
                      {inject.offsetMinutes == null ? "Ad hoc" : clockText(inject.offsetMinutes)}
                    </span>
                    <span className={cn("font-medium", state === "sent" && "text-muted-foreground")}>
                      {inject.title}
                    </span>
                    {inject.slotId && (
                      <span className="text-xs text-muted-foreground">{slotById.get(inject.slotId)?.name}</span>
                    )}
                  </div>
                  <div className="flex items-center gap-2 text-xs text-muted-foreground">
                    {state === "overdue" && <span className={statusText("warning")}>{minutesText(minutes!)} late</span>}
                    {state === "upcoming" && <span>in {minutesText(minutes!)}</span>}
                    {state === "sent" && (
                      <span>
                        Sent {inject.deliveredAt != null && formatActionDateTime(inject.deliveredAt)}
                        {inject.acks
                          ? inject.acks.length > 0 ? ` · read by ${inject.acks.length} of ${slots.length} teams` : ""
                          : inject.acknowledgedBy ? ` · acknowledged by ${who(inject.acknowledgedBy)}` : ""}
                      </span>
                    )}
                    {state === "overdue" && canSend && (
                      <Button type="button" size="sm" disabled={busy !== null} onClick={() => onSend(inject.id)}>
                        Send now
                      </Button>
                    )}
                  </div>
                </li>
              ))}
            </ol>
          )}
        </CardContent>
      </Card>
    </div>
  )
}
