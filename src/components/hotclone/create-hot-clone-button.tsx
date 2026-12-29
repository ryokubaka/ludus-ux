"use client"

import { useState } from "react"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import { Flame, Loader2 } from "lucide-react"
import Link from "next/link"
import { Button, type ButtonProps } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { BlueprintDependenciesPanel } from "@/components/blueprints/blueprint-dependencies-panel"
import { HostCapacityBanner } from "@/components/host-resources/host-capacity-banner"
import { useShellSession } from "@/components/providers/shell-session-provider"
import { useImpersonation } from "@/lib/session/impersonation-context"
import { useEffectiveScopeTag } from "@/lib/session/effective-scope-context"
import { ExistingRangePicker } from "@/components/hotclone/existing-range-picker"
import { createSource } from "@/lib/hotclone/client"
import { sourceRangeTypeLabel } from "@/lib/hotclone/source-range-id"
import { queryKeys } from "@/lib/ui/query-keys"
import { STALE } from "@/lib/ui/query-client"
import { ludusApi } from "@/lib/ui/api"
import { estimateRangeConfigResources } from "@/lib/proxmox/host-capacity"
import { useToast } from "@/hooks/use-toast"

/** True for a signed-in admin who is not impersonating. Source changes are refused while impersonating. */
export function useCanManageHotClones(): boolean {
  const shell = useShellSession()
  const { impersonation } = useImpersonation()
  return !!shell?.isAdmin && !shell.impersonationUserId && !impersonation
}

/** `/goad/new` URL that turns the wizard's deploy into a Hot Clone source. */
export function goadHotcloneSourceHref(lab?: string | null): string {
  const params = new URLSearchParams({ hotclone: "source" })
  if (lab && lab.trim()) params.set("lab", lab.trim())
  return `/goad/new?${params.toString()}`
}

function BlueprintSourceDialog({
  blueprintId,
  open,
  onOpenChange,
}: {
  blueprintId: string
  open: boolean
  onOpenChange: (open: boolean) => void
}) {
  const { toast } = useToast()
  const queryClient = useQueryClient()
  const scopeTag = useEffectiveScopeTag()
  const [label, setLabel] = useState("")
  const [publish, setPublish] = useState(true)
  const [origin, setOrigin] = useState<"new" | "existing">("new")
  const [existingRangeId, setExistingRangeId] = useState("")
  const [conversionEligible, setConversionEligible] = useState(false)
  const [depsReady, setDepsReady] = useState(false)
  const [templatesReady, setTemplatesReady] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const configQuery = useQuery({
    queryKey: [...queryKeys.blueprintDetail(scopeTag, blueprintId), "hotclone-config"],
    queryFn: async () => {
      const res = await ludusApi.getBlueprintConfig(blueprintId)
      if (res.error || !res.data) throw new Error(res.error || "The blueprint config could not be read.")
      const raw = res.data as unknown
      return typeof raw === "string" ? raw : ((raw as { result?: string }).result ?? "")
    },
    enabled: origin === "new" && !!blueprintId,
    staleTime: STALE.long,
  })
  const blueprintResources = configQuery.data ? estimateRangeConfigResources(configQuery.data) : null

  const handleCreate = async () => {
    setSubmitting(true)
    setError(null)
    try {
      const trimmed = label.trim()
      await createSource({
        kind: "blueprint",
        blueprintId,
        publish,
        ...(trimmed ? { label: trimmed } : {}),
        ...(origin === "existing" ? { existingRangeId } : {}),
      })
      void queryClient.invalidateQueries({ queryKey: queryKeys.hotcloneSources(scopeTag), exact: false })
      void queryClient.invalidateQueries({ queryKey: queryKeys.hotcloneReady(scopeTag) })
      void queryClient.invalidateQueries({ queryKey: queryKeys.hotcloneAvailableRoot(scopeTag), exact: false })
      toast({
        title: origin === "existing" ? "Hot Clone conversion started" : "Hot Clone source started",
        description:
          origin === "existing"
            ? `Full-cloning ${existingRangeId} into a new HC* source owned by hotclone. Follow progress under Administration → Hot Clones.`
            : "Follow it under Administration → Hot Clones.",
      })
      onOpenChange(false)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-2xl max-h-[90vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>Create Hot Clone</DialogTitle>
          <DialogDescription>
            Source for blueprint <span className="font-mono">{blueprintId}</span>.
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-4">
          <div className="space-y-2">
            <Label htmlFor="hotclone-source-label">Label</Label>
            <Input
              id="hotclone-source-label"
              value={label}
              maxLength={80}
              placeholder={blueprintId}
              onChange={(e) => setLabel(e.target.value)}
            />
            <p className="text-xs text-muted-foreground">Shown on the Hot Clones page. Defaults to the blueprint ID.</p>
          </div>
          <div className="space-y-2">
            <Label htmlFor="hotclone-source-origin">Range</Label>
            <Select
              value={origin}
              onValueChange={(v) => {
                setOrigin(v as "new" | "existing")
                setExistingRangeId("")
                setConversionEligible(false)
              }}
            >
              <SelectTrigger id="hotclone-source-origin">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="new">Deploy a new range</SelectItem>
                <SelectItem value="existing">Convert an existing range</SelectItem>
              </SelectContent>
            </Select>
          </div>
          {origin === "existing" ? (
            <ExistingRangePicker
              id="hotclone-blueprint-range"
              kind="blueprint"
              blueprintId={blueprintId}
              value={existingRangeId}
              onChange={setExistingRangeId}
              onEligibleChange={setConversionEligible}
            />
          ) : (
            <BlueprintDependenciesPanel
              blueprintId={blueprintId}
              targetAccount="hotclone"
              onReadyChange={setDepsReady}
              onTemplatesReadyChange={setTemplatesReady}
              compact
            />
          )}
          <label className="flex cursor-pointer items-start gap-3">
            <Checkbox className="mt-0.5" checked={publish} onCheckedChange={(v) => setPublish(v === true)} />
            <span className="space-y-0.5">
              <span className="block text-sm text-foreground">Publish when ready</span>
              <span className="block text-xs text-muted-foreground">
                Users who can use this blueprint see Deploy from Hot Clone once the source is ready.
              </span>
            </span>
          </label>
          <p className="text-xs text-muted-foreground">
            {origin === "existing"
              ? `This full-clones the selected range into a fresh ${sourceRangeTypeLabel("blueprint")} source owned by hotclone and re-addresses its VMs. The original range is left untouched.`
              : `This creates a ${sourceRangeTypeLabel("blueprint")} source range (an ID like HCBP plus four characters), deploys the blueprint, and keeps it running.`}
          </p>
          {origin === "new" && blueprintResources && blueprintResources.vmCount > 0 ? (
            <HostCapacityBanner
              requiredRamGb={blueprintResources.ramGb}
              requiredCpus={blueprintResources.cpus}
              vmCount={blueprintResources.vmCount}
              label="Hot Clone source"
            />
          ) : null}
          {error && <p className="text-sm text-destructive">{error}</p>}
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)} disabled={submitting}>
            Close
          </Button>
          <Button
            onClick={() => void handleCreate()}
            disabled={
              submitting ||
              (origin === "new" ? !(depsReady || templatesReady) : !existingRangeId || !conversionEligible)
            }
          >
            {submitting && <Loader2 className="h-4 w-4 animate-spin" aria-hidden />}
            {origin === "existing"
              ? "Convert to source"
              : !depsReady && templatesReady
                ? "Install deps & create source"
                : "Create source"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

export type CreateHotCloneButtonProps =
  | ({ kind: "blueprint"; blueprintId: string; lab?: never } & CommonProps)
  | ({ kind: "goad"; lab?: string | null; blueprintId?: never } & CommonProps)

interface CommonProps {
  size?: ButtonProps["size"]
  variant?: ButtonProps["variant"]
  /** Visible text. Icon sizes show the flame only and keep this as the title. */
  label?: string
  className?: string
}

/**
 * Admin quick action (spec §6.1). Renders nothing for a non-admin or while impersonating.
 * Blueprint → source dialog. GOAD → the GOAD wizard in source mode.
 */
export function CreateHotCloneButton(props: CreateHotCloneButtonProps) {
  const canManage = useCanManageHotClones()
  const [open, setOpen] = useState(false)
  if (!canManage) return null

  const label = props.label ?? "Create Hot Clone"
  const iconOnly = props.size === "icon" || props.size === "icon-sm"

  if (props.kind === "goad") {
    const href = goadHotcloneSourceHref(props.lab)
    return (
      <Button asChild size={props.size} variant={props.variant ?? "outline"} className={props.className} title={label}>
        <Link href={href} aria-label={label}>
          <Flame aria-hidden />
          {!iconOnly && label}
        </Link>
      </Button>
    )
  }

  return (
    <>
      <Button
        type="button"
        size={props.size}
        variant={props.variant ?? "outline"}
        className={props.className}
        title={label}
        aria-label={label}
        onClick={(e) => {
          e.stopPropagation()
          setOpen(true)
        }}
      >
        <Flame aria-hidden />
        {!iconOnly && label}
      </Button>
      {open && <BlueprintSourceDialog blueprintId={props.blueprintId} open={open} onOpenChange={setOpen} />}
    </>
  )
}
