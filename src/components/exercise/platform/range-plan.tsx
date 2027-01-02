"use client"

import { useCallback, useEffect, useState } from "react"
import { announceJobs, api, errorText, exerciseApi } from "@/components/exercise/platform/client"
import { SELECT_CLASS } from "@/components/exercise/select-class"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import { ConfirmBar } from "@/components/ui/confirm-bar"
import { Label } from "@/components/ui/label"
import { useConfirm } from "@/hooks/use-confirm"
import { cn } from "@/lib/core/utils"
import type { HotcloneSourceCheck, IngressView, ManifestLookup, ManifestSummary, SlotPlan } from "@/lib/exercise/platform/types"
import type { ExerciseSlot } from "@/lib/exercise/types"
import { statusSurface } from "@/lib/ui/status-colors"

type Seats = NonNullable<ManifestSummary["seats"]>

function Notice({ tone, children }: { tone: "warning" | "error" | "info"; children: React.ReactNode }) {
  return <div className={cn("rounded-md border px-3 py-2 text-xs", statusSurface(tone), "text-foreground")}>{children}</div>
}

function useLookup<T>(query: string | null): T | null {
  const [state, setState] = useState<{ query: string; data: T } | null>(null)
  useEffect(() => {
    if (!query) return
    let live = true
    api<T>(`/api/exercise/manifest?${query}`)
      .then((data) => live && setState({ query, data }))
      .catch(() => null)
    return () => {
      live = false
    }
  }, [query])
  return state && state.query === query ? state.data : null
}

function SeatSelect({ id, seats, value, onChange, disabled }: { id: string; seats: Seats; value: number; onChange: (n: number) => void; disabled?: boolean }) {
  return (
    <select id={id} className={cn(SELECT_CLASS, "h-9 w-24")} value={value} disabled={disabled} onChange={(e) => onChange(Number(e.target.value))}>
      {Array.from({ length: seats.max - seats.min + 1 }, (_, i) => seats.min + i).map((n) => (
        <option key={n} value={n}>
          {n}
        </option>
      ))}
    </select>
  )
}

const seatCost = (s: Seats) => `Each extra seat adds ${s.ramGb} GB RAM and ${s.cpus} vCPUs per team.`

/** Wizard field. Reports the extra resources so the capacity estimate includes them. */
export function AnalystSeatsField({ blueprintId, value, onChange }: { blueprintId: string; value: number; onChange: (n: number, extra: { ramGb: number; cpus: number } | null) => void }) {
  const lookup = useLookup<ManifestLookup>(blueprintId ? `blueprintId=${encodeURIComponent(blueprintId)}` : null)
  const seats = lookup?.manifest?.seats ?? null
  useEffect(() => {
    if (!lookup) return
    if (!seats) onChange(1, null)
    else onChange(Math.min(Math.max(value, seats.min), seats.max), { ramGb: seats.ramGb, cpus: seats.cpus })
    // Only a different blueprint resets the choice.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [lookup])
  return (
    <>
      {lookup?.problem && <Notice tone="warning">{lookup.problem}</Notice>}
      {seats && (
        <div className="space-y-1">
          <Label htmlFor="wiz-seats">Analyst seats per team</Label>
          <div className="flex flex-wrap items-center gap-3">
            <SeatSelect id="wiz-seats" seats={seats} value={value} onChange={(n) => onChange(n, { ramGb: seats.ramGb, cpus: seats.cpus })} />
            <p className="text-xs text-muted-foreground">{seatCost(seats)} Fixed once the range deploys.</p>
          </div>
        </div>
      )}
    </>
  )
}

export function CloneSourceNotice({ sourceId }: { sourceId: string }) {
  const check = useLookup<HotcloneSourceCheck>(sourceId ? `sourceId=${encodeURIComponent(sourceId)}` : null)
  if (!check) return null
  if (check.problem) return <Notice tone="error">{check.problem}</Notice>
  return (
    <div className="space-y-2">
      <p className="text-xs text-muted-foreground">
        After cloning, LUX reruns the roles that hold range addresses, then turns on testing mode. {check.seats} analyst {check.seats === 1 ? "seat" : "seats"} per team.
      </p>
      {check.warnings.map((w) => (
        <Notice key={w} tone="warning">
          {w}
        </Notice>
      ))}
    </div>
  )
}

interface PlanReply {
  plans: SlotPlan[]
  manifests: ManifestLookup[]
}

function usePlan(exerciseId: string, key: string) {
  const url = exerciseApi(exerciseId, "range-plan")
  const [data, setData] = useState<PlanReply | null>(null)
  const load = useCallback(
    async (fresh = false) => {
      try {
        setData(await api<PlanReply>(fresh ? `${url}?fresh=1` : url))
      } catch {
        // The rest of the page still works.
      }
    },
    [url],
  )
  useEffect(() => void load(), [load, key])
  return { url, data, load }
}

const slotsKey = (slots: ExerciseSlot[]) => slots.map((s) => `${s.id}:${s.status}:${s.blueprintId}`).join("|")

/** Shown above the tabs while a clone is being prepared or failed. */
export function PostCloneBanner({ exerciseId, slots, onChanged }: { exerciseId: string; slots: ExerciseSlot[]; onChanged: () => void }) {
  const { url, data, load } = usePlan(exerciseId, slotsKey(slots))
  const [error, setError] = useState<string | null>(null)
  const failed = (data?.plans ?? []).filter((p) => p.postClone === "failed")
  if (failed.length === 0) return null
  return (
    <div className="space-y-2">
      {failed.map((p) => (
        <div key={p.slotId} role="alert" className={cn("flex flex-wrap items-center justify-between gap-3 rounded-md border px-4 py-3 text-sm", statusSurface("error"), "text-foreground")}>
          <p className="min-w-0 flex-1 break-words">
            <strong>{slots.find((s) => s.id === p.slotId)?.name}: post-clone setup failed.</strong> {p.postCloneError?.replace(/\.?$/, ".")} Testing mode and snapshots stay off until it succeeds.
          </p>
          <Button
            type="button"
            size="sm"
            onClick={() => {
              setError(null)
              api(url, "POST", { action: "retry_post_clone", slotId: p.slotId })
                .then(() => {
                  announceJobs()
                  onChanged()
                  return load()
                })
                .catch((err) => setError(errorText(err)))
            }}
          >
            Retry post-clone setup
          </Button>
        </div>
      ))}
      {error && <p className="text-sm text-destructive">{error}</p>}
    </div>
  )
}

export function RangePlanCard({ exerciseId, slots, hasControlZone, onChanged }: { exerciseId: string; slots: ExerciseSlot[]; hasControlZone: boolean; onChanged?: () => void }) {
  const key = slotsKey(slots)
  const { url, data, load } = usePlan(exerciseId, key)
  const [ingress, setIngress] = useState<IngressView | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const { pendingAction, confirm, cancelConfirm, commitConfirm } = useConfirm()

  useEffect(() => {
    if (!hasControlZone) return
    api<IngressView>(`${url}?part=ingress`).then(setIngress).catch(() => null)
  }, [url, hasControlZone, key])

  async function act(body: unknown) {
    setBusy(true)
    setError(null)
    try {
      await api(url, "POST", body)
      announceJobs()
      onChanged?.()
      await load()
    } catch (err) {
      setError(errorText(err))
    } finally {
      setBusy(false)
    }
  }

  const manifests = data?.manifests ?? []
  const known = manifests.filter((m) => m.manifest || m.problem)
  if (!data || (known.length === 0 && !ingress?.available)) return null

  return (
    <Card>
      <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2 space-y-0">
        <div>
          <CardTitle className="text-base font-semibold">Range blueprint</CardTitle>
          <p className="text-xs text-muted-foreground">Read from the exercise manifest published with each blueprint.</p>
        </div>
        <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => void load(true)}>
          Check again
        </Button>
      </CardHeader>
      <CardContent className="space-y-4 text-sm">
        {error && (
          <p role="alert" className="text-destructive">
            {error}
          </p>
        )}
        {known.map(({ blueprintId, manifest, problem }) => (
          <div key={blueprintId} className="space-y-3">
            {problem && <Notice tone="warning">{problem}</Notice>}
            {manifest && (
              <>
                <p>
                  <span className="font-medium">{manifest.blueprint}</span> {manifest.version}
                  <span className="text-muted-foreground">
                    {" "}
                    · {manifest.resources.vms} VMs, {manifest.resources.ramGb} GB RAM, {manifest.resources.cpus} vCPUs per team
                  </span>
                </p>
                {manifest.seats && (
                  <div className="space-y-2">
                    <p className="font-medium">Analyst seats</p>
                    <p className="text-xs text-muted-foreground">{seatCost(manifest.seats)} Choose before deploying.</p>
                    <div className="flex flex-wrap gap-4">
                      {slots
                        .filter((s) => s.blueprintId === blueprintId)
                        .map((s) => {
                          const plan = data.plans.find((p) => p.slotId === s.id)
                          const editable = !s.hotcloneSourceId && (s.status === "not_deployed" || s.status === "error")
                          return (
                            <div key={s.id} className="flex items-center gap-2">
                              <Label htmlFor={`seats-${s.id}`} className="font-normal">
                                {s.name}
                              </Label>
                              {editable ? (
                                <SeatSelect id={`seats-${s.id}`} seats={manifest.seats!} value={plan?.analystSeats ?? 1} disabled={busy} onChange={(n) => void act({ action: "seats", slotId: s.id, seats: n })} />
                              ) : (
                                <span className="text-muted-foreground">{plan?.analystSeats ?? 1}</span>
                              )}
                            </div>
                          )
                        })}
                    </div>
                  </div>
                )}
                <details>
                  <summary className="cursor-pointer text-xs text-muted-foreground">
                    {manifest.vms.length} VMs and {manifest.markers.length} marker abilities, offered in Red operations when Caldera is used
                  </summary>
                  <ul className="mt-2 grid gap-1 text-xs sm:grid-cols-2">
                    {manifest.vms.map((v) => (
                      <li key={v.name}>
                        <span className="font-mono">{v.name}</span> <span className="text-muted-foreground">{v.cell} · {v.zone} · {v.role}{v.targetable ? "" : " · not a target"}</span>
                      </li>
                    ))}
                  </ul>
                  <ul className="mt-3 space-y-1 text-xs">
                    {manifest.markers.map((m) => (
                      <li key={m.key}>
                        {m.name} <span className="font-mono text-muted-foreground">{m.abilityId}</span>
                        <span className="block text-muted-foreground">{m.runFrom ? `Runs from ${m.runFrom} · ` : ""}{m.checks.join(" / ")}</span>
                      </li>
                    ))}
                  </ul>
                </details>
              </>
            )}
          </div>
        ))}
        {hasControlZone && ingress?.available && (
          <div className="space-y-2 border-t border-border pt-4">
            <p className="font-medium">Control Zone access</p>
            <p className="text-xs text-muted-foreground">
              {ingress.restricted ? `Only ${ingress.sources.join(", ")} can reach Caldera. Teams deployed later are added.` : "Any range on this Ludus host can reach the Caldera agent port."} Changing this redeploys the Control Zone network.
            </p>
            {ingress.blocked && <p className="text-xs text-muted-foreground">{ingress.blocked}</p>}
            <div className="flex flex-wrap gap-2">
              <Button type="button" size="sm" variant="outline" disabled={busy || !!ingress.blocked || ingress.teamSources.length === 0} onClick={() => confirm(`Admit only ${ingress.teamSources.join(", ")} to the Control Zone?`, () => void act({ action: "ingress", restrict: true }))}>
                {ingress.restricted ? "Update team list" : "Limit to team ranges"}
              </Button>
              {ingress.restricted && (
                <Button type="button" size="sm" variant="ghost" disabled={busy || !!ingress.blocked} onClick={() => confirm("Admit every range to the Control Zone again?", () => void act({ action: "ingress", restrict: false }))}>
                  Allow all ranges
                </Button>
              )}
            </div>
            <ConfirmBar pending={pendingAction} onConfirm={commitConfirm} onCancel={cancelConfirm} />
          </div>
        )}
      </CardContent>
    </Card>
  )
}

interface Scope {
  mode: "token" | "password" | "none"
  identity: string
  ok: boolean
  problems: string[]
  warnings: string[]
  pools: string[]
}

export function ProxmoxScopeNotice() {
  const [scope, setScope] = useState<Scope | null>(null)
  useEffect(() => {
    api<Scope>("/api/exercise/proxmox-scope").then(setScope).catch(() => null)
  }, [])
  if (!scope) return null
  const who = scope.mode === "token" ? `Proxmox token ${scope.identity}` : scope.mode === "password" ? `Proxmox login ${scope.identity}` : "Proxmox access"
  return (
    <div className="space-y-2" aria-label="Proxmox access">
      {scope.problems.map((p) => (
        <Notice key={p} tone="error">
          <strong>{who}:</strong> {p}
        </Notice>
      ))}
      {scope.warnings.map((w) => (
        <Notice key={w} tone={scope.mode === "password" ? "info" : "warning"}>
          <strong>{who}:</strong> {w}
        </Notice>
      ))}
      {scope.ok && scope.warnings.length === 0 && (
        <p className="text-xs text-muted-foreground">
          {who} is scoped{scope.pools.length > 0 ? ` to ${scope.pools.join(", ")}` : ""}.
        </p>
      )}
    </div>
  )
}
