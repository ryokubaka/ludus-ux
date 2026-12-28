"use client"

import { useCallback, useEffect, useMemo, useState } from "react"
import { useRouter } from "next/navigation"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { Loader2, Plus, RefreshCw } from "lucide-react"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import {
  isActiveJobStatus,
  isBusySourceStatus,
  jobStatusView,
} from "@/components/hotclone/hotclone-status"
import { DiscoveredSources } from "@/components/hotclone/discovered-sources"
import { JobLogPanel } from "@/components/hotclone/job-log-panel"
import { PluginStatusCallout } from "@/components/hotclone/plugin-status-callout"
import { SourceCreateDialog } from "@/components/hotclone/source-create-dialog"
import { SourceDetailDialog } from "@/components/hotclone/source-detail-dialog"
import { SourceTable } from "@/components/hotclone/source-table"
import { useToast } from "@/hooks/use-toast"
import {
  addDiscoveredSource,
  deleteSource,
  getPluginStatus,
  listDeploys,
  listDiscoveredSources,
  listSources,
  patchSource,
  runSourceAction,
} from "@/lib/hotclone/client"
import type { HotcloneDiscoveredSource, HotcloneJob, HotcloneSource, HotcloneSourceAction } from "@/lib/hotclone/types"
import { cn, timeAgo } from "@/lib/core/utils"
import { useEffectiveScopeTag } from "@/lib/session/effective-scope-context"
import { useImpersonation } from "@/lib/session/impersonation-context"
import { queryKeys } from "@/lib/ui/query-keys"
import { statusBadge, statusSurface } from "@/lib/ui/status-colors"

const RECENT_DEPLOYS = 20

const ACTION_DONE: Record<HotcloneSourceAction, string> = {
  start: "Source started",
  stop: "Source stopped",
  recheck: "Source checked",
  heal: "Paused VMs resumed",
  rebuild: "Rebuild started",
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : "The request failed."
}

function duration(job: HotcloneJob): string {
  if (!job.startedAt) return "—"
  const end = job.endedAt ?? Date.now()
  const secs = Math.max(0, Math.round((end - job.startedAt) / 1000))
  if (secs < 60) return `${secs}s`
  const m = Math.floor(secs / 60)
  return m < 60 ? `${m}m ${secs % 60}s` : `${Math.floor(m / 60)}h ${m % 60}m`
}

export function HotClonesPageClient() {
  const router = useRouter()
  const { toast } = useToast()
  const scopeTag = useEffectiveScopeTag()
  const queryClient = useQueryClient()
  const { impersonation } = useImpersonation()
  const impersonating = !!impersonation

  const [createOpen, setCreateOpen] = useState(false)
  const [detailId, setDetailId] = useState<string | null>(null)
  const [deployJobId, setDeployJobId] = useState<string | null>(null)
  const [pendingIds, setPendingIds] = useState<ReadonlySet<string>>(() => new Set())

  useEffect(() => {
    const id = new URLSearchParams(window.location.search).get("source")?.trim() ?? ""
    if (/^hcs_[A-Za-z0-9]{8,40}$/.test(id)) setDetailId(id)
  }, [])

  const sourcesKey = queryKeys.hotcloneSources(scopeTag)

  const sourcesQuery = useQuery({
    queryKey: sourcesKey,
    queryFn: () => listSources(),
    staleTime: 20_000,
    refetchInterval: (query) => {
      const list = query.state.data?.sources ?? []
      return list.some((s) => isBusySourceStatus(s.status) || s.activeJobId) ? 5_000 : 30_000
    },
  })
  const sources = useMemo(() => sourcesQuery.data?.sources ?? [], [sourcesQuery.data])
  const pluginReady = sourcesQuery.data?.pluginReady ?? false

  const pluginQuery = useQuery({
    queryKey: queryKeys.hotclonePlugin(scopeTag),
    queryFn: () => getPluginStatus(),
    enabled: sourcesQuery.data?.pluginReady === false,
    staleTime: 30_000,
  })

  // Reads Ludus and the GOAD workspaces, so it loads after the stored list and never blocks it.
  const discoveredQuery = useQuery({
    queryKey: queryKeys.hotcloneDiscoveredSources(scopeTag),
    queryFn: () => listDiscoveredSources(),
    staleTime: 60_000,
  })
  const discovered = useMemo(() => {
    const listed = new Set(sources.map((s) => s.rangeId))
    return (discoveredQuery.data?.sources ?? []).filter((s) => !listed.has(s.rangeId))
  }, [discoveredQuery.data, sources])

  const deploysQuery = useQuery({
    queryKey: queryKeys.hotcloneDeploys(scopeTag),
    queryFn: () => listDeploys(RECENT_DEPLOYS),
    staleTime: 0,
    refetchInterval: (query) =>
      (query.state.data?.jobs ?? []).some((j) => isActiveJobStatus(j.status)) ? 5_000 : 30_000,
  })
  const deploys = deploysQuery.data?.jobs ?? []

  const labelById = useMemo(() => new Map(sources.map((s) => [s.id, s.label])), [sources])

  const markPending = useCallback((id: string, on: boolean) => {
    setPendingIds((prev) => {
      const next = new Set(prev)
      if (on) next.add(id)
      else next.delete(id)
      return next
    })
  }, [])

  const invalidateSources = useCallback(() => {
    void queryClient.invalidateQueries({ queryKey: sourcesKey, exact: false })
    void queryClient.invalidateQueries({ queryKey: queryKeys.hotcloneReady(scopeTag) })
    void queryClient.invalidateQueries({ queryKey: queryKeys.hotcloneAvailableRoot(scopeTag), exact: false })
  }, [queryClient, scopeTag, sourcesKey])

  const publishMutation = useMutation({
    mutationFn: ({ source, published }: { source: HotcloneSource; published: boolean }) =>
      patchSource(source.id, { published }),
    onMutate: ({ source }) => markPending(source.id, true),
    onSuccess: (res) => {
      toast({ title: res.source.published ? "Source published" : "Source unpublished", description: res.source.label })
    },
    onError: (err) => toast({ variant: "destructive", title: "Publish failed", description: errorText(err) }),
    onSettled: (_d, _e, { source }) => {
      markPending(source.id, false)
      invalidateSources()
    },
  })

  const actionMutation = useMutation({
    mutationFn: ({ source, action }: { source: HotcloneSource; action: HotcloneSourceAction }) =>
      runSourceAction(source.id, action),
    onMutate: ({ source }) => markPending(source.id, true),
    onSuccess: (res, { source, action }) => {
      if (action === "rebuild" && source.kind === "goad" && !res.successor) {
        const params = new URLSearchParams({ hotclone: "source", replaces: source.id })
        if (source.goadLab) params.set("lab", source.goadLab)
        router.push(`/goad/new?${params.toString()}`)
        return
      }
      toast({
        title: ACTION_DONE[action],
        description: res.successor ? `New source ${res.successor.label} is deploying.` : res.source.label,
      })
    },
    onError: (err, { action }) =>
      toast({ variant: "destructive", title: `${action[0].toUpperCase()}${action.slice(1)} failed`, description: errorText(err) }),
    onSettled: (_d, _e, { source }) => {
      markPending(source.id, false)
      invalidateSources()
    },
  })

  const deleteMutation = useMutation({
    mutationFn: (source: HotcloneSource) => deleteSource(source.id),
    onMutate: (source) => markPending(source.id, true),
    onSuccess: (_res, source) => toast({ title: "Deleting source", description: source.createdByLux ? `Range ${source.rangeId} is being destroyed.` : `Range ${source.rangeId} stays in Ludus.` }),
    onError: (err) => toast({ variant: "destructive", title: "Delete failed", description: errorText(err) }),
    onSettled: (_d, _e, source) => {
      markPending(source.id, false)
      invalidateSources()
    },
  })

  const addMutation = useMutation({
    mutationFn: (found: HotcloneDiscoveredSource) => addDiscoveredSource(found.rangeId),
    onMutate: (found) => markPending(found.rangeId, true),
    onSuccess: ({ source }) =>
      toast({
        title: "Source added",
        description:
          source.status === "ready"
            ? `${source.label} is ready. Publish it to offer it to other users.`
            : source.status === "stopped"
              ? `${source.label} is stopped. Start it before you deploy from it.`
              : `${source.label}: ${source.statusDetail ?? "open its details to see its status."}`,
      }),
    onError: (err) => toast({ variant: "destructive", title: "Could not add the source", description: errorText(err) }),
    onSettled: (_d, _e, found) => {
      markPending(found.rangeId, false)
      invalidateSources()
    },
  })

  const refresh = () => {
    void queryClient.fetchQuery({ queryKey: sourcesKey, queryFn: () => listSources(true) })
    void queryClient.invalidateQueries({ queryKey: queryKeys.hotcloneDiscoveredSources(scopeTag) })
    void queryClient.invalidateQueries({ queryKey: queryKeys.hotcloneDeploys(scopeTag) })
    if (!pluginReady) void queryClient.invalidateQueries({ queryKey: queryKeys.hotclonePlugin(scopeTag) })
  }
  const refreshing = sourcesQuery.isFetching || deploysQuery.isFetching || discoveredQuery.isFetching

  return (
    <div className="space-y-4">
      {sourcesQuery.data && !pluginReady ? (
        <PluginStatusCallout status={pluginQuery.data} showWhenUnknown isAdmin />
      ) : null}

      {impersonating ? (
        <p className={cn("rounded-md border px-3 py-2 text-sm", statusSurface("info"), "text-foreground")}>
          Stop impersonating to create or change a source.
        </p>
      ) : null}

      <Card>
        <CardHeader className="flex flex-row flex-wrap items-start justify-between gap-3 space-y-0">
          <div className="space-y-1">
            <CardTitle className="text-base">Sources</CardTitle>
            <CardDescription>
              Each source is a running range. A deploy from a source clones its VMs instead of building them.
            </CardDescription>
          </div>
          <div className="flex items-center gap-2">
            <Button type="button" variant="outline" size="sm" onClick={refresh} disabled={refreshing}>
              {refreshing ? <Loader2 className="animate-spin" aria-hidden /> : <RefreshCw aria-hidden />}
              Refresh
            </Button>
            <Button
              type="button"
              size="sm"
              onClick={() => setCreateOpen(true)}
              disabled={!pluginReady || impersonating}
            >
              <Plus aria-hidden />
              New source
            </Button>
          </div>
        </CardHeader>
        <CardContent className="space-y-4">
          {sourcesQuery.isLoading ? (
            <div className="flex items-center gap-2 py-6 text-sm text-muted-foreground">
              <Loader2 className="h-4 w-4 animate-spin" aria-hidden />
              Loading sources…
            </div>
          ) : sourcesQuery.error && !sourcesQuery.data ? (
            <p className="text-sm text-destructive">{errorText(sourcesQuery.error)}</p>
          ) : sources.length === 0 && discovered.length > 0 ? null : (
            <SourceTable
              sources={sources}
              readOnly={impersonating}
              pendingIds={pendingIds}
              onDetails={(s) => setDetailId(s.id)}
              onPublishedChange={(source, published) => publishMutation.mutate({ source, published })}
              onAction={(source, action) => actionMutation.mutate({ source, action })}
              onDelete={(source) => deleteMutation.mutate(source)}
            />
          )}
          <DiscoveredSources
            sources={discovered}
            readOnly={impersonating}
            addingRangeIds={pendingIds}
            onAdd={(found) => addMutation.mutate(found)}
          />
          {discoveredQuery.error ? (
            <p className="text-xs text-muted-foreground">
              Could not check the Ludus server for other Hot Clone sources: {errorText(discoveredQuery.error)}
            </p>
          ) : null}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="text-base">Recent deploys</CardTitle>
          <CardDescription>The last {RECENT_DEPLOYS} ranges deployed from a Hot Clone. Choose a row to read its log.</CardDescription>
        </CardHeader>
        <CardContent>
          {deploysQuery.isLoading ? (
            <div className="flex items-center gap-2 py-4 text-sm text-muted-foreground">
              <Loader2 className="h-4 w-4 animate-spin" aria-hidden />
              Loading deploys…
            </div>
          ) : deploysQuery.error && !deploysQuery.data ? (
            <p className="text-sm text-destructive">{errorText(deploysQuery.error)}</p>
          ) : deploys.length === 0 ? (
            <p className="text-sm text-muted-foreground">No range has been deployed from a Hot Clone yet.</p>
          ) : (
            <div className="overflow-x-auto rounded-lg border border-border">
              <table className="w-full min-w-[40rem] text-sm">
                <thead>
                  <tr className="border-b border-border bg-muted/30 text-left">
                    {["Range", "User", "Source", "Status", "Started", "Duration"].map((c) => (
                      <th key={c} scope="col" className="px-3 py-2 text-xs font-medium text-muted-foreground">
                        {c}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {deploys.map((job) => {
                    const view = jobStatusView(job.status)
                    return (
                      <tr
                        key={job.id}
                        className="cursor-pointer border-b border-border last:border-b-0 hover:bg-accent/50"
                        onClick={() => setDeployJobId(job.id)}
                      >
                        <td className="px-3 py-2">
                          <button
                            type="button"
                            className="font-mono text-xs hover:text-primary"
                            onClick={(e) => {
                              e.stopPropagation()
                              setDeployJobId(job.id)
                            }}
                          >
                            {job.targetRangeId ?? "—"}
                          </button>
                        </td>
                        <td className="px-3 py-2">
                          {job.username}
                          {job.actorUsername && job.actorUsername !== job.username ? (
                            <span className="block text-xs text-muted-foreground">by {job.actorUsername}</span>
                          ) : null}
                        </td>
                        <td className="px-3 py-2">{labelById.get(job.sourceId) ?? <span className="text-muted-foreground">Deleted source</span>}</td>
                        <td className="px-3 py-2">
                          <Badge variant="outline" className={statusBadge(view.kind)}>
                            {isActiveJobStatus(job.status) ? (
                              <Loader2 className="mr-1 h-3 w-3 animate-spin" aria-hidden />
                            ) : null}
                            {view.label}
                          </Badge>
                        </td>
                        <td className="px-3 py-2 text-xs text-muted-foreground">{timeAgo(job.startedAt ?? job.createdAt)}</td>
                        <td className="px-3 py-2 text-xs text-muted-foreground">{duration(job)}</td>
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            </div>
          )}
        </CardContent>
      </Card>

      <SourceCreateDialog
        open={createOpen}
        onOpenChange={setCreateOpen}
        onCreated={(res) => setDetailId(res.source.id)}
      />

      <SourceDetailDialog
        sourceId={detailId}
        open={detailId !== null}
        onOpenChange={(open) => {
          if (!open) setDetailId(null)
        }}
      />

      <Dialog
        open={deployJobId !== null}
        onOpenChange={(open) => {
          if (!open) setDeployJobId(null)
        }}
      >
        <DialogContent className="max-w-3xl">
          <DialogHeader>
            <DialogTitle>Hot Clone deploy</DialogTitle>
            <DialogDescription>Steps and log of this deploy. Closing this does not stop it.</DialogDescription>
          </DialogHeader>
          {deployJobId ? <JobLogPanel key={deployJobId} jobId={deployJobId} /> : null}
        </DialogContent>
      </Dialog>
    </div>
  )
}
