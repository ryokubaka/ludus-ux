"use client"

import { useEffect, useMemo, useState, type ReactNode } from "react"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Badge } from "@/components/ui/badge"
import { statusBadge, statusSurface } from "@/lib/ui/status-colors"
import { cn } from "@/lib/core/utils"
import { formatActionDateTime, formatDurationShort } from "@/lib/exercise/format-time"
import { canAcknowledgeInject } from "@/lib/exercise/access"
import { ClockInput } from "@/components/exercise/exercise-clock"
import { useExerciseFlow, useOffsetText } from "@/components/exercise/flow-context"
import { isQueuedNotificationDue } from "@/lib/exercise/clock-format"
import { useMemberName } from "@/components/exercise/member-names"
import { isInjectAcknowledged } from "@/lib/exercise/types"
import type {
  ExerciseCell,
  ExerciseInject,
  ExerciseInjectAudience,
  ExerciseSlot,
  ExerciseStatus,
} from "@/lib/exercise/types"
import { SELECT_CLASS } from "@/components/exercise/select-class"

export interface NotificationTemplateOption {
  id: string
  label: string
  title: string
  audience: ExerciseInjectAudience
  body: string
}

export interface NotificationsQueuePanelProps {
  injects: ExerciseInject[]
  slots: Array<Pick<ExerciseSlot, "id" | "name" | "rangeId">>
  templates: readonly NotificationTemplateOption[]
  canManageClockAndInjects: boolean
  isAdmin: boolean
  cell: ExerciseCell | "admin" | null
  currentUsername?: string | null
  elapsedClockMs: number
  exerciseStatus: ExerciseStatus
  busy: string | null
  toolbar?: ReactNode
  onCreateNotification: (input: {
    slotId: string | null
    title: string
    body: string
    audience: ExerciseInjectAudience
    deliverImmediately: boolean
    offsetMinutes?: number | null
  }) => Promise<boolean>
  onUpdateNotification: (
    injectId: string,
    action: "deliver" | "cancel" | "acknowledge" | "rescind_ack",
    slotId?: string,
  ) => Promise<void>
}

const AUDIENCE_TEXT: Record<ExerciseInjectAudience, string> = {
  blue: "blue cell",
  red: "red cell",
  white: "white cell",
  all: "all cells",
}

export { isQueuedNotificationDue }

export function NotificationsQueuePanel({
  injects,
  slots,
  templates,
  canManageClockAndInjects,
  isAdmin,
  cell,
  currentUsername,
  elapsedClockMs,
  exerciseStatus,
  busy,
  onCreateNotification,
  onUpdateNotification,
  toolbar,
}: NotificationsQueuePanelProps) {
  const who = useMemberName()
  const flow = useExerciseFlow()
  const offsetText = useOffsetText()
  const team = flow?.team ?? ""
  const [presetId, setPresetId] = useState("")
  const [title, setTitle] = useState("")
  const [body, setBody] = useState("")
  const [audience, setAudience] = useState<ExerciseInjectAudience>("blue")
  const [targetSlotId, setTargetSlotId] = useState(team)
  useEffect(() => setTargetSlotId(team), [team])
  const [deliverNow, setDeliverNow] = useState(true)
  const [targetOffsetMin, setTargetOffsetMin] = useState<number | null>(null)

  const [ownFilter, setFilterSlotId] = useState<string>("all")
  const filterSlotId = flow ? team || "all" : ownFilter
  const [filterStatus, setFilterStatus] = useState<"all" | "pending_ack" | "acknowledged" | "scheduled">("all")
  const [nowMs, setNowMs] = useState(() => Date.now())

  const hasPendingAck = useMemo(
    () => injects.some((i) => i.status === "delivered" && !isInjectAcknowledged(i, slots.length)),
    [injects, slots.length],
  )

  useEffect(() => {
    if (!hasPendingAck) return
    const timer = setInterval(() => setNowMs(Date.now()), 5_000)
    return () => clearInterval(timer)
  }, [hasPendingAck])

  const slotById = useMemo(() => new Map(slots.map((s) => [s.id, s])), [slots])

  const pendingAckCount = useMemo(
    () => injects.filter((i) => i.status === "delivered" && !isInjectAcknowledged(i, slots.length)).length,
    [injects, slots.length],
  )

  const filteredInjects = useMemo(() => {
    return injects.filter((inj) => {
      if (filterSlotId === "__global__" && inj.slotId !== null) return false
      if (filterSlotId !== "all" && filterSlotId !== "__global__" && inj.slotId !== filterSlotId && !(team && inj.slotId === null)) {
        return false
      }
      const read = team && inj.acks ? inj.acks.some((a) => a.slotId === team) : isInjectAcknowledged(inj, slots.length)
      if (filterStatus === "pending_ack") return inj.status === "delivered" && !read
      if (filterStatus === "acknowledged") return inj.status === "delivered" && read
      if (filterStatus === "scheduled") return inj.status === "scheduled"
      return true
    })
  }, [injects, filterSlotId, filterStatus, slots.length, team])

  const scheduledCount = useMemo(
    () => injects.filter((i) => i.status === "scheduled").length,
    [injects],
  )
  function applyPreset(id: string) {
    setPresetId(id)
    const preset = templates.find((t) => t.id === id)
    if (!preset) return
    setTitle(preset.title)
    setAudience(preset.audience)
    setBody(preset.body)
  }

  /** Copy a saved notification into the form, to send it to a single team. */
  function copyForOneTeam(inj: ExerciseInject) {
    setPresetId("")
    setTitle(inj.title)
    setAudience(inj.audience)
    setBody(inj.body)
    setTargetSlotId(team || slots[0]?.id || "")
    setDeliverNow(true)
    const select = document.getElementById("inj-slot")
    select?.scrollIntoView({ block: "center" })
    select?.focus({ preventScroll: true })
  }

  async function handleSubmit() {
    if (!title.trim()) return
    const parsedOffset = deliverNow ? null : targetOffsetMin
    const ok = await onCreateNotification({
      slotId: targetSlotId || null,
      title: title.trim(),
      body: body.trim(),
      audience,
      deliverImmediately: deliverNow,
      offsetMinutes: parsedOffset,
    })
    if (ok) {
      setPresetId("")
      setTitle("")
      setBody("")
      setTargetOffsetMin(null)
    }
  }

  function canRescind(inj: ExerciseInject): boolean {
    if (inj.status !== "delivered" || !inj.acknowledgedBy) return false
    if (isAdmin || cell === "white" || cell === "control") return true
    if (currentUsername && inj.acknowledgedBy.trim().toLowerCase() === currentUsername.trim().toLowerCase()) {
      return true
    }
    return false
  }

  return (
    <div className="space-y-6">
      {canManageClockAndInjects && (
        <Card>
          <CardHeader>
            <CardTitle className="text-base font-semibold">Send a notification</CardTitle>
          </CardHeader>
          <CardContent className="space-y-4">
            <div className="grid gap-4 md:grid-cols-4">
              <div className="space-y-2">
                <Label htmlFor="inj-preset">Template</Label>
                <select
                  id="inj-preset"
                  className={SELECT_CLASS}
                  value={presetId}
                  onChange={(e) => applyPreset(e.target.value)}
                >
                  <option value="">None</option>
                  {templates.map((tpl) => (
                    <option key={tpl.id} value={tpl.id}>
                      {tpl.label}
                    </option>
                  ))}
                </select>
              </div>
              <div className="space-y-2">
                <Label htmlFor="inj-title">Title</Label>
                <Input id="inj-title" value={title} onChange={(e) => setTitle(e.target.value)} />
              </div>
              <div className="space-y-2">
                <Label htmlFor="inj-audience">Cell</Label>
                <select
                  id="inj-audience"
                  className={SELECT_CLASS}
                  value={audience}
                  onChange={(e) => setAudience(e.target.value as ExerciseInjectAudience)}
                >
                  <option value="blue">Blue cell</option>
                  <option value="red">Red cell</option>
                  <option value="white">White cell</option>
                  <option value="all">All cells</option>
                </select>
              </div>
              <div className="space-y-2">
                <Label htmlFor="inj-slot">Team</Label>
                <select
                  id="inj-slot"
                  className={SELECT_CLASS}
                  value={targetSlotId}
                  onChange={(e) => setTargetSlotId(e.target.value)}
                >
                  <option value="">All teams</option>
                  {slots.map((s) => (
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
                value={body}
                onChange={(e) => setBody(e.target.value)}
              />
              <p className="text-xs text-muted-foreground">
                Each team sees its own details for <code>10.X.</code>, <code>{"{{ team }}"}</code>, <code>{"{{ range_id }}"}</code>, and <code>{"{{ ip.ws01 }}"}</code>.
              </p>
            </div>
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex flex-wrap items-center gap-4">
                <label className="flex items-center gap-2 text-sm">
                  <input
                    type="checkbox"
                    checked={deliverNow}
                    onChange={(e) => setDeliverNow(e.target.checked)}
                  />
                  Send now
                </label>
                {!deliverNow && (
                  <div className="flex items-center gap-2">
                    <label className="flex items-center gap-2 text-sm">
                      <input
                        type="checkbox"
                        checked={targetOffsetMin !== null}
                        onChange={(e) => setTargetOffsetMin(e.target.checked ? Math.floor(elapsedClockMs / 60_000) + 15 : null)}
                      />
                      Remind me at
                    </label>
                    {targetOffsetMin !== null && (
                      <ClockInput id="inj-offset" label="Reminder time" minutes={targetOffsetMin} dayMinutes={flow?.dayMinutes} onChange={setTargetOffsetMin} />
                    )}
                  </div>
                )}
              </div>
              <Button type="button" disabled={busy !== null || !title.trim()} onClick={() => void handleSubmit()}>
                {deliverNow ? "Send" : "Save for later"}
              </Button>
            </div>
          </CardContent>
        </Card>
      )}

      <Card>
        <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-3 space-y-0">
          <div className="flex flex-wrap items-center gap-2">
            <CardTitle className="text-base font-semibold">Notifications</CardTitle>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {toolbar}
            {slots.length > 1 && !flow && (
              <select
                aria-label="Filter notifications by team"
                className="h-8 rounded-md border border-input bg-background px-2 text-xs"
                value={filterSlotId}
                onChange={(e) => setFilterSlotId(e.target.value)}
              >
                <option value="all">All teams</option>
                <option value="__global__">Sent to every team</option>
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
                  ["pending_ack", "Unread", pendingAckCount],
                  ["acknowledged", "Read", 0],
                  ...(scheduledCount > 0 ? ([["scheduled", "Saved", scheduledCount]] as const) : []),
                ] as const
              ).map(([id, label, count]) => (
                <Button
                  key={id}
                  type="button"
                  size="sm"
                  variant={filterStatus === id ? "secondary" : "ghost"}
                  aria-pressed={filterStatus === id}
                  onClick={() => setFilterStatus(id)}
                >
                  {label}
                  {count > 0 ? ` (${count})` : ""}
                </Button>
              ))}
            </div>
          </div>
        </CardHeader>
        <CardContent>
          {filteredInjects.length === 0 ? (
            <p className="text-sm text-muted-foreground">
              {injects.length === 0 ? "Nothing sent yet." : "None match this filter."}
            </p>
          ) : (
            <ul className="space-y-3">
              {filteredInjects.map((inj) => {
                const isDelivered = inj.status === "delivered"
                const isAcknowledged = isDelivered && isInjectAcknowledged(inj, slots.length)
                const needsAck = isDelivered && !isAcknowledged
                const teamAcks = isDelivered ? inj.acks : undefined
                const isQueued = inj.status === "scheduled"
                const isDueToSend = canManageClockAndInjects && isQueuedNotificationDue(inj, elapsedClockMs, exerciseStatus)
                const elapsedMin = elapsedClockMs / 60_000
                const minutesUntilTarget =
                  isQueued && inj.offsetMinutes != null ? Math.ceil(inj.offsetMinutes - elapsedMin) : null
                const minutesPastTarget =
                  isDueToSend && inj.offsetMinutes != null ? Math.floor(elapsedMin - inj.offsetMinutes) : null
                const slot = inj.slotId ? slotById.get(inj.slotId) : undefined
                const sentTs = inj.deliveredAt ?? inj.createdAt
                const ackLatencyMs =
                  isAcknowledged && inj.acknowledgedAt != null
                    ? Math.max(0, inj.acknowledgedAt - sentTs)
                    : null
                const waitingMs = needsAck ? Math.max(0, nowMs - sentTs) : null

                return (
                  <li
                    key={inj.id}
                    className={cn(
                      "rounded-md border p-3 text-sm",
                      needsAck || isDueToSend ? statusSurface("warning") : "border-border",
                    )}
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-medium text-foreground">{inj.title}</span>
                        {isAcknowledged ? (
                          <Badge className={statusBadge("success")}>Read</Badge>
                        ) : needsAck ? (
                          <Badge className={statusBadge("warning")}>
                            {teamAcks && teamAcks.length > 0 ? `Read by ${teamAcks.length} of ${slots.length} teams` : "Unread"}
                          </Badge>
                        ) : isDueToSend ? (
                          <Badge className={statusBadge("warning")}>Time to send</Badge>
                        ) : isQueued ? (
                          <Badge className={statusBadge("info")}>Saved</Badge>
                        ) : (
                          <Badge className={statusBadge("neutral")}>Cancelled</Badge>
                        )}
                        {waitingMs != null && (
                          <span className="text-xs text-muted-foreground">for {formatDurationShort(waitingMs)}</span>
                        )}
                      </div>
                      <div className="flex flex-wrap gap-2">
                        {canManageClockAndInjects && isQueued && (
                          <>
                            <Button
                              type="button"
                              size="sm"
                              variant={isDueToSend || inj.offsetMinutes == null ? "default" : "outline"}
                              disabled={busy !== null}
                              onClick={() => void onUpdateNotification(inj.id, "deliver")}
                            >
                              Send now
                            </Button>
                            {inj.slotId === null && slots.length > 1 && (
                              <Button type="button" size="sm" variant="outline" disabled={busy !== null} onClick={() => copyForOneTeam(inj)}>
                                For one team
                              </Button>
                            )}
                            <Button
                              type="button"
                              size="sm"
                              variant="outline"
                              disabled={busy !== null}
                              onClick={() => void onUpdateNotification(inj.id, "cancel")}
                            >
                              Cancel
                            </Button>
                          </>
                        )}
                        {needsAck && canAcknowledgeInject(isAdmin, cell === "admin" ? null : cell, inj) && (
                          <Button
                            type="button"
                            size="sm"
                            disabled={busy !== null}
                            onClick={() => void onUpdateNotification(inj.id, "acknowledge")}
                          >
                            Mark as read
                          </Button>
                        )}
                        {isAcknowledged && !teamAcks && canRescind(inj) && (
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            disabled={busy !== null}
                            onClick={() => void onUpdateNotification(inj.id, "rescind_ack")}
                          >
                            Mark as unread
                          </Button>
                        )}
                      </div>
                    </div>
                    <p className="mt-2 whitespace-pre-wrap text-sm text-muted-foreground">{inj.body}</p>
                    <div className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted-foreground">
                      <span>
                        To {AUDIENCE_TEXT[inj.audience]}, {slot ? slot.name : "all teams"}
                      </span>
                      {inj.deliveredAt != null ? (
                        <span>
                          Sent{inj.deliveredBy ? ` by ${who(inj.deliveredBy)}` : ""} · {formatActionDateTime(inj.deliveredAt)}
                        </span>
                      ) : (
                        <span>
                          Written by {who(inj.createdBy)} · {formatActionDateTime(inj.createdAt)}
                        </span>
                      )}
                      {isQueued && inj.offsetMinutes != null && (
                        <span>
                          Planned for {offsetText(inj.offsetMinutes)}
                          {minutesPastTarget != null && minutesPastTarget >= 1
                            ? `, ${formatDurationShort(minutesPastTarget * 60_000)} ago`
                            : exerciseStatus !== "draft" && minutesUntilTarget != null && minutesUntilTarget > 0
                              ? `, in ${formatDurationShort(minutesUntilTarget * 60_000)}`
                              : ""}
                        </span>
                      )}
                      {isAcknowledged && !teamAcks && (
                        <span>
                          Read by {who(inj.acknowledgedBy)} · {formatActionDateTime(inj.acknowledgedAt)}
                          {ackLatencyMs != null ? ` (after ${formatDurationShort(ackLatencyMs)})` : ""}
                        </span>
                      )}
                    </div>
                    {teamAcks && teamAcks.length > 0 && (
                      <ul className="mt-2 space-y-1 text-xs text-muted-foreground">
                        {teamAcks.map((ack) => {
                          const team = slotById.get(ack.slotId)?.name ?? "A team"
                          return (
                            <li key={ack.slotId} className="flex flex-wrap items-center gap-2">
                              <span>
                                {team}: read by {who(ack.acknowledgedBy)} · {formatActionDateTime(ack.acknowledgedAt)} (after{" "}
                                {formatDurationShort(Math.max(0, ack.acknowledgedAt - sentTs))})
                              </span>
                              <Button
                                type="button"
                                size="sm"
                                variant="ghost"
                                className="h-6 px-2 text-xs"
                                aria-label={`Mark as unread for ${team}`}
                                disabled={busy !== null}
                                onClick={() => void onUpdateNotification(inj.id, "rescind_ack", ack.slotId)}
                              >
                                Mark as unread
                              </Button>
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
        </CardContent>
      </Card>
    </div>
  )
}
