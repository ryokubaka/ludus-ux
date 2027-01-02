/**
 * Blueprint dependency checking and automated installation for the `hotclone`
 * service account.
 *
 * Hot Clone source ranges (`HCBP*`) are owned and deployed by the `hotclone`
 * Ludus user, not the signed-in admin. Checking the admin's `GET /ansible`
 * misses roles that were installed only in the admin's user directory.
 *
 * This module checks requirements against `hotclone`'s installed Ansible items
 * and cluster Packer templates, and installs missing Ansible roles/collections
 * globally (or directly for `hotclone`) across:
 *   1. Blueprint bulk global install (`POST /blueprints/{id}/install { global: true, forceRoles: true }`)
 *   2. Blueprint per-user bulk install as `hotclone` (sharing the blueprint if needed)
 *   3. Registered Ludus Source local roles/collections (`POST /sources/{id}/install`)
 *   4. Per-item Galaxy install (`POST /ansible/role`, `POST /ansible/collection`) globally then for `hotclone`
 */
import "server-only"

import { ensureAnsibleHomeLayoutAsRoot } from "@/lib/ansible/ansible-home-repair"
import {
  fetchInstalledAnsibleServer,
  installMissingAnsibleRequirementsServer,
} from "@/lib/ansible/ansible-requirements-server"
import { ludusBlueprintPath } from "@/lib/blueprints/blueprint-api-path"
import {
  ansibleRequirementsOnly,
  findMissingRequirements,
  findMissingTemplateRequirements,
  mergeBlueprintRequirements,
  requirementsAtWrongVersion,
  resolveBlueprintRequirements,
  rewriteConfigToInstalledRoles,
  type BlueprintRequirement,
} from "@/lib/blueprints/blueprint-dependencies"
import type {
  AnsibleItem,
  BlueprintDetail,
  BlueprintInstallDepsResponse,
  TemplateObject,
} from "@/lib/core/types"
import { extractArray } from "@/lib/core/utils"
import { ensureHotcloneOperator, HOTCLONE_USERNAME } from "@/lib/hotclone/hotclone-operator"
import { revalidateLudusResource } from "@/lib/ludus/ludus-cache-revalidate"
import { ludusGet, ludusPost, ludusRequest } from "@/lib/ludus/ludus-client"
import {
  installFromSource,
  listSourceCollections,
  listSourceRoles,
  listSources,
  sourceRowId,
} from "@/lib/sources/ludus-source-client"
import { blueprintSourcePrefix } from "@/lib/sources/registered-ludus-sources"

export interface HotcloneBlueprintDependencyCheck {
  blueprintId: string
  targetUser: string
  required: BlueprintRequirement[]
  missing: BlueprintRequirement[]
  /** Ansible requirement names missing for hotclone that ARE present on the admin's account. */
  adminOnlyNames: string[]
  ready: boolean
  /** True when every required Packer template is built on the host. */
  templatesReady: boolean
  requirementsYaml?: string
  detailAvailable: boolean
}

export interface HotcloneBlueprintDependencyInstallResult {
  ok: boolean
  installed: string[]
  failed: Array<{ name: string; error: string }>
  stillMissing: BlueprintRequirement[]
  rewrittenConfigYaml?: string
}

interface BlueprintDetailExtended extends BlueprintDetail {
  sourceID?: string
  source_id?: string
  roleStatus?: Array<{ name?: string; installed?: boolean; subscription?: boolean }>
  templateStatus?: Array<{ name?: string; built?: boolean }>
}

const BULK_INSTALL_TIMEOUT_MS = 180_000

function isHttp404(error: string | undefined, status?: number): boolean {
  if (status === 404) return true
  if (!error) return false
  return /HTTP 404\b/i.test(error) || /\b404 Not Found\b/i.test(error)
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

function roleLastSegment(name: string): string {
  const dot = name.lastIndexOf(".")
  return dot >= 0 ? name.slice(dot + 1) : name
}

function namesMatch(a: string, b: string): boolean {
  const left = a.trim().toLowerCase()
  const right = b.trim().toLowerCase()
  if (!left || !right) return false
  if (left === right) return true
  return roleLastSegment(left) === roleLastSegment(right)
}

function reqKey(req: BlueprintRequirement): string {
  return `${req.kind}:${req.name.trim().toLowerCase()}`
}

async function fetchBlueprintDetailServer(
  apiKey: string,
  blueprintId: string,
): Promise<{
  detail: BlueprintDetailExtended | null
  detailAvailable: boolean
}> {
  const res = await ludusGet<BlueprintDetailExtended>(ludusBlueprintPath(blueprintId), { apiKey })
  if (res.error || res.status >= 400) {
    if (isHttp404(res.error, res.status)) {
      return { detail: null, detailAvailable: false }
    }
    throw new Error(res.error || `Failed to read blueprint detail (HTTP ${res.status})`)
  }
  return { detail: res.data ?? null, detailAvailable: true }
}

async function fetchBlueprintConfigServer(apiKey: string, blueprintId: string): Promise<string> {
  const res = await ludusRequest<unknown>(ludusBlueprintPath(blueprintId, "config"), { apiKey })
  if (res.error || res.status >= 400) {
    throw new Error(res.error || `Failed to read blueprint config (HTTP ${res.status})`)
  }
  const raw = res.data
  const yaml =
    typeof raw === "string"
      ? raw
      : raw && typeof raw === "object" && typeof (raw as { result?: unknown }).result === "string"
        ? (raw as { result: string }).result
        : ""
  if (!yaml.trim()) throw new Error("Blueprint config is empty")
  return yaml
}

async function fetchTemplatesServer(apiKey: string): Promise<TemplateObject[]> {
  const res = await ludusGet<unknown>("/templates", { apiKey })
  if (res.error || res.status >= 400) {
    throw new Error(res.error || `Failed to list templates (HTTP ${res.status})`)
  }
  return extractArray<TemplateObject>(res.data)
}

function requirementsFromRoleStatus(detail: BlueprintDetailExtended | null): BlueprintRequirement[] {
  const out: BlueprintRequirement[] = []
  for (const row of detail?.roleStatus ?? []) {
    const name = row?.name?.trim()
    if (!name) continue
    out.push({ kind: "role", name })
  }
  return out
}

function missingAnsibleWithVersionMismatch(
  installed: AnsibleItem[],
  requiredAnsible: BlueprintRequirement[],
): BlueprintRequirement[] {
  const missing = findMissingRequirements(installed, requiredAnsible)
  const wrongVersion = requirementsAtWrongVersion(installed, requiredAnsible)
  if (wrongVersion.length === 0) return missing
  const seen = new Set(missing.map(reqKey))
  const combined = [...missing]
  for (const req of wrongVersion) {
    if (!seen.has(reqKey(req))) {
      seen.add(reqKey(req))
      combined.push(req)
    }
  }
  return combined
}

/**
 * Check blueprint requirements against the `hotclone` Ludus account's installed
 * Ansible roles/collections and the host's Packer templates.
 */
export async function checkHotcloneBlueprintDependencies(opts: {
  blueprintId: string
  adminApiKey?: string
  hotcloneApiKey?: string
  configYaml?: string
  requirementsYaml?: string
}): Promise<HotcloneBlueprintDependencyCheck> {
  const blueprintId = opts.blueprintId.trim()
  const adminKey = opts.adminApiKey?.trim() || ""
  let hotcloneKey = opts.hotcloneApiKey?.trim() || ""

  if (!hotcloneKey) {
    if (!adminKey) {
      throw new Error("An admin API key is required to check Hot Clone dependencies.")
    }
    const operator = await ensureHotcloneOperator(adminKey)
    hotcloneKey = operator.apiKey
  }

  const readKey = adminKey || hotcloneKey
  const [hotcloneInstalled, adminInstalled, detailRes, configYaml, templates] = await Promise.all([
    fetchInstalledAnsibleServer(hotcloneKey),
    adminKey ? fetchInstalledAnsibleServer(adminKey).catch(() => [] as AnsibleItem[]) : Promise.resolve([] as AnsibleItem[]),
    blueprintId
      ? fetchBlueprintDetailServer(readKey, blueprintId).catch(() => ({
          detail: null,
          detailAvailable: false,
        }))
      : Promise.resolve({ detail: null, detailAvailable: false }),
    opts.configYaml?.trim()
      ? Promise.resolve(opts.configYaml)
      : fetchBlueprintConfigServer(readKey, blueprintId),
    fetchTemplatesServer(readKey),
  ])

  const requirementsYaml =
    opts.requirementsYaml?.trim() || detailRes.detail?.requirements_yaml?.trim() || undefined
  const required = mergeBlueprintRequirements(
    resolveBlueprintRequirements(configYaml, requirementsYaml),
    requirementsFromRoleStatus(detailRes.detail),
  )

  const requiredAnsible = ansibleRequirementsOnly(required)
  const missingAnsible = missingAnsibleWithVersionMismatch(hotcloneInstalled, requiredAnsible)
  const missingTemplates = findMissingTemplateRequirements(required, templates)
  const missing = [...missingAnsible, ...missingTemplates]

  let adminOnlyNames: string[] = []
  if (adminInstalled.length > 0 && missingAnsible.length > 0) {
    const adminMissingKeys = new Set(
      findMissingRequirements(adminInstalled, missingAnsible).map(reqKey),
    )
    adminOnlyNames = missingAnsible
      .filter((req) => !adminMissingKeys.has(reqKey(req)))
      .map((req) => req.name)
  }

  return {
    blueprintId,
    targetUser: HOTCLONE_USERNAME,
    required,
    missing,
    adminOnlyNames,
    ready: missing.length === 0,
    templatesReady: missingTemplates.length === 0,
    requirementsYaml,
    detailAvailable: detailRes.detailAvailable,
  }
}

function collectResolvedNames(
  before: BlueprintRequirement[],
  after: BlueprintRequirement[],
  installed: Set<string>,
): void {
  const afterKeys = new Set(after.map(reqKey))
  for (const req of before) {
    if (!afterKeys.has(reqKey(req))) {
      installed.add(req.name)
    }
  }
}

async function tryShareBlueprintWithHotclone(
  adminApiKey: string,
  blueprintId: string,
  hotcloneUserId: string,
): Promise<void> {
  if (!adminApiKey || !blueprintId || !hotcloneUserId) return
  await ludusPost(
    ludusBlueprintPath(blueprintId, "share", "users"),
    { userIDs: [hotcloneUserId] },
    { apiKey: adminApiKey },
  ).catch(() => undefined)
}

/**
 * Install missing source-local roles and collections globally with the admin key,
 * then as the target account when that did not make them visible to it.
 */
export async function tryInstallFromRegisteredSources(opts: {
  stillMissing: BlueprintRequirement[]
  blueprintId?: string | null
  blueprintSourceId?: string | null
  adminApiKey?: string
  targetApiKey: string
  log?: (line: string) => void
}): Promise<{ installed: AnsibleItem[]; remaining: BlueprintRequirement[]; errors: Array<{ name: string; error: string }> }> {
  const errors: Array<{ name: string; error: string }> = []
  const adminKey = opts.adminApiKey?.trim() || ""
  if (!adminKey || opts.stillMissing.length === 0) {
    const installed = await fetchInstalledAnsibleServer(opts.targetApiKey)
    return {
      installed,
      remaining: missingAnsibleWithVersionMismatch(installed, opts.stillMissing),
      errors,
    }
  }

  let sources: Awaited<ReturnType<typeof listSources>>
  try {
    sources = await listSources(adminKey)
  } catch {
    const installed = await fetchInstalledAnsibleServer(opts.targetApiKey)
    return {
      installed,
      remaining: missingAnsibleWithVersionMismatch(installed, opts.stillMissing),
      errors,
    }
  }

  const preferred = new Set<string>()
  if (opts.blueprintSourceId?.trim()) preferred.add(opts.blueprintSourceId.trim().toLowerCase())
  if (opts.blueprintId?.trim()) {
    const prefix = blueprintSourcePrefix(opts.blueprintId).trim().toLowerCase()
    if (prefix) preferred.add(prefix)
  }

  // Try the blueprint's own source first, then other registered sources.
  const orderedSources = [...sources].sort((a, b) => {
    const aId = sourceRowId(a).toLowerCase()
    const bId = sourceRowId(b).toLowerCase()
    const aPref = preferred.has(aId) ? 0 : 1
    const bPref = preferred.has(bId) ? 0 : 1
    return aPref - bPref
  })

  let currentInstalled = await fetchInstalledAnsibleServer(opts.targetApiKey)
  let remaining = missingAnsibleWithVersionMismatch(currentInstalled, opts.stillMissing)

  for (const src of orderedSources) {
    if (remaining.length === 0) break
    const sid = sourceRowId(src).trim()
    if (!sid) continue

    const missingRoles = remaining.filter((r) => r.kind === "role")
    const missingCols = remaining.filter((r) => r.kind === "collection")

    const [srcRoles, srcCols] = await Promise.all([
      missingRoles.length > 0 ? listSourceRoles(adminKey, sid).catch(() => []) : Promise.resolve([]),
      missingCols.length > 0 ? listSourceCollections(adminKey, sid).catch(() => []) : Promise.resolve([]),
    ])

    const isLocalScope = (scope: string | undefined) => {
      const s = scope?.trim().toLowerCase()
      return !s || s === "local"
    }

    const matchedLocalRoles: string[] = []
    for (const req of missingRoles) {
      const hit = srcRoles.find(
        (row) => isLocalScope(row.scope) && row.name && namesMatch(row.name, req.name),
      )
      if (hit?.name && !matchedLocalRoles.includes(hit.name)) {
        matchedLocalRoles.push(hit.name)
      }
    }

    const matchedLocalCollections: string[] = []
    for (const req of missingCols) {
      const hit = srcCols.find((row) => {
        const candidate = row.fqcn || row.name
        return isLocalScope(row.scope) && candidate && namesMatch(candidate, req.name)
      })
      const colName = hit?.fqcn || hit?.name
      if (colName && !matchedLocalCollections.includes(colName)) {
        matchedLocalCollections.push(colName)
      }
    }

    if (matchedLocalRoles.length === 0 && matchedLocalCollections.length === 0) continue

    const selection = {
      ...(matchedLocalRoles.length > 0 ? { localRoles: matchedLocalRoles } : {}),
      ...(matchedLocalCollections.length > 0 ? { localCollections: matchedLocalCollections } : {}),
    }

    opts.log?.(
      `Installing ${matchedLocalRoles.length + matchedLocalCollections.length} source Ansible item(s) globally from ${sid}: ${[...matchedLocalRoles, ...matchedLocalCollections].join(", ")}.`,
    )
    try {
      await installFromSource(adminKey, sid, selection, {
        global: true,
        force: true,
        noDeps: true,
      })
    } catch (err) {
      const msg = errorMessage(err)
      opts.log?.(`Global source install from ${sid} returned an error: ${msg}`)
      errors.push({ name: sid, error: msg })
    }

    currentInstalled = await fetchInstalledAnsibleServer(opts.targetApiKey)
    remaining = missingAnsibleWithVersionMismatch(currentInstalled, opts.stillMissing)

    // If global source install didn't make the roles visible to the target account, retry as that account.
    if (remaining.length > 0) {
      const stillRoles = matchedLocalRoles.filter((name) =>
        remaining.some((req) => req.kind === "role" && namesMatch(req.name, name)),
      )
      const stillCols = matchedLocalCollections.filter((name) =>
        remaining.some((req) => req.kind === "collection" && namesMatch(req.name, name)),
      )
      if (stillRoles.length > 0 || stillCols.length > 0) {
        try {
          await installFromSource(
            opts.targetApiKey,
            sid,
            {
              ...(stillRoles.length > 0 ? { localRoles: stillRoles } : {}),
              ...(stillCols.length > 0 ? { localCollections: stillCols } : {}),
            },
            { force: true, noDeps: true },
          )
        } catch (err) {
          errors.push({ name: sid, error: errorMessage(err) })
        }
        currentInstalled = await fetchInstalledAnsibleServer(opts.targetApiKey)
        remaining = missingAnsibleWithVersionMismatch(currentInstalled, opts.stillMissing)
      }
    }
  }

  return { installed: currentInstalled, remaining, errors }
}

/**
 * Automatically install missing blueprint Ansible roles and collections so
 * `hotclone` can save and deploy the range config.
 */
export async function installHotcloneBlueprintDependencies(opts: {
  blueprintId?: string | null
  configYaml?: string
  missing?: BlueprintRequirement[]
  adminApiKey?: string
  hotcloneApiKey?: string
  hotcloneUserId?: string | null
  hotcloneLinuxUser?: string
  log?: (line: string) => void
}): Promise<HotcloneBlueprintDependencyInstallResult> {
  const blueprintId = opts.blueprintId?.trim() || ""
  const adminKey = opts.adminApiKey?.trim() || ""
  let hotcloneKey = opts.hotcloneApiKey?.trim() || ""
  let hotcloneUserId = opts.hotcloneUserId?.trim() || ""
  let hotcloneLinuxUser = opts.hotcloneLinuxUser?.trim() || HOTCLONE_USERNAME

  if (!hotcloneKey) {
    if (!adminKey) {
      throw new Error("An admin API key is required to install Hot Clone dependencies.")
    }
    const operator = await ensureHotcloneOperator(adminKey)
    hotcloneKey = operator.apiKey
    hotcloneUserId = hotcloneUserId || operator.userId
    hotcloneLinuxUser = operator.linuxUser || HOTCLONE_USERNAME
  }

  let blueprintSourceId: string | null = null
  let requirementsYaml: string | undefined
  if (blueprintId) {
    const readKey = adminKey || hotcloneKey
    const detailRes = await fetchBlueprintDetailServer(readKey, blueprintId).catch(() => ({
      detail: null,
      detailAvailable: false,
    }))
    blueprintSourceId = detailRes.detail?.sourceID || detailRes.detail?.source_id || null
    requirementsYaml = detailRes.detail?.requirements_yaml?.trim() || undefined
  }

  let targetAnsible: BlueprintRequirement[]
  if (opts.missing && opts.missing.length > 0) {
    targetAnsible = ansibleRequirementsOnly(opts.missing)
  } else {
    const configYaml =
      opts.configYaml?.trim() ||
      (blueprintId ? await fetchBlueprintConfigServer(adminKey || hotcloneKey, blueprintId) : "")
    targetAnsible = ansibleRequirementsOnly(resolveBlueprintRequirements(configYaml, requirementsYaml))
  }

  let currentInstalled = await fetchInstalledAnsibleServer(hotcloneKey)
  let stillMissing = missingAnsibleWithVersionMismatch(currentInstalled, targetAnsible)

  if (stillMissing.length === 0) {
    return {
      ok: true,
      installed: [],
      failed: [],
      stillMissing: [],
      ...(opts.configYaml ? { rewrittenConfigYaml: rewriteConfigToInstalledRoles(opts.configYaml, currentInstalled) } : {}),
    }
  }

  const installedNames = new Set<string>()
  const failures = new Map<string, string>()

  const refreshAndRecord = async (prevMissing: BlueprintRequirement[]): Promise<BlueprintRequirement[]> => {
    currentInstalled = await fetchInstalledAnsibleServer(hotcloneKey)
    const nextMissing = missingAnsibleWithVersionMismatch(currentInstalled, targetAnsible)
    collectResolvedNames(prevMissing, nextMissing, installedNames)
    return nextMissing
  }

  // Tier 1: Admin bulk global blueprint install (`POST /blueprints/{id}/install { global: true, forceRoles: true }`).
  if (blueprintId && adminKey && stillMissing.length > 0) {
    opts.log?.(
      `Installing ${stillMissing.length} missing Ansible dependency item(s) globally from blueprint ${blueprintId}.`,
    )
    const bulkGlobal = await ludusPost<BlueprintInstallDepsResponse>(
      ludusBlueprintPath(blueprintId, "install"),
      { global: true, forceRoles: true },
      { apiKey: adminKey, timeout: BULK_INSTALL_TIMEOUT_MS },
    )
    if (bulkGlobal.error) {
      opts.log?.(`Global blueprint dependency install warning: ${bulkGlobal.error}`)
    } else {
      for (const r of bulkGlobal.data?.ansibleResults ?? []) {
        if (r.ok === false && r.name) {
          failures.set(r.name, r.error?.trim() || "Blueprint install failed")
        }
      }
    }
    stillMissing = await refreshAndRecord(stillMissing)
  }

  // Tier 2: Bulk blueprint install as `hotclone` (in case Ludus ignored `global: true`).
  if (blueprintId && stillMissing.length > 0) {
    if (adminKey && hotcloneUserId) {
      await tryShareBlueprintWithHotclone(adminKey, blueprintId, hotcloneUserId)
    }
    opts.log?.(
      `${stillMissing.length} dependency item(s) still missing for ${HOTCLONE_USERNAME}; running blueprint dependency install for ${HOTCLONE_USERNAME}.`,
    )
    const bulkUser = await ludusPost<BlueprintInstallDepsResponse>(
      ludusBlueprintPath(blueprintId, "install"),
      { forceRoles: true },
      { apiKey: hotcloneKey, timeout: BULK_INSTALL_TIMEOUT_MS },
    )
    if (bulkUser.error) {
      opts.log?.(`Hotclone blueprint dependency install warning: ${bulkUser.error}`)
    } else {
      for (const r of bulkUser.data?.ansibleResults ?? []) {
        if (r.ok === false && r.name) {
          failures.set(r.name, r.error?.trim() || "Blueprint install failed")
        }
      }
    }
    stillMissing = await refreshAndRecord(stillMissing)
  }

  // Tier 3: Registered Ludus Source local roles/collections (handles local roles not on Galaxy).
  if (stillMissing.length > 0 && adminKey) {
    const prevMissing = stillMissing
    const srcRes = await tryInstallFromRegisteredSources({
      stillMissing,
      blueprintId,
      blueprintSourceId,
      adminApiKey: adminKey,
      targetApiKey: hotcloneKey,
      log: opts.log,
    })
    currentInstalled = srcRes.installed
    stillMissing = missingAnsibleWithVersionMismatch(currentInstalled, targetAnsible)
    collectResolvedNames(prevMissing, stillMissing, installedNames)
    for (const err of srcRes.errors) {
      if (!failures.has(err.name)) failures.set(err.name, err.error)
    }
  }

  // Tier 4a: Per-item Galaxy install globally with admin key.
  if (stillMissing.length > 0 && adminKey) {
    opts.log?.(
      `Installing ${stillMissing.length} remaining Galaxy item(s) globally: ${stillMissing.map((m) => m.name).join(", ")}.`,
    )
    const globalPerItem = await installMissingAnsibleRequirementsServer(adminKey, stillMissing, {
      global: true,
      force: true,
    })
    for (const fail of globalPerItem.failed) {
      failures.set(fail.name, fail.error)
    }
    stillMissing = await refreshAndRecord(stillMissing)
  }

  // Tier 4b: Per-item Galaxy install directly for `hotclone`.
  if (stillMissing.length > 0) {
    opts.log?.(
      `Installing ${stillMissing.length} remaining item(s) directly for ${HOTCLONE_USERNAME}: ${stillMissing.map((m) => m.name).join(", ")}.`,
    )
    const userPerItem = await installMissingAnsibleRequirementsServer(hotcloneKey, stillMissing, {
      force: true,
      linuxUser: hotcloneLinuxUser,
    })
    for (const fail of userPerItem.failed) {
      failures.set(fail.name, fail.error)
    }
    stillMissing = await refreshAndRecord(stillMissing)
  }

  if (installedNames.size > 0) {
    revalidateLudusResource("ansible")
    await ensureAnsibleHomeLayoutAsRoot(hotcloneLinuxUser).catch(() => undefined)
    opts.log?.(`Installed for ${HOTCLONE_USERNAME}: ${[...installedNames].join(", ")}.`)
  }

  // Only report failures for items that are still missing after all tiers.
  const failed = stillMissing.map((req) => ({
    name: req.name,
    error: failures.get(req.name) || `Not available in ${HOTCLONE_USERNAME}'s Ansible list after install`,
  }))

  return {
    ok: stillMissing.length === 0,
    installed: [...installedNames],
    failed,
    stillMissing,
    ...(opts.configYaml
      ? { rewrittenConfigYaml: rewriteConfigToInstalledRoles(opts.configYaml, currentInstalled) }
      : {}),
  }
}
