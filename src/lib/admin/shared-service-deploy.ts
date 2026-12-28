import "server-only"

import { ensureAnsibleHomeLayoutAsRoot } from "@/lib/ansible/ansible-home-repair"
import {
  findMissingAnsibleRequirementsServer,
  installMissingAnsibleRequirementsServer,
} from "@/lib/ansible/ansible-requirements-server"
import { bustAdminCache } from "@/lib/admin/admin-data"
import {
  parseRequirementsYaml,
  type BlueprintRequirement,
} from "@/lib/blueprints/blueprint-dependencies"
import type { RangeObject, UserObject } from "@/lib/core/types"
import { extractArray } from "@/lib/core/utils"
import { hotcloneRangeGuard } from "@/lib/hotclone/guard"
import { logWarn } from "@/lib/logs/log-safe"
import { revalidateLudusResource } from "@/lib/ludus/ludus-cache-revalidate"
import { ludusRangeCreateApiKey, ludusRequest } from "@/lib/ludus/ludus-client"
import { readLudusPlatformRequirementsYaml } from "@/lib/ludus/ludus-platform-ansible-requirements"
import {
  extractLudusVersionString,
  resolveRequiredRouterTemplate,
} from "@/lib/ludus/ludus-router-template"
import {
  ludusCallerFromGetUser,
  ludusImpersonationFields,
} from "@/lib/ludus/ludus-user-from-profile"
import { getAllOwnership, setOwnership } from "@/lib/range/range-ownership-store"
import { getSettings } from "@/lib/settings/settings-store"

export type SharedServiceKind = "nexus" | "share"

/** Dedicated admin-only range ID created when an admin has no idle admin-only range. */
export const ADMIN_SHARED_RANGE_ID = "admin-shared"

/** Packer template pinned by Ludus `ludus.yml` for the `share` play (`ADMIN-share`). */
export const SHARED_SERVICE_SHARE_TEMPLATE = "debian-12-x64-server-template"

/** Valid Proxmox pool / Ludus rangeID format (matches Ludus `ProxmoxPoolNameRegexString`). */
const LUDUS_RANGE_ID_RE = /^[A-Za-z][A-Za-z0-9_-]*(?:\/[A-Za-z0-9_-]+){0,2}$/

function assertNever(value: never): never {
  throw new Error(`Unexpected shared service kind: ${String(value)}`)
}

export function isSharedServiceKind(value: unknown): value is SharedServiceKind {
  return value === "nexus" || value === "share"
}

export function isValidLudusRangeId(rangeId: string): boolean {
  const trimmed = rangeId.trim()
  return trimmed.length > 0 && trimmed.length <= 64 && LUDUS_RANGE_ID_RE.test(trimmed)
}

export function sharedServiceDisplayName(service: SharedServiceKind): string {
  switch (service) {
    case "nexus":
      return "Nexus Cache"
    case "share":
      return "Ludus File Share"
    default:
      return assertNever(service)
  }
}

export interface SharedServiceTemplateCheckOk {
  ok: true
  template: string
}

export interface SharedServiceTemplateCheckFail {
  ok: false
  template: string
  reason: "missing" | "need_build" | "list_failed"
  error: string
}

export type SharedServiceTemplateCheck =
  | SharedServiceTemplateCheckOk
  | SharedServiceTemplateCheckFail

function parseTemplateBuiltMap(data: unknown): Map<string, boolean> {
  const map = new Map<string, boolean>()
  const rows = Array.isArray(data)
    ? data
    : data && typeof data === "object" && Array.isArray((data as { templates?: unknown }).templates)
      ? (data as { templates: unknown[] }).templates
      : null
  if (!rows) return map
  for (const row of rows) {
    if (!row || typeof row !== "object") continue
    const name =
      typeof (row as { name?: unknown }).name === "string"
        ? (row as { name: string }).name.trim()
        : ""
    if (!name) continue
    map.set(name, (row as { built?: unknown }).built === true)
  }
  return map
}

/** Resolve the Packer template that Ludus `ludus.yml` clones for a shared service. */
export function resolveSharedServiceTemplateName(
  service: SharedServiceKind,
  opts: {
    ludusVersion?: string | null
    registeredTemplates?: Map<string, boolean> | Set<string> | string[]
  },
): string {
  switch (service) {
    case "nexus":
      // Ludus >= 2.3.2 switched ADMIN-nexus-3-oss from debian-11 to debian-13
      // in lockstep with the default router template.
      return resolveRequiredRouterTemplate({
        ludusVersion: opts.ludusVersion,
        registeredTemplates: opts.registeredTemplates,
      }).template
    case "share":
      // Ludus `ludus.yml` pins ADMIN-share to debian-12-x64-server-template.
      return SHARED_SERVICE_SHARE_TEMPLATE
    default:
      return assertNever(service)
  }
}

export function checkSharedServiceTemplateBuilt(
  service: SharedServiceKind,
  builtMap: Map<string, boolean>,
  ludusVersion?: string | null,
): SharedServiceTemplateCheck {
  const template = resolveSharedServiceTemplateName(service, {
    ludusVersion,
    registeredTemplates: builtMap,
  })
  const label = sharedServiceDisplayName(service)
  if (!builtMap.has(template)) {
    return {
      ok: false,
      template,
      reason: "missing",
      error: `${template} is not registered. Add and Packer-build it on Templates before deploying ${label}.`,
    }
  }
  if (!builtMap.get(template)) {
    return {
      ok: false,
      template,
      reason: "need_build",
      error: `${template} is not built yet. Packer-build it on Templates before deploying ${label}.`,
    }
  }
  return { ok: true, template }
}

/** Live Ludus GET /version + GET /templates check for the exact template a shared service clones. */
export async function assertSharedServiceTemplateReady(
  service: SharedServiceKind,
  apiKey: string,
): Promise<SharedServiceTemplateCheck> {
  try {
    const [versionRes, tplRes] = await Promise.all([
      ludusRequest("/version", { method: "GET", apiKey, timeout: 30_000 }),
      ludusRequest("/templates", { method: "GET", apiKey, timeout: 60_000 }),
    ])

    const ludusVersion = extractLudusVersionString(versionRes.data)
    const fallbackTemplate = resolveSharedServiceTemplateName(service, { ludusVersion })

    if (tplRes.error) {
      return {
        ok: false,
        template: fallbackTemplate,
        reason: "list_failed",
        error: `Could not verify required template ${fallbackTemplate}: ${tplRes.error}`,
      }
    }

    const builtMap = parseTemplateBuiltMap(tplRes.data)
    return checkSharedServiceTemplateBuilt(service, builtMap, ludusVersion)
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    const fallbackTemplate = resolveSharedServiceTemplateName(service, {})
    return {
      ok: false,
      template: fallbackTemplate,
      reason: "list_failed",
      error: `Could not verify required template ${fallbackTemplate}: ${msg}`,
    }
  }
}

export function requiredSharedServiceAnsibleItem(service: SharedServiceKind): BlueprintRequirement {
  switch (service) {
    case "nexus":
      return { kind: "role", name: "ansible-thoteam.nexus3-oss" }
    case "share":
      return { kind: "collection", name: "vladgh.samba" }
    default:
      return assertNever(service)
  }
}

export interface SharedServiceAnsibleDepsResult {
  ok: boolean
  installed: string[]
  error?: string
}

/**
 * Ensure the Ansible role/collection required by Ludus's `nexus` or `share`
 * play is installed for the calling admin, and repair ~/.ansible layout when
 * SSH is available.
 */
export async function ensureSharedServiceAnsibleDeps(
  service: SharedServiceKind,
  apiKey: string,
  linuxUser?: string,
): Promise<SharedServiceAnsibleDepsResult> {
  let req = requiredSharedServiceAnsibleItem(service)

  // Prefer the version pinned in /opt/ludus/ansible/requirements.yml when readable.
  try {
    const yamlText = await readLudusPlatformRequirementsYaml()
    if (yamlText) {
      const parsed = parseRequirementsYaml(yamlText)
      const pinned = parsed.find(
        (item) => item.kind === req.kind && item.name.toLowerCase() === req.name.toLowerCase(),
      )
      if (pinned) req = pinned
    }
  } catch {
    /* SSH unavailable or helper not configured — fall back to unpinned requirement */
  }

  let missing: BlueprintRequirement[]
  try {
    missing = await findMissingAnsibleRequirementsServer(apiKey, [req])
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    logWarn(
      `[deploy-shared-service] Could not check Ansible dependency ${req.name} (continuing): ${msg}`,
    )
    return { ok: true, installed: [] }
  }

  let installed: string[] = []
  if (missing.length > 0) {
    const res = await installMissingAnsibleRequirementsServer(apiKey, missing, { linuxUser })
    if (!res.ok) {
      const detail = res.failed.map((f) => `${f.name}: ${f.error}`).join("; ")
      return {
        ok: false,
        installed: res.installed,
        error: `Failed to install required Ansible ${req.kind} ${req.name}: ${detail || "install failed"}`,
      }
    }
    installed = res.installed
  }

  if (linuxUser?.trim()) {
    await ensureAnsibleHomeLayoutAsRoot(linuxUser, { verify: true }).catch(() => {
      /* best-effort repair */
    })
  }

  return { ok: true, installed }
}

export type SharedServiceRangeReason =
  | "explicit"
  | "admin_shared"
  | "default_empty"
  | "owned_empty"
  | "default_range"
  | "owned_range"
  | "admin_range"
  | "auto_created"

export type ResolveSharedServiceRangeResult =
  | {
      ok: true
      rangeId: string
      createdRange: boolean
      reason: SharedServiceRangeReason
      callerUserId?: string
      callerLinuxUser?: string
    }
  | {
      ok: false
      status: number
      error: string
      code:
        | "invalid_range_id"
        | "range_not_found"
        | "range_busy"
        | "range_not_admin_only"
        | "range_lookup_failed"
        | "shared_deploy_in_progress"
        | "no_admin_range"
    }

const BUSY_STATES = new Set(["DEPLOYING", "WAITING", "DESTROYING"])

function normalizeState(state: string | undefined): string {
  return (state ?? "").trim().toUpperCase()
}

function isEmptyRange(range: RangeObject): boolean {
  const st = normalizeState(range.rangeState)
  const vmCount = Array.isArray(range.VMs) ? range.VMs.length : (range.numberOfVMs ?? 0)
  return vmCount === 0 && (st === "" || st === "NEVER DEPLOYED" || st === "DESTROYED")
}

function getRangeIneligibilityReason(range: RangeObject): string | null {
  const st = normalizeState(range.rangeState)
  if (st === "DEPLOYING" || st === "WAITING") return `Range ${range.rangeID} is currently deploying.`
  if (st === "DESTROYING") return `Range ${range.rangeID} is currently being destroyed.`
  if (range.testingEnabled) {
    return `Range ${range.rangeID} has Testing Mode enabled.`
  }
  const hc = hotcloneRangeGuard(range.rangeID, "deploy")
  if (!hc.allowed) return hc.error
  return null
}

function compareRangesPreferEmpty(a: RangeObject, b: RangeObject): number {
  const emptyA = isEmptyRange(a) ? 0 : 1
  const emptyB = isEmptyRange(b) ? 0 : 1
  if (emptyA !== emptyB) return emptyA - emptyB
  const numA = typeof a.rangeNumber === "number" ? a.rangeNumber : Number.MAX_SAFE_INTEGER
  const numB = typeof b.rangeNumber === "number" ? b.rangeNumber : Number.MAX_SAFE_INTEGER
  if (numA !== numB) return numA - numB
  return a.rangeID.localeCompare(b.rangeID)
}

function extractUserIdsFromRangeUsers(data: unknown): string[] | null {
  if (data == null) return null
  const list = extractArray<unknown>(data)
  if (!Array.isArray(list)) return null
  const out: string[] = []
  for (const item of list) {
    if (typeof item === "string") {
      const t = item.trim()
      if (t) out.push(t)
    } else if (item && typeof item === "object") {
      const uid =
        typeof (item as { userID?: unknown }).userID === "string"
          ? (item as { userID: string }).userID.trim()
          : ""
      if (uid) out.push(uid)
    }
  }
  return out
}

function extractDefaultRangeId(data: unknown): string {
  if (typeof data === "string") return data.trim()
  if (!data || typeof data !== "object") return ""
  const rec = data as {
    defaultRangeID?: unknown
    result?: unknown
    rangeID?: unknown
  }
  if (typeof rec.defaultRangeID === "string") return rec.defaultRangeID.trim()
  if (typeof rec.rangeID === "string") return rec.rangeID.trim()
  if (typeof rec.result === "string") return rec.result.trim()
  if (rec.result && typeof rec.result === "object") {
    const nested = rec.result as { defaultRangeID?: unknown; rangeID?: unknown }
    if (typeof nested.defaultRangeID === "string") return nested.defaultRangeID.trim()
    if (typeof nested.rangeID === "string") return nested.rangeID.trim()
  }
  return ""
}

async function isRangeAdminOnly(
  range: RangeObject,
  apiKey: string,
  adminUserIdsLower: Set<string>,
  ownershipMap: Map<string, string>,
  callerUserIdLower: string | undefined,
): Promise<boolean> {
  const usersRes = await ludusRequest<unknown>(
    `/ranges/${encodeURIComponent(range.rangeID)}/users`,
    { method: "GET", apiKey, timeout: 15_000 },
  )

  if (!usersRes.error && usersRes.status === 200) {
    const userIds = extractUserIdsFromRangeUsers(usersRes.data)
    if (userIds !== null) {
      // Empty list means no non-admin user has been granted access; only admins can access it.
      return userIds.every((uid) => {
        const lower = uid.toLowerCase()
        return lower === "root" || adminUserIdsLower.has(lower)
      })
    }
  }

  // Fallback when /ranges/{id}/users is unavailable: only trust ranges whose known owner is an admin.
  const owner = (ownershipMap.get(range.rangeID) ?? range.userID ?? "").trim().toLowerCase()
  if (owner) return owner === "root" || adminUserIdsLower.has(owner)
  if (range.rangeID.toLowerCase() === ADMIN_SHARED_RANGE_ID) return true
  if (callerUserIdLower && range.rangeID.toLowerCase() === callerUserIdLower) return true
  return false
}

function pickAvailableSharedRangeId(existingIds: Set<string>): string {
  if (!existingIds.has(ADMIN_SHARED_RANGE_ID.toLowerCase())) return ADMIN_SHARED_RANGE_ID
  for (let i = 2; i <= 50; i++) {
    const candidate = `${ADMIN_SHARED_RANGE_ID}-${i}`
    if (!existingIds.has(candidate.toLowerCase())) return candidate
  }
  return `${ADMIN_SHARED_RANGE_ID}-${Date.now().toString(36)}`
}

async function createAdminSharedRange(opts: {
  apiKey: string
  sessionUsername: string
  callerUserId: string
  rangeId: string
}): Promise<{ ok: true; rangeId: string } | { ok: false; status: number; error: string }> {
  const { rootApiKey } = getSettings()
  const createKey = ludusRangeCreateApiKey(opts.apiKey, rootApiKey)
  if (!createKey) {
    return {
      ok: false,
      status: 500,
      error: "No Ludus API key available to create an admin execution range.",
    }
  }

  const createRes = await ludusRequest<Record<string, unknown>>("/ranges/create", {
    method: "POST",
    apiKey: createKey,
    useAdminEndpoint: true,
    body: {
      rangeID: opts.rangeId,
      name: "Admin Shared Services",
      description: "Admin-only execution context for Nexus Cache and Ludus File Share",
      purpose: "Shared infrastructure services",
      userID: [opts.callerUserId],
    },
  })

  if (createRes.error) {
    return {
      ok: false,
      status: createRes.status > 0 ? createRes.status : 502,
      error: createRes.error,
    }
  }

  // Ensure the calling admin has explicit access in PocketBase as well.
  let assignRes = await ludusRequest(
    `/ranges/assign/${encodeURIComponent(opts.callerUserId)}/${encodeURIComponent(opts.rangeId)}`,
    { method: "POST", apiKey: opts.apiKey },
  )
  let alreadyOwned =
    typeof assignRes.error === "string" &&
    assignRes.error.toLowerCase().includes("already has access")
  if (
    assignRes.error &&
    !alreadyOwned &&
    rootApiKey?.trim() &&
    rootApiKey.trim() !== opts.apiKey.trim()
  ) {
    assignRes = await ludusRequest(
      `/ranges/assign/${encodeURIComponent(opts.callerUserId)}/${encodeURIComponent(opts.rangeId)}`,
      { method: "POST", apiKey: rootApiKey.trim() },
    )
    alreadyOwned =
      typeof assignRes.error === "string" &&
      assignRes.error.toLowerCase().includes("already has access")
  }
  if (assignRes.error && !alreadyOwned) {
    logWarn(
      `[deploy-shared-service] assign ${opts.rangeId} to ${opts.callerUserId} returned: ${assignRes.error}`,
    )
  }

  setOwnership(opts.rangeId, opts.callerUserId, opts.sessionUsername)
  bustAdminCache()
  revalidateLudusResource("ranges")

  return { ok: true, rangeId: opts.rangeId }
}

/**
 * Resolve a valid, idle, admin-only Ludus rangeID to serve as the execution
 * context for `POST /range/deploy` with `tags: "nexus" | "share"`.
 *
 * Ludus's `POST /range/deploy` always requires an existing range record (even
 * though `nexus` and `share` deploy into the Proxmox `ADMIN` pool). When an
 * admin's default range is missing (e.g. `ludusadmin` or a deleted/renamed
 * range), omitting `rangeID` fails with 404. Because `nexus` logs the Nexus
 * admin password into the target range's `ansible.log` and `log_history`, this
 * resolver only selects ranges with no non-admin user access, and auto-creates
 * an admin-only `admin-shared` range when none exists.
 */
export async function resolveSharedServiceDeployRange(opts: {
  apiKey: string
  sessionUsername: string
  service: SharedServiceKind
  requestedRangeId?: string
}): Promise<ResolveSharedServiceRangeResult> {
  const { apiKey, sessionUsername, service } = opts
  const requestedRangeId = opts.requestedRangeId?.trim() || undefined

  if (requestedRangeId && !isValidLudusRangeId(requestedRangeId)) {
    return {
      ok: false,
      status: 400,
      code: "invalid_range_id",
      error: `Invalid rangeId "${requestedRangeId}".`,
    }
  }

  const [allRangesRes, accessibleRes, defaultRangeRes, callerRes, allUsersRes] = await Promise.all([
    ludusRequest<unknown>("/range/all", { method: "GET", apiKey, timeout: 30_000 }),
    ludusRequest<unknown>("/ranges/accessible", { method: "GET", apiKey, timeout: 30_000 }),
    ludusRequest<unknown>("/user/default-range", { method: "GET", apiKey, timeout: 15_000 }),
    ludusRequest<unknown>("/user", { method: "GET", apiKey, timeout: 15_000 }),
    ludusRequest<unknown>("/user/all", { method: "GET", apiKey, timeout: 30_000 }),
  ])

  const allRanges = !allRangesRes.error ? extractArray<RangeObject>(allRangesRes.data) : []
  const accessibleRanges = !accessibleRes.error ? extractArray<RangeObject>(accessibleRes.data) : []
  const allUsers = !allUsersRes.error ? extractArray<UserObject>(allUsersRes.data) : []

  const callerProfile =
    ludusCallerFromGetUser(callerRes.data, sessionUsername) ??
    ludusCallerFromGetUser(callerRes.data, "")
  const callerUserId = callerProfile?.userId
  const callerUserIdLower = callerUserId?.toLowerCase()
  const callerLinuxUser = callerProfile
    ? ludusImpersonationFields(callerProfile.user).sshLogin
    : undefined

  const adminUserIdsLower = new Set<string>()
  for (const u of allUsers) {
    if (u?.isAdmin && u.userID?.trim()) {
      adminUserIdsLower.add(u.userID.trim().toLowerCase())
    }
  }
  if (callerUserIdLower) adminUserIdsLower.add(callerUserIdLower)

  let ownershipMap = new Map<string, string>()
  try {
    ownershipMap = getAllOwnership()
  } catch {
    /* SQLite ownership table unavailable in unit test without DB */
  }

  const rangeById = new Map<string, RangeObject>()
  const rangeByLower = new Map<string, RangeObject>()
  for (const r of allRanges) {
    if (!r?.rangeID?.trim()) continue
    rangeById.set(r.rangeID, r)
    rangeByLower.set(r.rangeID.toLowerCase(), r)
  }

  // ── Explicit rangeId requested by caller ───────────────────────────────────
  if (requestedRangeId) {
    if (allRangesRes.error || allRangesRes.status >= 400) {
      return {
        ok: false,
        status: allRangesRes.status >= 400 ? allRangesRes.status : 502,
        code: "range_lookup_failed",
        error: `Could not verify range "${requestedRangeId}" in Ludus (${allRangesRes.error || `HTTP ${allRangesRes.status}`}).`,
      }
    }
    const match = rangeById.get(requestedRangeId) ?? rangeByLower.get(requestedRangeId.toLowerCase())
    if (!match) {
      return {
        ok: false,
        status: 404,
        code: "range_not_found",
        error: `Range "${requestedRangeId}" was not found in Ludus.`,
      }
    }
    const busyReason = getRangeIneligibilityReason(match)
    if (busyReason) {
      return {
        ok: false,
        status: 409,
        code: "range_busy",
        error: busyReason,
      }
    }
    if (service === "nexus") {
      const adminOnly = await isRangeAdminOnly(
        match,
        apiKey,
        adminUserIdsLower,
        ownershipMap,
        callerUserIdLower,
      )
      if (!adminOnly) {
        return {
          ok: false,
          status: 409,
          code: "range_not_admin_only",
          error: `Range "${match.rangeID}" is accessible to non-admin users. Choose an admin-only range so the Nexus admin password is not written to another user's deploy logs.`,
        }
      }
    }
    return {
      ok: true,
      rangeId: match.rangeID,
      createdRange: false,
      reason: "explicit",
      callerUserId,
      callerLinuxUser,
    }
  }

  // ── Automatic selection ────────────────────────────────────────────────────
  // 1. Dedicated `admin-shared` range (reuse if idle & admin-only; block if already deploying).
  const existingAdminShared = rangeByLower.get(ADMIN_SHARED_RANGE_ID)
  if (existingAdminShared) {
    const st = normalizeState(existingAdminShared.rangeState)
    if (st === "DEPLOYING" || st === "WAITING") {
      return {
        ok: false,
        status: 409,
        code: "shared_deploy_in_progress",
        error: `A deployment is already running on "${existingAdminShared.rangeID}". Wait for it to finish or abort it before deploying ${sharedServiceDisplayName(service)}.`,
      }
    }
    if (
      !getRangeIneligibilityReason(existingAdminShared) &&
      (await isRangeAdminOnly(
        existingAdminShared,
        apiKey,
        adminUserIdsLower,
        ownershipMap,
        callerUserIdLower,
      ))
    ) {
      return {
        ok: true,
        rangeId: existingAdminShared.rangeID,
        createdRange: false,
        reason: "admin_shared",
        callerUserId,
        callerLinuxUser,
      }
    }
  }

  const defaultRangeId =
    extractDefaultRangeId(defaultRangeRes.data) ||
    (callerProfile?.user.defaultRangeID ?? "").trim()
  const defaultRange = defaultRangeId
    ? (rangeById.get(defaultRangeId) ?? rangeByLower.get(defaultRangeId.toLowerCase()))
    : undefined

  const accessibleIdsLower = new Set(
    accessibleRanges
      .map((r) => r?.rangeID?.trim().toLowerCase())
      .filter((id): id is string => Boolean(id)),
  )

  const ownerLowerOf = (r: RangeObject): string =>
    (ownershipMap.get(r.rangeID) ?? r.userID ?? "").trim().toLowerCase()

  const isOwnedByCaller = (r: RangeObject): boolean => {
    const idLower = r.rangeID.toLowerCase()
    if (accessibleIdsLower.has(idLower)) return true
    if (!callerUserIdLower) return false
    return ownerLowerOf(r) === callerUserIdLower || idLower === callerUserIdLower
  }

  const isOwnedByAnyAdmin = (r: RangeObject): boolean => {
    const owner = ownerLowerOf(r)
    if (owner && adminUserIdsLower.has(owner)) return true
    return adminUserIdsLower.has(r.rangeID.toLowerCase())
  }

  const eligibleRanges = allRanges.filter((r) => r?.rangeID?.trim() && !getRangeIneligibilityReason(r))

  const orderedCandidates: Array<{ range: RangeObject; reason: SharedServiceRangeReason }> = []
  const seenIds = new Set<string>()
  const pushCandidate = (range: RangeObject | undefined, reason: SharedServiceRangeReason) => {
    if (!range) return
    const key = range.rangeID.toLowerCase()
    if (seenIds.has(key) || getRangeIneligibilityReason(range)) return
    seenIds.add(key)
    orderedCandidates.push({ range, reason })
  }

  // Prefer empty/undeployed admin-only ranges so we do not overwrite a live range's ansible.log.
  if (defaultRange && isEmptyRange(defaultRange)) {
    pushCandidate(defaultRange, "default_empty")
  }
  const callerRanges = eligibleRanges.filter(isOwnedByCaller).sort(compareRangesPreferEmpty)
  for (const r of callerRanges) {
    if (isEmptyRange(r)) pushCandidate(r, "owned_empty")
  }
  if (defaultRange) {
    pushCandidate(defaultRange, "default_range")
  }
  for (const r of callerRanges) {
    pushCandidate(r, "owned_range")
  }
  const otherAdminRanges = eligibleRanges.filter(isOwnedByAnyAdmin).sort(compareRangesPreferEmpty)
  for (const r of otherAdminRanges) {
    pushCandidate(r, "admin_range")
  }

  for (const candidate of orderedCandidates) {
    const adminOnly = await isRangeAdminOnly(
      candidate.range,
      apiKey,
      adminUserIdsLower,
      ownershipMap,
      callerUserIdLower,
    )
    if (adminOnly) {
      return {
        ok: true,
        rangeId: candidate.range.rangeID,
        createdRange: false,
        reason: candidate.reason,
        callerUserId,
        callerLinuxUser,
      }
    }
  }

  // ── Fallback: auto-create an admin-only execution range (`admin-shared`) ───
  if (!callerUserId) {
    return {
      ok: false,
      status: 422,
      code: "no_admin_range",
      error: `No idle admin-only range was found for ${sharedServiceDisplayName(service)}, and LUX could not resolve your Ludus userID to create one automatically. Create a range for your admin user and retry.`,
    }
  }

  const newRangeId = pickAvailableSharedRangeId(new Set(rangeByLower.keys()))
  const created = await createAdminSharedRange({
    apiKey,
    sessionUsername,
    callerUserId,
    rangeId: newRangeId,
  })
  if (!created.ok) {
    const busyCount = allRanges.filter((r) => BUSY_STATES.has(normalizeState(r.rangeState))).length
    const hint =
      busyCount > 0
        ? " Wait for active deployments to finish or create an idle admin range."
        : " Create an admin range or verify the Ludus Admin API URL in Settings."
    return {
      ok: false,
      status: created.status,
      code: "no_admin_range",
      error: `No idle admin-only range is available to run ${sharedServiceDisplayName(service)}, and automatic creation of "${newRangeId}" failed (${created.error}).${hint}`,
    }
  }

  return {
    ok: true,
    rangeId: created.rangeId,
    createdRange: true,
    reason: "auto_created",
    callerUserId,
    callerLinuxUser,
  }
}
