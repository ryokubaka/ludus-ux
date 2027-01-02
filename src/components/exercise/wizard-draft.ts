"use client"

import { useEffect, useMemo, useState } from "react"
import type { ExerciseBlueprintOption, ExerciseScenarioSummary } from "@/lib/exercise/options-helpers"
import { parseScenarioYaml } from "@/lib/exercise/scenario"
import type { ExerciseScenarioRecord } from "@/lib/exercise/types"
import { WIZARD_DRAFT_KEY as KEY } from "@/lib/exercise/wizard-draft-store"

export { clearWizardDraft, markWizardAway, readWizardDraft } from "@/lib/exercise/wizard-draft-store"

export function useWizardDraft(draft: object): void {
  const text = JSON.stringify(draft)
  useEffect(() => {
    try {
      sessionStorage.setItem(KEY, text)
    } catch {
      // Storage is off.
    }
  }, [text])
}

export function summarizeAddedScenario(s: ExerciseScenarioRecord): ExerciseScenarioSummary {
  const doc = parseScenarioYaml(s.yamlContent)
  return {
    id: s.id,
    slug: s.slug,
    name: s.name,
    version: s.version,
    status: s.status,
    description: s.description || doc.description,
    blueprint: doc.blueprint,
    startingScore: doc.startingScore,
    checkIntervalSeconds: doc.checkIntervalSeconds,
    effectCount: doc.effects.length,
    injectCount: doc.injects.length,
    scoringModel: doc.scoring.model,
  }
}

type Estimate = Pick<ExerciseBlueprintOption, "ramGb" | "cpus" | "vmCount">

/** Setup options estimate only exercise blueprints. Others are estimated when picked. */
export function useBlueprintEstimate(bp: ExerciseBlueprintOption | null): ExerciseBlueprintOption | null {
  const [found, setFound] = useState<Record<string, Estimate | null>>({})
  const missing = bp && bp.ramGb == null && !(bp.id in found) ? bp.id : null
  useEffect(() => {
    if (!missing) return
    let stale = false
    fetch(`/api/exercise/options?estimate=${encodeURIComponent(missing)}`)
      .then((res) => (res.ok ? res.json() : { estimate: null }))
      .catch(() => ({ estimate: null }))
      .then((data: { estimate: Estimate | null }) => !stale && setFound((cur) => ({ ...cur, [missing]: data.estimate })))
    return () => {
      stale = true
    }
  }, [missing])
  return useMemo(() => (bp && bp.ramGb == null && found[bp.id] ? { ...bp, ...found[bp.id] } : bp), [bp, found])
}
