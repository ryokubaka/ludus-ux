"use client"

import { useState, useEffect, useMemo, useRef, useCallback } from "react"
import { useQuery } from "@tanstack/react-query"
import { useRouter } from "next/navigation"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import { Button } from "@/components/ui/button"
import { Badge } from "@/components/ui/badge"
import { Checkbox } from "@/components/ui/checkbox"
import { Alert, AlertDescription } from "@/components/ui/alert"
import { GoadTerminal, useGoadStream } from "@/components/goad/goad-terminal"
import {
  Terminal,
  ChevronRight,
  ChevronLeft,
  Play,
  Puzzle,
  Check,
  Loader2,
  AlertTriangle,
  ArrowLeft,
  RefreshCw,
  Info,
  StopCircle,
  Server,
  PackageCheck,
  PackageX,
  CircleAlert,
  Shield,
  FileCode2,
  RotateCcw,
  BookOpen,
} from "lucide-react"
import Link from "next/link"
import type { GoadLabDef, GoadExtensionDef, GoadCatalog, GoadInstance, TemplateObject } from "@/lib/core/types"
import { Tooltip, TooltipTrigger, TooltipContent, TooltipProvider } from "@/components/ui/tooltip"
import { Separator } from "@/components/ui/separator"
import { cn } from "@/lib/core/utils"
import { ludusApi, getImpersonationHeaders, pruneKnownHosts } from "@/lib/ui/api"
import { newRangeUid as createRangeUid } from "@/lib/range/range-uid"
import { hotcloneSourceRangeId, sourceRangeTypeLabel } from "@/lib/hotclone/source-range-id"
import { useToast } from "@/hooks/use-toast"
import { ToastAction } from "@/components/ui/toast"
import { HotcloneDeployOption, useHotcloneAvailability } from "@/components/hotclone/hotclone-deploy-option"
import { HotcloneDeployProgress, describeDeployTarget } from "@/components/hotclone/hotclone-deploy-dialog"
import { HotcloneReadyBadge, useHotcloneReadyCatalog } from "@/components/hotclone/hotclone-ready-catalog"
import { describeReadyExtensionSets, findReadyGoadSourcesForLab, matchBestGoadHotclone } from "@/lib/hotclone/ready-match"
import { statusBadge, statusSurface } from "@/lib/ui/status-colors"
import { useCanManageHotClones } from "@/components/hotclone/create-hot-clone-button"
import { ExistingRangePicker } from "@/components/hotclone/existing-range-picker"
import { createSource } from "@/lib/hotclone/client"
import { deployRequestForBuilder, deployRequestForGoadWizard } from "@/lib/hotclone/deploy-request"
import type { HotcloneAvailabilityQuery, HotcloneDeployRequest, HotcloneJob } from "@/lib/hotclone/types"
import { fetchDeployElapsedAnchorMs } from "@/lib/range/range-deploy-elapsed-anchor"
import { goadChainDebug } from "@/lib/goad/goad-chain-debug"
import { useDeployLogContext } from "@/lib/logs/deploy-log-context"
import { useRange } from "@/lib/range/range-context"
import { impersonateHotcloneOperator, useImpersonation } from "@/lib/session/impersonation-context"
import { fetchSharedSession } from "@/lib/session/session-fetch"
import { useShellSession } from "@/components/providers/shell-session-provider"
import { NetworkRulesEditor } from "@/components/range/network-rules-editor"
import { type NetworkRule, injectNetworkRules, extractNetworkSection, extractNetworkRules, extractVlansFromConfig } from "@/lib/range/network-rules"
import { filterLudusDeployTags } from "@/lib/ludus/ludus-deploy-tags"
import {
  ensureUserDefinedRolesTag,
  resolveDeployOnlyRoles,
} from "@/lib/ludus/ludus-deploy-only-roles"
import { DeployAdvancedOptionsPanel } from "@/components/range/deploy-advanced-options-panel"
import { clearRangeVmsAndWait } from "@/lib/range/wait-range-vms-cleared"
import { tryToastLudusSlowHttpError } from "@/lib/ludus/ludus-timeout-ui"
import { YamlEditor } from "@/components/range/yaml-editor"
import { GoadAnsibleDependenciesPanel } from "@/components/goad/goad-ansible-dependencies-panel"
import {
  combineWizardNetworkRules,
  mergeGoadPreviewWithNetworkRules,
  validateGoadConfigYaml,
} from "@/lib/goad/goad-preview-config"
import { stripRangeIdHostnames } from "@/lib/range/hostname-range-id"
import { RangeIdYamlHostnameNote } from "@/components/range/range-id-hostname-note"
import { buildGoadWizardInstallArgs, extractGoadInstanceIdFromOutput } from "@/lib/goad/goad-wizard-args"
import {
  extensionAnsibleDepsReady,
  extensionMissingAnsibleRoles,
  parseAnsibleInstalledSets,
} from "@/lib/goad/goad-dependency-service"
import {
  type ResolveRouterTemplateOptions,
  isRouterTemplateReadyForDeploy,
  requiredRouterTemplateName,
  withRouterTemplateRequired,
} from "@/lib/ludus/ludus-router-template"
import { queryKeys } from "@/lib/ui/query-keys"
import {
  claimGoadBuilderDeploy,
  readGoadBuilderDeploy,
  type GoadBuilderDeployHandoff,
} from "@/lib/goad/goad-builder-deploy"
import { STALE } from "@/lib/ui/query-client"
import { useEffectiveScopeTag } from "@/lib/session/effective-scope-context"
import { useScopeGeneration } from "@/hooks/use-scope-generation"

// ── Template readiness helpers ────────────────────────────────────────────────

/** Returns { present, missing } template lists for a given set of required names */
function checkTemplates(
  required: string[],
  builtNames: Set<string>,
  allNames: Set<string>,
  routerOpts?: Pick<ResolveRouterTemplateOptions, "ludusVersion" | "configYaml">,
) {
  const req = withRouterTemplateRequired(required, {
    ludusVersion: routerOpts?.ludusVersion,
    configYaml: routerOpts?.configYaml,
    registeredTemplates: allNames,
  })
  const present: string[] = []
  const missingUnbuilt: string[] = [] // installed but not yet built
  const missingAbsent: string[] = []  // not installed at all
  for (const t of req) {
    if (builtNames.has(t)) present.push(t)
    else if (allNames.has(t)) missingUnbuilt.push(t)
    else missingAbsent.push(t)
  }
  return { present, missingUnbuilt, missingAbsent, ready: missingUnbuilt.length === 0 && missingAbsent.length === 0 }
}

/** Inline template chip list for a lab card or extension row */
function TemplateChips({
  required,
  builtNames,
  allNames,
  routerOpts,
}: {
  required: string[]
  builtNames: Set<string>
  allNames: Set<string>
  routerOpts?: Pick<ResolveRouterTemplateOptions, "ludusVersion" | "configYaml">
}) {
  const req = withRouterTemplateRequired(required, {
    ludusVersion: routerOpts?.ludusVersion,
    configYaml: routerOpts?.configYaml,
    registeredTemplates: allNames,
  })
  if (req.length === 0) return null
  return (
    <TooltipProvider delayDuration={200}>
      <div className="flex flex-wrap gap-1 mt-1.5">
        {req.map((t) => {
          const built = builtNames.has(t)
          const installed = allNames.has(t)

          const chip = (
            <span
              className={cn(
                "inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] font-mono border",
                built
                  ? "bg-status-success/10 border-status-success/30 text-status-success"
                  : installed
                  ? "bg-yellow-500/10 border-yellow-500/30 text-status-warning"
                  : "bg-status-error/10 border-status-error/30 text-status-error"
              )}
            >
              {built
                ? <Check className="h-2.5 w-2.5 flex-shrink-0" />
                : installed
                ? <CircleAlert className="h-2.5 w-2.5 flex-shrink-0" />
                : <PackageX className="h-2.5 w-2.5 flex-shrink-0" />}
              {t}
            </span>
          )

          if (built) {
            return (
              <Tooltip key={t}>
                <TooltipTrigger asChild>{chip}</TooltipTrigger>
                <TooltipContent
                  side="top"
                  className="border-status-success/30 bg-green-950/90 text-green-300 text-xs px-2.5 py-1.5"
                >
                  <div className="flex items-center gap-1.5">
                    <Check className="h-3 w-3 text-status-success flex-shrink-0" />
                    <span><span className="font-mono font-semibold">{t}</span> — installed &amp; built</span>
                  </div>
                </TooltipContent>
              </Tooltip>
            )
          }

          return (
            <span
              key={t}
              title={installed ? "Installed but not yet built — go to Templates to build" : "Not installed — go to Templates to add"}
            >
              {chip}
            </span>
          )
        })}
      </div>
    </TooltipProvider>
  )
}

const STEPS = ["Select Lab Type", "Select Extensions", "Select Range", "Network Rules", "Review & Deploy"]

/** True when GOAD instance.json extensions match wizard selection (order-insensitive). */
function extensionSetsEqual(instanceExtensions: string[] | undefined, wizard: string[]): boolean {
  if (!instanceExtensions || instanceExtensions.length !== wizard.length) return false
  const a = [...instanceExtensions].sort()
  const b = [...wizard].sort()
  return a.every((v, i) => v === b[i])
}

interface NewGoadInstancePageProps {
  embedded?: boolean
  onBack?: () => void
}

/**
 * A new identity starts a new wizard. The exception is a Hot Clone source
 * install, which switches this session to hotclone itself and then continues.
 */
export function NewGoadInstancePageClient(props: NewGoadInstancePageProps = {}) {
  const switchingToHotcloneRef = useRef(false)
  const { id } = useScopeGeneration((tag) => switchingToHotcloneRef.current && tag.toLowerCase().endsWith("|hotclone"))
  return <NewGoadInstancePage key={id} {...props} switchingToHotcloneRef={switchingToHotcloneRef} />
}

function NewGoadInstancePage({
  embedded = false,
  onBack,
  switchingToHotcloneRef,
}: NewGoadInstancePageProps & { switchingToHotcloneRef: { current: boolean } }) {
  const router = useRouter()
  const { toast } = useToast()
  const scopeTag = useEffectiveScopeTag()
  const { data: ludusVersion = "" } = useQuery({
    queryKey: queryKeys.version(scopeTag),
    queryFn: async () => {
      const result = await ludusApi.getVersion()
      return result.data ?? null
    },
    select: (data) => (data ? data.result || data.version || "" : ""),
    staleTime: STALE.long,
  })
  const { ranges: accessibleRanges, selectRange, refreshRanges, selectedRangeId } = useRange()
  const [autoDeploy, setAutoDeploy] = useState<GoadBuilderDeployHandoff | null>(null)
  const [templatesLoaded, setTemplatesLoaded] = useState(false)
  const [ansibleChecked, setAnsibleChecked] = useState(false)
  const autoStartedRef = useRef(false)
  const handleDeployRef = useRef<() => Promise<void>>(async () => {})
  const ansiblePhaseRef = useRef<"idle" | "running" | "done">("idle")
  const { impersonation, impersonationHeaders } = useImpersonation()
  const shell = useShellSession()
  const [step, setStep] = useState(0)
  const [selectedLab, setSelectedLab] = useState<string | null>(null)
  const [selectedExtensions, setSelectedExtensions] = useState<Set<string>>(new Set())
  const [deployed, setDeployed] = useState(false)
  const [creatingRange, setCreatingRange] = useState(false)
  const [dedicatedRangeId, setDedicatedRangeId] = useState<string | null>(null)
  const [currentUsername, setCurrentUsername] = useState<string>("")

  // Step 3: Network Rules. Extension and existing-range rules are filled in
  // when this step loads; rules the user adds stay in the same list.
  const [networkRules, setNetworkRules] = useState<NetworkRule[]>([])
  const [networkRulesLoading, setNetworkRulesLoading] = useState(false)
  const [wizardVlans, setWizardVlans] = useState<number[]>([])
  const networkRulesRef = useRef(networkRules)
  networkRulesRef.current = networkRules
  const builderRulesRef = useRef<NetworkRule[] | null>(null)
  const builderReplacesConfigRef = useRef(false)
  const importedKeyRef = useRef("")
  const importedNamesRef = useRef<Set<string>>(new Set())
  const previewYamlRef = useRef("")
  const existingYamlRef = useRef<string | null>(null)

  // Optional Ludus deploy tags — set from Review & Deploy (advanced panel); forwarded to `ludus range deploy --tags`
  const [selectedLudusDeployTags, setSelectedLudusDeployTags] = useState<string[]>([])
  const [showLudusDeployTagsPanel, setShowLudusDeployTagsPanel] = useState(false)
  const [selectedLudusOnlyRoles, setSelectedLudusOnlyRoles] = useState<string[]>([])
  const [customLudusOnlyRolesPattern, setCustomLudusOnlyRolesPattern] = useState("")

  // Step 5: generated / review Ludus config YAML
  const [reviewConfigYaml, setReviewConfigYaml] = useState("")
  const [generatedConfigYaml, setGeneratedConfigYaml] = useState("")
  const [configPreviewLoading, setConfigPreviewLoading] = useState(false)
  const [configPreviewError, setConfigPreviewError] = useState<string | null>(null)
  const [previewSettled, setPreviewSettled] = useState(false)
  const [ansibleDepsReady, setAnsibleDepsReady] = useState(true)
  const configYamlDirtyRef = useRef(false)
  const configYamlDirty = reviewConfigYaml !== generatedConfigYaml
  configYamlDirtyRef.current = configYamlDirty
  const yamlValidation = useMemo(() => validateGoadConfigYaml(reviewConfigYaml), [reviewConfigYaml])
  const reviewRuleCount = useMemo(
    () => extractNetworkRules(reviewConfigYaml).length,
    [reviewConfigYaml],
  )

  // Installed Ansible roles/collections (extension step gate + review deps)
  const [ansibleInstalled, setAnsibleInstalled] = useState<ReturnType<
    typeof parseAnsibleInstalledSets
  > | null>(null)
  const [ansibleInstalledLoading, setAnsibleInstalledLoading] = useState(false)

  // Range selection (step 2)
  const [rangeMode, setRangeMode] = useState<"new" | "existing">("new")
  const [selectedExistingRange, setSelectedExistingRange] = useState<string>("")
  // Range Builder links here with ?rangeId= so the lab deploys into that range.
  const [presetRangeId, setPresetRangeId] = useState("")
  const presetAppliedRef = useRef(false)

  // Stable UID shared between the auto-generated range name and GOAD instance ID.
  // Using the same UID means the range suffix visually matches the instance name suffix,
  // making it easy to see which range belongs to which instance.
  // 6 chars gives ~2 billion combinations — low collision risk per user.
  const [newRangeUid] = useState(createRangeUid)
  // True while we are deleting existing VMs before a GOAD install into an existing range
  const [clearingRange, setClearingRange] = useState(false)
  // Existing GOAD instance that lives in the currently-selected existing range (if any)
  const [existingInstanceInSelectedRange, setExistingInstanceInSelectedRange] = useState<string | null>(null)

  // Hot Clone. `?hotclone=source` turns this deploy into a source (admin only). Otherwise the
  // review step may offer to clone a published source instead of running the install.
  const [hotcloneSourceMode, setHotcloneSourceMode] = useState<{ replacesSourceId: string | null } | null>(null)
  const [hotcloneSourceDeployStarted, setHotcloneSourceDeployStarted] = useState(false)
  const [existingConversionEligible, setExistingConversionEligible] = useState(false)
  const canManageHotClones = useCanManageHotClones()
  const [hotcloneSelected, setHotcloneSelected] = useState(false)
  const [hotcloneRequest, setHotcloneRequest] = useState<HotcloneDeployRequest | null>(null)
  const [networkRulesEdited, setNetworkRulesEdited] = useState(false)
  const hotcloneQuery = useMemo<HotcloneAvailabilityQuery | null>(
    () =>
      !hotcloneSourceMode && selectedLab
        ? { kind: "goad", lab: selectedLab, extensions: Array.from(selectedExtensions) }
        : null,
    [hotcloneSourceMode, selectedLab, selectedExtensions],
  )
  const hotcloneAvailability = useHotcloneAvailability(hotcloneQuery)
  const { data: readyCatalog } = useHotcloneReadyCatalog(!hotcloneSourceMode)
  const goadBestMatch = useMemo(
    () =>
      !hotcloneSourceMode && selectedLab
        ? matchBestGoadHotclone(readyCatalog, selectedLab, selectedExtensions)
        : null,
    [hotcloneSourceMode, readyCatalog, selectedLab, selectedExtensions],
  )
  const labReadySources = useMemo(
    () => (!hotcloneSourceMode && selectedLab ? findReadyGoadSourcesForLab(readyCatalog, selectedLab) : []),
    [hotcloneSourceMode, readyCatalog, selectedLab],
  )
  const hotcloneSource = hotcloneAvailability?.source ?? goadBestMatch?.source ?? null
  const hotcloneExtraExtensions = useMemo(
    () => (hotcloneAvailability?.source ? [] : (goadBestMatch?.extraExtensions ?? [])),
    [hotcloneAvailability?.source, goadBestMatch],
  )
  const hotcloneChosen = !hotcloneSourceMode && hotcloneSelected && hotcloneSource != null

  useEffect(() => {
    const id = new URLSearchParams(window.location.search).get("rangeId")?.trim() ?? ""
    setPresetRangeId(id)
  }, [])

  useEffect(() => {
    if (embedded) return
    const params = new URLSearchParams(window.location.search)
    if (params.get("hotclone") !== "source") return
    const replaces = params.get("replaces")?.trim() ?? ""
    setHotcloneSourceMode({ replacesSourceId: /^hcs_[A-Za-z0-9]{8,40}$/.test(replaces) ? replaces : null })
    const lab = params.get("lab")?.trim()
    if (lab) setSelectedLab(lab)
    setRangeMode("new")
    presetAppliedRef.current = true
  }, [embedded])

  // Range Builder already chose the lab and extensions. Start the same install this page runs.
  useEffect(() => {
    const handoff = readGoadBuilderDeploy()
    if (!handoff) return
    if (handoff.hotcloneSourceId) {
      // Range Builder chose a Hot Clone: clone into its range instead of running the install.
      if (!claimGoadBuilderDeploy(handoff.nonce)) return
      setSelectedLab(handoff.lab)
      setSelectedExtensions(new Set(handoff.extensions))
      setRangeMode("existing")
      setSelectedExistingRange(handoff.rangeId)
      setPresetRangeId(handoff.rangeId)
      presetAppliedRef.current = true
      if (selectedRangeId !== handoff.rangeId) selectRange(handoff.rangeId)
      setStep(4)
      const snapshot = handoff.networkRules ? extractNetworkSection(injectNetworkRules("", handoff.networkRules)) : null
      setHotcloneRequest(
        deployRequestForBuilder({
          sourceId: handoff.hotcloneSourceId,
          rangeId: handoff.rangeId,
          networkRules: snapshot,
          rulesEdited: handoff.networkRules != null,
          extraGoadExtensions: handoff.hotcloneExtraExtensions,
        }),
      )
      return
    }
    builderRulesRef.current = handoff.networkRules ?? null
    builderReplacesConfigRef.current = handoff.replacesConfig === true
    setSelectedLab(handoff.lab)
    setSelectedExtensions(new Set(handoff.extensions))
    setRangeMode("existing")
    setSelectedExistingRange(handoff.rangeId)
    setPresetRangeId(handoff.rangeId)
    presetAppliedRef.current = true
    if (selectedRangeId !== handoff.rangeId) selectRange(handoff.rangeId)
    setStep(4)
    setAutoDeploy(handoff)
    // Apply once. A later range change must not jump back to review.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  useEffect(() => {
    if (!presetRangeId || presetAppliedRef.current) return
    if (!accessibleRanges.some((range) => range.rangeID === presetRangeId)) return
    presetAppliedRef.current = true
    setRangeMode("existing")
    setSelectedExistingRange(presetRangeId)
    if (selectedRangeId !== presetRangeId) selectRange(presetRangeId)
  }, [accessibleRanges, presetRangeId, selectRange, selectedRangeId])

  // When the user picks an existing range, check if there is already a GOAD instance
  // in it.  This drives the review step copy ("re-deploy" vs "fresh install").
  useEffect(() => {
    if (rangeMode !== "existing" || !selectedExistingRange) {
      setExistingInstanceInSelectedRange(null)
      return
    }
    fetch("/api/goad/instances", { headers: getImpersonationHeaders() })
      .then((r) => r.ok ? r.json() : { instances: [] })
      .then((d) => {
        const found = (d.instances ?? []).find(
          (i: { instanceId: string; ludusRangeId?: string }) => i.ludusRangeId === selectedExistingRange
        )
        setExistingInstanceInSelectedRange(found?.instanceId ?? null)
      })
      .catch(() => setExistingInstanceInSelectedRange(null))
  }, [rangeMode, selectedExistingRange])

  // Template readiness
  const [templates, setTemplates] = useState<TemplateObject[]>([])
  const builtNames = new Set(templates.filter((t) => t.built).map((t) => t.name))
  const allNames   = new Set(templates.map((t) => t.name))
  const routerGateOpts = useMemo(
    () => ({
      ludusVersion,
      configYaml: reviewConfigYaml,
    }),
    [ludusVersion, reviewConfigYaml],
  )
  const routerTemplateReady = isRouterTemplateReadyForDeploy({
    builtNames,
    allNames,
    ...routerGateOpts,
  })

  // Fetch the current effective username for range naming.
  // When impersonating, immediately use the impersonated user's ID rather than
  // waiting for the session fetch (which always returns the admin's username).
  // This effect re-runs whenever the impersonation state changes so the range
  // name preview always reflects the actual owner.
  useEffect(() => {
    if (impersonation?.username) {
      setCurrentUsername(impersonation.username)
      return
    }
    if (shell?.username) {
      setCurrentUsername(shell.username)
      return
    }
    fetchSharedSession()
      .then((r) => r.json())
      .then((d) => { if (d.username) setCurrentUsername(d.username) })
      .catch(() => {})
  }, [impersonation?.username, shell])

  // Fetch installed templates (once on mount — not affected by impersonation)
  useEffect(() => {
    fetch("/api/proxy/templates")
      .then((r) => r.ok ? r.json() : [])
      .then((d) => {
        const list: TemplateObject[] = Array.isArray(d) ? d : (d?.result ?? [])
        setTemplates(list)
      })
      .catch(() => {})
      .finally(() => setTemplatesLoaded(true))
  }, [])
  const { lines, isRunning, exitCode, taskId: goadTaskId, run, resumeTask, stop, clear } = useGoadStream({
    getExtraHeaders: impersonationHeaders,
  })
  // Keep a ref so async closures (handleDeploy) can read the latest taskId without
  // a stale closure — same pattern as goad/[id]/page.tsx.
  const goadTaskIdRef = useRef<string | null>(null)
  goadTaskIdRef.current = goadTaskId
  const luxaiResumeRef = useRef(false)
  const freshDeployRef = useRef<{
    redirected: boolean
    before: Set<string>
    rangeId: string | null
    handoffId: string | null
    networkRulesJson?: string
    hotcloneSourceId?: string | null
  } | null>(null)

  const redirectToFreshInstance = useCallback((newId: string) => {
    const ctx = freshDeployRef.current
    if (!ctx || ctx.redirected || !newId || ctx.before.has(newId)) return
    ctx.redirected = true
    const taskId = goadTaskIdRef.current
    if (ctx.handoffId && taskId) {
      fetch("/api/goad/deploy-handoff", {
        method: "PATCH",
        credentials: "include",
        headers: { "Content-Type": "application/json", ...getImpersonationHeaders() },
        body: JSON.stringify({ handoffId: ctx.handoffId, taskId }),
      }).catch(() => {})
    }
    if (ctx.rangeId) {
      fetch("/api/goad/instances/set-range", {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json", ...getImpersonationHeaders() },
        body: JSON.stringify({ rangeId: ctx.rangeId, instanceIds: [newId] }),
      }).catch(() => {})
    }
    if (taskId) {
      fetch(`/api/goad/tasks/${taskId}/link-instance`, {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json", ...getImpersonationHeaders() },
        body: JSON.stringify({ instanceId: newId }),
      }).catch(() => {})
    }
    if (ctx.networkRulesJson) {
      const handoffQuery = ctx.handoffId ? `?handoffId=${encodeURIComponent(ctx.handoffId)}` : ""
      fetch(`/api/goad/instances/${encodeURIComponent(newId)}/pending-network${handoffQuery}`, {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: ctx.networkRulesJson,
      }).catch(() => {})
    }
    if (ctx.rangeId) selectRange(ctx.rangeId)
    void refreshRanges()
    const taskQ = new URLSearchParams({ tab: "deploy" })
    if (taskId) taskQ.set("goadTaskId", taskId)
    if (ctx.rangeId) taskQ.set("rangeId", ctx.rangeId)
    if (ctx.hotcloneSourceId) taskQ.set("hotcloneSourceId", ctx.hotcloneSourceId)
    router.push(`/goad/${encodeURIComponent(newId)}?${taskQ.toString()}`)
  }, [refreshRanges, router, selectRange])

  // The workspace list stays empty until SSH can see instance.json. The deploy
  // log already prints the id, so leave this page as soon as that line arrives.
  useEffect(() => {
    const ctx = freshDeployRef.current
    if (!ctx || ctx.redirected) return
    const id = extractGoadInstanceIdFromOutput(lines.join("\n"))
    if (!id) return
    redirectToFreshInstance(id)
  }, [lines, redirectToFreshInstance])

  // LUXAI already started the GOAD task. This page only watches it, then opens the instance.
  useEffect(() => {
    if (luxaiResumeRef.current) return
    const params = new URLSearchParams(window.location.search)
    const task = params.get("luxaiTask")?.trim() || ""
    const rangeId = params.get("rangeId")?.trim() || ""
    const lab = params.get("lab")?.trim() || ""
    if (!task || !rangeId) return
    luxaiResumeRef.current = true
    setSelectedLab(lab || null)
    setDedicatedRangeId(rangeId)
    setRangeMode("existing")
    setSelectedExistingRange(rangeId)
    selectRange(rangeId)
    setStep(4)
    setDeployed(true)
    freshDeployRef.current = { redirected: false, before: new Set(), rangeId, handoffId: null }
    void resumeTask(task)
    const poll = async () => {
      const deadline = Date.now() + 5 * 60 * 1000
      while (Date.now() < deadline && !freshDeployRef.current?.redirected) {
        await new Promise((resolve) => setTimeout(resolve, 3_000))
        try {
          const res = await fetch("/api/goad/instances", {
            credentials: "include",
            headers: getImpersonationHeaders(),
            cache: "no-store",
          })
          if (!res.ok) continue
          const data = await res.json()
          const match = (data.instances ?? []).find(
            (item: { instanceId?: string; ludusRangeId?: string }) => item.ludusRangeId === rangeId && item.instanceId,
          )
          if (match?.instanceId) redirectToFreshInstance(match.instanceId)
        } catch { /* the log line is the other way off this page */ }
      }
    }
    void poll()
  }, [redirectToFreshInstance, resumeTask, selectRange])

  /** Wait for execute SSE to emit [TASKID] so redirect can pass ?goadTaskId= for log resume. */
  const waitForGoadTaskId = async (maxMs = 5_000): Promise<string | null> => {
    const deadline = Date.now() + maxMs
    while (Date.now() < deadline) {
      const tid = goadTaskIdRef.current?.trim()
      if (tid) return tid
      await new Promise((r) => setTimeout(r, 100))
    }
    return goadTaskIdRef.current?.trim() ?? null
  }

  const toggleLudusDeployTag = useCallback((tag: string) => {
    setSelectedLudusDeployTags((prev) =>
      prev.includes(tag) ? prev.filter((t) => t !== tag) : [...prev, tag]
    )
  }, [])

  const {
    lines: rangeLogLines,
    isStreaming: isRangeStreaming,
    rangeState,
    activeRangeId,
    startStreaming: startRangeStreaming,
    stopStreaming: stopRangeStreaming,
    clearLogs: clearRangeLogs,
    refreshRangeStateFromServer,
  } = useDeployLogContext()

  const rangeLogRefreshLock = useRef(false)
  const [rangeLogRefreshBusy, setRangeLogRefreshBusy] = useState(false)
  const handleRefreshRangeLogs = useCallback(() => {
    const rid = (dedicatedRangeId ?? activeRangeId)?.trim()
    if (!rid || rangeLogRefreshLock.current) return
    rangeLogRefreshLock.current = true
    setRangeLogRefreshBusy(true)
    stopRangeStreaming()
    void (async () => {
      const historyAnchor = await fetchDeployElapsedAnchorMs((id) => ludusApi.getRangeLogHistory(id), rid)
      startRangeStreaming(rid, {
        snapshotStart: false,
        ...(historyAnchor != null ? { deployElapsedAnchorMs: historyAnchor } : {}),
      })
      void refreshRangeStateFromServer(rid)
      window.setTimeout(() => {
        rangeLogRefreshLock.current = false
        setRangeLogRefreshBusy(false)
      }, 750)
    })()
  }, [
    dedicatedRangeId,
    activeRangeId,
    stopRangeStreaming,
    startRangeStreaming,
    refreshRangeStateFromServer,
  ])

  // Catalog state
  const [catalog, setCatalog] = useState<GoadCatalog | null>(null)
  const [catalogLoading, setCatalogLoading] = useState(true)
  const [catalogError, setCatalogError] = useState<string | null>(null)

  const fetchCatalog = async (refresh = false) => {
    setCatalogLoading(true)
    setCatalogError(null)
    try {
      const res = await fetch("/api/goad/catalog", {
        method: refresh ? "POST" : "GET",
      })
      const data: GoadCatalog & { error?: string; message?: string } = await res.json()
      if (data.error) {
        setCatalogError(data.error)
      } else if (!data.configured) {
        setCatalogError(data.message || "GOAD SSH not configured")
      } else {
        setCatalog(data)
      }
    } catch (err) {
      setCatalogError((err as Error).message)
    }
    setCatalogLoading(false)
  }

  useEffect(() => { fetchCatalog() }, [])

  const toggleExtension = (name: string) => {
    setSelectedExtensions((prev) => {
      const next = new Set(prev)
      if (next.has(name)) next.delete(name)
      else next.add(name)
      return next
    })
  }

  // Extensions compatible with the selected lab
  const compatExtensions: GoadExtensionDef[] = (catalog?.extensions ?? []).filter((ext) => {
    if (!selectedLab) return true
    return ext.compatibility.includes("*") || ext.compatibility.includes(selectedLab)
  })

  const extensionMissingAnsible = useCallback(
    (ext: GoadExtensionDef): string[] => extensionMissingAnsibleRoles(ext, ansibleInstalled),
    [ansibleInstalled],
  )

  const extensionAnsibleReady = useCallback(
    (ext: GoadExtensionDef): boolean => extensionAnsibleDepsReady(ext, ansibleInstalled),
    [ansibleInstalled],
  )

  useEffect(() => {
    if (step !== 1 && step !== 4) return
    setAnsibleInstalledLoading(true)
    ludusApi
      .listAnsible()
      .then((res) => {
        setAnsibleInstalled(parseAnsibleInstalledSets(res.data ?? []))
      })
      .catch(() => setAnsibleInstalled({ roles: new Set(), collections: new Set() }))
      .finally(() => setAnsibleInstalledLoading(false))
  }, [step])

  const applyPreviewYaml = useCallback((preview: string, rules: NetworkRule[], existingRangeYaml: string | null) => {
    previewYamlRef.current = preview
    existingYamlRef.current = existingRangeYaml
    const merged = mergeGoadPreviewWithNetworkRules(
      preview,
      rules,
      builderReplacesConfigRef.current ? null : existingRangeYaml,
      { rulesAreComplete: builderReplacesConfigRef.current || importedKeyRef.current !== "" },
    )
    setGeneratedConfigYaml(merged)
    if (!configYamlDirtyRef.current) {
      setReviewConfigYaml(merged)
    }
  }, [])

  const loadConfigPreview = useCallback(async () => {
    if (!selectedLab) return
    setConfigPreviewLoading(true)
    setNetworkRulesLoading(true)
    setConfigPreviewError(null)
    try {
      const res = await fetch("/api/goad/preview-config", {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json", ...getImpersonationHeaders() },
        body: JSON.stringify({
          lab: selectedLab,
          extensions: Array.from(selectedExtensions),
          ...(rangeMode === "existing" && selectedExistingRange ? { rangeId: selectedExistingRange } : {}),
        }),
      })
      const data = (await res.json()) as { yaml?: string; error?: string }
      if (!res.ok) throw new Error(data.error ?? `HTTP ${res.status}`)
      let existingRangeYaml: string | null = null
      if (rangeMode === "existing" && selectedExistingRange && !hotcloneSourceMode) {
        const cfg = await ludusApi.getRangeConfig(selectedExistingRange)
        if (cfg.error) throw new Error(cfg.error)
        existingRangeYaml = cfg.data?.result ?? ""
      }
      const preview = data.yaml ?? ""
      const importKey = `${selectedLab}|${Array.from(selectedExtensions).sort().join(",")}|${rangeMode}|${selectedExistingRange}`
      const seeded = builderRulesRef.current
      let rules = networkRulesRef.current
      if (importedKeyRef.current !== importKey) {
        if (builderReplacesConfigRef.current) {
          rules = seeded ?? extractNetworkRules(preview, { fileOrder: true })
          builderRulesRef.current = null
          importedNamesRef.current = new Set(rules.map((rule) => rule.name.trim()).filter(Boolean))
        } else if (seeded) {
          rules = seeded
          builderRulesRef.current = null
          importedNamesRef.current = new Set(seeded.map((rule) => rule.name.trim()).filter(Boolean))
        } else {
          const importedBefore = importedNamesRef.current
          const userKept = rules.filter((rule) => !rule.name.trim() || !importedBefore.has(rule.name.trim()))
          const imported = combineWizardNetworkRules(existingRangeYaml, preview, [])
          rules = combineWizardNetworkRules(existingRangeYaml, preview, userKept)
          importedNamesRef.current = new Set(imported.map((rule) => rule.name.trim()).filter(Boolean))
        }
        importedKeyRef.current = importKey
        setNetworkRules(rules)
      }
      setWizardVlans(extractVlansFromConfig(`${existingRangeYaml ?? ""}\n${preview}`))
      applyPreviewYaml(preview, rules, existingRangeYaml)
    } catch (err) {
      setConfigPreviewError(err instanceof Error ? err.message : String(err))
    } finally {
      setConfigPreviewLoading(false)
      setNetworkRulesLoading(false)
      setPreviewSettled(true)
    }
  }, [selectedLab, selectedExtensions, rangeMode, selectedExistingRange, hotcloneSourceMode, applyPreviewYaml])

  useEffect(() => {
    if ((step !== 3 && step !== 4) || !selectedLab) return
    void loadConfigPreview()
  }, [step, selectedLab, loadConfigPreview])

  useEffect(() => {
    if (!previewYamlRef.current) return
    applyPreviewYaml(previewYamlRef.current, networkRules, existingYamlRef.current)
  }, [networkRules, applyPreviewYaml])

  // Preview of the auto-generated Ludus range ID for the "Create New Range" option.
  // e.g. "user1-GOAD-Mini-A1B2C3" — 6-char UID gives ~2 billion combinations.
  // When impersonating, use the impersonated user's username so the range name
  // reflects the actual owner, not the admin performing the action.
  // impersonation?.username is listed as a direct dep so the memo updates the
  // instant the provider loads the stored impersonation state (before the session
  // fetch resolves and potentially sets currentUsername to the admin's name).
  const autoRangeId = useMemo(() => {
    const effective = impersonation?.username || currentUsername
    const user    = (effective || "user").toLowerCase().replace(/[^a-z0-9]/g, "")
    const labSlug = (selectedLab ?? "lab").replace(/\s+/g, "-").replace(/[^a-zA-Z0-9-]/g, "")
    if (hotcloneSourceMode) return hotcloneSourceRangeId("goad", selectedLab, newRangeUid)
    return `${user}-${labSlug}-${newRangeUid}`
  }, [impersonation?.username, currentUsername, selectedLab, newRangeUid, hotcloneSourceMode])

  /**
   * Always creates a fresh dedicated Ludus range for this GOAD deployment.
   *
   * We intentionally never reuse an existing range — even an empty one.
   * The "reuse empty range" optimisation was removed because GET /range only
   * returns the user's *default* range, so an empty `user1` would be
   * mistakenly picked, setting LUDUS_RANGE_ID=user1 and causing GOAD's
   * internal `ludus range rm` to destroy the user's primary range.
   *
   * On failure returns `{ ok: false, error }` so the caller can stop before GOAD
   * runs without LUDUS_RANGE_ID (which would target the user's default range).
   */
  const resolveDeployRange = async (): Promise<
    | { ok: true; rangeId: string; created: boolean }
    | { ok: false; error: string }
  > => {
    // Always create a new dedicated range.
    // Naming convention: <user>-<labname>-<uid>  e.g. "user1-GOAD-Mini-LDQ8"
    // Uses the stable newRangeUid so the preview shown in step 2 matches the actual ID.
    const candidateId = autoRangeId
    const displayName = hotcloneSourceMode ? `Hot Clone source: ${selectedLab ?? "GOAD"}` : candidateId

    try {
      // Include impersonation headers so the route assigns the range to the
      // correct user (admin impersonation is forwarded transparently).
      const headers: Record<string, string> = {
        "Content-Type": "application/json",
        ...getImpersonationHeaders(),
      }

      const res = await fetch("/api/range/create", {
        method: "POST",
        credentials: "include",
        headers,
        body: JSON.stringify({
          rangeID: candidateId,
          name: displayName,
          description: hotcloneSourceMode
            ? `Hot Clone source for ${selectedLab}`
            : `Dedicated Ludus range for ${selectedLab} instance`,
          ...(hotcloneSourceMode ? { owner: "hotclone" } : {}),
        }),
      })
      const data = (await res.json().catch(() => ({}))) as { error?: string }
      if (res.ok || res.status === 409) {
        return { ok: true, rangeId: candidateId, created: true }
      }
      const msg =
        typeof data.error === "string" && data.error.trim()
          ? data.error
          : `Ludus returned HTTP ${res.status}`
      console.warn("Range creation failed:", msg)
      return { ok: false, error: msg }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      console.warn("Range creation error:", err)
      return { ok: false, error: msg }
    }
  }

  const startHotcloneDeploy = (sourceId: string, lab: string) => {
    const networkSnapshot = reviewConfigYaml.includes("network:")
      ? extractNetworkSection(reviewConfigYaml)
      : networkRules.length > 0
        ? extractNetworkSection(injectNetworkRules("", networkRules))
        : null
    try {
      setHotcloneRequest(
        deployRequestForGoadWizard({
          sourceId,
          rangeMode,
          rangeId: rangeMode === "existing" ? selectedExistingRange : autoRangeId,
          name: autoRangeId,
          description: `Dedicated Ludus range for ${lab} instance`,
          networkRules: networkSnapshot,
          rulesEdited: networkRulesEdited,
          extraGoadExtensions: hotcloneExtraExtensions.length > 0 ? hotcloneExtraExtensions : undefined,
        }),
      )
    } catch (err) {
      toast({ variant: "destructive", title: "Cannot deploy from Hot Clone", description: (err as Error).message })
    }
  }

  const handleHotcloneSucceeded = useCallback(
    (job: HotcloneJob) => {
      const rid = job.targetRangeId
      if (rid) selectRange(rid)
      void refreshRanges()
      router.push(job.goadInstanceId ? `/goad/${encodeURIComponent(job.goadInstanceId)}` : "/goad")
    },
    [refreshRanges, router, selectRange],
  )

  const handleDeploy = async () => {
    if (!selectedLab) return

    if (hotcloneChosen && hotcloneSource) {
      startHotcloneDeploy(hotcloneSource.id, selectedLab)
      return
    }

    const yamlCheck = validateGoadConfigYaml(reviewConfigYaml)
    if (!yamlCheck.valid) {
      toast({
        variant: "destructive",
        title: "Invalid configuration YAML",
        description: yamlCheck.error,
      })
      return
    }
    if (!ansibleDepsReady) {
      toast({
        variant: "destructive",
        title: "Ansible dependencies missing",
        description: "Install required roles and collections before deploying.",
      })
      return
    }
    if (!routerTemplateReady) {
      const required = requiredRouterTemplateName({
        ...routerGateOpts,
        registeredTemplates: allNames,
      })
      toast({
        variant: "destructive",
        title: "Router template required",
        description: `${required} must be Packer-built before any range deploy (Ludus router). Open Templates to add/build it.`,
      })
      return
    }

    let createdHotcloneSourceId: string | null = null
    if (hotcloneSourceMode) {
      if (rangeMode === "existing" && !selectedExistingRange) {
        toast({ variant: "destructive", title: "Choose the range to convert as the source" })
        return
      }
      try {
        const created = await createSource({
          kind: "goad",
          lab: selectedLab,
          extensions: Array.from(selectedExtensions),
          ...(rangeMode === "existing" ? { existingRangeId: selectedExistingRange } : { rangeId: autoRangeId }),
          ...(hotcloneSourceMode.replacesSourceId ? { replacesSourceId: hotcloneSourceMode.replacesSourceId } : {}),
        })
        createdHotcloneSourceId = created.source.id
      } catch (err) {
        toast({
          variant: "destructive",
          title: "Could not create the Hot Clone source",
          description: err instanceof Error ? err.message : String(err),
        })
        return
      }
      if (rangeMode === "existing") {
        const targetHref = createdHotcloneSourceId
          ? `/admin/hotclones?source=${encodeURIComponent(createdHotcloneSourceId)}`
          : "/admin/hotclones"
        toast({
          title: "Hot Clone conversion started",
          description: `Full-cloning ${selectedExistingRange} into a new HC* source owned by hotclone. Original range stays intact.`,
          action: (
            <ToastAction altText="Open Hot Clones" onClick={() => router.push(targetHref)}>
              Open Hot Clones
            </ToastAction>
          ),
        })
        router.push(targetHref)
        return
      }
      toast({
        title: "Hot Clone source recorded",
        description: "The GOAD install starts now. LUX will verify Hot Clone readiness when it finishes.",
        action: (
          <ToastAction
            altText="Open Hot Clones"
            onClick={() =>
              router.push(
                createdHotcloneSourceId
                  ? `/admin/hotclones?source=${encodeURIComponent(createdHotcloneSourceId)}`
                  : "/admin/hotclones",
              )
            }
          >
            Open Hot Clones
          </ToastAction>
        ),
      })
    }

    const deployConfigYaml = stripRangeIdHostnames(reviewConfigYaml.trim())
    const useWizardYaml = deployConfigYaml.length > 0
    const hasNetworkInYaml = useWizardYaml && reviewConfigYaml.includes("network:")

    const onlyRolesForRun = resolveDeployOnlyRoles(
      selectedLudusOnlyRoles,
      customLudusOnlyRolesPattern,
    )
    const deployTagsForRun = filterLudusDeployTags(
      ensureUserDefinedRolesTag(
        filterLudusDeployTags(selectedLudusDeployTags),
        onlyRolesForRun,
      ) ?? [],
    )
    const ludusDeployTagsOpt = deployTagsForRun.length > 0 ? deployTagsForRun : undefined
    const ludusOnlyRolesOpt = onlyRolesForRun

    // [P3] Snapshot instance lists in parallel — user + admin view when impersonating.
    // Both fetches are independent so there's no reason to run them sequentially.
    const impHeaders = getImpersonationHeaders()
    const isImpersonating = Object.keys(impHeaders).length > 0
    type InstanceSnapshot = GoadInstance
    let instancesBefore: InstanceSnapshot[] = []
    try {
      const fetchUser = fetch("/api/goad/instances", { credentials: "include", headers: impHeaders })
      const fetchAdmin = isImpersonating ? fetch("/api/goad/instances", { credentials: "include" }) : Promise.resolve(null)
      const [userRes, adminRes] = await Promise.all([fetchUser, fetchAdmin])
      if (userRes.ok) instancesBefore = (await userRes.json()).instances ?? []
      if (adminRes?.ok) {
        const adminIds = ((await adminRes.json()).instances ?? []) as GoadInstance[]
        for (const inst of adminIds) {
          if (!instancesBefore.some((i) => i.instanceId === inst.instanceId)) {
            instancesBefore.push(inst)
          }
        }
      }
    } catch { /* best-effort */ }
    const instanceIdsBefore = new Set(instancesBefore.map((i) => i.instanceId))

    let rangeId: string | null = null
    if (rangeMode === "existing" && selectedExistingRange) {
      rangeId = selectedExistingRange
      setDedicatedRangeId(rangeId)
      selectRange(rangeId)
    } else {
      setCreatingRange(true)
      try {
        const result = await resolveDeployRange()
        if (!result.ok) {
          toast({
            variant: "destructive",
            title: "Could not create Ludus range",
            description: result.error,
          })
          return
        }
        rangeId = result.rangeId
        setDedicatedRangeId(rangeId)
        await refreshRanges()
        selectRange(rangeId)
      } finally {
        setCreatingRange(false)
      }
    }

    // Dedicated range is mandatory for the "new range" wizard path — without it,
    // GOAD would run against the account default range.
    if (rangeMode === "new" && !rangeId) {
      toast({
        variant: "destructive",
        title: "No Ludus range selected",
        description: "Pick an existing range or fix range creation, then try again.",
      })
      return
    }

    // The install runs as the hotclone user. Switch this session before GOAD
    // starts (and before selecting the new range / calling deploy-handoff) so
    // the instance page, range, headers, and logs are already scoped to hotclone.
    let activeImpersonationUser: string | null = impersonation?.username ?? null
    if (hotcloneSourceMode && impersonation?.username?.trim().toLowerCase() !== "hotclone") {
      setHotcloneSourceDeployStarted(true)
      try {
        switchingToHotcloneRef.current = true
        const switched = await impersonateHotcloneOperator()
        activeImpersonationUser = switched.username
      } catch (err) {
        switchingToHotcloneRef.current = false
        setHotcloneSourceDeployStarted(false)
        toast({
          variant: "destructive",
          title: "Could not open the deploy as hotclone",
          description: err instanceof Error ? err.message : String(err),
        })
        return
      }
      if (rangeId) {
        selectRange(rangeId)
        void refreshRanges()
      }
    }

    // Re-read impersonation headers AFTER any hotclone session switch so
    // deploy-handoff, set-range, and execute carry the active hotclone scope.
    const liveImpHeaders = getImpersonationHeaders()
    const liveImpersonateAs = activeImpersonationUser ? { username: activeImpersonationUser } : undefined

    // Review YAML already combines the existing range rules with extension rules.
    // It is copied onto the Ludus config at `range config set`, before deploy.
    if (networkRules.length > 0 && rangeId && !useWizardYaml) {
      try {
        await ludusApi.setRangeConfig(injectNetworkRules("", networkRules), rangeId)
      } catch { /* Non-fatal — GOAD can still deploy, rules can be set post-deploy */ }
    }

    // Show the terminal view.  Range log streaming is started by /goad/[id]'s
    // useEffect once isRunning becomes true after the redirect.
    setDeployed(true)

    const exts = Array.from(selectedExtensions)

    // Build pending-network snapshot for the handoff so the server can re-apply
    // it after GOAD finishes, even if the user navigates away.
    const networkSnapshot =
      useWizardYaml && hasNetworkInYaml
        ? extractNetworkSection(reviewConfigYaml)
        : networkRules.length > 0
          ? extractNetworkSection(injectNetworkRules("", networkRules))
          : null
    const networkRulesJson = networkSnapshot ? JSON.stringify(networkSnapshot) : undefined

    // ── Determine whether we're reusing an existing instance ─────────────────
    // When the user picks "existing range", there may already be a GOAD instance
    // associated with that range.  In that case we want to keep the same instance
    // ID — we just delete the VMs and re-run install targeting the same workspace.
    // No polling is needed: we know the destination before GOAD even starts.
    //
    // If there is no prior instance in the range (or this is a new range), we fall
    // through to the normal "fresh install + poll for new instance" path.
    const existingInstance =
      rangeMode === "existing" && rangeId
        ? (instancesBefore.find((i) => i.ludusRangeId === rangeId) ?? null)
        : null

    if (existingInstance) {
      // ── Re-deploy path: reuse existing GOAD instance ────────────────────────
      const targetRangeId: string = rangeId!
      const existingId = existingInstance.instanceId

      // [server-handoff] Persist rangeId + instanceId + network rules to the DB
      // before the execute call. This lets the server complete post-deploy linkage
      // even if the user navigates away after clicking Deploy.
      let handoffId: string | null = null
      if (rangeId) {
        const hRes = await fetch("/api/goad/deploy-handoff", {
          method: "POST",
          credentials: "include",
          headers: { "Content-Type": "application/json", ...liveImpHeaders },
          body: JSON.stringify({ rangeId, instanceId: existingId, networkRules: networkRulesJson }),
        }).catch(() => null)
        if (hRes?.ok) handoffId = (await hRes.json()).handoffId ?? null
      }

      // Drain VMs before GOAD — Ludus dynamic inventory fails if ansible runs
      // while Proxmox VMs are still being destroyed (403 / empty inventory).
      setClearingRange(true)
      try {
        const preClear = await ludusApi.getRangeStatus(targetRangeId)
        const ips =
          preClear.data?.VMs?.map((v) => v.ip).filter((ip) => typeof ip === "string" && ip.trim() !== "") ?? []
        const cleared = await clearRangeVmsAndWait(targetRangeId)
        if (!cleared.ok) {
          if (
            tryToastLudusSlowHttpError({
              toast,
              error: cleared.error,
              slowTitle: "Slow response from Ludus",
              onSlow: () => void refreshRanges(),
            })
          ) {
            return
          }
          toast({
            variant: "destructive",
            title: "Could not clear range VMs",
            description: cleared.error,
          })
          return
        }
        if (ips.length > 0) void pruneKnownHosts(ips)
      } finally {
        setClearingRange(false)
      }

      // Sync instance.json extensions + drop stale inventories before GOAD regen.
      const refreshRes = await fetch(
        `/api/goad/instances/${encodeURIComponent(existingId)}/refresh-workspace`,
        {
          method: "POST",
          credentials: "include",
          headers: { "Content-Type": "application/json", ...liveImpHeaders },
          body: JSON.stringify({ extensions: exts }),
        },
      )
      if (!refreshRes.ok) {
        const refreshErr = await refreshRes.json().catch(() => ({}))
        toast({
          variant: "destructive",
          title: "Could not refresh GOAD workspace",
          description: (refreshErr as { error?: string }).error ?? `HTTP ${refreshRes.status}`,
        })
        return
      }

      // 2. Run GOAD: one REPL session — decomposed `provide` + `provision_lab` +
      // `provision_extension` per ext when instance extensions match wizard (else `install`).
      const useDecomposed = extensionSetsEqual(existingInstance.extensions, exts)
      const args = buildGoadWizardInstallArgs(selectedLab, exts, {
        kind: "existing",
        instanceId: existingId,
        useDecomposedExtensionProvisioning: useDecomposed,
      })
      goadChainDebug("goad_install_issued", {
        path: "reuse-instance",
        rangeId: rangeId ?? null,
        lab: selectedLab,
        extensions: exts,
        argsHead: args.slice(0, 240),
      })
      void run(
        args,
        existingId,
        liveImpersonateAs,
        rangeId ?? undefined,
        ludusDeployTagsOpt,
        deployConfigYaml,
        ludusOnlyRolesOpt,
        hotcloneSourceMode ? true : undefined,
      )

      const taskIdForRedirect = await waitForGoadTaskId()

      // [P6] Fire-and-forget the server-side linkage calls. The handoff route
      // already persisted the mapping so these are best-effort metadata updates.
      void (async () => {
        const taskId = goadTaskIdRef.current ?? taskIdForRedirect
        if (taskId) {
          if (handoffId) {
            fetch("/api/goad/deploy-handoff", {
              method: "PATCH",
              credentials: "include",
              headers: { "Content-Type": "application/json", ...getImpersonationHeaders() },
              body: JSON.stringify({ handoffId, taskId }),
            }).catch(() => {})
          }
          fetch(`/api/goad/tasks/${taskId}/link-instance`, {
            method: "POST",
            credentials: "include",
            headers: { "Content-Type": "application/json", ...getImpersonationHeaders() },
            body: JSON.stringify({ instanceId: existingId }),
          }).catch(() => {})
        }
        if (rangeId) {
          fetch("/api/goad/instances/set-range", {
            method: "POST",
            credentials: "include",
            headers: { "Content-Type": "application/json", ...getImpersonationHeaders() },
            body: JSON.stringify({ rangeId, instanceIds: [existingId] }),
          }).catch(() => {})
        }
      })()

      selectRange(targetRangeId)
      void refreshRanges()
      const taskQ = new URLSearchParams({ tab: "deploy" })
      if (taskIdForRedirect) taskQ.set("goadTaskId", taskIdForRedirect)
      if (rangeId) taskQ.set("rangeId", rangeId)
      if (createdHotcloneSourceId) taskQ.set("hotcloneSourceId", createdHotcloneSourceId)
      router.push(`/goad/${encodeURIComponent(existingId)}?${taskQ.toString()}`)

    } else {
      // ── Fresh install path ───────────────────────────────────────────────────
      // No prior instance in this range. GOAD generates its own instance ID so
      // we cannot predetermine it; poll until it appears (within ~30–60 s).

      // [server-handoff] Persist rangeId + network rules to the DB before execute.
      // instanceId is null here — we link it once GOAD creates the workspace.
      let handoffId: string | null = null
      if (rangeId) {
        const hRes = await fetch("/api/goad/deploy-handoff", {
          method: "POST",
          credentials: "include",
          headers: { "Content-Type": "application/json", ...liveImpHeaders },
          body: JSON.stringify({ rangeId, networkRules: networkRulesJson }),
        }).catch(() => null)
        if (hRes?.ok) handoffId = (await hRes.json()).handoffId ?? null
      }

      if (rangeMode === "existing" && rangeId) {
        const targetRangeId = rangeId
        setClearingRange(true)
        try {
          const preClear = await ludusApi.getRangeStatus(targetRangeId)
          const ips =
            preClear.data?.VMs?.map((v) => v.ip).filter((ip) => typeof ip === "string" && ip.trim() !== "") ?? []
          const cleared = await clearRangeVmsAndWait(targetRangeId)
          if (!cleared.ok) {
            if (
              tryToastLudusSlowHttpError({
                toast,
                error: cleared.error,
                slowTitle: "Slow response from Ludus",
                onSlow: () => void refreshRanges(),
              })
            ) {
              return
            }
            toast({
              variant: "destructive",
              title: "Could not clear range VMs",
              description: cleared.error,
            })
            return
          }
          if (ips.length > 0) void pruneKnownHosts(ips)
        } finally {
          setClearingRange(false)
        }
      }

      const args = buildGoadWizardInstallArgs(selectedLab, exts, { kind: "fresh" })
      goadChainDebug("goad_install_issued", {
        path: "fresh-install",
        rangeId: rangeId ?? null,
        lab: selectedLab,
        extensions: exts,
        argsHead: args.slice(0, 240),
      })
      run(
        args,
        undefined,
        liveImpersonateAs,
        rangeId ?? undefined,
        ludusDeployTagsOpt,
        deployConfigYaml,
        ludusOnlyRolesOpt,
        hotcloneSourceMode ? true : undefined,
      )

      // Redirect from the deploy log as soon as GOAD names the instance.
      // The workspace list is a fallback: it was still empty at the moment the log printed the id.
      freshDeployRef.current = {
        redirected: false,
        before: new Set(instanceIdsBefore),
        rangeId,
        handoffId,
        networkRulesJson,
        hotcloneSourceId: createdHotcloneSourceId,
      }
      const idFromLog = extractGoadInstanceIdFromOutput(lines.join("\n"))
      if (idFromLog) redirectToFreshInstance(idFromLog)

      const pollForInstance = async () => {
        const deadline = Date.now() + 5 * 60 * 1000
        while (Date.now() < deadline && !freshDeployRef.current?.redirected) {
          await new Promise((r) => setTimeout(r, 3_000))
          try {
            const curHeaders = getImpersonationHeaders()
            const res = await fetch("/api/goad/instances", {
              credentials: "include",
              headers: curHeaders,
              cache: "no-store",
            })
            if (!res.ok) continue
            const data = await res.json()
            const known = freshDeployRef.current?.before ?? new Set<string>()
            let newInst = (data.instances ?? []).find(
              (i: { instanceId: string }) => !known.has(i.instanceId)
            )
            if (!newInst && Object.keys(curHeaders).length > 0) {
              try {
                const adminRes = await fetch("/api/goad/instances", { credentials: "include", cache: "no-store" })
                if (adminRes.ok) {
                  const adminData = await adminRes.json()
                  newInst = (adminData.instances ?? []).find(
                    (i: { instanceId: string }) => !known.has(i.instanceId)
                  )
                }
              } catch { /* best-effort */ }
            }
            if (newInst?.instanceId) redirectToFreshInstance(newInst.instanceId as string)
          } catch { /* retry */ }
        }
      }

      void pollForInstance()
    }
  }

  handleDeployRef.current = handleDeploy

  const onAnsibleReady = useCallback((ready: boolean) => {
    setAnsibleDepsReady(ready)
    if (!ready && ansiblePhaseRef.current === "idle") {
      ansiblePhaseRef.current = "running"
      return
    }
    if (ansiblePhaseRef.current === "running") {
      ansiblePhaseRef.current = "done"
      setAnsibleChecked(true)
    }
  }, [])

  useEffect(() => {
    if (!autoDeploy || autoStartedRef.current) return
    if (step !== 4) {
      autoStartedRef.current = true
      claimGoadBuilderDeploy(autoDeploy.nonce)
      setAutoDeploy(null)
      return
    }
    if (catalogLoading) return
    const labKnown = catalog?.labs.some((lab) => lab.name === autoDeploy.lab) === true
    if (catalogError || (catalog != null && !labKnown)) {
      autoStartedRef.current = true
      claimGoadBuilderDeploy(autoDeploy.nonce)
      setAutoDeploy(null)
      setStep(0)
      toast({
        title: "Review the lab before deploying",
        description: "That lab is not available. Pick one here, then deploy.",
      })
      return
    }
    if (!templatesLoaded || configPreviewLoading || !previewSettled) return
    const previewReady = !configPreviewError && yamlValidation.valid && reviewConfigYaml.trim().length > 0
    const selectionReady =
      selectedLab === autoDeploy.lab &&
      rangeMode === "existing" &&
      selectedExistingRange === autoDeploy.rangeId
    if (!selectionReady) return
    const giveUp = !previewReady || !routerTemplateReady || (ansibleChecked && !ansibleDepsReady)
    if (giveUp) {
      autoStartedRef.current = true
      claimGoadBuilderDeploy(autoDeploy.nonce)
      setAutoDeploy(null)
      toast({
        title: "Review the lab before deploying",
        description: "A template, Ansible role, or the generated configuration still needs attention.",
      })
      return
    }
    if (!ansibleChecked || !labKnown) return
    if (!claimGoadBuilderDeploy(autoDeploy.nonce)) {
      autoStartedRef.current = true
      setAutoDeploy(null)
      return
    }
    autoStartedRef.current = true
    void handleDeployRef.current()
  }, [
    ansibleChecked,
    ansibleDepsReady,
    autoDeploy,
    catalog,
    catalogError,
    catalogLoading,
    configPreviewError,
    configPreviewLoading,
    previewSettled,
    rangeMode,
    reviewConfigYaml,
    routerTemplateReady,
    selectedExistingRange,
    selectedLab,
    step,
    templatesLoaded,
    toast,
    yamlValidation.valid,
  ])

  const handleStop = async () => {
    if (!(await stop())) {
      toast({
        variant: "destructive",
        title: "GOAD task was not stopped",
        description: "The server did not accept the stop. The task may still be running. The reason is in the GOAD log.",
      })
    }
    stopRangeStreaming()

    // Abort only the ranges we explicitly know are associated with this GOAD
    // deployment.  Never send a bare /range/abort (no rangeID) — that targets
    // the server-side default range and can accidentally abort a completely
    // different, concurrently-deploying range owned by the same user.
    const rangesToAbort = new Set<string>()
    if (dedicatedRangeId) rangesToAbort.add(dedicatedRangeId)

    await Promise.all(
      Array.from(rangesToAbort).map((rid) =>
        fetch(`/api/proxy/range/abort?rangeID=${encodeURIComponent(rid)}`, { method: "POST" }).catch(() => {})
      )
    )
  }

  const labInfo: GoadLabDef | undefined = catalog?.labs.find((l) => l.name === selectedLab)

  const showTerminal = step === 4 && (deployed || isRunning)

  if (hotcloneSourceMode && !canManageHotClones && !hotcloneSourceDeployStarted && !deployed && !isRunning) {
    return (
      <div className="w-full max-w-3xl mx-auto space-y-3 px-1 sm:px-0">
        <p className="text-sm text-foreground">
          Only an administrator who is not impersonating can create a Hot Clone source.
        </p>
        <Link href="/goad" className="text-sm text-primary underline underline-offset-2">
          Back to GOAD Management
        </Link>
      </div>
    )
  }

  return (
    <div className={cn(
      showTerminal
        ? "flex flex-col flex-1 min-h-0 gap-3 w-full"
        : embedded
          ? "w-full space-y-6"
          : "w-full max-w-7xl 2xl:max-w-[min(90rem,96vw)] mx-auto space-y-6 px-1 sm:px-0",
    )}>
      {embedded ? (
        <div className="flex justify-start flex-shrink-0">
          <Button variant="ghost" onClick={onBack}>
            <ChevronLeft className="h-4 w-4" /> Back
          </Button>
        </div>
      ) : (
      <div className="flex items-center gap-3 flex-shrink-0">
        <Button variant="ghost" size="icon-sm" asChild>
          <Link href="/goad">
            <ArrowLeft className="h-4 w-4" />
          </Link>
        </Button>
        <div>
          <h2 className="text-lg font-semibold">Deploy New GOAD Instance</h2>
          <p className="text-xs text-muted-foreground">Install a Game of Active Directory instance on your Ludus server</p>
        </div>
      </div>
      )}

      {/* Step indicator */}
      <div className="flex items-center gap-2 flex-wrap">
        {STEPS.map((s, i) => (
          <div key={s} className="flex items-center gap-2">
            <div
              className={cn(
                "flex items-center justify-center h-7 w-7 rounded-full text-xs font-bold",
                i < step
                  ? "bg-status-success/20 text-status-success border border-green-500/40"
                  : i === step
                  ? "bg-primary/20 text-primary border border-primary/40"
                  : "bg-muted text-muted-foreground border border-border"
              )}
            >
              {i < step ? <Check className="h-3.5 w-3.5" /> : i + 1}
            </div>
            <span className={cn("text-sm", i === step ? "text-foreground font-medium" : "text-muted-foreground")}>
              {s}
            </span>
            {i < STEPS.length - 1 && <ChevronRight className="h-4 w-4 text-muted-foreground" />}
          </div>
        ))}
      </div>

      {hotcloneSourceMode && (
        <div className={cn("rounded-md border px-3 py-2 text-xs", statusSurface("info"), "text-foreground")}>
          This deploy becomes a Hot Clone source. It runs the full GOAD install in your Ludus account and stays running.
        </div>
      )}

      {autoDeploy && !showTerminal && (
        <Alert>
          <Loader2 className="h-4 w-4 animate-spin" />
          <AlertDescription className="text-xs">
            Starting {autoDeploy.lab} in <code className="font-mono">{autoDeploy.rangeId}</code>. This opens the lab deployment page.
          </AlertDescription>
        </Alert>
      )}

      {/* Catalog error / not configured */}
      {catalogError && (
        <Alert variant={catalogError.includes("not configured") ? "default" : "destructive"}>
          <Info className="h-4 w-4" />
          <AlertDescription className="flex items-center justify-between gap-4">
            <span className="text-sm">{catalogError}</span>
            <Button size="sm" variant="ghost" onClick={() => fetchCatalog(true)} disabled={catalogLoading}>
              <RefreshCw className={cn("h-3 w-3", catalogLoading && "animate-spin")} />
              Retry
            </Button>
          </AlertDescription>
        </Alert>
      )}

      {/* Step 0: Select Lab */}
      {step === 0 && (
        <div className="space-y-3">
          <div className="flex items-center justify-between">
            <p className="text-sm text-muted-foreground">Choose the lab type to deploy:</p>
            <Button variant="ghost" size="sm" onClick={() => fetchCatalog(true)} disabled={catalogLoading}>
              <RefreshCw className={cn("h-3.5 w-3.5 mr-1", catalogLoading && "animate-spin")} />
              Refresh
            </Button>
          </div>

          {catalogLoading ? (
            <div className="space-y-2">
              {[1, 2, 3, 4].map((i) => (
                <div key={i} className="h-20 w-full rounded-lg bg-muted/50 animate-pulse" />
              ))}
            </div>
          ) : !catalogError && catalog ? (
            <div className="grid gap-2">
              {catalog.labs.map((lab) => {
                const ludusOk  = lab.ludusSupported !== false  // treat missing field as true (older catalog)
                const tpl      = checkTemplates(lab.requiredTemplates ?? [], builtNames, allNames, routerGateOpts)
                const tplOk    = tpl.ready
                const canSelect = ludusOk && tplOk
                const isSelected = selectedLab === lab.name
                return (
                  <button
                    key={lab.name}
                    disabled={!canSelect}
                    className={cn(
                      "text-left p-4 rounded-lg border-2 transition-all",
                      !canSelect && "opacity-50 cursor-not-allowed",
                      isSelected
                        ? "border-primary bg-primary/10"
                        : canSelect
                        ? "border-border hover:border-primary/50"
                        : "border-border"
                    )}
                    onClick={() => {
                      if (!canSelect) return
                      setSelectedLab(lab.name)
                      setSelectedExtensions(new Set())
                    }}
                  >
                    <div className="flex items-start justify-between gap-3">
                      <div className="flex-1 min-w-0">
                        <div className="flex items-center gap-2 flex-wrap">
                          <code className="font-mono font-bold text-primary">{lab.name}</code>
                          <Badge variant="secondary" className="text-xs">{lab.vmCount} VMs</Badge>
                          {lab.domains > 0 && (
                            <Badge variant="secondary" className="text-xs">{lab.domains} domain{lab.domains !== 1 ? "s" : ""}</Badge>
                          )}
                          {/* Incompatible takes priority over missing-templates */}
                          {!ludusOk && (
                            <Badge variant="secondary" className="text-xs gap-1 text-muted-foreground">
                              No Ludus provider
                            </Badge>
                          )}
                          {ludusOk && !tplOk && (
                            <Badge variant="destructive" className="text-xs gap-1">
                              <PackageX className="h-2.5 w-2.5" /> Missing templates
                            </Badge>
                          )}
                          {canSelect && (
                            <Badge variant="success" className="text-xs gap-1">
                              <PackageCheck className="h-2.5 w-2.5" /> Ready
                            </Badge>
                          )}
                          {!hotcloneSourceMode && (() => {
                            const readyForLab = findReadyGoadSourcesForLab(readyCatalog, lab.name)
                            return readyForLab.length > 0 ? (
                              <HotcloneReadyBadge detail={describeReadyExtensionSets(readyForLab)} />
                            ) : null
                          })()}
                        </div>
                        {lab.description && (
                          <p className="text-xs text-muted-foreground mt-1 line-clamp-1">{lab.description}</p>
                        )}
                        {!ludusOk ? (
                          <p className="text-xs text-muted-foreground mt-1.5">
                            No Ludus provider. This lab cannot be deployed here.
                          </p>
                        ) : (
                          <TemplateChips required={lab.requiredTemplates ?? []} builtNames={builtNames} allNames={allNames} routerOpts={routerGateOpts} />
                        )}
                      </div>
                      {isSelected && (
                        <Check className="h-5 w-5 text-primary flex-shrink-0 mt-0.5" />
                      )}
                    </div>
                  </button>
                )
              })}

              {catalog.labs.length === 0 && (
                <div className="text-center py-8 text-muted-foreground text-sm">
                  No labs found in <code className="text-primary">{catalog.goadPath}/ad/</code>
                </div>
              )}
            </div>
          ) : null}

          <div className="flex justify-end">
            <Button onClick={() => setStep(1)} disabled={!selectedLab || catalogLoading}>
              Next <ChevronRight className="h-4 w-4" />
            </Button>
          </div>

        </div>
      )}

      {/* Step 1: Extensions */}
      {step === 1 && (
        <div className="space-y-4">
          <div className="flex items-center justify-between">
            <p className="text-sm text-muted-foreground">
              Select optional extensions for <code className="text-primary font-mono">{selectedLab}</code>:
            </p>
            <Badge variant="secondary">{selectedExtensions.size} selected</Badge>
          </div>

          {!hotcloneSourceMode && labReadySources.length > 0 && (
            <div
              className={cn(
                "flex items-start gap-2.5 rounded-md border p-3 text-xs",
                hotcloneExtraExtensions.length > 0 ? statusSurface("warning") : statusSurface("info"),
                "text-foreground",
              )}
            >
              <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5" />
              <div className="space-y-0.5">
                {hotcloneExtraExtensions.length > 0 ? (
                  <>
                    <p className="font-medium">Extra extensions will take longer to deploy</p>
                    <p className="text-muted-foreground">
                      {hotcloneExtraExtensions.join(", ")} {hotcloneExtraExtensions.length === 1 ? "is" : "are"} not included in the Hot Clone source ({goadBestMatch?.source.label}).
                      LUX can still instant-clone the base lab first (~1 minute), then run GOAD to install the extra {hotcloneExtraExtensions.length === 1 ? "extension" : "extensions"}.
                    </p>
                  </>
                ) : (
                  <>
                    <p className="font-medium">Hot Clone Ready for {selectedLab}</p>
                    <p className="text-muted-foreground">
                      Ready sets: {describeReadyExtensionSets(labReadySources)}. Extensions marked &ldquo;In Hot Clone&rdquo; deploy immediately; selecting other extensions will install them after the clone finishes.
                    </p>
                  </>
                )}
              </div>
            </div>
          )}

          {compatExtensions.length === 0 ? (
            <div className="text-center py-8 text-muted-foreground text-sm">
              No extensions available for this lab
            </div>
          ) : (
            <div className="grid gap-2">
              {compatExtensions.map((ext) => {
                const tpl = checkTemplates(ext.requiredTemplates ?? [], builtNames, allNames, routerGateOpts)
                const ansibleReady = extensionAnsibleReady(ext)
                const missingAnsible = extensionMissingAnsible(ext)
                const canEnable =
                  tpl.ready &&
                  ansibleReady &&
                  !ansibleInstalledLoading
                const isSelected = selectedExtensions.has(ext.name)
                return (
                  <div
                    key={ext.name}
                    className={cn(
                      "flex items-start gap-3 p-3 rounded-lg border transition-all",
                      !canEnable && "opacity-50 cursor-not-allowed",
                      isSelected && canEnable
                        ? "border-primary bg-primary/5"
                        : canEnable
                        ? "border-border hover:border-primary/30 cursor-pointer"
                        : "border-border"
                    )}
                    onClick={() => canEnable && toggleExtension(ext.name)}
                  >
                    <Checkbox
                      checked={isSelected}
                      disabled={!canEnable}
                      onCheckedChange={() => canEnable && toggleExtension(ext.name)}
                      className="mt-0.5"
                    />
                    <div className="flex-1 min-w-0">
                      <div className="flex items-center gap-2 flex-wrap">
                        <Puzzle className="h-3.5 w-3.5 text-muted-foreground flex-shrink-0" />
                        <code className="font-mono text-xs font-medium text-primary">{ext.name}</code>
                        {ext.machines.length > 0 && (
                          <span className="text-xs text-muted-foreground">
                            +{ext.machines.length} VM{ext.machines.length !== 1 ? "s" : ""}
                          </span>
                        )}
                        {!hotcloneSourceMode && labReadySources.length > 0 && (() => {
                          const inAnyHotclone = labReadySources.some((s) => s.goadExtensions.includes(ext.name))
                          if (inAnyHotclone) {
                            return (
                              <Badge variant="outline" className={cn("text-[10px]", statusBadge("success"))}>
                                In Hot Clone
                              </Badge>
                            )
                          }
                          if (isSelected) {
                            return (
                              <Badge variant="outline" className={cn("text-[10px]", statusBadge("warning"))}>
                                Installs after clone (slower)
                              </Badge>
                            )
                          }
                          return (
                            <Badge variant="outline" className={cn("text-[10px]", statusBadge("neutral"))}>
                              Not in Hot Clone
                            </Badge>
                          )
                        })()}
                        {!canEnable && !tpl.ready && (ext.requiredTemplates ?? []).length > 0 && (
                          <Badge variant="destructive" className="text-xs gap-1">
                            <PackageX className="h-2.5 w-2.5" /> Missing templates
                          </Badge>
                        )}
                        {!canEnable && tpl.ready && missingAnsible.length > 0 && (
                          <Badge variant="destructive" className="text-xs gap-1">
                            <BookOpen className="h-2.5 w-2.5" /> Missing Ansible
                          </Badge>
                        )}
                      </div>
                      {ext.description && (
                        <p className="text-xs text-muted-foreground mt-0.5">{ext.description}</p>
                      )}
                      {ext.impact && (
                        <p className="text-xs text-muted-foreground/70 mt-0.5 italic">{ext.impact}</p>
                      )}
                      {(ext.requiredTemplates ?? []).length > 0 && (
                        <TemplateChips required={ext.requiredTemplates} builtNames={builtNames} allNames={allNames} routerOpts={routerGateOpts} />
                      )}
                      {missingAnsible.length > 0 && (
                        <p className="text-[10px] text-muted-foreground mt-1 font-mono">
                          Requires: {missingAnsible.join(", ")} — install on Review step or{" "}
                          <Link href="/ansible" className="text-primary underline underline-offset-2">
                            Ansible page
                          </Link>
                        </p>
                      )}
                    </div>
                  </div>
                )
              })}
            </div>
          )}

          <div className="flex justify-between">
            <Button variant="ghost" onClick={() => setStep(0)}>
              <ChevronLeft className="h-4 w-4" /> Back
            </Button>
            <Button onClick={() => setStep(2)}>
              Next <ChevronRight className="h-4 w-4" />
            </Button>
          </div>
        </div>
      )}

      {/* Step 2: Select Range */}
      {step === 2 && (
        <div className="space-y-4">
          <Card>
            <CardHeader><CardTitle className="text-sm">Target Range</CardTitle></CardHeader>
            {hotcloneSourceMode ? (
            <CardContent className="space-y-4">
              <div className="flex gap-2">
                <Button variant={rangeMode === "new" ? "default" : "outline"} size="sm"
                  onClick={() => setRangeMode("new")}>
                  Deploy a new range
                </Button>
                <Button variant={rangeMode === "existing" ? "default" : "outline"} size="sm"
                  onClick={() => setRangeMode("existing")}>
                  Convert an existing range
                </Button>
              </div>
              {rangeMode === "new" ? (
                <div className="space-y-3">
                  <p className="text-xs text-muted-foreground">
                    A new {sourceRangeTypeLabel("goad", selectedLab)} source range is deployed and kept running.
                    The two letters after HC name the lab.
                  </p>
                  <div className="flex items-center gap-2 rounded-lg border border-border bg-muted/30 px-3 py-2">
                    <Server className="h-3.5 w-3.5 text-muted-foreground flex-shrink-0" />
                    <code className="text-sm font-mono text-primary">{autoRangeId}</code>
                    <span className="text-xs text-muted-foreground">{sourceRangeTypeLabel("goad", selectedLab)}</span>
                    <Badge variant="secondary" className="ml-auto text-[10px]">new</Badge>
                  </div>
                </div>
              ) : (
                <ExistingRangePicker
                  id="goad-hotclone-existing-range"
                  kind="goad"
                  lab={selectedLab ?? undefined}
                  value={selectedExistingRange}
                  onChange={setSelectedExistingRange}
                  onEligibleChange={setExistingConversionEligible}
                />
              )}
            </CardContent>
            ) : (
            <CardContent className="space-y-4">
              <div className="flex gap-2">
                <Button variant={rangeMode === "new" ? "default" : "outline"} size="sm"
                  onClick={() => setRangeMode("new")}>
                  Create New Range
                </Button>
                <Button variant={rangeMode === "existing" ? "default" : "outline"} size="sm"
                  onClick={() => setRangeMode("existing")}>
                  Use Existing Range
                </Button>
              </div>

              <Separator />

              {rangeMode === "new" ? (
                <div className="space-y-3">
                  <p className="text-xs text-muted-foreground">
                    A new dedicated Ludus range will be created for this GOAD instance:
                  </p>
                  <div className="flex items-center gap-2 rounded-lg border border-border bg-muted/30 px-3 py-2">
                    <Server className="h-3.5 w-3.5 text-muted-foreground flex-shrink-0" />
                    <code className="text-sm font-mono text-primary">{autoRangeId}</code>
                    <Badge variant="secondary" className="ml-auto text-[10px]">new</Badge>
                  </div>
                </div>
              ) : (
                <div className="space-y-3">
                  <p className="text-xs text-muted-foreground">
                    Select the range to deploy this GOAD instance into:
                  </p>
                  {accessibleRanges.length === 0 ? (
                    <p className="text-sm text-muted-foreground">No accessible ranges found. Create a new one instead.</p>
                  ) : (
                    <div className="grid gap-2">
                      {accessibleRanges.map((r) => (
                        <button key={r.rangeID} onClick={() => setSelectedExistingRange(r.rangeID)}
                          className={cn(
                            "text-left p-3 rounded-lg border-2 transition-all",
                            selectedExistingRange === r.rangeID
                              ? "border-primary bg-primary/10"
                              : "border-border hover:border-primary/50"
                          )}>
                          <div className="flex items-center justify-between">
                            <code className="font-mono font-bold text-primary text-sm">{r.rangeID}</code>
                            <div className="flex items-center gap-2">
                              <Badge variant="secondary" className="text-[10px]">{r.accessType}</Badge>
                              {selectedExistingRange === r.rangeID && <Check className="h-4 w-4 text-primary" />}
                            </div>
                          </div>
                        </button>
                      ))}
                    </div>
                  )}
                  <Alert variant="destructive">
                    <AlertTriangle className="h-4 w-4" />
                    <AlertDescription className="text-xs space-y-1">
                      <p><strong>All existing VMs in the selected range will be destroyed.</strong></p>
                      <p>
                        GOAD runs <code className="font-mono">ludus range rm</code> on the target range before deploying,
                        which deletes every VM currently in it. The range itself is preserved.
                        Only choose an existing range if you are comfortable losing its current VMs.
                      </p>
                    </AlertDescription>
                  </Alert>
                </div>
              )}
            </CardContent>
            )}
          </Card>

          <div className="flex justify-between">
            <Button variant="ghost" onClick={() => setStep(1)}>
              <ChevronLeft className="h-4 w-4" /> Back
            </Button>
            <Button
              onClick={() => setStep(hotcloneSourceMode ? 4 : 3)}
              disabled={rangeMode === "existing" && (!selectedExistingRange || (!!hotcloneSourceMode && !existingConversionEligible))}
            >
              Next <ChevronRight className="h-4 w-4" />
            </Button>
          </div>
        </div>
      )}

      {/* Step 3: Network Rules */}
      {step === 3 && (
        <div className="space-y-4">
          <Card>
            <CardHeader>
              <CardTitle className="text-sm flex items-center gap-2">
                <Shield className="h-4 w-4" /> Firewall Rules
                <span className="text-xs text-muted-foreground font-normal">(optional)</span>
              </CardTitle>
              <p className="text-xs text-muted-foreground mt-1">
                Rules from the selected extensions and from the existing range are listed here, and the generated configuration shows that same list. Clearing every row writes an empty list and keeps the existing range&apos;s other network settings, including inter_vlan_default. An empty list does not accept all inter-VLAN traffic.
              </p>
            </CardHeader>
            <CardContent>
              {networkRulesLoading && networkRules.length === 0 ? (
                <div className="flex items-center gap-2 text-xs text-muted-foreground py-6 justify-center">
                  <Loader2 className="h-4 w-4 animate-spin" />
                  Loading firewall rules…
                </div>
              ) : (
                <NetworkRulesEditor
                  rules={networkRules}
                  onChange={(rules) => {
                    setNetworkRulesEdited(true)
                    setNetworkRules(rules)
                  }}
                  availableVlans={wizardVlans}
                  emptyMessage="No firewall rules in this list. An empty list keeps the existing range's other network settings, including inter_vlan_default, and does not accept all inter-VLAN traffic."
                />
              )}
              {configPreviewError && (
                <p className="text-[10px] text-status-error mt-2">{configPreviewError}</p>
              )}
            </CardContent>
          </Card>
          <div className="flex justify-between">
            <Button variant="ghost" onClick={() => setStep(2)}>
              <ChevronLeft className="h-4 w-4" /> Back
            </Button>
            <div className="flex gap-2">
              <Button variant="ghost" onClick={() => setStep(4)}>
                Skip <ChevronRight className="h-4 w-4" />
              </Button>
              <Button onClick={() => setStep(4)}>
                Next <ChevronRight className="h-4 w-4" />
              </Button>
            </div>
          </div>
        </div>
      )}

      {/* Step 4: Review & Deploy */}
      {step === 4 && hotcloneRequest && (
        <Card>
          <CardHeader className="pb-3">
            <CardTitle className="text-base">Deploying from Hot Clone</CardTitle>
            <p className="text-xs text-muted-foreground">{describeDeployTarget(hotcloneRequest)}</p>
          </CardHeader>
          <CardContent>
            <HotcloneDeployProgress
              request={hotcloneRequest}
              onSucceeded={handleHotcloneSucceeded}
              onClose={() => setHotcloneRequest(null)}
            />
          </CardContent>
        </Card>
      )}

      {step === 4 && !showTerminal && !hotcloneRequest && (
        <div className="space-y-4">
          <Card>
            <CardHeader className="pb-3">
              <CardTitle className="text-sm">Deployment Summary</CardTitle>
            </CardHeader>
            <CardContent className="space-y-3">
              <div className="flex items-center gap-3">
                <span className="text-xs text-muted-foreground w-24">Lab</span>
                <code className="font-mono text-sm font-bold text-primary">{selectedLab}</code>
                {labInfo && <Badge variant="secondary">{labInfo.vmCount} VMs</Badge>}
              </div>
              <div className="flex items-center gap-3">
                <span className="text-xs text-muted-foreground w-24">Range</span>
                <code className="font-mono text-sm text-primary">
                  {rangeMode === "existing" ? selectedExistingRange : autoRangeId}
                </code>
                <Badge variant="secondary" className="text-[10px]">
                  {rangeMode === "existing" ? "existing" : "new"}
                </Badge>
              </div>
              {existingInstanceInSelectedRange && (
                <div className="flex items-center gap-3">
                  <span className="text-xs text-muted-foreground w-24">Instance</span>
                  <code className="font-mono text-sm text-primary">{existingInstanceInSelectedRange}</code>
                  <Badge variant="info" className="text-[10px]">reuse</Badge>
                </div>
              )}
              <div className="flex items-center gap-3">
                <span className="text-xs text-muted-foreground w-24">Provider</span>
                <span className="text-sm">Ludus</span>
              </div>
              <div className="flex items-start gap-3">
                <span className="text-xs text-muted-foreground w-24 mt-0.5">Extensions</span>
                <div className="flex flex-wrap gap-1">
                  {selectedExtensions.size === 0 ? (
                    <span className="text-xs text-muted-foreground">None</span>
                  ) : (
                    Array.from(selectedExtensions).map((ext) => (
                      <Badge key={ext} variant="secondary" className="text-xs">{ext}</Badge>
                    ))
                  )}
                </div>
              </div>
              {labInfo?.description && (
                <div className="flex items-start gap-3">
                  <span className="text-xs text-muted-foreground w-24 mt-0.5">Description</span>
                  <span className="text-xs text-muted-foreground">{labInfo.description}</span>
                </div>
              )}
              <div className="flex items-center gap-3">
                <span className="text-xs text-muted-foreground w-24">GOAD Path</span>
                <code className="text-xs text-muted-foreground font-mono">{catalog?.goadPath}</code>
              </div>
              <div className="flex items-center gap-3">
                <span className="text-xs text-muted-foreground w-24">Firewall Rules</span>
                <div className="flex items-center gap-1.5">
                  <Shield className="h-3.5 w-3.5 text-muted-foreground" />
                  <span className="text-sm">
                    {reviewRuleCount > 0
                      ? `${reviewRuleCount} rule${reviewRuleCount !== 1 ? "s" : ""}`
                      : "None"}
                  </span>
                </div>
              </div>
              <Separator />
              <DeployAdvancedOptionsPanel
                selectedTags={selectedLudusDeployTags}
                onToggleTag={toggleLudusDeployTag}
                onClearTags={() => setSelectedLudusDeployTags([])}
                configYaml={reviewConfigYaml}
                selectedOnlyRoles={selectedLudusOnlyRoles}
                onSelectedOnlyRolesChange={setSelectedLudusOnlyRoles}
                customOnlyRolesPattern={customLudusOnlyRolesPattern}
                onCustomOnlyRolesPatternChange={setCustomLudusOnlyRolesPattern}
                expanded={showLudusDeployTagsPanel}
                onExpandedChange={setShowLudusDeployTagsPanel}
                helperContext="goad"
                displayTags={filterLudusDeployTags(selectedLudusDeployTags)}
              />
            </CardContent>
          </Card>

          <Card>
            <CardHeader className="pb-3">
              <div className="flex items-center justify-between gap-2 flex-wrap">
                <div>
                  <CardTitle className="text-sm flex items-center gap-1.5">
                    <FileCode2 className="h-3.5 w-3.5 text-primary" />
                    Generated Configuration
                  </CardTitle>
                  <p className="text-xs text-muted-foreground mt-1">
                    Edit the generated config before deploy if you need to.
                  </p>
                </div>
                <div className="flex items-center gap-1.5">
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className="h-7 text-xs gap-1"
                    disabled={configPreviewLoading || !configYamlDirty}
                    onClick={() => setReviewConfigYaml(generatedConfigYaml)}
                  >
                    <RotateCcw className="h-3.5 w-3.5" />
                    Reset
                  </Button>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className="h-7 text-xs gap-1"
                    disabled={configPreviewLoading}
                    onClick={() => void loadConfigPreview()}
                  >
                    <RefreshCw className={cn("h-3.5 w-3.5", configPreviewLoading && "animate-spin")} />
                    Reload preview
                  </Button>
                </div>
              </div>
            </CardHeader>
            <CardContent className="space-y-2">
              {configPreviewLoading && (
                <div className="flex items-center gap-2 text-xs text-muted-foreground py-4 justify-center">
                  <Loader2 className="h-4 w-4 animate-spin" />
                  Generating configuration preview…
                </div>
              )}
              {configPreviewError && !configPreviewLoading && (
                <Alert variant="destructive">
                  <AlertTriangle className="h-4 w-4" />
                  <AlertDescription className="text-xs space-y-2">
                    <p>{configPreviewError}</p>
                    <Button type="button" size="sm" variant="outline" onClick={() => void loadConfigPreview()}>
                      Retry
                    </Button>
                  </AlertDescription>
                </Alert>
              )}
              {!configPreviewLoading && !configPreviewError && (
                <>
                  {configYamlDirty && (
                    <p className="text-[10px] text-amber-600">
                      Configuration modified from generated preview — your edits will be applied on deploy.
                    </p>
                  )}
                  {!yamlValidation.valid && reviewConfigYaml.trim() && (
                    <p className="text-[10px] text-status-error">{yamlValidation.error}</p>
                  )}
                  <RangeIdYamlHostnameNote yaml={reviewConfigYaml} />
                  <YamlEditor
                    value={reviewConfigYaml}
                    onChange={setReviewConfigYaml}
                    height="320px"
                  />
                </>
              )}
            </CardContent>
          </Card>

          <GoadAnsibleDependenciesPanel
            configYaml={reviewConfigYaml}
            enabled={!configPreviewLoading && !configPreviewError && !!reviewConfigYaml.trim()}
            onReadyChange={onAnsibleReady}
          />

          {/* Template readiness summary */}
          {(() => {
            const allRequired = withRouterTemplateRequired(
              [
                ...(labInfo?.requiredTemplates ?? []),
                ...Array.from(selectedExtensions).flatMap(
                  (en) => catalog?.extensions.find((e) => e.name === en)?.requiredTemplates ?? []
                ),
              ],
              { ...routerGateOpts, registeredTemplates: allNames },
            )
            const unique = [...new Set(allRequired)]
            const summary = checkTemplates(unique, builtNames, allNames, routerGateOpts)
            return (
              <Card className={cn(
                "border",
                summary.ready ? "border-status-success/30" : "border-status-error/30"
              )}>
                <CardContent className="p-3 space-y-2">
                  <div className="flex items-center gap-2">
                    {summary.ready
                      ? <PackageCheck className="h-3.5 w-3.5 text-status-success flex-shrink-0" />
                      : <PackageX className="h-3.5 w-3.5 text-status-error flex-shrink-0" />}
                    <span className={cn("text-xs font-medium", summary.ready ? "text-status-success" : "text-status-error")}>
                      {summary.ready
                        ? "All required templates are built and ready"
                        : `${summary.missingAbsent.length + summary.missingUnbuilt.length} template${summary.missingAbsent.length + summary.missingUnbuilt.length !== 1 ? "s" : ""} not ready`}
                    </span>
                    <Link href="/templates" className="ml-auto text-[10px] text-primary/70 hover:text-primary underline underline-offset-2">
                      Manage Templates →
                    </Link>
                  </div>
                  <TemplateChips required={unique} builtNames={builtNames} allNames={allNames} routerOpts={routerGateOpts} />
                </CardContent>
              </Card>
            )
          })()}

          {hotcloneQuery && hotcloneAvailability?.source ? (
            <HotcloneDeployOption query={hotcloneQuery} selected={hotcloneSelected} onSelectedChange={setHotcloneSelected} />
          ) : !hotcloneSourceMode && goadBestMatch ? (
            <div className={cn("rounded-lg border p-3.5 space-y-2", statusSurface(hotcloneSelected ? "warning" : "info"), "text-foreground")}>
              <label className="flex items-start gap-2.5 cursor-pointer">
                <Checkbox
                  checked={hotcloneSelected}
                  onCheckedChange={(v) => setHotcloneSelected(Boolean(v))}
                  className="mt-0.5"
                />
                <div className="space-y-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-sm font-medium">
                      Deploy from Hot Clone ({goadBestMatch.source.label}) + extra extensions
                    </span>
                    <HotcloneReadyBadge detail={`${goadBestMatch.source.vmCount} VMs`} />
                  </div>
                  <p className="text-xs text-muted-foreground">
                    Instant-clones the base lab in about a minute, then runs GOAD to install{" "}
                    <span className="font-mono">{hotcloneExtraExtensions.join(", ")}</span>. Adding extra extensions takes longer than a pure Hot Clone deploy.
                  </p>
                </div>
              </label>
            </div>
          ) : hotcloneQuery ? (
            <HotcloneDeployOption query={hotcloneQuery} selected={hotcloneSelected} onSelectedChange={setHotcloneSelected} />
          ) : null}

          {hotcloneSourceMode && rangeMode === "existing" ? (
            <Alert>
              <AlertDescription className="text-xs">
                Range <code className="font-mono">{selectedExistingRange}</code> will be full-cloned into a fresh{" "}
                <code className="font-mono">HC*</code> Hot Clone source owned by <code className="font-mono">hotclone</code>,
                with its guests re-addressed and GOAD workspace cloned. The original range is left untouched.
              </AlertDescription>
            </Alert>
          ) : rangeMode === "existing" ? (
            <Alert variant="destructive">
              <AlertTriangle className="h-4 w-4" />
              <AlertDescription className="text-xs space-y-1">
                <p>
                  <strong>All existing VMs in range <code className="font-mono">{selectedExistingRange}</code> will be permanently destroyed</strong> before deployment begins.
                </p>
                {existingInstanceInSelectedRange ? (
                  <p>
                    Instance <code className="font-mono">{existingInstanceInSelectedRange}</code> will be <strong>re-deployed</strong> in-place —
                    its lab configuration and inventory files will be overwritten with the new selection.
                    The instance ID is preserved. This cannot be undone.
                  </p>
                ) : (
                  <p>
                    A new GOAD instance will be created in range <code className="font-mono">{selectedExistingRange}</code>.
                    The range itself is not deleted. This cannot be undone.
                  </p>
                )}
              </AlertDescription>
            </Alert>
          ) : (
            <Alert variant="warning">
              <AlertTriangle className="h-4 w-4" />
              <AlertDescription className="text-xs">
                This will create a new Ludus range and deploy {labInfo?.vmCount ?? "multiple"} VMs
                to <code className="font-mono">{autoRangeId}</code>.
              </AlertDescription>
            </Alert>
          )}

          <div className="flex justify-between">
            <Button variant="ghost" onClick={() => setStep(hotcloneSourceMode ? 2 : 3)}>
              <ChevronLeft className="h-4 w-4" /> Back
            </Button>
            <Button
              onClick={handleDeploy}
              disabled={
                autoDeploy != null ||
                isRunning ||
                creatingRange ||
                clearingRange ||
                (!hotcloneChosen &&
                  !(hotcloneSourceMode && rangeMode === "existing") &&
                  (configPreviewLoading ||
                    !!configPreviewError ||
                    !yamlValidation.valid ||
                    !reviewConfigYaml.trim() ||
                    !ansibleDepsReady ||
                    !routerTemplateReady))
              }
              className="min-w-36"
            >
              {creatingRange
                ? <><Loader2 className="h-4 w-4 animate-spin" /> Creating range...</>
                : clearingRange
                ? <><Loader2 className="h-4 w-4 animate-spin" /> Clearing VMs...</>
                : hotcloneChosen
                ? <><Play className="h-4 w-4" /> Deploy from Hot Clone</>
                : hotcloneSourceMode && rangeMode === "existing"
                ? "Convert to source"
                : <><Play className="h-4 w-4" /> Deploy Instance</>}
            </Button>
          </div>
        </div>
      )}

      {/* ── Side-by-side terminal view ─────────────────────────────────── */}
      {step === 4 && showTerminal && (
        <>
          {/* Redirect notice */}
          <div className="flex items-center gap-2 rounded-md border border-primary/30 bg-primary/5 px-3 py-2 flex-shrink-0">
            <Loader2 className="h-3.5 w-3.5 animate-spin text-primary flex-shrink-0" />
            <p className="text-xs text-muted-foreground">
              Deployment is running in the background.
              You will be <strong className="text-foreground">automatically redirected</strong> to the GOAD instance&apos;s Deploy Status page as soon as the instance is detected.
            </p>
          </div>

          {/* Status bar */}
          <div className="flex items-center justify-between flex-shrink-0">
            <div className="flex items-center gap-3 text-sm flex-wrap">
              {(isRunning || clearingRange || creatingRange) && <Loader2 className="h-4 w-4 animate-spin text-primary" />}
              <span className="text-muted-foreground">
                {clearingRange
                  ? <>Clearing VMs from range <code className="text-primary font-mono">{dedicatedRangeId}</code>…</>
                  : <>Deploying <code className="text-primary font-mono">{selectedLab}</code></>}
              </span>
              {dedicatedRangeId && (
                <Badge variant="success" className="gap-1">
                  <Server className="h-3 w-3" /> range: {dedicatedRangeId}
                </Badge>
              )}
              {/* VM clearing phase */}
              {clearingRange && (
                <Badge variant="warning" className="gap-1">
                  <Server className="h-3 w-3" /> Clearing existing VMs
                </Badge>
              )}
              {/* Range deploy phase indicator */}
              {!clearingRange && isRangeStreaming && (
                <Badge variant="warning" className="gap-1">
                  <Server className="h-3 w-3" /> Provisioning VMs
                </Badge>
              )}
              {!isRangeStreaming && rangeState === "SUCCESS" && (
                <Badge variant="success" className="gap-1">
                  <Server className="h-3 w-3" /> VMs Ready
                </Badge>
              )}
              {!isRangeStreaming && rangeState && rangeState !== "SUCCESS" && rangeLogLines.length > 0 && (
                <Badge variant="secondary" className="gap-1">
                  <Server className="h-3 w-3" /> {rangeState}
                </Badge>
              )}
              {exitCode !== null && (exitCode === 0
                ? <Badge variant="success">GOAD Complete</Badge>
                : <Badge variant="destructive">GOAD Failed (exit {exitCode})</Badge>
              )}
            </div>
            <div className="flex gap-2">
              {isRunning && (
                <Button size="sm" variant="destructive" onClick={handleStop}>
                  <StopCircle className="h-3.5 w-3.5" /> Stop
                </Button>
              )}
              {exitCode === 0 && (
                <Button size="sm" asChild>
                  <Link href="/goad"><Terminal className="h-3.5 w-3.5" /> View All Labs</Link>
                </Button>
              )}
            </div>
          </div>

          {/* Side-by-side panels */}
          <div className="grid grid-cols-2 gap-3 flex-1 min-h-0">
            {/* Left: Ludus Range Logs */}
            <GoadTerminal
              lines={rangeLogLines}
              onClear={clearRangeLogs}
              onRefresh={(dedicatedRangeId ?? activeRangeId) ? handleRefreshRangeLogs : undefined}
              refreshLoading={rangeLogRefreshBusy}
              label={`Range Logs — Ludus VM Deploy${isRangeStreaming ? " (live)" : rangeState ? ` · ${rangeState}` : ""}`}
              className="flex flex-col min-h-0 h-full"
            />

            {/* Right: GOAD Logs */}
            <GoadTerminal
              lines={lines}
              onClear={clear}
              label={`GOAD Logs — ${selectedLab ?? ""}${isRunning ? " (running)" : exitCode !== null ? ` · exit ${exitCode}` : ""}`}
              className="flex flex-col min-h-0 h-full"
            />
          </div>
        </>
      )}
    </div>
  )
}
