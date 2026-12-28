"use client"

import { useState, useEffect, useCallback, useMemo, Fragment, useRef } from "react"
import Link from "next/link"
import { previewSlice, ShowAllBar } from "@/components/ui/show-all-bar"
import { useRouter, useSearchParams } from "next/navigation"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import { queryKeys } from "@/lib/ui/query-keys"
import { markTemplatesFromProxmox } from "@/lib/proxmox/proxmox-template-guests"
import { fetchProxmoxGuests } from "@/lib/templates/template-proxmox-client"
import { TemplateBuildHelp } from "@/components/range/builder/template-build-help"
import { STALE } from "@/lib/ui/query-client"
import { useEffectiveScopeTag } from "@/lib/session/effective-scope-context"
import { useScopeGeneration } from "@/hooks/use-scope-generation"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import { Button } from "@/components/ui/button"
import { Badge } from "@/components/ui/badge"
import { LogViewerCompound } from "@/components/range/log-viewer"
import { splitLogText } from "@/lib/logs/strip-ansi"
import {
  BookTemplate,
  RefreshCw,
  Play,
  StopCircle,
  Trash2,
  CheckCircle2,
  XCircle,
  Loader2,
  Activity,
  Plus,
  Download,
  ChevronDown,
  ChevronRight,
  GitBranch,
  AlertTriangle,
  Check,
  Monitor,
  Apple,
  HelpCircle,
  History,
  ArrowLeft,
} from "lucide-react"
import { ludusApi } from "@/lib/ui/api"
import { LogHistoryList } from "@/components/range/log-history-list"
import type { TemplateObject, LogHistoryEntry } from "@/lib/core/types"
import { cn, extractArray } from "@/lib/core/utils"
import { useToast } from "@/hooks/use-toast"
import { ToastAction } from "@/components/ui/toast"
import type { TemplateDeleteErrorCode } from "@/lib/templates/template-delete-errors"
import { tryToastLudusSlowHttpError } from "@/lib/ludus/ludus-timeout-ui"
import { useConfirm } from "@/hooks/use-confirm"
import { ConfirmBar } from "@/components/ui/confirm-bar"
import {
  buildCatalogTemplatePresenceMap,
  catalogMatchesInstalledName,
  getCatalogTemplatePresence,
  resolveInstalledTemplateName,
  type CatalogTemplatePresence,
} from "@/lib/templates/template-install-match"
import { useSourceInstalledProvenance } from "@/hooks/use-source-installed-provenance"
import {
  SourceRepoLink,
  SourceSyncControls,
} from "@/components/sources/source-installed-controls"
import { ExpandableCardTrigger } from "@/components/ui/expandable-card-trigger"
import {
  mapRegisteredSources,
  pickDefaultRegisteredSource,
  registeredSourceOptionLabel,
  type RegisteredLudusSource,
} from "@/lib/sources/registered-ludus-sources"

// ── Template source types ─────────────────────────────────────────────────────

interface SourceTemplate {
  name:    string
  path:    string
  files:   string[]
  apiBase: string
  ref:     string
  version?: string
  state?: string
  catalogSource?: "ludus" | "github"
}

// ── Add from Source panel ─────────────────────────────────────────────────────

function AddFromSource({
  templatePresence,
  ludusTemplates,
  onAdded,
  startOpen = false,
  wantedNames = [],
}: {
  templatePresence: Map<string, CatalogTemplatePresence>
  ludusTemplates: Array<{ name: string; built: boolean; version?: string }>
  onAdded: () => void
  /** Open the catalog when Range Builder sent the user here to add a template. */
  startOpen?: boolean
  wantedNames?: string[]
}) {
  const { toast } = useToast()
  const scopeTag = useEffectiveScopeTag()
  const [open, setOpen] = useState(startOpen)
  const wantedPicked = useRef(false)
  const [registeredSourceId, setRegisteredSourceId] = useState("")
  const [sourceTemplates, setSourceTemplates] = useState<SourceTemplate[]>([])
  const [loadingSource, setLoadingSource] = useState(false)
  const [catalogReady, setCatalogReady] = useState(false)
  const [sourceError, setSourceError] = useState<string | null>(null)
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [adding, setAdding] = useState(false)
  const [addResults, setAddResults] = useState<{name:string;success:boolean;message:string}[]>([])
  const [showAllCatalog, setShowAllCatalog] = useState(false)

  const { data: ludusSourcesMeta, isFetched: sourcesFetched } = useQuery({
    queryKey: queryKeys.sources(scopeTag),
    queryFn: async () => {
      const res = await fetch("/api/sources")
      const json = await res.json()
      return {
        available: json.available !== false && res.ok,
        sources: (json.sources ?? []) as Array<{ sourceID?: string; id?: string; url?: string }>,
      }
    },
    enabled: open,
    staleTime: STALE.long,
  })

  const registeredSources = useMemo(
    () => mapRegisteredSources(ludusSourcesMeta?.sources ?? []),
    [ludusSourcesMeta],
  )

  const fetchSource = useCallback(async () => {
    if (!registeredSourceId) return
    setLoadingSource(true)
    setCatalogReady(false)
    setSourceError(null)
    setSourceTemplates([])
    setSelected(new Set())
    setAddResults([])
    try {
      const params = new URLSearchParams({
        source: "registered",
        sourceId: registeredSourceId,
      })
      const res = await fetch(`/api/templates/sources?${params}`)
      const data = await res.json()
      if (data.error) throw new Error(data.error)
      setSourceTemplates(data.templates ?? [])
    } catch (err) {
      setSourceError((err as Error).message)
    } finally {
      setLoadingSource(false)
      setCatalogReady(true)
    }
  }, [registeredSourceId])

  useEffect(() => {
    if (!open || registeredSources.length === 0) return
    const def = pickDefaultRegisteredSource(registeredSources)
    if (!def) return
    setRegisteredSourceId((prev) =>
      prev && registeredSources.some((s) => s.id === prev) ? prev : def.id,
    )
  }, [open, registeredSources])

  useEffect(() => {
    if (!open || !registeredSourceId) return
    void fetchSource()
  }, [open, registeredSourceId, fetchSource])

  useEffect(() => {
    if (startOpen) setOpen(true)
  }, [startOpen])

  useEffect(() => {
    if (sourceTemplates.length === 0) {
      wantedPicked.current = false
      return
    }
    if (wantedPicked.current || wantedNames.length === 0) return
    const names = sourceTemplates
      .filter((template) =>
        wantedNames.some(
          (wanted) => template.name === wanted || catalogMatchesInstalledName(template.name, wanted),
        ),
      )
      .filter((template) => getCatalogTemplatePresence(template.name, templatePresence) !== "built")
      .map((template) => template.name)
    if (names.length === 0) return
    wantedPicked.current = true
    setSelected(new Set(names))
  }, [sourceTemplates, wantedNames, templatePresence])

  const toggleSelect = (name: string) => {
    setSelected((prev) => {
      const next = new Set(prev)
      if (next.has(name)) next.delete(name)
      else next.add(name)
      return next
    })
  }

  const handleAdd = async () => {
    if (selected.size === 0) return
    setAdding(true)
    setAddResults([])
    try {
      const toAdd = sourceTemplates
        .filter((t) => selected.has(t.name))
        .map(({ name, path, apiBase, ref }) => ({ name, path, apiBase, ref }))

      const res  = await fetch("/api/templates/add", {
        method:  "POST",
        headers: { "Content-Type": "application/json" },
        body:    JSON.stringify({ templates: toAdd }),
      })
      const data = await res.json()
      const results: {name:string;success:boolean;message:string}[] = data.results ?? []
      setAddResults(results)

      const ok  = results.filter((r) => r.success).length
      const err = results.filter((r) => !r.success).length
      if (ok > 0)  toast({ title: `${ok} template${ok > 1 ? "s" : ""} added`, description: "You can now build them from the list above." })
      if (err > 0) toast({ variant: "destructive", title: `${err} template${err > 1 ? "s" : ""} failed`, description: "See details below." })
      if (ok > 0) {
        setSelected(new Set())
        onAdded()
      }
    } catch (err) {
      toast({ variant: "destructive", title: "Add failed", description: (err as Error).message })
    } finally {
      setAdding(false)
    }
  }

  const presenceOf = (name: string) => getCatalogTemplatePresence(name, templatePresence)

  const sharedCatalog = registeredSources.find((s) => s.id === registeredSourceId)?.sharedCatalog === true
  const alreadyAdded = sourceTemplates.filter((t) => presenceOf(t.name) === "added")
  const alreadyBuilt = sourceTemplates.filter((t) => presenceOf(t.name) === "built")
  const wantedInCatalog = wantedNames.filter((wanted) =>
    sourceTemplates.some(
      (template) => template.name === wanted || catalogMatchesInstalledName(template.name, wanted),
    ),
  )

  return (
    <Card>
      <ExpandableCardTrigger
        open={open}
        onToggle={() => setOpen((o) => !o)}
        icon={GitBranch}
        title="Add Templates from Source"
        subtitle="— pick a source registered on the Sources page"
      />

      {open && (
        <CardContent className="space-y-4">
          {wantedNames.length > 0 && catalogReady && wantedInCatalog.length === 0 && (
            <p className="text-xs text-muted-foreground">
              {wantedNames.join(", ")} is not in this source. Choose another source, then add it and build it.
            </p>
          )}
          {wantedInCatalog.length > 0 && (
            <p className="text-xs text-muted-foreground">
              Range Builder needs {wantedInCatalog.join(", ")}. It is selected below. Add it, then build it from the template list.
            </p>
          )}
          {sourcesFetched && registeredSources.length === 0 ? (
            <p className="text-xs text-muted-foreground">
              No sources yet.{" "}
              <Link href="/sources" className="text-primary hover:underline">
                Add one on Sources
              </Link>
              , then install its templates here.
            </p>
          ) : (
            <div className="flex flex-wrap items-end gap-3">
              <div className="min-w-[240px] flex-1">
                <label className="mb-1 block text-xs text-muted-foreground" htmlFor="template-source">
                  Source
                </label>
                <select
                  id="template-source"
                  className="w-full rounded-md border border-border bg-background px-3 py-2 text-xs"
                  value={registeredSourceId}
                  onChange={(e) => {
                    setRegisteredSourceId(e.target.value)
                    setSourceTemplates([])
                    setCatalogReady(false)
                    setAddResults([])
                    setSourceError(null)
                    setShowAllCatalog(false)
                  }}
                >
                  {registeredSources.length === 0 && <option value="">Loading sources…</option>}
                  {registeredSources.map((s: RegisteredLudusSource) => (
                    <option key={s.id} value={s.id}>
                      {registeredSourceOptionLabel(s)}
                    </option>
                  ))}
                </select>
              </div>
              <Button
                size="sm"
                variant="outline"
                onClick={() => void fetchSource()}
                disabled={loadingSource || !registeredSourceId}
              >
                {loadingSource
                  ? <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  : <RefreshCw className="h-3.5 w-3.5" />}
                Reload
              </Button>
              {sourceTemplates.length > 0 && !sharedCatalog && (
                <Button
                  size="sm"
                  onClick={handleAdd}
                  disabled={selected.size === 0 || adding}
                >
                  {adding
                    ? <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    : <Download className="h-3.5 w-3.5" />}
                  {adding ? "Adding…" : `Add Selected (${selected.size})`}
                </Button>
              )}
              <Link href="/sources" className="pb-2 text-xs text-muted-foreground hover:text-primary">
                Manage sources
              </Link>
            </div>
          )}
          {sharedCatalog && (
            <p className="text-xs text-muted-foreground">
              Shared by an admin. Built templates are already usable in ranges. An admin installs new template definitions from this source.
            </p>
          )}

          {sourceError && (
            <div className="flex items-center gap-2 text-xs text-destructive bg-destructive/10 rounded px-3 py-2">
              <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
              {sourceError}
            </div>
          )}

          {/* Fetched templates grid — installed items shown but not selectable */}
          {sourceTemplates.length > 0 && (
            <div className="space-y-2">
              <p className="text-xs font-semibold text-muted-foreground uppercase tracking-wider">
                Catalog ({sourceTemplates.length})
                {(alreadyAdded.length > 0 || alreadyBuilt.length > 0) && (
                  <span className="font-normal normal-case text-muted-foreground/80">
                    {alreadyAdded.length > 0 && ` · ${alreadyAdded.length} added`}
                    {alreadyBuilt.length > 0 && ` · ${alreadyBuilt.length} built`}
                  </span>
                )}
              </p>
              <div className="rounded-lg border border-border">
              <div className="grid grid-cols-2 gap-2 p-2 sm:grid-cols-3">
                {previewSlice(sourceTemplates, showAllCatalog).map((t) => {
                  const presence = presenceOf(t.name)
                  const onLudus = presence !== "none"
                  const ludusName = onLudus
                    ? resolveInstalledTemplateName(t.name, ludusTemplates)
                    : null
                  const result = addResults.find((r) => r.name === t.name)
                  const folder = t.path.replace(/\/+$/, "").split("/").filter(Boolean).pop()
                  return (
                    <button
                      key={t.name}
                      type="button"
                      disabled={onLudus}
                      onClick={() => !onLudus && toggleSelect(t.name)}
                      className={cn(
                        "text-left rounded-lg border p-3 text-xs transition-colors",
                        onLudus
                          ? "border-border/60 bg-muted/30 opacity-80 cursor-default"
                          : selected.has(t.name)
                            ? "border-primary bg-primary/10"
                            : "border-border hover:border-primary/50",
                      )}
                    >
                      <div className="flex items-center gap-2 mb-1">
                        {!onLudus && (
                          <input
                            type="checkbox"
                            className="rounded shrink-0"
                            checked={selected.has(t.name)}
                            onChange={() => toggleSelect(t.name)}
                            onClick={(e) => e.stopPropagation()}
                          />
                        )}
                        {presence === "built" && (
                          <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-status-success" />
                        )}
                        {presence === "added" && (
                          <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-status-warning" />
                        )}
                        <code className="font-mono font-medium text-primary truncate">{t.name}</code>
                        {presence === "built" && (
                          <Badge variant="success" className="text-[10px] ml-auto shrink-0">Built</Badge>
                        )}
                        {presence === "added" && (
                          <Badge variant="warning" className="text-[10px] ml-auto shrink-0">Added</Badge>
                        )}
                        {!onLudus && result && (
                          result.success
                            ? <Check className="h-3 w-3 text-status-success ml-auto shrink-0" />
                            : <XCircle className="h-3 w-3 text-destructive ml-auto shrink-0" />
                        )}
                      </div>
                      <p className="text-muted-foreground/70 truncate pl-5">
                        {ludusName && ludusName !== t.name
                          ? `as ${ludusName}`
                          : folder && folder !== t.name
                            ? `folder ${folder}`
                            : t.version
                              ? `v${t.version}`
                              : t.files.find((f) => f.endsWith(".pkr.hcl") || f.endsWith(".pkr.json")) ?? t.files[0] ?? ""}
                      </p>
                    </button>
                  )
                })}
              </div>
              <ShowAllBar expanded={showAllCatalog} count={sourceTemplates.length} onToggle={() => setShowAllCatalog((v) => !v)} />
              </div>
            </div>
          )}

          {/* Per-template add results */}
          {addResults.length > 0 && (
            <div className="space-y-1">
              {addResults.map((r) => (
                <div
                  key={r.name}
                  className={cn(
                    "flex items-start gap-2 text-xs rounded px-3 py-2",
                    r.success ? "bg-status-success/10 text-status-success" : "bg-destructive/10 text-destructive"
                  )}
                >
                  {r.success ? <CheckCircle2 className="h-3.5 w-3.5 shrink-0 mt-0.5" /> : <XCircle className="h-3.5 w-3.5 shrink-0 mt-0.5" />}
                  <div>
                    <span className="font-mono font-medium">{r.name}</span>
                    {r.message && <span className="ml-2 opacity-80">{r.message}</span>}
                  </div>
                </div>
              ))}
            </div>
          )}

          {loadingSource && sourceTemplates.length === 0 && (
            <div className="flex items-center justify-center gap-2 py-4 text-xs text-muted-foreground">
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
              Loading templates…
            </div>
          )}
          {catalogReady && !loadingSource && !sourceError && sourceTemplates.length === 0 && registeredSourceId && (
            <p className="py-4 text-center text-xs text-muted-foreground">
              This source has no templates.
            </p>
          )}
        </CardContent>
      )}
    </Card>
  )
}

// ── OS badge ─────────────────────────────────────────────────────────────────

type LudusOS = "linux" | "windows" | "macos" | "other"

function OsBadge({ os }: { os?: LudusOS }) {
  if (!os) return null
  const map: Record<LudusOS, { icon: React.ReactNode; label: string; cls: string }> = {
    linux:   { icon: <Monitor className="h-3 w-3" />,    label: "Linux",   cls: "text-status-warning" },
    windows: { icon: <Monitor className="h-3 w-3" />,    label: "Windows", cls: "text-status-info" },
    macos:   { icon: <Apple className="h-3 w-3" />,      label: "macOS",   cls: "text-muted-foreground" },
    other:   { icon: <HelpCircle className="h-3 w-3" />, label: "Other",   cls: "text-muted-foreground" },
  }
  const { icon, label, cls } = map[os] ?? map.other
  return (
    <span className={cn("flex items-center gap-1 text-xs font-mono", cls)}>
      {icon}
      {label}
    </span>
  )
}

/** Remounts for a new effective user, so nothing the last one loaded or typed stays on screen. */
export function TemplatesPageClient() {
  const { id } = useScopeGeneration()
  return <TemplatesPage key={id} />
}

function TemplatesPage() {
  const { toast } = useToast()
  const router = useRouter()
  const queryClient = useQueryClient()
  const scopeTag = useEffectiveScopeTag()
  const { pendingAction, confirm, cancelConfirm, commitConfirm } = useConfirm()

  const [building, setBuilding] = useState(false)
  const [selectedTemplates, setSelectedTemplates] = useState<Set<string>>(new Set())
  const [logLines, setLogLines] = useState<string[]>([])
  const [showLogs, setShowLogs] = useState(false)
  const buildLogsRef = useRef<HTMLDivElement>(null)
  const [filterBuilt, setFilterBuilt] = useState<"all" | "built" | "added">("all")
  const searchParams = useSearchParams()
  const buildGuide = useMemo(
    () => searchParams.getAll("build").map((name) => name.trim()).filter(Boolean),
    [searchParams],
  )
  const addGuide = useMemo(
    () => searchParams.getAll("add").map((name) => name.trim()).filter(Boolean),
    [searchParams],
  )
  const buildGuideApplied = useRef(false)

  // ── Build history ─────────────────────────────────────────────────────────
  const [buildHistoryOpen, setBuildHistoryOpen] = useState(false)
  const [selectedBuildLogId, setSelectedBuildLogId] = useState<string | null>(null)
  const [buildHistoryLines, setBuildHistoryLines] = useState<string[]>([])
  const [buildHistoryDetailLoading, setBuildHistoryDetailLoading] = useState(false)
  // Ludus's /templates/logs/history currently returns every deploy log the
  // backend has on disk (template builds AND range deploys share the same
  // table). This toggle filters to rows whose `template` field matches a
  // known template name, which is the cheapest reliable discriminator we
  // have on the client. "Show all" flips back to the raw upstream list.
  const [buildHistoryShowAll, setBuildHistoryShowAll] = useState(false)

  const { data: buildHistory = [], isLoading: buildHistoryLoading, isFetching: buildHistoryRefreshing } = useQuery({
    queryKey: queryKeys.templateLogHistory(scopeTag),
    queryFn: async () => {
      const result = await ludusApi.getTemplateLogHistory()
      return extractArray<LogHistoryEntry>(result.data as unknown)
    },
    staleTime: STALE.short,
  })

  const handleSelectBuildLog = useCallback(async (logId: string) => {
    setBuildHistoryOpen(true)
    setSelectedBuildLogId(logId)
    setBuildHistoryLines([])
    setBuildHistoryDetailLoading(true)
    const result = await ludusApi.getTemplateLogHistoryById(logId)
    if (result.data?.result) {
      setBuildHistoryLines(splitLogText(result.data.result))
    }
    setBuildHistoryDetailLoading(false)
  }, [])

  const clearBuildHistorySelection = useCallback(() => {
    setSelectedBuildLogId(null)
    setBuildHistoryLines([])
  }, [])

  // Template list — refetch when a Packer build finishes (invalidate below).
  const { data: templates = [], isLoading: loading } = useQuery({
    queryKey: queryKeys.templates(scopeTag),
    queryFn: async () => {
      const result = await ludusApi.listTemplates()
      return extractArray<TemplateObject>(result.data as unknown)
    },
    staleTime: STALE.long,
  })

  const { data: proxmoxGuests = [] } = useQuery({
    queryKey: queryKeys.proxmoxTemplateGuests(scopeTag),
    queryFn: fetchProxmoxGuests,
    staleTime: STALE.short,
    retry: false,
  })
  const listed = useMemo(
    () => markTemplatesFromProxmox(templates, proxmoxGuests),
    [proxmoxGuests, templates],
  )

  const templateInstalled = useMemo(
    () => templates.map((t) => ({ name: t.name, version: t.version })),
    [templates],
  )
  const sourceProvenance = useSourceInstalledProvenance({ templates: templateInstalled })
  const invalidateTemplates = useCallback(() => {
    queryClient.invalidateQueries({ queryKey: queryKeys.templates(scopeTag) })
  }, [queryClient, scopeTag])

  // Names of every template currently known to Ludus. Used to decide which
  // rows in /templates/logs/history are actual packer builds vs range deploys.
  const templateNames = useMemo(() => new Set(templates.map((t) => t.name)), [templates])

  useEffect(() => {
    if (loading || buildGuideApplied.current || buildGuide.length === 0) return
    const unbuilt = buildGuide.filter((name) => listed.some((template) => template.name === name && !template.built))
    if (unbuilt.length === 0) return
    buildGuideApplied.current = true
    setFilterBuilt("all")
    setSelectedTemplates(new Set(unbuilt))
    const first = unbuilt[0]
    window.setTimeout(() => {
      document.getElementById(`template-row-${first}`)?.scrollIntoView({ block: "center" })
    }, 0)
  }, [loading, buildGuide, listed])

  const visibleBuildHistory = useMemo(() => {
    if (buildHistoryShowAll) return buildHistory
    // If templates haven't loaded yet, fall back to the raw list so we don't
    // flash "0 entries" while the name set is warming up.
    if (templateNames.size === 0) return buildHistory
    return buildHistory.filter((e) => !!e.template && templateNames.has(e.template))
  }, [buildHistory, templateNames, buildHistoryShowAll])

  const hiddenBuildHistoryCount = buildHistory.length - visibleBuildHistory.length

  const lastLogTextRef = useRef<string | null>(null)
  const fetchLogs = useCallback(async () => {
    const logsResult = await ludusApi.getTemplateLogs()
    if (logsResult.data) {
      const logText = (logsResult.data as { result?: string })?.result || ""
      // The API returns the full blob every poll; skip the re-parse + re-render
      // when the content hasn't changed (idle phases between build steps).
      if (logText === lastLogTextRef.current) return
      lastLogTextRef.current = logText
      const parsed = splitLogText(logText)
      if (parsed.length > 0) setLogLines(parsed)
    }
  }, [])

  // Poll Packer status while this page is open so builds started from the
  // assistant (or another tab) still flip Built status without a manual refresh.
  // Fast while a build runs, also in a hidden tab. Slow when idle and visible.
  const wasBuildingRef = useRef(false)
  const { data: statusActive } = useQuery({
    queryKey: queryKeys.templateStatus(scopeTag),
    queryFn: async () => {
      const result = await ludusApi.getTemplateStatus()
      const data = result.data ?? null
      if (result.error && data == null) return false
      return Array.isArray(data) ? data.length > 0 : data != null
    },
    refetchInterval: (query) => (building || query.state.data ? 3_000 : 15_000),
    refetchIntervalInBackground: building,
    refetchOnWindowFocus: true,
    staleTime: 0,
  })

  useEffect(() => {
    if (statusActive === undefined) return
    if (statusActive) {
      wasBuildingRef.current = true
      setBuilding(true)
      setShowLogs(true)
      return
    }
    setBuilding(false)
    if (!wasBuildingRef.current) return
    wasBuildingRef.current = false
    void queryClient.invalidateQueries({ queryKey: queryKeys.templates(scopeTag) })
    void queryClient.invalidateQueries({ queryKey: queryKeys.templateLogHistory(scopeTag) })
    // Ludus can lag a beat after /templates/status clears — second pass.
    const t = window.setTimeout(() => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.templates(scopeTag) })
      void queryClient.invalidateQueries({ queryKey: queryKeys.templateLogHistory(scopeTag) })
    }, 2500)
    return () => window.clearTimeout(t)
  }, [statusActive, queryClient, scopeTag])

  // Poll live Packer logs while a build is active
  useEffect(() => {
    if (!building) return
    void fetchLogs()
    const interval = setInterval(() => {
      void fetchLogs()
    }, 3000)
    return () => clearInterval(interval)
  }, [building, fetchLogs])

  const toggleSelect = (name: string) => {
    setSelectedTemplates((prev) => {
      const next = new Set(prev)
      if (next.has(name)) next.delete(name)
      else next.add(name)
      return next
    })
  }

  const doBuild = async (templateNames?: string[]) => {
    const names = templateNames || Array.from(selectedTemplates)
    if (names.length === 0) {
      toast({ variant: "destructive", title: "No templates selected" })
      return
    }
    setLogLines([])
    setShowLogs(true)
    setBuilding(true)
    setTimeout(() => buildLogsRef.current?.scrollIntoView({ behavior: "smooth", block: "start" }), 50)
    const result = await ludusApi.buildTemplates(names)
    if (result.error) {
      if (
        tryToastLudusSlowHttpError({
          toast,
          error: result.error,
          slowTitle: "Slow response from Ludus",
          onSlow: () => {
            setBuilding(false)
            void queryClient.invalidateQueries({ queryKey: queryKeys.templates(scopeTag) })
            void queryClient.invalidateQueries({ queryKey: queryKeys.templateLogHistory(scopeTag) })
          },
        })
      ) {
        return
      }
      toast({ variant: "destructive", title: "Build failed", description: result.error })
      setBuilding(false)
    } else {
      toast({ title: "Build started", description: `Building ${names.length} template(s)` })
    }
  }
  const handleBuild = (templateNames?: string[]) => {
    const names = templateNames || Array.from(selectedTemplates)
    if (names.length === 0) { toast({ variant: "destructive", title: "No templates selected" }); return }
    // Single-template builds are scoped so the prompt renders next to the row.
    // Multi-select builds stay unscoped (page-top bar) — no single row to attach to.
    const singleRow = templateNames && templateNames.length === 1 ? templateNames[0] : null
    confirm(
      names.length === 1 ? `Build template "${names[0]}"?` : `Build ${names.length} selected templates?`,
      () => doBuild(templateNames),
      singleRow ? `tpl-build:${singleRow}` : undefined,
    )
  }

  const doAbort = async () => {
    await ludusApi.abortTemplateBuild()
    setBuilding(false)
    toast({ title: "Build aborted" })
  }
  const handleAbort = () => confirm("Abort the running template build?", doAbort)

  const doDelete = async (name: string) => {
    try {
      const res = await fetch("/api/templates/delete", {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name }),
      })
      const data = (await res.json().catch(() => ({}))) as {
        error?: string
        message?: string
        code?: TemplateDeleteErrorCode
        actionUrl?: string
      }
      if (!res.ok) {
        toast({
          variant: "destructive",
          title:
            data.code === "TEMPLATE_IN_USE_BY_VMS"
              ? "Template in use"
              : data.code === "TEMPLATE_INCLUDED"
                ? "Cannot delete built-in template"
                : "Delete failed",
          description: data.error || `HTTP ${res.status}`,
          action: data.actionUrl ? (
            <ToastAction
              altText="View blocking VMs"
              onClick={() => router.push(data.actionUrl!)}
            >
              View blocking VMs
            </ToastAction>
          ) : undefined,
        })
        return
      }
      toast({ title: "Template deleted", description: data.message || name })
      void queryClient.invalidateQueries({ queryKey: queryKeys.templates(scopeTag) })
    } catch (err) {
      toast({
        variant: "destructive",
        title: "Delete failed",
        description: (err as Error).message,
      })
    }
  }
  const handleDelete = (name: string) =>
    confirm(
      `Delete template "${name}"? This cannot be undone.`,
      () => doDelete(name),
      `tpl-delete:${name}`,
    )

  const filtered = listed
    .filter((t) => {
      if (filterBuilt === "built") return t.built
      if (filterBuilt === "added") return !t.built
      return true
    })
    .sort((a, b) => a.name.localeCompare(b.name))

  const builtCount = listed.filter((t) => t.built).length
  const templatePresence = useMemo(
    () => buildCatalogTemplatePresenceMap(listed),
    [listed],
  )

  return (
    <div className="space-y-6">
      {/* Stats */}
      <div className="grid grid-cols-3 gap-4">
        <Card className="glass-card">
          <CardContent className="p-4">
            <p className="text-xs text-muted-foreground">Total Templates</p>
            <p className="text-2xl font-bold mt-1">{templates.length}</p>
          </CardContent>
        </Card>
        <Card className="glass-card">
          <CardContent className="p-4">
            <p className="text-xs text-muted-foreground">Built</p>
            <p className="text-2xl font-bold mt-1 text-status-success">{builtCount}</p>
          </CardContent>
        </Card>
        <Card className="glass-card">
          <CardContent className="p-4">
            <p className="text-xs text-muted-foreground">Added</p>
            <p className="text-2xl font-bold mt-1 text-status-warning">{templates.length - builtCount}</p>
          </CardContent>
        </Card>
      </div>

      {/* Actions */}
      <Card>
        <CardContent className="p-3 space-y-2">
          <ConfirmBar pending={pendingAction} onConfirm={commitConfirm} onCancel={cancelConfirm} />
          <div className="flex flex-wrap gap-2 items-center">
          <Button
            onClick={() => handleBuild()}
            disabled={building || selectedTemplates.size === 0 || !!pendingAction}
          >
            {building ? <Loader2 className="h-4 w-4 animate-spin" /> : <Play className="h-4 w-4" />}
            {building ? "Building..." : `Build Selected (${selectedTemplates.size})`}
          </Button>
          {building && (
            <Button variant="destructive" onClick={handleAbort} disabled={!!pendingAction}>
              <StopCircle className="h-4 w-4" />
              Abort
            </Button>
          )}

          <div className="flex gap-1 ml-2">
            {(["all", "built", "added"] as const).map((f) => (
              <Button
                key={f}
                size="sm"
                variant={filterBuilt === f ? "secondary" : "ghost"}
                onClick={() => setFilterBuilt(f)}
                className="capitalize text-xs"
              >
                {f}
              </Button>
            ))}
          </div>

          <div className="flex-1" />

          <Button variant="ghost" size="icon" onClick={() => queryClient.invalidateQueries({ queryKey: queryKeys.templates(scopeTag) })} disabled={loading}>
            <RefreshCw className={cn("h-4 w-4", loading && "animate-spin")} />
          </Button>
          </div>
        </CardContent>
      </Card>

      {/* Build Logs */}
      {showLogs && (
        <Card ref={buildLogsRef}>
          <CardHeader className="pb-2">
            <div className="flex items-center justify-between">
              <CardTitle className="text-sm flex items-center gap-2">
                <Activity className={cn("h-4 w-4", building && "animate-pulse text-status-warning")} />
                Packer Build Logs
                {building && <Badge variant="warning">Building</Badge>}
              </CardTitle>
              <Button size="sm" variant="ghost" onClick={() => setShowLogs(false)}>Hide</Button>
            </div>
          </CardHeader>
          <CardContent>
            <LogViewerCompound.Root lines={logLines} maxHeight="350px">
              <LogViewerCompound.Toolbar />
              <LogViewerCompound.Search />
              <LogViewerCompound.Body />
            </LogViewerCompound.Root>
          </CardContent>
        </Card>
      )}

      {/* Add from Source */}
      {(buildGuide.length > 0 || addGuide.length > 0) && (
        <Card>
          <CardContent className="space-y-2 p-4 text-sm">
            {buildGuide.length > 0 && (
              <p>
                Range Builder needs {buildGuide.join(", ")} built. The unbuilt ones are selected. Build them to finish installing.
              </p>
            )}
            {addGuide.length > 0 && (
              <p>
                Range Builder needs {addGuide.join(", ")}. Add it from a source below, then build it from the template list.
              </p>
            )}
            {buildGuide.some((name) => listed.some((template) => template.name === name && !template.built && template.proxmox !== "vm")) && (
              <Button
                size="sm"
                disabled={building || !!pendingAction}
                onClick={() =>
                  handleBuild(
                    buildGuide.filter((name) => listed.some((template) => template.name === name && !template.built && template.proxmox !== "vm")),
                  )
                }
              >
                <Play className="h-4 w-4" />
                Build missing template{buildGuide.length === 1 ? "" : "s"}
              </Button>
            )}
          </CardContent>
        </Card>
      )}

      <AddFromSource
        templatePresence={templatePresence}
        ludusTemplates={templates}
        onAdded={() => queryClient.invalidateQueries({ queryKey: queryKeys.templates(scopeTag) })}
        startOpen={addGuide.length > 0}
        wantedNames={addGuide}
      />

      {/* Build History */}
      <Card>
        <ExpandableCardTrigger
          open={buildHistoryOpen}
          onToggle={() => setBuildHistoryOpen((o) => !o)}
          icon={History}
          title="Build History"
          trailing={
            visibleBuildHistory.length > 0 ? (
              <Badge variant="secondary" className="text-xs">{visibleBuildHistory.length}</Badge>
            ) : undefined
          }
          subtitle={
            <>
              — {buildHistoryShowAll ? "all Ludus log runs (template + range)" : "past template packer runs"}
              {!buildHistoryShowAll && hiddenBuildHistoryCount > 0 && (
                <span className="ml-1">
                  ({hiddenBuildHistoryCount} range deploy{hiddenBuildHistoryCount === 1 ? "" : "s"} hidden)
                </span>
              )}
            </>
          }
        />
        {buildHistoryOpen && (
          <CardContent>
            {!selectedBuildLogId && (
              <div className="flex items-center justify-end pb-2">
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="h-7 text-xs"
                  onClick={() => setBuildHistoryShowAll((v) => !v)}
                  title={
                    buildHistoryShowAll
                      ? "Hide range deploy logs"
                      : "Ludus stores range deploys and template builds in the same history; toggle to include range deploys"
                  }
                >
                  {buildHistoryShowAll ? "Hide range deploys" : "Show all log runs"}
                </Button>
              </div>
            )}
            {selectedBuildLogId ? (
              <div className="space-y-3">
                <div className="flex items-center gap-2">
                  <Button size="sm" variant="ghost" onClick={clearBuildHistorySelection} className="gap-1.5">
                    <ArrowLeft className="h-3.5 w-3.5" />
                    Back to list
                  </Button>
                  {buildHistory.find((e) => e.id === selectedBuildLogId)?.template && (
                    <code className="font-mono text-xs text-primary">
                      {buildHistory.find((e) => e.id === selectedBuildLogId)!.template}
                    </code>
                  )}
                  {buildHistory.find((e) => e.id === selectedBuildLogId) && (
                    <Badge
                      variant={
                        buildHistory.find((e) => e.id === selectedBuildLogId)!.status.toLowerCase() === "success"
                          ? "success"
                          : buildHistory.find((e) => e.id === selectedBuildLogId)!.status.toLowerCase() === "running"
                            ? "warning"
                            : "destructive"
                      }
                      className="text-xs capitalize"
                    >
                      {buildHistory.find((e) => e.id === selectedBuildLogId)!.status}
                    </Badge>
                  )}
                </div>
                {buildHistoryDetailLoading ? (
                  <div className="flex justify-center py-8">
                    <Loader2 className="h-5 w-5 animate-spin text-muted-foreground" />
                  </div>
                ) : (
                  <LogViewerCompound.Root lines={buildHistoryLines} autoScroll={false} maxHeight="400px">
                    <LogViewerCompound.Toolbar />
                    <LogViewerCompound.Search />
                    <LogViewerCompound.Body />
                  </LogViewerCompound.Root>
                )}
              </div>
            ) : (
              <LogHistoryList
                entries={visibleBuildHistory}
                loading={buildHistoryLoading}
                onSelect={handleSelectBuildLog}
                selectedId={selectedBuildLogId}
                onRefresh={() => queryClient.invalidateQueries({ queryKey: queryKeys.templateLogHistory(scopeTag) })}
                refreshing={buildHistoryRefreshing}
                showTemplate
                emptyMessage={
                  buildHistoryShowAll
                    ? "No build history yet"
                    : hiddenBuildHistoryCount > 0
                      ? "No template builds yet — enable 'Show all log runs' to see range deploys"
                      : "No build history yet"
                }
              />
            )}
          </CardContent>
        )}
      </Card>

      {/* Template List */}
      <Card>
        <CardHeader className="pb-2">
          <CardTitle className="text-sm flex items-center gap-2">
            <BookTemplate className="h-4 w-4 text-primary" />
            Templates
            <Badge variant="secondary" className="text-xs">{filtered.length}</Badge>
          </CardTitle>
        </CardHeader>
        <CardContent>
          {loading ? (
            <div className="flex justify-center py-8">
              <Loader2 className="h-6 w-6 animate-spin text-muted-foreground" />
            </div>
          ) : (
            <div className="rounded-lg border border-border overflow-hidden">
              <table className="w-full text-sm">
                <thead>
                  <tr className="bg-muted/50 border-b border-border">
                    <th className="w-10 p-3 text-left">
                      <input
                        type="checkbox"
                        className="rounded"
                        checked={selectedTemplates.size === filtered.length && filtered.length > 0}
                        onChange={(e) => {
                          if (e.target.checked) {
                            setSelectedTemplates(new Set(filtered.map((t) => t.name)))
                          } else {
                            setSelectedTemplates(new Set())
                          }
                        }}
                      />
                    </th>
                    <th className="p-3 text-left text-xs font-semibold text-muted-foreground uppercase">Template Name</th>
                    <th className="p-3 text-left text-xs font-semibold text-muted-foreground uppercase">OS</th>
                    <th className="p-3 text-left text-xs font-semibold text-muted-foreground uppercase">Source</th>
                    <th className="p-3 text-left text-xs font-semibold text-muted-foreground uppercase">Sync</th>
                    <th className="p-3 text-left text-xs font-semibold text-muted-foreground uppercase">Status</th>
                    <th className="p-3 text-right text-xs font-semibold text-muted-foreground uppercase">Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {filtered.length === 0 ? (
                    <tr>
                      <td colSpan={7} className="p-8 text-center text-muted-foreground">
                        <BookTemplate className="h-8 w-8 mx-auto mb-2 opacity-40" />
                        <p>No templates found</p>
                      </td>
                    </tr>
                  ) : (
                    filtered.map((template) => {
                      const scopeBuild = `tpl-build:${template.name}`
                      const scopeDelete = `tpl-delete:${template.name}`
                      const rowHasPending =
                        pendingAction?.key === scopeBuild || pendingAction?.key === scopeDelete
                      const src = sourceProvenance.template(template.name)
                      return (
                        <Fragment key={template.name}>
                          <tr
                            id={`template-row-${template.name}`}
                            className={cn(
                              "border-b border-border/50 last:border-0 hover:bg-muted/30 transition-colors",
                              selectedTemplates.has(template.name) && "bg-primary/5",
                              rowHasPending && "bg-yellow-500/5",
                              (buildGuide.includes(template.name) || addGuide.includes(template.name)) &&
                                "ring-1 ring-inset ring-primary/40",
                            )}
                          >
                            <td className="p-3">
                              <input
                                type="checkbox"
                                className="rounded"
                                checked={selectedTemplates.has(template.name)}
                                onChange={() => toggleSelect(template.name)}
                              />
                            </td>
                            <td className="p-3">
                              <span className="font-mono text-xs">{template.name}</span>
                            </td>
                            <td className="p-3">
                              <OsBadge os={template.os} />
                            </td>
                            <td className="p-3">
                              {src ? (
                                <SourceRepoLink match={src} />
                              ) : (
                                <span className="text-xs text-muted-foreground">—</span>
                              )}
                            </td>
                            <td className="p-3">
                              {src ? (
                                <SourceSyncControls
                                  match={src}
                                  onResynced={invalidateTemplates}
                                />
                              ) : (
                                <span className="text-xs text-muted-foreground">—</span>
                              )}
                            </td>
                            <td className="p-3">
                              {template.built ? (
                                <div className="flex items-center gap-1.5 text-status-success">
                                  <CheckCircle2 className="h-3.5 w-3.5" />
                                  <span className="text-xs">Built</span>
                                </div>
                              ) : template.proxmox === "vm" ? (
                                <div className="flex items-center gap-1.5 text-status-warning">
                                  <AlertTriangle className="h-3.5 w-3.5" />
                                  <span className="text-xs">VM, not a template</span>
                                </div>
                              ) : (
                                <div className="flex items-center gap-1.5 text-status-warning">
                                  <AlertTriangle className="h-3.5 w-3.5" />
                                  <span className="text-xs">Added</span>
                                </div>
                              )}
                            </td>
                            <td className="p-3">
                              <div className="flex items-center justify-end gap-1">
                                {template.proxmox === "vm" ? (
                                  <TemplateBuildHelp name={template.name} row={{ name: template.name, built: false, os: template.os ?? "other", proxmox: "vm" }} quiet />
                                ) : (
                                  <Button
                                    size="icon-sm"
                                    variant="ghost"
                                    onClick={() => handleBuild([template.name])}
                                    disabled={building || template.built || (!!pendingAction && !rowHasPending)}
                                    title={template.built ? "Already built" : "Build"}
                                  >
                                    <Play className="h-3 w-3 text-status-success" />
                                  </Button>
                                )}
                                <Button
                                  size="icon-sm"
                                  variant="ghost"
                                  onClick={() => handleDelete(template.name)}
                                  disabled={!!pendingAction && !rowHasPending}
                                >
                                  <Trash2 className="h-3 w-3 text-status-error" />
                                </Button>
                              </div>
                            </td>
                          </tr>
                          {rowHasPending && (
                            <tr className="border-b border-border/50 last:border-0">
                              <td colSpan={7} className="p-2">
                                <ConfirmBar
                                  pending={pendingAction}
                                  scope={scopeBuild}
                                  onConfirm={commitConfirm}
                                  onCancel={cancelConfirm}
                                />
                                <ConfirmBar
                                  pending={pendingAction}
                                  scope={scopeDelete}
                                  onConfirm={commitConfirm}
                                  onCancel={cancelConfirm}
                                />
                              </td>
                            </tr>
                          )}
                        </Fragment>
                      )
                    })
                  )}
                </tbody>
              </table>
            </div>
          )}
        </CardContent>
      </Card>
    </div>
  )
}
