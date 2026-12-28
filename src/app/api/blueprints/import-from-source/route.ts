/**
 * POST /api/blueprints/import-from-source
 *
 * Installs blueprints from a remote git tree (e.g. ludus-source-bsl/blueprints/*).
 *
 * Tries, in order:
 *  1. Ludus Sources API (POST /sources + POST /sources/{id}/install) — newest Ludus
 *  2. POST /blueprints with fetched YAML — widely available
 *  3. POST /blueprints/from-range + PUT config — older fallback
 *  4. POST /blueprints/import tar.gz — when only import exists without sources
 */

import { NextRequest, NextResponse } from "next/server"
import { resolveAdminImpersonationFromRequest } from "@/lib/admin/admin-impersonation-request"
import { buildBlueprintTarGz } from "@/lib/blueprints/blueprint-bundle"
import {
  createBlueprintFromRangeBundle,
  createBlueprintFromRepoBundle,
  isHttp404Error,
  loadBlueprintRepoBundle,
} from "@/lib/blueprints/blueprint-source-import"
import { effectiveScopeTagFromSession } from "@/lib/session/effective-scope"
import { revalidateLudusResource, revalidateLudusScopeResource } from "@/lib/ludus/ludus-cache-revalidate"
import { logLuxRouteAction } from "@/lib/lux/lux-api-audit"
import { blueprintInstallNameFromFields, isBlueprintInstallName } from "@/lib/blueprints/blueprint-api-path"
import {
  finalizeGlobalSourceBlueprintInstall,
  rememberBlueprintOperator,
  resolveExistingSourceBlueprintInstall,
  resolveGlobalBlueprintServiceApiKeyLive,
  resolveGlobalSourceBlueprintInstallApiKeyLive,
} from "@/lib/blueprints/blueprint-global-install"
import { isSourcePublished } from "@/lib/sources/source-publication"
import { shareBlueprintWithUsersAs } from "@/lib/blueprints/blueprint-share"
import { ludusCallerFromGetUser } from "@/lib/ludus/ludus-user-from-profile"
import { ludusRequest } from "@/lib/ludus/ludus-client"
import { ludusFetch } from "@/lib/ludus/ludus-fetch"
import { resolveSession } from "@/lib/session/session"
import { refreshRevokedAdminCookie } from "@/lib/session/session-admin-check"
import { normalizeGitSourceUrl } from "@/lib/sources/ludus-source-ref"
import { blueprintSourcePrefix, installedBlueprintMatchesSource } from "@/lib/sources/registered-ludus-sources"
import {
  buildLudusApiUrl,
  ensureGitSource,
  findInstalledBlueprintId,
  gitUrlForBadsectorlabs,
  installSourceBlueprints,
  listSources,
  sourceGitUrlById,
} from "@/lib/sources/ludus-source-client"
import { assertSafeTemplateRepoUrl } from "@/lib/templates/safe-template-repo-url"
import { fetchAllRepoBlobs, fetchRepoRawFile } from "@/lib/templates/template-repo-client"

export const maxDuration = 300

interface BlueprintSpec {
  name: string
  gitUrl?: string
  sourceId?: string
  ref?: string
  path?: string
  apiBase?: string
}

const BADSL_API_BASE = "https://api.github.com/repos/badsectorlabs/ludus-source-bsl"

function normalizeBlueprintSpec(spec: BlueprintSpec): BlueprintSpec {
  const name = blueprintInstallNameFromFields(spec)
  return {
    ...spec,
    name,
    path: `blueprints/${name}`,
  }
}

function resolveGitUrl(spec: BlueprintSpec): { gitUrl: string; ref: string } {
  if (spec.gitUrl?.trim()) {
    return { gitUrl: spec.gitUrl.trim(), ref: spec.ref?.trim() || "main" }
  }
  if (spec.apiBase && normalizeApiBase(spec.apiBase) === normalizeApiBase(BADSL_API_BASE)) {
    return { gitUrl: gitUrlForBadsectorlabs(), ref: spec.ref?.trim() || "main" }
  }
  throw new Error(`Blueprint "${spec.name}" is missing gitUrl for Ludus source registration`)
}

/**
 * Ludus already clones this URL. The page sends a registered source's own URL back,
 * which may be ssh, http, or a private host that a new source could not use.
 */
async function isRegisteredSourceUrl(gitUrl: string, apiKey: string): Promise<boolean> {
  const want = normalizeGitSourceUrl(gitUrl)
  const sources = await listSources(apiKey).catch(() => [])
  return sources.some((s) => !!s.url && normalizeGitSourceUrl(s.url) === want)
}

async function resolveGitUrlForSpec(
  spec: BlueprintSpec,
  apiKey: string,
): Promise<{ gitUrl: string; ref: string }> {
  if (spec.gitUrl?.trim()) {
    return { gitUrl: spec.gitUrl.trim(), ref: spec.ref?.trim() || "main" }
  }
  if (spec.sourceId?.trim()) {
    const sources = await listSources(apiKey)
    const want = spec.sourceId.trim().toLowerCase()
    const hit = sources.find(
      (s) => (s.sourceID || s.id || "").trim().toLowerCase() === want,
    )
    if (hit?.url?.trim()) {
      return { gitUrl: hit.url.trim(), ref: spec.ref?.trim() || hit.ref?.trim() || "main" }
    }
  }
  return resolveGitUrl(spec)
}

function normalizeApiBase(apiBase: string): string {
  return apiBase.trim().replace(/\/$/, "").toLowerCase()
}

function relativeBlueprintPath(repoPath: string, blueprintRoot: string): string {
  const prefix = blueprintRoot.endsWith("/") ? blueprintRoot : `${blueprintRoot}/`
  if (repoPath.startsWith(prefix)) return repoPath.slice(prefix.length)
  return repoPath.split("/").pop() ?? repoPath
}

async function importViaTarArchive(
  spec: BlueprintSpec & { path: string; apiBase: string; ref: string },
  apiKey: string,
): Promise<{ blueprintID?: string; message: string }> {
  const blobs = await fetchAllRepoBlobs(spec.apiBase, spec.path, spec.ref)
  if (blobs.length === 0) throw new Error(`No files found under ${spec.path}`)

  const fileEntries = await Promise.all(
    blobs.map(async (blob) => ({
      relativePath: relativeBlueprintPath(blob.path, spec.path),
      content: Buffer.from(await fetchRepoRawFile(spec.apiBase, blob.path, spec.ref), "utf8"),
    })),
  )

  const archive = await buildBlueprintTarGz(fileEntries)
  const formData = new FormData()
  formData.append(
    "archive",
    new Blob([Uint8Array.from(archive)], { type: "application/gzip" }),
    `${spec.name}.tar.gz`,
  )

  const res = await ludusFetch(buildLudusApiUrl("/blueprints/import"), {
    method: "POST",
    headers: { "X-API-KEY": apiKey },
    body: formData,
    cache: "no-store",
  })

  const data = (await res.json().catch(() => null)) as {
    result?: string
    blueprintID?: string
    error?: string
    roleResults?: Array<{ ok?: boolean; name?: string; error?: string }>
  } | null

  if (!res.ok) {
    throw new Error(data?.error || data?.result || `HTTP ${res.status}`)
  }

  let message = data?.result || `Blueprint "${spec.name}" imported successfully`
  const failedRoles = (data?.roleResults ?? []).filter((r) => r.ok === false)
  if (failedRoles.length > 0) {
    message += ` Role install issues: ${failedRoles.map((r) => `${r.name ?? "?"}${r.error ? `: ${r.error}` : ""}`).join("; ")}`
  }

  return { blueprintID: data?.blueprintID, message }
}

async function importViaSourcesApi(
  spec: BlueprintSpec,
  apiKey: string,
): Promise<{ blueprintID: string; message: string }> {
  const normalized = normalizeBlueprintSpec(spec)
  const { gitUrl, ref } = await resolveGitUrlForSpec(normalized, apiKey)
  // POST checked a caller-supplied gitUrl; any other URL came from Ludus itself.
  const sourceID = await ensureGitSource(apiKey, gitUrl, ref)
  const { warnings } = await installSourceBlueprints(apiKey, sourceID, [normalized.name])
  const blueprintID = await findInstalledBlueprintId(apiKey, normalized.name, sourceID)
  if (!blueprintID) {
    throw new Error(
      `Sources install finished but blueprint "${normalized.name}" is not in GET /blueprints — falling back to direct import`,
    )
  }
  let message = `Blueprint "${blueprintID}" installed from Ludus source`
  if (warnings.length > 0) message += `. ${warnings.join("; ")}`
  return { blueprintID, message }
}

function fatalShareWarnings(warnings: string[]): string[] {
  return warnings.filter((warning) => !/already/i.test(warning))
}

/** Install one blueprint on a shared source with the admin key, then grant it to this user. */
async function installPublishedSourceBlueprintForViewer(
  name: string,
  sourceId: string,
  serviceKey: string,
  viewerApiKey: string,
): Promise<{ success: true; blueprintID: string; message: string } | { success: false; message: string }> {
  let warnings: string[] = []
  try {
    const installed = await installSourceBlueprints(serviceKey, sourceId, [name])
    warnings = installed.warnings
  } catch (err) {
    const message = err instanceof Error ? err.message : "Install failed"
    if (!/already installed|already exists/i.test(message)) {
      return { success: false, message }
    }
  }

  const blueprintID = await findInstalledBlueprintId(serviceKey, name, sourceId)
  if (!blueprintID) {
    return {
      success: false,
      message: `Install finished but "${name}" is not on the shared source.`,
    }
  }

  const registered = await listSources(serviceKey)
  const prefix = blueprintSourcePrefix(blueprintID)
  if (
    !installedBlueprintMatchesSource(blueprintID, name, sourceId, {
      installedUrl: sourceGitUrlById(registered, prefix),
      requestedUrl: sourceGitUrlById(registered, sourceId),
      requestedSourceId: sourceId,
    })
  ) {
    return {
      success: false,
      message: `Blueprint "${name}" on this host is from a different git remote than the shared source.`,
    }
  }

  const who = await ludusRequest<unknown>("/user", { apiKey: viewerApiKey })
  const viewerId = who.error ? undefined : ludusCallerFromGetUser(who.data, "")?.userId
  const shareWarnings = viewerId
    ? fatalShareWarnings(await shareBlueprintWithUsersAs(serviceKey, blueprintID, [viewerId]))
    : ["Could not read your Ludus user id to grant access"]
  let message = `Blueprint "${blueprintID}" installed from the shared source`
  const notes = [...warnings, ...shareWarnings].filter(Boolean)
  if (notes.length > 0) message += `. ${notes.join("; ")}`
  if (!viewerId || shareWarnings.length > 0) {
    return { success: false, message }
  }
  return { success: true, blueprintID, message }
}

async function importBlueprintFromSource(
  spec: BlueprintSpec,
  installApiKey: string,
  viewerApiKey: string,
  globalLookupApiKey: string,
  options: { canInstallGlobally: boolean },
): Promise<{ success: true; blueprintID?: string; message: string } | { success: false; message: string }> {
  const normalized = normalizeBlueprintSpec(spec)
  if (!normalized.path || !normalized.apiBase || !normalized.ref) {
    return { success: false, message: "Missing repository path metadata for import" }
  }

  const sourceHint = normalized.sourceId?.trim()
  const existingForViewer = await resolveExistingSourceBlueprintInstall(
    viewerApiKey,
    normalized.name,
    sourceHint,
  )
  if (existingForViewer) {
    return {
      success: true,
      blueprintID: existingForViewer,
      message: `Blueprint "${existingForViewer}" is already available on Ludus`,
    }
  }

  if (!options.canInstallGlobally && sourceHint && isSourcePublished(sourceHint)) {
    const serviceKey =
      globalLookupApiKey && globalLookupApiKey !== viewerApiKey ? globalLookupApiKey : null
    if (!serviceKey) {
      return {
        success: false,
        message: "This shared source cannot be installed until an admin shares it again.",
      }
    }
    return installPublishedSourceBlueprintForViewer(
      normalized.name,
      sourceHint,
      serviceKey,
      viewerApiKey,
    )
  }

  // Admins install once and share with every user. Other users install for themselves
  // (Ludus source add / blueprint install). Do not block on someone else's copy.
  if (options.canInstallGlobally) {
    const existingGlobal = await resolveExistingSourceBlueprintInstall(
      globalLookupApiKey,
      normalized.name,
      sourceHint,
    )
    if (existingGlobal) {
      const shareWarnings = await finalizeGlobalSourceBlueprintInstall(
        globalLookupApiKey,
        existingGlobal,
      )
      let message = `Blueprint "${existingGlobal}" is already installed — shared with all users`
      if (shareWarnings.length > 0) message += `. ${shareWarnings.join("; ")}`
      return { success: true, blueprintID: existingGlobal, message }
    }
  }

  const repoPath = {
    path: normalized.path,
    apiBase: normalized.apiBase,
    ref: normalized.ref,
  }
  const failures: string[] = []

  // 1. Ludus Sources (git catalog install)
  try {
    const r = await importViaSourcesApi(normalized, installApiKey)
    const shareWarnings = options.canInstallGlobally
      ? await finalizeGlobalSourceBlueprintInstall(installApiKey, r.blueprintID)
      : []
    let message = r.message
    if (shareWarnings.length > 0) message += `. ${shareWarnings.join("; ")}`
    return { success: true, blueprintID: r.blueprintID, message }
  } catch (err) {
    if (!isHttp404Error(err)) failures.push(`Sources: ${(err as Error).message}`)
    else failures.push("Sources API not available")
  }

  let bundle
  try {
    bundle = await loadBlueprintRepoBundle(
      normalized.apiBase,
      normalized.path,
      normalized.ref,
      normalized.name,
    )
  } catch (err) {
    return { success: false, message: (err as Error).message }
  }

  // 2. POST /blueprints with YAML from repo
  try {
    const r = await createBlueprintFromRepoBundle(installApiKey, bundle)
    const shareWarnings = options.canInstallGlobally
      ? await finalizeGlobalSourceBlueprintInstall(installApiKey, r.blueprintID)
      : []
    let message = r.message
    if (shareWarnings.length > 0) message += `. ${shareWarnings.join("; ")}`
    return { success: true, blueprintID: r.blueprintID, message }
  } catch (err) {
    failures.push(`Create: ${(err as Error).message}`)
  }

  // 3. from-range + config upload
  try {
    const r = await createBlueprintFromRangeBundle(installApiKey, bundle)
    const shareWarnings = options.canInstallGlobally
      ? await finalizeGlobalSourceBlueprintInstall(installApiKey, r.blueprintID)
      : []
    let message = r.message
    if (shareWarnings.length > 0) message += `. ${shareWarnings.join("; ")}`
    return { success: true, blueprintID: r.blueprintID, message }
  } catch (err) {
    failures.push(`From-range: ${(err as Error).message}`)
  }

  // 4. tar import
  try {
    const r = await importViaTarArchive({ ...spec, ...repoPath }, installApiKey)
    const blueprintID = r.blueprintID
    if (blueprintID && options.canInstallGlobally) {
      const shareWarnings = await finalizeGlobalSourceBlueprintInstall(installApiKey, blueprintID)
      if (shareWarnings.length > 0) {
        r.message += `. ${shareWarnings.join("; ")}`
      }
    }
    return {
      success: true,
      blueprintID: r.blueprintID,
      message: r.message,
    }
  } catch (err) {
    failures.push(`Tar import: ${(err as Error).message}`)
  }

  return {
    success: false,
    message: failures.join(" · "),
  }
}

export async function POST(request: NextRequest) {
  const session = await resolveSession(request)
  if (!session) {
    return NextResponse.json({ error: "Not authenticated" }, { status: 401 })
  }

  let body: { blueprints: BlueprintSpec[] }
  try {
    body = await request.json()
  } catch {
    return NextResponse.json({ error: "Invalid request body" }, { status: 400 })
  }

  const { blueprints } = body
  if (!Array.isArray(blueprints) || blueprints.length === 0) {
    return NextResponse.json({ error: "No blueprints specified" }, { status: 400 })
  }

  const viewerApiKey =
    (await resolveAdminImpersonationFromRequest(session, request)).apiKey || session.apiKey

  for (const spec of blueprints) {
    const normalized = normalizeBlueprintSpec(spec)
    if (!isBlueprintInstallName(normalized.name ?? "")) {
      return NextResponse.json(
        {
          error: `Invalid blueprint name "${spec.name}". Use only letters, numbers, hyphens, underscores, and dots.`,
        },
        { status: 400 },
      )
    }
    if (spec.gitUrl?.trim()) {
      const safeGit = assertSafeTemplateRepoUrl(spec.gitUrl)
      if (!safeGit.ok && !(await isRegisteredSourceUrl(spec.gitUrl, viewerApiKey))) {
        return NextResponse.json(
          { error: `Invalid gitUrl for blueprint "${spec.name}": ${safeGit.error}` },
          { status: 400 },
        )
      }
    }
    // LUX's own fetches from apiBase are checked again in safeRepoFetch, so a source
    // Ludus already clones may carry an address LUX itself will not contact.
    if (spec.apiBase?.trim()) {
      const safeApi = assertSafeTemplateRepoUrl(spec.apiBase)
      if (!safeApi.ok && !(spec.gitUrl?.trim() && (await isRegisteredSourceUrl(spec.gitUrl, viewerApiKey)))) {
        return NextResponse.json(
          { error: `Invalid apiBase for blueprint "${spec.name}": ${safeApi.error}` },
          { status: 400 },
        )
      }
    }
  }

  const {
    apiKey: installApiKey,
    isAdminInstall,
    liveIsAdmin,
  } = await resolveGlobalSourceBlueprintInstallApiKeyLive(session)
  const effectiveInstallApiKey =
    isAdminInstall && installApiKey ? installApiKey : viewerApiKey
  const globalLookupApiKey =
    (await resolveGlobalBlueprintServiceApiKeyLive(session)) || effectiveInstallApiKey

  if (isAdminInstall && installApiKey) {
    await rememberBlueprintOperator(installApiKey)
  }

  const results = await Promise.allSettled(
    blueprints.map((spec) =>
      importBlueprintFromSource(
        spec,
        effectiveInstallApiKey,
        viewerApiKey,
        globalLookupApiKey,
        { canInstallGlobally: isAdminInstall },
      )
        .then((r) => ({
          name: spec.name,
          success: r.success,
          blueprintID: r.success ? r.blueprintID : undefined,
          message: r.message,
        }))
        .catch((e) => ({
          name: spec.name,
          success: false,
          message: (e as Error).message,
        })),
    ),
  )

  const mapped = results.map((r) =>
    r.status === "fulfilled"
      ? r.value
      : { name: "?", success: false, message: String(r.reason) },
  )

  const anyOk = mapped.some((r) => r.success)
  if (anyOk) {
    const scopeTag = effectiveScopeTagFromSession(session)
    revalidateLudusResource("blueprints")
    revalidateLudusScopeResource(scopeTag, "blueprints")
  }

  const allOk = mapped.every((r) => r.success)
  logLuxRouteAction(request, session, {
    outcome: allOk ? "success" : "failure",
    detail: `blueprints=${blueprints.map((b) => b.name).join(",")}`,
  })

  return refreshRevokedAdminCookie(NextResponse.json({ results: mapped }), session, liveIsAdmin)
}
