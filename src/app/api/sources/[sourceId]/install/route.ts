import { NextRequest, NextResponse } from "next/server"
import { effectiveScopeTagFromSession } from "@/lib/session/effective-scope"
import {
  finalizeGlobalSourceBlueprintInstall,
  rememberBlueprintOperator,
  resolveExistingSourceBlueprintInstall,
  resolveGlobalBlueprintServiceApiKeyLive,
  resolveGlobalSourceBlueprintInstallApiKeyLive,
} from "@/lib/blueprints/blueprint-global-install"
import { logLuxRouteAction } from "@/lib/lux/lux-api-audit"
import { revalidateAfterSourceMutation } from "@/lib/ludus/ludus-cache-revalidate"
import {
  installFromSource,
  isSourcesApiUnavailableError,
  listSources,
  type SourceInstallSelection,
} from "@/lib/sources/ludus-source-client"
import { resolveAdminImpersonationFromRequest } from "@/lib/admin/admin-impersonation-request"
import { ensureSourceFresh, sourceIdOf } from "@/lib/sources/source-auto-sync"
import { pinSourceInstallSelection } from "@/lib/sources/source-content-pins"
import type { SourceCatalogVersionPins } from "@/lib/sources/source-install-client"
import { isSourcePublished } from "@/lib/sources/source-publication"
import { requireSourcesSession } from "@/lib/ludus/ludus-sources-route-helpers"
import { liveSessionIsAdmin } from "@/lib/session/session-admin-check"
import { logAndSafeError } from "@/lib/ui/safe-client-error"
import { logError, logWarn } from "@/lib/logs/log-safe"

export const maxDuration = 300

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ sourceId: string }> },
) {
  const { session, apiKey } = await requireSourcesSession(request)
  if (!session || !apiKey) {
    return NextResponse.json({ error: "Not authenticated" }, { status: 401 })
  }

  const { sourceId } = await params
  if (!sourceId?.trim()) {
    return NextResponse.json({ error: "sourceId is required" }, { status: 400 })
  }

  let selection: SourceInstallSelection = {}
  let force = false
  let noDeps: boolean | undefined
  let versions: SourceCatalogVersionPins | undefined
  try {
    const body = await request.json()
    force = Boolean(body?.force)
    if (typeof body?.noDeps === "boolean") noDeps = body.noDeps
    if (body?.versions && typeof body.versions === "object") {
      versions = body.versions as SourceCatalogVersionPins
    }
    if (body?.selection && typeof body.selection === "object") {
      selection = body.selection as SourceInstallSelection
    } else {
      const { force: _force, noDeps: _noDeps, versions: _versions, ...rest } = (body ?? {}) as SourceInstallSelection & {
        force?: boolean
        noDeps?: boolean
        versions?: SourceCatalogVersionPins
      }
      selection = rest
    }
  } catch {
    return NextResponse.json({ error: "Invalid request body" }, { status: 400 })
  }

  if (!(await liveSessionIsAdmin(session)) && isSourcePublished(sourceId)) {
    return NextResponse.json(
      {
        error:
          "This source is shared with all users. An admin installs and updates its blueprints, templates, roles, and collections.",
      },
      { status: 403 },
    )
  }

  const hasItems =
    (selection.blueprints?.length ?? 0) > 0 ||
    (selection.templates?.length ?? 0) > 0 ||
    (selection.localRoles?.length ?? 0) > 0 ||
    (selection.localCollections?.length ?? 0) > 0

  if (!hasItems) {
    return NextResponse.json({ error: "No items selected for install" }, { status: 400 })
  }

  try {
    const viewerApiKey =
      (await resolveAdminImpersonationFromRequest(session, request)).apiKey || apiKey
    const { apiKey: adminInstallKey, isAdminInstall } =
      await resolveGlobalSourceBlueprintInstallApiKeyLive(session)
    const globalLookupApiKey =
      (await resolveGlobalBlueprintServiceApiKeyLive(session)) || adminInstallKey || viewerApiKey
    const blueprintNames = selection.blueprints ?? []
    const installingBlueprints = blueprintNames.length > 0

    if (installingBlueprints && adminInstallKey) {
      await rememberBlueprintOperator(adminInstallKey)
    }

    if (installingBlueprints && !isAdminInstall && !force) {
      const missing: string[] = []
      for (const name of blueprintNames) {
        const existingForViewer = await resolveExistingSourceBlueprintInstall(
          viewerApiKey,
          name,
          sourceId,
        )
        if (!existingForViewer) missing.push(name)
      }
      if (missing.length === 0) {
        const scopeTag = effectiveScopeTagFromSession(session)
        revalidateAfterSourceMutation(scopeTag)
        logLuxRouteAction(request, session, {
          outcome: "success",
          detail: `install-source=${sourceId} already-installed`,
        })
        return NextResponse.json({
          warnings: [],
          data: { result: "Already installed for this user" },
        })
      }
    }

    const installApiKey =
      installingBlueprints && isAdminInstall && adminInstallKey ? adminInstallKey : viewerApiKey

    // Pull tip before install/re-sync so Ludus applies current git tree, not a stale sync.
    try {
      const sources = await listSources(installApiKey)
      const want = sourceId.trim().toLowerCase()
      const src = sources.find((s) => sourceIdOf(s).toLowerCase() === want)
      if (src) await ensureSourceFresh(installApiKey, src)
    } catch (syncErr) {
      logWarn(`[sources/install] pre-install sync failed ${syncErr instanceof Error ? syncErr.message : String(syncErr)}`)
    }

    // Force re-sync defaults to noDeps so blueprint re-sync does not reinstall roles.
    // Admin installs use `global: true` so shared blueprints' roles/collections are
    // also available to `hotclone` and non-admin users.
    const { warnings, data } = await installFromSource(installApiKey, sourceId, selection, {
      force,
      noDeps: noDeps ?? (force ? true : undefined),
      ...(isAdminInstall ? { global: true } : {}),
    })

    // Record catalog tip versions so future bumps show Update available without Ludus versions.
    try {
      await pinSourceInstallSelection(installApiKey, sourceId, selection, versions)
    } catch (pinErr) {
      logError(`[sources/install] pin failed ${pinErr instanceof Error ? pinErr.message : String(pinErr)}`)
    }

    const shareWarnings: string[] = []
    if (installingBlueprints && isAdminInstall && globalLookupApiKey) {
      for (const name of blueprintNames) {
        const blueprintId = await resolveExistingSourceBlueprintInstall(
          globalLookupApiKey,
          name,
          sourceId,
        )
        if (blueprintId) {
          shareWarnings.push(
            ...(await finalizeGlobalSourceBlueprintInstall(globalLookupApiKey, blueprintId)),
          )
        }
      }
    }

    const scopeTag = effectiveScopeTagFromSession(session)
    revalidateAfterSourceMutation(scopeTag)
    logLuxRouteAction(request, session, { outcome: "success", detail: `install-source=${sourceId}` })
    return NextResponse.json({ warnings: [...warnings, ...shareWarnings], data })
  } catch (err) {
    logLuxRouteAction(request, session, { outcome: "failure", detail: `install-source=${sourceId}` })
    if (isSourcesApiUnavailableError(err)) {
      return NextResponse.json(
        { error: "Sources API requires Ludus 2.2.0 or newer." },
        { status: 404 },
      )
    }
    const message = logAndSafeError("sources/install", err, "Source install failed")
    const status = /HTTP 404/i.test((err as Error).message) ? 404 : 502
    return NextResponse.json({ error: message }, { status })
  }
}
