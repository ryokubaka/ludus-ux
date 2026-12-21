"use client"

import { useCallback, useEffect, useMemo, useState } from "react"
import { useQuery } from "@tanstack/react-query"
import { useRouter } from "next/navigation"
import {
  AlertTriangle,
  ArrowLeft,
  Check,
  ChevronLeft,
  ChevronRight,
  Loader2,
  MemoryStick,
  Monitor,
  Package,
  Play,
  Puzzle,
  Server,
  Shield,
  Terminal,
  Zap,
} from "lucide-react"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { Checkbox } from "@/components/ui/checkbox"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Separator } from "@/components/ui/separator"
import { NetworkRulesEditor } from "@/components/range/network-rules-editor"
import { HotcloneReadyBadge, useHotcloneReadyCatalog } from "@/components/hotclone/hotclone-ready-catalog"
import { HotcloneDeployProgress, describeDeployTarget } from "@/components/hotclone/hotclone-deploy-dialog"
import { useToast } from "@/hooks/use-toast"
import type { GoadCatalog, GoadExtensionDef } from "@/lib/core/types"
import { cn } from "@/lib/core/utils"
import { listTargetRanges } from "@/lib/hotclone/client"
import { HOTCLONE_SOURCE_RANGE_ID, HOTCLONE_TARGET_RANGE_ID } from "@/lib/hotclone/constants"
import { deployRequestForHotcloneReady } from "@/lib/hotclone/deploy-request"
import type {
  HotcloneDeployRequest,
  HotcloneJob,
  HotcloneReadyItem,
  HotcloneTargetRangesResponse,
} from "@/lib/hotclone/types"
import { useRange } from "@/lib/range/range-context"
import { extractNetworkSection, injectNetworkRules, type NetworkRule } from "@/lib/range/network-rules"
import { useEffectiveScopeTag } from "@/lib/session/effective-scope-context"
import { STALE } from "@/lib/ui/query-client"
import { queryKeys } from "@/lib/ui/query-keys"
import { statusBadge, statusSurface } from "@/lib/ui/status-colors"

function formatRam(mb: number): string {
  if (!mb || mb <= 0) return "—"
  const gb = mb / 1024
  return gb >= 1 ? `${gb % 1 === 0 ? gb.toFixed(0) : gb.toFixed(1)} GB` : `${mb} MB`
}

function defaultRangeIdFor(item: HotcloneReadyItem): string {
  const base = (item.goadLab || item.label || "range")
    .replace(/[^A-Za-z0-9]+/g, "-")
    .replace(/^[^A-Za-z]+/, "")
    .replace(/-+/g, "-")
    .replace(/-$/, "")
    .slice(0, 14)
  const suffix = Math.random().toString(36).slice(2, 6).toUpperCase()
  const prefix = base && !/^HC/i.test(base) ? base : "Lab"
  return `${prefix}-${suffix}`
}

export function HotcloneReadyWizard({
  onBackToMethods,
}: {
  onBackToMethods: () => void
}) {
  const router = useRouter()
  const { toast } = useToast()
  const scopeTag = useEffectiveScopeTag()
  const { refreshRanges, selectRange } = useRange()
  const readyQuery = useHotcloneReadyCatalog(true)

  const targetRangesQuery = useQuery<HotcloneTargetRangesResponse>({
    queryKey: queryKeys.hotcloneTargets(scopeTag),
    queryFn: () => listTargetRanges(),
    staleTime: 0,
    refetchOnMount: "always",
    refetchOnWindowFocus: true,
    retry: 1,
  })
  const ownedRanges = useMemo(() => targetRangesQuery.data?.ranges ?? [], [targetRangesQuery.data])

  const items = useMemo(() => readyQuery.data?.items ?? [], [readyQuery.data])
  const pluginReady = readyQuery.data?.pluginReady ?? false

  const [kindFilter, setKindFilter] = useState<"all" | "goad" | "blueprint">("all")
  const [selectedId, setSelectedId] = useState<string>("")
  const selectedItem = useMemo(
    () => items.find((i) => i.id === selectedId) ?? null,
    [items, selectedId],
  )

  // Step index: 0 Select Source, 1 Target Range, 2 Extensions (GOAD only), 3 Firewall Rules, 4 Review & Deploy
  const [step, setStep] = useState(0)

  // Target range state
  const [rangeMode, setRangeMode] = useState<"new" | "existing">("new")
  const [rangeName, setRangeName] = useState("")
  const [rangeId, setRangeId] = useState("")
  const [rangeDesc, setRangeDesc] = useState("")
  const [selectedExistingRange, setSelectedExistingRange] = useState("")
  const [overwriteConfirmed, setOverwriteConfirmed] = useState(false)

  // Clear existing-range selection when switching effective user / impersonation scope.
  useEffect(() => {
    setSelectedExistingRange("")
    setOverwriteConfirmed(false)
  }, [scopeTag])

  // Extensions state (GOAD sources only)
  const [extraExtensions, setExtraExtensions] = useState<Set<string>>(() => new Set())

  // Firewall rules state
  const [networkRules, setNetworkRules] = useState<NetworkRule[]>([])

  // Active deploy request
  const [deployRequest, setDeployRequest] = useState<HotcloneDeployRequest | null>(null)

  const filteredItems = useMemo(() => {
    if (kindFilter === "all") return items
    return items.filter((i) => i.kind === kindFilter)
  }, [items, kindFilter])

  const isGoad = selectedItem?.kind === "goad"
  const includedExtSet = useMemo(
    () => new Set(selectedItem?.goadExtensions ?? []),
    [selectedItem],
  )

  // Shared cached GOAD catalog query (enabled only when a GOAD Hot Clone source is chosen).
  const goadCatalogQuery = useQuery<GoadCatalog>({
    queryKey: queryKeys.goadCatalog(scopeTag),
    queryFn: async () => {
      const res = await fetch("/api/goad/catalog")
      if (!res.ok) throw new Error(`Could not load GOAD catalog (HTTP ${res.status}).`)
      const data = (await res.json()) as GoadCatalog | null
      if (!data?.configured) throw new Error("GOAD is not configured on this server.")
      return data
    },
    enabled: isGoad,
    staleTime: STALE.long,
    retry: 1,
  })
  const goadCatalog = goadCatalogQuery.data ?? null
  const goadCatalogLoading = isGoad && goadCatalogQuery.isPending
  const goadCatalogError =
    isGoad && goadCatalogQuery.isError
      ? goadCatalogQuery.error instanceof Error
        ? goadCatalogQuery.error.message
        : "Could not load GOAD extensions."
      : null
  const retryGoadCatalog = () => {
    void goadCatalogQuery.refetch()
  }

  const compatExtensions: GoadExtensionDef[] = useMemo(() => {
    if (!isGoad || !selectedItem?.goadLab) return []
    return (goadCatalog?.extensions ?? []).filter(
      (ext) => ext.compatibility.includes("*") || ext.compatibility.includes(selectedItem.goadLab!),
    )
  }, [goadCatalog, isGoad, selectedItem?.goadLab])

  const selectedExtraList = useMemo(
    () => [...extraExtensions].filter((e) => !includedExtSet.has(e)).sort(),
    [extraExtensions, includedExtSet],
  )

  const selectedExistingRangeObj = useMemo(() => {
    if (rangeMode !== "existing" || !selectedExistingRange) return null
    return ownedRanges.find((r) => r.rangeId === selectedExistingRange) ?? null
  }, [ownedRanges, rangeMode, selectedExistingRange])

  const selectedExistingBusy =
    selectedExistingRangeObj != null &&
    (selectedExistingRangeObj.rangeState === "DEPLOYING" ||
      selectedExistingRangeObj.rangeState === "WAITING" ||
      selectedExistingRangeObj.rangeState === "DESTROYING")
  const selectedExistingTesting = selectedExistingRangeObj?.testingEnabled === true
  const existingRangeHasVms = (selectedExistingRangeObj?.vmCount ?? 0) > 0

  const steps = useMemo(
    () =>
      isGoad
        ? ["Select Hot Clone", "Target Range", "Extensions", "Firewall Rules", "Review & Deploy"]
        : ["Select Hot Clone", "Target Range", "Firewall Rules", "Review & Deploy"],
    [isGoad],
  )

  // Logical step keys so Blueprint cleanly skips Extensions
  const logicalStep = isGoad
    ? (["select", "range", "extensions", "firewall", "review"] as const)[step]
    : (["select", "range", "firewall", "review"] as const)[step]

  const chooseSource = (item: HotcloneReadyItem) => {
    setSelectedId(item.id)
    setExtraExtensions(new Set())
    const generated = defaultRangeIdFor(item)
    setRangeId(generated)
    setRangeName(item.label.slice(0, 64))
    setRangeDesc("")
  }

  const toggleExtraExt = (name: string) => {
    if (includedExtSet.has(name)) return
    setExtraExtensions((prev) => {
      const next = new Set(prev)
      if (next.has(name)) next.delete(name)
      else next.add(name)
      return next
    })
  }

  const handleStartDeploy = () => {
    if (!selectedItem) return
    const targetId = rangeMode === "existing" ? selectedExistingRange : rangeId
    const networkSnapshot =
      networkRules.length > 0 ? extractNetworkSection(injectNetworkRules("", networkRules)) : null
    try {
      setDeployRequest(
        deployRequestForHotcloneReady({
          sourceId: selectedItem.id,
          rangeMode,
          rangeId: targetId,
          name: rangeName.trim() || targetId,
          description: rangeDesc.trim() || undefined,
          networkRules: networkSnapshot,
          extraGoadExtensions: isGoad ? selectedExtraList : undefined,
        }),
      )
    } catch (err) {
      toast({
        variant: "destructive",
        title: "Cannot start Hot Clone deploy",
        description: err instanceof Error ? err.message : String(err),
      })
    }
  }

  const handleSucceeded = useCallback(
    (job: HotcloneJob) => {
      if (job.targetRangeId) selectRange(job.targetRangeId)
      void refreshRanges()
      if (selectedItem?.kind === "goad" && job.goadInstanceId) {
        router.push(`/goad/${encodeURIComponent(job.goadInstanceId)}?tab=deploy`)
        return
      }
      router.push("/")
    },
    [refreshRanges, router, selectRange, selectedItem?.kind],
  )

  const trimmedRangeId = rangeId.trim()
  const rangeIdError = useMemo(() => {
    if (rangeMode !== "new" || !trimmedRangeId) return null
    if (HOTCLONE_SOURCE_RANGE_ID.test(trimmedRangeId)) {
      return "Range IDs like HC1A2B3C are reserved for Hot Clone sources."
    }
    if (!HOTCLONE_TARGET_RANGE_ID.test(trimmedRangeId)) {
      return "Start with a letter and use 2 to 32 letters, digits, hyphens, or underscores."
    }
    return null
  }, [rangeMode, trimmedRangeId])

  const effectiveRangeName = (rangeName.trim() || trimmedRangeId).trim()
  const rangeNameError = useMemo(() => {
    if (rangeMode !== "new") return null
    if (rangeName.trim().length > 64 || /[\u0000-\u001f\u007f]/.test(rangeName)) {
      return "Range name must be 1 to 64 characters with no control characters."
    }
    return null
  }, [rangeMode, rangeName])

  const rangeDescError = useMemo(() => {
    if (rangeMode !== "new") return null
    if (rangeDesc.length > 500 || /[\u0000-\u0008\u000b-\u001f\u007f]/.test(rangeDesc)) {
      return "Description must be at most 500 characters."
    }
    return null
  }, [rangeDesc, rangeMode])

  const canProceedRange =
    rangeMode === "new"
      ? trimmedRangeId.length >= 2 &&
        !rangeIdError &&
        effectiveRangeName.length >= 1 &&
        effectiveRangeName.length <= 64 &&
        !rangeNameError &&
        !rangeDescError
      : selectedExistingRangeObj != null && !selectedExistingBusy && !selectedExistingTesting

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between gap-3">
        <Button variant="ghost" size="sm" onClick={onBackToMethods} disabled={!!deployRequest} className="gap-1.5">
          <ArrowLeft className="h-3.5 w-3.5" />
          Back to Config Method
        </Button>
        <div className="flex flex-wrap items-center gap-1.5">
          {steps.map((label, idx) => (
            <div key={label} className="flex items-center gap-1.5">
              <span
                className={cn(
                  "inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-xs",
                  idx === step
                    ? "border-primary bg-primary/10 font-medium text-primary"
                    : idx < step
                      ? "border-border bg-muted/50 text-foreground"
                      : "border-border text-muted-foreground",
                )}
              >
                <span>{idx + 1}.</span>
                <span>{label}</span>
              </span>
              {idx < steps.length - 1 ? <ChevronRight className="h-3 w-3 text-muted-foreground" /> : null}
            </div>
          ))}
        </div>
      </div>

      {/* Step: Select Hot Clone */}
      {logicalStep === "select" && (
        <Card>
          <CardHeader className="pb-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <CardTitle className="text-base font-semibold">Select a Hot Clone Ready lab</CardTitle>
                <CardDescription>
                  Pre-built warm sources clone in about a minute instead of building VMs from scratch.
                </CardDescription>
              </div>
              <div className="flex items-center gap-1">
                {(["all", "goad", "blueprint"] as const).map((k) => (
                  <Button
                    key={k}
                    size="sm"
                    variant={kindFilter === k ? "default" : "outline"}
                    className="h-7 px-2.5 text-xs"
                    onClick={() => setKindFilter(k)}
                  >
                    {k === "all" ? `All (${items.length})` : k === "goad" ? "GOAD" : "Ludus Ranges"}
                  </Button>
                ))}
              </div>
            </div>
          </CardHeader>
          <CardContent className="space-y-3">
            {readyQuery.isLoading ? (
              <div className="flex items-center gap-2 py-8 justify-center text-sm text-muted-foreground">
                <Loader2 className="h-4 w-4 animate-spin" />
                Loading Hot Clone Ready labs…
              </div>
            ) : !pluginReady ? (
              <div className={cn("rounded-md border p-4 text-sm", statusSurface("warning"), "text-foreground")}>
                Hot Clone is not ready on the Ludus host. Ask an administrator to install or check pve-hotclone in Settings → Host Tools.
              </div>
            ) : filteredItems.length === 0 ? (
              <div className="rounded-md border border-border p-6 text-center text-sm text-muted-foreground">
                No Hot Clone Ready {kindFilter === "all" ? "sources" : kindFilter === "goad" ? "GOAD labs" : "Ludus ranges"} are available right now.
              </div>
            ) : (
              <div className="grid gap-3 md:grid-cols-2">
                {filteredItems.map((item) => {
                  const active = item.id === selectedId
                  return (
                    <button
                      key={item.id}
                      type="button"
                      onClick={() => chooseSource(item)}
                      className={cn(
                        "flex flex-col gap-2.5 rounded-lg border p-3.5 text-left transition-colors",
                        active
                          ? "border-primary bg-primary/5 ring-1 ring-primary"
                          : "border-border bg-card hover:border-primary/50 hover:bg-muted/30",
                      )}
                    >
                      <div className="flex items-start justify-between gap-2">
                        <div className="min-w-0">
                          <div className="flex flex-wrap items-center gap-1.5">
                            {item.kind === "goad" ? (
                              <Terminal className="h-3.5 w-3.5 text-primary shrink-0" />
                            ) : (
                              <Package className="h-3.5 w-3.5 text-primary shrink-0" />
                            )}
                            <span className="font-semibold text-sm truncate">{item.label}</span>
                          </div>
                          <p className="text-xs text-muted-foreground mt-0.5">
                            {item.kind === "goad"
                              ? `GOAD lab: ${item.goadLab}`
                              : item.blueprintId
                                ? `Blueprint: ${item.blueprintId}`
                                : "Ludus Range"}
                          </p>
                        </div>
                        <div className="flex flex-wrap items-center gap-1 shrink-0">
                          <HotcloneReadyBadge />
                          {!item.published ? (
                            <Badge variant="outline" className={cn("text-[10px]", statusBadge("neutral"))}>
                              Admin only
                            </Badge>
                          ) : null}
                        </div>
                      </div>

                      <div className="flex flex-wrap items-center gap-3 text-xs text-muted-foreground">
                        <span className="inline-flex items-center gap-1">
                          <Server className="h-3 w-3" />
                          {item.vmCount} {item.vmCount === 1 ? "VM" : "VMs"}
                        </span>
                        <span className="inline-flex items-center gap-1">
                          <MemoryStick className="h-3 w-3" />
                          {formatRam(item.ramMb)}
                        </span>
                        {item.vlans.length > 0 ? (
                          <span>VLANs: {item.vlans.join(", ")}</span>
                        ) : null}
                      </div>

                      {item.kind === "goad" ? (
                        <div className="flex flex-wrap items-center gap-1">
                          <span className="text-[11px] text-muted-foreground mr-1">Included extensions:</span>
                          {item.goadExtensions.length > 0 ? (
                            item.goadExtensions.map((ext) => (
                              <Badge key={ext} variant="outline" className={cn("text-[10px]", statusBadge("info"))}>
                                {ext}
                              </Badge>
                            ))
                          ) : (
                            <span className="text-[11px] text-muted-foreground">Base lab (add extensions next)</span>
                          )}
                        </div>
                      ) : null}

                      {item.vms.length > 0 ? (
                        <div className="rounded border border-border/70 bg-background/60 p-2 space-y-1">
                          <p className="text-[11px] font-medium text-muted-foreground">Included machines</p>
                          <div className="space-y-0.5">
                            {item.vms.map((vm) => (
                              <div key={`${item.id}-${vm.name}`} className="flex items-center justify-between gap-2 text-xs">
                                <span className="inline-flex items-center gap-1.5 min-w-0 truncate">
                                  <Monitor className="h-3 w-3 shrink-0 text-muted-foreground" />
                                  <span className="font-mono truncate">{vm.name}</span>
                                  {vm.role ? (
                                    <Badge variant="outline" className="text-[10px] py-0 px-1">
                                      {vm.role}
                                    </Badge>
                                  ) : null}
                                </span>
                                <span className="text-[11px] text-muted-foreground shrink-0">
                                  {vm.os === "windows" ? "Windows" : vm.os === "linux" ? "Linux" : "VM"}
                                  {vm.vlan != null ? ` · VLAN ${vm.vlan}` : ""}
                                  {vm.ramMb > 0 ? ` · ${formatRam(vm.ramMb)}` : ""}
                                </span>
                              </div>
                            ))}
                          </div>
                        </div>
                      ) : null}
                    </button>
                  )
                })}
              </div>
            )}

            <div className="flex justify-end pt-2">
              <Button disabled={!selectedItem} onClick={() => setStep(1)} className="gap-1.5">
                Continue
                <ChevronRight className="h-4 w-4" />
              </Button>
            </div>
          </CardContent>
        </Card>
      )}

      {/* Step: Target Range */}
      {logicalStep === "range" && selectedItem && (
        <Card>
          <CardHeader className="pb-3">
            <CardTitle className="text-base font-semibold">Choose target range</CardTitle>
            <CardDescription>
              Pick a new range (recommended) or an existing range you own to receive the cloned VMs.
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            <div className="grid grid-cols-2 gap-3">
              <button
                type="button"
                onClick={() => {
                  setRangeMode("new")
                  setOverwriteConfirmed(false)
                }}
                className={cn(
                  "rounded-lg border p-3 text-left transition-colors",
                  rangeMode === "new" ? "border-primary bg-primary/5" : "border-border hover:bg-muted/30",
                )}
              >
                <p className="font-medium text-sm">Create new range</p>
                <p className="text-xs text-muted-foreground">LUX creates a fresh isolated Ludus range and network.</p>
              </button>
              <button
                type="button"
                onClick={() => {
                  setRangeMode("existing")
                  setOverwriteConfirmed(false)
                }}
                className={cn(
                  "rounded-lg border p-3 text-left transition-colors",
                  rangeMode === "existing" ? "border-primary bg-primary/5" : "border-border hover:bg-muted/30",
                )}
              >
                <p className="font-medium text-sm">Use existing range</p>
                <p className="text-xs text-muted-foreground">Overwrite one of your existing ranges. Existing VMs in it will be destroyed.</p>
              </button>
            </div>

            {rangeMode === "new" ? (
              <div className="grid gap-3 sm:grid-cols-2">
                <div className="space-y-1.5">
                  <Label htmlFor="hc-ready-range-id">Range ID</Label>
                  <Input
                    id="hc-ready-range-id"
                    value={rangeId}
                    maxLength={32}
                    onChange={(e) => setRangeId(e.target.value)}
                    placeholder="e.g. Lab-A1B2"
                  />
                  {rangeIdError ? (
                    <p className="text-xs text-destructive">{rangeIdError}</p>
                  ) : null}
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="hc-ready-range-name">Range name</Label>
                  <Input
                    id="hc-ready-range-name"
                    value={rangeName}
                    maxLength={64}
                    onChange={(e) => setRangeName(e.target.value)}
                    placeholder="Display name"
                  />
                  {rangeNameError ? (
                    <p className="text-xs text-destructive">{rangeNameError}</p>
                  ) : null}
                </div>
                <div className="space-y-1.5 sm:col-span-2">
                  <Label htmlFor="hc-ready-range-desc">Description (optional)</Label>
                  <Input
                    id="hc-ready-range-desc"
                    value={rangeDesc}
                    maxLength={500}
                    onChange={(e) => setRangeDesc(e.target.value)}
                    placeholder="Notes about this deployment"
                  />
                  {rangeDescError ? (
                    <p className="text-xs text-destructive">{rangeDescError}</p>
                  ) : null}
                </div>
              </div>
            ) : (
              <div className="space-y-2.5">
                <Label htmlFor="hc-ready-existing">Existing range</Label>
                {targetRangesQuery.isLoading ? (
                  <div className="flex items-center gap-2 py-3 text-sm text-muted-foreground">
                    <Loader2 className="h-4 w-4 animate-spin" />
                    Loading your ranges…
                  </div>
                ) : targetRangesQuery.isError ? (
                  <div className="flex items-center justify-between gap-3 rounded-md border border-border bg-muted/30 p-3 text-sm">
                    <span className="text-muted-foreground">
                      {targetRangesQuery.error instanceof Error
                        ? targetRangesQuery.error.message
                        : "Could not load your ranges."}
                    </span>
                    <Button type="button" variant="outline" size="sm" onClick={() => void targetRangesQuery.refetch()}>
                      Retry
                    </Button>
                  </div>
                ) : ownedRanges.length === 0 ? (
                  <p className="text-sm text-muted-foreground">
                    You have no existing ranges available to overwrite. Create a new range instead.
                  </p>
                ) : (
                  <select
                    id="hc-ready-existing"
                    value={selectedExistingRangeObj ? selectedExistingRangeObj.rangeId : ""}
                    onChange={(e) => {
                      setSelectedExistingRange(e.target.value)
                      setOverwriteConfirmed(false)
                    }}
                    className="flex h-10 w-full rounded-md border border-input bg-background px-3 py-2 text-sm ring-offset-background focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    <option value="">Select a range…</option>
                    {ownedRanges.map((r) => {
                      const vmText = r.routerOnly
                        ? "0 VMs (router only)"
                        : `${r.vmCount} ${r.vmCount === 1 ? "VM" : "VMs"}`
                      const stateNote = r.testingEnabled
                        ? " · testing mode"
                        : r.rangeState === "DEPLOYING" || r.rangeState === "WAITING" || r.rangeState === "DESTROYING"
                          ? ` · ${r.rangeState}`
                          : ""
                      return (
                        <option key={r.rangeId} value={r.rangeId}>
                          {r.rangeId} {r.name && r.name !== r.rangeId ? `(${r.name})` : ""} — {vmText}{stateNote}
                        </option>
                      )
                    })}
                  </select>
                )}
                {selectedExistingBusy && selectedExistingRangeObj ? (
                  <p className="text-sm text-destructive">
                    Range {selectedExistingRangeObj.rangeId} is busy ({selectedExistingRangeObj.rangeState}). Wait for it to finish or choose another range.
                  </p>
                ) : selectedExistingTesting && selectedExistingRangeObj ? (
                  <p className="text-sm text-destructive">
                    Range {selectedExistingRangeObj.rangeId} is in testing mode. Stop testing mode before overwriting it.
                  </p>
                ) : existingRangeHasVms && selectedExistingRangeObj ? (
                  <div className={cn("flex items-start gap-2.5 rounded-md border p-3 text-sm", statusSurface("warning"), "text-foreground")}>
                    <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5" />
                    <div className="space-y-0.5 text-xs">
                      <p className="font-medium">
                        All existing VMs in {selectedExistingRangeObj.rangeId} will be destroyed
                      </p>
                      <p className="text-muted-foreground">
                        This range currently has {selectedExistingRangeObj.vmCount} deployed{" "}
                        {selectedExistingRangeObj.vmCount === 1 ? "VM" : "VMs"}. Deploying from this Hot Clone will destroy its existing VMs and overwrite its configuration before cloning. This cannot be undone.
                      </p>
                    </div>
                  </div>
                ) : null}
              </div>
            )}

            <div className="flex justify-between pt-2">
              <Button variant="outline" onClick={() => setStep(0)} className="gap-1.5">
                <ChevronLeft className="h-4 w-4" />
                Back
              </Button>
              <Button disabled={!canProceedRange} onClick={() => setStep(2)} className="gap-1.5">
                Continue
                <ChevronRight className="h-4 w-4" />
              </Button>
            </div>
          </CardContent>
        </Card>
      )}

      {/* Step: Extensions (GOAD only) */}
      {logicalStep === "extensions" && selectedItem && isGoad && (
        <Card>
          <CardHeader className="pb-3">
            <CardTitle className="text-base font-semibold flex items-center gap-2">
              <Puzzle className="h-4 w-4 text-primary" />
              Extensions for {selectedItem.goadLab}
            </CardTitle>
            <CardDescription>
              Extensions already in this Hot Clone deploy immediately. Additional extensions install via GOAD after the clone finishes.
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            {selectedExtraList.length > 0 ? (
              <div className={cn("flex items-start gap-2.5 rounded-md border p-3 text-sm", statusSurface("warning"), "text-foreground")}>
                <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5" />
                <div className="space-y-0.5">
                  <p className="font-medium">Deployment will take longer with additional extensions</p>
                  <p className="text-xs text-muted-foreground">
                    {selectedExtraList.join(", ")} {selectedExtraList.length === 1 ? "is" : "are"} not included in this Hot Clone set.
                    LUX will instant-clone the base lab first (~1 minute), then run GOAD to install and provision the extra {selectedExtraList.length === 1 ? "extension" : "extensions"}.
                  </p>
                </div>
              </div>
            ) : null}

            {goadCatalogLoading ? (
              <div className="flex items-center gap-2 py-6 justify-center text-sm text-muted-foreground">
                <Loader2 className="h-4 w-4 animate-spin" />
                Loading compatible GOAD extensions…
              </div>
            ) : goadCatalogError ? (
              <div className="flex items-center justify-between gap-3 rounded-md border border-border bg-muted/30 p-3 text-sm">
                <span className="text-muted-foreground">{goadCatalogError}</span>
                <Button type="button" variant="outline" size="sm" onClick={retryGoadCatalog}>
                  Retry
                </Button>
              </div>
            ) : compatExtensions.length === 0 ? (
              <p className="text-sm text-muted-foreground">No extensions are listed for {selectedItem.goadLab}.</p>
            ) : (
              <div className="grid gap-2 sm:grid-cols-2">
                {compatExtensions.map((ext) => {
                  const inHotclone = includedExtSet.has(ext.name)
                  const checked = inHotclone || extraExtensions.has(ext.name)
                  return (
                    <label
                      key={ext.name}
                      className={cn(
                        "flex items-start gap-2.5 rounded-md border p-3 transition-colors",
                        inHotclone
                          ? "border-border bg-muted/30 cursor-default"
                          : checked
                            ? "border-primary bg-primary/5 cursor-pointer"
                            : "border-border hover:bg-muted/20 cursor-pointer",
                      )}
                    >
                      <Checkbox
                        checked={checked}
                        disabled={inHotclone}
                        onCheckedChange={() => toggleExtraExt(ext.name)}
                        className="mt-0.5"
                      />
                      <div className="min-w-0 flex-1 space-y-1">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="font-medium text-sm">{ext.name}</span>
                          {inHotclone ? (
                            <Badge variant="outline" className={cn("text-[10px]", statusBadge("success"))}>
                              Included in Hot Clone
                            </Badge>
                          ) : checked ? (
                            <Badge variant="outline" className={cn("text-[10px]", statusBadge("warning"))}>
                              Installs after clone (slower)
                            </Badge>
                          ) : (
                            <Badge variant="outline" className={cn("text-[10px]", statusBadge("neutral"))}>
                              Not in Hot Clone
                            </Badge>
                          )}
                        </div>
                        {ext.description ? (
                          <p className="text-xs text-muted-foreground">{ext.description}</p>
                        ) : null}
                      </div>
                    </label>
                  )
                })}
              </div>
            )}

            <div className="flex justify-between pt-2">
              <Button variant="outline" onClick={() => setStep(1)} className="gap-1.5">
                <ChevronLeft className="h-4 w-4" />
                Back
              </Button>
              <Button onClick={() => setStep(3)} className="gap-1.5">
                Continue
                <ChevronRight className="h-4 w-4" />
              </Button>
            </div>
          </CardContent>
        </Card>
      )}

      {/* Step: Firewall Rules */}
      {logicalStep === "firewall" && selectedItem && (
        <Card>
          <CardHeader className="pb-3">
            <CardTitle className="text-base font-semibold flex items-center gap-2">
              <Shield className="h-4 w-4 text-primary" />
              Firewall rules (optional)
            </CardTitle>
            <CardDescription>
              Add custom Ludus network firewall rules applied during the target range network setup, or leave empty to keep the source defaults.
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            <NetworkRulesEditor
              rules={networkRules}
              onChange={setNetworkRules}
              availableVlans={selectedItem.vlans.length > 0 ? selectedItem.vlans : [10]}
            />
            <div className="flex justify-between pt-2">
              <Button variant="outline" onClick={() => setStep(step - 1)} className="gap-1.5">
                <ChevronLeft className="h-4 w-4" />
                Back
              </Button>
              <Button onClick={() => setStep(step + 1)} className="gap-1.5">
                Continue
                <ChevronRight className="h-4 w-4" />
              </Button>
            </div>
          </CardContent>
        </Card>
      )}

      {/* Step: Review & Deploy */}
      {logicalStep === "review" && selectedItem && (
        <Card>
          <CardHeader className="pb-3">
            <CardTitle className="text-base font-semibold flex items-center gap-2">
              <Zap className="h-4 w-4 text-primary" />
              Review &amp; Deploy from Hot Clone
            </CardTitle>
            <CardDescription>
              Confirm the Hot Clone source, target range, and options before starting.
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            {deployRequest ? (
              <div className="space-y-3">
                <p className="text-xs text-muted-foreground">{describeDeployTarget(deployRequest)}</p>
                <HotcloneDeployProgress
                  request={deployRequest}
                  onSucceeded={handleSucceeded}
                  onClose={() => setDeployRequest(null)}
                />
              </div>
            ) : (
              <>
                <div className="rounded-md border border-border bg-muted/20 p-3.5 space-y-2.5 text-sm">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="font-semibold">{selectedItem.label}</span>
                    <HotcloneReadyBadge detail={`${selectedItem.vmCount} VMs · ${formatRam(selectedItem.ramMb)}`} />
                  </div>
                  <Separator />
                  <dl className="grid grid-cols-[max-content_1fr] gap-x-6 gap-y-1.5 text-xs">
                    <dt className="text-muted-foreground">Type</dt>
                    <dd>
                      {isGoad
                        ? `GOAD (${selectedItem.goadLab})`
                        : selectedItem.blueprintId
                          ? `Blueprint (${selectedItem.blueprintId})`
                          : "Ludus Range"}
                    </dd>
                    <dt className="text-muted-foreground">Target range</dt>
                    <dd className="font-mono">
                      {rangeMode === "existing" ? selectedExistingRange : `${rangeId} (${rangeName || rangeId})`}
                    </dd>
                    <dt className="text-muted-foreground">Machines</dt>
                    <dd>
                      {selectedItem.vms.length > 0
                        ? selectedItem.vms.map((v) => v.name).join(", ")
                        : `${selectedItem.vmCount} VMs`}
                    </dd>
                    {isGoad ? (
                      <>
                        <dt className="text-muted-foreground">Hot Clone extensions</dt>
                        <dd>{selectedItem.goadExtensions.length > 0 ? selectedItem.goadExtensions.join(", ") : "Base lab"}</dd>
                        {selectedExtraList.length > 0 ? (
                          <>
                            <dt className="text-muted-foreground">Additional extensions</dt>
                            <dd>{selectedExtraList.join(", ")} (installed via GOAD after clone)</dd>
                          </>
                        ) : null}
                      </>
                    ) : null}
                    <dt className="text-muted-foreground">Firewall rules</dt>
                    <dd>{networkRules.length > 0 ? `${networkRules.length} custom rule(s)` : "Source defaults"}</dd>
                  </dl>
                </div>

                {selectedExtraList.length > 0 ? (
                  <div className={cn("flex items-start gap-2.5 rounded-md border p-3 text-sm", statusSurface("warning"), "text-foreground")}>
                    <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5" />
                    <p className="text-xs">
                      Extra extensions ({selectedExtraList.join(", ")}) are not part of this Hot Clone source. The base lab will clone in about a minute, and GOAD will automatically install and provision the extra extensions afterward (which takes longer).
                    </p>
                  </div>
                ) : (
                  <div className="flex items-center gap-2 text-xs text-muted-foreground">
                    <Check className="h-3.5 w-3.5 text-primary" />
                    <span>All selected components are included in this Hot Clone for instant deployment.</span>
                  </div>
                )}

                {rangeMode === "existing" && existingRangeHasVms && selectedExistingRangeObj ? (
                  <div className={cn("space-y-2.5 rounded-md border p-3 text-sm", statusSurface("warning"), "text-foreground")}>
                    <div className="flex items-start gap-2.5">
                      <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5" />
                      <div className="space-y-0.5 text-xs">
                        <p className="font-medium">
                          Overwrite warning: {selectedExistingRangeObj.vmCount} existing{" "}
                          {selectedExistingRangeObj.vmCount === 1 ? "VM" : "VMs"} in {selectedExistingRangeObj.rangeId} will be destroyed
                        </p>
                        <p className="text-muted-foreground">
                          LUX will destroy all existing VMs in {selectedExistingRangeObj.rangeId} and replace its range configuration before cloning from this Hot Clone source. This cannot be undone.
                        </p>
                      </div>
                    </div>
                    <label className="flex items-start gap-2 text-xs cursor-pointer pl-6">
                      <Checkbox
                        checked={overwriteConfirmed}
                        onCheckedChange={(v) => setOverwriteConfirmed(v === true)}
                        className="mt-0.5"
                      />
                      <span>
                        I understand that existing VMs in <span className="font-mono">{selectedExistingRangeObj.rangeId}</span> will be destroyed and its configuration overwritten.
                      </span>
                    </label>
                  </div>
                ) : null}

                <div className="flex justify-between pt-2">
                  <Button variant="outline" onClick={() => setStep(step - 1)} className="gap-1.5">
                    <ChevronLeft className="h-4 w-4" />
                    Back
                  </Button>
                  <Button
                    onClick={handleStartDeploy}
                    disabled={
                      rangeMode === "existing" &&
                      (!selectedExistingRangeObj ||
                        selectedExistingBusy ||
                        selectedExistingTesting ||
                        (existingRangeHasVms && !overwriteConfirmed))
                    }
                    className="gap-1.5"
                  >
                    <Play className="h-4 w-4" />
                    Deploy from Hot Clone
                  </Button>
                </div>
              </>
            )}
          </CardContent>
        </Card>
      )}
    </div>
  )
}
