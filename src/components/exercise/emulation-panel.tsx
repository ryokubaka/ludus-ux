"use client"

import { useState } from "react"
import { Globe, Play, RefreshCw, RotateCcw, ShieldCheck, Square, Users } from "lucide-react"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Badge } from "@/components/ui/badge"
import { statusBadge, statusSurface, statusText } from "@/lib/ui/status-colors"
import { cn } from "@/lib/core/utils"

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
  profile: EmulationProfileId | null
  browseEnabled: boolean
  officeEnabled: boolean
  intervalMinutes: number | null
  error?: string
}

export interface SlotEmulationStatus {
  slotId: string
  slotName: string
  rangeId: string
  testingEnabled: boolean
  fakeInternet: FakeInternetStatus | null
  workstations: EmulationWorkstationStatus[]
  checkedAt: number
}

type CustomSitePayload = { domain: string; title: string; headline: string; body: string }

type WorkstationActionPayload = {
  vmProxmoxId: number
  action: "start" | "stop" | "update_profile"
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

const SELECT_CLASS =
  "flex h-10 w-full rounded-md border border-input bg-background px-3 py-2 text-sm ring-offset-background focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-50"

const PROFILE_OPTIONS: ReadonlyArray<{ id: EmulationProfileId; label: string }> = [
  { id: "office_worker", label: "Office Worker (Browser + Word/PPT)" },
  { id: "executive", label: "Executive (Heavy Docs + News)" },
  { id: "it_admin", label: "IT Admin (Docs + CLI + Web)" },
  { id: "heavy_browser", label: "Heavy Web Browser" },
  { id: "quiet", label: "Quiet (Low Noise)" },
]

const INTERVAL_OPTIONS = [2, 5, 10, 20]

const OS_LABELS: Record<EmulationWorkstationStatus["os"], string> = {
  windows: "Windows",
  linux: "Linux",
  unknown: "Unknown OS",
}

function serviceBadge(inet: FakeInternetStatus) {
  if (!inet.reachable) return <Badge className={statusBadge("error")}>Unreachable</Badge>
  if (inet.serviceActive) return <Badge className={statusBadge("success")}>Active</Badge>
  return <Badge className={statusBadge("warning")}>Stopped</Badge>
}

function workstationBadge(ws: EmulationWorkstationStatus) {
  if (!ws.reachable) return <Badge className={statusBadge("error")}>Unreachable</Badge>
  if (!ws.ghostsInstalled) return <Badge className={statusBadge("neutral")}>Not Installed</Badge>
  if (ws.ghostsRunning) return <Badge className={statusBadge("success")}>Running</Badge>
  return <Badge className={statusBadge("warning")}>Stopped</Badge>
}

function Stat({ label, value }: { label: string; value: React.ReactNode }) {
  return (
    <div className="rounded-md border border-border p-3">
      <p className="text-xs text-muted-foreground">{label}</p>
      <div className="mt-1 text-sm font-medium">{value}</div>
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
          <p className="text-sm font-medium">Publish Custom Website Overlay</p>
          <p className="text-xs text-muted-foreground">
            Put a scenario news article or watering-hole page on any domain. It goes live within 5 seconds.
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
              Publish to Fake Internet
            </Button>
          </div>
        </div>
      )}
    </div>
  )
}

function WorkstationRow({
  workstation,
  busy,
  canManage,
  onAction,
}: {
  workstation: EmulationWorkstationStatus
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
        <span className="font-mono text-xs text-muted-foreground">{workstation.ip ?? "No IP"}</span>
        <Badge className={statusBadge("info")}>{OS_LABELS[workstation.os]}</Badge>
        {workstationBadge(workstation)}
        <span className="text-xs text-muted-foreground">
          Logged in: <span className="font-mono text-foreground">{workstation.activeUser ?? "none"}</span>
        </span>
      </div>
      {workstation.error && <p className={cn("text-xs", statusText("error"))}>{workstation.error}</p>}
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
            Web browsing (Fake Internet)
          </label>
          <label className="flex items-center gap-2">
            <input
              type="checkbox"
              checked={settings.officeEnabled}
              disabled={controlsDisabled}
              onChange={(e) => edit({ officeEnabled: e.target.checked })}
            />
            Office apps (Word / PowerPoint)
          </label>
        </div>
        <div className="space-y-2">
          <Label htmlFor={`${idPrefix}-interval`}>Interval</Label>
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
            Apply Profile
          </Button>
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={actionsDisabled}
            onClick={() => void onAction({ vmProxmoxId: workstation.vmProxmoxId, action: "start" })}
          >
            <Play className="mr-1.5 h-3.5 w-3.5" />
            Start
          </Button>
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={actionsDisabled}
            onClick={() => void onAction({ vmProxmoxId: workstation.vmProxmoxId, action: "stop" })}
          >
            <Square className="mr-1.5 h-3.5 w-3.5" />
            Stop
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
    status: string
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
  onWorkstationAction: (
    slotId: string,
    payload: {
      vmProxmoxId: number
      action: "start" | "stop" | "update_profile"
      profile?: EmulationProfileId
      browseEnabled?: boolean
      officeEnabled?: boolean
      intervalMinutes?: number
    },
  ) => Promise<boolean>
}) {
  const slot = slots.find((s) => s.id === selectedSlotId)
  // A late response for a previously selected team must not drive this team's controls.
  const status = rawStatus?.slotId === selectedSlotId ? rawStatus : null
  const testingEnabled = status?.testingEnabled ?? slot?.testingEnabled
  const busy = busyAction !== null
  const inet = status?.fakeInternet ?? null
  const pendingStatusText = loading ? "Checking status…" : "No status yet. Select a team and refresh."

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
                  {s.name} ({s.rangeId})
                </option>
              ))}
            </select>
          </div>
          <Button
            type="button"
            variant="outline"
            disabled={!slot || loading || busy}
            onClick={() => void onRefresh(selectedSlotId)}
          >
            <RefreshCw className={cn("mr-1.5 h-4 w-4", loading && "animate-spin")} />
            Refresh status
          </Button>
          {status && (
            <span className="pb-3 text-xs text-muted-foreground">
              Checked {new Date(status.checkedAt).toLocaleTimeString()}
            </span>
          )}
        </div>
        {slot && testingEnabled !== undefined && (
          <div className="flex flex-wrap items-center gap-2">
            <Badge className={statusBadge(testingEnabled ? "success" : "warning")}>
              <ShieldCheck className="mr-1.5 h-3.5 w-3.5" />
              {testingEnabled
                ? "Testing Mode: Active (No external internet)"
                : "Testing Mode: Off (External internet not blocked)"}
            </Badge>
            {!testingEnabled && canManage && (
              <Button type="button" size="sm" disabled={busy} onClick={() => void onEnableTesting(selectedSlotId)}>
                Enable Testing Mode
              </Button>
            )}
          </div>
        )}
      </div>

      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-base font-semibold">
            <Globe className="h-4 w-4 text-muted-foreground" />
            Fake Internet (Hollownet)
          </CardTitle>
          <p className="text-xs text-muted-foreground">
            Hollownet provides an isolated offline internet inside VLAN 50: DNS, HTTPS with auto-issued lab CA
            certificates, and 360+ predefined websites, while Ludus testing mode blocks the real Internet.
          </p>
        </CardHeader>
        <CardContent className="space-y-4">
          {!status ? (
            <p className="text-sm text-muted-foreground">{pendingStatusText}</p>
          ) : !inet ? (
            <p className={cn("rounded-md border p-3 text-sm", statusSurface("info"))}>
              This team&apos;s range has no <code>*-inet</code> (Hollownet) VM. It is included in{" "}
              <code>training-range</code> v0.4.0 and later.
            </p>
          ) : (
            <>
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="flex flex-wrap items-center gap-2 text-sm">
                  <span className="font-medium">{inet.vmName}</span>
                  <span className="font-mono text-xs text-muted-foreground">{inet.ip ?? "No IP"}</span>
                </div>
                {canManage && (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={busy}
                    onClick={() => void onRestartFakeInternet(selectedSlotId)}
                  >
                    <RotateCcw className="mr-1.5 h-3.5 w-3.5" />
                    Restart Fake Internet
                  </Button>
                )}
              </div>
              {inet.error && <p className={cn("text-xs", statusText("error"))}>{inet.error}</p>}
              <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
                <Stat label="Service" value={serviceBadge(inet)} />
                <Stat label="Predefined sites" value={inet.siteCount ?? "Unknown"} />
                <Stat label="Custom overlays" value={inet.customSiteCount ?? "Unknown"} />
                <Stat
                  label="Root CA"
                  value={
                    <Badge className={statusBadge(inet.caReady ? "success" : "warning")}>
                      {inet.caReady ? "Ready" : "Not ready"}
                    </Badge>
                  }
                />
              </div>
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
            Constant User Emulation (CMU SEI GHOSTS)
          </CardTitle>
          <p className="text-xs text-muted-foreground">
            Domain users log in to workstations automatically, browse the Fake Internet continuously, and open and
            edit Word (.docx) and PowerPoint (.pptx) documents to produce realistic background telemetry.
          </p>
        </CardHeader>
        <CardContent>
          {!status ? (
            <p className="text-sm text-muted-foreground">{pendingStatusText}</p>
          ) : status.workstations.length === 0 ? (
            <p className="text-sm text-muted-foreground">
              No emulation workstations found. Add the <code>ryokubaka.ludus_ghosts_client</code> role to the
              Windows or Linux workstations in this range and deploy it.
            </p>
          ) : (
            <ul className="space-y-3">
              {status.workstations.map((ws) => (
                <WorkstationRow
                  key={`${selectedSlotId}:${ws.vmProxmoxId}`}
                  workstation={ws}
                  busy={busy}
                  canManage={canManage}
                  onAction={(payload) => onWorkstationAction(selectedSlotId, payload)}
                />
              ))}
            </ul>
          )}
        </CardContent>
      </Card>
    </div>
  )
}
