"use client"

import { useState, useMemo, useLayoutEffect, useCallback, useEffect } from "react"
import Link from "next/link"
import { previewSlice, ShowAllBar } from "@/components/ui/show-all-bar"
import { useRouter } from "next/navigation"
import { useQuery, useQueries, useQueryClient } from "@tanstack/react-query"
import { queryKeys } from "@/lib/ui/query-keys"
import { STALE } from "@/lib/ui/query-client"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import { Button } from "@/components/ui/button"
import { Badge } from "@/components/ui/badge"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Textarea } from "@/components/ui/textarea"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { Checkbox } from "@/components/ui/checkbox"
import { ScrollArea } from "@/components/ui/scroll-area"
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogFooter,
  DialogDescription,
} from "@/components/ui/dialog"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs"
import {
  Package,
  Plus,
  Trash2,
  RefreshCw,
  Play,
  Share2,
  Eye,
  Loader2,
  Copy,
  FileCode,
  ChevronDown,
  ChevronRight,
  GitBranch,
  AlertTriangle,
  Check,
  XCircle,
  Download,
  CheckCircle2,
  Pencil,
} from "lucide-react"
import { ludusApi } from "@/lib/ui/api"
import type {
  BlueprintListItem,
  BlueprintAccessUserItem,
  BlueprintAccessGroupItem,
  UserObject,
  GroupObject,
  RangeAccessEntry,
  RangeObject,
} from "@/lib/core/types"
import { useToast } from "@/hooks/use-toast"
import { cn, formatDate } from "@/lib/core/utils"
import { useRange } from "@/lib/range/range-context"
import { useEffectiveScopeTag } from "@/lib/session/effective-scope-context"
import { useScopeGeneration } from "@/hooks/use-scope-generation"
import { useShellSession } from "@/components/providers/shell-session-provider"
import { tryToastLudusSlowHttpError } from "@/lib/ludus/ludus-timeout-ui"
import { BlueprintDependenciesPanel } from "@/components/blueprints/blueprint-dependencies-panel"
import { YamlEditor } from "@/components/range/yaml-editor"
import { applyBlueprintToRange } from "@/lib/blueprints/blueprint-apply"
import { HotcloneDeployOption, useHotcloneAvailability } from "@/components/hotclone/hotclone-deploy-option"
import { HotcloneDeployDialog } from "@/components/hotclone/hotclone-deploy-dialog"
import { CreateHotCloneButton } from "@/components/hotclone/create-hot-clone-button"
import { HotcloneReadyBadge, useHotcloneReadyCatalog } from "@/components/hotclone/hotclone-ready-catalog"
import { findReadyBlueprintSource } from "@/lib/hotclone/ready-match"
import { deployRequestForBlueprintDialog } from "@/lib/hotclone/deploy-request"
import type { HotcloneDeployRequest } from "@/lib/hotclone/types"
import { ExpandableCardTrigger } from "@/components/ui/expandable-card-trigger"
import { ludusSourceRegistrant } from "@/lib/sources/ludus-source-ref"
import {
  mapRegisteredSources,
  pickDefaultRegisteredSource,
  registeredSourceOptionLabel,
  type RegisteredLudusSource,
} from "@/lib/sources/registered-ludus-sources"
import {
  buildInstalledBlueprintIds,
  formatVersionTransition,
  isBlueprintCatalogEntryInstalled,
  isMissingOrUnknownVersion,
} from "@/lib/sources/source-catalog-presence"
import { useInstalledBlueprintVersions } from "@/hooks/use-installed-blueprint-versions"
import { useSourceInstalledProvenance } from "@/hooks/use-source-installed-provenance"
import {
  SourceRepoLink,
  SourceSyncControls,
} from "@/components/sources/source-installed-controls"
import { consolidateBlueprintList } from "@/lib/blueprints/blueprint-list-consolidate"
import { parseBlueprintBulkErrors } from "@/lib/blueprints/blueprint-bulk-response"
import { isSourceCatalogBlueprintId, normalizeBlueprintList } from "@/lib/blueprints/blueprint-list-normalize"

/** Ludus sometimes returns `{ result: [...] }`, a single row, or a bare array. */
function asObjectArray<T>(data: unknown): T[] {
  if (data == null) return []
  if (Array.isArray(data)) return data as T[]
  if (typeof data === "object" && "result" in data) {
    const inner = (data as { result: unknown }).result
    if (Array.isArray(inner)) return inner as T[]
    if (inner && typeof inner === "object") return [inner as T]
    return []
  }
  if (typeof data === "object") return [data as T]
  return []
}

function formatBlueprintAccessLabel(access?: string | string[]): string {
  if (access == null || access === "") return ""
  return Array.isArray(access) ? access.join(", ") : access
}

function blueprintSharedUserCount(bp: BlueprintListItem): number {
  if (Array.isArray(bp.sharedUserIds)) return bp.sharedUserIds.length
  if (typeof bp.sharedUsers === "number") return bp.sharedUsers
  return 0
}

function blueprintSharedGroupCount(bp: BlueprintListItem): number {
  if (Array.isArray(bp.sharedGroupNames)) return bp.sharedGroupNames.length
  if (typeof bp.sharedGroups === "number") return bp.sharedGroups
  return 0
}

function filterBlueprintAccessUsers(
  users: BlueprintAccessUserItem[],
  ownerID?: string,
): BlueprintAccessUserItem[] {
  const owner = (ownerID || "").trim().toLowerCase()
  return users.filter((u) => {
    const uid = (u.userID || "").trim().toLowerCase()
    if (!uid) return false
    if (owner && uid === owner) return false
    if (uid === "root") return false
    const accessLabel = formatBlueprintAccessLabel(u.access).toLowerCase()
    if (accessLabel.includes("owner")) return false
    return true
  })
}

function viewerOwnsBlueprint(
  bp: BlueprintListItem,
  gate: BlueprintListGate | undefined,
): boolean {
  if (bp.access === "owner") return true
  const owner = (bp.ownerID || "").trim().toLowerCase()
  if (!owner || !gate) return false
  const ids = [gate.ludusUserId, gate.sessionUsername]
    .map((value) => (value || "").trim().toLowerCase())
    .filter(Boolean)
  return ids.includes(owner)
}

function canManageBlueprintSharing(
  bp: BlueprintListItem,
  entryIsSourceCatalog: boolean,
  gate: BlueprintListGate | undefined,
): boolean {
  if (viewerOwnsBlueprint(bp, gate)) return true
  if (entryIsSourceCatalog) return false
  return !bp.access || bp.access === "admin"
}

function canEditBlueprint(
  bp: BlueprintListItem,
  entryIsSourceCatalog: boolean,
): boolean {
  return canManageBlueprintSharing(bp, entryIsSourceCatalog, undefined)
}

function canDeleteBlueprint(
  bp: BlueprintListItem,
  entryIsSourceCatalog: boolean,
  gate: BlueprintListGate | undefined,
): boolean {
  if (viewerOwnsBlueprint(bp, gate)) return true
  if (entryIsSourceCatalog) return gate?.isAdmin === true
  return !bp.access || bp.access === "admin"
}

function parseBlueprintConfigYaml(data: unknown): string {
  const row = data as { result?: string }
  return row?.result || (typeof data === "string" ? data : JSON.stringify(data, null, 2))
}

type BlueprintListGate = {
  isAdmin: boolean
  sessionUsername: string | null
  ludusUserId: string | null
  blueprintOperatorUserId?: string | null
}

function normalizeBlueprintAccessTokens(access: string | undefined): string[] {
  if (access == null) return []
  const raw = String(access).trim()
  if (!raw) return []
  const lowered = raw.toLowerCase()
  const segments = lowered.split(/[/|,]+/).map((s) => s.trim()).filter(Boolean)
  return (segments.length > 0 ? segments : [lowered]).map((b) => b.replace(/\s+/g, "_").replace(/-/g, "_"))
}

/** Non-admins: hide rows Ludus marks as no access; keep owner, known grants, and empty access (group shares often omit it). */
const BLUEPRINT_ACCESS_GRANT = new Set([
  "owner",
  "admin",
  "direct",
  "group",
  "shared",
  "read",
  "read-only",
  "readonly",
  "view",
  "viewer",
  "member",
  "user",
  "inherit",
  "inherited",
])

const BLUEPRINT_ACCESS_DENY = new Set(["none", "revoked", "denied", "no_access", "noaccess"])

function blueprintAccessIndicatesGrant(access: string | undefined): boolean {
  for (const t of normalizeBlueprintAccessTokens(access)) {
    if (BLUEPRINT_ACCESS_GRANT.has(t)) return true
  }
  return false
}

function blueprintAccessIndicatesDeny(access: string | undefined): boolean {
  for (const t of normalizeBlueprintAccessTokens(access)) {
    if (BLUEPRINT_ACCESS_DENY.has(t)) return true
  }
  return false
}

function viewerMayUseBlueprint(bp: BlueprintListItem, gate: BlueprintListGate): boolean {
  if (gate.isAdmin) return true
  if (blueprintAccessIndicatesDeny(bp.access)) return false
  // Ludus GET /blueprints only returns rows the caller may use — do not second-guess
  // accessType values like "unknown" that Ludus uses for shared/community installs.
  return true
}

interface SourceBlueprint {
  name: string
  path: string
  files: string[]
  apiBase: string
  ref: string
  title?: string
  description?: string
  version?: string
  sourceBlueprintID?: string
  catalogSource?: "ludus" | "github"
}

function AddBlueprintsFromSource({ installedIds, onAdded }: {
  installedIds: Set<string>
  onAdded: () => void
}) {
  const { toast } = useToast()
  const scopeTag = useEffectiveScopeTag()
  const [open, setOpen] = useState(false)
  const [registeredSourceId, setRegisteredSourceId] = useState("")
  const [sourceBlueprints, setSourceBlueprints] = useState<SourceBlueprint[]>([])
  const [showAllAvailable, setShowAllAvailable] = useState(false)
  const [loadingSource, setLoadingSource] = useState(false)
  const [catalogReady, setCatalogReady] = useState(false)
  const [sourceError, setSourceError] = useState<string | null>(null)
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [adding, setAdding] = useState(false)
  const [addResults, setAddResults] = useState<{ name: string; success: boolean; message: string }[]>([])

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
    setSourceBlueprints([])
    setSelected(new Set())
    setAddResults([])
    try {
      const params = new URLSearchParams({
        source: "registered",
        sourceId: registeredSourceId,
      })
      const res = await fetch(`/api/blueprints/sources?${params}`)
      const data = await res.json()
      if (data.error) throw new Error(data.error)
      setSourceBlueprints(data.blueprints ?? [])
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

  const toggleSelect = (name: string) => {
    setSelected((prev) => {
      const next = new Set(prev)
      if (next.has(name)) next.delete(name)
      else next.add(name)
      return next
    })
  }

  const activeSourceId = registeredSourceId || undefined

  const isCatalogBlueprintInstalled = useCallback(
    (b: SourceBlueprint) =>
      isBlueprintCatalogEntryInstalled(
        { name: b.name, sourceBlueprintID: b.sourceBlueprintID },
        activeSourceId ?? undefined,
        installedIds,
      ),
    [activeSourceId, installedIds],
  )

  const handleAdd = async () => {
    if (selected.size === 0) return
    setAdding(true)
    setAddResults([])
    try {
      const registeredSource = registeredSources.find((s) => s.id === registeredSourceId)
      const gitUrl = registeredSource?.url?.replace(/\.git$/, "")

      const toAdd = sourceBlueprints
        .filter((b) => selected.has(b.name))
        .map(({ name, path, apiBase, ref }) => ({
          name,
          path: path.includes("/") ? path : `blueprints/${name}`,
          apiBase,
          ref: ref || "main",
          gitUrl,
          sourceId: registeredSourceId,
        }))

      const res = await fetch("/api/blueprints/import-from-source", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ blueprints: toAdd }),
      })
      const data = await res.json()
      const results: { name: string; success: boolean; message: string }[] = data.results ?? []
      setAddResults(results)

      const ok = results.filter((r) => r.success).length
      const err = results.filter((r) => !r.success).length
      if (ok > 0) {
        toast({
          title: `${ok} blueprint${ok > 1 ? "s" : ""} installed`,
          description: "Install Ansible dependencies from the blueprint Apply dialog before deploying.",
        })
      }
      if (err > 0) {
        toast({
          variant: "destructive",
          title: `${err} blueprint${err > 1 ? "s" : ""} failed`,
          description: "See details below.",
        })
      }
      if (ok > 0) {
        setSelected(new Set())
        onAdded()
      }
    } catch (err) {
      toast({ variant: "destructive", title: "Import failed", description: (err as Error).message })
    } finally {
      setAdding(false)
    }
  }

  const alreadyIn = sourceBlueprints.filter((b) => isCatalogBlueprintInstalled(b))
  const sharedCatalog = registeredSources.find((s) => s.id === registeredSourceId)?.sharedCatalog === true

  return (
    <Card>
      <ExpandableCardTrigger
        open={open}
        onToggle={() => setOpen((o) => !o)}
        icon={GitBranch}
        title="Add Blueprints from Source"
        subtitle="— pick a source registered on the Sources page"
      />

      {open && (
        <CardContent className="space-y-4">
          {sourcesFetched && registeredSources.length === 0 ? (
            <p className="text-xs text-muted-foreground">
              No sources yet.{" "}
              <Link href="/sources" className="text-primary hover:underline">
                Add one on Sources
              </Link>
              , then install its blueprints here.
            </p>
          ) : (
            <div className="flex flex-wrap items-end gap-3">
              <div className="min-w-[240px] flex-1">
                <label className="mb-1 block text-xs text-muted-foreground" htmlFor="blueprint-source">
                  Source
                </label>
                <select
                  id="blueprint-source"
                  className="w-full rounded-md border border-border bg-background px-3 py-2 text-xs"
                  value={registeredSourceId}
                  onChange={(e) => {
                    setRegisteredSourceId(e.target.value)
                    setSourceBlueprints([])
                    setCatalogReady(false)
                    setAddResults([])
                    setSourceError(null)
                    setShowAllAvailable(false)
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
              {sourceBlueprints.length > 0 && (
                <Button size="sm" onClick={() => void handleAdd()} disabled={selected.size === 0 || adding}>
                  {adding
                    ? <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    : <Download className="h-3.5 w-3.5" />}
                  {adding ? "Importing…" : `Import Selected (${selected.size})`}
                </Button>
              )}
              <Link href="/sources" className="pb-2 text-xs text-muted-foreground hover:text-primary">
                Manage sources
              </Link>
            </div>
          )}
          {sharedCatalog && (
            <p className="text-xs text-muted-foreground">
              Shared by an admin. Select a blueprint and import it. You do not register this source yourself.
            </p>
          )}

          {sourceError && (
            <div className="flex items-center gap-2 text-xs text-destructive bg-destructive/10 rounded px-3 py-2">
              <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
              {sourceError}
            </div>
          )}

          {sourceBlueprints.length > 0 && (
            <div className="space-y-2">
              <p className="text-xs font-semibold text-muted-foreground uppercase tracking-wider">
                Catalog ({sourceBlueprints.length})
                {alreadyIn.length > 0 && (
                  <span className="font-normal normal-case text-muted-foreground/80">
                    {` · ${alreadyIn.length} installed`}
                  </span>
                )}
              </p>
              <div className="rounded-lg border border-border">
              <div className="grid grid-cols-2 gap-2 p-2 sm:grid-cols-3">
                {previewSlice(sourceBlueprints, showAllAvailable).map((b) => {
                  const installed = isCatalogBlueprintInstalled(b)
                  const result = addResults.find((r) => r.name === b.name)
                  return (
                    <button
                      key={b.name}
                      type="button"
                      disabled={installed}
                      onClick={() => !installed && toggleSelect(b.name)}
                      className={cn(
                        "text-left rounded-lg border p-3 text-xs transition-colors",
                        installed
                          ? "border-border/60 bg-muted/30 opacity-80 cursor-default"
                          : selected.has(b.name)
                            ? "border-primary bg-primary/10"
                            : "border-border hover:border-primary/50",
                      )}
                    >
                      <div className="flex items-center gap-2 mb-1">
                        {!installed && (
                          <input
                            type="checkbox"
                            className="rounded shrink-0"
                            checked={selected.has(b.name)}
                            onChange={() => toggleSelect(b.name)}
                            onClick={(e) => e.stopPropagation()}
                          />
                        )}
                        {installed && (
                          <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-status-success" />
                        )}
                        <code className="font-mono font-medium text-primary truncate">{b.name}</code>
                        {installed && (
                          <Badge variant="success" className="text-[10px] ml-auto shrink-0">Installed</Badge>
                        )}
                        {!installed && result && (
                          result.success
                            ? <Check className="h-3 w-3 text-status-success ml-auto shrink-0" />
                            : <XCircle className="h-3 w-3 text-destructive ml-auto shrink-0" />
                        )}
                      </div>
                      {(b.title || b.description) && (
                        <p className={cn("font-medium text-foreground/90 truncate", !installed && "pl-5")}>
                          {b.title || b.description}
                        </p>
                      )}
                      {b.title && b.description && (
                        <p className={cn("text-xs text-muted-foreground truncate", !installed && "pl-5")}>
                          {b.description}
                        </p>
                      )}
                      {!b.title && !b.description && (
                        <p className={cn("text-muted-foreground/70 truncate text-[10px]", !installed && "pl-5")}>
                          {b.files.find((f) => f === "blueprint.yml") || b.files[0] || ""}
                        </p>
                      )}
                    </button>
                  )
                })}
              </div>
              <ShowAllBar expanded={showAllAvailable} count={sourceBlueprints.length} onToggle={() => setShowAllAvailable((v) => !v)} />
              </div>
            </div>
          )}

          {addResults.length > 0 && (
            <div className="space-y-1">
              {addResults.map((r) => (
                <div
                  key={r.name}
                  className={cn(
                    "flex items-start gap-2 text-xs rounded px-3 py-2",
                    r.success ? "bg-status-success/10 text-status-success" : "bg-destructive/10 text-destructive",
                  )}
                >
                  {r.success
                    ? <CheckCircle2 className="h-3.5 w-3.5 shrink-0 mt-0.5" />
                    : <XCircle className="h-3.5 w-3.5 shrink-0 mt-0.5" />}
                  <div>
                    <span className="font-mono font-medium">{r.name}</span>
                    {r.message && <span className="ml-2 opacity-80">{r.message}</span>}
                  </div>
                </div>
              ))}
            </div>
          )}

          {loadingSource && sourceBlueprints.length === 0 && (
            <div className="flex items-center justify-center gap-2 py-4 text-xs text-muted-foreground">
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
              Loading blueprints…
            </div>
          )}
          {catalogReady && !loadingSource && !sourceError && sourceBlueprints.length === 0 && registeredSourceId && (
            <p className="py-4 text-center text-xs text-muted-foreground">
              This source has no blueprints.
            </p>
          )}
        </CardContent>
      )}
    </Card>
  )
}

/** Remounts for a new effective user, so nothing the last one loaded or typed stays on screen. */
export function BlueprintsPageClient() {
  const { id } = useScopeGeneration()
  return <BlueprintsPage key={id} />
}

function BlueprintsPage() {
  const router = useRouter()
  const { toast } = useToast()
  const queryClient = useQueryClient()
  const scopeTag = useEffectiveScopeTag()
  const shell = useShellSession()
  const { selectedRangeId, ranges: accessibleRanges, refreshRanges, selectRange } = useRange()
  const { data: readyCatalog } = useHotcloneReadyCatalog(true)
  const [createDialog, setCreateDialog] = useState(false)
  const [viewDialog, setViewDialog] = useState<{ id: string; yaml: string } | null>(null)
  const [editDialog, setEditDialog] = useState<{ id: string; yaml: string } | null>(null)
  const [editLoadingId, setEditLoadingId] = useState<string | null>(null)
  const [editSaving, setEditSaving] = useState(false)
  const [shareDialog, setShareDialog] = useState<string | null>(null)
  const [shareUserSearch, setShareUserSearch] = useState("")
  const [shareGroupSearch, setShareGroupSearch] = useState("")
  const [selectedShareUsers, setSelectedShareUsers] = useState<Set<string>>(() => new Set())
  const [selectedShareGroups, setSelectedShareGroups] = useState<Set<string>>(() => new Set())
  const [sharing, setSharing] = useState(false)
  const [unsharingUserId, setUnsharingUserId] = useState<string | null>(null)
  const [unsharingGroupName, setUnsharingGroupName] = useState<string | null>(null)
  const [applyDialogBpId, setApplyDialogBpId] = useState<string | null>(null)
  const [blueprintDepsReady, setBlueprintDepsReady] = useState(false)
  const [applySubmitting, setApplySubmitting] = useState<"current" | "new" | null>(null)
  const [newRangeName, setNewRangeName] = useState("")
  const [newRangeId, setNewRangeId] = useState("")
  const [hotcloneSelected, setHotcloneSelected] = useState(false)
  const [hotcloneRequest, setHotcloneRequest] = useState<HotcloneDeployRequest | null>(null)
  const hotcloneAvailability = useHotcloneAvailability(
    applyDialogBpId ? { kind: "blueprint", blueprintId: applyDialogBpId } : null,
  )
  const hotcloneSource = hotcloneAvailability?.source ?? null
  const hotcloneChosen = hotcloneSelected && hotcloneSource != null
  const [newBpId, setNewBpId] = useState("")
  const [newBpName, setNewBpName] = useState("")
  const [newBpDesc, setNewBpDesc] = useState("")
  const [createTab, setCreateTab] = useState<"from-range" | "yaml">("from-range")
  const [createSourceRangeId, setCreateSourceRangeId] = useState("")
  const [createYaml, setCreateYaml] = useState("")
  const [creating, setCreating] = useState(false)

  const {
    data: blueprints = [],
    isLoading: loading,
    isFetching: blueprintsFetching,
    refetch: refetchBlueprints,
  } = useQuery({
    queryKey: queryKeys.blueprints(scopeTag),
    queryFn: async () => {
      const result = await ludusApi.listBlueprints()
      return normalizeBlueprintList(result.data)
    },
    staleTime: STALE.realtime,
    refetchOnMount: "always",
    refetchInterval: 120_000,
    refetchIntervalInBackground: false,
  })

  const { data: blueprintGate, isSuccess: blueprintGateReady } = useQuery({
    queryKey: ["auth", "blueprint-list-gate", scopeTag, shell?.username ?? "", !!shell?.isAdmin],
    queryFn: async (): Promise<BlueprintListGate> => {
      let isAdmin = false
      let sessionUsername: string | null = null
      let blueprintOperatorUserId: string | null = null
      if (shell) {
        isAdmin = shell.isAdmin
        sessionUsername = shell.username
      }
      const sRes = await fetch("/api/auth/session")
      if (sRes.ok) {
        const session = (await sRes.json()) as {
          isAdmin?: boolean
          username?: string
          blueprintOperatorUserId?: string | null
        }
        if (!shell) {
          isAdmin = session.isAdmin === true
          sessionUsername = session.username ? String(session.username) : null
        }
        blueprintOperatorUserId = session.blueprintOperatorUserId?.trim() || null
      }
      const wRes = await ludusApi.whoami()
      const wData = wRes.data
      const who = Array.isArray(wData) ? wData[0] : wData
      const ludusUserId =
        who && typeof who === "object" && who !== null && "userID" in who
          ? String((who as UserObject).userID)
          : null
      return {
        isAdmin,
        sessionUsername,
        ludusUserId,
        blueprintOperatorUserId,
      }
    },
    staleTime: STALE.medium,
  })

  const visibleBlueprints = useMemo(() => {
    if (!blueprintGateReady || !blueprintGate) return []
    return blueprints.filter((bp) => viewerMayUseBlueprint(bp, blueprintGate))
  }, [blueprints, blueprintGate, blueprintGateReady])

  const consolidatedBlueprints = useMemo(() => {
    if (!blueprintGateReady || !blueprintGate) return []
    return consolidateBlueprintList(visibleBlueprints, blueprintGate)
  }, [visibleBlueprints, blueprintGate, blueprintGateReady])

  const installedBlueprintIds = useMemo(
    () => buildInstalledBlueprintIds(blueprints),
    [blueprints],
  )
  const installedBlueprintVersions = useInstalledBlueprintVersions(blueprints)
  const blueprintInstalledForProvenance = useMemo(
    () =>
      blueprints.map((bp) => {
        const id = (bp.id || bp.blueprintID || "").trim()
        const fromDetail =
          installedBlueprintVersions.get(id) ||
          (id.includes("/")
            ? installedBlueprintVersions.get(id.slice(id.lastIndexOf("/") + 1))
            : undefined)
        return {
          id,
          name: bp.name,
          sourceID: bp.sourceID,
          version: bp.version || fromDetail,
        }
      }),
    [blueprints, installedBlueprintVersions],
  )
  const sourceProvenance = useSourceInstalledProvenance({
    blueprints: blueprintInstalledForProvenance,
  })

  const listReady = !loading && blueprintGateReady

  const sharingQueries = useQueries({
    queries: consolidatedBlueprints.map((entry) => {
      const id = entry.primaryId
      // Only fetch the detailed share list for blueprints that actually have
      // shares (per the list payload's own counts). Unshared blueprints render
      // nothing here, so skipping them avoids two API calls each.
      const hasShares =
        blueprintSharedUserCount(entry.blueprint) > 0 || blueprintSharedGroupCount(entry.blueprint) > 0
      return {
        queryKey: queryKeys.blueprintSharing(scopeTag, id),
        queryFn: async () => {
          const [u, g] = await Promise.all([
            ludusApi.getBlueprintAccessUsers(id),
            ludusApi.getBlueprintAccessGroups(id),
          ])
          return {
            users: asObjectArray<BlueprintAccessUserItem>(u.data),
            groups: asObjectArray<BlueprintAccessGroupItem>(g.data),
          }
        },
        enabled: !!id && listReady && !entry.isSourceCatalog && hasShares,
        staleTime: STALE.medium,
      }
    }),
  })

  const invalidateBlueprints = () => {
    void queryClient.invalidateQueries({ queryKey: queryKeys.blueprints(scopeTag), exact: false })
  }

  const refreshBlueprints = () => {
    invalidateBlueprints()
    void refetchBlueprints()
  }

  const { data: ownedRanges = [], isLoading: loadingOwnedRanges } = useQuery({
    queryKey: queryKeys.rangesOwned(scopeTag),
    queryFn: async () => {
      const r = await ludusApi.getRangesForUser()
      return r.data ?? []
    },
    enabled: createDialog,
    staleTime: STALE.short,
  })

  useLayoutEffect(() => {
    if (!createDialog || ownedRanges.length === 0) return
    setCreateSourceRangeId((prev: string) => {
      const ids = ownedRanges.map((r: RangeObject) => r.rangeID)
      if (prev && ids.includes(prev)) return prev
      if (selectedRangeId && ids.includes(selectedRangeId)) return selectedRangeId
      return ids[0] ?? ""
    })
  }, [createDialog, ownedRanges, selectedRangeId])

  const {
    data: sharePickerDirectory,
    isLoading: loadingShareDirectory,
    isError: shareDirectoryError,
  } = useQuery({
    queryKey: queryKeys.sharePicker(scopeTag),
    queryFn: async () => {
      const r = await ludusApi.fetchSharePickerDirectory()
      if (r.error) throw new Error(r.error)
      return r.data ?? { users: [] as UserObject[], groups: [] as string[] }
    },
    enabled: !!shareDialog,
    staleTime: STALE.medium,
  })
  const sharePickerUsers = useMemo(() => sharePickerDirectory?.users ?? [], [sharePickerDirectory?.users])
  const sharePickerGroups = useMemo(() => sharePickerDirectory?.groups ?? [], [sharePickerDirectory?.groups])
  const loadingShareUsers = loadingShareDirectory
  const loadingShareGroups = loadingShareDirectory

  const { data: shareDialogAccess, isLoading: loadingShareDialogAccess } = useQuery({
    queryKey: queryKeys.blueprintSharing(scopeTag, shareDialog || "_"),
    queryFn: async () => {
      const [u, g] = await Promise.all([
        ludusApi.getBlueprintAccessUsers(shareDialog!),
        ludusApi.getBlueprintAccessGroups(shareDialog!),
      ])
      return {
        users: asObjectArray<BlueprintAccessUserItem>(u.data),
        groups: asObjectArray<BlueprintAccessGroupItem>(g.data),
      }
    },
    enabled: !!shareDialog,
    staleTime: STALE.short,
  })

  const filteredShareUsers = useMemo(() => {
    const q = shareUserSearch.trim().toLowerCase()
    const list = Array.isArray(sharePickerUsers) ? sharePickerUsers : []
    return (list as UserObject[])
      .filter((u) => {
        if (!q) return true
        return (
          u.userID.toLowerCase().includes(q) ||
          (u.name?.toLowerCase().includes(q) ?? false)
        )
      })
      .sort((a, b) => a.userID.localeCompare(b.userID, undefined, { sensitivity: "base" }))
  }, [sharePickerUsers, shareUserSearch])

  const filteredShareGroups = useMemo(() => {
    const q = shareGroupSearch.trim().toLowerCase()
    const list = Array.isArray(sharePickerGroups) ? sharePickerGroups : []
    return list
      .filter((name) => Boolean(name?.trim()))
      .filter((name) => !q || name.toLowerCase().includes(q))
      .sort((a, b) => a.localeCompare(b, undefined, { sensitivity: "base" }))
  }, [sharePickerGroups, shareGroupSearch])

  const toggleShareUser = (userId: string) => {
    setSelectedShareUsers((prev: Set<string>) => {
      const next = new Set(prev)
      if (next.has(userId)) next.delete(userId)
      else next.add(userId)
      return next
    })
  }

  const toggleShareGroup = (name: string) => {
    setSelectedShareGroups((prev: Set<string>) => {
      const next = new Set(prev)
      if (next.has(name)) next.delete(name)
      else next.add(name)
      return next
    })
  }

  const currentRangeLabel = useMemo(() => {
    const entry = accessibleRanges.find((r: RangeAccessEntry) => r.rangeID === selectedRangeId)
    return entry?.rangeID ?? selectedRangeId ?? null
  }, [accessibleRanges, selectedRangeId])

  const createPayloadBase = () => {
    const blueprintID = newBpId.trim()
    const name = newBpName.trim()
    const description = newBpDesc.trim()
    return {
      blueprintID,
      ...(name ? { name } : {}),
      ...(description ? { description } : {}),
    }
  }

  const resetCreateDialog = () => {
    setNewBpId("")
    setNewBpName("")
    setNewBpDesc("")
    setCreateYaml("")
    setCreateTab("from-range")
    setCreateSourceRangeId("")
  }

  const handleCreateFromRange = async () => {
    const { blueprintID, ...rest } = createPayloadBase()
    if (!blueprintID) {
      toast({ variant: "destructive", title: "Blueprint ID required" })
      return
    }
    if (!createSourceRangeId) {
      toast({
        variant: "destructive",
        title: "Select a range",
        description: "Choose one of your ranges to snapshot as this blueprint.",
      })
      return
    }
    setCreating(true)
    const result = await ludusApi.createBlueprintFromRange({
      ...rest,
      blueprintID,
      rangeID: createSourceRangeId,
    })
    if (result.error) {
      toast({ variant: "destructive", title: "Error", description: result.error })
    } else {
      toast({ title: "Blueprint created", description: `From range ${createSourceRangeId}` })
      setCreateDialog(false)
      resetCreateDialog()
      invalidateBlueprints()
    }
    setCreating(false)
  }

  const handleCreateFromYaml = async () => {
    const { blueprintID, ...rest } = createPayloadBase()
    if (!blueprintID) {
      toast({ variant: "destructive", title: "Blueprint ID required" })
      return
    }
    const yaml = createYaml.trim()
    if (!yaml) {
      toast({ variant: "destructive", title: "YAML required", description: "Paste or type your blueprint configuration." })
      return
    }
    if (!createSourceRangeId) {
      toast({
        variant: "destructive",
        title: "Select a range",
        description: "Ludus creates the blueprint from a range first; your YAML then replaces the stored config.",
      })
      return
    }
    setCreating(true)
    const created = await ludusApi.createBlueprintFromRange({
      ...rest,
      blueprintID,
      rangeID: createSourceRangeId,
    })
    if (created.error) {
      toast({ variant: "destructive", title: "Could not create blueprint", description: created.error })
      setCreating(false)
      return
    }
    const cfg = await ludusApi.updateBlueprintConfig(blueprintID, yaml)
    if (cfg.error) {
      toast({
        variant: "destructive",
        title: "Blueprint created but config upload failed",
        description: cfg.error,
      })
    } else {
      toast({ title: "Blueprint created from YAML" })
      setCreateDialog(false)
      resetCreateDialog()
      invalidateBlueprints()
    }
    setCreating(false)
  }

  const handleApplyToCurrentRange = async () => {
    if (!applyDialogBpId) return
    if (!blueprintDepsReady) {
      toast({
        variant: "destructive",
        title: "Missing dependencies",
        description: "Install required Ansible items and build Packer templates before applying this blueprint.",
      })
      return
    }
    if (!selectedRangeId) {
      toast({ variant: "destructive", title: "No range selected", description: "Choose a range in the sidebar first." })
      return
    }
    setApplySubmitting("current")
    const result = await applyBlueprintToRange(applyDialogBpId, selectedRangeId)
    if (!result.ok) {
      if (
        tryToastLudusSlowHttpError({
          toast,
          error: result.error ?? "Apply failed",
          slowTitle: "Slow response from Ludus",
          onSlow: () => {
            void queryClient.invalidateQueries({ queryKey: queryKeys.rangeStatus(scopeTag, selectedRangeId) })
          },
        })
      ) {
        setApplySubmitting(null)
        return
      }
      toast({ variant: "destructive", title: "Error", description: result.error ?? "Apply failed" })
    } else {
      toast({ title: "Blueprint applied", description: "Don't forget to deploy your range" })
      setApplyDialogBpId(null)
      await queryClient.invalidateQueries({ queryKey: queryKeys.rangeStatus(scopeTag, selectedRangeId) })
    }
    setApplySubmitting(null)
  }

  const handleHotcloneSucceeded = useCallback(
    async (rid: string) => {
      setHotcloneRequest(null)
      await refreshRanges()
      selectRange(rid)
      await queryClient.invalidateQueries({ queryKey: queryKeys.rangeStatus(scopeTag, rid) })
      router.push("/")
    },
    [queryClient, refreshRanges, router, scopeTag, selectRange],
  )

  const handleApplyToNewRange = async () => {
    if (!applyDialogBpId) return
    if (hotcloneChosen && hotcloneSource) {
      // Nothing is built or installed for a Hot Clone deploy, so the dependency gate does not apply.
      const name = newRangeName.trim()
      const rid = newRangeId.trim()
      if (!name || !rid) {
        toast({ variant: "destructive", title: "Name and Range ID required" })
        return
      }
      setHotcloneRequest(deployRequestForBlueprintDialog({ sourceId: hotcloneSource.id, rangeId: rid, name }))
      setApplyDialogBpId(null)
      setNewRangeName("")
      setNewRangeId("")
      setBlueprintDepsReady(false)
      setHotcloneSelected(false)
      return
    }
    if (!blueprintDepsReady) {
      toast({
        variant: "destructive",
        title: "Missing dependencies",
        description: "Install required Ansible items and build Packer templates before applying this blueprint.",
      })
      return
    }
    const name = newRangeName.trim()
    const rid = newRangeId.trim()
    if (!name || !rid) {
      toast({ variant: "destructive", title: "Name and Range ID required" })
      return
    }
    setApplySubmitting("new")
    const created = await ludusApi.createRange({ name, rangeID: rid })
    if (created.error) {
      toast({ variant: "destructive", title: "Could not create range", description: created.error })
      setApplySubmitting(null)
      return
    }

    const applied = await applyBlueprintToRange(applyDialogBpId, rid)
    if (!applied.ok) {
      if (
        tryToastLudusSlowHttpError({
          toast,
          error: applied.error ?? "Apply failed",
          slowTitle: "Slow response from Ludus",
          onSlow: () => {
            void refreshRanges()
            void queryClient.invalidateQueries({ queryKey: queryKeys.rangeStatus(scopeTag, rid) })
          },
        })
      ) {
        setApplySubmitting(null)
        return
      }
      await refreshRanges()
      selectRange(rid)
      toast({
        variant: "destructive",
        title: "Range created but blueprint not applied",
        description: `${applied.error ?? "Unknown error"} Range "${rid}" exists with the default config — select it in the sidebar and use Apply to current range to retry.`,
      })
      setApplySubmitting(null)
      return
    }

    toast({ title: "Range created", description: "Blueprint config applied. Deploy when ready." })
    setApplyDialogBpId(null)
    setNewRangeName("")
    setNewRangeId("")
    await refreshRanges()
    await queryClient.invalidateQueries({ queryKey: queryKeys.rangeStatus(scopeTag, rid) })
    selectRange(rid)
    setApplySubmitting(null)
    router.push("/")
  }

  const handleView = async (id: string) => {
    const result = await ludusApi.getBlueprintConfig(id)
    if (result.error) {
      toast({ variant: "destructive", title: "Error", description: String(result.error) })
    } else {
      setViewDialog({ id, yaml: parseBlueprintConfigYaml(result.data) })
    }
  }

  const handleEditOpen = async (id: string) => {
    setEditLoadingId(id)
    try {
      const result = await ludusApi.getBlueprintConfig(id)
      if (result.error) {
        toast({ variant: "destructive", title: "Error", description: String(result.error) })
        return
      }
      setEditDialog({ id, yaml: parseBlueprintConfigYaml(result.data) })
    } finally {
      setEditLoadingId(null)
    }
  }

  const handleEditSave = async () => {
    if (!editDialog) return
    if (!editDialog.yaml.trim()) {
      toast({ variant: "destructive", title: "YAML required", description: "Blueprint config cannot be empty." })
      return
    }
    setEditSaving(true)
    try {
      const result = await ludusApi.updateBlueprintConfig(editDialog.id, editDialog.yaml)
      if (result.error) {
        toast({ variant: "destructive", title: "Could not save blueprint", description: String(result.error) })
        return
      }
      toast({ title: "Blueprint updated" })
      setEditDialog(null)
      invalidateBlueprints()
    } finally {
      setEditSaving(false)
    }
  }

  const handleCopy = async (
    id: string,
    opts?: { displayName?: string; isSourceCatalog?: boolean },
  ) => {
    const label = opts?.displayName?.trim() || id
    const message = opts?.isSourceCatalog
      ? `Duplicate "${label}"?\n\nCreates a private editable copy you own. The global source blueprint is unchanged.`
      : `Duplicate blueprint "${label}"?`
    if (!confirm(message)) return

    const result = await ludusApi.copyBlueprint(id)
    if (result.error) {
      toast({ variant: "destructive", title: "Error", description: result.error })
    } else {
      toast({ title: "Blueprint copied" })
      invalidateBlueprints()
    }
  }

  const handleDelete = async (id: string, aliasIds: string[] = []) => {
    if (!confirm(`Delete blueprint "${id}"?${aliasIds.length ? ` (+${aliasIds.length} duplicate install${aliasIds.length === 1 ? "" : "s"})` : ""}`)) return
    const result = await ludusApi.deleteBlueprint(id, aliasIds)
    if (result.error) {
      const stale =
        result.status === 404
          ? " Ludus returned 404 — the blueprint may already be gone; refreshing the list."
          : ""
      toast({
        variant: "destructive",
        title: "Error",
        description: `${result.error}${stale}`,
      })
      if (result.status === 404) invalidateBlueprints()
    } else {
      toast({ title: "Blueprint deleted" })
      invalidateBlueprints()
    }
  }

  const handleShare = async () => {
    if (!shareDialog) return
    if (selectedShareUsers.size === 0 && selectedShareGroups.size === 0) {
      toast({ variant: "destructive", title: "Select at least one user or group" })
      return
    }
    setSharing(true)
    try {
      const r = await ludusApi.shareBlueprint(shareDialog, {
        userIDs: Array.from(selectedShareUsers),
        groupNames: Array.from(selectedShareGroups),
      })
      const bulkErrs = parseBlueprintBulkErrors(r.data)
      const apiErrs = Array.isArray(r.data?.errors) ? r.data.errors : bulkErrs
      const success = Array.isArray(r.data?.success) ? r.data.success : []

      if (r.error) {
        toast({ variant: "destructive", title: "Share failed", description: r.error })
        return
      }
      if (apiErrs.length > 0 && success.length === 0) {
        toast({
          variant: "destructive",
          title: "Share failed",
          description: apiErrs.map((e) => `${e.item}: ${e.reason}`).join("; "),
        })
        return
      }
      if (apiErrs.length > 0) {
        toast({
          variant: "destructive",
          title: "Partially shared",
          description: apiErrs.map((e) => `${e.item}: ${e.reason}`).join("; "),
        })
      } else {
        toast({ title: "Blueprint shared" })
      }

      await queryClient.invalidateQueries({ queryKey: queryKeys.blueprintSharing(scopeTag, shareDialog) })
      await queryClient.invalidateQueries({ queryKey: queryKeys.blueprints(scopeTag) })
      if (apiErrs.length === 0) {
        setShareDialog(null)
        setShareUserSearch("")
        setShareGroupSearch("")
        setSelectedShareUsers(new Set())
        setSelectedShareGroups(new Set())
      }
    } finally {
      setSharing(false)
    }
  }

  const handleUnshareUser = async (userId: string) => {
    if (!shareDialog) return
    if (!confirm(`Remove direct blueprint access for user "${userId}"?`)) return
    setUnsharingUserId(userId)
    try {
      const r = await ludusApi.unshareBlueprintFromUsers(shareDialog, [userId])
      const bulkErrs = parseBlueprintBulkErrors(r.data)
      if (r.error) {
        toast({ variant: "destructive", title: "Error", description: r.error })
      } else if (bulkErrs.length > 0) {
        toast({
          variant: "destructive",
          title: "Unshare failed",
          description: bulkErrs.map((e) => `${e.item}: ${e.reason}`).join("; "),
        })
      } else {
        toast({ title: "Access removed", description: userId })
      }
      if (!r.error) {
        await queryClient.invalidateQueries({ queryKey: queryKeys.blueprintSharing(scopeTag, shareDialog) })
        await queryClient.invalidateQueries({ queryKey: queryKeys.blueprints(scopeTag), exact: false })
      }
    } finally {
      setUnsharingUserId(null)
    }
  }

  const handleUnshareGroup = async (groupName: string) => {
    if (!shareDialog) return
    if (!confirm(`Remove blueprint access for group "${groupName}"?`)) return
    setUnsharingGroupName(groupName)
    try {
      const r = await ludusApi.unshareBlueprintFromGroups(shareDialog, [groupName])
      const bulkErrs = parseBlueprintBulkErrors(r.data)
      if (r.error) {
        toast({ variant: "destructive", title: "Error", description: r.error })
      } else if (bulkErrs.length > 0) {
        toast({
          variant: "destructive",
          title: "Unshare failed",
          description: bulkErrs.map((e) => `${e.item}: ${e.reason}`).join("; "),
        })
      } else {
        toast({ title: "Group access removed", description: groupName })
      }
      if (!r.error) {
        await queryClient.invalidateQueries({ queryKey: queryKeys.blueprintSharing(scopeTag, shareDialog) })
        await queryClient.invalidateQueries({ queryKey: queryKeys.blueprints(scopeTag), exact: false })
      }
    } finally {
      setUnsharingGroupName(null)
    }
  }

  return (
    <div className="space-y-6">
      <div className="flex gap-2 flex-wrap">
        <Button onClick={() => setCreateDialog(true)}>
          <Plus className="h-4 w-4" />
          Create Blueprint
        </Button>
        <Button
          variant="ghost"
          size="icon"
          onClick={() => void refreshBlueprints()}
          disabled={!blueprintGateReady}
          title="Refresh blueprint list"
        >
          <RefreshCw
            className={cn("h-4 w-4", (loading || blueprintsFetching || !blueprintGateReady) && "animate-spin")}
          />
        </Button>
      </div>

      <AddBlueprintsFromSource
        installedIds={installedBlueprintIds}
        onAdded={() => queryClient.invalidateQueries({ queryKey: queryKeys.blueprints(scopeTag) })}
      />

      {!listReady ? (
        <div className="flex justify-center py-12">
          <Loader2 className="h-6 w-6 animate-spin text-muted-foreground" />
        </div>
      ) : consolidatedBlueprints.length === 0 ? (
        <Card>
          <CardContent className="flex flex-col items-center py-12 text-muted-foreground">
            <Package className="h-10 w-10 mb-3 opacity-40" />
            <p>No blueprints</p>
            <p className="text-xs mt-1">Create from a range, paste YAML, or import from source below</p>
          </CardContent>
        </Card>
      ) : (
        <div className="grid gap-3">
          {consolidatedBlueprints.map((entry, bpIndex) => {
            const bp = entry.blueprint
            const bpId = entry.primaryId
            const shareRow = sharingQueries[bpIndex]?.data
            const shareLoading = !!sharingQueries[bpIndex]?.isLoading
            const sharedUsers = shareRow
              ? filterBlueprintAccessUsers(shareRow.users, bp.ownerID)
              : []
            const canShare = canManageBlueprintSharing(bp, entry.isSourceCatalog, blueprintGate)
            const canEdit = canEditBlueprint(bp, entry.isSourceCatalog)
            const canDelete = canDeleteBlueprint(bp, entry.isSourceCatalog, blueprintGate)
            return (
              <Card key={entry.primaryId} className="hover:border-border/80 transition-colors">
                <CardContent className="p-4">
                  <div className="flex items-start justify-between">
                    <div className="flex-1 min-w-0">
                      <div className="flex items-center gap-2 flex-wrap">
                        <code className="font-mono text-sm font-medium text-primary">{entry.typeKey}</code>
                        <span className="text-sm text-foreground">{entry.displayName}</span>
                        {(() => {
                          const hc =
                            findReadyBlueprintSource(readyCatalog, bpId) ??
                            entry.aliasIds.map((id) => findReadyBlueprintSource(readyCatalog, id)).find(Boolean) ??
                            null
                          return hc ? <HotcloneReadyBadge detail={`${hc.vmCount} VMs`} /> : null
                        })()}
                        {entry.aliasCount > 0 && (
                          <Badge variant="outline" className="text-[10px]" title={entry.aliasIds.join(", ")}>
                            +{entry.aliasCount} duplicate install{entry.aliasCount === 1 ? "" : "s"}
                          </Badge>
                        )}
                      </div>
                      {bpId.includes("/") && (
                        <p className="text-[10px] font-mono text-muted-foreground truncate mt-0.5">
                          {bpId.slice(0, bpId.lastIndexOf("/"))}
                        </p>
                      )}
                      {(() => {
                        const src = sourceProvenance.blueprint(bpId)
                        const installedVer =
                          src?.installedVersion ||
                          bp.version ||
                          installedBlueprintVersions.get(bpId) ||
                          (bpId.includes("/")
                            ? installedBlueprintVersions.get(bpId.slice(bpId.lastIndexOf("/") + 1))
                            : undefined)
                        const transition = src
                          ? formatVersionTransition(installedVer, src.catalogVersion)
                          : !isMissingOrUnknownVersion(installedVer)
                            ? formatVersionTransition(installedVer, installedVer)
                            : null
                        return (
                          <>
                            {transition && (
                              <p className="text-xs text-muted-foreground mt-1 font-mono" title="installed → catalog">
                                {transition}
                              </p>
                            )}
                            {src ? (
                              <div className="flex flex-wrap items-center gap-2 mt-1.5">
                                <SourceRepoLink match={src} />
                                <SourceSyncControls
                                  match={src}
                                  onResynced={() =>
                                    queryClient.invalidateQueries({
                                      queryKey: queryKeys.blueprints(scopeTag),
                                    })
                                  }
                                />
                              </div>
                            ) : null}
                          </>
                        )
                      })()}
                      {entry.description && (
                        <p className="text-xs text-muted-foreground mt-1 line-clamp-1">{entry.description}</p>
                      )}
                      <div className="flex items-center gap-3 mt-2 text-xs text-muted-foreground">
                        {(() => {
                          const src = sourceProvenance.blueprint(bpId)
                          const registrant = src
                            ? ludusSourceRegistrant(src.sourceId, src.sourceUrl, src.sourceRef)
                            : null
                          const ownerLabel = registrant || bp.ownerID
                          if (!ownerLabel) return null
                          return (
                            <span>Owner: <code className="font-mono">{ownerLabel}</code></span>
                          )
                        })()}
                        {viewerOwnsBlueprint(bp, blueprintGate) ? (
                          <>
                            {blueprintSharedUserCount(bp) > 0 && (
                              <span>Shared with {blueprintSharedUserCount(bp)} user(s)</span>
                            )}
                            {blueprintSharedGroupCount(bp) > 0 && (
                              <span>{blueprintSharedGroupCount(bp)} group(s)</span>
                            )}
                          </>
                        ) : entry.isSourceCatalog ? (
                          <span>Shared with you</span>
                        ) : null}
                        {(bp.updatedAt || bp.updated) && <span>Updated {formatDate((bp.updatedAt || bp.updated)!)}</span>}
                      </div>
                      {shareLoading && (
                        <div className="mt-2 flex items-center gap-1.5 text-xs text-muted-foreground">
                          <Loader2 className="h-3 w-3 animate-spin" />
                          Loading share list…
                        </div>
                      )}
                      {!shareLoading && viewerOwnsBlueprint(bp, blueprintGate) && shareRow && (sharedUsers.length > 0 || shareRow.groups.length > 0) && (
                        <div className="mt-2 space-y-1.5 text-xs border-t border-border/50 pt-2">
                          {sharedUsers.length > 0 && (
                            <p>
                              <span className="text-muted-foreground font-medium">Shared users: </span>
                              {sharedUsers.map((u) => (
                                <span key={u.userID} className="inline mr-2 font-mono text-foreground/90">
                                  {u.userID}{u.name ? <span className="text-muted-foreground font-sans"> ({u.name})</span> : null}
                                  {formatBlueprintAccessLabel(u.access) ? (
                                    <span className="text-muted-foreground font-sans"> — {formatBlueprintAccessLabel(u.access)}</span>
                                  ) : null}
                                  {u.groups && u.groups.length > 0 ? (
                                    <span className="text-muted-foreground font-sans"> [groups: {u.groups.join(", ")}]</span>
                                  ) : null}
                                </span>
                              ))}
                            </p>
                          )}
                          {shareRow.groups.length > 0 && (
                            <p>
                              <span className="text-muted-foreground font-medium">Shared groups: </span>
                              {shareRow.groups.map((g) => (
                                <span key={g.groupName} className="inline mr-2 font-mono text-foreground/90">
                                  {g.groupName}
                                </span>
                              ))}
                            </p>
                          )}
                        </div>
                      )}
                    </div>

                    <div className="flex items-center gap-1 flex-shrink-0 ml-4">
                      <Button size="icon-sm" variant="ghost" onClick={() => handleView(bpId)} title="View config">
                        <Eye className="h-3.5 w-3.5" />
                      </Button>
                      {canEdit && (
                        <Button
                          size="icon-sm"
                          variant="ghost"
                          onClick={() => void handleEditOpen(bpId)}
                          disabled={editLoadingId === bpId}
                          title="Edit config"
                        >
                          {editLoadingId === bpId ? (
                            <Loader2 className="h-3.5 w-3.5 animate-spin" />
                          ) : (
                            <Pencil className="h-3.5 w-3.5 text-status-warning" />
                          )}
                        </Button>
                      )}
                      <Button size="icon-sm" variant="ghost" onClick={() => setApplyDialogBpId(bpId)} title="Apply to range">
                        <Play className="h-3.5 w-3.5 text-status-success" />
                      </Button>
                      {blueprintGate?.isAdmin && (
                        <CreateHotCloneButton kind="blueprint" blueprintId={bpId} size="icon-sm" variant="ghost" />
                      )}
                      <Button
                        size="icon-sm"
                        variant="ghost"
                        onClick={() =>
                          void handleCopy(bpId, {
                            displayName: entry.displayName,
                            isSourceCatalog: entry.isSourceCatalog,
                          })
                        }
                        title={entry.isSourceCatalog ? "Duplicate (creates an editable copy you own)" : "Copy blueprint"}
                      >
                        <Copy className="h-3.5 w-3.5 text-status-info" />
                      </Button>
                      {canShare && (
                        <Button
                          size="icon-sm"
                          variant="ghost"
                          onClick={() => {
                            setShareUserSearch("")
                            setShareGroupSearch("")
                            setSelectedShareUsers(new Set())
                            setSelectedShareGroups(new Set())
                            setShareDialog(bpId)
                          }}
                          title="Share"
                        >
                          <Share2 className="h-3.5 w-3.5 text-primary" />
                        </Button>
                      )}
                      {canDelete && (
                        <Button size="icon-sm" variant="ghost" onClick={() => handleDelete(bpId, entry.aliasIds)} title="Delete">
                          <Trash2 className="h-3.5 w-3.5 text-status-error" />
                        </Button>
                      )}
                    </div>
                  </div>
                </CardContent>
              </Card>
            )
          })}
        </div>
      )}

      {/* Create dialog */}
      <Dialog
        open={createDialog}
        onOpenChange={(open) => {
          setCreateDialog(open)
          if (!open) resetCreateDialog()
        }}
      >
        <DialogContent className="max-w-lg max-h-[90vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>Create blueprint</DialogTitle>
            <DialogDescription>
              {createTab === "from-range"
                ? "Save a range configuration you own as a reusable blueprint."
                : "Create a blueprint, then set its config from your YAML (any range you pick is only used for the initial API call)."}
            </DialogDescription>
          </DialogHeader>
          <Tabs value={createTab} onValueChange={(v) => setCreateTab(v as "from-range" | "yaml")} className="w-full">
            <TabsList className="grid w-full grid-cols-2">
              <TabsTrigger value="from-range" className="gap-1.5">
                <Package className="h-3.5 w-3.5" />
                From range
              </TabsTrigger>
              <TabsTrigger value="yaml" className="gap-1.5">
                <FileCode className="h-3.5 w-3.5" />
                Paste YAML
              </TabsTrigger>
            </TabsList>
            <TabsContent value="from-range" className="space-y-3 pt-3">
              <div className="space-y-1.5">
                <Label htmlFor="new-bp-id">Blueprint ID <span className="text-status-error">*</span></Label>
                <Input
                  id="new-bp-id"
                  placeholder="my-blueprint"
                  value={newBpId}
                  onChange={(e) => setNewBpId(e.target.value)}
                  className="font-mono"
                  onKeyDown={(e) => {
                    if (e.key === "Enter") void handleCreateFromRange()
                  }}
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="new-bp-name">Display name</Label>
                <Input
                  id="new-bp-name"
                  placeholder="Optional"
                  value={newBpName}
                  onChange={(e) => setNewBpName(e.target.value)}
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="new-bp-desc">Description</Label>
                <Input
                  id="new-bp-desc"
                  placeholder="Optional"
                  value={newBpDesc}
                  onChange={(e) => setNewBpDesc(e.target.value)}
                />
              </div>
              <div className="space-y-1.5">
                <Label>Range to copy from <span className="text-status-error">*</span></Label>
                <p className="text-xs text-muted-foreground">
                  Only ranges returned by <code className="text-[10px]">GET /range</code> (ranges you own). Group-shared ranges without direct ownership are not listed.
                </p>
                {loadingOwnedRanges ? (
                  <div className="flex items-center gap-2 h-10 text-sm text-muted-foreground">
                    <Loader2 className="h-4 w-4 animate-spin" />
                    Loading your ranges…
                  </div>
                ) : ownedRanges.length === 0 ? (
                  <p className="text-sm text-status-warning/90 dark:text-status-warning/90">
                    No owned ranges found. Deploy a range under this account first.
                  </p>
                ) : (
                  <Select value={createSourceRangeId} onValueChange={setCreateSourceRangeId}>
                    <SelectTrigger className="font-mono text-left">
                      <SelectValue placeholder="Select range" />
                    </SelectTrigger>
                    <SelectContent>
                      {ownedRanges.map((r: RangeObject) => (
                        <SelectItem
                          key={r.rangeID}
                          value={r.rangeID}
                          className="font-mono"
                          textValue={`${r.rangeID}${r.name ? ` ${r.name}` : ""}`}
                        >
                          {r.name ? `${r.rangeID} (${r.name})` : r.rangeID}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                )}
              </div>
            </TabsContent>
            <TabsContent value="yaml" className="space-y-3 pt-3">
              <div className="space-y-1.5">
                <Label htmlFor="new-bp-id-yaml">Blueprint ID <span className="text-status-error">*</span></Label>
                <Input
                  id="new-bp-id-yaml"
                  placeholder="my-blueprint"
                  value={newBpId}
                  onChange={(e) => setNewBpId(e.target.value)}
                  className="font-mono"
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="new-bp-name-yaml">Display name</Label>
                <Input
                  id="new-bp-name-yaml"
                  placeholder="Optional"
                  value={newBpName}
                  onChange={(e) => setNewBpName(e.target.value)}
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="new-bp-desc-yaml">Description</Label>
                <Input
                  id="new-bp-desc-yaml"
                  placeholder="Optional"
                  value={newBpDesc}
                  onChange={(e) => setNewBpDesc(e.target.value)}
                />
              </div>
              <div className="space-y-1.5">
                <Label>Range for API bootstrap <span className="text-status-error">*</span></Label>
                <p className="text-xs text-muted-foreground">
                  Ludus creates the blueprint from an existing range, then this flow uploads your YAML as the blueprint config, replacing that copy. Your live range is not modified.
                </p>
                {loadingOwnedRanges ? (
                  <div className="flex items-center gap-2 h-10 text-sm text-muted-foreground">
                    <Loader2 className="h-4 w-4 animate-spin" />
                    Loading your ranges…
                  </div>
                ) : ownedRanges.length === 0 ? (
                  <p className="text-sm text-status-warning/90 dark:text-status-warning/90">
                    No owned ranges found. Deploy a range under this account first.
                  </p>
                ) : (
                  <Select value={createSourceRangeId} onValueChange={setCreateSourceRangeId}>
                    <SelectTrigger className="font-mono text-left">
                      <SelectValue placeholder="Select range" />
                    </SelectTrigger>
                    <SelectContent>
                      {ownedRanges.map((r: RangeObject) => (
                        <SelectItem
                          key={r.rangeID}
                          value={r.rangeID}
                          className="font-mono"
                          textValue={`${r.rangeID}${r.name ? ` ${r.name}` : ""}`}
                        >
                          {r.name ? `${r.rangeID} (${r.name})` : r.rangeID}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                )}
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="create-yaml">Blueprint YAML <span className="text-status-error">*</span></Label>
                <Textarea
                  id="create-yaml"
                  placeholder="# ludus range config…"
                  value={createYaml}
                  onChange={(e) => setCreateYaml(e.target.value)}
                  className="font-mono text-xs min-h-[200px] max-h-[40vh]"
                  spellCheck={false}
                />
              </div>
            </TabsContent>
          </Tabs>
          <DialogFooter className="gap-2 sm:gap-0">
            <Button variant="ghost" onClick={() => { setCreateDialog(false); resetCreateDialog() }}>
              Cancel
            </Button>
            <Button
              onClick={() =>
                void (createTab === "from-range" ? handleCreateFromRange() : handleCreateFromYaml())
              }
              disabled={
                creating ||
                !newBpId.trim() ||
                !createSourceRangeId ||
                ownedRanges.length === 0 ||
                loadingOwnedRanges ||
                (createTab === "yaml" && !createYaml.trim())
              }
            >
              {creating ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : createTab === "yaml" ? (
                <FileCode className="h-4 w-4" />
              ) : (
                <Package className="h-4 w-4" />
              )}
              Create blueprint
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* View YAML dialog */}
      {viewDialog && (
        <Dialog open={!!viewDialog} onOpenChange={() => setViewDialog(null)}>
          <DialogContent className="max-w-3xl">
            <DialogHeader>
              <DialogTitle>Blueprint Config — {viewDialog.id}</DialogTitle>
            </DialogHeader>
            <pre className="bg-black/60 rounded-md p-4 text-xs font-mono text-status-success overflow-auto resize-y min-h-[10rem] max-h-96 whitespace-pre-wrap">
              {viewDialog.yaml}
            </pre>
            <DialogFooter>
              <Button onClick={() => setViewDialog(null)}>Close</Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      )}

      {/* Edit YAML dialog */}
      {editDialog && (
        <Dialog
          open={!!editDialog}
          onOpenChange={(open) => {
            if (!open && !editSaving) setEditDialog(null)
          }}
        >
          <DialogContent className="max-w-4xl max-h-[90vh] overflow-y-auto">
            <DialogHeader>
              <DialogTitle>Edit Blueprint — {editDialog.id}</DialogTitle>
              <DialogDescription>
                Changes are saved to this blueprint only. Source catalog installs cannot be edited — duplicate first, then edit your copy.
              </DialogDescription>
            </DialogHeader>
            <YamlEditor
              value={editDialog.yaml}
              onChange={(yaml) => setEditDialog((prev) => (prev ? { ...prev, yaml } : prev))}
              height="min(60vh, 520px)"
            />
            <DialogFooter className="gap-2 sm:gap-0">
              <Button variant="ghost" onClick={() => setEditDialog(null)} disabled={editSaving}>
                Cancel
              </Button>
              <Button onClick={() => void handleEditSave()} disabled={editSaving}>
                {editSaving ? (
                  <>
                    <Loader2 className="h-4 w-4 animate-spin" />
                    Saving…
                  </>
                ) : (
                  "Save changes"
                )}
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      )}

      {/* Share dialog */}
      {shareDialog && (
        <Dialog
          open={!!shareDialog}
          onOpenChange={(open) => {
            if (!open) setShareDialog(null)
          }}
        >
          <DialogContent className="max-w-xl max-h-[90vh] overflow-y-auto">
            <DialogHeader>
              <DialogTitle>Share Blueprint — {shareDialog}</DialogTitle>
            </DialogHeader>
            {loadingShareDialogAccess ? (
              <div className="flex items-center gap-2 py-3 text-sm text-muted-foreground">
                <Loader2 className="h-4 w-4 animate-spin" />
                Loading current shares…
              </div>
            ) : (
              <div className="rounded-md border border-border p-3 text-xs space-y-3 mb-1">
                <p className="font-medium text-foreground text-sm">Who has access</p>
                <p className="text-[11px] text-muted-foreground leading-snug">
                  Remove revokes direct shares or group shares. Users who only had access via a removed group disappear
                  from this list after refresh.
                </p>
                {shareDialogAccess && shareDialogAccess.users.length > 0 ? (
                  <ul className="space-y-1">
                    {shareDialogAccess.users.map((u) => {
                      const busy = unsharingUserId === u.userID
                      return (
                        <li
                          key={u.userID}
                          className="flex items-center justify-between gap-2 rounded bg-muted/40 px-2 py-1.5"
                        >
                          <div className="min-w-0">
                            <div className="font-mono text-foreground/90">{u.userID}</div>
                            {u.name && <div className="text-muted-foreground truncate">{u.name}</div>}
                            {formatBlueprintAccessLabel(u.access) ? (
                              <div className="text-muted-foreground mt-0.5">
                                {formatBlueprintAccessLabel(u.access)}
                              </div>
                            ) : null}
                            {u.groups && u.groups.length > 0 ? (
                              <div className="text-muted-foreground mt-0.5">via groups: {u.groups.join(", ")}</div>
                            ) : null}
                          </div>
                          <Button
                            type="button"
                            size="icon-sm"
                            variant="ghost"
                            className="shrink-0 text-status-error hover:text-red-300"
                            title="Remove user access"
                            disabled={!!unsharingUserId || !!unsharingGroupName}
                            onClick={() => void handleUnshareUser(u.userID)}
                          >
                            {busy ? (
                              <Loader2 className="h-3.5 w-3.5 animate-spin" />
                            ) : (
                              <Trash2 className="h-3.5 w-3.5" />
                            )}
                          </Button>
                        </li>
                      )
                    })}
                  </ul>
                ) : null}
                {shareDialogAccess && shareDialogAccess.groups.length > 0 ? (
                  <ul className="space-y-1">
                    {shareDialogAccess.groups.map((g) => {
                      const busy = unsharingGroupName === g.groupName
                      return (
                        <li
                          key={g.groupName}
                          className="flex items-center justify-between gap-2 rounded bg-muted/40 px-2 py-1.5"
                        >
                          <div className="min-w-0 font-mono text-foreground/90">{g.groupName}</div>
                          <Button
                            type="button"
                            size="icon-sm"
                            variant="ghost"
                            className="shrink-0 text-status-error hover:text-red-300"
                            title="Remove group access"
                            disabled={!!unsharingUserId || !!unsharingGroupName}
                            onClick={() => void handleUnshareGroup(g.groupName)}
                          >
                            {busy ? (
                              <Loader2 className="h-3.5 w-3.5 animate-spin" />
                            ) : (
                              <Trash2 className="h-3.5 w-3.5" />
                            )}
                          </Button>
                        </li>
                      )
                    })}
                  </ul>
                ) : null}
                {shareDialogAccess &&
                  shareDialogAccess.users.length === 0 &&
                  shareDialogAccess.groups.length === 0 && (
                  <p className="text-muted-foreground">Not shared with other users or groups yet.</p>
                )}
              </div>
            )}
            <Tabs defaultValue="users" className="py-2">
              <TabsList className="grid w-full grid-cols-2">
                <TabsTrigger value="users">Users</TabsTrigger>
                <TabsTrigger value="groups">Groups</TabsTrigger>
              </TabsList>
              <TabsContent value="users" className="space-y-2 mt-3">
                <Label>Search users</Label>
                <Input
                  placeholder="Filter by ID or name…"
                  value={shareUserSearch}
                  onChange={(e) => setShareUserSearch(e.target.value)}
                />
                <ScrollArea className="h-[200px] rounded-md border border-border p-2">
                  {loadingShareUsers ? (
                    <div className="flex justify-center py-8">
                      <Loader2 className="h-6 w-6 animate-spin text-muted-foreground" />
                    </div>
                  ) : shareDirectoryError ? (
                    <p className="text-xs text-status-warning py-4 text-center px-2">
                      Could not load user directory. An admin may need to sign in once so Ludus UX can cache the operator API key.
                    </p>
                  ) : filteredShareUsers.length === 0 ? (
                    <p className="text-xs text-muted-foreground py-4 text-center">No users found</p>
                  ) : (
                    <ul className="space-y-1">
                      {filteredShareUsers.map((u) => (
                        <li key={u.userID}>
                          <label className="flex items-center gap-2 rounded px-2 py-1.5 hover:bg-muted/50 cursor-pointer">
                            <Checkbox
                              checked={selectedShareUsers.has(u.userID)}
                              onCheckedChange={() => toggleShareUser(u.userID)}
                            />
                            <span className="font-mono text-xs">{u.userID}</span>
                            {u.name && (
                              <span className="text-xs text-muted-foreground truncate">{u.name}</span>
                            )}
                          </label>
                        </li>
                      ))}
                    </ul>
                  )}
                </ScrollArea>
                <p className="text-xs text-muted-foreground">{selectedShareUsers.size} user(s) selected</p>
              </TabsContent>
              <TabsContent value="groups" className="space-y-2 mt-3">
                <Label>Search groups</Label>
                <Input
                  placeholder="Filter by group name…"
                  value={shareGroupSearch}
                  onChange={(e) => setShareGroupSearch(e.target.value)}
                />
                <ScrollArea className="h-[200px] rounded-md border border-border p-2">
                  {loadingShareGroups ? (
                    <div className="flex justify-center py-8">
                      <Loader2 className="h-6 w-6 animate-spin text-muted-foreground" />
                    </div>
                  ) : shareDirectoryError ? (
                    <p className="text-xs text-status-warning py-4 text-center px-2">
                      Could not load group directory.
                    </p>
                  ) : filteredShareGroups.length === 0 ? (
                    <p className="text-xs text-muted-foreground py-4 text-center">No groups found</p>
                  ) : (
                    <ul className="space-y-1">
                      {filteredShareGroups.map((name) => (
                        <li key={name}>
                          <label className="flex items-center gap-2 rounded px-2 py-1.5 hover:bg-muted/50 cursor-pointer">
                            <Checkbox
                              checked={selectedShareGroups.has(name)}
                              onCheckedChange={() => toggleShareGroup(name)}
                            />
                            <span className="text-sm">{name}</span>
                          </label>
                        </li>
                      ))}
                    </ul>
                  )}
                </ScrollArea>
                <p className="text-xs text-muted-foreground">{selectedShareGroups.size} group(s) selected</p>
              </TabsContent>
            </Tabs>
            <DialogFooter>
              <Button variant="ghost" onClick={() => setShareDialog(null)}>Cancel</Button>
              <Button
                onClick={() => void handleShare()}
                disabled={
                  sharing ||
                  (selectedShareUsers.size === 0 && selectedShareGroups.size === 0)
                }
              >
                {sharing ? <Loader2 className="h-4 w-4 animate-spin" /> : <Share2 className="h-4 w-4" />}
                Share
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      )}

      {/* Apply blueprint dialog */}
      {applyDialogBpId && (
        <Dialog
          open={!!applyDialogBpId}
          onOpenChange={(open) => {
            if (!open) {
              setApplyDialogBpId(null)
              setNewRangeName("")
              setNewRangeId("")
              setBlueprintDepsReady(false)
              setHotcloneSelected(false)
            }
          }}
        >
          <DialogContent className="max-w-md">
            <DialogHeader>
              <DialogTitle>Apply blueprint</DialogTitle>
              <DialogDescription>
                Choose how to use <code className="font-mono text-primary">{applyDialogBpId}</code>.
                Applying overwrites range configuration for the target range; deploy afterward.
              </DialogDescription>
            </DialogHeader>
            <BlueprintDependenciesPanel
              blueprintId={applyDialogBpId}
              onReadyChange={setBlueprintDepsReady}
            />
            <div className="space-y-4 py-2">
              <div className="rounded-md border border-border p-3 space-y-2">
                <p className="text-sm font-medium">Current range</p>
                {currentRangeLabel ? (
                  <p className="text-xs text-muted-foreground font-mono">{currentRangeLabel}</p>
                ) : (
                  <p className="text-xs text-destructive">No range selected — pick one in the sidebar.</p>
                )}
                <Button
                  className="w-full gap-2"
                  onClick={() => void handleApplyToCurrentRange()}
                  disabled={applySubmitting !== null || !selectedRangeId || !blueprintDepsReady || hotcloneChosen}
                >
                  {applySubmitting === "current" ? (
                    <Loader2 className="h-4 w-4 animate-spin" />
                  ) : (
                    <Play className="h-4 w-4 text-status-success" />
                  )}
                  Apply to current range
                </Button>
              </div>
              <div className="rounded-md border border-border p-3 space-y-2">
                <p className="text-sm font-medium">New range</p>
                <p className="text-xs text-muted-foreground">
                  Creates a range under your current account, copies this blueprint&apos;s YAML onto it, then selects it.
                </p>
                <div className="space-y-1.5">
                  <Label htmlFor="apply-new-name">Display name</Label>
                  <Input
                    id="apply-new-name"
                    value={newRangeName}
                    onChange={(e) => setNewRangeName(e.target.value)}
                    placeholder="My lab"
                  />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="apply-new-id">Range ID</Label>
                  <Input
                    id="apply-new-id"
                    className="font-mono"
                    value={newRangeId}
                    onChange={(e) => setNewRangeId(e.target.value)}
                    placeholder="my-lab-range"
                  />
                </div>
                <Button
                  variant="secondary"
                  className="w-full gap-2"
                  onClick={() => void handleApplyToNewRange()}
                  disabled={
                    applySubmitting !== null ||
                    !newRangeName.trim() ||
                    !newRangeId.trim() ||
                    (!hotcloneChosen && !blueprintDepsReady)
                  }
                >
                  {applySubmitting === "new" ? (
                    <Loader2 className="h-4 w-4 animate-spin" />
                  ) : (
                    <Plus className="h-4 w-4" />
                  )}
                  {hotcloneChosen ? "Deploy from Hot Clone" : "Create range and apply blueprint"}
                </Button>
              </div>
              <HotcloneDeployOption
                query={{ kind: "blueprint", blueprintId: applyDialogBpId }}
                selected={hotcloneSelected}
                onSelectedChange={setHotcloneSelected}
              />
            </div>
            <DialogFooter>
              <Button variant="ghost" onClick={() => setApplyDialogBpId(null)}>Cancel</Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      )}

      <HotcloneDeployDialog
        request={hotcloneRequest}
        open={hotcloneRequest != null}
        onOpenChange={(open) => {
          if (!open) setHotcloneRequest(null)
        }}
        onSucceeded={(job) => {
          const rid = job.targetRangeId ?? hotcloneRequest?.target.rangeId
          if (rid) void handleHotcloneSucceeded(rid)
          else setHotcloneRequest(null)
        }}
      />
    </div>
  )
}