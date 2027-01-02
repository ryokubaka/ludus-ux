"use client"

import { useExerciseFlow } from "@/components/exercise/flow-context"
import { RED_INFRA_DEFAULT_LISTENER_PORT } from "@/lib/exercise/red-infra-schema"
import { useCallback, useEffect, useMemo, useState, useRef } from "react"
import { Download, Loader2, RefreshCw, Rocket, ShieldAlert, Square, Trash2, Upload } from "lucide-react"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Badge } from "@/components/ui/badge"
import { useToast } from "@/hooks/use-toast"
import { statusBadge, statusSurface, statusText } from "@/lib/ui/status-colors"
import { cn } from "@/lib/core/utils"
import { formatActionDateTime } from "@/lib/exercise/format-time"
import type { ExerciseSlot } from "@/lib/exercise/types"
import { useVisibleInterval } from "@/lib/ui/use-visible-interval"
import { SELECT_CLASS } from "@/components/exercise/select-class"
import {
  ADAPTIX_BADGE,
  adaptixDetail,
  agentsEmptyText,
  listenersEmptyText,
  payloadBlock,
  redirectorBlock,
  type AdaptixState,
  type RedInfraReadiness,
} from "@/lib/exercise/red-infra-readiness"

interface ListenerSummary {
  name: string
  regName: string
  protocol: string
  type: string
  bindHost: string
  bindPort: number | string | null
  status: string
  createTime: number
  ssl: boolean
  httpMethod: string | null
  allowedPaths: string[]
  callbackAddresses: string[]
  hostHeader: string[]
  configRedacted: true
}

interface AgentSummary {
  id: string
  name: string
  listener: string
  computer: string
  username: string
  process: string
  arch: string
  externalIp: string
  internalIp: string
  osDesc: string
  lastTick: number
  elevated: boolean
  sleep: number
  jitter: number
}

interface RedirectorDomain {
  domain: string
  mode: "https-terminate" | "redirect"
  allowed_paths: string[]
  upstream_scheme: string | null
  upstream_host: string | null
  upstream_port: number | null
  redirect_url: string | null
  decoy: { title: string; headline: string; body: string } | null
}

interface RedirectorArtifact {
  name: string
  size: number
}

interface ArtifactFile {
  name: string
  size: number
  sha256: string
  publishName: string
  published: boolean
}

interface Artifact {
  id: string
  slotId: string
  createdAt: number
  listenerName: string
  domain: string | null
  adaptixFileName: string | null
  source: { name: string; size: number; sha256: string } | null
  files: ArtifactFile[]
  reflectra: { durationMs: number } | null
}

interface Inspection {
  slotId: string
  slotName: string
  rangeId: string
  checkedAt: number
  adaptix: {
    present: boolean
    vmName: string | null
    vmProxmoxId: number | null
    ip: string | null
    state: AdaptixState
    payloadBuilder: boolean | null
    reachable: boolean
    error: string | null
    listeners: ListenerSummary[]
    agents: AgentSummary[]
  }
  redirector: {
    present: boolean
    vmName: string | null
    vmProxmoxId: number | null
    ip: string | null
    reachable: boolean
    nginxActive: boolean
    domains: RedirectorDomain[]
    artifacts: RedirectorArtifact[]
    error: string | null
  }
  fakeInternet: {
    present: boolean
    vmName: string | null
    vmProxmoxId: number | null
    ip: string | null
    reachable: boolean
    serviceActive: boolean
    caReady: boolean
    error: string | null
  }
  artifacts: Artifact[]
  targets: Array<{
    proxmoxId: number
    name: string
    ip: string | null
    os: "windows" | "linux" | "unknown"
    zone: string
    roleTag: string | null
  }>
}

/** One inspection runs commands on three VMs. */
const INSPECT_POLL_MS = 30_000

const BUSY_LABELS: Record<string, string> = {
  apply_redirector: "Adding the redirector…",
  remove_redirector: "Removing the redirector…",
  stop_listener: "Stopping the listener…",
  generate_payload: "Building the payload. This can take a few minutes…",
  publish_artifact: "Publishing to the redirector…",
  deliver_payload: "Sending for approval…",
}

function formatBytes(size: number): string {
  if (!Number.isFinite(size) || size < 0) return "—"
  if (size < 1024) return `${size} B`
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KiB`
  return `${(size / (1024 * 1024)).toFixed(2)} MiB`
}

function shortHash(hash: string): string {
  return hash.length > 16 ? `${hash.slice(0, 12)}…${hash.slice(-4)}` : hash
}

function Stat({ label, value }: { label: string; value: React.ReactNode }) {
  return (
    <div className="rounded-md border border-border p-3">
      <p className="text-xs text-muted-foreground">{label}</p>
      <div className="mt-1 text-sm font-medium">{value}</div>
    </div>
  )
}

function statusBadgeForListener(status: string) {
  if (status === "Listen") return <Badge className={statusBadge("success")}>Listening</Badge>
  if (status === "Stopped" || status === "Closed") return <Badge className={statusBadge("warning")}>{status}</Badge>
  return <Badge className={statusBadge("neutral")}>{status || "unknown"}</Badge>
}

function DeployRedirectorForm({
  readiness,
  busy,
  canAct,
  onDeploy,
}: {
  readiness: RedInfraReadiness
  busy: boolean
  canAct: boolean
  onDeploy: (payload: Record<string, unknown>, title: string) => Promise<boolean>
}) {
  const [domain, setDomain] = useState("")
  const [mode, setMode] = useState<"https-terminate" | "redirect">("https-terminate")
  const [listenerName, setListenerName] = useState("cdn-edge")
  const [listenerPort, setListenerPort] = useState(String(RED_INFRA_DEFAULT_LISTENER_PORT))
  const [allowedPaths, setAllowedPaths] = useState("/api/v1/status")
  const [userAgents, setUserAgents] = useState("")
  const [createListener, setCreateListener] = useState(true)
  const [redirectUrl, setRedirectUrl] = useState("")
  const [decoyTitle, setDecoyTitle] = useState("")
  const [decoyHeadline, setDecoyHeadline] = useState("")
  const [decoyBody, setDecoyBody] = useState("")

  const disabled = busy || !canAct
  const blocked = redirectorBlock(readiness, mode, createListener)

  async function handleSubmit() {
    if (!domain.trim()) return
    const payload: Record<string, unknown> = {
      action: "apply_redirector",
      domain: domain.trim(),
      mode,
      decoyTitle: decoyTitle.trim(),
      decoyHeadline: decoyHeadline.trim(),
      decoyBody: decoyBody.trim(),
    }
    if (mode === "https-terminate") {
      payload.listenerName = listenerName.trim()
      payload.listenerPort = Number(listenerPort)
      payload.allowedPaths = allowedPaths
      payload.userAgents = userAgents
      payload.createListener = createListener
    } else {
      payload.redirectUrl = redirectUrl.trim()
      payload.createListener = false
    }
    const ok = await onDeploy(
      payload,
      mode === "https-terminate" ? "Redirector and listener added" : "Redirector added",
    )
    if (ok) setDomain("")
  }

  return (
    <div className="space-y-4 rounded-md border border-border p-3">
      <p className="text-xs text-muted-foreground">
        {mode === "https-terminate"
          ? "Sends the paths you allow to Adaptix and shows a decoy page for everything else."
          : "Sends visitors of the domain on to another site. No Adaptix listener is involved."}
      </p>
      <div className="grid gap-3 md:grid-cols-3">
        <div className="space-y-2">
          <Label htmlFor="ri-domain">Domain</Label>
          <Input
            id="ri-domain"
            placeholder="cdn-updates.example"
            value={domain}
            disabled={disabled}
            onChange={(e) => setDomain(e.target.value)}
          />
        </div>
        <div className="space-y-2">
          <Label htmlFor="ri-mode">Mode</Label>
          <select
            id="ri-mode"
            className={SELECT_CLASS}
            value={mode}
            disabled={disabled}
            onChange={(e) => setMode(e.target.value as "https-terminate" | "redirect")}
          >
            <option value="https-terminate">Forward to a listener</option>
            <option value="redirect">Redirect to another site</option>
          </select>
        </div>
        {mode === "https-terminate" ? (
          <div className="space-y-2">
            <Label htmlFor="ri-port">Listener port (8080 to 8099)</Label>
            <Input
              id="ri-port"
              type="number"
              min={8080}
              max={8099}
              value={listenerPort}
              disabled={disabled}
              onChange={(e) => setListenerPort(e.target.value)}
            />
          </div>
        ) : (
          <div className="space-y-2">
            <Label htmlFor="ri-redirect">Redirect URL</Label>
            <Input
              id="ri-redirect"
              placeholder="https://example.com/"
              value={redirectUrl}
              disabled={disabled}
              onChange={(e) => setRedirectUrl(e.target.value)}
            />
          </div>
        )}
      </div>

      {mode === "https-terminate" && (
        <>
          <div className="grid gap-3 md:grid-cols-2">
            <div className="space-y-2">
              <Label htmlFor="ri-listener-name">Listener name</Label>
              <Input
                id="ri-listener-name"
                placeholder="cdn-edge"
                value={listenerName}
                disabled={disabled}
                onChange={(e) => setListenerName(e.target.value)}
              />
            </div>
            <div className="space-y-2">
              <Label htmlFor="ri-paths">Allowed paths, separated by commas</Label>
              <Input
                id="ri-paths"
                placeholder="/api/v1/status, /updates/check.php"
                value={allowedPaths}
                disabled={disabled}
                onChange={(e) => setAllowedPaths(e.target.value)}
              />
            </div>
          </div>
          <label className="flex items-center gap-2 text-sm">
            <input
              type="checkbox"
              checked={createListener}
              disabled={disabled}
              onChange={(e) => setCreateListener(e.target.checked)}
            />
            Create the listener too
          </label>
          {createListener && (
            <div className="space-y-2">
              <Label htmlFor="ri-user-agents">User-Agents (optional, one per line)</Label>
              <textarea
                id="ri-user-agents"
                rows={2}
                className="w-full rounded-md border border-input bg-background px-3 py-2 text-xs"
                placeholder="Uses common browsers"
                value={userAgents}
                disabled={disabled}
                onChange={(e) => setUserAgents(e.target.value)}
              />
            </div>
          )}
        </>
      )}

      <details className="rounded-md border border-border p-3">
        <summary className="cursor-pointer text-xs font-medium text-muted-foreground">
          Decoy page
        </summary>
        <div className="mt-3 space-y-3">
          <div className="grid gap-3 md:grid-cols-2">
            <div className="space-y-2">
              <Label htmlFor="ri-decoy-title">Title</Label>
              <Input
                id="ri-decoy-title"
                value={decoyTitle}
                disabled={disabled}
                onChange={(e) => setDecoyTitle(e.target.value)}
                placeholder="Defaults to the domain"
              />
            </div>
            <div className="space-y-2">
              <Label htmlFor="ri-decoy-headline">Headline</Label>
              <Input
                id="ri-decoy-headline"
                value={decoyHeadline}
                disabled={disabled}
                onChange={(e) => setDecoyHeadline(e.target.value)}
                placeholder="Defaults to the title"
              />
            </div>
          </div>
          <div className="space-y-2">
            <Label htmlFor="ri-decoy-body">Body</Label>
            <textarea
              id="ri-decoy-body"
              rows={3}
              className="w-full rounded-md border border-input bg-background px-3 py-2 text-sm"
              value={decoyBody}
              disabled={disabled}
              onChange={(e) => setDecoyBody(e.target.value)}
              placeholder="Nothing to see here."
            />
          </div>
        </div>
      </details>

      <div className="flex flex-wrap items-center justify-end gap-3">
        {blocked && <p className={cn("text-xs", statusText("warning"))}>{blocked}</p>}
        <Button
          type="button"
          disabled={disabled || Boolean(blocked) || !domain.trim()}
          onClick={() => void handleSubmit()}
        >
          <Rocket /> Add redirector
        </Button>
      </div>
    </div>
  )
}

function GeneratePayloadForm({
  listeners,
  blocked,
  busy,
  canAct,
  onGenerate,
}: {
  listeners: ListenerSummary[]
  blocked: string | null
  busy: boolean
  canAct: boolean
  onGenerate: (payload: Record<string, unknown>, title: string) => Promise<boolean>
}) {
  const activeListeners = useMemo(
    () => listeners.filter((l) => (!l.regName || l.regName === "BeaconHTTP") && l.status === "Listen"),
    [listeners],
  )
  const [listenerName, setListenerName] = useState("")
  const [sleepSeconds, setSleepSeconds] = useState("3")
  const [jitter, setJitter] = useState("10")
  const [userAgent, setUserAgent] = useState("")

  useEffect(() => {
    if (listenerName && listeners.some((l) => l.name === listenerName)) return
    setListenerName(activeListeners[0]?.name ?? listeners[0]?.name ?? "")
  }, [activeListeners, listeners, listenerName])

  const disabled = busy || !canAct
  const selectedListener = listeners.find((l) => l.name === listenerName)
  const notRunning = selectedListener ? selectedListener.status !== "Listen" : false

  async function handleGenerate() {
    if (!listenerName) return
    await onGenerate(
      {
        action: "generate_payload",
        listenerName,
        sleepSeconds: Number(sleepSeconds),
        jitter: Number(jitter),
        userAgent: userAgent.trim(),
      },
      "Payload built",
    )
  }

  return (
    <div className="space-y-4 rounded-md border border-border p-3">
      <div>
        <p className="text-sm font-medium">Build a payload</p>
        <p className="text-xs text-muted-foreground">
          Windows x64, for the listener you pick. Files appear under Payloads below.
        </p>
      </div>
      {blocked && <p className={cn("text-xs", statusText("warning"))}>{blocked}</p>}
      {listeners.length === 0 ? null : (
        <>
          <div className="grid gap-3 md:grid-cols-4">
            <div className="space-y-2 md:col-span-2">
              <Label htmlFor="ri-gen-listener">Listener</Label>
              <select
                id="ri-gen-listener"
                className={SELECT_CLASS}
                value={listenerName}
                disabled={disabled}
                onChange={(e) => setListenerName(e.target.value)}
              >
                {listeners.map((l) => (
                  <option key={l.name} value={l.name}>
                    {l.name} ({l.status || "unknown"}
                    {l.regName ? `, ${l.regName}` : ""})
                  </option>
                ))}
              </select>
              {notRunning && !blocked && (
                <p className={cn("text-xs", statusText("warning"))}>
                  This listener is not running. Add its redirector again to restart it.
                </p>
              )}
            </div>
            <div className="space-y-2">
              <Label htmlFor="ri-sleep">Sleep (seconds)</Label>
              <Input
                id="ri-sleep"
                type="number"
                min={1}
                max={3600}
                value={sleepSeconds}
                disabled={disabled}
                onChange={(e) => setSleepSeconds(e.target.value)}
              />
            </div>
            <div className="space-y-2">
              <Label htmlFor="ri-jitter">Jitter (%)</Label>
              <Input
                id="ri-jitter"
                type="number"
                min={0}
                max={80}
                value={jitter}
                disabled={disabled}
                onChange={(e) => setJitter(e.target.value)}
              />
            </div>
          </div>
          <div className="space-y-2">
            <Label htmlFor="ri-gen-ua">User-Agent (optional)</Label>
            <Input
              id="ri-gen-ua"
              placeholder="Uses the listener's"
              value={userAgent}
              disabled={disabled}
              onChange={(e) => setUserAgent(e.target.value)}
            />
          </div>
          <div className="flex justify-end">
            <Button
              type="button"
              disabled={disabled || Boolean(blocked) || notRunning || !listenerName}
              onClick={() => void handleGenerate()}
            >
              <Rocket /> Build payload
            </Button>
          </div>
        </>
      )}
    </div>
  )
}

export function RedInfraPanel({
  exerciseId,
  slots,
  selectedSlotId,
  onSelectSlotId,
  canAct,
  canDownload = false,
  onDeliveryProposed,
}: {
  exerciseId: string
  slots: Array<Pick<ExerciseSlot, "id" | "name" | "rangeId" | "status">>
  selectedSlotId: string
  onSelectSlotId: (slotId: string) => void
  canAct: boolean
  canDownload?: boolean
  onDeliveryProposed?: () => void
}) {
  const { toast } = useToast()
  const flow = useExerciseFlow()
  const [data, setData] = useState<Inspection | null>(null)
  const [loading, setLoading] = useState(false)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const [targetProxmoxId, setTargetProxmoxId] = useState("")
  const [deliveryDomain, setDeliveryDomain] = useState("")

  const apiUrl = `/api/exercise/${encodeURIComponent(exerciseId)}/slots/${encodeURIComponent(selectedSlotId)}/red-infra`

  const loadSeqRef = useRef(0)
  const load = useCallback(
    async (slotId: string, silent = false, fresh = false) => {
      if (!slotId) return
      const seq = ++loadSeqRef.current
      setLoading(!silent)
      if (!silent) setLoadError(null)
      try {
        const res = await fetch(`/api/exercise/${encodeURIComponent(exerciseId)}/slots/${encodeURIComponent(slotId)}/red-infra${fresh ? "?fresh=1" : ""}`, {
          cache: "no-store",
        })
        const json = (await res.json().catch(() => ({}))) as Partial<Inspection> & { error?: string }
        // Another team was picked while this one was being read.
        if (seq !== loadSeqRef.current) return
        if (!res.ok) {
          setLoadError(json.error || `Could not inspect red infrastructure (HTTP ${res.status}).`)
          if (!silent) setData(null)
          return
        }
        setData(json as Inspection)
        setLoadError(null)
      } catch (err) {
        if (seq !== loadSeqRef.current) return
        setLoadError(err instanceof Error ? err.message : String(err))
        if (!silent) setData(null)
      } finally {
        if (seq === loadSeqRef.current) setLoading(false)
      }
    },
    [exerciseId],
  )

  const slot = slots.find((s) => s.id === selectedSlotId)
  const notDeployed = slot?.status === "not_deployed" || slot?.status === "provisioning"

  useEffect(() => {
    setData(null)
    setTargetProxmoxId("")
    setDeliveryDomain("")
    setLoadError(null)
    if (selectedSlotId && !notDeployed) void load(selectedSlotId)
  }, [selectedSlotId, notDeployed, load])

  // Agents check in on their own, so "seen" times go stale without this.
  useVisibleInterval(
    () => load(selectedSlotId, true),
    selectedSlotId && !notDeployed && !loading && busy === null ? INSPECT_POLL_MS : null,
  )

  const httpsDomains = useMemo(
    () => (data?.redirector.domains ?? []).filter((d) => d.mode === "https-terminate"),
    [data],
  )

  useEffect(() => {
    if (deliveryDomain && httpsDomains.some((d) => d.domain === deliveryDomain)) return
    setDeliveryDomain(httpsDomains[0]?.domain ?? "")
  }, [httpsDomains, deliveryDomain])

  useEffect(() => {
    const targets = data?.targets ?? []
    if (targetProxmoxId && targets.some((t) => String(t.proxmoxId) === targetProxmoxId)) return
    setTargetProxmoxId(targets[0] ? String(targets[0].proxmoxId) : "")
  }, [data?.targets, targetProxmoxId])

  async function postAction(
    action: string,
    payload: Record<string, unknown>,
    title: string,
    describe?: (result: Record<string, unknown>) => string | undefined,
  ): Promise<boolean> {
    if (!selectedSlotId || !canAct) return false
    setBusy(action)
    try {
      const res = await fetch(apiUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...payload, action }),
      })
      const json = (await res.json().catch(() => ({}))) as Record<string, unknown> & { error?: string }
      if (!res.ok) {
        toast({
          title: "Red infrastructure action failed",
          description: typeof json.error === "string" ? json.error : `Request failed (HTTP ${res.status}).`,
          variant: "destructive",
        })
        return false
      }
      toast({ title, description: describe?.(json) })
      await load(selectedSlotId, true)
      return true
    } catch (err) {
      toast({
        title: "Red infrastructure action failed",
        description: err instanceof Error ? err.message : String(err),
        variant: "destructive",
      })
      return false
    } finally {
      setBusy(null)
    }
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        {slots.length > 1 && !flow ? (
          <div className="flex items-center gap-2">
            <Label htmlFor="ri-slot">Team</Label>
            <select
              id="ri-slot"
              className="h-9 min-w-56 rounded-md border border-input bg-background px-2.5 text-sm"
              value={selectedSlotId}
              disabled={busy !== null}
              onChange={(e) => onSelectSlotId(e.target.value)}
            >
              {slots.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name}
                </option>
              ))}
            </select>
          </div>
        ) : (
          <span />
        )}
        {slot && !notDeployed && (
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={loading || busy !== null}
            onClick={() => void load(selectedSlotId, false, true)}
          >
            <RefreshCw className={cn(loading && "animate-spin")} /> Refresh
          </Button>
        )}
      </div>

      {!slot && <p className="text-sm text-muted-foreground">No blue teams yet.</p>}
      {slot && notDeployed && (
        <p className="text-sm text-muted-foreground">
          {slot.status === "provisioning"
            ? `${slot.name} is still deploying.`
            : `${slot.name} has no VMs. Its range must be deployed first.`}
        </p>
      )}
      {busy && (
        <div className="flex items-center gap-2 text-xs text-muted-foreground">
          <Loader2 className="h-3.5 w-3.5 animate-spin" />
          {BUSY_LABELS[busy] ?? "Working…"}
        </div>
      )}
      {loadError && (
        <div className={cn("rounded-md border px-3 py-2 text-sm", statusSurface("error"), "text-foreground")}>{loadError}</div>
      )}
      {loading && !data && (
        <div className="flex items-center gap-2 py-4 text-sm text-muted-foreground">
          <Loader2 className="h-4 w-4 animate-spin" />
          Checking the red VMs…
        </div>
      )}

      {data && (
        <>
          <div className="grid gap-3 md:grid-cols-3">
            <Card>
              <CardHeader className="pb-2">
                <CardTitle className="text-sm font-semibold">Adaptix</CardTitle>
              </CardHeader>
              <CardContent className="space-y-2 text-xs">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-medium">{data.adaptix.vmName ?? "No VM"}</span>
                  {data.adaptix.ip && <span className="font-mono text-muted-foreground">{data.adaptix.ip}</span>}
                  <Badge className={statusBadge(ADAPTIX_BADGE[data.adaptix.state].tone)}>
                    {ADAPTIX_BADGE[data.adaptix.state].label}
                  </Badge>
                </div>
                {data.adaptix.state !== "ready" && slot && (
                  <p className={cn("text-xs", statusText(ADAPTIX_BADGE[data.adaptix.state].tone))}>
                    {adaptixDetail(data, slot.status)}
                  </p>
                )}
              </CardContent>
            </Card>
            <Card>
              <CardHeader className="pb-2">
                <CardTitle className="text-sm font-semibold">Redirector</CardTitle>
              </CardHeader>
              <CardContent className="space-y-2 text-xs">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-medium">{data.redirector.vmName ?? "No VM"}</span>
                  {data.redirector.ip && <span className="font-mono text-muted-foreground">{data.redirector.ip}</span>}
                  {data.redirector.reachable ? (
                    <Badge className={statusBadge(data.redirector.nginxActive ? "success" : "warning")}>
                      {data.redirector.nginxActive ? "Running" : "Stopped"}
                    </Badge>
                  ) : (
                    <Badge className={statusBadge("error")}>Unreachable</Badge>
                  )}
                </div>
                {data.redirector.error && <p className={cn("text-xs", statusText("error"))}>{data.redirector.error}</p>}
              </CardContent>
            </Card>
            <Card>
              <CardHeader className="pb-2">
                <CardTitle className="text-sm font-semibold">Fake internet</CardTitle>
              </CardHeader>
              <CardContent className="space-y-2 text-xs">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-medium">{data.fakeInternet.vmName ?? "No VM"}</span>
                  {data.fakeInternet.ip && (
                    <span className="font-mono text-muted-foreground">{data.fakeInternet.ip}</span>
                  )}
                  {data.fakeInternet.reachable && data.fakeInternet.serviceActive ? (
                    <Badge className={statusBadge("success")}>Running</Badge>
                  ) : (
                    <Badge className={statusBadge(data.fakeInternet.reachable ? "warning" : "error")}>
                      {data.fakeInternet.reachable ? "Stopped" : "Unreachable"}
                    </Badge>
                  )}
                </div>
                {data.fakeInternet.error && (
                  <p className={cn("text-xs", statusText("error"))}>{data.fakeInternet.error}</p>
                )}
                {data.fakeInternet.reachable && !data.fakeInternet.caReady && (
                  <p className={cn("text-xs", statusText("warning"))}>Its HTTPS certificate is not ready.</p>
                )}
              </CardContent>
            </Card>
          </div>

          <Card>
            <CardHeader className="pb-2">
              <CardTitle className="text-base font-semibold">Listeners</CardTitle>
            </CardHeader>
            <CardContent className="space-y-3 text-xs">
              {data.adaptix.listeners.length === 0 ? (
                <p className="text-muted-foreground">{listenersEmptyText(data.adaptix.state, canAct)}</p>
              ) : (
                <ul className="space-y-2">
                  {data.adaptix.listeners.map((listener) => (
                    <li key={listener.name} className="rounded-md border border-border p-3">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="text-sm font-medium">{listener.name}</span>
                        {statusBadgeForListener(listener.status)}
                        <span className="font-mono text-muted-foreground">
                          {listener.bindHost || "0.0.0.0"}:{listener.bindPort ?? "?"}
                        </span>
                        {canAct && (
                          <Button
                            type="button"
                            size="sm"
                            variant="ghost"
                            className="ml-auto"
                            disabled={busy !== null}
                            onClick={() =>
                              void postAction(
                                "stop_listener",
                                { listenerName: listener.name },
                                `Stopped Adaptix listener ${listener.name}`,
                              )
                            }
                          >
                            <Square />
                            Stop
                          </Button>
                        )}
                      </div>
                      <div className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-muted-foreground">
                        {listener.callbackAddresses.length > 0 && (
                          <span>
                            Callbacks:{" "}
                            <span className="font-mono text-foreground">{listener.callbackAddresses.join(", ")}</span>
                          </span>
                        )}
                        {listener.allowedPaths.length > 0 && (
                          <span>
                            Paths:{" "}
                            <span className="font-mono text-foreground">{listener.allowedPaths.join(", ")}</span>
                          </span>
                        )}
                        {listener.hostHeader.length > 0 && (
                          <span>
                            Host header:{" "}
                            <span className="font-mono text-foreground">{listener.hostHeader.join(", ")}</span>
                          </span>
                        )}
                      </div>
                    </li>
                  ))}
                </ul>
              )}

              <div className="space-y-2">
                <h3 className="text-sm font-medium">Agents</h3>
                {data.adaptix.agents.length === 0 ? (
                  <p className="text-muted-foreground">{agentsEmptyText(data.adaptix.listeners.length)}</p>
                ) : (
                  <ul className="space-y-1.5">
                    {data.adaptix.agents.map((agent) => (
                      <li
                        key={`${agent.id}-${agent.name}`}
                        className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-md border border-border px-3 py-2"
                      >
                        <span className="font-medium">{agent.name || agent.id}</span>
                        <span className="text-muted-foreground">
                          {agent.computer || "unknown host"} ({agent.username || "unknown user"})
                        </span>
                        <span className="font-mono text-muted-foreground">
                          {agent.process || "?"} · {agent.arch || "?"}
                        </span>
                        {agent.listener && (
                          <span className="text-muted-foreground">
                            listener <span className="font-mono text-foreground">{agent.listener}</span>
                          </span>
                        )}
                        {agent.elevated && <Badge className={statusBadge("warning")}>Elevated</Badge>}
                        {agent.sleep > 0 && (
                          <span className="text-muted-foreground">
                            sleep {agent.sleep}s / {agent.jitter}%
                          </span>
                        )}
                        {agent.lastTick > 0 && (
                          <span className="text-muted-foreground">seen {formatActionDateTime(agent.lastTick * 1000)}</span>
                        )}
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            </CardContent>
          </Card>

          <Card>
            <CardHeader className="pb-2">
              <CardTitle className="text-base font-semibold">Redirector domains</CardTitle>
            </CardHeader>
            <CardContent className="space-y-3 text-xs">
              {data.redirector.domains.length === 0 ? (
                <p className="text-muted-foreground">{canAct ? "None yet. Add a redirector below." : "None yet."}</p>
              ) : (
                <ul className="space-y-2">
                  {data.redirector.domains.map((dom) => (
                    <li key={dom.domain} className="rounded-md border border-border p-3">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="text-sm font-medium font-mono">{dom.domain}</span>
                        <span className="text-muted-foreground">
                          {dom.mode === "https-terminate" ? (
                            <>
                              forwards to{" "}
                              <span className="font-mono text-foreground">
                                {dom.upstream_scheme ?? "https"}://{dom.upstream_host ?? "?"}:{dom.upstream_port ?? "?"}
                              </span>
                            </>
                          ) : (
                            <>
                              redirects to <span className="font-mono text-foreground">{dom.redirect_url ?? "?"}</span>
                            </>
                          )}
                        </span>
                        {canAct && (
                          <Button
                            type="button"
                            size="sm"
                            variant="ghost"
                            className="ml-auto"
                            disabled={busy !== null}
                            onClick={() =>
                              void postAction(
                                "remove_redirector",
                                { domain: dom.domain },
                                `Removed redirector domain ${dom.domain}`,
                              )
                            }
                          >
                            <Trash2 />
                            Remove
                          </Button>
                        )}
                      </div>
                      <div className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-muted-foreground">
                        {dom.mode === "https-terminate" && (
                          <span>
                            Paths:{" "}
                            <span className="font-mono text-foreground">{dom.allowed_paths.join(", ")}</span>
                          </span>
                        )}
                        {dom.mode === "https-terminate" && (
                          <span>
                            Downloads:{" "}
                            <span className="font-mono text-foreground">https://{dom.domain}/_dl/</span>
                          </span>
                        )}
                      </div>
                    </li>
                  ))}
                </ul>
              )}

              {data.redirector.artifacts.length > 0 && (
                <div className="space-y-2">
                  <h3 className="text-sm font-medium">Published files</h3>
                  <ul className="space-y-1">
                    {data.redirector.artifacts.map((art) => (
                      <li key={art.name} className="flex flex-wrap items-center gap-2 font-mono">
                        <span>{art.name}</span>
                        <span className="text-muted-foreground">{formatBytes(art.size)}</span>
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </CardContent>
          </Card>

          {canAct && (
            <Card>
              <CardHeader className="pb-2">
                <CardTitle className="text-base font-semibold">Add a redirector</CardTitle>
              </CardHeader>
              <CardContent>
                <DeployRedirectorForm key={`deploy-${data.slotId}`} readiness={data} busy={busy !== null} canAct={canAct} onDeploy={(payload, title) => postAction(String(payload.action), payload, title, (res) => {
                  const domain = typeof res.domain === "string" ? res.domain : ""
                  const base = typeof res.httpsBase === "string" ? res.httpsBase : ""
                  return domain ? `${domain} is live at ${base}/ (payloads under ${base}/_dl/)` : undefined
                })} />
              </CardContent>
            </Card>
          )}

          {canAct && (
            <Card>
              <CardContent className="pt-6">
                <GeneratePayloadForm
                  key={`generate-${data.slotId}`}
                  listeners={data.adaptix.listeners}
                  blocked={payloadBlock(data)}
                  busy={busy !== null}
                  canAct={canAct}
                  onGenerate={(payload, title) =>
                    postAction(String(payload.action), payload, title, (res) => {
                      const artifact = res.artifact as Artifact | undefined
                      if (!artifact) return undefined
                      const stub = artifact.files.find((f) => f.name === "stub.exe")
                      return artifact.reflectra
                        ? `Artifact ${artifact.id} ready (${artifact.files.length} files, Reflectra ${(artifact.reflectra.durationMs / 1000).toFixed(1)}s${stub ? `, stub.exe ${formatBytes(stub.size)}` : ""})`
                        : `Artifact ${artifact.id} ready`
                    })
                  }
                />
              </CardContent>
            </Card>
          )}

          <Card>
            <CardHeader className="pb-2">
              <CardTitle className="text-base font-semibold">Payloads</CardTitle>
            </CardHeader>
            <CardContent className="space-y-3 text-xs">
              {data.artifacts.length === 0 ? (
                <p className="text-muted-foreground">
                  None built yet.
                </p>
              ) : (
                <ul className="space-y-3">
                  {data.artifacts.map((artifact) => (
                    <li key={artifact.id} className="space-y-2 rounded-md border border-border p-3">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="text-sm font-medium font-mono">{artifact.id}</span>
                        <Badge variant="outline" className="font-mono">
                          {artifact.listenerName}
                        </Badge>
                        {artifact.domain && (
                          <Badge className={statusBadge("info")} title="Target callback domain">
                            {artifact.domain}
                          </Badge>
                        )}
                        <span className="text-muted-foreground">{formatActionDateTime(artifact.createdAt)}</span>
                      </div>
                      <div className="overflow-x-auto">
                        <table className="w-full text-left text-xs">
                          <thead className="text-muted-foreground">
                            <tr>
                              <th className="py-1 pr-3 font-medium">File</th>
                              <th className="py-1 pr-3 font-medium">Size</th>
                              <th className="py-1 pr-3 font-medium">SHA256</th>
                              <th className="py-1 pr-3 font-medium">Redirector</th>
                              <th className="py-1 font-medium">Actions</th>
                            </tr>
                          </thead>
                          <tbody>
                            {artifact.files.map((file) => {
                              const downloadUrl = `${apiUrl}?download=1&artifactId=${encodeURIComponent(artifact.id)}&file=${encodeURIComponent(file.name)}`
                              const canDeliver = canAct && file.published && Boolean(targetProxmoxId) && Boolean(deliveryDomain)
                              return (
                                <tr key={file.name} className="border-t border-border align-top">
                                  <td className="py-1.5 pr-3 font-mono text-foreground">{file.name}</td>
                                  <td className="py-1.5 pr-3 text-muted-foreground">{formatBytes(file.size)}</td>
                                  <td className="py-1.5 pr-3 font-mono text-muted-foreground" title={file.sha256}>
                                    {shortHash(file.sha256)}
                                  </td>
                                  <td className="py-1.5 pr-3">
                                    {file.published ? (
                                      <span className="flex flex-wrap items-center gap-1">
                                        <Badge className={statusBadge("success")}>Published</Badge>
                                        <span className="font-mono text-muted-foreground">/_dl/{file.publishName}</span>
                                      </span>
                                    ) : (
                                      <span className="text-muted-foreground">Not published</span>
                                    )}
                                  </td>
                                  <td className="py-1.5">
                                    <div className="flex flex-wrap gap-1.5">
                                      {canDownload && (
                                        <Button asChild size="sm" variant="outline">
                                          <a href={downloadUrl} download={file.name}>
                                            <Download />
                                            Download
                                          </a>
                                        </Button>
                                      )}
                                      {canAct && !file.published && (
                                        <Button
                                          type="button"
                                          size="sm"
                                          variant="outline"
                                          disabled={busy !== null}
                                          onClick={() =>
                                            void postAction(
                                              "publish_artifact",
                                              { artifactId: artifact.id, fileName: file.name },
                                              `Published ${file.name} to redirector`,
                                              (res) =>
                                                typeof res.urlPath === "string"
                                                  ? `Available at https://${deliveryDomain || artifact.domain || "<domain>"}${res.urlPath}`
                                                  : undefined,
                                            )
                                          }
                                        >
                                          <Upload />
                                          Publish
                                        </Button>
                                      )}
                                      {canAct && (
                                        <Button
                                          type="button"
                                          size="sm"
                                          variant="default"
                                          disabled={busy !== null || !canDeliver}
                                          title={
                                            !file.published
                                              ? "Publish this file to the redirector first"
                                              : !targetProxmoxId
                                                ? "Choose a target VM"
                                                : !deliveryDomain
                                                  ? "Add an HTTPS redirector first"
                                                  : undefined
                                          }
                                          onClick={() =>
                                            file.published &&
                                            targetProxmoxId &&
                                            deliveryDomain &&
                                            void postAction(
                                              "deliver_payload",
                                              {
                                                artifactId: artifact.id,
                                                fileName: file.name,
                                                targetProxmoxId: Number(targetProxmoxId),
                                                domain: deliveryDomain,
                                              },
                                              `Delivery of ${file.name} sent for approval`,
                                              () => "Run it from the attacks list once white cell approves.",
                                            ).then((queued) => {
                                              if (queued) onDeliveryProposed?.()
                                            })
                                          }
                                        >
                                          Ask to deliver
                                        </Button>
                                      )}
                                    </div>
                                  </td>
                                </tr>
                              )
                            })}
                          </tbody>
                        </table>
                      </div>
                    </li>
                  ))}
                </ul>
              )}

              {canAct && data.artifacts.length > 0 && (
                <div className="grid gap-3 rounded-md border border-border p-3 md:grid-cols-2">
                  <div className="space-y-2">
                    <Label htmlFor="ri-target">Deliver to</Label>
                    <select
                      id="ri-target"
                      className={SELECT_CLASS}
                      value={targetProxmoxId}
                      disabled={busy !== null || data.targets.length === 0}
                      onChange={(e) => setTargetProxmoxId(e.target.value)}
                    >
                      {data.targets.length === 0 ? (
                        <option value="">This team has no VMs to deliver to</option>
                      ) : (
                        data.targets.map((target) => (
                          <option key={target.proxmoxId} value={String(target.proxmoxId)}>
                            {target.name}
                            {target.ip ? ` (${target.ip})` : ""}
                          </option>
                        ))
                      )}
                    </select>
                  </div>
                  <div className="space-y-2">
                    <Label htmlFor="ri-delivery-domain">From</Label>
                    <select
                      id="ri-delivery-domain"
                      className={SELECT_CLASS}
                      value={deliveryDomain}
                      disabled={busy !== null || httpsDomains.length === 0}
                      onChange={(e) => setDeliveryDomain(e.target.value)}
                    >
                      {httpsDomains.length === 0 ? (
                        <option value="">Add an HTTPS redirector first</option>
                      ) : (
                        httpsDomains.map((dom) => (
                          <option key={dom.domain} value={dom.domain}>
                            https://{dom.domain}/_dl/
                          </option>
                        ))
                      )}
                    </select>
                  </div>
                  <p className="text-muted-foreground md:col-span-2">
                    Saved to <code>C:\Users\Public\Downloads\</code> on Windows or <code>/tmp/</code> on Linux, then checked against its SHA256. LUX does not run it. White cell approves each delivery first, and defender hosts are left out.
                  </p>
                </div>
              )}
            </CardContent>
          </Card>
        </>
      )}
    </div>
  )
}
