"use client"

import { useState } from "react"
import { useRouter } from "next/navigation"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import yaml from "js-yaml"
import { Loader2 } from "lucide-react"
import { BlueprintDependenciesPanel } from "@/components/blueprints/blueprint-dependencies-panel"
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
import { ExistingRangePicker } from "@/components/hotclone/existing-range-picker"
import { createSource } from "@/lib/hotclone/client"
import { sourceRangeTypeLabel } from "@/lib/hotclone/source-range-id"
import type { HotcloneSourceCreateResponse, HotcloneSourceKind } from "@/lib/hotclone/types"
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

/** New Hot Clone source (spec §6.4). A GOAD source continues in the GOAD wizard. */
export function SourceCreateDialog(props: SourceCreateDialogProps) {
  const { open, onOpenChange } = props
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-2xl">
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
    enabled: kind === "blueprint" && !!blueprintId,
    staleTime: STALE.long,
  })
  const ramGb = configQuery.data ? blueprintRamGb(configQuery.data) : null

  const create = useMutation({
    mutationFn: () =>
      createSource({
        kind: "blueprint",
        blueprintId,
        ...(label.trim() ? { label: label.trim() } : {}),
        publish,
        ...(origin === "existing" ? { existingRangeId } : {}),
      }),
    onSuccess: (res) => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.hotcloneSources(scopeTag), exact: false })
      void queryClient.invalidateQueries({ queryKey: queryKeys.hotcloneReady(scopeTag) })
      void queryClient.invalidateQueries({ queryKey: queryKeys.hotcloneAvailableRoot(scopeTag), exact: false })
      onCreated?.(res)
      onOpenChange(false)
    },
  })

  const canCreate =
    kind === "blueprint" &&
    !!blueprintId &&
    depsReady &&
    !create.isPending &&
    (origin === "new" || !!existingRangeId)

  return (
    <>
      <DialogHeader>
        <DialogTitle>New Hot Clone source</DialogTitle>
        <DialogDescription>
          A source is a running range that new ranges are cloned from.
        </DialogDescription>
      </DialogHeader>

      <div className="space-y-4">
        <div className="space-y-1.5">
          <Label htmlFor="hotclone-source-type">Source type</Label>
          <Select value={kind} onValueChange={(v) => setKind(v as HotcloneSourceKind)}>
            <SelectTrigger id="hotclone-source-type">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="blueprint">Blueprint</SelectItem>
              <SelectItem value="goad">GOAD lab</SelectItem>
            </SelectContent>
          </Select>
        </div>

        {kind === "goad" ? (
          <p className="text-sm">
            A GOAD source is deployed by the GOAD wizard, so the full GOAD install runs as usual. Pick the lab and
            extensions there.
          </p>
        ) : (
          <>
            <div className="space-y-1.5">
              <Label htmlFor="hotclone-source-origin">Range</Label>
              <Select value={origin} onValueChange={(v) => setOrigin(v as "new" | "existing")}>
                <SelectTrigger id="hotclone-source-origin">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="new">Deploy a new range</SelectItem>
                  <SelectItem value="existing">Use an existing range</SelectItem>
                </SelectContent>
              </Select>
            </div>

            {origin === "existing" ? (
              <ExistingRangePicker id="hotclone-source-range" value={existingRangeId} onChange={setExistingRangeId} />
            ) : null}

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

            <div className="space-y-1.5">
              <Label htmlFor="hotclone-source-label">Label</Label>
              <Input
                id="hotclone-source-label"
                value={label}
                onChange={(e) => setLabel(e.target.value)}
                placeholder={blueprintId || "Defaults to the blueprint ID"}
                maxLength={80}
              />
            </div>

            {blueprintId ? (
              <BlueprintDependenciesPanel key={blueprintId} blueprintId={blueprintId} onReadyChange={setDepsReady} compact />
            ) : null}

            <label className="flex items-start gap-2">
              <Checkbox checked={publish} onCheckedChange={(v) => setPublish(v === true)} className="mt-0.5" />
              <span>
                <span className="text-sm">Publish when ready</span>
                <span className="block text-xs text-muted-foreground">
                  Deploy screens offer a published source for this blueprint.
                </span>
              </span>
            </label>
          </>
        )}
      </div>

      {kind === "blueprint" ? (
        <div className="space-y-3">
          <p className="text-xs text-muted-foreground">
            {origin === "existing"
              ? "The existing range is registered as the source. Nothing is deployed or deleted."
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
        {kind === "goad" ? (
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
            Create source
          </Button>
        )}
      </DialogFooter>
    </>
  )
}
