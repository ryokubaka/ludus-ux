/**
 * Deploy-from-Hot-Clone request builders for the four deploy screens.
 *
 * Pure and browser-safe. Each screen turns its own form state into one
 * `HotcloneDeployRequest`; the server validates it again.
 */
import type {
  HotcloneDeployRequest,
  HotcloneDeployTarget,
  HotcloneEntryPoint,
} from "@/lib/hotclone/types"

export type WizardRangeMode = "new" | "existing"

function trimmed(value: string | null | undefined): string {
  return typeof value === "string" ? value.trim() : ""
}

/** Throws when the range ID is empty, so a screen never posts a request with no target. */
function requireRangeId(rangeId: string | null | undefined): string {
  const id = trimmed(rangeId)
  if (!id) throw new Error("A range ID is required to deploy from a Hot Clone.")
  return id
}

function requireSourceId(sourceId: string | null | undefined): string {
  const id = trimmed(sourceId)
  if (!id) throw new Error("A Hot Clone source is required.")
  return id
}

function newTarget(rangeId: string, name: string | null | undefined, description?: string | null): HotcloneDeployTarget {
  const id = requireRangeId(rangeId)
  const label = trimmed(name) || id
  const desc = trimmed(description)
  return desc ? { mode: "new", rangeId: id, name: label, description: desc } : { mode: "new", rangeId: id, name: label }
}

function existingTarget(rangeId: string | null | undefined): HotcloneDeployTarget {
  return { mode: "existing", rangeId: requireRangeId(rangeId) }
}

function wizardTarget(mode: WizardRangeMode, rangeId: string, name?: string | null, description?: string | null): HotcloneDeployTarget {
  return mode === "existing" ? existingTarget(rangeId) : newTarget(rangeId, name, description)
}

function build(
  sourceId: string,
  target: HotcloneDeployTarget,
  entry: HotcloneEntryPoint,
  networkRules?: Record<string, unknown> | null,
  extraGoadExtensions?: readonly string[] | null,
): HotcloneDeployRequest {
  const req: HotcloneDeployRequest = { sourceId: requireSourceId(sourceId), target, entry }
  if (networkRules && typeof networkRules === "object" && !Array.isArray(networkRules)) {
    req.networkRules = networkRules
  }
  const extras = (extraGoadExtensions ?? []).map((e) => e.trim()).filter(Boolean)
  if (extras.length > 0) {
    req.extraGoadExtensions = [...new Set(extras)]
  }
  return req
}

/** `/blueprints` Apply dialog: always a new range from the dialog's ID and name fields. */
export function deployRequestForBlueprintDialog(args: {
  sourceId: string
  rangeId: string
  name: string
  description?: string | null
}): HotcloneDeployRequest {
  return build(args.sourceId, newTarget(args.rangeId, args.name, args.description), "blueprints")
}

/** `/range/new` blueprint method: the wizard's range step picks a new or an existing range. */
export function deployRequestForRangeWizard(args: {
  sourceId: string
  rangeMode: WizardRangeMode
  rangeId: string
  name?: string | null
  description?: string | null
}): HotcloneDeployRequest {
  return build(args.sourceId, wizardTarget(args.rangeMode, args.rangeId, args.name, args.description), "range-new")
}

/**
 * `/goad/new` review step. `networkRules` is the wizard's `network:` snapshot. It is sent only
 * when the user edited rules; otherwise the clone keeps the network the source was built with.
 */
export function deployRequestForGoadWizard(args: {
  sourceId: string
  rangeMode: WizardRangeMode
  rangeId: string
  name?: string | null
  description?: string | null
  networkRules?: Record<string, unknown> | null
  rulesEdited: boolean
  extraGoadExtensions?: readonly string[] | null
}): HotcloneDeployRequest {
  return build(
    args.sourceId,
    wizardTarget(args.rangeMode, args.rangeId, args.name, args.description),
    "goad-new",
    args.rulesEdited ? args.networkRules : null,
    args.extraGoadExtensions,
  )
}

/** `/range/new` Hot Clone Ready method: deploy directly from any ready Blueprint or GOAD source. */
export function deployRequestForHotcloneReady(args: {
  sourceId: string
  rangeMode: WizardRangeMode
  rangeId: string
  name?: string | null
  description?: string | null
  networkRules?: Record<string, unknown> | null
  extraGoadExtensions?: readonly string[] | null
}): HotcloneDeployRequest {
  return build(
    args.sourceId,
    wizardTarget(args.rangeMode, args.rangeId, args.name, args.description),
    "hotclone-ready",
    args.networkRules,
    args.extraGoadExtensions,
  )
}

/**
 * Range Builder: the selected empty range. Also used by the GOAD wizard when it reads a
 * builder handoff that carries `hotcloneSourceId` (rules approved on the canvas count as edited).
 */
export function deployRequestForBuilder(args: {
  sourceId: string
  rangeId: string
  networkRules?: Record<string, unknown> | null
  rulesEdited?: boolean
  extraGoadExtensions?: readonly string[] | null
}): HotcloneDeployRequest {
  return build(
    args.sourceId,
    existingTarget(args.rangeId),
    "range-builder",
    args.rulesEdited ? args.networkRules : null,
    args.extraGoadExtensions,
  )
}
