"use client"

import { useEffect, useMemo, useState } from "react"
import { Bell, Clock, RotateCcw } from "lucide-react"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Badge } from "@/components/ui/badge"
import { statusBadge, statusSurface, statusText } from "@/lib/ui/status-colors"
import { cn } from "@/lib/core/utils"
import { formatActionDateTime, formatDurationShort } from "@/lib/exercise/format-time"
import { canAcknowledgeInject } from "@/lib/exercise/access"
import type {
  ExerciseCell,
  ExerciseInject,
  ExerciseInjectAudience,
  ExerciseSlot,
} from "@/lib/exercise/types"

const SELECT_CLASS =
  "flex h-10 w-full rounded-md border border-input bg-background px-3 py-2 text-sm ring-offset-background focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-50"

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
  busy: string | null
  onCreateNotification: (input: {
    slotId: string | null
    title: string
    body: string
    audience: ExerciseInjectAudience
    deliverImmediately: boolean
  }) => Promise<boolean>
  onUpdateNotification: (
    injectId: string,
    action: "deliver" | "cancel" | "acknowledge" | "rescind_ack",
  ) => Promise<void>
}

export function NotificationsQueuePanel({
  injects,
  slots,
  templates,
  canManageClockAndInjects,
  isAdmin,
  cell,
  currentUsername,
  busy,
  onCreateNotification,
  onUpdateNotification,
}: NotificationsQueuePanelProps) {
  const [presetId, setPresetId] = useState("")
  const [title, setTitle] = useState("")
  const [body, setBody] = useState("")
  const [audience, setAudience] = useState<ExerciseInjectAudience>("blue")
  const [targetSlotId, setTargetSlotId] = useState("")
  const [deliverNow, setDeliverNow] = useState(true)

  const [filterSlotId, setFilterSlotId] = useState<string>("all")
  const [filterStatus, setFilterStatus] = useState<"all" | "pending_ack" | "acknowledged" | "scheduled">("all")
  const [nowMs, setNowMs] = useState(() => Date.now())

  const hasPendingAck = useMemo(
    () => injects.some((i) => i.status === "delivered" && !i.acknowledgedBy),
    [injects],
  )

  useEffect(() => {
    if (!hasPendingAck) return
    const timer = setInterval(() => setNowMs(Date.now()), 5_000)
    return () => clearInterval(timer)
  }, [hasPendingAck])

  const slotById = useMemo(() => new Map(slots.map((s) => [s.id, s])), [slots])

  const pendingCountBySlot = useMemo(() => {
    const counts = new Map<string, number>()
    let total = 0
    for (const inj of injects) {
      if (inj.status === "delivered" && !inj.acknowledgedBy) {
        total++
        const key = inj.slotId || "__global__"
        counts.set(key, (counts.get(key) ?? 0) + 1)
      }
    }
    return { counts, total }
  }, [injects])

  const filteredInjects = useMemo(() => {
    return injects.filter((inj) => {
      if (filterSlotId === "__global__" && inj.slotId !== null) return false
      if (filterSlotId !== "all" && filterSlotId !== "__global__" && inj.slotId !== filterSlotId) {
        return false
      }
      if (filterStatus === "pending_ack") return inj.status === "delivered" && !inj.acknowledgedBy
      if (filterStatus === "acknowledged") return inj.status === "delivered" && Boolean(inj.acknowledgedBy)
      if (filterStatus === "scheduled") return inj.status === "scheduled"
      return true
    })
  }, [injects, filterSlotId, filterStatus])

  const acknowledgedCount = useMemo(
    () => injects.filter((i) => i.status === "delivered" && Boolean(i.acknowledgedBy)).length,
    [injects],
  )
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

  async function handleSubmit() {
    if (!title.trim()) return
    const ok = await onCreateNotification({
      slotId: targetSlotId || null,
      title: title.trim(),
      body: body.trim(),
      audience,
      deliverImmediately: deliverNow,
    })
    if (ok) {
      setPresetId("")
      setTitle("")
      setBody("")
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
            <CardTitle className="text-base font-semibold">Send team notification</CardTitle>
            <p className="text-xs text-muted-foreground">
              Notifications are timestamped and track each team&apos;s response time (time from sent to acknowledgement) for Grading &amp; After-Action Reports.
            </p>
          </CardHeader>
          <CardContent className="space-y-4">
            <div className="grid gap-4 md:grid-cols-4">
              <div className="space-y-2">
                <Label htmlFor="inj-preset">Message template</Label>
                <select
                  id="inj-preset"
                  className={SELECT_CLASS}
                  value={presetId}
                  onChange={(e) => applyPreset(e.target.value)}
                >
                  <option value="">Choose a template…</option>
                  {templates.map((tpl) => (
                    <option key={tpl.id} value={tpl.id}>
                      {tpl.label} ({tpl.audience})
                    </option>
                  ))}
                </select>
              </div>
              <div className="space-y-2">
                <Label htmlFor="inj-title">Title</Label>
                <Input id="inj-title" value={title} onChange={(e) => setTitle(e.target.value)} />
              </div>
              <div className="space-y-2">
                <Label htmlFor="inj-audience">Audience</Label>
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
                <Label htmlFor="inj-slot">Target team</Label>
                <select
                  id="inj-slot"
                  className={SELECT_CLASS}
                  value={targetSlotId}
                  onChange={(e) => setTargetSlotId(e.target.value)}
                >
                  <option value="">All blue teams</option>
                  {slots.map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.name} ({s.rangeId})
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
            </div>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <label className="flex items-center gap-2 text-sm">
                <input
                  type="checkbox"
                  checked={deliverNow}
                  onChange={(e) => setDeliverNow(e.target.checked)}
                />
                Send immediately
              </label>
              <Button type="button" disabled={busy !== null || !title.trim()} onClick={() => void handleSubmit()}>
                {deliverNow ? "Send notification" : "Schedule notification"}
              </Button>
            </div>
          </CardContent>
        </Card>
      )}

      <Card>
        <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-3 space-y-0">
          <div className="flex flex-wrap items-center gap-2">
            <CardTitle className="flex items-center gap-2 text-base font-semibold">
              <Bell className="h-4 w-4 text-muted-foreground" />
              Notification queue
            </CardTitle>
            {pendingCountBySlot.total > 0 && (
              <Badge className={statusBadge("warning")}>
                {pendingCountBySlot.total} pending acknowledgement
              </Badge>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {slots.length > 1 && (
              <select
                aria-label="Filter notifications by team"
                className="h-8 rounded-md border border-input bg-background px-2 text-xs"
                value={filterSlotId}
                onChange={(e) => setFilterSlotId(e.target.value)}
              >
                <option value="all">
                  All teams{pendingCountBySlot.total > 0 ? ` (${pendingCountBySlot.total} pending)` : ""}
                </option>
                <option value="__global__">
                  Exercise-wide
                  {(pendingCountBySlot.counts.get("__global__") ?? 0) > 0
                    ? ` (${pendingCountBySlot.counts.get("__global__")} pending)`
                    : ""}
                </option>
                {slots.map((s) => {
                  const p = pendingCountBySlot.counts.get(s.id) ?? 0
                  return (
                    <option key={s.id} value={s.id}>
                      {s.name} ({s.rangeId}){p > 0 ? ` — ${p} pending` : ""}
                    </option>
                  )
                })}
              </select>
            )}
            <div className="flex flex-wrap gap-1">
              <Button
                type="button"
                size="sm"
                variant={filterStatus === "all" ? "default" : "outline"}
                className="h-8 text-xs"
                onClick={() => setFilterStatus("all")}
              >
                All ({injects.length})
              </Button>
              <Button
                type="button"
                size="sm"
                variant={filterStatus === "pending_ack" ? "default" : "outline"}
                className="h-8 text-xs"
                onClick={() => setFilterStatus("pending_ack")}
              >
                Pending ({pendingCountBySlot.total})
              </Button>
              <Button
                type="button"
                size="sm"
                variant={filterStatus === "acknowledged" ? "default" : "outline"}
                className="h-8 text-xs"
                onClick={() => setFilterStatus("acknowledged")}
              >
                Acknowledged ({acknowledgedCount})
              </Button>
              {scheduledCount > 0 && (
                <Button
                  type="button"
                  size="sm"
                  variant={filterStatus === "scheduled" ? "default" : "outline"}
                  className="h-8 text-xs"
                  onClick={() => setFilterStatus("scheduled")}
                >
                  Scheduled ({scheduledCount})
                </Button>
              )}
            </div>
          </div>
        </CardHeader>
        <CardContent>
          {filteredInjects.length === 0 ? (
            <p className="text-sm text-muted-foreground">No notifications match the current filter.</p>
          ) : (
            <ul className="space-y-3">
              {filteredInjects.map((inj) => {
                const isDelivered = inj.status === "delivered"
                const isAcknowledged = isDelivered && Boolean(inj.acknowledgedBy)
                const needsAck = isDelivered && !inj.acknowledgedBy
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
                      needsAck ? statusSurface("warning") : "border-border",
                    )}
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-medium text-foreground">{inj.title}</span>
                        <Badge variant="outline">{inj.audience}</Badge>
                        {slot ? (
                          <Badge variant="secondary">{slot.name}</Badge>
                        ) : (
                          <Badge variant="outline">All teams</Badge>
                        )}
                        {isAcknowledged ? (
                          <Badge className={statusBadge("success")}>Acknowledged</Badge>
                        ) : needsAck ? (
                          <Badge className={statusBadge("warning")}>Pending acknowledgement</Badge>
                        ) : inj.status === "scheduled" ? (
                          <Badge className={statusBadge("info")}>
                            Scheduled{inj.offsetMinutes != null ? ` · T+${inj.offsetMinutes}m` : ""}
                          </Badge>
                        ) : (
                          <Badge className={statusBadge("neutral")}>Cancelled</Badge>
                        )}
                        {ackLatencyMs != null && (
                          <span className="inline-flex items-center gap-1 rounded bg-muted px-1.5 py-0.5 font-mono text-xs text-muted-foreground">
                            <Clock className="h-3 w-3" />
                            Ack in {formatDurationShort(ackLatencyMs)}
                          </span>
                        )}
                        {waitingMs != null && (
                          <span className="inline-flex items-center gap-1 rounded bg-muted/80 px-1.5 py-0.5 font-mono text-xs text-foreground">
                            <Clock className="h-3 w-3" />
                            Waiting {formatDurationShort(waitingMs)}
                          </span>
                        )}
                      </div>
                      <div className="flex flex-wrap gap-2">
                        {canManageClockAndInjects && inj.status === "scheduled" && (
                          <>
                            <Button
                              type="button"
                              size="sm"
                              disabled={busy !== null}
                              onClick={() => void onUpdateNotification(inj.id, "deliver")}
                            >
                              Send now
                            </Button>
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
                            Acknowledge
                          </Button>
                        )}
                        {isAcknowledged && canRescind(inj) && (
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            disabled={busy !== null}
                            onClick={() => void onUpdateNotification(inj.id, "rescind_ack")}
                          >
                            <RotateCcw className="mr-1.5 h-3.5 w-3.5" />
                            Rescind ack
                          </Button>
                        )}
                      </div>
                    </div>
                    <p className="mt-2 whitespace-pre-wrap text-sm text-muted-foreground">{inj.body}</p>
                    <div className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted-foreground">
                      <span>
                        Created by <strong>{inj.createdBy}</strong> · {formatActionDateTime(inj.createdAt)}
                      </span>
                      {inj.deliveredAt != null && (
                        <span>
                          Sent{inj.deliveredBy ? ` by ${inj.deliveredBy}` : ""} · {formatActionDateTime(inj.deliveredAt)}
                        </span>
                      )}
                      {isAcknowledged && (
                        <span className={statusText("success")}>
                          Acknowledged by <strong>{inj.acknowledgedBy}</strong> · {formatActionDateTime(inj.acknowledgedAt)}
                        </span>
                      )}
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
