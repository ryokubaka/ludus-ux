"use client"

import { useEffect, useState, type ReactNode } from "react"
import Link from "next/link"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { ChevronDown, ChevronRight, Loader2, RefreshCw } from "lucide-react"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { ConfirmBar } from "@/components/ui/confirm-bar"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { LogViewerCompound } from "@/components/range/log-viewer"
import { LuxHostSection } from "@/components/settings/lux-host-section"
import { useConfirm } from "@/hooks/use-confirm"
import { getPluginStatus, runPluginAction } from "@/lib/hotclone/client"
import { isPluginStorageWarning, storageListNote, storageProblemReplacesWarnings } from "@/lib/hotclone/host-parse"
import { normalizePluginRepo, pluginUpdateOffer } from "@/lib/hotclone/plugin-update"
import { HOTCLONE_TAGS_UNAVAILABLE, isHotcloneTagAllowed } from "@/lib/hotclone/plugin-tags"
import { HOTCLONE_DEFAULT_REPO, HOTCLONE_MIN_LUX_HOST_VERSION } from "@/lib/hotclone/constants"
import type { HotclonePluginStatus, HotcloneRelease } from "@/lib/hotclone/types"
import { cn } from "@/lib/core/utils"
import { splitLogText } from "@/lib/logs/strip-ansi"
import { useEffectiveScopeTag } from "@/lib/session/effective-scope-context"
import { queryKeys } from "@/lib/ui/query-keys"
import { statusBadge, statusSurface, statusText, type StatusKind } from "@/lib/ui/status-colors"

const HOST_RESTART_WARNING =
  "This restarts pvedaemon and pveproxy on the Ludus host. The Proxmox API is unavailable for a few seconds. Do not run it during a deploy."

const COMMIT_RE = /^[0-9a-f]{40}$/i

function pluginBadge(status: HotclonePluginStatus): { kind: StatusKind; label: string } {
  if (!status.installed) return { kind: "neutral", label: "Not installed" }
  if (status.needsRepair) return { kind: "warning", label: "Needs repair" }
  if (status.ready) return { kind: "success", label: "Ready" }
  return { kind: "error", label: "Not compatible" }
}

export function luxHostOutdated(status: HotclonePluginStatus): boolean {
  return status.luxHostVersion === null || status.luxHostVersion < HOTCLONE_MIN_LUX_HOST_VERSION
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : "The request failed."
}

interface SourceForm {
  repo: string
  tag: string
  commit: string
}

const DEFAULT_SOURCE: SourceForm = {
  repo: HOTCLONE_DEFAULT_REPO,
  tag: "",
  commit: "",
}

function isDefaultRepo(repo: string): boolean {
  return normalizePluginRepo(repo) === normalizePluginRepo(HOTCLONE_DEFAULT_REPO)
}

function sourceErrors(form: SourceForm): Partial<Record<keyof SourceForm, string>> {
  if (isDefaultRepo(form.repo)) return {}
  const errors: Partial<Record<keyof SourceForm, string>> = {}
  if (!/^https:\/\/\S+$/.test(form.repo.trim())) errors.repo = "Enter an https:// repository URL."
  if (!isHotcloneTagAllowed(form.tag.trim())) errors.tag = "Use a 0.2.x tag, such as v0.2.0."
  if (!COMMIT_RE.test(form.commit.trim())) errors.commit = "Look up the tag to fill the commit."
  return errors
}

function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <>
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className="min-w-0 break-words text-sm">{children}</dd>
    </>
  )
}

function StorageWarnings({ warnings, problem }: { warnings: string[]; problem: string | null }) {
  const shown = storageProblemReplacesWarnings(problem) ? warnings.filter((w) => !isPluginStorageWarning(w)) : warnings
  if (shown.length === 0) return null
  return (
    <div className={cn("space-y-1 rounded-md border px-3 py-2 text-sm", statusSurface("warning"), "text-foreground")}>
      {shown.map((warning, i) => (
        <p key={i}>{warning}</p>
      ))}
    </div>
  )
}

/** Settings → Host Tools (spec §6.2). Saves nothing through the Settings form. */
export function HostToolsCard() {
  const scopeTag = useEffectiveScopeTag()
  const queryClient = useQueryClient()
  const statusKey = queryKeys.hotclonePlugin(scopeTag)
  const { pendingAction, confirm, cancelConfirm, commitConfirm } = useConfirm()

  const [log, setLog] = useState<string | null>(null)
  const [actionError, setActionError] = useState<string | null>(null)
  const [sourceOpen, setSourceOpen] = useState(false)
  const [source, setSource] = useState<SourceForm>(DEFAULT_SOURCE)

  const statusQuery = useQuery({
    queryKey: statusKey,
    queryFn: () => getPluginStatus(),
    staleTime: 30_000,
  })

  const check = useMutation({
    mutationFn: () => getPluginStatus(true),
    onSuccess: (status) => {
      setActionError(null)
      queryClient.setQueryData(statusKey, status)
    },
    onError: (err) => setActionError(errorMessage(err)),
  })

  const action = useMutation({
    mutationFn: (kind: "install" | "update" | "repair" | "uninstall") => {
      const custom = kind === "install" && !isDefaultRepo(source.repo)
      if (custom) {
        return runPluginAction({
          action: "install",
          source: {
            repo: source.repo.trim().replace(/\/+$/, "").replace(/\.git$/, ""),
            tag: source.tag.trim(),
            commit: source.commit.trim().toLowerCase(),
          },
        })
      }
      if (kind === "install" || kind === "update") {
        const shown: HotcloneRelease | null = statusQuery.data?.release ?? null
        if (!shown) throw new Error(HOTCLONE_TAGS_UNAVAILABLE)
        return runPluginAction({ action: kind, expect: { tag: shown.tag, commit: shown.commit } })
      }
      return runPluginAction({ action: kind })
    },
    onMutate: () => {
      setActionError(null)
      setLog(null)
    },
    onSuccess: (res) => {
      queryClient.setQueryData(statusKey, res.status)
      setLog(res.log)
      if (!res.ok) setActionError("The host reported a problem. Read the log below.")
      void queryClient.invalidateQueries({ queryKey: queryKeys.hotcloneSources(scopeTag), exact: false })
      void queryClient.invalidateQueries({ queryKey: queryKeys.hotcloneReady(scopeTag) })
      void queryClient.invalidateQueries({ queryKey: queryKeys.hotcloneAvailableRoot(scopeTag), exact: false })
    },
    onError: (err) => setActionError(errorMessage(err)),
  })

  const status = statusQuery.data ?? null
  const release = status?.release ?? null

  const lookup = useMutation({
    mutationFn: () =>
      runPluginAction({
        action: "resolve",
        source: { repo: source.repo.trim(), tag: source.tag.trim(), commit: "" },
      }),
    onMutate: () => setActionError(null),
    onSuccess: (res) => {
      if (!res.release) {
        setActionError(HOTCLONE_TAGS_UNAVAILABLE)
        return
      }
      setSource((current) => ({ ...current, tag: res.release?.tag ?? current.tag, commit: res.release?.commit ?? "" }))
    },
    onError: (err) => setActionError(errorMessage(err)),
  })

  const working = check.isPending || action.isPending || lookup.isPending
  const errors = sourceErrors(source)
  const sourceValid = Object.keys(errors).length === 0
  const hostBusy = !!status?.busy
  const updateOffer = status ? pluginUpdateOffer(status, release) : null

  useEffect(() => {
    if (!release) return
    setSource((current) =>
      isDefaultRepo(current.repo) ? { repo: HOTCLONE_DEFAULT_REPO, tag: release.tag, commit: release.commit } : current,
    )
  }, [release])

  const runConfirmed = (kind: "install" | "update" | "repair" | "uninstall", label: string) => {
    confirm(`${label}: ${HOST_RESTART_WARNING}`, () => action.mutate(kind))
  }

  const badge = status ? pluginBadge(status) : null

  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">Host Tools</CardTitle>
        <CardDescription>
          Tools LUX installs and maintains on the Proxmox / Ludus host over SSH.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <LuxHostSection />

        <div className="space-y-3 rounded-lg border border-border bg-muted/30 px-4 py-3">
          <div className="flex flex-wrap items-center gap-2">
            <a
              href={HOTCLONE_DEFAULT_REPO}
              target="_blank"
              rel="noopener noreferrer"
              className="text-sm font-medium text-primary underline-offset-4 hover:underline"
            >
              pve-hotclone
            </a>
            {badge ? (
              <Badge variant="outline" className={statusBadge(badge.kind)}>
                {badge.label}
              </Badge>
            ) : null}
            {updateOffer ? (
              <Badge variant="outline" className={statusBadge("warning")}>
                Update available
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
            Required for Hot Clones. Live-clones a running Blueprint or GOAD range on Proxmox in about a minute instead of building VMs from scratch.
          </p>

          {statusQuery.isError && !status ? (
            <p className="text-sm text-destructive">{errorMessage(statusQuery.error)}</p>
          ) : null}

          {status?.releaseError && !release ? (
            <p className={cn("text-sm", statusText("warning"))}>{status.releaseError}</p>
          ) : null}

          {release ? (
            <p className="text-sm text-muted-foreground">
              Latest compatible release {release.tag}{" "}
              <span className="font-mono text-xs">({release.commit.slice(0, 12)})</span>
            </p>
          ) : null}

          {updateOffer ? (
            <p className={cn("text-sm", statusText("warning"))}>
              Installed{" "}
              {updateOffer.installedVersion ?? "an older build"}
              {status?.source.commit ? ` (${status.source.commit.slice(0, 8)})` : ""}. The repository&apos;s{" "}
              {updateOffer.targetTag} is {updateOffer.targetCommit.slice(0, 8)}. Update replaces the plugin on the host.
            </p>
          ) : null}

          {status && !status.ready && status.problem ? (
            <p className={cn("text-sm", statusText(badge?.kind === "neutral" ? "neutral" : "warning"))}>
              {status.problem}
              {luxHostOutdated(status) ? (
                <>
                  {" "}
                  Sync or reinstall <span className="font-mono">lux-host</span> above, or check SSH credentials in{" "}
                  <Link href="/settings?tab=ssh" className="text-primary underline-offset-4 hover:underline">
                    Settings → Auth
                  </Link>
                  .
                </>
              ) : null}
            </p>
          ) : null}

          {status ? (
            <dl className="grid grid-cols-[max-content_1fr] items-baseline gap-x-6 gap-y-1.5">
              <Field label="Version">{status.version ?? "—"}</Field>
              <Field label="Available">
                {release ? (
                  <span className="font-mono text-xs">
                    {release.tag} ({release.commit.slice(0, 12)})
                  </span>
                ) : (
                  "—"
                )}
              </Field>
              <Field label="Source">
                {status.source.repo ? (
                  <span className="font-mono text-xs">
                    {status.source.repo}
                    {status.source.tag ? ` @ ${status.source.tag}` : ""}
                    {status.source.commit ? ` (${status.source.commit.slice(0, 12)})` : ""}
                  </span>
                ) : (
                  "—"
                )}
              </Field>
              <Field label="Proxmox">{status.host?.proxmoxVersion || "—"}</Field>
              <Field label="QEMU">{status.host?.qemuVersion || "—"}</Field>
              <Field label="Instant clone">
                {status.host ? (status.host.instantAvailable ? "Available" : "Unavailable") : "—"}
              </Field>
              <Field label="Storage">
                {status.host && status.host.storage.length > 0 ? (
                  <ul className="space-y-0.5">
                    {status.host.storage.map((s) => (
                      <li key={s.name}>
                        <span className="font-mono text-xs">{s.name}</span>{" "}
                        <span className="text-xs text-muted-foreground">{storageListNote(s)}</span>
                      </li>
                    ))}
                  </ul>
                ) : (
                  "—"
                )}
              </Field>
            </dl>
          ) : null}

          {status?.host?.warnings.length ? (
            <StorageWarnings warnings={status.host.warnings} problem={status.problem} />
          ) : null}

          {hostBusy ? (
            <p className="text-xs text-muted-foreground">
              A Hot Clone job is running. Install, Update, Repair, and Uninstall wait until it ends.
            </p>
          ) : null}

          <div className="flex flex-wrap items-center gap-2">
            <Button type="button" variant="outline" size="sm" onClick={() => check.mutate()} disabled={working}>
              {check.isPending ? <Loader2 className="animate-spin" aria-hidden /> : <RefreshCw aria-hidden />}
              Check
            </Button>
            {updateOffer ? (
              <Button
                type="button"
                size="sm"
                onClick={() =>
                  runConfirmed(
                    "update",
                    `Update pve-hotclone to ${updateOffer.targetTag} (${updateOffer.targetCommit.slice(0, 12)})`,
                  )
                }
                disabled={working || hostBusy}
              >
                {action.isPending && action.variables === "update" ? <Loader2 className="animate-spin" aria-hidden /> : null}
                Update to {updateOffer.targetTag}
              </Button>
            ) : null}
            {status && !status.installed ? (
              <Button
                type="button"
                size="sm"
                onClick={() =>
                  runConfirmed(
                    "install",
                    isDefaultRepo(source.repo) && release
                      ? `Install pve-hotclone ${release.tag} (${release.commit.slice(0, 12)})`
                      : `Install pve-hotclone ${source.tag.trim()}`,
                  )
                }
                disabled={working || hostBusy || !sourceValid || (isDefaultRepo(source.repo) ? !release : false)}
              >
                {action.isPending && action.variables === "install" ? <Loader2 className="animate-spin" aria-hidden /> : null}
                Install
              </Button>
            ) : null}
            {status?.installed ? (
              <Button
                type="button"
                size="sm"
                variant={status.needsRepair ? "default" : "outline"}
                onClick={() => runConfirmed("repair", "Repair pve-hotclone")}
                disabled={working || hostBusy}
              >
                {action.isPending && action.variables === "repair" ? <Loader2 className="animate-spin" aria-hidden /> : null}
                Repair
              </Button>
            ) : null}
            {status?.installed ? (
              <Button
                type="button"
                size="sm"
                variant="destructive"
                onClick={() => runConfirmed("uninstall", "Uninstall pve-hotclone")}
                disabled={working || hostBusy}
              >
                {action.isPending && action.variables === "uninstall" ? <Loader2 className="animate-spin" aria-hidden /> : null}
                Uninstall
              </Button>
            ) : null}
          </div>

          <ConfirmBar pending={pendingAction} onConfirm={commitConfirm} onCancel={cancelConfirm} />

          {actionError ? <p className="text-sm text-destructive">{actionError}</p> : null}

          <div>
            <button
              type="button"
              className="flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground"
              onClick={() => setSourceOpen((v) => !v)}
              aria-expanded={sourceOpen}
            >
              {sourceOpen ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
              Plugin source
            </button>
            {sourceOpen ? (
              <div className="mt-3 space-y-3">
                <div className="space-y-1.5">
                  <Label htmlFor="hotclone-source-repo">Repository URL</Label>
                  <Input
                    id="hotclone-source-repo"
                    value={source.repo}
                    onChange={(e) => setSource((s) => ({ ...s, repo: e.target.value }))}
                    className="font-mono text-xs"
                    autoComplete="off"
                    spellCheck={false}
                  />
                  {errors.repo ? <p className="text-sm text-destructive">{errors.repo}</p> : null}
                </div>
                <div className="grid gap-3 sm:grid-cols-[10rem_1fr]">
                  <div className="space-y-1.5">
                    <Label htmlFor="hotclone-source-tag">Tag</Label>
                    <Input
                      id="hotclone-source-tag"
                      value={source.tag}
                      onChange={(e) => setSource((s) => ({ ...s, tag: e.target.value, commit: isDefaultRepo(s.repo) ? s.commit : "" }))}
                      readOnly={isDefaultRepo(source.repo)}
                      className="font-mono text-xs"
                      autoComplete="off"
                      spellCheck={false}
                    />
                    {errors.tag ? <p className="text-sm text-destructive">{errors.tag}</p> : null}
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor="hotclone-source-commit">Commit</Label>
                    <Input
                      id="hotclone-source-commit"
                      value={source.commit}
                      readOnly
                      className="font-mono text-xs"
                      autoComplete="off"
                      spellCheck={false}
                    />
                    {errors.commit ? <p className="text-sm text-destructive">{errors.commit}</p> : null}
                  </div>
                </div>
                <p className="text-xs text-muted-foreground">
                  The host resolves the tag and shows its commit. A repository other than the default needs the lux-host update key. Sync or reinstall lux-host in the section above.
                </p>
                {!isDefaultRepo(source.repo) ? (
                  <div className="flex flex-wrap gap-2">
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      onClick={() => lookup.mutate()}
                      disabled={working || !isHotcloneTagAllowed(source.tag.trim()) || !/^https:\/\/\S+$/.test(source.repo.trim())}
                    >
                      {lookup.isPending ? <Loader2 className="animate-spin" aria-hidden /> : null}
                      Look up tag
                    </Button>
                    <Button type="button" variant="ghost" size="sm" onClick={() => setSource(release ? { repo: HOTCLONE_DEFAULT_REPO, tag: release.tag, commit: release.commit } : DEFAULT_SOURCE)}>
                      Use the default source
                    </Button>
                  </div>
                ) : null}
              </div>
            ) : null}
          </div>

          {log !== null ? (
            <LogViewerCompound.Root
              lines={splitLogText(log)}
              autoScroll={false}
              maxHeight="240px"
              downloadFilename="hotclone-plugin"
            >
              <LogViewerCompound.Toolbar />
              <LogViewerCompound.Body />
            </LogViewerCompound.Root>
          ) : null}
        </div>
      </CardContent>
    </Card>
  )
}
