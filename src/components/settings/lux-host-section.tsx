"use client"

import { useState, type ReactNode } from "react"
import Link from "next/link"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { Loader2, RefreshCw } from "lucide-react"
import { LuxHostInstallDialog } from "@/components/settings/lux-host-install-dialog"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { useToast } from "@/hooks/use-toast"
import { cn } from "@/lib/core/utils"
import type { LuxHostActionResponse, LuxHostStatus } from "@/lib/lux/lux-host-types"
import { useEffectiveScopeTag } from "@/lib/session/effective-scope-context"
import { queryKeys } from "@/lib/ui/query-keys"
import { statusBadge, statusText, type StatusKind } from "@/lib/ui/status-colors"

function luxHostBadge(status: LuxHostStatus): { kind: StatusKind; label: string } {
  if (!status.sshConfigured) return { kind: "neutral", label: "Not configured" }
  if (!status.sshOk) return { kind: "error", label: "Unavailable" }
  if (!status.binaryPresent) return { kind: "neutral", label: "Not installed" }
  if (!status.installed) return { kind: "warning", label: "Needs setup" }
  if (!status.current) return { kind: "warning", label: "Update available" }
  return { kind: "success", label: "Ready" }
}

function updateKeyLabel(status: LuxHostStatus): { text: string; kind: StatusKind } {
  if (status.updateKeyReady) return { text: "Configured", kind: "success" }
  if (status.updateKeyOnHost && !status.updateKeyStored) {
    return { text: "Present on host, not stored in LUX", kind: "warning" }
  }
  if (!status.updateKeyOnHost && status.updateKeyStored) {
    return { text: "Stored in LUX, missing on host", kind: "warning" }
  }
  return { text: "Not configured", kind: "neutral" }
}

function versionSummary(status: LuxHostStatus): string {
  const bundled = status.bundledVersion != null ? `v${status.bundledVersion}` : status.bundledRevision.slice(0, 12)
  if (!status.binaryPresent) return `Not installed (${bundled} bundled)`
  if (status.current) {
    return status.hostVersion != null ? `v${status.hostVersion} (current)` : `Current (${bundled})`
  }
  if (status.hostVersion != null && status.bundledVersion != null && status.hostVersion !== status.bundledVersion) {
    return `v${status.hostVersion} (${bundled} bundled)`
  }
  if (status.hostVersion != null) {
    return `v${status.hostVersion} (differs from bundled ${bundled})`
  }
  return `Installed (differs from bundled ${bundled})`
}

function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <>
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className="min-w-0 break-words text-sm">{children}</dd>
    </>
  )
}

async function fetchLuxHostStatus(): Promise<LuxHostStatus> {
  const res = await fetch("/api/settings/lux-host", { cache: "no-store" })
  const data = (await res.json().catch(() => null)) as (LuxHostStatus & { error?: string }) | null
  if (!res.ok || !data) {
    throw new Error(data?.error || `Could not check lux-host (HTTP ${res.status}).`)
  }
  return data
}

async function postLuxHostAction(
  body: { action: "check" | "sync" | "install"; rootPassword?: string },
): Promise<LuxHostActionResponse> {
  const res = await fetch("/api/settings/lux-host", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  })
  const data = (await res.json().catch(() => null)) as LuxHostActionResponse | null
  if (!data) throw new Error(`lux-host request failed (HTTP ${res.status}).`)
  if (!res.ok && !data.status) {
    throw new Error(data.error || `lux-host request failed (HTTP ${res.status}).`)
  }
  return data
}

/** Settings → Host Tools (`lux-host` status & maintenance). Operates on saved Settings only. */
export function LuxHostSection() {
  const scopeTag = useEffectiveScopeTag()
  const queryClient = useQueryClient()
  const { toast } = useToast()
  const statusKey = queryKeys.luxHostStatus(scopeTag)

  const [actionError, setActionError] = useState<string | null>(null)
  const [dialogOpen, setDialogOpen] = useState(false)
  const [dialogDefaultMode, setDialogDefaultMode] = useState<"shell" | "ssh">("shell")

  const statusQuery = useQuery({
    queryKey: statusKey,
    queryFn: fetchLuxHostStatus,
    staleTime: 30_000,
  })

  const refreshDependentQueries = () => {
    void queryClient.invalidateQueries({ queryKey: queryKeys.hotclonePlugin(scopeTag) })
    void queryClient.invalidateQueries({ queryKey: queryKeys.hotcloneSources(scopeTag), exact: false })
    void queryClient.invalidateQueries({ queryKey: queryKeys.hotcloneReady(scopeTag) })
    void queryClient.invalidateQueries({ queryKey: queryKeys.hotcloneAvailableRoot(scopeTag), exact: false })
  }

  const check = useMutation({
    mutationFn: () => postLuxHostAction({ action: "check" }),
    onSuccess: (res) => {
      setActionError(null)
      queryClient.setQueryData(statusKey, res.status)
    },
    onError: (err) => setActionError(err instanceof Error ? err.message : "Could not check lux-host."),
  })

  const sync = useMutation({
    mutationFn: () => postLuxHostAction({ action: "sync" }),
    onMutate: () => setActionError(null),
    onSuccess: (res) => {
      queryClient.setQueryData(statusKey, res.status)
      if (!res.ok) {
        setActionError(res.error || "lux-host sync failed.")
        return
      }
      toast({
        title: "lux-host synced",
        description: res.message || "lux-host is current on the Ludus host.",
      })
      refreshDependentQueries()
    },
    onError: (err) => setActionError(err instanceof Error ? err.message : "lux-host sync failed."),
  })

  const install = useMutation({
    mutationFn: (rootPassword: string) => postLuxHostAction({ action: "install", rootPassword }),
    onMutate: () => setActionError(null),
    onSuccess: (res) => {
      queryClient.setQueryData(statusKey, res.status)
      if (!res.ok) {
        setActionError(res.error || "lux-host install failed.")
        toast({
          variant: "destructive",
          title: "lux-host install failed",
          description: res.error || "Could not install lux-host.",
        })
        return
      }
      toast({
        title: "lux-host installed",
        description: res.message || "lux-host is installed on the Ludus host.",
      })
      refreshDependentQueries()
    },
    onError: (err) => {
      const msg = err instanceof Error ? err.message : "lux-host install failed."
      setActionError(msg)
      toast({ variant: "destructive", title: "lux-host install failed", description: msg })
    },
  })

  const status = statusQuery.data ?? null
  const badge = status ? luxHostBadge(status) : null
  const working = check.isPending || sync.isPending || install.isPending
  const directPrivileged = !!(status && status.sshOk && (status.isRoot || status.sudoAll))
  const keyInfo = status ? updateKeyLabel(status) : null

  const openNonRootDialog = (preferredMode: "shell" | "ssh") => {
    setDialogDefaultMode(preferredMode)
    setDialogOpen(true)
  }

  return (
    <div className="space-y-3 rounded-lg border border-border bg-muted/30 px-4 py-3">
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-sm font-medium font-mono">lux-host</span>
        {badge ? (
          <Badge variant="outline" className={statusBadge(badge.kind)}>
            {badge.label}
          </Badge>
        ) : null}
        {statusQuery.isLoading ? (
          <span className="flex items-center gap-1.5 text-xs text-muted-foreground">
            <Loader2 className="h-3 w-3 animate-spin" aria-hidden />
            Checking the Ludus host…
          </span>
        ) : null}
      </div>
      <p className="text-xs text-muted-foreground">
        Core host helper at <code className="text-primary">/usr/local/sbin/lux-host</code> for privileged Proxmox and Ludus operations over SSH. Root runs it directly; non-root accounts run it through <code className="text-primary">sudo -n</code>.
      </p>

      {statusQuery.isError && !status ? (
        <p className="text-sm text-destructive">
          {statusQuery.error instanceof Error ? statusQuery.error.message : "Could not check lux-host."}
        </p>
      ) : null}

      {status?.problem ? (
        <p className={cn("text-sm", statusText(!status.sshOk ? "error" : badge?.kind === "neutral" ? "neutral" : "warning"))}>
          {status.problem}
          {!status.sshOk ? (
            <>
              {" "}
              <Link href="/settings?tab=ssh" className="text-primary underline-offset-4 hover:underline">
                Open Settings → Auth
              </Link>
            </>
          ) : null}
        </p>
      ) : null}

      {status && status.sshConfigured ? (
        <dl className="grid grid-cols-[max-content_1fr] items-baseline gap-x-6 gap-y-1.5">
          <Field label="SSH account">
            <span className="font-mono text-xs">{status.sshUser}</span>{" "}
            <span className="text-xs text-muted-foreground">
              {status.isRoot
                ? "(root, direct)"
                : status.sshOk
                  ? status.sudoHelper
                    ? "(sudo -n)"
                    : "(sudo -n not configured)"
                  : "(saved)"}
            </span>
            {status.sshHost ? (
              <span className="text-xs text-muted-foreground">
                {" "}· <span className="font-mono">{status.sshHost}:{status.sshPort}</span>
              </span>
            ) : null}
          </Field>
          {status.sshOk ? (
            <>
              <Field label="Version">{versionSummary(status)}</Field>
              <Field label="Update key">
                <span className={cn("text-sm", statusText(keyInfo?.kind ?? "neutral"))}>
                  {keyInfo?.text}
                </span>
                {!status.updateKeyReady ? (
                  <p className="text-xs text-muted-foreground mt-0.5">
                    Needed for automatic non-root self-updates, custom <span className="font-mono">pve-hotclone</span> sources, and the SSH LUX-upgrade fallback.
                  </p>
                ) : null}
              </Field>
            </>
          ) : null}
        </dl>
      ) : null}

      <div className="flex flex-wrap items-center gap-2">
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={() => check.mutate()}
          disabled={working}
        >
          {check.isPending ? <Loader2 className="animate-spin" aria-hidden /> : <RefreshCw aria-hidden />}
          Check
        </Button>

        {status?.sshOk && directPrivileged ? (
          <Button
            type="button"
            size="sm"
            variant={!status.installed || !status.current || !status.updateKeyReady ? "default" : "outline"}
            onClick={() => sync.mutate()}
            disabled={working}
          >
            {sync.isPending ? <Loader2 className="animate-spin" aria-hidden /> : null}
            {!status.installed
              ? "Install"
              : !status.current
                ? "Sync"
                : !status.updateKeyReady
                  ? "Sync update key"
                  : "Reinstall"}
          </Button>
        ) : null}

        {status?.sshOk && !directPrivileged ? (
          <>
            {status.installed && !status.current && status.canSync ? (
              <Button
                type="button"
                size="sm"
                onClick={() => sync.mutate()}
                disabled={working}
              >
                {sync.isPending ? <Loader2 className="animate-spin" aria-hidden /> : null}
                Sync
              </Button>
            ) : null}
            <Button
              type="button"
              size="sm"
              variant={
                !status.installed || (!status.current && !status.canSync) || !status.updateKeyReady
                  ? "default"
                  : "outline"
              }
              onClick={() => openNonRootDialog(status.installed && !status.updateKeyReady ? "ssh" : "shell")}
              disabled={working}
            >
              {install.isPending ? <Loader2 className="animate-spin" aria-hidden /> : null}
              {!status.installed
                ? "Install"
                : status.current && !status.updateKeyReady
                  ? "Set up update key"
                  : "Reinstall"}
            </Button>
          </>
        ) : null}
      </div>

      {actionError ? <p className="text-sm text-destructive">{actionError}</p> : null}

      {status && !status.isRoot ? (
        <LuxHostInstallDialog
          open={dialogOpen}
          onOpenChange={setDialogOpen}
          sshUser={status.sshUser}
          installing={install.isPending}
          defaultMode={dialogDefaultMode}
          onInstallWithRootPassword={async (rootPassword) => {
            try {
              const res = await install.mutateAsync(rootPassword)
              return res.ok
            } catch {
              return false
            }
          }}
        />
      ) : null}
    </div>
  )
}
