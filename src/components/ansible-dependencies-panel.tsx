"use client"

import { useCallback, useEffect, useRef, useState } from "react"
import Link from "next/link"
import { useQueryClient } from "@tanstack/react-query"
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { queryKeys } from "@/lib/ui/query-keys"
import { useEffectiveScopeTag } from "@/lib/session/effective-scope-context"
import type { BlueprintRequirement } from "@/lib/blueprints/blueprint-dependencies"
import { tryToastLudusSlowHttpError } from "@/lib/ludus/ludus-timeout-ui"
import { useToast } from "@/hooks/use-toast"
import { AlertTriangle, BookOpen, Check, Download, Layers, Loader2, RefreshCw } from "lucide-react"

export interface DependencyCheckResult {
  required: BlueprintRequirement[]
  missing: BlueprintRequirement[]
  ready: boolean
  /** Optional: names missing for target account that are installed only on the signed-in admin's account. */
  adminOnlyNames?: string[]
  /** Optional: true when every required Packer template is built on the host. */
  templatesReady?: boolean
}

export interface DependencyInstallResult {
  failed: Array<{ name: string; error: string }>
}

/** Templates page focused on adding a missing template, or building one that is already added. */
export function templateGuideHref(req: BlueprintRequirement): string {
  const key = req.templateStatus === "unbuilt" ? "build" : "add"
  return `/templates?${key}=${encodeURIComponent(req.name)}`
}

export interface AnsibleDependenciesPanelProps {
  onCheck: () => Promise<DependencyCheckResult>
  onInstall: (missing: BlueprintRequirement[]) => Promise<DependencyInstallResult>
  onRefresh: () => Promise<DependencyCheckResult>
  onReadyChange?: (ready: boolean) => void
  /** Called when Packer template readiness changes (true when no required templates are missing/unbuilt). */
  onTemplatesReadyChange?: (templatesReady: boolean) => void
  compact?: boolean
  /** Text describing what references the dependencies (e.g. "blueprint" or "GOAD configuration"). */
  subjectLabel?: string
  /** Text describing what will fail without them (e.g. "applying the config" or "deploying"). */
  failureAction?: string
  /** Optional Ludus account name being checked (e.g. "hotclone") instead of the signed-in user. */
  targetAccountLabel?: string
  /** Extra content rendered after the missing list when dependencies are not all installed. */
  extraMissingInfo?: React.ReactNode
  /** When true, hide the ready state if no items are required. */
  hideReadyWhenEmpty?: boolean
}

export function AnsibleDependenciesPanel({
  onCheck,
  onInstall,
  onRefresh,
  onReadyChange,
  onTemplatesReadyChange,
  compact = false,
  subjectLabel = "blueprint",
  failureAction = "applying the config",
  targetAccountLabel,
  extraMissingInfo,
  hideReadyWhenEmpty = false,
}: AnsibleDependenciesPanelProps) {
  const { toast } = useToast()
  const queryClient = useQueryClient()
  const scopeTag = useEffectiveScopeTag()
  const [check, setCheck] = useState<DependencyCheckResult | null>(null)
  const [loading, setLoading] = useState(true)
  const [installing, setInstalling] = useState(false)
  const [installingKey, setInstallingKey] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const checkGeneration = useRef(0)
  const onCheckRef = useRef(onCheck)
  const onReadyRef = useRef(onReadyChange)
  const onTemplatesReadyRef = useRef(onTemplatesReadyChange)
  onReadyRef.current = onReadyChange
  onTemplatesReadyRef.current = onTemplatesReadyChange
  if (onCheckRef.current !== onCheck) {
    onCheckRef.current = onCheck
    checkGeneration.current += 1
  }

  const reportReadiness = (result: DependencyCheckResult | null) => {
    onReadyRef.current?.(Boolean(result?.ready))
    const templatesReady = result
      ? (result.templatesReady ?? !result.missing.some((m) => m.kind === "template"))
      : false
    onTemplatesReadyRef.current?.(templatesReady)
  }

  const runCheck = useCallback(async (): Promise<DependencyCheckResult | null> => {
    const generation = ++checkGeneration.current
    setLoading(true)
    setError(null)
    reportReadiness(null)
    try {
      const result = await onCheckRef.current()
      if (generation !== checkGeneration.current) return null
      setCheck(result)
      reportReadiness(result)
      return result
    } catch (err) {
      if (generation !== checkGeneration.current) return null
      const msg = err instanceof Error ? err.message : String(err)
      setError(msg)
      reportReadiness(null)
      return null
    } finally {
      if (generation === checkGeneration.current) setLoading(false)
    }
  }, [])

  useEffect(() => {
    void runCheck()
  }, [onCheck, runCheck])

  const installAnsible = async (ansibleMissing: BlueprintRequirement[]) => {
    if (!check || ansibleMissing.length === 0) return
    const generation = ++checkGeneration.current
    onReadyRef.current?.(false)
    setInstalling(true)
    try {
      const result = await onInstall(ansibleMissing)
      await queryClient.invalidateQueries({ queryKey: queryKeys.ansible(scopeTag) })

      let refreshed: DependencyCheckResult | null
      if (generation !== checkGeneration.current) {
        refreshed = await runCheck()
      } else {
        try {
          refreshed = await onRefresh()
        } catch (err) {
          if (generation === checkGeneration.current) throw err
          refreshed = null
        }
        if (generation !== checkGeneration.current) refreshed = await runCheck()
      }
      if (!refreshed) return
      if (generation === checkGeneration.current) {
        setCheck(refreshed)
        reportReadiness(refreshed)
      }

      if (refreshed.ready) {
        toast({
          title: "Dependencies installed",
          description: "All required Ansible roles and collections are present.",
        })
        return
      }

      const stillMissingTemplates = refreshed.missing.some((m) => m.kind === "template")

      if (result.failed.length > 0) {
        toast({
          variant: "destructive",
          title: "Some dependencies failed to install",
          description: result.failed.map((f) => `${f.name}: ${f.error}`).join("; "),
        })
        return
      }

      toast({
        variant: "destructive",
        title: stillMissingTemplates ? "Templates still missing" : "Dependencies still missing",
        description: stillMissingTemplates
          ? "Build required Packer templates on the Templates page before applying."
          : "Retry install or add items manually on the Ansible page.",
      })
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      const superseded = generation !== checkGeneration.current
      if (
        tryToastLudusSlowHttpError({
          toast,
          error: msg,
          slowTitle: "Slow response from Ludus",
          onSlow: () => {
            void runCheck()
          },
        })
      ) {
        return
      }
      toast({ variant: "destructive", title: "Install failed", description: msg })
      if (superseded) void runCheck()
    } finally {
      setInstalling(false)
      setInstallingKey(null)
    }
  }

  const handleInstall = () => {
    if (!check) return
    setInstallingKey(null)
    const ansibleMissing = check.missing.filter((m) => m.kind !== "template")
    void installAnsible(ansibleMissing)
  }

  const handleInstallOne = (req: BlueprintRequirement) => {
    setInstallingKey(`${req.kind}:${req.name}`)
    void installAnsible([req])
  }

  if (loading) {
    return (
      <div className="flex items-center gap-2 text-xs text-muted-foreground py-2">
        <Loader2 className="h-3.5 w-3.5 animate-spin" />
        Checking dependencies…
      </div>
    )
  }

  if (error) {
    return (
      <Alert variant="destructive" className="text-sm">
        <AlertTriangle className="h-4 w-4" />
        <AlertTitle>Could not verify dependencies</AlertTitle>
        <AlertDescription className="space-y-2">
          <p>{error}</p>
          <Button type="button" variant="outline" size="sm" className="gap-1.5" onClick={() => void runCheck()}>
            <RefreshCw className="h-3.5 w-3.5" />
            Retry
          </Button>
        </AlertDescription>
      </Alert>
    )
  }

  if (!check) return null

  const ansibleMissing = check.missing.filter((m) => m.kind !== "template")
  const hasAnsibleMissing = ansibleMissing.length > 0
  const adminOnlySet = new Set((check.adminOnlyNames ?? []).map((n) => n.toLowerCase()))

  if (check.ready) {
    if (hideReadyWhenEmpty && check.required.length === 0) return null
    return (
      <div className={`flex items-start gap-2 rounded-md border border-status-success/30 bg-status-success/5 ${compact ? "p-2" : "p-3"}`}>
        <Check className="h-4 w-4 text-status-success shrink-0 mt-0.5" />
        <div className="space-y-0.5">
          <p className="text-sm font-medium text-status-success">
            {targetAccountLabel ? `Dependencies ready for ${targetAccountLabel}` : "Dependencies ready"}
          </p>
          {!compact && check.required.length > 0 && (
            <p className="text-xs text-muted-foreground">
              {check.required.length} required item{check.required.length !== 1 ? "s" : ""} satisfied{" "}
              {targetAccountLabel ? `for ${targetAccountLabel}` : "on this Ludus account"}.
            </p>
          )}
        </div>
      </div>
    )
  }

  return (
    <Alert className="text-sm border-amber-500/40 bg-amber-500/5">
      <AlertTriangle className="h-4 w-4 text-amber-600" />
      <AlertTitle>
        {targetAccountLabel ? `Missing dependencies for ${targetAccountLabel}` : "Missing dependencies"}
      </AlertTitle>
      <AlertDescription className="space-y-3">
        <p>
          {targetAccountLabel
            ? `This ${subjectLabel} references roles, collections, or Packer templates that are not ready for the ${targetAccountLabel} service account.`
            : `This ${subjectLabel} references roles, collections, or Packer templates that are not ready on your Ludus server. Resolve them before ${failureAction} or deployment will fail.`}
        </p>
        {targetAccountLabel && adminOnlySet.size > 0 && (
          <p className="text-xs text-muted-foreground">
            {adminOnlySet.size} item{adminOnlySet.size !== 1 ? "s are" : " is"} installed on your account only (not
            globally or for <span className="font-mono">{targetAccountLabel}</span>). Install them below, or start the
            source build to install them automatically.
          </p>
        )}
        <ul className="space-y-1.5">
          {check.missing.map((req) => {
            const rowKey = `${req.kind}:${req.name}`
            const rowBusy = installing && (installingKey == null || installingKey === rowKey)
            const isAdminOnly = req.kind !== "template" && adminOnlySet.has(req.name.toLowerCase())
            return (
              <li key={rowKey} className="flex flex-wrap items-center gap-2 text-xs">
                <Badge variant="outline" className="font-mono shrink-0">
                  {req.kind}
                </Badge>
                <span className="font-mono break-all">{req.name}</span>
                {req.version && <span className="text-muted-foreground shrink-0">{req.version}</span>}
                {isAdminOnly && (
                  <span className="text-muted-foreground shrink-0">your account only</span>
                )}
                {req.kind === "template" && req.templateStatus && (
                  <span className="text-muted-foreground shrink-0">
                    {req.templateStatus === "unbuilt" ? "added, not built" : "not on this host"}
                  </span>
                )}
                {(req.kind === "role" || req.kind === "collection") && (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="ml-auto h-7 gap-1 px-2 text-[11px]"
                    disabled={installing}
                    onClick={() => handleInstallOne(req)}
                  >
                    {rowBusy ? <Loader2 className="h-3 w-3 animate-spin" /> : <Download className="h-3 w-3" />}
                    Install
                  </Button>
                )}
                {req.kind === "template" && (
                  <Button type="button" size="sm" variant="outline" className="ml-auto h-7 gap-1 px-2 text-[11px]" asChild>
                    <Link href={templateGuideHref(req)}>
                      <Layers className="h-3 w-3" />
                      {req.templateStatus === "unbuilt" ? "Build template" : "Add and install"}
                    </Link>
                  </Button>
                )}
              </li>
            )
          })}
        </ul>
        <div className="flex flex-wrap gap-2">
          {ansibleMissing.length > 1 && (
            <Button
              type="button"
              size="sm"
              className="gap-1.5"
              disabled={installing}
              onClick={() => void handleInstall()}
            >
              {installing && installingKey == null ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Download className="h-3.5 w-3.5" />
              )}
              Install all roles and collections
            </Button>
          )}
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="gap-1.5"
            disabled={installing}
            onClick={() => void runCheck()}
          >
            <RefreshCw className="h-3.5 w-3.5" />
            Re-check
          </Button>
          {hasAnsibleMissing && (
            <Button type="button" variant="ghost" size="sm" className="gap-1.5" asChild>
              <Link href="/ansible">
                <BookOpen className="h-3.5 w-3.5" />
                Ansible page
              </Link>
            </Button>
          )}
        </div>
        {extraMissingInfo}
      </AlertDescription>
    </Alert>
  )
}
