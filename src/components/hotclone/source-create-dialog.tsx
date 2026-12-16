"use client"

import { useState } from "react"
import { useRouter } from "next/navigation"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import yaml from "js-yaml"
import { Loader2 } from "lucide-react"
import { BlueprintDependenciesPanel } from "@/components/blueprints/blueprint-dependencies-panel"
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
  initialBlueprintId?: string
  onCreated?: (res: HotcloneSourceCreateResponse) => void
}

/** New Hot Clone source (spec §6.4). Fresh GOAD sources continue in the GOAD wizard; existing ranges convert directly. */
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

function SourceCreateForm({ onOpenChange, initialKind, initialBlueprintId, onCreated }: SourceCreateDialogProps) {
  const router = useRouter()
  const scopeTag = useEffectiveScopeTag()
  const queryClient = useQueryClient()

  const [kind, setKind] = useState<HotcloneSourceKind>(initialKind ?? "blueprint")
  const [origin, setOrigin] = useState<"new" | "existing">("new")
  const [existingRangeId, setExistingRangeId] = useState("")
  const [selectedCandidate, setSelectedCandidate] = useState<HotcloneConversionCandidate | null>(null)
  const [conversionEligible, setConversionEligible] = useState(false)
  const [blueprintId, setBlueprintId] = useState(initialBlueprintId ?? "")
  const [label, setLabel] = useState("")
  const [publish, setPublish] = useState(true)
  const [depsReady, setDepsReady] = useState(false)

  const blueprintsQuery = useQuery({
    queryKey: queryKeys.blueprints(scopeTag),
    queryFn: async () => {
      const result = await ludusApi.listBlueprints()
      return normalizeBlueprintList(result.data)
    },
    staleTime: STALE.long,
    enabled: kind === "blueprint",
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
    enabled: kind === "blueprint" && origin === "new" && !!blueprintId,
    staleTime: STALE.long,
  })
  const ramGb = configQuery.data ? blueprintRamGb(configQuery.data) : null

  const create = useMutation({
    mutationFn: () => {
      if (kind === "goad") {
        return createSource({
          kind: "goad",
          lab: selectedCandidate?.goadLab ?? "",
          extensions: selectedCandidate?.goadExtensions ?? [],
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
        ...(origin === "existing" ? { existingRangeId } : {}),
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

  const canCreate =
    !create.isPending &&
    (kind === "blueprint"
      ? !!blueprintId && (origin === "new" ? depsReady : !!existingRangeId && conversionEligible)
      : origin === "existing" && !!existingRangeId && !!selectedCandidate?.goadLab && conversionEligible)

  const handleKindChange = (nextKind: HotcloneSourceKind) => {
    setKind(nextKind)
    setExistingRangeId("")
    setSelectedCandidate(null)
    setConversionEligible(false)
  }

  const handleOriginChange = (nextOrigin: "new" | "existing") => {
    setOrigin(nextOrigin)
    setExistingRangeId("")
    setSelectedCandidate(null)
    setConversionEligible(false)
  }

  const defaultLabelPlaceholder =
    kind === "goad"
      ? selectedCandidate?.goadLab
        ? selectedCandidate.goadExtensions.length > 0
          ? `${selectedCandidate.goadLab} + ${selectedCandidate.goadExtensions.join(", ")}`
          : selectedCandidate.goadLab
        : "Defaults to the GOAD lab name"
      : blueprintId || "Defaults to the blueprint ID"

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
          <Select value={kind} onValueChange={(v) => handleKindChange(v as HotcloneSourceKind)}>
            <SelectTrigger id="hotclone-source-type">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="blueprint">Blueprint</SelectItem>
              <SelectItem value="goad">GOAD lab</SelectItem>
            </SelectContent>
          </Select>
        </div>

        <div className="space-y-1.5">
          <Label htmlFor="hotclone-source-origin">Range</Label>
          <Select value={origin} onValueChange={(v) => handleOriginChange(v as "new" | "existing")}>
            <SelectTrigger id="hotclone-source-origin">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="new">Deploy a new range</SelectItem>
              <SelectItem value="existing">Convert an existing range</SelectItem>
            </SelectContent>
          </Select>
        </div>

        {kind === "goad" && origin === "new" ? (
          <p className="text-sm text-muted-foreground">
            A new GOAD source is deployed by the GOAD wizard so the full GOAD install runs as usual. Pick the lab and
            extensions there.
          </p>
        ) : (
          <>
            {kind === "blueprint" ? (
              <div className="space-y-1.5">
                <Label htmlFor="hotclone-source-blueprint">Blueprint</Label>
                <Select
                  value={blueprintId}
                  onValueChange={(v) => {
                    setBlueprintId(v)
                    setDepsReady(false)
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

            {origin === "existing" ? (
              <ExistingRangePicker
                id="hotclone-source-range"
                kind={kind}
                blueprintId={kind === "blueprint" ? blueprintId : undefined}
                value={existingRangeId}
                onChange={setExistingRangeId}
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

            {kind === "blueprint" && origin === "new" && blueprintId ? (
              <BlueprintDependenciesPanel key={blueprintId} blueprintId={blueprintId} onReadyChange={setDepsReady} compact />
            ) : null}

            <label className="flex items-start gap-2">
              <Checkbox checked={publish} onCheckedChange={(v) => setPublish(v === true)} className="mt-0.5" />
              <span>
                <span className="text-sm">Publish when ready</span>
                <span className="block text-xs text-muted-foreground">
                  Deploy screens offer a published source for this {kind === "goad" ? "GOAD lab" : "blueprint"}.
                </span>
              </span>
            </label>
          </>
        )}
      </div>

      {!(kind === "goad" && origin === "new") ? (
        <div className="space-y-3">
          <p className="text-xs text-muted-foreground">
            {origin === "existing"
              ? `This full-clones the selected range into a fresh ${sourceRangeTypeLabel(kind, selectedCandidate?.goadLab)} source owned by hotclone and re-addresses its VMs. The original range is left untouched.`
              : `This creates a ${sourceRangeTypeLabel("blueprint")} source range (an ID like HCBP plus four characters), deploys the blueprint, and keeps it running.`}
            {origin === "new" && ramGb !== null && ramGb > 0 ? ` It holds ${ramGb} GB of memory.` : ""}
          </p>
          {create.error ? <p className="text-sm text-destructive">{create.error.message}</p> : null}
        </div>
      ) : null}

      <DialogFooter>
        <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
          Cancel
        </Button>
        {kind === "goad" && origin === "new" ? (
          <Button
            type="button"
            onClick={() => {
              onOpenChange(false)
              router.push("/goad/new?hotclone=source")
            }}
          >
            Continue in GOAD
          </Button>
        ) : (
          <Button type="button" onClick={() => create.mutate()} disabled={!canCreate}>
            {create.isPending ? <Loader2 className="animate-spin" aria-hidden /> : null}
            {origin === "existing" ? "Convert to source" : "Create source"}
          </Button>
        )}
      </DialogFooter>
    </>
  )
}
