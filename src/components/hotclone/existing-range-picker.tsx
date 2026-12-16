"use client"

import { useEffect, useMemo, useState, type ReactNode } from "react"
import { useQuery } from "@tanstack/react-query"
import { AlertTriangle, Check, CheckCircle2, Loader2, Search, XCircle } from "lucide-react"
import { Alert, AlertDescription } from "@/components/ui/alert"
import { Badge } from "@/components/ui/badge"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { cn } from "@/lib/core/utils"
import { listConversionCandidates, preflightSourceConversion } from "@/lib/hotclone/client"
import type {
  HotcloneConversionCandidate,
  HotcloneConversionCandidateFilter,
  HotcloneSourceKind,
} from "@/lib/hotclone/types"
import { useEffectiveScopeTag } from "@/lib/session/effective-scope-context"
import { queryKeys } from "@/lib/ui/query-keys"

interface ExistingRangePickerProps {
  id: string
  kind: HotcloneConversionCandidateFilter
  blueprintId?: string
  lab?: string
  value: string
  onChange: (rangeId: string) => void
  onEligibleChange?: (eligible: boolean) => void
  onCandidateSelect?: (candidate: HotcloneConversionCandidate | null) => void
  /** Optional controls rendered between the range list and the live preflight status banner. */
  extraControls?: ReactNode
}

/**
 * Admin picker for converting any user's eligible deployed Blueprint or GOAD range
 * into a fresh `HC*` Hot Clone source owned by `hotclone` via full clone + re-addressing.
 */
export function ExistingRangePicker({
  id,
  kind,
  blueprintId,
  lab,
  value,
  onChange,
  onEligibleChange,
  onCandidateSelect,
  extraControls,
}: ExistingRangePickerProps) {
  const scopeTag = useEffectiveScopeTag()
  const [search, setSearch] = useState("")
  const [showIneligible, setShowIneligible] = useState(false)

  const candidatesQuery = useQuery({
    queryKey: queryKeys.hotcloneConversionCandidates(scopeTag, kind, lab ?? ""),
    queryFn: () => listConversionCandidates({ kind, ...(lab ? { lab } : {}) }),
    staleTime: 15_000,
  })

  const allCandidates = useMemo(() => candidatesQuery.data?.candidates ?? [], [candidatesQuery.data])
  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase()
    if (!q) return allCandidates
    return allCandidates.filter(
      (c) =>
        c.rangeId.toLowerCase().includes(q) ||
        c.rangeName.toLowerCase().includes(q) ||
        c.ownerUsername.toLowerCase().includes(q) ||
        (c.goadLab ?? "").toLowerCase().includes(q),
    )
  }, [allCandidates, search])

  const eligibleCandidates = useMemo(() => filtered.filter((c) => c.eligible), [filtered])
  const ineligibleCandidates = useMemo(() => filtered.filter((c) => !c.eligible), [filtered])
  const selectedCandidate = useMemo(
    () => allCandidates.find((c) => c.rangeId === value) ?? null,
    [allCandidates, value],
  )

  useEffect(() => {
    onCandidateSelect?.(selectedCandidate)
  }, [onCandidateSelect, selectedCandidate])

  const effectiveKind: HotcloneSourceKind =
    kind === "all" ? (selectedCandidate?.detectedKind ?? "blueprint") : kind
  const needsBlueprint = effectiveKind === "blueprint" && !blueprintId?.trim()
  const preflightRef =
    effectiveKind === "blueprint"
      ? (blueprintId?.trim() ?? "")
      : (lab?.trim() ?? selectedCandidate?.goadLab ?? "")
  const preflightEnabled = !!value && !!selectedCandidate?.eligible && !needsBlueprint

  const preflightQuery = useQuery({
    queryKey: queryKeys.hotcloneConversionPreflight(scopeTag, effectiveKind, value, preflightRef),
    queryFn: () =>
      preflightSourceConversion({
        kind: effectiveKind,
        rangeId: value,
        ...(effectiveKind === "blueprint" && blueprintId ? { blueprintId } : {}),
        ...(effectiveKind === "goad" && (lab || selectedCandidate?.goadLab)
          ? { lab: lab || selectedCandidate?.goadLab || undefined }
          : {}),
      }),
    enabled: preflightEnabled,
    staleTime: 10_000,
    retry: false,
  })

  const preflightEligible = preflightEnabled && preflightQuery.data?.eligible === true

  useEffect(() => {
    onEligibleChange?.(preflightEligible)
  }, [onEligibleChange, preflightEligible])

  return (
    <div className="space-y-3">
      <div className="flex items-center justify-between gap-2">
        <Label htmlFor={id}>Existing deployed range (all users)</Label>
        {allCandidates.length > 0 ? (
          <span className="text-xs text-muted-foreground">
            {eligibleCandidates.length} eligible{ineligibleCandidates.length > 0 ? `, ${ineligibleCandidates.length} ineligible` : ""}
          </span>
        ) : null}
      </div>

      {allCandidates.length > 5 ? (
        <div className="relative">
          <Search className="pointer-events-none absolute left-2.5 top-2.5 h-3.5 w-3.5 text-muted-foreground" aria-hidden />
          <Input
            id={id}
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Filter by range ID, owner, or lab…"
            className="pl-8 h-8 text-xs"
          />
        </div>
      ) : null}

      {candidatesQuery.isLoading ? (
        <div className="flex items-center gap-2 rounded-md border border-border px-3 py-3 text-xs text-muted-foreground">
          <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden />
          Loading deployed ranges across all users…
        </div>
      ) : candidatesQuery.error ? (
        <Alert variant="destructive">
          <XCircle className="h-4 w-4" />
          <AlertDescription className="text-xs">
            Could not load deployed ranges: {candidatesQuery.error instanceof Error ? candidatesQuery.error.message : String(candidatesQuery.error)}
          </AlertDescription>
        </Alert>
      ) : eligibleCandidates.length === 0 ? (
        <div className="rounded-md border border-border bg-muted/20 px-3 py-3 text-xs text-muted-foreground space-y-1">
          <p>
            No eligible {kind === "goad" ? "GOAD" : kind === "blueprint" ? "Blueprint" : "Ludus or GOAD"} ranges found across any user account.
          </p>
          <p>
            Ranges must be in <span className="font-mono">SUCCESS</span> state, have testing mode disabled, and have deployed VMs.
          </p>
        </div>
      ) : (
        <div className="max-h-52 space-y-1.5 overflow-y-auto pr-1" role="radiogroup" aria-label="Eligible existing ranges">
          {eligibleCandidates.map((c) => {
            const selected = c.rangeId === value
            return (
              <button
                key={c.rangeId}
                type="button"
                role="radio"
                aria-checked={selected}
                onClick={() => onChange(c.rangeId)}
                className={cn(
                  "w-full rounded-md border px-3 py-2 text-left transition-colors",
                  selected
                    ? "border-primary bg-primary/10"
                    : "border-border hover:border-primary/50 hover:bg-accent/40",
                )}
              >
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2 min-w-0">
                    <span className="font-mono text-xs font-semibold text-foreground truncate">{c.rangeId}</span>
                    <span className="text-xs text-muted-foreground truncate">owner: {c.ownerUsername}</span>
                  </div>
                  <div className="flex items-center gap-1.5 flex-shrink-0">
                    <span className="text-[11px] text-muted-foreground">
                      {c.runningVmCount}/{c.vmCount} running
                    </span>
                    {selected ? <Check className="h-3.5 w-3.5 text-primary" aria-hidden /> : null}
                  </div>
                </div>
                <div className="mt-1 flex flex-wrap items-center gap-1.5">
                  {c.goadLab ? (
                    <Badge variant="secondary" className="text-[10px]">
                      {kind === "all" ? `GOAD · ${c.goadLab}` : c.goadLab}
                      {c.goadExtensions.length > 0 ? ` + ${c.goadExtensions.join(", ")}` : ""}
                    </Badge>
                  ) : kind === "all" ? (
                    <Badge variant="secondary" className="text-[10px]">
                      Ludus Range
                    </Badge>
                  ) : null}
                  {c.isDefaultRange ? (
                    <Badge variant="outline" className="text-[10px]">
                      Default range
                    </Badge>
                  ) : null}
                  {c.isPriorHotclone ? (
                    <Badge variant="outline" className="text-[10px]">
                      Hot Clone
                    </Badge>
                  ) : null}
                  {c.rangeNumber != null ? (
                    <span className="text-[10px] font-mono text-muted-foreground">10.{c.rangeNumber}.x.x</span>
                  ) : null}
                </div>
              </button>
            )
          })}
        </div>
      )}

      {ineligibleCandidates.length > 0 ? (
        <div className="space-y-1.5">
          <button
            type="button"
            className="text-xs text-muted-foreground underline underline-offset-2 hover:text-foreground"
            onClick={() => setShowIneligible((v) => !v)}
          >
            {showIneligible ? "Hide" : "Show"} {ineligibleCandidates.length} ineligible range
            {ineligibleCandidates.length === 1 ? "" : "s"}
          </button>
          {showIneligible ? (
            <div className="max-h-40 space-y-1.5 overflow-y-auto rounded-md border border-border/70 bg-muted/15 p-2">
              {ineligibleCandidates.map((c) => (
                <div key={c.rangeId} className="rounded border border-border/50 bg-background/60 px-2.5 py-1.5 text-xs">
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-mono font-medium text-muted-foreground">{c.rangeId}</span>
                    <span className="text-[11px] text-muted-foreground">owner: {c.ownerUsername}</span>
                  </div>
                  <ul className="mt-1 list-disc space-y-0.5 pl-4 text-[11px] text-muted-foreground">
                    {c.reasons.map((reason) => (
                      <li key={reason}>{reason}</li>
                    ))}
                  </ul>
                </div>
              ))}
            </div>
          ) : null}
        </div>
      ) : null}

      {extraControls}

      {value && needsBlueprint ? (
        <p className="text-xs text-muted-foreground">
          Choose the matching Blueprint to run full VM, disk, and config compatibility checks on <span className="font-mono">{value}</span>.
        </p>
      ) : null}

      {preflightEnabled ? (
        preflightQuery.isLoading ? (
          <div className="flex items-center gap-2 rounded-md border border-border px-3 py-2 text-xs text-muted-foreground">
            <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden />
            Checking VMs, disks, storage, and config for <span className="font-mono">{value}</span>…
          </div>
        ) : preflightQuery.error ? (
          <Alert variant="destructive">
            <XCircle className="h-4 w-4" />
            <AlertDescription className="text-xs">
              Preflight failed: {preflightQuery.error instanceof Error ? preflightQuery.error.message : String(preflightQuery.error)}
            </AlertDescription>
          </Alert>
        ) : preflightQuery.data ? (
          preflightQuery.data.eligible ? (
            <Alert>
              <CheckCircle2 className="h-4 w-4 text-emerald-500" />
              <AlertDescription className="space-y-1.5 text-xs">
                <p>
                  <strong className="font-medium text-foreground">Eligible to convert.</strong>{" "}
                  Full-clones {preflightQuery.data.vmCount} VM{preflightQuery.data.vmCount === 1 ? "" : "s"} into a new{" "}
                  <span className="font-mono">HC*</span> source range owned by <span className="font-mono">hotclone</span>
                  {preflightQuery.data.targetStorage ? (
                    <> on storage <span className="font-mono">{preflightQuery.data.targetStorage}</span></>
                  ) : null}
                  . Original range <span className="font-mono">{value}</span> stays intact.
                </p>
                {preflightQuery.data.warnings.length > 0 ? (
                  <ul className="list-disc space-y-0.5 pl-4 text-muted-foreground">
                    {preflightQuery.data.warnings.map((w, idx) => (
                      <li key={`${w.code}-${idx}`}>
                        {w.vm ? <span className="font-mono">{w.vm}: </span> : null}
                        {w.message}
                      </li>
                    ))}
                  </ul>
                ) : null}
              </AlertDescription>
            </Alert>
          ) : (
            <Alert variant="destructive">
              <AlertTriangle className="h-4 w-4" />
              <AlertDescription className="space-y-1 text-xs">
                <p className="font-medium">Range {value} cannot be converted:</p>
                <ul className="list-disc space-y-0.5 pl-4">
                  {preflightQuery.data.blockers.map((b, idx) => (
                    <li key={`${b.code}-${idx}`}>
                      {b.vm ? <span className="font-mono">{b.vm}: </span> : null}
                      {b.message}
                    </li>
                  ))}
                </ul>
              </AlertDescription>
            </Alert>
          )
        ) : null
      ) : null}

      <p className="text-xs text-muted-foreground">
        Converting performs an independent full clone (never linked to the user&apos;s disks), re-addresses guests into a fresh{" "}
        <span className="font-mono">HC*</span> range owned by <span className="font-mono">hotclone</span>, and leaves the original range untouched.
      </p>
    </div>
  )
}
