"use client"

import { useCallback, useEffect, useRef, useState } from "react"
import {
  AnsibleDependenciesPanel,
  type DependencyCheckResult,
} from "@/components/ansible-dependencies-panel"
import {
  checkBlueprintDependencies,
  installBlueprintDependencies,
  refreshBlueprintDependencyCheck,
} from "@/lib/blueprints/blueprint-dependency-service"
import {
  checkHotcloneBlueprintDependencies,
  installHotcloneBlueprintDependencies,
} from "@/lib/hotclone/client"
import { Package } from "lucide-react"

interface BlueprintDependenciesPanelProps {
  blueprintId: string
  /** Check and install against the signed-in user (`self`, default) or the `hotclone` service account. */
  targetAccount?: "self" | "hotclone"
  /** Called when dependency readiness changes (all installed vs missing). */
  onReadyChange?: (ready: boolean) => void
  /** Called when Packer template readiness changes (true when no required templates are missing/unbuilt). */
  onTemplatesReadyChange?: (templatesReady: boolean) => void
  compact?: boolean
}

export function BlueprintDependenciesPanel({
  blueprintId,
  targetAccount = "self",
  onReadyChange,
  onTemplatesReadyChange,
  compact = false,
}: BlueprintDependenciesPanelProps) {
  const [requirementsYaml, setRequirementsYaml] = useState<string | undefined>()
  const [detailAvailable, setDetailAvailable] = useState(true)
  const latestHotcloneCheckRef = useRef<DependencyCheckResult | null>(null)

  const handleCheck = useCallback(async () => {
    latestHotcloneCheckRef.current = null
    if (targetAccount === "hotclone") {
      const result = await checkHotcloneBlueprintDependencies(blueprintId)
      setRequirementsYaml(result.requirementsYaml)
      setDetailAvailable(result.detailAvailable)
      return result
    }
    const result = await checkBlueprintDependencies(blueprintId)
    setRequirementsYaml(result.requirementsYaml)
    setDetailAvailable(result.detailAvailable)
    return result
  }, [blueprintId, targetAccount])

  const handleInstall = useCallback(
    async (missing: Parameters<typeof installBlueprintDependencies>[1]) => {
      if (targetAccount === "hotclone") {
        const res = await installHotcloneBlueprintDependencies(blueprintId, missing)
        latestHotcloneCheckRef.current = res.check
        setRequirementsYaml(res.check.requirementsYaml)
        setDetailAvailable(res.check.detailAvailable)
        return { failed: res.failed }
      }
      return installBlueprintDependencies(blueprintId, missing)
    },
    [blueprintId, targetAccount],
  )

  const handleRefresh = useCallback(async () => {
    if (targetAccount === "hotclone") {
      const cached = latestHotcloneCheckRef.current
      if (cached) {
        latestHotcloneCheckRef.current = null
        return cached
      }
      const result = await checkHotcloneBlueprintDependencies(blueprintId)
      setRequirementsYaml(result.requirementsYaml)
      setDetailAvailable(result.detailAvailable)
      return result
    }
    const result = await refreshBlueprintDependencyCheck(blueprintId, requirementsYaml)
    setRequirementsYaml(result.requirementsYaml)
    setDetailAvailable(result.detailAvailable)
    return result
  }, [blueprintId, requirementsYaml, targetAccount])

  return (
    <AnsibleDependenciesPanel
      onCheck={handleCheck}
      onInstall={handleInstall}
      onRefresh={handleRefresh}
      onReadyChange={onReadyChange}
      onTemplatesReadyChange={onTemplatesReadyChange}
      compact={compact}
      subjectLabel="blueprint"
      failureAction={targetAccount === "hotclone" ? "creating the Hot Clone source" : "applying the config"}
      targetAccountLabel={targetAccount === "hotclone" ? "hotclone" : undefined}
      extraMissingInfo={
        !detailAvailable ? (
          <p className="text-xs text-muted-foreground flex items-center gap-1.5">
            <Package className="h-3.5 w-3.5" />
            requirements.yml not available from Ludus — requirements inferred from blueprint config.
          </p>
        ) : undefined
      }
    />
  )
}

export function useBlueprintDepsReady(blueprintId: string | null): {
  ready: boolean
  loading: boolean
  setReady: (ready: boolean) => void
} {
  const [ready, setReady] = useState(false)
  const [loading, setLoading] = useState(!!blueprintId)

  useEffect(() => {
    if (!blueprintId) {
      setReady(true)
      setLoading(false)
      return
    }
    setLoading(true)
    checkBlueprintDependencies(blueprintId)
      .then((result) => setReady(result.ready))
      .catch(() => setReady(false))
      .finally(() => setLoading(false))
  }, [blueprintId])

  return { ready, loading, setReady }
}
