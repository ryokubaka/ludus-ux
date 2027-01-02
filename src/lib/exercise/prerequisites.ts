/**
 * What an exercise range needs on Ludus before it can deploy: the blueprint, the
 * Ansible roles and collections it names, and built Packer templates. Checked and
 * installed with the key that deploys exercise ranges, so a pass here is a pass there.
 */
import "server-only"

import {
  ansibleRequirementsOnly,
  findMissingRequirements,
  findMissingTemplateRequirements,
  mergeBlueprintRequirements,
  resolveBlueprintRequirements,
  type BlueprintRequirement,
} from "@/lib/blueprints/blueprint-dependencies"
import {
  finalizeGlobalSourceBlueprintInstall,
  resolveExistingSourceBlueprintInstall,
} from "@/lib/blueprints/blueprint-global-install"
import { consolidateBlueprintList } from "@/lib/blueprints/blueprint-list-consolidate"
import { normalizeBlueprintList } from "@/lib/blueprints/blueprint-list-normalize"
import {
  fetchInstalledAnsibleServer,
  installMissingAnsibleRequirementsServer,
} from "@/lib/ansible/ansible-requirements-server"
import type { TemplateObject } from "@/lib/core/types"
import { extractArray } from "@/lib/core/utils"
import { rankExerciseBlueprints } from "@/lib/exercise/options-helpers"
import { tryInstallFromRegisteredSources } from "@/lib/hotclone/blueprint-deps"
import { ludusBlueprintApiPath } from "@/lib/ludus/ludus-blueprint-proxy-path"
import { revalidateLudusResource } from "@/lib/ludus/ludus-cache-revalidate"
import { ludusGet, ludusRequest } from "@/lib/ludus/ludus-client"
import {
  createGitSource,
  installFromSource,
  listSourceBlueprints,
  listSources,
  listSourceTemplates,
  sourceRowId,
  syncSource,
  type LudusSourceRow,
} from "@/lib/sources/ludus-source-client"
import {
  ludusSourceGitRef,
  normalizeGitSourceUrl,
  suggestedLudusSourceId,
} from "@/lib/sources/ludus-source-ref"
import { blueprintShortName } from "@/lib/sources/registered-ludus-sources"
import { gitUrlToGithubApiBase } from "@/lib/sources/source-git-catalog"
import { listRepoDirectory } from "@/lib/templates/template-repo-client"

export const EXERCISE_RANGE_BLUEPRINT = "training-range"
export const EXERCISE_CONTROL_BLUEPRINT = "training-control-zone"

const DEFAULT_SOURCE_URL = "https://github.com/ryokubaka/ludus-source-meow"
/** Tried in order. The branch holds the exercise content until it is merged to main. */
const DEFAULT_SOURCE_REFS = ["main", "cursor/cpt-range-blueprint-ffce"]

const INSTALL_TIMEOUT_MS = 240_000

export function exerciseSourceUrl(): string {
  return process.env.LUX_EXERCISE_SOURCE_URL?.trim() || DEFAULT_SOURCE_URL
}

export interface PrerequisiteBlueprint {
  /** Directory name in a source, e.g. `training-range`. */
  name: string
  /** Installed blueprint ID, or null when Ludus does not have it. */
  id: string | null
  /** Registered source that can install it. */
  sourceId: string | null
}

export type PrerequisiteTemplateState = "missing" | "unbuilt" | "building"

export interface PrerequisiteTemplate {
  name: string
  state: PrerequisiteTemplateState
  /** Registered source that has a template Ludus does not. */
  sourceId: string | null
}

export interface ExercisePrerequisites {
  ready: boolean
  /** Added when a blueprint is not installed and no registered source has it. */
  sourceUrl: string
  blueprints: PrerequisiteBlueprint[]
  missingRoles: string[]
  missingTemplates: PrerequisiteTemplate[]
}

export interface PrerequisiteStep {
  label: string
  ok: boolean
  detail?: string
}

export interface PrerequisiteOptions {
  /** The blueprint chosen for team ranges. Defaults to the installed `training-range`. */
  blueprintId?: string
  /**
   * That blueprint is what the teams will deploy. Without this, an unrelated one that is only
   * preselected does not stand in for a `training-range` that is not installed yet.
   */
  exact?: boolean
  /** Also require the shared Caldera server blueprint. */
  controlZone?: boolean
}

interface Inspection {
  status: ExercisePrerequisites
  missingAnsible: BlueprintRequirement[]
}

const message = (err: unknown) => (err instanceof Error ? err.message : String(err))

interface InstalledBlueprint {
  id: string
  name: string
  /** Built for exercises, such as `training-range` or `training-range-lite`. */
  forExercises: boolean
}

async function installedBlueprints(apiKey: string): Promise<InstalledBlueprint[]> {
  const res = await ludusGet<unknown>("/blueprints", { apiKey })
  if (res.error) throw new Error(res.error)
  const rows = consolidateBlueprintList(normalizeBlueprintList(res.data)).map((c) => ({
    id: c.primaryId,
    name: c.displayName,
    description: c.description,
  }))
  const forExercises = new Set(rankExerciseBlueprints(rows).filter((b) => b.recommended).map((b) => b.id))
  return rows.map((row) => ({
    id: row.id,
    name: blueprintShortName({ id: row.id }),
    forExercises: forExercises.has(row.id),
  }))
}

/** The default exercise repository first, so it wins over a fork offering the same name. */
async function sourcesByPreference(apiKey: string): Promise<LudusSourceRow[]> {
  const url = normalizeGitSourceUrl(exerciseSourceUrl())
  const rank = (s: LudusSourceRow) => (s.url && normalizeGitSourceUrl(s.url) === url ? 0 : 1)
  return [...(await listSources(apiKey))].sort((a, b) => rank(a) - rank(b))
}

async function sourceOffering(apiKey: string, sources: LudusSourceRow[], name: string): Promise<string | null> {
  for (const source of sources) {
    const sid = sourceRowId(source)
    const rows = await listSourceBlueprints(apiKey, sid).catch(() => [])
    if (rows.some((row) => blueprintShortName(row) === name)) return sid
  }
  return null
}

async function requirementsFor(apiKey: string, blueprintId: string): Promise<BlueprintRequirement[]> {
  const [config, detail] = await Promise.all([
    ludusRequest<unknown>(ludusBlueprintApiPath(blueprintId, "config"), { apiKey }),
    ludusGet<{ requirements_yaml?: string }>(ludusBlueprintApiPath(blueprintId), { apiKey }),
  ])
  if (config.error) throw new Error(config.error)
  const yaml =
    typeof config.data === "string" ? config.data : ((config.data as { result?: string } | undefined)?.result ?? "")
  if (!yaml.trim()) throw new Error(`Blueprint ${blueprintId} has an empty range config.`)
  return resolveBlueprintRequirements(yaml, detail.data?.requirements_yaml)
}

async function buildingTemplates(apiKey: string): Promise<Set<string>> {
  const res = await ludusGet<unknown>("/templates/status", { apiKey })
  const rows = extractArray<{ template?: string; name?: string }>(res.data)
  return new Set(rows.map((row) => row.template || row.name || "").filter(Boolean))
}

async function inspect(apiKey: string, opts: PrerequisiteOptions): Promise<Inspection> {
  const [installed, sources] = await Promise.all([installedBlueprints(apiKey), sourcesByPreference(apiKey)])

  const names = [EXERCISE_RANGE_BLUEPRINT, ...(opts.controlZone ? [EXERCISE_CONTROL_BLUEPRINT] : [])]
  const blueprints: PrerequisiteBlueprint[] = []
  for (const name of names) {
    const chosen =
      name === EXERCISE_RANGE_BLUEPRINT
        ? installed.find(
            (b) =>
              b.id === opts.blueprintId?.trim() &&
              (opts.exact || b.forExercises || installed.some((other) => other.name === name)),
          )
        : undefined
    const hit = chosen ?? installed.find((b) => b.name === name)
    blueprints.push({
      name: hit?.name ?? name,
      id: hit?.id ?? null,
      sourceId: hit ? null : await sourceOffering(apiKey, sources, name),
    })
  }

  const ids = blueprints.flatMap((b) => (b.id ? [b.id] : []))
  const [requirements, ansible, templatesRes, building] = await Promise.all([
    Promise.all(ids.map((id) => requirementsFor(apiKey, id))),
    fetchInstalledAnsibleServer(apiKey),
    ludusGet<unknown>("/templates", { apiKey }),
    buildingTemplates(apiKey),
  ])
  if (templatesRes.error) throw new Error(templatesRes.error)

  const required = mergeBlueprintRequirements(...requirements)
  const missingAnsible = findMissingRequirements(ansible, ansibleRequirementsOnly(required))
  const templates = extractArray<TemplateObject>(templatesRes.data)
  const missingTemplates: PrerequisiteTemplate[] = findMissingTemplateRequirements(required, templates).map((req) => {
    const row = templates.find((t) => t.name === req.name)
    const isBuilding = building.has(req.name) || /building/i.test(row?.status ?? "")
    return {
      name: req.name,
      state: isBuilding ? "building" : req.templateStatus === "unbuilt" ? "unbuilt" : "missing",
      sourceId: null,
    }
  })

  const absent = missingTemplates.filter((t) => t.state === "missing")
  for (const source of sources) {
    if (absent.every((t) => t.sourceId)) break
    const sid = sourceRowId(source)
    const offered = new Set((await listSourceTemplates(apiKey, sid).catch(() => [])).map((t) => t.name))
    for (const template of absent) {
      if (!template.sourceId && offered.has(template.name)) template.sourceId = sid
    }
  }

  return {
    status: {
      ready: blueprints.every((b) => b.id) && missingAnsible.length === 0 && missingTemplates.length === 0,
      sourceUrl: exerciseSourceUrl(),
      blueprints,
      missingRoles: missingAnsible.map((r) => r.name),
      missingTemplates,
    },
    missingAnsible,
  }
}

export async function checkExercisePrerequisites(
  apiKey: string,
  opts: PrerequisiteOptions = {},
): Promise<ExercisePrerequisites> {
  return (await inspect(apiKey, opts)).status
}

/** The first candidate branch that holds the training range. An explicit ref is used as given. */
export async function resolveExerciseSourceRef(url: string, explicit?: string): Promise<string> {
  if (explicit?.trim()) return explicit.trim()
  const configured = process.env.LUX_EXERCISE_SOURCE_REF?.trim()
  if (configured) return configured
  const apiBase = gitUrlToGithubApiBase(url)
  if (!apiBase) return DEFAULT_SOURCE_REFS[0]!
  for (const ref of DEFAULT_SOURCE_REFS) {
    const found = await listRepoDirectory(apiBase, `blueprints/${EXERCISE_RANGE_BLUEPRINT}`, ref).catch(() => null)
    if (found) return ref
  }
  throw new Error(
    `No ${EXERCISE_RANGE_BLUEPRINT} blueprint was found at ${url} on ${DEFAULT_SOURCE_REFS.join(" or ")}. Enter the branch that has it.`,
  )
}

async function addSource(apiKey: string, url: string, ref: string): Promise<string> {
  const wantRef = ludusSourceGitRef({ ref })
  const existing = (await listSources(apiKey)).find(
    (s) => !!s.url && normalizeGitSourceUrl(s.url) === normalizeGitSourceUrl(url) && ludusSourceGitRef(s) === wantRef,
  )
  const sid = existing
    ? sourceRowId(existing)
    : await createGitSource(apiKey, url, wantRef, { id: suggestedLudusSourceId(url, wantRef) })
  if ((await listSourceBlueprints(apiKey, sid).catch(() => [])).length === 0) await syncSource(apiKey, sid, {})
  return sid
}

/**
 * Add what is missing: the source, its blueprints, Ansible roles and collections,
 * and templates. Template builds are started, not waited for. A failed step does
 * not stop the ones that do not depend on it.
 */
export async function installExercisePrerequisites(
  apiKey: string,
  opts: PrerequisiteOptions & { sourceUrl?: string; sourceRef?: string } = {},
): Promise<{ steps: PrerequisiteStep[]; status: ExercisePrerequisites }> {
  const steps: PrerequisiteStep[] = []
  const step = async (label: string, run: () => Promise<string | void>): Promise<boolean> => {
    try {
      const detail = await run()
      steps.push({ label, ok: true, ...(detail ? { detail } : {}) })
      return true
    } catch (err) {
      steps.push({ label, ok: false, detail: message(err) })
      return false
    }
  }

  let { status } = await inspect(apiKey, opts)
  // A preselected blueprint that did not stand in at first must not once `training-range` is installed.
  if (status.blueprints[0]!.id !== opts.blueprintId) opts = { ...opts, blueprintId: undefined }

  let added: string | null = null
  for (const blueprint of status.blueprints.filter((b) => !b.id)) {
    let sid = blueprint.sourceId ?? added
    if (!sid) {
      const url = opts.sourceUrl?.trim() || exerciseSourceUrl()
      await step("Add the exercise source", async () => {
        const ref = await resolveExerciseSourceRef(url, opts.sourceRef)
        added = await addSource(apiKey, url, ref)
        return `${url} (${ref})`
      })
      sid = added
    }
    if (!sid) continue
    const from = sid
    await step(`Install the ${blueprint.name} blueprint`, async () => {
      const { warnings } = await installFromSource(apiKey, from, { blueprints: [blueprint.name] }, { global: true })
      const id = await resolveExistingSourceBlueprintInstall(apiKey, blueprint.name, from)
      if (!id) throw new Error(warnings.join(" · ") || `${from} did not install ${blueprint.name}.`)
      await finalizeGlobalSourceBlueprintInstall(apiKey, id)
      return warnings.join(" · ") || `From ${from}`
    })
  }
  revalidateLudusResource("blueprints")

  let inspection = await inspect(apiKey, opts)
  if (inspection.missingAnsible.length > 0) {
    await step("Install roles and collections", async () => {
      const ids = inspection.status.blueprints.flatMap((b) => (b.id ? [b.id] : []))
      // Ludus knows where a role that is not on Galaxy comes from.
      for (const id of ids) {
        await ludusRequest(ludusBlueprintApiPath(id, "install"), {
          apiKey,
          method: "POST",
          body: { global: true },
          timeout: INSTALL_TIMEOUT_MS,
        })
      }
      const fromSources = await tryInstallFromRegisteredSources({
        stillMissing: inspection.missingAnsible,
        blueprintId: ids[0],
        adminApiKey: apiKey,
        targetApiKey: apiKey,
      })
      const result = await installMissingAnsibleRequirementsServer(apiKey, fromSources.remaining, { global: true })
      if (!result.ok) throw new Error(result.failed.map((f) => `${f.name}: ${f.error}`).join(" · "))
    })
    revalidateLudusResource("ansible")
    inspection = await inspect(apiKey, opts)
  }

  const bySource = new Map<string, string[]>()
  for (const t of inspection.status.missingTemplates) {
    if (t.state === "missing" && t.sourceId) bySource.set(t.sourceId, [...(bySource.get(t.sourceId) ?? []), t.name])
  }
  for (const [sid, templates] of bySource) {
    await step(`Add templates from ${sid}`, async () => {
      const { warnings } = await installFromSource(apiKey, sid, { templates }, { global: true })
      return warnings.join(" · ") || templates.join(", ")
    })
  }
  if (bySource.size > 0) inspection = await inspect(apiKey, opts)

  const unbuilt = inspection.status.missingTemplates.filter((t) => t.state === "unbuilt").map((t) => t.name)
  if (unbuilt.length > 0) {
    await step("Start template builds", async () => {
      const res = await ludusRequest("/templates", {
        apiKey,
        method: "POST",
        body: { templates: unbuilt },
        timeout: 60_000,
      })
      if (res.error) throw new Error(res.error)
      return unbuilt.join(", ")
    })
    inspection = await inspect(apiKey, opts)
    // Ludus reports a queued build late.
    if (steps.at(-1)?.ok) {
      for (const t of inspection.status.missingTemplates) {
        if (unbuilt.includes(t.name)) t.state = "building"
      }
    }
  }
  revalidateLudusResource("templates")

  status = inspection.status
  return { steps, status }
}
