"use client"

import { useState, useEffect } from "react"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import { queryKeys } from "@/lib/ui/query-keys"
import { STALE } from "@/lib/ui/query-client"
import { useEffectiveScopeTag } from "@/lib/session/effective-scope-context"
import { fetchSharedSession } from "@/lib/session/session-fetch"
import { useScopeGeneration } from "@/hooks/use-scope-generation"
import Link from "next/link"
import { Card, CardContent } from "@/components/ui/card"
import { Button } from "@/components/ui/button"
import { Badge } from "@/components/ui/badge"
import { Alert, AlertDescription } from "@/components/ui/alert"
import { GoadTerminal, useGoadStream } from "@/components/goad/goad-terminal"
import {
  Terminal,
  Plus,
  RefreshCw,
  Loader2,
  Server,
  Puzzle,
  ChevronRight,
  Info,
  Wifi,
  Clock,
  History,
  Activity,
  User,
  UserCog,
  AlertTriangle,
  X,
} from "lucide-react"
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
import type { GoadInstance } from "@/lib/core/types"
import { cn, timeAgo } from "@/lib/core/utils"
import { useImpersonation } from "@/lib/session/impersonation-context"
import { useRange } from "@/lib/range/range-context"
import { useShellSession } from "@/components/providers/shell-session-provider"
import { useToast } from "@/hooks/use-toast"
import { CreateHotCloneButton, useCanManageHotClones } from "@/components/hotclone/create-hot-clone-button"
import { listSources } from "@/lib/hotclone/client"

interface TaskSummary {
  id: string
  command: string
  instanceId?: string
  status: string
  startedAt: number
  endedAt?: number
  lineCount: number
}

interface GoadInstancesResult {
  configured: boolean
  instances: GoadInstance[]
  error: string | null
}

async function fetchGoadInstances(url: string, headers?: Record<string, string>): Promise<GoadInstancesResult> {
  const response = await fetch(url, { headers })
  const data = await response.json().catch(() => ({}))
  if (!response.ok) return { configured: true, instances: [], error: data.error || `HTTP ${response.status}` }
  if (data.configured === false) return { configured: false, instances: [], error: null }
  return { configured: true, instances: data.instances || [], error: data.error ?? null }
}

/** The task viewer keeps its log in component state, so another identity gets a new page. */
export function GoadPageClient() {
  const { id } = useScopeGeneration()
  return <GoadPage key={id} />
}

function GoadPage() {
  const shell = useShellSession()
  const [selectedTask, setSelectedTask] = useState<TaskSummary | null>(null)
  const { lines: taskLines, resumeTask, clear: clearTaskLog } = useGoadStream()
  const closeTask = () => {
    setSelectedTask(null)
    clearTaskLog()
  }
  const { impersonation, impersonationHeaders } = useImpersonation()
  const scopeTag = useEffectiveScopeTag()
  const { selectedRangeId, selectRange } = useRange()
  const queryClient = useQueryClient()
  const { toast } = useToast()

  const impUser = impersonation?.username ?? "self"

  // Session-derived state.
  // Both are lazily initialised from sessionStorage so the very first render
  // already has correct values — preventing the flash where all instances
  // appear as "MY INSTANCES" before the admin status is confirmed.
  const [isAdmin, setIsAdmin] = useState<boolean>(() => {
    if (shell?.isAdmin) return true
    try { return sessionStorage.getItem("ludus-sidebar-is-admin") === "true" } catch { return false }
  })
  const [currentUsername, setCurrentUsername] = useState<string>(() => {
    if (shell?.username) return shell.username
    try { return sessionStorage.getItem("ludus-auth-username") || "" } catch { return "" }
  })
  // True once server shell or /api/auth/session has populated admin/username.
  const [sessionConfirmed, setSessionConfirmed] = useState<boolean>(() => {
    if (shell) return true
    try {
      return (
        sessionStorage.getItem("ludus-sidebar-is-admin") !== null
        || !!sessionStorage.getItem("ludus-auth-username")
      )
    } catch { return false }
  })

  useEffect(() => {
    if (shell) {
      setIsAdmin(shell.isAdmin)
      setCurrentUsername(shell.username)
      try {
        sessionStorage.setItem("ludus-sidebar-is-admin", String(shell.isAdmin))
        sessionStorage.setItem("ludus-auth-username", shell.username)
      } catch { /* ignore */ }
      setSessionConfirmed(true)
      return
    }
    fetchSharedSession()
      .then((r) => r.json())
      .then((d) => {
        const admin = !!d?.isAdmin
        setIsAdmin(admin)
        try { sessionStorage.setItem("ludus-sidebar-is-admin", String(admin)) } catch {}
        if (d?.username) {
          setCurrentUsername(d.username)
          try { sessionStorage.setItem("ludus-auth-username", d.username) } catch {}
        }
      })
      .catch(() => {})
      .finally(() => setSessionConfirmed(true))
  }, [shell])

  // Assign dialog state
  const [assignTarget, setAssignTarget] = useState<GoadInstance | null>(null)
  const [assignUsers, setAssignUsers] = useState<{ userID: string }[]>([])
  const [assignUserId, setAssignUserId] = useState("")
  const [assignRangeId, setAssignRangeId] = useState("")
  const [assigning, setAssigning] = useState(false)
  const [usersLoading, setUsersLoading] = useState(false)

  // Pre-load the user list as soon as we know we're an admin
  useEffect(() => {
    if (!isAdmin) return
    setUsersLoading(true)
    fetch("/api/admin/ranges-data")
      .then((r) => r.ok ? r.json() : null)
      .then((data) => { if (data?.users) setAssignUsers(data.users) })
      .catch(() => {})
      .finally(() => setUsersLoading(false))
  }, [isAdmin])

  const openAssignDialog = (instance: GoadInstance) => {
    setAssignTarget(instance)
    setAssignRangeId(instance.ludusRangeId ?? "")
    const currentOwner = instance.ownerUserId
    const match = currentOwner ? assignUsers.find((u) => u.userID === currentOwner) : null
    setAssignUserId(match ? currentOwner! : (assignUsers[0]?.userID ?? ""))
  }

  const handleAssign = async () => {
    if (!assignTarget || !assignUserId) return
    setAssigning(true)
    try {
      const res = await fetch("/api/goad/instances/reassign", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          instanceId: assignTarget.instanceId,
          targetUserId: assignUserId,
          rangeId: assignRangeId.trim() || undefined,
        }),
      })
      const data = await res.json()
      if (!res.ok && res.status !== 207) {
        toast({ variant: "destructive", title: "Assignment failed", description: data.error ?? `HTTP ${res.status}` })
      } else {
        if (data.errors?.length) {
          toast({ title: "Assigned with warnings", description: data.errors.join("; ") })
        } else {
          toast({ title: "Instance assigned", description: `${assignTarget.instanceId} → ${assignUserId}` })
        }
        setAssignTarget(null)
        invalidateGoad()
      }
    } catch (err) {
      toast({ variant: "destructive", title: "Error", description: (err as Error).message })
    } finally {
      setAssigning(false)
    }
  }

  // User-scoped query: respects impersonation, returns instances for current/impersonated user.
  // Admins read the global list below instead, so one SSH listing serves both sections.
  const {
    data: userInstancesData,
    isLoading: userLoading,
    isFetching: instancesFetching,
  } = useQuery({
    queryKey: queryKeys.goadInstancesList(scopeTag, impUser),
    queryFn: () => fetchGoadInstances("/api/goad/instances", impersonationHeaders()),
    enabled: !isAdmin,
    // GOAD instances change only when the user deploys a new lab or deletes one.
    // medium stale avoids refetching on every window focus; manual invalidation
    // on deploy/delete keeps the list fresh when it actually changes.
    staleTime: STALE.medium,
  })

  // Admin global query: always fetches ALL instances regardless of impersonation.
  // Used for the admin management table so the admin can see and assign every instance.
  const { data: adminInstancesData, isLoading: adminLoading, isFetching: adminFetching } = useQuery({
    queryKey: queryKeys.goadInstancesList(scopeTag, "admin-global"),
    queryFn: () => fetchGoadInstances("/api/goad/instances?adminView=1"),
    staleTime: STALE.medium,
    enabled: isAdmin,
  })

  // Hot Clone sources (admin, not impersonating): mark the instances they were built from.
  const canManageHotClones = useCanManageHotClones()
  const { data: hotcloneSourcesData } = useQuery({
    queryKey: queryKeys.hotcloneSources(scopeTag),
    queryFn: () => listSources(),
    staleTime: STALE.medium,
    enabled: isAdmin && canManageHotClones,
    retry: false,
  })
  const hotcloneSourceInstanceIds = new Set(
    (canManageHotClones ? (hotcloneSourcesData?.sources ?? []) : [])
      .map((source) => source.goadInstanceId)
      .filter((id): id is string => !!id),
  )

  const instancesData = isAdmin ? adminInstancesData : userInstancesData
  const loading = isAdmin ? adminLoading : userLoading
  const configured = instancesData?.configured ?? true
  const error = instancesData?.error ?? null

  // User-scoped instances (current or impersonated user)
  // When impersonating: API already scoped them. When not impersonating as admin: filter from global.
  const allInstances = adminInstancesData?.instances ?? []
  const scopedInstances: GoadInstance[] = (() => {
    if (!isAdmin) return instancesData?.instances ?? []
    const filterUser = impersonation?.username ?? currentUsername
    if (!filterUser) return []
    return allInstances.filter((i) => i.ownerUserId === filterUser)
  })()

  // Show all user-scoped instances — no range filter.
  // Instances with no range assignment are shown at the bottom.
  const rangeInstances = scopedInstances.filter((i) => !!i.ludusRangeId)
  const unscopedInstances = scopedInstances.filter((i) => !i.ludusRangeId)

  // Recent GOAD tasks — invalidated by SSE events instead of polling.
  // The task-events SSE endpoint emits [TASK_UPDATED] on every status change;
  // the useEffect below subscribes and calls invalidateQueries. The refetchInterval
  // is kept as a fallback for environments where SSE is blocked (e.g. some proxies).
  const { data: tasksData, isFetching: tasksFetching } = useQuery({
    queryKey: queryKeys.goadTasksForUser(scopeTag, impUser),
    queryFn: async () => {
      const res = await fetch("/api/goad/tasks", { headers: impersonationHeaders() })
      const data = await res.json()
      return (data.tasks ?? []).slice(0, 8) as TaskSummary[]
    },
    staleTime: STALE.medium,
    // Fallback polling: only when a task is running AND the SSE hasn't fired yet.
    refetchInterval: (query) => {
      const tasks = query.state.data as TaskSummary[] | undefined
      return tasks?.some((t) => t.status === "running") ? 15_000 : false
    },
  })

  // SSE-driven invalidation: subscribe to the task events stream so the task
  // list refreshes immediately on status change without constant polling.
  useEffect(() => {
    const es = new EventSource("/api/goad/tasks/events")
    es.onmessage = (event: MessageEvent<string>) => {
      if (event.data.startsWith("[TASK_UPDATED]")) {
        void queryClient.invalidateQueries({
          queryKey: queryKeys.goadTasksForUser(scopeTag, impUser),
        })
      }
    }
    es.onerror = () => {
      // Connection closed (server restart, network hiccup) — browser auto-reconnects.
    }
    return () => es.close()
  // Re-subscribe when the effective scope changes (e.g. impersonation switch).
  }, [queryClient, scopeTag, impUser])

  const recentTasks = tasksData ?? []
  const goadRefreshSpin = instancesFetching || adminFetching || tasksFetching

  const invalidateGoad = () => {
    queryClient.invalidateQueries({ queryKey: queryKeys.goadInstancesList(scopeTag, impUser) })
    queryClient.invalidateQueries({ queryKey: queryKeys.goadInstancesList(scopeTag, "admin-global") })
    queryClient.invalidateQueries({ queryKey: queryKeys.goadTasksForUser(scopeTag, impUser) })
  }

  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => { invalidateGoad() }, [impUser])

  const getStatusBadge = (status: string) => {
    switch (status) {
      case "READY": return <Badge variant="success" className="text-xs">Ready</Badge>
      case "PROVIDED": return <Badge variant="info" className="text-xs">Provided</Badge>
      case "CREATED": return <Badge variant="warning" className="text-xs">Created</Badge>
      default: return <Badge variant="secondary" className="text-xs">{status}</Badge>
    }
  }

  const getTaskBadge = (status: string) => {
    switch (status) {
      case "completed": return <Badge variant="success" className="text-xs">Done</Badge>
      case "running": return <Badge variant="warning" className="text-xs animate-pulse">Running</Badge>
      case "error": return <Badge variant="destructive" className="text-xs">Error</Badge>
      case "aborted": return <Badge variant="secondary" className="text-xs">Aborted</Badge>
      default: return <Badge variant="secondary" className="text-xs">{status}</Badge>
    }
  }

  const hotcloneSourceBadge = (instanceId: string, small = false) =>
    hotcloneSourceInstanceIds.has(instanceId) ? (
      <Badge
        variant="info"
        className={small ? "text-[10px] px-1 py-0" : "text-xs"}
        title="This instance is a Hot Clone source. Manage it from Administration → Hot Clones."
      >
        Hot Clone source
      </Badge>
    ) : null

  const renderInstanceCard = (instance: GoadInstance) => (
    <Link
      key={instance.instanceId}
      href={`/goad/${encodeURIComponent(instance.instanceId)}`}
      onClick={() => { if (instance.ludusRangeId) selectRange(instance.ludusRangeId) }}
    >
      <Card className="hover:border-primary/50 transition-colors cursor-pointer group">
        <CardContent className="p-4">
          <div className="flex items-center justify-between">
            <div className="flex items-start gap-4">
              <div className="h-10 w-10 rounded-lg bg-status-success/20 flex items-center justify-center flex-shrink-0">
                <Terminal className="h-5 w-5 text-status-success" />
              </div>
              <div>
                <div className="flex items-center gap-2 flex-wrap">
                  <code className="font-mono text-sm font-bold">{instance.instanceId}</code>
                  <Badge variant="secondary" className="text-xs">{instance.lab}</Badge>
                  {getStatusBadge(instance.status)}
                  {instance.isDefault && <Badge variant="cyan" className="text-xs">Default</Badge>}
                  {hotcloneSourceBadge(instance.instanceId)}
                </div>
                <div className="flex gap-4 mt-1.5 flex-wrap">
                  {instance.ownerUserId && (
                    <div className="flex items-center gap-1 text-xs text-muted-foreground">
                      <User className="h-3 w-3" />{instance.ownerUserId}
                    </div>
                  )}
                  <div className="flex items-center gap-1 text-xs text-muted-foreground">
                    <Wifi className="h-3 w-3" />{instance.ipRange || "—"}
                  </div>
                  {instance.ludusRangeId ? (
                    <div className="flex items-center gap-1 text-xs text-muted-foreground">
                      <Server className="h-3 w-3" />range: <code className="text-primary">{instance.ludusRangeId}</code>
                    </div>
                  ) : (
                    <div className="flex items-center gap-1 text-xs text-muted-foreground">
                      <Server className="h-3 w-3" />{instance.provider}
                    </div>
                  )}
                  {(instance.extensions?.length ?? 0) > 0 && (
                    <div className="flex items-center gap-1 text-xs text-muted-foreground">
                      <Puzzle className="h-3 w-3" />{instance.extensions.join(", ")}
                    </div>
                  )}
                </div>
              </div>
            </div>
            <ChevronRight className="h-5 w-5 text-muted-foreground group-hover:text-primary transition-colors" />
          </div>
        </CardContent>
      </Card>
    </Link>
  )

  const sectionUsername = impersonation?.username ?? currentUsername

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex items-center justify-between">
        <p className="text-sm text-muted-foreground">
          Game of Active Directory lab instances on your Ludus server
        </p>
        <div className="flex gap-2">
          <Button asChild>
            <Link href="/goad/new"><Plus className="h-4 w-4" />New Instance</Link>
          </Button>
          <CreateHotCloneButton kind="goad" label="Create Hot Clone" />
          <Button variant="ghost" size="icon" onClick={invalidateGoad} disabled={loading || adminLoading}>
            <RefreshCw className={cn("h-4 w-4", (loading || adminLoading || goadRefreshSpin) && "animate-spin")} />
          </Button>
        </div>
      </div>

      {!configured && (
        <Alert>
          <Info className="h-4 w-4" />
          <AlertDescription>
            <p className="font-medium mb-1">GOAD SSH not configured</p>
            <p className="text-xs">
              Set <code className="text-primary">LUDUS_SSH_HOST</code> in your <code className="text-primary">.env</code> file, or
              configure it on the <Link href="/settings" className="text-primary underline">Settings</Link> page.
            </p>
          </AlertDescription>
        </Alert>
      )}

      {error && (
        <Alert variant="destructive">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}

      {configured && (
        <div className="flex flex-col gap-6 lg:flex-row lg:items-start">
          {/* ── Left: main content ── */}
          <div className="flex-1 min-w-0 space-y-6">

            {/* ── Section 1: Current / impersonated user's instances ── */}
            <div className="space-y-3">
              <div className="flex items-center justify-between">
                <p className="text-xs font-semibold text-muted-foreground uppercase tracking-wider">
                  {sectionUsername ? `${sectionUsername}'s Instances` : "My Instances"}
                </p>
                <span className="text-xs text-muted-foreground">
                  {scopedInstances.length} instance{scopedInstances.length !== 1 ? "s" : ""}
                </span>
              </div>

              {!sessionConfirmed && (
                <p className="text-xs text-muted-foreground flex items-center gap-2 py-1">
                  <Loader2 className="h-3 w-3 animate-spin shrink-0" />
                  Refreshing session…
                </p>
              )}

              {loading ? (
                <div className="flex justify-center py-8">
                  <Loader2 className="h-6 w-6 animate-spin text-muted-foreground" />
                </div>
              ) : rangeInstances.length === 0 && unscopedInstances.length === 0 ? (
                <Card>
                  <CardContent className="flex flex-col items-center py-12 text-muted-foreground">
                    <div className="h-14 w-14 rounded-full bg-status-success/10 flex items-center justify-center mb-3">
                      <Terminal className="h-7 w-7 text-status-success" />
                    </div>
                    <p className="font-medium">No GOAD instances{selectedRangeId ? " in this range" : ""}</p>
                    <Button className="mt-4" asChild>
                      <Link href="/goad/new"><Plus className="h-4 w-4" />Deploy New Instance</Link>
                    </Button>
                  </CardContent>
                </Card>
              ) : (
                <>
                  {rangeInstances.map(renderInstanceCard)}
                  {unscopedInstances.length > 0 && (
                    <div className="pt-1">
                      <p className="text-xs text-muted-foreground/60 mb-2 flex items-center gap-1">
                        <Info className="h-3 w-3" />Legacy instances (no range assigned)
                      </p>
                      {unscopedInstances.map(renderInstanceCard)}
                    </div>
                  )}
                </>
              )}
            </div>

            {/* ── Section 2: Admin management table (all instances) ── */}
            {isAdmin && (
              <div className="space-y-3">
                <div className="flex items-center justify-between">
                  <div>
                    <p className="text-xs font-semibold text-muted-foreground uppercase tracking-wider flex items-center gap-1.5">
                      <UserCog className="h-3.5 w-3.5" />
                      All Instances — Admin Management
                    </p>
                    {!adminLoading && (
                      <p className="text-xs text-muted-foreground mt-0.5">
                        {allInstances.length} total ·{" "}
                        {allInstances.filter((i) => !i.ownerUserId || i.ownerUserId === "root").length} unassigned
                      </p>
                    )}
                  </div>
                </div>

                {adminLoading ? (
                  <div className="flex justify-center py-8">
                    <Loader2 className="h-6 w-6 animate-spin text-muted-foreground" />
                  </div>
                ) : allInstances.length === 0 ? (
                  <Card>
                    <CardContent className="flex flex-col items-center py-10 text-muted-foreground">
                      <Terminal className="h-7 w-7 text-status-success mb-2" />
                      <p className="font-medium">No GOAD instances found</p>
                    </CardContent>
                  </Card>
                ) : (
                  <Card>
                    <CardContent className="p-0">
                      <div className="overflow-x-auto">
                        <table className="w-full text-sm">
                          <thead>
                            <tr className="bg-muted/50 border-b border-border">
                              <th className="p-3 text-left text-xs font-semibold text-muted-foreground uppercase">Instance ID</th>
                              <th className="p-3 text-left text-xs font-semibold text-muted-foreground uppercase">Lab</th>
                              <th className="p-3 text-left text-xs font-semibold text-muted-foreground uppercase">Status</th>
                              <th className="p-3 text-left text-xs font-semibold text-muted-foreground uppercase">IP Range</th>
                              <th className="p-3 text-left text-xs font-semibold text-muted-foreground uppercase">Ludus Range</th>
                              <th className="p-3 text-left text-xs font-semibold text-muted-foreground uppercase">Owner</th>
                              <th className="p-3 text-right text-xs font-semibold text-muted-foreground uppercase">Action</th>
                            </tr>
                          </thead>
                          <tbody>
                            {allInstances.map((inst) => {
                              const isUnassigned = !inst.ownerUserId || inst.ownerUserId === "root"
                              const hasRange = !!inst.ludusRangeId
                              const needsAttention = isUnassigned || !hasRange
                              return (
                                <tr
                                  key={inst.instanceId}
                                  className={cn(
                                    "border-b border-border/50 last:border-0 transition-colors",
                                    needsAttention ? "bg-yellow-500/5 hover:bg-yellow-500/10" : "hover:bg-muted/30"
                                  )}
                                >
                                  <td className="p-3">
                                    <div className="flex items-center gap-2">
                                      {needsAttention && <AlertTriangle className="h-3 w-3 text-status-warning shrink-0" />}
                                      <Link
                                        href={`/goad/${encodeURIComponent(inst.instanceId)}`}
                                        className="font-mono text-xs font-bold text-primary hover:underline"
                                        onClick={() => { if (inst.ludusRangeId) selectRange(inst.ludusRangeId) }}
                                      >
                                        {inst.instanceId}
                                      </Link>
                                      {inst.isDefault && <Badge variant="cyan" className="text-[10px] px-1 py-0">default</Badge>}
                                      {hotcloneSourceBadge(inst.instanceId, true)}
                                    </div>
                                  </td>
                                  <td className="p-3">
                                    <Badge variant="secondary" className="text-xs">{inst.lab}</Badge>
                                  </td>
                                  <td className="p-3">{getStatusBadge(inst.status)}</td>
                                  <td className="p-3">
                                    <code className="text-xs font-mono text-muted-foreground">{inst.ipRange || "—"}</code>
                                  </td>
                                  <td className="p-3">
                                    {inst.ludusRangeId ? (
                                      <code className="text-xs font-mono text-primary">{inst.ludusRangeId}</code>
                                    ) : (
                                      <span className="text-xs text-status-warning/80 flex items-center gap-1">
                                        <AlertTriangle className="h-3 w-3" /> no range
                                      </span>
                                    )}
                                  </td>
                                  <td className="p-3">
                                    {inst.ownerUserId && inst.ownerUserId !== "root" ? (
                                      <span className="text-xs font-mono text-foreground">{inst.ownerUserId}</span>
                                    ) : (
                                      <span className="text-xs text-status-warning/80 flex items-center gap-1">
                                        <AlertTriangle className="h-3 w-3" />
                                        {inst.ownerUserId === "root" ? "root" : "unassigned"}
                                      </span>
                                    )}
                                  </td>
                                  <td className="p-3 text-right">
                                    <Button
                                      size="sm"
                                      variant={needsAttention ? "outline" : "ghost"}
                                      className={cn(
                                        "h-7 text-xs gap-1",
                                        needsAttention
                                          ? "border-yellow-500/30 text-status-warning hover:bg-yellow-500/10"
                                          : "text-muted-foreground hover:text-foreground"
                                      )}
                                      disabled={usersLoading}
                                      onClick={() => openAssignDialog(inst)}
                                    >
                                      {usersLoading
                                        ? <Loader2 className="h-3 w-3 animate-spin" />
                                        : <UserCog className="h-3 w-3" />}
                                      {isUnassigned ? "Assign" : "Reassign"}
                                    </Button>
                                  </td>
                                </tr>
                              )
                            })}
                          </tbody>
                        </table>
                      </div>
                    </CardContent>
                  </Card>
                )}
              </div>
            )}

            {/* ── Log viewer: appears below instances when a task is selected ── */}
            {selectedTask && (
              <div className="space-y-1.5">
                <div className="flex items-center justify-between">
                  <p className="text-xs font-medium text-muted-foreground font-mono truncate flex-1">
                    {selectedTask.command}
                  </p>
                  <Button variant="ghost" size="icon-sm" onClick={closeTask} aria-label="Close log">
                    <X className="h-3.5 w-3.5" />
                  </Button>
                </div>
                <GoadTerminal lines={taskLines} className="w-full h-[32rem]" />
              </div>
            )}
          </div>

          {/* ── Right: Recent Operations sidebar (stacks below on narrow screens) ── */}
          <div className="w-full lg:w-72 lg:shrink-0 space-y-3">
            <div className="flex items-center justify-between">
              <p className="text-xs font-semibold text-muted-foreground uppercase tracking-wider flex items-center gap-1.5">
                <History className="h-3.5 w-3.5" />
                Recent Operations
              </p>
              <Button variant="ghost" size="icon-sm" onClick={invalidateGoad} disabled={loading || adminLoading}>
                <RefreshCw className={cn("h-3.5 w-3.5", (loading || adminLoading || goadRefreshSpin) && "animate-spin")} />
              </Button>
            </div>

            {recentTasks.length === 0 ? (
              <Card>
                <CardContent className="p-4 text-center text-xs text-muted-foreground py-8">
                  No operations recorded yet.
                </CardContent>
              </Card>
            ) : (
              <div className="space-y-2">
                {recentTasks.map((task) => (
                  <button
                    key={task.id}
                    className="w-full text-left"
                    onClick={() => {
                      if (selectedTask?.id === task.id) {
                        closeTask()
                        return
                      }
                      setSelectedTask(task)
                      void resumeTask(task.id)
                    }}
                  >
                    <Card className={cn(
                      "hover:border-primary/40 transition-colors cursor-pointer",
                      selectedTask?.id === task.id && "border-primary/60 bg-primary/5"
                    )}>
                      <CardContent className="p-3">
                        <div className="flex items-start justify-between gap-2 mb-1">
                          <div className="flex items-center gap-1.5">
                            {task.status === "running" ? (
                              <Activity className="h-3.5 w-3.5 text-status-success animate-pulse flex-shrink-0" />
                            ) : (
                              <Clock className="h-3.5 w-3.5 text-muted-foreground flex-shrink-0" />
                            )}
                            {task.instanceId ? (
                              <Link
                                href={`/goad/${encodeURIComponent(task.instanceId)}`}
                                className="font-mono text-xs text-primary truncate max-w-[100px] hover:underline"
                                onClick={(e) => e.stopPropagation()}
                              >
                                {task.instanceId}
                              </Link>
                            ) : (
                              <span className="font-mono text-xs text-muted-foreground italic">new deploy</span>
                            )}
                          </div>
                          {getTaskBadge(task.status)}
                        </div>
                        <code className="font-mono text-xs text-muted-foreground block truncate">
                          {task.command}
                        </code>
                        <div className="flex justify-between mt-1">
                          <span className="text-xs text-muted-foreground/60">{timeAgo(task.startedAt)}</span>
                          <span className="text-xs text-muted-foreground/60">{task.lineCount} lines</span>
                        </div>
                      </CardContent>
                    </Card>
                  </button>
                ))}
              </div>
            )}

            {recentTasks.length > 0 && (
              <p className="text-xs text-muted-foreground/60 text-center px-2 pt-1">
                Click an entry to show logs · Full history in each instance&apos;s{" "}
                <span className="font-medium">Logs History</span> tab
              </p>
            )}
          </div>
        </div>
      )}

      {/* ── Assign / Reassign dialog ── */}
      <Dialog open={!!assignTarget} onOpenChange={(open) => { if (!open && !assigning) setAssignTarget(null) }}>
        {assignTarget && (
          <DialogContent className="max-w-md">
            <DialogHeader>
              <DialogTitle className="flex items-center gap-2 text-base">
                <UserCog className="h-4 w-4 text-primary" />
                {assignTarget.ownerUserId && assignTarget.ownerUserId !== "root" ? "Reassign instance" : "Assign instance"}
              </DialogTitle>
              <DialogDescription>
                Choose who owns <code>{assignTarget.instanceId}</code>.
                {assignTarget.ownerUserId && <> The current owner is <code>{assignTarget.ownerUserId}</code>.</>}
              </DialogDescription>
            </DialogHeader>

            <div className="space-y-1.5">
              <Label htmlFor="goad-assign-user">User</Label>
              {assignUsers.length > 0 ? (
                <select
                  id="goad-assign-user"
                  value={assignUserId}
                  onChange={(e) => setAssignUserId(e.target.value)}
                  className="h-10 w-full rounded-md border border-input bg-background px-3 text-sm ring-offset-background focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
                >
                  {assignUsers.map((u) => (
                    <option key={u.userID} value={u.userID}>{u.userID}</option>
                  ))}
                </select>
              ) : (
                <Input
                  id="goad-assign-user"
                  placeholder="username"
                  value={assignUserId}
                  onChange={(e) => setAssignUserId(e.target.value)}
                />
              )}
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="goad-assign-range">Range id (optional)</Label>
              <Input
                id="goad-assign-range"
                placeholder="e.g. username-lab-XXXXX"
                value={assignRangeId}
                onChange={(e) => setAssignRangeId(e.target.value)}
                aria-describedby="goad-assign-range-help"
              />
              <p id="goad-assign-range-help" className="text-xs text-muted-foreground">
                Leave blank to assign the instance without linking a Ludus range.
              </p>
            </div>

            <DialogFooter className="gap-2 sm:space-x-0">
              <Button variant="ghost" onClick={() => setAssignTarget(null)} disabled={assigning}>
                Cancel
              </Button>
              <Button onClick={handleAssign} disabled={!assignUserId || assigning}>
                {assigning ? <Loader2 className="h-4 w-4 animate-spin" /> : <UserCog className="h-4 w-4" />}
                Assign
              </Button>
            </DialogFooter>
          </DialogContent>
        )}
      </Dialog>
    </div>
  )
}
