"use client"

import { useState } from "react"
import { Copy, Eye, EyeOff, Globe, Play, RefreshCw, RotateCcw, ShieldCheck, Square, Users } from "lucide-react"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Badge } from "@/components/ui/badge"
import { ConfirmBar } from "@/components/ui/confirm-bar"
import { useConfirm } from "@/hooks/use-confirm"
import { isSlotDeployed } from "@/components/exercise/exercise-status"
import type { ExerciseSlotStatus } from "@/lib/exercise/types"
import { statusBadge, statusSurface, statusText } from "@/lib/ui/status-colors"
import { cn } from "@/lib/core/utils"
import { SELECT_CLASS } from "@/components/exercise/select-class"

export type EmulationProfileId =
  | "office_worker"
  | "executive"
  | "it_admin"
  | "heavy_browser"
  | "quiet"

export interface FakeInternetStatus {
  vmProxmoxId: number
  vmName: string
  ip: string | null
  reachable: boolean
  serviceActive: boolean
  siteCount: number | null
  customSiteCount: number | null
  caReady: boolean
  error?: string
}

export interface EmulationWorkstationStatus {
  vmProxmoxId: number
  vmName: string
  ip: string | null
  os: "windows" | "linux" | "unknown"
  reachable: boolean
  ghostsInstalled: boolean
  ghostsRunning: boolean
  activeUser: string | null
  autologon: { domain: string; username: string; password: string } | null
  profile: EmulationProfileId | null
  browseEnabled: boolean
  officeEnabled: boolean
  intervalMinutes: number | null
  error?: string
}

export interface EmulationDirectory {
  domain: string | null
  users: Array<{ username: string; name: string; title: string | null; department: string | null }>
  error: string | null
}

export interface SlotEmulationStatus {
  slotId: string
  slotName: string
  rangeId: string
  testingEnabled: boolean
  fakeInternet: FakeInternetStatus | null
  workstations: EmulationWorkstationStatus[]
  directory: EmulationDirectory | null
  checkedAt: number
}

type CustomSitePayload = { domain: string; title: string; headline: string; body: string }

export type WorkstationActionPayload = {
  vmProxmoxId: number
  action: "start" | "stop" | "update_profile" | "set_user"
  username?: string
  profile?: EmulationProfileId
  browseEnabled?: boolean
  officeEnabled?: boolean
  intervalMinutes?: number
}

interface WorkstationSettings {
  profile: EmulationProfileId
  browseEnabled: boolean
  officeEnabled: boolean
  intervalMinutes: number
}

const PROFILE_OPTIONS: ReadonlyArray<{ id: EmulationProfileId; label: string }> = [
  { id: "office_worker", label: "Office worker (web, Word, PowerPoint)" },
  { id: "executive", label: "Executive (documents, news)" },
  { id: "it_admin", label: "IT admin (documents, command line, web)" },
  { id: "heavy_browser", label: "Heavy web use" },
  { id: "quiet", label: "Quiet" },
]

const INTERVAL_OPTIONS = [2, 5, 10, 20]

const OS_LABELS: Record<EmulationWorkstationStatus["os"], string> = {
  windows: "Windows",
  linux: "Linux",
  unknown: "Unknown OS",
}

function serviceBadge(inet: FakeInternetStatus) {
  if (!inet.reachable) return <Badge className={statusBadge("error")}>Unreachable</Badge>
  if (inet.serviceActive) return <Badge className={statusBadge("success")}>Running</Badge>
  return <Badge className={statusBadge("warning")}>Stopped</Badge>
}

function workstationBadge(ws: EmulationWorkstationStatus) {
  if (!ws.reachable) return <Badge className={statusBadge("error")}>Unreachable</Badge>
  if (!ws.ghostsInstalled) return <Badge className={statusBadge("neutral")}>Not installed</Badge>
  if (ws.ghostsRunning) return <Badge className={statusBadge("success")}>Running</Badge>
  return <Badge className={statusBadge("warning")}>Stopped</Badge>
}

/** Who the workstation signs in as: pick another account from the range's directory, and read its password. */
function WorkstationAccount({
  workstation,
  directory,
  busy,
  canManage,
  onAction,
}: {
  workstation: EmulationWorkstationStatus
  directory: EmulationDirectory | null
  busy: boolean
  canManage: boolean
  onAction: (payload: WorkstationActionPayload) => Promise<boolean>
}) {
  const current = workstation.autologon
  const [picked, setPicked] = useState<string | null>(null)
  const [revealed, setRevealed] = useState(false)
  const [copied, setCopied] = useState(false)
  const { pendingAction, confirm, cancelConfirm, commitConfirm } = useConfirm()
  const users = directory?.users ?? []
  const listed = users.find((u) => u.username.toLowerCase() === current?.username.toLowerCase())
  const value = picked ?? listed?.username ?? current?.username ?? ""
  const changed = Boolean(value) && value.toLowerCase() !== (current?.username ?? "").toLowerCase()
  const id = `emu-ws-${workstation.vmProxmoxId}-user`
  const account = current ? `${current.domain}\\${current.username}` : null

  function signIn() {
    confirm(
      `Restart ${workstation.vmName} and sign it in as ${directory?.domain}\\${value}? Anyone using it is cut off.`,
      () =>
        void onAction({ vmProxmoxId: workstation.vmProxmoxId, action: "set_user", username: value }).then((ok) => {
          if (ok) setPicked(null)
        }),
      id,
    )
  }

  async function copyPassword(password: string) {
    await navigator.clipboard.writeText(password)
    setCopied(true)
    setTimeout(() => setCopied(false), 2_000)
  }

  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-end gap-2">
        <div className="min-w-0 flex-1 space-y-2">
          <Label htmlFor={id}>Signs in as</Label>
          <select
            id={id}
            className={SELECT_CLASS}
            value={value}
            disabled={!canManage || busy || users.length === 0}
            onChange={(e) => setPicked(e.target.value)}
          >
            {!current && <option value="">Nobody signs in automatically</option>}
            {current && !listed && <option value={current.username}>{account}</option>}
            {users.map((user) => (
              <option key={user.username} value={user.username}>
                {[`${user.name} (${user.username})`, user.title, user.department].filter(Boolean).join(" · ")}
              </option>
            ))}
          </select>
        </div>
        {canManage && (
          <Button type="button" size="sm" variant="outline" disabled={busy || !changed} onClick={signIn}>
            Sign in as this user
          </Button>
        )}
      </div>
      <ConfirmBar pending={pendingAction} scope={id} onConfirm={commitConfirm} onCancel={cancelConfirm} />
      {directory?.error && <p className={cn("text-xs", statusText("warning"))}>{directory.error}</p>}
      {current && (
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
          <span>
            Account <code className="text-foreground">{account}</code>
          </span>
          {current.password && (
            <>
              <span>
                Password <code className="text-foreground">{revealed ? current.password : "••••••••"}</code>
              </span>
              <Button type="button" size="sm" variant="ghost" aria-pressed={revealed} onClick={() => setRevealed((v) => !v)}>
                {revealed ? <EyeOff /> : <Eye />} {revealed ? "Hide" : "Show"}
              </Button>
              <Button type="button" size="sm" variant="ghost" onClick={() => void copyPassword(current.password)}>
                <Copy /> {copied ? "Copied" : "Copy"}
              </Button>
            </>
          )}
        </div>
      )}
    </div>
  )
}

/** Keyed by slot so a half-written page is never published to a different team. */
function PublishSiteForm({
  busy,
  onPublish,
}: {
  busy: boolean
  onPublish: (payload: CustomSitePayload) => Promise<boolean>
}) {
  const [open, setOpen] = useState(false)
  const [domain, setDomain] = useState("")
  const [title, setTitle] = useState("")
  const [headline, setHeadline] = useState("")
  const [body, setBody] = useState("")

  const complete = Boolean(domain.trim() && title.trim() && headline.trim() && body.trim())

  async function handlePublish() {
    if (!complete) return
    const ok = await onPublish({
      domain: domain.trim().toLowerCase(),
      title: title.trim(),
      headline: headline.trim(),
      body: body.trim(),
    })
    if (ok) {
      setDomain("")
      setTitle("")
      setHeadline("")
      setBody("")
    }
  }

  return (
    <div className="space-y-3 rounded-md border border-border p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <p className="text-sm font-medium">Add a website</p>
          <p className="text-xs text-muted-foreground">
            Put a news article or a watering-hole page on any domain.
          </p>
        </div>
        <Button type="button" size="sm" variant="outline" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
          {open ? "Hide form" : "New page"}
        </Button>
      </div>
      {open && (
        <div className="space-y-3">
          <div className="grid gap-3 md:grid-cols-3">
            <div className="space-y-2">
              <Label htmlFor="emu-site-domain">Domain</Label>
              <Input
                id="emu-site-domain"
                placeholder="water-news.org"
                value={domain}
                onChange={(e) => setDomain(e.target.value)}
              />
            </div>
            <div className="space-y-2">
              <Label htmlFor="emu-site-title">Title</Label>
              <Input id="emu-site-title" value={title} onChange={(e) => setTitle(e.target.value)} />
            </div>
            <div className="space-y-2">
              <Label htmlFor="emu-site-headline">Headline</Label>
              <Input id="emu-site-headline" value={headline} onChange={(e) => setHeadline(e.target.value)} />
            </div>
          </div>
          <div className="space-y-2">
            <Label htmlFor="emu-site-body">Body</Label>
            <textarea
              id="emu-site-body"
              rows={4}
              className="w-full rounded-md border border-input bg-background px-3 py-2 text-sm"
              value={body}
              onChange={(e) => setBody(e.target.value)}
            />
          </div>
          <div className="flex justify-end">
            <Button type="button" disabled={busy || !complete} onClick={() => void handlePublish()}>
              Publish
            </Button>
          </div>
        </div>
      )}
    </div>
  )
}

function WorkstationRow({
  workstation,
  directory,
  busy,
  canManage,
  onAction,
}: {
  workstation: EmulationWorkstationStatus
  directory: EmulationDirectory | null
  busy: boolean
  canManage: boolean
  onAction: (payload: WorkstationActionPayload) => Promise<boolean>
}) {
  // Only edited fields are held, so a status refresh still updates the rest.
  const [edits, setEdits] = useState<Partial<WorkstationSettings>>({})
  const settings: WorkstationSettings = {
    profile: workstation.profile ?? "office_worker",
    browseEnabled: workstation.browseEnabled,
    officeEnabled: workstation.officeEnabled,
    intervalMinutes: workstation.intervalMinutes ?? 5,
    ...edits,
  }
  const intervals = INTERVAL_OPTIONS.includes(settings.intervalMinutes)
    ? INTERVAL_OPTIONS
    : [...INTERVAL_OPTIONS, settings.intervalMinutes].sort((a, b) => a - b)

  const controlsDisabled = !canManage || busy
  const actionsDisabled = controlsDisabled || !workstation.reachable || !workstation.ghostsInstalled
  const idPrefix = `emu-ws-${workstation.vmProxmoxId}`

  function edit(patch: Partial<WorkstationSettings>) {
    setEdits((prev) => ({ ...prev, ...patch }))
  }

  async function applyProfile() {
    const ok = await onAction({
      vmProxmoxId: workstation.vmProxmoxId,
      action: "update_profile",
      ...settings,
    })
    if (ok) setEdits({})
  }

  return (
    <li className="space-y-3 rounded-md border border-border p-3 text-sm">
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-medium">{workstation.vmName}</span>
        {workstationBadge(workstation)}
        <span className="text-xs text-muted-foreground">
          {[
            workstation.ip,
            workstation.os === "unknown" ? null : OS_LABELS[workstation.os],
            workstation.activeUser ? `${workstation.activeUser} is logged in` : null,
          ]
            .filter(Boolean)
            .join(" · ")}
        </span>
      </div>
      {workstation.error && <p className={cn("text-xs", statusText("error"))}>{workstation.error}</p>}
      {workstation.reachable && !workstation.ghostsInstalled && (
        <p className={cn("text-xs", statusText("warning"))}>
          The simulated-user client is not on this VM yet. The range deploy installs it.
        </p>
      )}
      {workstation.os === "windows" && workstation.reachable && (
        <WorkstationAccount
          workstation={workstation}
          directory={directory}
          busy={busy}
          canManage={canManage}
          onAction={onAction}
        />
      )}
      <div className="grid gap-3 md:grid-cols-[2fr_2fr_1fr]">
        <div className="space-y-2">
          <Label htmlFor={`${idPrefix}-profile`}>Profile</Label>
          <select
            id={`${idPrefix}-profile`}
            className={SELECT_CLASS}
            value={settings.profile}
            disabled={controlsDisabled}
            onChange={(e) => edit({ profile: e.target.value as EmulationProfileId })}
          >
            {PROFILE_OPTIONS.map((p) => (
              <option key={p.id} value={p.id}>
                {p.label}
              </option>
            ))}
          </select>
        </div>
        <div className="flex flex-col justify-end gap-2">
          <label className="flex items-center gap-2">
            <input
              type="checkbox"
              checked={settings.browseEnabled}
              disabled={controlsDisabled}
              onChange={(e) => edit({ browseEnabled: e.target.checked })}
            />
            Browse the web
          </label>
          <label className="flex items-center gap-2">
            <input
              type="checkbox"
              checked={settings.officeEnabled}
              disabled={controlsDisabled}
              onChange={(e) => edit({ officeEnabled: e.target.checked })}
            />
            Use Word and PowerPoint
          </label>
        </div>
        <div className="space-y-2">
          <Label htmlFor={`${idPrefix}-interval`}>How often</Label>
          <select
            id={`${idPrefix}-interval`}
            className={SELECT_CLASS}
            value={settings.intervalMinutes}
            disabled={controlsDisabled}
            onChange={(e) => edit({ intervalMinutes: Number(e.target.value) })}
          >
            {intervals.map((minutes) => (
              <option key={minutes} value={minutes}>
                Every {minutes} min
              </option>
            ))}
          </select>
        </div>
      </div>
      {canManage && (
        <div className="flex flex-wrap justify-end gap-2">
          <Button type="button" size="sm" disabled={actionsDisabled} onClick={() => void applyProfile()}>
            Save
          </Button>
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={actionsDisabled}
            onClick={() =>
              void onAction({
                vmProxmoxId: workstation.vmProxmoxId,
                action: workstation.ghostsRunning ? "stop" : "start",
              })
            }
          >
            {workstation.ghostsRunning ? <Square /> : <Play />}
            {workstation.ghostsRunning ? "Stop" : "Start"}
          </Button>
        </div>
      )}
    </li>
  )
}

export function EmulationPanel({
  slots,
  selectedSlotId,
  onSelectSlot,
  status: rawStatus,
  loading,
  busyAction,
  canManage,
  onRefresh,
  onEnableTesting,
  onRestartFakeInternet,
  onPublishCustomSite,
  onWorkstationAction,
}: {
  slots: Array<{
    id: string
    name: string
    rangeId: string
    status: ExerciseSlotStatus
    vmCount: number
    testingEnabled?: boolean
  }>
  selectedSlotId: string
  onSelectSlot: (slotId: string) => void
  status: SlotEmulationStatus | null
  loading: boolean
  busyAction: string | null
  canManage: boolean
  onRefresh: (slotId: string) => Promise<void>
  onEnableTesting: (slotId: string) => Promise<void>
  onRestartFakeInternet: (slotId: string) => Promise<void>
  onPublishCustomSite: (
    slotId: string,
    payload: { domain: string; title: string; headline: string; body: string },
  ) => Promise<boolean>
  onWorkstationAction: (slotId: string, payload: WorkstationActionPayload) => Promise<boolean>
}) {
  const slot = slots.find((s) => s.id === selectedSlotId)
  // A late response for a previously selected team must not drive this team's controls.
  const status = rawStatus?.slotId === selectedSlotId ? rawStatus : null
  const testingEnabled = status?.testingEnabled ?? slot?.testingEnabled
  const busy = busyAction !== null
  const inet = status?.fakeInternet ?? null
  const pendingStatusText = loading ? "Checking…" : "Not checked yet."
  const deployed = slot ? isSlotDeployed(slot, slot.vmCount) : false

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div className="flex flex-wrap items-end gap-2">
          <div className="space-y-2">
            <Label htmlFor="emu-slot">Team</Label>
            <select
              id="emu-slot"
              className={cn(SELECT_CLASS, "min-w-64")}
              value={selectedSlotId}
              onChange={(e) => onSelectSlot(e.target.value)}
            >
              {!slot && <option value={selectedSlotId}>Choose a team…</option>}
              {slots.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name}
                </option>
              ))}
            </select>
          </div>
          <Button
            type="button"
            variant="outline"
            disabled={!deployed || loading || busy}
            onClick={() => void onRefresh(selectedSlotId)}
          >
            <RefreshCw className={cn(loading && "animate-spin")} /> Refresh
          </Button>
          {status && (
            <span className="pb-3 text-xs text-muted-foreground">
              Checked {new Date(status.checkedAt).toLocaleTimeString()}
            </span>
          )}
        </div>
        {deployed && testingEnabled === false && (
          <div className="flex flex-wrap items-center gap-2">
            <Badge className={statusBadge("warning")}>Testing mode off</Badge>
            {canManage && (
              <Button type="button" size="sm" disabled={busy} onClick={() => void onEnableTesting(selectedSlotId)}>
                <ShieldCheck /> Block the real internet
              </Button>
            )}
          </div>
        )}
      </div>

      {slot && !deployed ? (
        <p className="text-sm text-muted-foreground">
          {slot.status === "provisioning"
            ? `${slot.name} is still deploying.`
            : `${slot.name} has no VMs. Deploy its range first.`}
        </p>
      ) : (
      <>
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-base font-semibold">
            <Globe className="h-4 w-4 text-muted-foreground" />
            Fake internet
          </CardTitle>
          <p className="text-xs text-muted-foreground">
            Websites the VMs can open while the real internet is blocked.
          </p>
        </CardHeader>
        <CardContent className="space-y-4">
          {!status ? (
            <p className="text-sm text-muted-foreground">{pendingStatusText}</p>
          ) : !inet ? (
            <p className={cn("rounded-md border p-3 text-sm", statusSurface("info"))}>
              This range has no fake internet VM. The training-range blueprint includes one.
            </p>
          ) : (
            <>
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="flex flex-wrap items-center gap-2 text-sm">
                  <span className="font-medium">{inet.vmName}</span>
                  {serviceBadge(inet)}
                  <span className="text-xs text-muted-foreground">
                    {[
                      inet.ip,
                      inet.siteCount != null ? `${inet.siteCount} sites` : null,
                      inet.customSiteCount ? `${inet.customSiteCount} added by you` : null,
                    ]
                      .filter(Boolean)
                      .join(" · ")}
                  </span>
                  {inet.reachable && !inet.caReady && (
                    <Badge className={statusBadge("warning")}>HTTPS certificate not ready</Badge>
                  )}
                </div>
                {canManage && (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={busy}
                    onClick={() => void onRestartFakeInternet(selectedSlotId)}
                  >
                    <RotateCcw /> Restart
                  </Button>
                )}
              </div>
              {inet.error && <p className={cn("text-xs", statusText("error"))}>{inet.error}</p>}
              {canManage && (
                <PublishSiteForm
                  key={selectedSlotId}
                  busy={busy}
                  onPublish={(payload) => onPublishCustomSite(selectedSlotId, payload)}
                />
              )}
            </>
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-base font-semibold">
            <Users className="h-4 w-4 text-muted-foreground" />
            Simulated users
          </CardTitle>
          <p className="text-xs text-muted-foreground">
            They browse and edit documents so blue cell sees normal activity around the attacks.
          </p>
        </CardHeader>
        <CardContent>
          {!status ? (
            <p className="text-sm text-muted-foreground">{pendingStatusText}</p>
          ) : status.workstations.length === 0 ? (
            <p className="text-sm text-muted-foreground">
              This range has no workstations to simulate users on. The training-range blueprint includes two.
            </p>
          ) : (
            <ul className="space-y-3">
              {status.workstations.map((ws) => (
                <WorkstationRow
                  key={`${selectedSlotId}:${ws.vmProxmoxId}`}
                  workstation={ws}
                  directory={status.directory}
                  busy={busy}
                  canManage={canManage}
                  onAction={(payload) => onWorkstationAction(selectedSlotId, payload)}
                />
              ))}
            </ul>
          )}
        </CardContent>
      </Card>
      </>
      )}
    </div>
  )
}
