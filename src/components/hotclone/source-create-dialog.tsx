"use client"

import { useState } from "react"
import { useRouter } from "next/navigation"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import yaml from "js-yaml"
import { Loader2 } from "lucide-react"
import { BlueprintDependenciesPanel } from "@/components/blueprints/blueprint-dependencies-panel"
import { HostCapacityBanner } from "@/components/host-resources/host-capacity-banner"
import { ExistingRangePicker } from "@/components/hotclone/existing-range-picker"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { normalizeBlueprintList } from "@/lib/blueprints/blueprint-list-normalize"
import { createSource } from "@/lib/hotclone/client"
import { sourceRangeTypeLabel } from "@/lib/hotclone/source-range-id"
import type {
  HotcloneConversionCandidate,
  HotcloneSourceCreateResponse,
  HotcloneSourceKind,
} from "@/lib/hotclone/types"
import { useEffectiveScopeTag } from "@/lib/session/effective-scope-context"
import { ludusApi } from "@/lib/ui/api"
import { STALE } from "@/lib/ui/query-client"
import { queryKeys } from "@/lib/ui/query-keys"
import { estimateRangeConfigResources } from "@/lib/proxmox/host-capacity"

export type SourceCreateType = "ludus" | "goad" | "existing"
export type LudusSourceMethod = "blueprint" | "wizard"

/** Sum of `ram_gb` over the `ludus:` VMs of a range config. Null when the YAML cannot be read. */
export function blueprintRamGb(configYaml: string): number | null {
  try {
    const doc = yaml.load(configYaml) as { ludus?: unknown } | null
    if (!doc || typeof doc !== "object" || !Array.isArray(doc.ludus)) return null
    let total = 0
    for (const vm of doc.ludus) {
      const ram = vm && typeof vm === "object" ? (vm as { ram_gb?: unknown }).ram_gb : undefined
      const n = typeof ram === "number" ? ram : typeof ram === "string" ? Number(ram) : NaN
      if (Number.isFinite(n) && n > 0) total += n
    }
    return total
  } catch {
    return null
  }
}

interface SourceCreateDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  initialKind?: HotcloneSourceKind
  initialSourceType?: SourceCreateType
  initialBlueprintId?: string
  onCreated?: (res: HotcloneSourceCreateResponse) => void
}

/**
 * New Hot Clone source dialog. Separates brand-new sources ("Ludus Range", "GOAD") from
 * importing an already-deployed range ("From Existing Range").
 */
export function SourceCreateDialog(props: SourceCreateDialogProps) {
  const { open, onOpenChange } = props
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-2xl max-h-[90vh] overflow-y-auto">
        {/* Remount the form each time the dialog opens so it starts clean. */}
        {open ? <SourceCreateForm {...props} /> : null}
      </DialogContent>
    </Dialog>
  )
}

function initialTypeFor(initialSourceType?: SourceCreateType, initialKind?: HotcloneSourceKind): SourceCreateType {
  if (initialSourceType) return initialSourceType
  return initialKind === "goad" ? "goad" : "ludus"
}

function SourceCreateForm({
  onOpenChange,
  initialKind,
  initialSourceType,
  initialBlueprintId,
  onCreated,
}: SourceCreateDialogProps) {
  const router = useRouter()
  const scopeTag = useEffectiveScopeTag()
  const queryClient = useQueryClient()

  const [sourceType, setSourceType] = useState<SourceCreateType>(() =>
    initialTypeFor(initialSourceType, initialKind),
  )
  const [ludusMethod, setLudusMethod] = useState<LudusSourceMethod>("blueprint")
  const [existingRangeId, setExistingRangeId] = useState("")
  const [selectedCandidate, setSelectedCandidate] = useState<HotcloneConversionCandidate | null>(null)
  const [conversionEligible, setConversionEligible] = useState(false)
  const [blueprintId, setBlueprintId] = useState(initialBlueprintId ?? "")
  const [label, setLabel] = useState("")
  const [publish, setPublish] = useState(true)
  const [depsReady, setDepsReady] = useState(false)
  const [templatesReady, setTemplatesReady] = useState(false)

  const existingKind: HotcloneSourceKind | null =
    sourceType === "existing" ? (selectedCandidate?.detectedKind ?? null) : null
  const isNewBlueprint = sourceType === "ludus" && ludusMethod === "blueprint"

  const blueprintsQuery = useQuery({
    queryKey: queryKeys.blueprints(scopeTag),
    queryFn: async () => {
      const result = await ludusApi.listBlueprints()
      return normalizeBlueprintList(result.data)
    },
    staleTime: STALE.long,
    enabled: isNewBlueprint,
  })
  const blueprints = blueprintsQuery.data ?? []

  const configQuery = useQuery({
    queryKey: [...queryKeys.blueprintDetail(scopeTag, blueprintId), "hotclone-config"],
    queryFn: async () => {
      const res = await ludusApi.getBlueprintConfig(blueprintId)
      if (res.error || !res.data) throw new Error(res.error || "The blueprint config could not be read.")
      const raw = res.data as unknown
      return typeof raw === "string" ? raw : ((raw as { result?: string }).result ?? "")
    },
    enabled: isNewBlueprint && !!blueprintId,
    staleTime: STALE.long,
  })
  const ramGb = configQuery.data ? blueprintRamGb(configQuery.data) : null
  const blueprintResources = configQuery.data ? estimateRangeConfigResources(configQuery.data) : null

  const create = useMutation({
    mutationFn: () => {
      if (sourceType === "existing") {
        if (selectedCandidate?.detectedKind === "goad") {
          return createSource({
            kind: "goad",
            lab: selectedCandidate.goadLab ?? "",
            extensions: selectedCandidate.goadExtensions ?? [],
            existingRangeId,
            ...(label.trim() ? { label: label.trim() } : {}),
            publish,
          })
        }
        return createSource({
          kind: "blueprint",
          existingRangeId,
          ...(label.trim() ? { label: label.trim() } : {}),
          publish,
        })
      }
      return createSource({
        kind: "blueprint",
        blueprintId,
        ...(label.trim() ? { label: label.trim() } : {}),
        publish,
      })
    },
    onSuccess: (res) => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.hotcloneSources(scopeTag), exact: false })
      void queryClient.invalidateQueries({ queryKey: queryKeys.hotcloneReady(scopeTag) })
      void queryClient.invalidateQueries({ queryKey: queryKeys.hotcloneAvailableRoot(scopeTag), exact: false })
      onCreated?.(res)
      onOpenChange(false)
    },
  })

  const isRedirectFlow = sourceType === "goad" || (sourceType === "ludus" && ludusMethod === "wizard")

  const canCreate =
    !create.isPending &&
    (isNewBlueprint
      ? !!blueprintId && (depsReady || templatesReady)
      : sourceType === "existing"
        ? !!existingRangeId &&
          conversionEligible &&
          (existingKind === "goad" ? !!selectedCandidate?.goadLab : true)
        : false)

  const handleSourceTypeChange = (next: SourceCreateType) => {
    setSourceType(next)
    setExistingRangeId("")
    setSelectedCandidate(null)
    setConversionEligible(false)
  }

  const handleExistingRangeChange = (nextRangeId: string) => {
    if (nextRangeId !== existingRangeId) {
      setExistingRangeId(nextRangeId)
      setConversionEligible(false)
    }
  }

  const defaultLabelPlaceholder =
    sourceType === "existing"
      ? "Optional display name"
      : blueprintId || "Optional display name"

  const publishDescription =
    sourceType === "existing"
      ? existingKind === "goad"
        ? "Deploy screens offer a published source for this GOAD lab."
        : "Hot Clone Ready deploy screens offer this published source."
      : "Deploy screens offer a published source for this blueprint."

  const convertTargetTypeLabel =
    existingKind === "goad"
      ? sourceRangeTypeLabel("goad", selectedCandidate?.goadLab)
      : existingKind === "blueprint"
        ? "Ludus Range"
        : "Hot Clone"

  return (
    <>
      <DialogHeader>
        <DialogTitle>New Hot Clone source</DialogTitle>
        <DialogDescription>
          A source is a running <span className="font-mono">HC*</span> range owned by{" "}
          <span className="font-mono">hotclone</span> that new ranges are cloned from.
        </DialogDescription>
      </DialogHeader>

      <div className="space-y-4">
        <div className="space-y-1.5">
          <Label htmlFor="hotclone-source-type">Source type</Label>
          <Select value={sourceType} onValueChange={(v) => handleSourceTypeChange(v as SourceCreateType)}>
            <SelectTrigger id="hotclone-source-type">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="ludus">Ludus Range</SelectItem>
              <SelectItem value="goad">GOAD</SelectItem>
              <SelectItem value="existing">From Existing Range</SelectItem>
            </SelectContent>
          </Select>
        </div>

        {sourceType === "ludus" ? (
          <div className="space-y-1.5">
            <Label htmlFor="hotclone-ludus-method">Range</Label>
            <Select value={ludusMethod} onValueChange={(v) => setLudusMethod(v as LudusSourceMethod)}>
              <SelectTrigger id="hotclone-ludus-method">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="blueprint">From a Blueprint</SelectItem>
                <SelectItem value="wizard">Deploy a new range</SelectItem>
              </SelectContent>
            </Select>
          </div>
        ) : null}

        {sourceType === "goad" ? (
          <p className="text-sm text-muted-foreground">
            A new GOAD source is deployed by the GOAD wizard so the full GOAD install runs as usual. Pick the lab and
            extensions there.
          </p>
        ) : sourceType === "ludus" && ludusMethod === "wizard" ? (
          <p className="text-sm text-muted-foreground">
            Build and deploy a new Ludus range in the LUX range wizard. Once it finishes deploying, return here and
            choose <span className="font-medium text-foreground">From Existing Range</span> to convert it into a Hot
            Clone source.
          </p>
        ) : (
          <>
            {isNewBlueprint ? (
              <div className="space-y-1.5">
                <Label htmlFor="hotclone-source-blueprint">Blueprint</Label>
                <Select
                  value={blueprintId}
                  onValueChange={(v) => {
                    setBlueprintId(v)
                    setDepsReady(false)
                    setTemplatesReady(false)
                  }}
                  disabled={blueprintsQuery.isLoading}
                >
                  <SelectTrigger id="hotclone-source-blueprint">
                    <SelectValue placeholder={blueprintsQuery.isLoading ? "Loading blueprints…" : "Choose a blueprint"} />
                  </SelectTrigger>
                  <SelectContent>
                    {blueprints.map((bp) => (
                      <SelectItem key={bp.id} value={bp.id}>
                        {bp.name && bp.name !== bp.id ? `${bp.name} (${bp.id})` : bp.id}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                {!blueprintsQuery.isLoading && blueprints.length === 0 ? (
                  <p className="text-sm text-muted-foreground">Your Ludus account has no blueprints.</p>
                ) : null}
              </div>
            ) : null}

            {sourceType === "existing" ? (
              <ExistingRangePicker
                id="hotclone-source-range"
                kind="all"
                value={existingRangeId}
                onChange={handleExistingRangeChange}
                onEligibleChange={setConversionEligible}
                onCandidateSelect={setSelectedCandidate}
              />
            ) : null}

            <div className="space-y-1.5">
              <Label htmlFor="hotclone-source-label">Label</Label>
              <Input
                id="hotclone-source-label"
                value={label}
                onChange={(e) => setLabel(e.target.value)}
                placeholder={defaultLabelPlaceholder}
                maxLength={80}
              />
            </div>

            {isNewBlueprint && blueprintId ? (
              <BlueprintDependenciesPanel
                key={blueprintId}
                blueprintId={blueprintId}
                targetAccount="hotclone"
                onReadyChange={setDepsReady}
                onTemplatesReadyChange={setTemplatesReady}
                compact
              />
            ) : null}

            <label className="flex items-start gap-2">
              <Checkbox checked={publish} onCheckedChange={(v) => setPublish(v === true)} className="mt-0.5" />
              <span>
                <span className="text-sm">Publish when ready</span>
                <span className="block text-xs text-muted-foreground">{publishDescription}</span>
              </span>
            </label>
          </>
        )}
      </div>

      {!isRedirectFlow ? (
        <div className="space-y-3">
          <p className="text-xs text-muted-foreground">
            {sourceType === "existing"
              ? `This full-clones the selected range into a fresh ${convertTargetTypeLabel} source owned by hotclone and re-addresses its VMs. The original range is left untouched.`
              : `This creates a ${sourceRangeTypeLabel("blueprint")} source range (an ID like HCBP plus four characters), deploys the blueprint, and keeps it running.`}
            {isNewBlueprint && ramGb !== null && ramGb > 0 ? ` It holds ${ramGb} GB of memory.` : ""}
          </p>
          {isNewBlueprint && blueprintResources && blueprintResources.vmCount > 0 ? (
            <HostCapacityBanner
              requiredRamGb={blueprintResources.ramGb}
              requiredCpus={blueprintResources.cpus}
              vmCount={blueprintResources.vmCount}
              label="Hot Clone source"
            />
          ) : null}
          {create.error ? <p className="text-sm text-destructive">{create.error.message}</p> : null}
        </div>
      ) : null}

      <DialogFooter>
        <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
          Cancel
        </Button>
        {sourceType === "goad" ? (
          <Button
            type="button"
            onClick={() => {
              onOpenChange(false)
              router.push("/goad/new?hotclone=source")
            }}
          >
            Continue in GOAD
          </Button>
        ) : sourceType === "ludus" && ludusMethod === "wizard" ? (
          <Button
            type="button"
            onClick={() => {
              onOpenChange(false)
              router.push("/range/new")
            }}
          >
            Deploy a new range
          </Button>
        ) : (
          <Button type="button" onClick={() => create.mutate()} disabled={!canCreate}>
            {create.isPending ? <Loader2 className="animate-spin" aria-hidden /> : null}
            {sourceType === "existing"
              ? "Convert to source"
              : isNewBlueprint && !depsReady && templatesReady
                ? "Install deps & create source"
                : "Create source"}
          </Button>
        )}
      </DialogFooter>
    </>
  )
}
