"use client"

import { useState, useEffect, useCallback, useMemo, useRef } from "react"
import { previewSlice, ShowAllBar } from "@/components/ui/show-all-bar"
import dynamic from "next/dynamic"
import { useRouter } from "next/navigation"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import Link from "next/link"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import { Button } from "@/components/ui/button"
import { Badge } from "@/components/ui/badge"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Checkbox } from "@/components/ui/checkbox"
import { Alert, AlertDescription } from "@/components/ui/alert"
import { Separator } from "@/components/ui/separator"
import {
  ArrowLeft,
  ChevronRight,
  ChevronLeft,
  Check,
  Loader2,
  Plus,
  Trash2,
  Server,
  HardDrive,
  Cpu,
  MemoryStick,
  Network,
  Play,
  AlertTriangle,
  Settings2,
  Info,
  FileCode2,
  Shield,
  Package,
  RotateCcw,
  Terminal,
  Workflow,
  Zap,
} from "lucide-react"
import { YamlEditor } from "@/components/range/yaml-editor"
import { validateGoadConfigYaml } from "@/lib/goad/goad-preview-config"
import { ludusApi, pruneKnownHosts } from "@/lib/ui/api"
import {
  isRouterTemplateReadyForDeploy,
  requiredRouterTemplateName,
} from "@/lib/ludus/ludus-router-template"
import { BlueprintDependenciesPanel } from "@/components/blueprints/blueprint-dependencies-panel"
import { HostCapacityBanner } from "@/components/host-resources/host-capacity-banner"
import { estimateRangeConfigResources } from "@/lib/proxmox/host-capacity"
import { checkBlueprintDependencies } from "@/lib/blueprints/blueprint-dependency-service"
import { applyBlueprintToRange } from "@/lib/blueprints/blueprint-apply"
import { substituteRangeIdInConfig } from "@/lib/templates/range-config-templates"
import { BLANK_RANGE_YAML } from "@/lib/range/range-builder-document"
import { registerLuxDeployTagRun } from "@/lib/lux/register-lux-deploy-tag-run"
import { queryKeys } from "@/lib/ui/query-keys"
import { STALE } from "@/lib/ui/query-client"
import { useRange } from "@/lib/range/range-context"
import { useEffectiveScopeTag } from "@/lib/session/effective-scope-context"
import { useScopeGeneration } from "@/hooks/use-scope-generation"
import { useToast } from "@/hooks/use-toast"
import { tryToastLudusSlowHttpError } from "@/lib/ludus/ludus-timeout-ui"
import { cn, extractArray } from "@/lib/core/utils"
import { consolidateBlueprintList } from "@/lib/blueprints/blueprint-list-consolidate"
import { normalizeBlueprintList } from "@/lib/blueprints/blueprint-list-normalize"
import type { TemplateObject, RangeObject, BlueprintListItem } from "@/lib/core/types"
import { NetworkRulesEditor } from "@/components/range/network-rules-editor"
import { type NetworkRule, extractNetworkRules } from "@/lib/range/network-rules"
import {
  type VMEntry,
  defaultsForTemplate,
  generateYaml,
  inferOS,
  parseConfigYaml,
} from "@/lib/range/range-vm-wizard"
import { clampHostnameDraft, hostnameWithoutRangeId, stripRangeIdHostnames } from "@/lib/range/hostname-range-id"
import { RangeIdHostnameNote, RangeIdYamlHostnameNote } from "@/components/range/range-id-hostname-note"
import {
  ensureUserDefinedRolesTag,
  resolveDeployOnlyRoles,
} from "@/lib/ludus/ludus-deploy-only-roles"
import { DeployAdvancedOptionsPanel } from "@/components/range/deploy-advanced-options-panel"
import { HotcloneDeployOption, useHotcloneAvailability } from "@/components/hotclone/hotclone-deploy-option"
import { HotcloneDeployDialog } from "@/components/hotclone/hotclone-deploy-dialog"
import { HotcloneReadyBadge, useHotcloneReadyCatalog } from "@/components/hotclone/hotclone-ready-catalog"
import { HotcloneReadyWizard } from "@/components/hotclone/hotclone-ready-wizard"
import { findReadyBlueprintSource } from "@/lib/hotclone/ready-match"
import { deployRequestForRangeWizard } from "@/lib/hotclone/deploy-request"
import { statusBadge } from "@/lib/ui/status-colors"
import type { HotcloneDeployRequest } from "@/lib/hotclone/types"

// The GOAD wizard is large and only one of the config methods, so load it when chosen.
const NewGoadInstancePageClient = dynamic(
  () => import("@/app/goad/new/_new").then((mod) => mod.NewGoadInstancePageClient),
  {
    loading: () => (
      <div role="status" className="flex items-center justify-center gap-2 py-12 text-sm text-muted-foreground">
        <Loader2 className="h-4 w-4 animate-spin" />
        Loading the GOAD wizard…
      </div>
    ),
  },
)

// Config Method is first. Target Range follows for Wizard, YAML, Blueprint, and Range Builder.
// From GOAD keeps the GOAD wizard's own steps, including its range choice.
const WIZARD_STEPS = ["Config Method", "Select Range", "Configure VMs", "Domain Setup", "Network Rules", "Review & Deploy"]
const YAML_STEPS   = ["Config Method", "Select Range", "YAML Config", "Review & Deploy"]
const BLUEPRINT_STEPS = ["Config Method", "Select Range", "Choose Blueprint", "Review & Deploy"]
const BUILDER_STEPS = ["Config Method", "Select Range"]

// step 0 : Config Method
// step 1 : Target Range (Wizard, YAML, Blueprint)
//
// Wizard path:
// step 2 : Configure VMs
// step 3 : Domain Setup
// step 4 : Network Rules
// step 5 : Review & Deploy
//
// YAML path:
// step 2 : YAML Config
// step 3 : Review & Deploy
//
// Blueprint path:
// step 2 : Choose Blueprint
// step 3 : Review & Deploy
//
// GOAD path: the embedded wizard owns Select Lab, Extensions, Range, Network, Review.

export function NewRangePageClient() {
  // The embedded GOAD wizard switches to hotclone itself and must keep its state.
  const goadWizardOpenRef = useRef(false)
  const { id } = useScopeGeneration((tag) => goadWizardOpenRef.current && tag.toLowerCase().endsWith("|hotclone"))
  return <NewRangePage key={id} goadWizardOpenRef={goadWizardOpenRef} />
}

function NewRangePage({ goadWizardOpenRef }: { goadWizardOpenRef: { current: boolean } }) {
  const router = useRouter()
  const queryClient = useQueryClient()
  const { toast } = useToast()
  const { ranges: accessibleRanges, selectedRangeId, refreshRanges, selectRange } = useRange()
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
  const { data: goadEnabled = true } = useQuery({
    queryKey: ["settings", "goadEnabled", scopeTag],
    queryFn: async () => {
      const res = await fetch("/api/settings")
      if (!res.ok) return true
      const body = (await res.json()) as { goadEnabled?: boolean }
      return body.goadEnabled !== false
    },
    staleTime: STALE.long,
  })
  const [step, setStep] = useState(0)
  const [showAllBlueprints, setShowAllBlueprints] = useState(false)
  const [showAllTemplates, setShowAllTemplates] = useState(false)

  // ── Config method (chosen on step 0) ────────────────────────────────────────
  const [configMethod, setConfigMethod] = useState<"hotclone" | "wizard" | "yaml" | "blueprint" | "builder" | "goad" | null>(null)
  useEffect(() => {
    goadWizardOpenRef.current = configMethod === "goad"
  }, [configMethod, goadWizardOpenRef])
  const readyCatalogQuery = useHotcloneReadyCatalog(true)
  const readyCatalog = readyCatalogQuery.data ?? null
  const readyCount = readyCatalog?.pluginReady ? readyCatalog.items.length : 0
  const readyBadge = (() => {
    if (readyCatalogQuery.isPending && !readyCatalog) {
      return { label: "Checking…", tone: "neutral" as const }
    }
    if (readyCatalogQuery.isError && !readyCatalog) {
      return { label: "Unavailable", tone: "warning" as const }
    }
    if (readyCatalog && !readyCatalog.pluginReady && readyCatalog.items.length > 0) {
      return { label: "Plugin unavailable", tone: "warning" as const }
    }
    if (readyCount > 0) {
      return { label: `${readyCount} ready`, tone: "success" as const }
    }
    return { label: "None ready", tone: "neutral" as const }
  })()

  // ── Step 1: Range selection ──────────────────────────────────────────────────
  const [mode, setMode] = useState<"existing" | "new">("existing")
  const [rangeName, setRangeName] = useState("")
  const [rangeId, setRangeId] = useState("")
  const [rangeDesc, setRangeDesc] = useState("")
  const [creating, setCreating] = useState(false)
  const [rangeCreated, setRangeCreated] = useState(false)
  const [selectedExistingRange, setSelectedExistingRange] = useState(selectedRangeId || "")
  const [loadingExistingConfig, setLoadingExistingConfig] = useState(false)
  const [allRanges, setAllRanges] = useState<RangeObject[]>([])
  /** Server-derived next 10.N.* octet (uses /range/all + root key when configured). */
  const [ipPlan, setIpPlan] = useState<{ nextRangeNumber: number; globalPlan: boolean } | null>(null)

  // ── Wizard step 2: Templates + VMs ──────────────────────────────────────────
  const [templates, setTemplates] = useState<TemplateObject[]>([])
  const [templatesLoading, setTemplatesLoading] = useState(true)
  const [vms, setVms] = useState<VMEntry[]>([])
  const [rangeVlan, setRangeVlan] = useState(10)

  // ── Wizard step 3: Domain ────────────────────────────────────────────────────
  const [enableDomain, setEnableDomain] = useState(false)
  const [domainFqdn, setDomainFqdn] = useState("ludus.network")

  // ── Wizard step 4: Network Rules ─────────────────────────────────────────────
  const [networkRules, setNetworkRules] = useState<NetworkRule[]>([])
  const wizardVlans = useMemo(
    () => [...new Set(vms.map((v) => v.vlan))].sort((a, b) => a - b),
    [vms]
  )

  // ── Wizard / blueprint Review: deploy tags + only-roles ─────────────────────
  const [selectedTags, setSelectedTags] = useState<string[]>([])
  const [selectedOnlyRoles, setSelectedOnlyRoles] = useState<string[]>([])
  const [customOnlyRolesPattern, setCustomOnlyRolesPattern] = useState("")
  const [showAdvancedDeployOptions, setShowAdvancedDeployOptions] = useState(false)

  // ── YAML step 2: raw config ──────────────────────────────────────────────────
  // Pre-populated from the existing range config when handleUseExisting runs.
  // For new ranges, starts empty so the user types/pastes.
  const [yamlConfig, setYamlConfig] = useState("")
  const [reviewConfigYaml, setReviewConfigYaml] = useState("")
  const [reviewConfigEdited, setReviewConfigEdited] = useState(false)

  // ── Blueprint step 2 ───────────────────────────────────────────────────────
  const [blueprints, setBlueprints] = useState<BlueprintListItem[]>([])
  const [blueprintsLoading, setBlueprintsLoading] = useState(false)
  const [selectedBlueprintId, setSelectedBlueprintId] = useState("")
  const [blueprintPreviewYaml, setBlueprintPreviewYaml] = useState("")
  const [reviewBlueprintYaml, setReviewBlueprintYaml] = useState("")
  const [reviewBlueprintEdited, setReviewBlueprintEdited] = useState(false)
  const [loadingBlueprintPreview, setLoadingBlueprintPreview] = useState(false)
  const [blueprintDepsReady, setBlueprintDepsReady] = useState(false)

  // ── Blueprint review: deploy from a Hot Clone instead of the Ludus deploy ──
  const [hotcloneSelected, setHotcloneSelected] = useState(false)
  const [hotcloneRequest, setHotcloneRequest] = useState<HotcloneDeployRequest | null>(null)
  const hotcloneAvailability = useHotcloneAvailability(
    configMethod === "blueprint" && selectedBlueprintId ? { kind: "blueprint", blueprintId: selectedBlueprintId } : null,
  )
  const hotcloneSource = hotcloneAvailability?.source ?? null
  const hotcloneChosen = configMethod === "blueprint" && hotcloneSelected && hotcloneSource != null

  // ── Shared deploy state ──────────────────────────────────────────────────────
  const [deploying, setDeploying] = useState(false)
  const [deployResult, setDeployResult] = useState<"success" | "error" | null>(null)
  const [deployStatus, setDeployStatus] = useState("")
  const [deletingVMs, setDeletingVMs] = useState(false)

  // Auto-generate rangeId from name
  useEffect(() => {
    if (!rangeCreated) {
      const raw = rangeName.replace(/[^A-Za-z0-9]/g, "-").replace(/^[^A-Za-z]+/, "").replace(/-+/g, "-").replace(/-$/, "").slice(0, 20)
      setRangeId(raw)
    }
  }, [rangeName, rangeCreated])

  useEffect(() => {
    ludusApi.listTemplates().then((res) => {
      const built = extractArray<TemplateObject>(res.data as unknown)
        .filter((t) => t.built)
        .sort((a, b) => a.name.localeCompare(b.name))
      setTemplates(built)
      setTemplatesLoading(false)
    })
    ludusApi.getRanges().then((res) => {
      if (res.data) setAllRanges(Array.isArray(res.data) ? res.data : [res.data])
    })
    const ipPlanController = new AbortController()
    const ipPlanTimeout = setTimeout(() => ipPlanController.abort(), 12_000)
    fetch("/api/range/ip-plan", { credentials: "include", signal: ipPlanController.signal })
      .then((r) => (r.ok ? r.json() : null))
      .then((data: { nextRangeNumber?: number; globalPlan?: boolean } | null) => {
        if (data && typeof data.nextRangeNumber === "number") {
          setIpPlan({ nextRangeNumber: data.nextRangeNumber, globalPlan: !!data.globalPlan })
        }
      })
      .catch(() => { /* timeout or network — keep client-side estimate from getRanges */ })
      .finally(() => clearTimeout(ipPlanTimeout))
  }, [])

  useEffect(() => {
    if (configMethod !== "blueprint" || step < 2) return
    setBlueprintsLoading(true)
    ludusApi.listBlueprints()
      .then((res) => {
        const list = normalizeBlueprintList(res.data as unknown)
          .sort((a, b) => (a.id || a.blueprintID || "").localeCompare(b.id || b.blueprintID || ""))
        setBlueprints(list)
      })
      .finally(() => setBlueprintsLoading(false))
  }, [configMethod, step])

  useEffect(() => {
    if (configMethod !== "blueprint" || !selectedBlueprintId) {
      setBlueprintPreviewYaml("")
      return
    }
    setLoadingBlueprintPreview(true)
    ludusApi.getBlueprintConfig(selectedBlueprintId)
      .then((res) => {
        if (res.error || !res.data) {
          setBlueprintPreviewYaml("")
          return
        }
        const raw = res.data as unknown
        const yaml =
          (raw as { result?: string })?.result ??
          (typeof raw === "string" ? raw : JSON.stringify(raw, null, 2))
        setBlueprintPreviewYaml(yaml)
      })
      .finally(() => setLoadingBlueprintPreview(false))
  }, [configMethod, selectedBlueprintId])

  useEffect(() => {
    setBlueprintDepsReady(false)
    setReviewBlueprintEdited(false)
    setShowAdvancedDeployOptions(false)
  }, [selectedBlueprintId])

  useEffect(() => {
    if (configMethod !== "blueprint" || reviewBlueprintEdited) return
    setReviewBlueprintYaml(blueprintPreviewYaml)
  }, [configMethod, blueprintPreviewYaml, reviewBlueprintEdited])

  useEffect(() => {
    setShowAdvancedDeployOptions(false)
    setSelectedTags([])
    setSelectedOnlyRoles([])
    setCustomOnlyRolesPattern("")
  }, [configMethod])

  const usedVlans = useMemo(() => {
    const vlans = new Set<number>()
    for (const r of allRanges) {
      if (mode === "existing" && r.rangeID === selectedExistingRange) continue
      const rVms = r.VMs || r.vms || []
      for (const vm of rVms) {
        const ipParts = vm.ip?.split(".")
        if (ipParts?.length === 4) vlans.add(parseInt(ipParts[2]))
      }
    }
    return vlans
  }, [allRanges, mode, selectedExistingRange])

  const existingRangeData = useMemo(() => {
    if (!selectedExistingRange) return null
    return allRanges.find((r) => r.rangeID === selectedExistingRange) ?? null
  }, [allRanges, selectedExistingRange])

  const existingDeployedVMs = useMemo(
    () => existingRangeData?.VMs || (existingRangeData as (RangeObject & { vms?: RangeObject["VMs"] }) | null)?.vms || [],
    [existingRangeData]
  )

  const existingDeployedVlans = useMemo(() => {
    const vlans = new Set<number>()
    for (const vm of existingDeployedVMs) {
      const parts = vm.ip?.split(".")
      if (parts?.length === 4) {
        const v = parseInt(parts[2])
        if (!isNaN(v)) vlans.add(v)
      }
    }
    return vlans
  }, [existingDeployedVMs])

  const willDestroyExistingVMs =
    mode === "existing" &&
    existingDeployedVMs.length > 0 &&
    existingDeployedVlans.has(rangeVlan)

  useEffect(() => {
    if (mode !== "new" || usedVlans.size === 0 || vms.length > 0) return
    let v = 10
    while (usedVlans.has(v) && v < 250) v++
    setRangeVlan(v)
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [usedVlans, mode])

  const clientNextRangeNumber = useMemo(() => {
    const used = new Set(allRanges.map((r) => r.rangeNumber).filter((n) => typeof n === "number" && n > 0))
    let n = 1
    while (used.has(n) && n < 254) n++
    return n
  }, [allRanges])

  const nextRangeNumber = ipPlan !== null ? ipPlan.nextRangeNumber : clientNextRangeNumber

  const usedRangeIds = useMemo(() => new Set(allRanges.map((r) => r.rangeID).filter(Boolean)), [allRanges])

  const displayRangeNumber = useMemo((): number | string => {
    if (mode === "existing" && existingRangeData?.rangeNumber != null) return existingRangeData.rangeNumber
    if (mode === "new") return nextRangeNumber
    return "?"
  }, [mode, existingRangeData, nextRangeNumber])

  const effectiveRangeId = mode === "existing" ? selectedExistingRange : rangeId

  // ── VM helpers ───────────────────────────────────────────────────────────────

  const addVM = useCallback((template: string) => {
    setVms((prev) => {
      const newVm = defaultsForTemplate(template)
      return [...prev, { ...newVm, vlan: rangeVlan, ipLastOctet: 10 + prev.length }]
    })
  }, [rangeVlan])

  const removeVM = useCallback((id: string) => {
    setVms((prev) => {
      const filtered = prev.filter((v) => v.id !== id)
      return filtered.map((v, i) => ({ ...v, ipLastOctet: 10 + i }))
    })
  }, [])

  const handleRangeVlanChange = useCallback((vlan: number) => {
    setRangeVlan(vlan)
    setVms((prev) => prev.map((v) => ({ ...v, vlan })))
  }, [])

  const updateVM = useCallback((id: string, patch: Partial<VMEntry>) => {
    setVms((prev) => prev.map((v) => {
      if (v.id !== id) return v
      const updated = { ...v, ...patch }
      if ("hostname" in patch) updated.vmName = `{{ range_id }}-${hostnameWithoutRangeId(patch.hostname ?? "")}`
      return updated
    }))
  }, [])

  // ── Step 0 → Step 1 handlers ─────────────────────────────────────────────────

  /**
   * Called when "Next" is pressed for an existing range.
   * Fetches the range's YAML upfront so it is ready for both Wizard (parsed into
   * VMEntry[]) and YAML mode (raw text) — no extra button click required on step 2.
   */
  const openRangeBuilder = (id: string) => {
    if (!id) return
    selectRange(id)
    router.push("/range/builder")
  }

  const handleUseExisting = async () => {
    if (!selectedExistingRange) return
    if (configMethod === "builder") {
      openRangeBuilder(selectedExistingRange)
      return
    }
    setLoadingExistingConfig(true)
    try {
      const res = await ludusApi.getRangeConfig(selectedExistingRange)
      const yamlText = typeof res.data === "string" ? res.data : res.data?.result || ""
      if (yamlText) {
        // Store raw text for YAML mode
        setYamlConfig(yamlText)
        // Also parse for Wizard mode
        const parsed = parseConfigYaml(yamlText)
        if (parsed.length > 0) {
          setVms(parsed)
          if (parsed[0]?.vlan) setRangeVlan(parsed[0].vlan)
        }
        // Pre-populate network rules from existing config
        setNetworkRules(extractNetworkRules(yamlText))
      }
    } catch (err) {
      console.warn("[range-new] failed to load existing config:", (err as Error).message)
    }
    setLoadingExistingConfig(false)
    setStep(2)
  }

  const handleCreateRange = async () => {
    if (!rangeName || !rangeId) return
    if (usedRangeIds.has(rangeId)) {
      toast({ title: "Range ID conflict", description: `"${rangeId}" is already in use. Choose a different ID.`, variant: "destructive" })
      return
    }
    setCreating(true)
    try {
      const result = await ludusApi.createRange({
        name: rangeName,
        rangeID: rangeId,
        description: rangeDesc || undefined,
      })
      if (result.error) {
        toast({ title: "Failed to create range", description: result.error, variant: "destructive" })
        setCreating(false)
        return
      }
      setRangeCreated(true)
      await refreshRanges()
      toast({ title: "Range created", description: `Range ${rangeId} created successfully` })
      if (configMethod === "builder") {
        try {
          sessionStorage.setItem("lux-builder-blank", rangeId)
        } catch {
          /* the builder still opens the saved file */
        }
        try {
          await ludusApi.setRangeConfig(BLANK_RANGE_YAML, rangeId, true)
        } catch {
          /* a rejected empty file still opens blank; the draft keeps it */
        }
        openRangeBuilder(rangeId)
        setCreating(false)
        return
      }
      setStep(2)
    } catch (err) {
      toast({ title: "Error", description: (err as Error).message, variant: "destructive" })
    }
    setCreating(false)
  }

  const pickConfigMethod = (method: "hotclone" | "wizard" | "yaml" | "blueprint" | "builder" | "goad") => {
    setConfigMethod(method)
    setShowAdvancedDeployOptions(false)
    if (method === "goad" || method === "hotclone") {
      setStep(0)
      return
    }
    setStep(1)
  }

  const goToWizardReview = () => {
    setReviewConfigEdited(false)
    setReviewConfigYaml(wizardYaml)
    setStep(5)
  }

  // ── Domain role auto-assignment ──────────────────────────────────────────────

  useEffect(() => {
    if (!enableDomain) {
      setVms((prev) => prev.map((v) => ({ ...v, domainRole: "none" as const })))
      return
    }
    setVms((prev) => {
      let hasPrimaryDc = false
      return prev.map((v) => {
        if (!v.isWindows) return { ...v, domainRole: "none" as const }
        if (v.isServer && !hasPrimaryDc) { hasPrimaryDc = true; return { ...v, domainRole: "primary-dc" as const } }
        if (v.isServer) return { ...v, domainRole: "alt-dc" as const }
        return { ...v, domainRole: "member" as const }
      })
    })
  }, [enableDomain])

  const wizardYaml = useMemo(
    () => generateYaml(vms, enableDomain ? domainFqdn : null, networkRules),
    [vms, enableDomain, domainFqdn, networkRules]
  )

  const reviewConfigDirty =
    configMethod === "wizard" && reviewConfigEdited && reviewConfigYaml !== wizardYaml

  useEffect(() => {
    if (step !== 5 || configMethod !== "wizard" || reviewConfigEdited) return
    setReviewConfigYaml(wizardYaml)
  }, [step, configMethod, wizardYaml, reviewConfigEdited])

  const reviewBlueprintDirty =
    configMethod === "blueprint" && reviewBlueprintEdited && reviewBlueprintYaml !== blueprintPreviewYaml

  const wizardYamlValidation = useMemo(
    () => validateGoadConfigYaml(reviewConfigYaml),
    [reviewConfigYaml],
  )

  const toggleTag = (tag: string) =>
    setSelectedTags((prev) => prev.includes(tag) ? prev.filter((t) => t !== tag) : [...prev, tag])

  // ── Unified deploy ────────────────────────────────────────────────────────────
  // Wizard (step 5), YAML (step 3), and Blueprint (step 3) routes converge here.
  // configMethod determines which YAML to upload and whether tags apply.

  const handleDeploy = async () => {
    if (hotcloneChosen && hotcloneSource) {
      // The range step already created a new range, so it is an existing (empty) target by now.
      const targetMode = mode === "new" && !rangeCreated ? "new" : "existing"
      try {
        setHotcloneRequest(
          deployRequestForRangeWizard({
            sourceId: hotcloneSource.id,
            rangeMode: targetMode,
            rangeId: effectiveRangeId || "",
            name: rangeName,
            description: rangeDesc,
          }),
        )
      } catch (err) {
        toast({ title: "Cannot deploy from Hot Clone", description: (err as Error).message, variant: "destructive" })
      }
      return
    }

    setDeploying(true)
    setDeployResult(null)
    setDeployStatus("")

    const configToUpload = stripRangeIdHostnames(
      configMethod === "yaml"
        ? yamlConfig
        : configMethod === "wizard"
          ? reviewConfigYaml
          : wizardYaml,
    )

    if (configMethod === "wizard") {
      const yamlCheck = validateGoadConfigYaml(reviewConfigYaml)
      if (!yamlCheck.valid) {
        toast({
          variant: "destructive",
          title: "Invalid configuration YAML",
          description: yamlCheck.error,
        })
        setDeploying(false)
        setDeployStatus("")
        return
      }
    }

    const tplRes = await ludusApi.listTemplates()
    if (!tplRes.error) {
      const rows = extractArray<TemplateObject>(tplRes.data as unknown)
      const builtNames = new Set(rows.filter((t) => t.built).map((t) => t.name))
      const allNames = new Set(rows.map((t) => t.name))
      const routerReady = isRouterTemplateReadyForDeploy({
        builtNames,
        allNames,
        ludusVersion,
        configYaml: configToUpload,
      })
      if (!routerReady) {
        const required = requiredRouterTemplateName({
          ludusVersion,
          configYaml: configToUpload,
          registeredTemplates: allNames,
        })
        toast({
          variant: "destructive",
          title: "Router template required",
          description: `${required} must be Packer-built before any range deploy (Ludus router). Open Templates to add/build it.`,
        })
        setDeploying(false)
        setDeployStatus("")
        return
      }
    }

    try {
      if (mode === "existing" && existingDeployedVMs.length > 0) {
        setDeletingVMs(true)
        setDeployStatus("Destroying existing VMs…")
        const ipsForHosts = existingDeployedVMs
          .map((v) => v.ip)
          .filter((ip): ip is string => typeof ip === "string" && ip.trim() !== "")
        const delRes = await ludusApi.deleteRangeVMs(selectedExistingRange)
        if (delRes.error) {
          if (
            tryToastLudusSlowHttpError({
              toast,
              error: delRes.error,
              slowTitle: "Slow response from Ludus",
              onSlow: () => void refreshRanges(),
            })
          ) {
            setDeploying(false); setDeletingVMs(false); setDeployStatus("")
            return
          }
          toast({ title: "VM deletion failed", description: delRes.error, variant: "destructive" })
          setDeploying(false); setDeletingVMs(false); setDeployStatus("")
          return
        }
        if (ipsForHosts.length > 0) void pruneKnownHosts(ipsForHosts)
        const maxWait = 90_000, poll = 4_000, start = Date.now()
        while (Date.now() - start < maxWait) {
          await new Promise((r) => setTimeout(r, poll))
          const check = await ludusApi.getRanges()
          const updated = (Array.isArray(check.data) ? check.data : [])
            .find((r: RangeObject) => r.rangeID === selectedExistingRange)
          const remaining = (updated?.VMs || (updated as (RangeObject & { vms?: RangeObject["VMs"] }) | undefined)?.vms || []).length
          if (remaining === 0) break
          setDeployStatus(`Waiting for ${remaining} VM${remaining !== 1 ? "s" : ""} to be destroyed…`)
        }
        setDeletingVMs(false)
        setDeployStatus("Uploading configuration…")
      }

      if (configMethod === "blueprint") {
        if (!selectedBlueprintId) {
          toast({ title: "No blueprint selected", variant: "destructive" })
          setDeploying(false)
          setDeployStatus("")
          return
        }
        if (!blueprintDepsReady) {
          try {
            const depCheck = await checkBlueprintDependencies(selectedBlueprintId)
            if (!depCheck.ready) {
              toast({
                title: "Missing dependencies",
                description: "Install required Ansible items and build Packer templates before deploying.",
                variant: "destructive",
              })
              setDeploying(false)
              setDeployStatus("")
              return
            }
          } catch (err) {
            toast({
              title: "Could not verify dependencies",
              description: err instanceof Error ? err.message : String(err),
              variant: "destructive",
            })
            setDeploying(false)
            setDeployStatus("")
            return
          }
        }
        setDeployStatus("Applying blueprint…")
        const applyRes = await applyBlueprintToRange(
          selectedBlueprintId,
          effectiveRangeId || "",
          reviewBlueprintYaml || blueprintPreviewYaml,
        )
        if (!applyRes.ok) {
          if (
            tryToastLudusSlowHttpError({
              toast,
              error: applyRes.error ?? "Apply failed",
              slowTitle: "Slow response from Ludus",
              onSlow: () => {
                void refreshRanges()
                if (effectiveRangeId) {
                  void queryClient.invalidateQueries({ queryKey: queryKeys.rangeStatus(scopeTag, effectiveRangeId) })
                }
              },
            })
          ) {
            setDeployResult("error")
            setDeploying(false)
            setDeployStatus("")
            return
          }
          toast({ title: "Blueprint apply failed", description: applyRes.error ?? "Apply failed", variant: "destructive" })
          setDeploying(false)
          setDeployStatus("")
          return
        }
        if (reviewBlueprintEdited && applyRes.method !== "config" && reviewBlueprintYaml.trim() && effectiveRangeId) {
          setDeployStatus("Uploading edited configuration…")
          const yaml = substituteRangeIdInConfig(reviewBlueprintYaml, effectiveRangeId)
          const uploadRes = await ludusApi.setRangeConfig(yaml, effectiveRangeId)
          if (uploadRes.error) {
            toast({ title: "Config upload failed", description: uploadRes.error, variant: "destructive" })
            setDeploying(false)
            setDeployStatus("")
            return
          }
        }
      } else {
        const configRes = await ludusApi.setRangeConfig(configToUpload, effectiveRangeId || undefined)
        if (configRes.error) {
          toast({ title: "Config upload failed", description: configRes.error, variant: "destructive" })
          setDeploying(false)
          setDeployStatus("")
          return
        }
      }

      setDeployStatus("Starting deployment…")
      const appliesDeployOptions = configMethod === "wizard" || configMethod === "blueprint"
      const onlyRoles = appliesDeployOptions
        ? resolveDeployOnlyRoles(selectedOnlyRoles, customOnlyRolesPattern)
        : undefined
      const tags = appliesDeployOptions
        ? ensureUserDefinedRolesTag(
            selectedTags.length > 0 ? selectedTags : undefined,
            onlyRoles,
          )
        : undefined
      const tagRunAt = Date.now()
      const deployRes = await ludusApi.deployRange(
        tags,
        undefined,
        effectiveRangeId || undefined,
        undefined,
        onlyRoles,
      )
      if (!deployRes.error && effectiveRangeId && tags && tags.length > 0) {
        void registerLuxDeployTagRun(effectiveRangeId, tags, tagRunAt)
      }
      if (deployRes.error) {
        if (
          tryToastLudusSlowHttpError({
            toast,
            error: deployRes.error,
            slowTitle: "Slow response from Ludus",
            onSlow: () => {
              void refreshRanges()
              if (effectiveRangeId) {
                void queryClient.invalidateQueries({ queryKey: queryKeys.rangeStatus(scopeTag, effectiveRangeId) })
              }
            },
          })
        ) {
          setDeployResult("error"); setDeploying(false); setDeployStatus(""); return
        }
        toast({ title: "Deploy failed", description: deployRes.error, variant: "destructive" })
        setDeployResult("error"); setDeploying(false); setDeployStatus(""); return
      }

      await refreshRanges()
      if (effectiveRangeId) {
        // Drop stale dashboard cache (e.g. persisted READY) so "/" refetches DEPLOYING and opens logs.
        await queryClient.invalidateQueries({ queryKey: queryKeys.rangeStatus(scopeTag, effectiveRangeId) })
        selectRange(effectiveRangeId)
      }
      toast({ title: "Deployment started", description: `Range ${effectiveRangeId ?? "default"} is being provisioned.` })
      router.push("/")
    } catch (err) {
      toast({ title: "Error", description: (err as Error).message, variant: "destructive" })
      setDeployResult("error")
    }
    setDeploying(false)
    setDeployStatus("")
  }

  // ── Derived ──────────────────────────────────────────────────────────────────

  const rangeIdConflict = mode === "new" && !!rangeId && usedRangeIds.has(rangeId)

  // Display steps switch the moment configMethod is committed.
  const displaySteps =
    configMethod === "yaml"
      ? YAML_STEPS
      : configMethod === "blueprint"
        ? BLUEPRINT_STEPS
        : configMethod === "builder"
          ? BUILDER_STEPS
          : WIZARD_STEPS

  const reviewBackStep =
    configMethod === "yaml" || configMethod === "blueprint" ? 2 : 4

  const consolidatedBlueprints = useMemo(
    () => consolidateBlueprintList(blueprints),
    [blueprints],
  )

  const selectedBlueprint = useMemo(() => {
    if (!selectedBlueprintId) return undefined
    const entry = consolidatedBlueprints.find(
      (e) => e.primaryId === selectedBlueprintId || e.aliasIds.includes(selectedBlueprintId),
    )
    return entry?.blueprint ?? blueprints.find((bp) => (bp.id || bp.blueprintID) === selectedBlueprintId)
  }, [consolidatedBlueprints, blueprints, selectedBlueprintId])

  const deployConfigYaml =
    configMethod === "yaml"
      ? yamlConfig
      : configMethod === "wizard"
        ? reviewConfigYaml || wizardYaml
        : configMethod === "blueprint"
          ? reviewBlueprintYaml || blueprintPreviewYaml
          : ""
  const deployResources = deployConfigYaml.trim() ? estimateRangeConfigResources(deployConfigYaml) : null

  // ── Render ───────────────────────────────────────────────────────────────────

  return (
    <div className="w-full max-w-7xl 2xl:max-w-[min(90rem,96vw)] mx-auto space-y-6 px-1 sm:px-0">
      {/* Page heading */}
      <div className="flex items-center gap-3">
        <Button variant="ghost" size="icon-sm" asChild>
          <Link href="/"><ArrowLeft className="h-4 w-4" /></Link>
        </Button>
        <div>
          <h2 className="text-lg font-semibold">Deploy New Range</h2>
          <p className="text-xs text-muted-foreground">Create a new Ludus range or modify an existing one</p>
        </div>
      </div>

      {configMethod === "goad" || configMethod === "hotclone" ? (
        <div className="flex items-center gap-2">
          <div className="flex items-center justify-center h-7 w-7 rounded-full text-xs font-bold bg-status-success/20 text-status-success border border-green-500/40">
            <Check className="h-3.5 w-3.5" />
          </div>
          <span className="text-sm text-muted-foreground">Config Method</span>
        </div>
      ) : (
      <div className="flex items-center gap-2 flex-wrap">
        {displaySteps.map((s, i) => (
          <div key={s} className="flex items-center gap-2">
            <div className={cn(
              "flex items-center justify-center h-7 w-7 rounded-full text-xs font-bold",
              i < step ? "bg-status-success/20 text-status-success border border-green-500/40"
                : i === step ? "bg-primary/20 text-primary border border-primary/40"
                : "bg-muted text-muted-foreground border border-border"
            )}>
              {i < step ? <Check className="h-3.5 w-3.5" /> : i + 1}
            </div>
            <span className={cn("text-sm", i === step ? "text-foreground font-medium" : "text-muted-foreground")}>{s}</span>
            {i < displaySteps.length - 1 && <ChevronRight className="h-4 w-4 text-muted-foreground" />}
          </div>
        ))}
      </div>
      )}

      {configMethod === "hotclone" && (
        <HotcloneReadyWizard
          onBackToMethods={() => {
            setConfigMethod(null)
            setStep(0)
          }}
        />
      )}

      {configMethod === "goad" && (
        <NewGoadInstancePageClient
          embedded
          onBack={() => {
            setConfigMethod(null)
            setStep(0)
          }}
        />
      )}

      {/* ── Step 1: Select or Create Range ──────────────────────────────────── */}
      {configMethod !== "goad" && configMethod !== "hotclone" && step === 1 && (
        <Card>
          <CardHeader><CardTitle className="text-sm">Target Range</CardTitle></CardHeader>
          <CardContent className="space-y-4">
            <div className="flex gap-2">
              <Button variant={mode === "existing" ? "default" : "outline"} size="sm"
                onClick={() => setMode("existing")}>Use Existing Range</Button>
              <Button variant={mode === "new" ? "default" : "outline"} size="sm"
                onClick={() => setMode("new")}>Create New Range</Button>
            </div>

            <Separator />

            {mode === "existing" ? (
              <div className="space-y-3">
                <Alert>
                  <Info className="h-4 w-4" />
                  <AlertDescription className="text-xs space-y-1">
                    <p>
                      {configMethod === "builder" ? (
                        <>
                          Opens the Range Builder for this range. Existing VMs stay until you deploy from the canvas.
                        </>
                      ) : (
                        <>
                          Continuing through this wizard will <strong>destroy all existing VMs</strong> in the selected
                          range and redeploy from scratch.
                        </>
                      )}
                    </p>
                    <p>
                      To update configuration or run individual deployment steps <em>without</em> deleting VMs,
                      use the{" "}
                      <Link href="/range/config" className="underline text-primary font-medium">
                        Config &amp; Deploy
                      </Link>{" "}
                      page instead.
                    </p>
                  </AlertDescription>
                </Alert>
                <p className="text-xs text-muted-foreground">Select a range to rebuild:</p>
                {accessibleRanges.length === 0 ? (
                  <p className="text-sm text-muted-foreground">No accessible ranges found. Create a new one instead.</p>
                ) : (
                  <div className="grid gap-2">
                    {accessibleRanges.map((r) => {
                      const rd = allRanges.find((x) => x.rangeID === r.rangeID)
                      const vmCount = (rd?.VMs || (rd as (RangeObject & { vms?: RangeObject["VMs"] }) | undefined)?.vms || []).length
                      const rn = rd?.rangeNumber
                      return (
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
                              {vmCount > 0 && <Badge variant="warning" className="text-[10px]">{vmCount} VMs</Badge>}
                              <Badge variant="secondary" className="text-[10px]">{r.accessType}</Badge>
                              {selectedExistingRange === r.rangeID && <Check className="h-4 w-4 text-primary" />}
                            </div>
                          </div>
                          {rn != null && (
                            <p className="text-[10px] text-muted-foreground font-mono mt-0.5">10.{rn}.* network</p>
                          )}
                        </button>
                      )
                    })}
                  </div>
                )}
                <div className="flex justify-between">
                  <Button variant="ghost" onClick={() => setStep(0)}>
                    <ChevronLeft className="h-4 w-4" /> Back
                  </Button>
                  <Button onClick={handleUseExisting} disabled={!selectedExistingRange || loadingExistingConfig}>
                    {loadingExistingConfig
                      ? <><Loader2 className="h-4 w-4 animate-spin" /> Loading config…</>
                      : <>Next <ChevronRight className="h-4 w-4" /></>}
                  </Button>
                </div>
              </div>
            ) : (
              <div className="space-y-4">
                <div className="grid grid-cols-2 gap-4">
                  <div className="space-y-1.5">
                    <Label htmlFor="rangeName">Name</Label>
                    <Input id="rangeName" value={rangeName} onChange={(e) => setRangeName(e.target.value)}
                      placeholder="Red Team Range" disabled={rangeCreated} />
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor="rangeId">Range ID</Label>
                    <Input id="rangeId" value={rangeId}
                      onChange={(e) => setRangeId(e.target.value.replace(/[^A-Za-z0-9-]/g, "").replace(/^[^A-Za-z]+/, ""))}
                      placeholder="RedTeam" disabled={rangeCreated}
                      className={cn("font-mono", rangeIdConflict && "border-red-500")} maxLength={20} />
                    {rangeIdConflict
                      ? <p className="text-[10px] text-status-error">This Range ID is already in use</p>
                      : <p className="text-[10px] text-muted-foreground">Must start with letter, letters/numbers/hyphens/underscores</p>}
                  </div>
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="rangeDesc">Description (optional)</Label>
                  <Input id="rangeDesc" value={rangeDesc} onChange={(e) => setRangeDesc(e.target.value)}
                    placeholder="Range for labs" disabled={rangeCreated} />
                </div>
                {!rangeCreated && (
                  <div className="space-y-2">
                    <p className="text-[11px] text-muted-foreground flex items-start gap-1.5">
                      <Network className="h-3 w-3 mt-0.5 shrink-0" />
                      <span>
                        Ludus will automatically assign IP block{" "}
                        <code className="font-mono text-primary">10.{nextRangeNumber}.*</code>
                        {ipPlan?.globalPlan
                          ? " (next available second octet across all ranges on this server)."
                          : ipPlan
                            ? " (estimated from ranges visible to your account; Ludus may pick a different octet if this block is already taken)."
                            : " (resolving next octet…)."}
                      </span>
                    </p>
                    {ipPlan && !ipPlan.globalPlan && (
                      <Alert className="border-amber-500/50 bg-status-warning/10">
                        <AlertTriangle className="h-4 w-4 text-status-warning" />
                        <AlertDescription className="text-xs leading-relaxed">
                          Ludus UX could not load a <strong className="text-foreground">server-wide</strong> range list
                          for your session. The suggested <code className="font-mono text-primary">10.{nextRangeNumber}.*</code>{" "}
                          can be wrong and overlap another tenant. Set{" "}
                          <code className="text-[10px] bg-muted px-1 rounded">LUDUS_ROOT_API_KEY</code> in Ludus UX Settings
                          (or your deployment&apos;s .env) so this wizard can query every range and show the correct next block.
                        </AlertDescription>
                      </Alert>
                    )}
                  </div>
                )}
                <div className="flex justify-between">
                  <Button variant="ghost" onClick={() => setStep(0)} disabled={creating}>
                    <ChevronLeft className="h-4 w-4" /> Back
                  </Button>
                  {rangeCreated ? (
                    <Button onClick={() => setStep(2)}>
                      Next <ChevronRight className="h-4 w-4" />
                    </Button>
                  ) : (
                    <Button onClick={handleCreateRange} disabled={!rangeName || !rangeId || creating || rangeIdConflict}>
                      {creating ? <><Loader2 className="h-4 w-4 animate-spin" /> Creating…</>
                        : <><Plus className="h-4 w-4" /> Create Range &amp; Continue</>}
                    </Button>
                  )}
                </div>
              </div>
            )}
          </CardContent>
        </Card>
      )}

      {/* ── Step 0: Config Method ─────────────────────────────────────────────── */}
      {step === 0 && configMethod !== "goad" && (
        <div className="space-y-4">
          <p className="text-sm text-muted-foreground">
            How do you want to configure this range?
          </p>

          <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-4">
            {/* Hot Clone Ready option */}
            <button
              type="button"
              onClick={() => pickConfigMethod("hotclone")}
              className="text-left p-5 rounded-xl border-2 border-border hover:border-primary/60 hover:bg-primary/5 transition-all space-y-2.5 group"
            >
              <div className="flex items-start justify-between gap-2">
                <div className="flex items-center gap-2.5">
                  <div className="h-9 w-9 rounded-lg bg-primary/10 flex items-center justify-center flex-shrink-0 group-hover:bg-primary/20 transition-colors">
                    <Zap className="h-4 w-4 text-primary" />
                  </div>
                  <div>
                    <p className="font-semibold text-sm">Hot Clone Ready</p>
                    <p className="text-xs text-muted-foreground">Instant deploy a ready Blueprint or GOAD lab</p>
                  </div>
                </div>
                <Badge
                  variant="outline"
                  className={cn(
                    "text-[10px] shrink-0",
                    statusBadge(readyBadge.tone),
                  )}
                >
                  {readyBadge.label}
                </Badge>
              </div>
            </button>

            {/* Wizard option */}
            <button
              onClick={() => pickConfigMethod("wizard")}
              className="text-left p-5 rounded-xl border-2 border-border hover:border-primary/60 hover:bg-primary/5 transition-all space-y-3 group"
            >
              <div className="flex items-center gap-2.5">
                <div className="h-9 w-9 rounded-lg bg-primary/10 flex items-center justify-center flex-shrink-0 group-hover:bg-primary/20 transition-colors">
                  <Settings2 className="h-4 w-4 text-primary" />
                </div>
                <div>
                  <p className="font-semibold text-sm">Wizard</p>
                  <p className="text-xs text-muted-foreground">Build a range step by step</p>
                </div>
              </div>
            </button>

            {/* YAML option */}
            <button
              onClick={() => pickConfigMethod("yaml")}
              className="text-left p-5 rounded-xl border-2 border-border hover:border-cyan-500/60 hover:bg-cyan-500/5 transition-all space-y-3 group"
            >
              <div className="flex items-center gap-2.5">
                <div className="h-9 w-9 rounded-lg bg-cyan-500/10 flex items-center justify-center flex-shrink-0 group-hover:bg-cyan-500/20 transition-colors">
                  <FileCode2 className="h-4 w-4 text-primary" />
                </div>
                <div>
                  <p className="font-semibold text-sm">YAML Config</p>
                  <p className="text-xs text-muted-foreground">Paste or edit the range YAML</p>
                </div>
              </div>
            </button>

            {/* Blueprint option */}
            <button
              onClick={() => pickConfigMethod("blueprint")}
              className="text-left p-5 rounded-xl border-2 border-border hover:border-emerald-500/60 hover:bg-emerald-500/5 transition-all space-y-3 group"
            >
              <div className="flex items-center gap-2.5">
                <div className="h-9 w-9 rounded-lg bg-emerald-500/10 flex items-center justify-center flex-shrink-0 group-hover:bg-emerald-500/20 transition-colors">
                  <Package className="h-4 w-4 text-emerald-600 dark:text-emerald-400" />
                </div>
                <div>
                  <p className="font-semibold text-sm">From Blueprint</p>
                  <p className="text-xs text-muted-foreground">Apply a saved config, then deploy</p>
                </div>
              </div>
            </button>

            <button
              type="button"
              onClick={() => pickConfigMethod("builder")}
              className="text-left p-5 rounded-xl border-2 border-border hover:border-primary/60 hover:bg-primary/5 transition-all space-y-3 group"
            >
              <div className="flex items-center gap-2.5">
                <div className="h-9 w-9 rounded-lg bg-primary/10 flex items-center justify-center flex-shrink-0 group-hover:bg-primary/20 transition-colors">
                  <Workflow className="h-4 w-4 text-primary" />
                </div>
                <div>
                  <p className="font-semibold text-sm">Range Builder</p>
                  <p className="text-xs text-muted-foreground">Draw the range, then deploy</p>
                </div>
              </div>
            </button>
            {goadEnabled && (
            <button
              type="button"
              onClick={() => pickConfigMethod("goad")}
              className="text-left p-5 rounded-xl border-2 border-border hover:border-amber-500/60 hover:bg-amber-500/5 transition-all space-y-3 group"
            >
              <div className="flex items-center gap-2.5">
                <div className="h-9 w-9 rounded-lg bg-amber-500/10 flex items-center justify-center flex-shrink-0 group-hover:bg-amber-500/20 transition-colors">
                  <Terminal className="h-4 w-4 text-amber-600 dark:text-amber-400" />
                </div>
                <div>
                  <p className="font-semibold text-sm">From GOAD</p>
                  <p className="text-xs text-muted-foreground">Deploy a Game of Active Directory lab</p>
                </div>
              </div>
            </button>
            )}
          </div>
        </div>
      )}

      {/* ── Step 2 (Blueprint): Choose blueprint ─────────────────────────────── */}
      {step === 2 && configMethod === "blueprint" && (
        <div className="space-y-4">
          <Card>
            <CardHeader><CardTitle className="text-sm">Available Blueprints</CardTitle></CardHeader>
            <CardContent className="space-y-3">
              {blueprintsLoading ? (
                <div className="flex justify-center py-8">
                  <Loader2 className="h-5 w-5 animate-spin text-muted-foreground" />
                </div>
              ) : consolidatedBlueprints.length === 0 ? (
                <div className="text-center py-6 space-y-2">
                  <p className="text-sm text-muted-foreground">No blueprints available for your account.</p>
                  <p className="text-xs text-muted-foreground">
                    Install community blueprints from{" "}
                    <Link href="/blueprints" className="text-primary underline">Blueprints → Add from Source</Link>
                    {" "}first, then return here.
                  </p>
                </div>
              ) : (
                <div className="rounded-lg border border-border">
                <div className="grid gap-2 p-2">
                  {previewSlice(consolidatedBlueprints, showAllBlueprints).map((entry) => {
                    const bpId = entry.primaryId
                    const selected =
                      selectedBlueprintId === bpId || entry.aliasIds.includes(selectedBlueprintId)
                    return (
                      <button
                        key={entry.typeKey}
                        type="button"
                        onClick={() => setSelectedBlueprintId(bpId)}
                        className={cn(
                          "text-left p-3 rounded-lg border-2 transition-all",
                          selected
                            ? "border-emerald-500 bg-emerald-500/10"
                            : "border-border hover:border-emerald-500/50",
                        )}
                      >
                        <div className="flex items-center justify-between gap-2 flex-wrap">
                          <div className="flex items-center gap-2 flex-wrap">
                            <code className="font-mono text-sm text-primary">{entry.typeKey}</code>
                            <span className="text-sm">{entry.displayName}</span>
                            {(() => {
                              const hc =
                                findReadyBlueprintSource(readyCatalog, bpId) ??
                                entry.aliasIds.map((id) => findReadyBlueprintSource(readyCatalog, id)).find(Boolean) ??
                                null
                              return hc ? <HotcloneReadyBadge detail={`${hc.vmCount} VMs`} /> : null
                            })()}
                            {entry.aliasCount > 0 && (
                              <Badge variant="outline" className="text-[10px]">
                                +{entry.aliasCount} duplicate install{entry.aliasCount === 1 ? "" : "s"}
                              </Badge>
                            )}
                          </div>
                          {selected && <Check className="h-4 w-4 text-emerald-600" />}
                        </div>
                        {entry.description && (
                          <p className="text-xs text-muted-foreground mt-1 line-clamp-2">{entry.description}</p>
                        )}
                      </button>
                    )
                  })}
                </div>
                <ShowAllBar expanded={showAllBlueprints} count={consolidatedBlueprints.length} onToggle={() => setShowAllBlueprints((v) => !v)} />
                </div>
              )}
            </CardContent>
          </Card>
          <div className="flex justify-between">
            <Button variant="ghost" onClick={() => setStep(1)}>
              <ChevronLeft className="h-4 w-4" /> Back
            </Button>
            <Button onClick={() => setStep(3)} disabled={!selectedBlueprintId || blueprintsLoading}>
              Next <ChevronRight className="h-4 w-4" />
            </Button>
          </div>
        </div>
      )}

      {/* ── Step 2 (Wizard): Configure VMs ──────────────────────────────────── */}
      {step === 2 && configMethod === "wizard" && (
        <div className="space-y-4">
          <Card>
            <CardHeader><CardTitle className="text-sm">Available Templates</CardTitle></CardHeader>
            <CardContent>
              {templatesLoading ? (
                <div className="flex justify-center py-8">
                  <Loader2 className="h-5 w-5 animate-spin text-muted-foreground" />
                </div>
              ) : templates.length === 0 ? (
                <p className="text-sm text-muted-foreground text-center py-4">No built templates found</p>
              ) : (
                <div className="rounded-lg border border-border">
                <div className="grid grid-cols-2 gap-2 p-2">
                  {previewSlice(templates, showAllTemplates).map((t) => {
                    const { isLinux, isWindows } = inferOS(t.name)
                    return (
                      <button key={t.name} onClick={() => addVM(t.name)}
                        className="flex items-center gap-2 p-2 rounded border border-border hover:border-primary/50 hover:bg-primary/5 transition-colors text-left">
                        <Plus className="h-3.5 w-3.5 text-primary flex-shrink-0" />
                        <div className="min-w-0">
                          <p className="text-xs font-mono truncate">{t.name}</p>
                          <Badge variant="secondary" className="text-[10px]">{isWindows ? "Windows" : isLinux ? "Linux" : "Other"}</Badge>
                        </div>
                      </button>
                    )
                  })}
                </div>
                <ShowAllBar expanded={showAllTemplates} count={templates.length} onToggle={() => setShowAllTemplates((v) => !v)} />
                </div>
              )}
            </CardContent>
          </Card>

          {vms.length > 0 && (
            <Card>
              <CardHeader>
                <div className="flex items-center justify-between">
                  <CardTitle className="text-sm flex items-center gap-2">
                    <HardDrive className="h-4 w-4" /> VMs in Range
                    <Badge variant="secondary">{vms.length}</Badge>
                  </CardTitle>
                  <div className="flex items-center gap-2">
                    <Network className="h-3.5 w-3.5 text-muted-foreground" />
                    <Label className="text-xs text-muted-foreground whitespace-nowrap">Range VLAN</Label>
                    <Input type="number" value={rangeVlan} min={2} max={255}
                      onChange={(e) => handleRangeVlanChange(parseInt(e.target.value) || 10)}
                      className="h-7 w-20 text-xs text-center font-mono" />
                  </div>
                </div>
              </CardHeader>
              <CardContent className="space-y-3">
                {vms.map((vm) => (
                  <div key={vm.id} className="border rounded-lg p-3 space-y-2">
                    <div className="flex items-center gap-2">
                      <Server className="h-4 w-4 text-primary" />
                      <code className="text-xs font-mono font-medium flex-1 truncate">{vm.template}</code>
                      <div className="flex gap-1 items-center text-xs text-muted-foreground">
                        <Cpu className="h-3 w-3" /> {vm.cpus}
                        <span className="mx-1">|</span>
                        <MemoryStick className="h-3 w-3" /> {vm.ramGb}GB
                        <span className="mx-1">|</span>
                        <span className="font-mono">10.{displayRangeNumber}.{vm.vlan}.{vm.ipLastOctet}</span>
                      </div>
                      <Button size="icon-sm" variant="ghost" onClick={() => updateVM(vm.id, { showAdvanced: !vm.showAdvanced })}>
                        <Settings2 className="h-3 w-3" />
                      </Button>
                      <Button size="icon-sm" variant="ghost" onClick={() => removeVM(vm.id)}>
                        <Trash2 className="h-3 w-3 text-status-error" />
                      </Button>
                    </div>
                    {vm.showAdvanced && (
                      <div className="pt-2 border-t space-y-2">
                        <div className="grid grid-cols-3 gap-2">
                          <div className="col-span-2 space-y-2">
                            <div className="space-y-1">
                              <Label className="text-[10px]">
                                Hostname
                                {vm.isWindows && <span className="text-muted-foreground ml-1">(max 15 chars)</span>}
                              </Label>
                              <Input value={vm.hostname}
                                onChange={(e) => updateVM(vm.id, { hostname: clampHostnameDraft(e.target.value, vm.isWindows ? 15 : 63) })}
                                maxLength={vm.isWindows ? 30 : 63}
                                className="h-7 text-xs font-mono" placeholder="server-01" />
                              <RangeIdHostnameNote value={vm.hostname} />
                            </div>
                            <div className="space-y-1">
                              <Label className="text-[10px] text-muted-foreground">VM Name (Proxmox)</Label>
                              <Input value={vm.vmName} readOnly
                                className="h-7 text-xs font-mono bg-muted/30 text-muted-foreground cursor-default" tabIndex={-1} />
                            </div>
                          </div>
                          <div className="space-y-1">
                            <Label className="text-[10px]">IP Last Octet</Label>
                            <Input type="number" value={vm.ipLastOctet} min={1} max={254}
                              onChange={(e) => updateVM(vm.id, { ipLastOctet: parseInt(e.target.value) || 10 })} className="h-7 text-xs" />
                          </div>
                        </div>
                        <div className="grid grid-cols-2 gap-2">
                          <div className="space-y-1">
                            <Label className="text-[10px]">CPUs</Label>
                            <Input type="number" value={vm.cpus} min={1} max={32}
                              onChange={(e) => updateVM(vm.id, { cpus: parseInt(e.target.value) || 2 })} className="h-7 text-xs" />
                          </div>
                          <div className="space-y-1">
                            <Label className="text-[10px]">RAM (GB)</Label>
                            <Input type="number" value={vm.ramGb} min={1} max={128}
                              onChange={(e) => updateVM(vm.id, { ramGb: parseInt(e.target.value) || 4 })} className="h-7 text-xs" />
                          </div>
                        </div>
                      </div>
                    )}
                  </div>
                ))}
              </CardContent>
            </Card>
          )}

          <div className="flex justify-between">
            <Button variant="ghost" onClick={() => setStep(1)}><ChevronLeft className="h-4 w-4" /> Back</Button>
            <Button onClick={() => setStep(3)} disabled={vms.length === 0}>Next <ChevronRight className="h-4 w-4" /></Button>
          </div>
        </div>
      )}

      {/* ── Step 2 (YAML): YAML Config ───────────────────────────────────────── */}
      {step === 2 && configMethod === "yaml" && (
        <div className="space-y-4">
          <Card>
            <CardHeader>
              <CardTitle className="text-sm">YAML Configuration</CardTitle>
              <p className="text-xs text-muted-foreground mt-1">
                {mode === "existing" && selectedExistingRange
                  ? `Your current ${selectedExistingRange} config has been loaded below. Edit as needed, then continue to Review & Deploy.`
                  : "Paste or type your Ludus range config YAML, then continue to Review & Deploy."}
              </p>
            </CardHeader>
            <CardContent>
              <RangeIdYamlHostnameNote yaml={yamlConfig} />
              <textarea
                value={yamlConfig}
                onChange={(e) => setYamlConfig(e.target.value)}
                className="w-full font-mono text-xs bg-gray-950 border border-border rounded-lg p-4 text-gray-300 resize-y focus:outline-none focus:ring-1 focus:ring-primary/50"
                style={{ minHeight: 400 }}
                placeholder={`ludus:\n  - vm_name: "{{ range_id }}-kali"\n    hostname: kali\n    template: kali-x64-desktop-template\n    vlan: 10\n    ip_last_octet: 10\n    ram_gb: 4\n    cpus: 2\n    linux: true\n    testing:\n      snapshot: true\n      block_internet: true`}
                autoFocus={!yamlConfig}
              />
            </CardContent>
          </Card>
          <div className="flex justify-between">
            <Button variant="ghost" onClick={() => setStep(1)}><ChevronLeft className="h-4 w-4" /> Back</Button>
            <Button onClick={() => setStep(3)} disabled={!yamlConfig.trim()}>
              Review &amp; Deploy <ChevronRight className="h-4 w-4" />
            </Button>
          </div>
        </div>
      )}

      {/* ── Step 3 (Wizard): Domain Configuration ───────────────────────────── */}
      {step === 3 && configMethod === "wizard" && (
        <div className="space-y-4">
          <Card>
            <CardHeader><CardTitle className="text-sm">Active Directory Domain</CardTitle></CardHeader>
            <CardContent className="space-y-4">
              <div className="flex items-center gap-3">
                <Checkbox id="enableDomain" checked={enableDomain} onCheckedChange={(c) => setEnableDomain(!!c)} />
                <Label htmlFor="enableDomain" className="text-sm">Create an Active Directory domain</Label>
              </div>
              {enableDomain && (
                <>
                  <div className="space-y-1.5">
                    <Label htmlFor="domainFqdn">Domain FQDN</Label>
                    <Input id="domainFqdn" value={domainFqdn} onChange={(e) => setDomainFqdn(e.target.value)}
                      placeholder="ludus.network" className="font-mono" />
                  </div>
                  <Separator />
                  <p className="text-xs text-muted-foreground">Domain role assignments (auto-detected from template type):</p>
                  <div className="space-y-1">
                    {vms.map((vm) => (
                      <div key={vm.id} className="flex items-center gap-3 text-xs">
                        <code className="font-mono truncate flex-1">{vm.template}</code>
                        <select value={vm.domainRole}
                          onChange={(e) => updateVM(vm.id, { domainRole: e.target.value as VMEntry["domainRole"] })}
                          className="bg-muted border border-border rounded px-2 py-1 text-xs">
                          <option value="none">No domain</option>
                          <option value="primary-dc">Primary DC</option>
                          <option value="alt-dc">Alternate DC</option>
                          <option value="member">Domain member</option>
                        </select>
                      </div>
                    ))}
                  </div>
                </>
              )}
            </CardContent>
          </Card>
          <div className="flex justify-between">
            <Button variant="ghost" onClick={() => setStep(2)}><ChevronLeft className="h-4 w-4" /> Back</Button>
            <Button onClick={() => setStep(4)}>Next <ChevronRight className="h-4 w-4" /></Button>
          </div>
        </div>
      )}

      {/* ── Step 4 (Wizard): Network Rules ──────────────────────────────────── */}
      {step === 4 && configMethod === "wizard" && (
        <div className="space-y-4">
          <Card>
            <CardHeader>
              <CardTitle className="text-sm flex items-center gap-2">
                <Shield className="h-4 w-4" /> Firewall Rules
                <span className="text-xs text-muted-foreground font-normal">(optional)</span>
              </CardTitle>
              <p className="text-xs text-muted-foreground mt-1">
                Define custom iptables rules for the range router. Leave empty to use Ludus defaults
                (all inter-VLAN and external traffic accepted).
              </p>
            </CardHeader>
            <CardContent>
              <NetworkRulesEditor rules={networkRules} onChange={setNetworkRules} availableVlans={wizardVlans} />
            </CardContent>
          </Card>
          <div className="flex justify-between">
            <Button variant="ghost" onClick={() => setStep(3)}><ChevronLeft className="h-4 w-4" /> Back</Button>
            <div className="flex gap-2">
              <Button variant="ghost" onClick={goToWizardReview}>
                Skip <ChevronRight className="h-4 w-4" />
              </Button>
              <Button onClick={goToWizardReview}>
                Next <ChevronRight className="h-4 w-4" />
              </Button>
            </div>
          </div>
        </div>
      )}

      {/* ── Review & Deploy (Wizard: step 5 / YAML or Blueprint: step 3) ───── */}
      {((step === 5 && configMethod === "wizard") ||
        (step === 3 && (configMethod === "yaml" || configMethod === "blueprint"))) && (
        <div className="space-y-4">
          <Card>
            <CardHeader><CardTitle className="text-sm">Deployment Summary</CardTitle></CardHeader>
            <CardContent className="space-y-3">
              <div className="grid grid-cols-2 gap-4 text-sm">
                <div>
                  <span className="text-xs text-muted-foreground">Range</span>
                  <p className="font-mono font-bold text-primary">{effectiveRangeId || "(default)"}</p>
                </div>
                {rangeName && (
                  <div>
                    <span className="text-xs text-muted-foreground">Name</span>
                    <p>{rangeName}</p>
                  </div>
                )}
                {configMethod === "wizard" && (
                  <>
                    <div>
                      <span className="text-xs text-muted-foreground">VMs</span>
                      <p>{vms.length}</p>
                    </div>
                    <div>
                      <span className="text-xs text-muted-foreground">Domain</span>
                      <p>{enableDomain ? domainFqdn : "None"}</p>
                    </div>
                    <div>
                      <span className="text-xs text-muted-foreground">Firewall Rules</span>
                      <p className="flex items-center gap-1">
                        <Shield className="h-3.5 w-3.5 text-muted-foreground" />
                        {networkRules.length > 0
                          ? `${networkRules.length} custom rule${networkRules.length !== 1 ? "s" : ""}`
                          : "Ludus defaults"}
                      </p>
                    </div>
                  </>
                )}
                {configMethod === "yaml" && (
                  <div>
                    <span className="text-xs text-muted-foreground">Config source</span>
                    <p className="flex items-center gap-1.5">
                      <FileCode2 className="h-3.5 w-3.5 text-primary" />
                      <span>Raw YAML</span>
                    </p>
                  </div>
                )}
                {configMethod === "blueprint" && (
                  <div className="col-span-2">
                    <span className="text-xs text-muted-foreground">Blueprint</span>
                    <p className="flex items-center gap-1.5 font-mono text-sm text-primary">
                      <Package className="h-3.5 w-3.5" />
                      {selectedBlueprintId}
                    </p>
                    {selectedBlueprint?.name && (
                      <p className="text-xs text-muted-foreground mt-0.5">{selectedBlueprint.name}</p>
                    )}
                  </div>
                )}
              </div>
              {(configMethod === "wizard" || (configMethod === "blueprint" && !hotcloneChosen)) && (
                <DeployAdvancedOptionsPanel
                  selectedTags={selectedTags}
                  onToggleTag={toggleTag}
                  onClearTags={() => setSelectedTags([])}
                  configYaml={
                    configMethod === "wizard" ? reviewConfigYaml : reviewBlueprintYaml
                  }
                  selectedOnlyRoles={selectedOnlyRoles}
                  onSelectedOnlyRolesChange={setSelectedOnlyRoles}
                  customOnlyRolesPattern={customOnlyRolesPattern}
                  onCustomOnlyRolesPatternChange={setCustomOnlyRolesPattern}
                  expanded={showAdvancedDeployOptions}
                  onExpandedChange={setShowAdvancedDeployOptions}
                  helperContext="direct"
                />
              )}
            </CardContent>
          </Card>

          {configMethod === "blueprint" && selectedBlueprintId && (
            <HotcloneDeployOption
              query={{ kind: "blueprint", blueprintId: selectedBlueprintId }}
              selected={hotcloneSelected}
              onSelectedChange={setHotcloneSelected}
            />
          )}

          <Card>
            <CardHeader>
              <div className="flex items-center justify-between">
                <CardTitle className="text-sm">
                  {configMethod === "yaml"
                    ? "YAML Configuration"
                    : configMethod === "blueprint"
                      ? "Blueprint Configuration Preview"
                      : "Generated Configuration"}
                </CardTitle>
                {configMethod === "wizard" && (
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className="h-7 text-xs gap-1"
                    disabled={!reviewConfigEdited}
                    onClick={() => {
                      setReviewConfigEdited(false)
                      setReviewConfigYaml(wizardYaml)
                    }}
                  >
                    <RotateCcw className="h-3.5 w-3.5" />
                    Reset
                  </Button>
                )}
                {configMethod === "yaml" && (
                  <Button variant="ghost" size="sm" onClick={() => setStep(2)}>
                    Edit YAML
                  </Button>
                )}
                {configMethod === "blueprint" && (
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className="h-7 text-xs gap-1"
                    disabled={!reviewBlueprintDirty || hotcloneChosen}
                    onClick={() => {
                      setReviewBlueprintEdited(false)
                      setReviewBlueprintYaml(blueprintPreviewYaml)
                    }}
                  >
                    <RotateCcw className="h-3.5 w-3.5" />
                    Reset
                  </Button>
                )}
                {configMethod === "blueprint" && (
                  <Button variant="ghost" size="sm" onClick={() => setStep(2)}>
                    Change Blueprint
                  </Button>
                )}
              </div>
            </CardHeader>
            <CardContent>
              {configMethod === "blueprint" && loadingBlueprintPreview ? (
                <div className="flex justify-center py-8">
                  <Loader2 className="h-5 w-5 animate-spin text-muted-foreground" />
                </div>
              ) : configMethod === "wizard" ? (
                <div className="space-y-2">
                  {reviewConfigDirty && (
                    <p className="text-[10px] text-amber-600">
                      Configuration modified from generated preview — your edits will be uploaded on deploy.
                    </p>
                  )}
                  {!wizardYamlValidation.valid && reviewConfigYaml.trim() && (
                    <p className="text-[10px] text-status-error">{wizardYamlValidation.error}</p>
                  )}
                  <RangeIdYamlHostnameNote yaml={reviewConfigYaml} />
                  <YamlEditor
                    value={reviewConfigYaml}
                    onChange={(value) => {
                      setReviewConfigEdited(true)
                      setReviewConfigYaml(value)
                    }}
                    height="320px"
                  />
                </div>
              ) : configMethod === "blueprint" ? (
                <div className="space-y-2">
                  {reviewBlueprintDirty && (
                    <p className="text-[10px] text-amber-600">
                      Configuration modified from blueprint preview — your edits will be uploaded after apply.
                    </p>
                  )}
                  <RangeIdYamlHostnameNote yaml={reviewBlueprintYaml} />
                  <YamlEditor
                    value={reviewBlueprintYaml}
                    onChange={(value) => {
                      setReviewBlueprintEdited(true)
                      setReviewBlueprintYaml(value)
                    }}
                    height="320px"
                    readOnly={hotcloneChosen}
                  />
                </div>
              ) : (
                <>
                  <RangeIdYamlHostnameNote yaml={yamlConfig} />
                  <pre className="bg-gray-950 border border-border rounded-lg p-4 font-mono text-xs text-gray-300 overflow-auto resize-y min-h-[10rem] max-h-80 whitespace-pre">
                    {yamlConfig}
                  </pre>
                </>
              )}
            </CardContent>
          </Card>

          {mode === "existing" && existingDeployedVMs.length > 0 && (
            <Alert variant="destructive">
              <AlertTriangle className="h-4 w-4" />
              <AlertDescription className="text-xs space-y-1">
                <p>
                  <strong>Range {selectedExistingRange} has {existingDeployedVMs.length} deployed VM{existingDeployedVMs.length !== 1 ? "s" : ""}.</strong>
                </p>
                <p>
                  Deploying will <strong>destroy all existing VMs</strong> in this range before{" "}
                  {hotcloneChosen ? "cloning from the Hot Clone source" : "provisioning the new configuration"}.
                  {" "}This cannot be undone.
                </p>
              </AlertDescription>
            </Alert>
          )}

          {configMethod === "blueprint" && selectedBlueprintId && !hotcloneChosen && (
            <BlueprintDependenciesPanel
              blueprintId={selectedBlueprintId}
              onReadyChange={setBlueprintDepsReady}
            />
          )}

          <Alert variant="warning">
            <AlertTriangle className="h-4 w-4" />
            <AlertDescription className="text-xs">
              {configMethod === "wizard"
                ? <>This will upload the configuration and start deploying {vms.length} VMs to range{" "}
                    <strong>{effectiveRangeId || "default"}</strong>.</>
                : hotcloneChosen
                  ? <>This clones the running Hot Clone of <strong className="font-mono">{selectedBlueprintId}</strong> into
                      range <strong>{effectiveRangeId || "default"}</strong>.</>
                : configMethod === "blueprint"
                  ? <>This will apply blueprint <strong className="font-mono">{selectedBlueprintId}</strong> and
                      start deploying to range <strong>{effectiveRangeId || "default"}</strong>.</>
                  : <>This will upload the YAML configuration and start deploying to range{" "}
                      <strong>{effectiveRangeId || "default"}</strong>.</>}
            </AlertDescription>
          </Alert>

          {deployResources && deployResources.vmCount > 0 ? (
            <HostCapacityBanner
              requiredRamGb={deployResources.ramGb}
              requiredCpus={deployResources.cpus}
              vmCount={deployResources.vmCount}
              label="This range"
            />
          ) : null}

          <div className="flex justify-between items-center">
            <Button variant="ghost" onClick={() => setStep(reviewBackStep)} disabled={deploying}>
              <ChevronLeft className="h-4 w-4" /> Back
            </Button>
            <div className="flex items-center gap-3">
              {deployStatus && (
                <span className="text-xs text-muted-foreground flex items-center gap-1.5">
                  <Loader2 className="h-3 w-3 animate-spin" />
                  {deployStatus}
                </span>
              )}
              <Button
                onClick={handleDeploy}
                disabled={
                  deploying ||
                  (configMethod === "yaml" && !yamlConfig.trim()) ||
                  (configMethod === "wizard" &&
                    (!reviewConfigYaml.trim() || !wizardYamlValidation.valid)) ||
                  (configMethod === "blueprint" && !hotcloneChosen && (!selectedBlueprintId || !blueprintDepsReady)) ||
                  (hotcloneChosen && !effectiveRangeId)
                }
                className="min-w-36"
              >
                {deploying
                  ? <><Loader2 className="h-4 w-4 animate-spin" /> {deletingVMs ? "Destroying VMs…" : "Deploying…"}</>
                  : deployResult === "success" ? <><Check className="h-4 w-4" /> Deployed</>
                  : hotcloneChosen ? <><Play className="h-4 w-4" /> Deploy from Hot Clone</>
                  : <><Play className="h-4 w-4" /> Deploy Range</>}
              </Button>
            </div>
          </div>

          {deployResult === "error" && (
            <Alert variant="destructive">
              <AlertDescription>Deployment failed. Check the error above and try again.</AlertDescription>
            </Alert>
          )}
        </div>
      )}

      <HotcloneDeployDialog
        request={hotcloneRequest}
        open={hotcloneRequest != null}
        onOpenChange={(open) => {
          if (!open) setHotcloneRequest(null)
        }}
        onSucceeded={(job) => {
          const rid = job.targetRangeId ?? hotcloneRequest?.target.rangeId ?? ""
          setHotcloneRequest(null)
          void (async () => {
            await refreshRanges()
            if (rid) {
              await queryClient.invalidateQueries({ queryKey: queryKeys.rangeStatus(scopeTag, rid) })
              selectRange(rid)
            }
            router.push("/")
          })()
        }}
      />
    </div>
  )
}
