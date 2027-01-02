/**

 * Server-only prefetch utilities for TanStack Query + Next.js App Router.

 *

 * DESIGN: Non-blocking peek via in-process SWRCache (L1) backed by Next

 * `"use cache"` (L2) in cached-ludus-fetch.ts for cross-worker consistency.

 *

 * Query keys include the same `scopeTag` the browser uses (login|view).

 */



import "server-only"

import { QueryClient, dehydrate } from "@tanstack/react-query"

import type { ResolvedSession } from "@/lib/session/session"

import { SWRCache } from "@/lib/core/server-cache"

import type { AdminData } from "@/lib/admin/admin-data"

import { queryKeys } from "@/lib/ui/query-keys"

import type {

  AnsibleItem,

  GroupObject,

  LogHistoryEntry,

  RangeAccessEntry,

  TemplateObject,

  UserObject,

  RangeObject,

} from "@/lib/core/types"

import type { RangeLogMarkerEnrichment } from "@/lib/logs/range-log-marker-types"

import type { SnapshotsViewData } from "@/lib/range/snapshots-view-data"

import {

  readSelectedRangeCookie,

  resolveSelectedRangeId,

} from "@/lib/range/selected-range-cookie"

import { effectiveScopeTagFromSession } from "@/lib/session/effective-scope"
import { listVisibleLudusSources } from "@/lib/sources/list-visible-ludus-sources"

import {

  cachedAccessibleRanges,

  cachedAnsible,

  cachedAdminData,

  cachedGroups,

  cachedLudusVersion,

  cachedRangeLogEnrichmentForSession,

  cachedRangeConfig,

  cachedRangeLogHistory,

  cachedRangeStatus,

  cachedSnapshotsView,

  cachedTemplates,

  cachedUsers,

} from "@/lib/ludus/cached-ludus-fetch"

import { isHttp404Error } from "@/lib/sources/ludus-source-client"
import { peekHostResourcesPayload } from "@/lib/proxmox/host-resources-cache"
import type { HostResourcesPayload } from "@/lib/proxmox/host-resources"
import { registerLudusSwrInvalidator } from "@/lib/ludus/ludus-cache-revalidate"
import type { LudusCacheResource } from "@/lib/ludus/ludus-cache-tags"
import { exerciseHidesPrefetch, filterExercisePrefetchRanges } from "@/lib/exercise/guard"

// ── L1 SWR caches (non-blocking peek; fetchers populate L2 via cached-ludus-fetch) ──



const rangesCache = new SWRCache<RangeAccessEntry[]>(30_000)

const versionCache = new SWRCache<unknown>(5 * 60_000)

const usersCache = new SWRCache<{ users: UserObject[]; rangeMap: Record<string, string[]> }>(60_000)

const templatesCache = new SWRCache<TemplateObject[]>(60_000)

const groupsCache = new SWRCache<GroupObject[]>(60_000)

const ansibleCache = new SWRCache<AnsibleItem[]>(60_000)
const adminDataCache = new SWRCache<AdminData>(30_000)

const rangeStatusCache = new SWRCache<RangeObject | null>(15_000)

const rangeLogHistoryCache = new SWRCache<LogHistoryEntry[]>(30_000)

const rangeLogEnrichmentCache = new SWRCache<RangeLogMarkerEnrichment>(30_000)

const snapshotsViewCache = new SWRCache<SnapshotsViewData>(60_000)

const rangeConfigCache = new SWRCache<string | null>(30_000)



export type RangePrefetchSlice = "status" | "logHistory" | "logEnrichment" | "snapshots" | "config"



function scopedCacheKey(apiKey: string, scopeTag: string): string {
  return `${scopeTag}:${apiKey}`
}

function rangeCacheKey(apiKey: string, scopeTag: string, rangeId: string): string {
  return `${scopeTag}:${apiKey}:${rangeId}`
}



async function peekAccessibleRanges(

  session: ResolvedSession,

): Promise<RangeAccessEntry[] | null> {

  const scopeTag = effectiveScopeTagFromSession(session)

  const effectiveApiKey = session.impersonationApiKey || session.apiKey

  return rangesCache.peek(scopedCacheKey(effectiveApiKey, scopeTag), () =>
    cachedAccessibleRanges(effectiveApiKey, scopeTag),
  )

}



async function resolvePrefetchRangeId(session: ResolvedSession): Promise<string | null> {

  const accessible = await peekAccessibleRanges(session)

  const cookie = await readSelectedRangeCookie()

  return resolveSelectedRangeId(session, cookie, accessible)

}



export async function prefetchGlobal(session: ResolvedSession | null) {

  const queryClient = new QueryClient()

  try {

    if (!session) return dehydrate(queryClient)



    const scopeTag = effectiveScopeTagFromSession(session)

    const effectiveApiKey = session.impersonationApiKey || session.apiKey

    const isImpersonating = !!session.impersonationUserId



    const ranges = rangesCache.peek(scopedCacheKey(effectiveApiKey, scopeTag), () =>

      cachedAccessibleRanges(effectiveApiKey, scopeTag),

    )



    const version = !isImpersonating

      ? versionCache.peek(`${scopeTag}:global`, () => cachedLudusVersion(session.apiKey, scopeTag))

      : null



    if (ranges) {
      queryClient.setQueryData(queryKeys.accessibleRangesList(scopeTag), await filterExercisePrefetchRanges(session, ranges))
    }

    if (version) queryClient.setQueryData(queryKeys.version(scopeTag), version)

  } catch { /* best-effort */ }

  return dehydrate(queryClient)

}



export async function prefetchAdminData(session: ResolvedSession | null) {

  const queryClient = new QueryClient()

  try {

    if (!session?.isAdmin) return dehydrate(queryClient)



    const scopeTag = effectiveScopeTagFromSession(session)

    const data = adminDataCache.peek(scopedCacheKey(session.apiKey, scopeTag), () =>
      cachedAdminData(session.apiKey, scopeTag),
    )

    if (data) queryClient.setQueryData(queryKeys.adminRangesData(scopeTag), data)

  } catch { /* best-effort */ }

  return dehydrate(queryClient)

}



export async function prefetchUsersData(session: ResolvedSession | null) {

  const queryClient = new QueryClient()

  try {

    if (!session?.isAdmin) return dehydrate(queryClient)



    const scopeTag = effectiveScopeTagFromSession(session)

    const data = usersCache.peek(scopedCacheKey(session.apiKey, scopeTag), () =>
      cachedUsers(session.apiKey, scopeTag),
    )

    if (data) queryClient.setQueryData(queryKeys.users(scopeTag), data)

  } catch { /* best-effort */ }

  return dehydrate(queryClient)

}



export async function prefetchTemplatesData(session: ResolvedSession | null) {

  const queryClient = new QueryClient()

  try {

    if (!session) return dehydrate(queryClient)



    const scopeTag = effectiveScopeTagFromSession(session)

    const effectiveApiKey = session.impersonationApiKey || session.apiKey

    const templates = templatesCache.peek(scopedCacheKey(effectiveApiKey, scopeTag), () =>

      cachedTemplates(effectiveApiKey, scopeTag),

    )

    if (templates) queryClient.setQueryData(queryKeys.templates(scopeTag), templates)

  } catch { /* best-effort */ }

  return dehydrate(queryClient)

}



export async function prefetchGroupsData(session: ResolvedSession | null) {

  const queryClient = new QueryClient()

  try {

    if (!session) return dehydrate(queryClient)



    const scopeTag = effectiveScopeTagFromSession(session)

    const effectiveApiKey = session.impersonationApiKey || session.apiKey

    const groups = groupsCache.peek(scopedCacheKey(effectiveApiKey, scopeTag), () =>

      cachedGroups(effectiveApiKey, scopeTag),

    )

    if (groups) queryClient.setQueryData(queryKeys.groups(scopeTag), groups)

  } catch { /* best-effort */ }

  return dehydrate(queryClient)

}



export async function prefetchBlueprintsData(session: ResolvedSession | null) {

  const queryClient = new QueryClient()

  // Blueprint visibility is ACL-driven and changes when admins install/share source
  // catalogs — skip SSR hydration so the client always fetches live Ludus data.
  void session

  return dehydrate(queryClient)

}



export async function prefetchAnsibleData(session: ResolvedSession | null) {

  const queryClient = new QueryClient()

  try {

    if (!session) return dehydrate(queryClient)



    const scopeTag = effectiveScopeTagFromSession(session)

    const effectiveApiKey = session.impersonationApiKey || session.apiKey

    const ansible = ansibleCache.peek(scopedCacheKey(effectiveApiKey, scopeTag), () =>

      cachedAnsible(effectiveApiKey, scopeTag),

    )

    if (ansible) {
      queryClient.setQueryData(queryKeys.ansible(scopeTag), {
        roles: ansible.filter((i) => (i.type || i.Type) === "role"),
        collections: ansible.filter((i) => (i.type || i.Type) === "collection"),
        all: ansible,
      })
    }

  } catch { /* best-effort */ }

  return dehydrate(queryClient)

}



export async function prefetchRangePageData(

  session: ResolvedSession | null,

  slices: RangePrefetchSlice[],

  options?: { hostResources?: HostResourcesPayload | null },

) {

  const queryClient = new QueryClient()

  try {

    if (!session) return dehydrate(queryClient)



    const scopeTag = effectiveScopeTagFromSession(session)

    const effectiveApiKey = session.impersonationApiKey || session.apiKey

    // Host metrics are cluster-wide, not range-scoped, so prefetch them before
    // the range-id early return. Callers pass a non-blocking `peek` result: a
    // cold cache returns null and starts a background SSH read.
    if (options?.hostResources) {
      queryClient.setQueryData(queryKeys.hostResources(scopeTag), options.hostResources)
    }

    if (slices.length === 0) return dehydrate(queryClient)

    const rangeId = await resolvePrefetchRangeId(session)

    if (!rangeId || (await exerciseHidesPrefetch(session, rangeId))) return dehydrate(queryClient)



    const cacheKey = rangeCacheKey(effectiveApiKey, scopeTag, rangeId)

    const enrichmentKey = `${scopeTag}:${rangeId}`



    if (slices.includes("status")) {

      const status = rangeStatusCache.peek(cacheKey, () =>

        cachedRangeStatus(effectiveApiKey, scopeTag, rangeId),

      )

      if (status) queryClient.setQueryData(queryKeys.rangeStatus(scopeTag, rangeId), status)

    }



    if (slices.includes("logHistory")) {

      const history = rangeLogHistoryCache.peek(cacheKey, () =>

        cachedRangeLogHistory(effectiveApiKey, scopeTag, rangeId),

      )

      if (history) queryClient.setQueryData(queryKeys.rangeLogHistory(scopeTag, rangeId), history)

    }



    if (slices.includes("logEnrichment")) {

      const enrichment = rangeLogEnrichmentCache.peek(enrichmentKey, () =>

        cachedRangeLogEnrichmentForSession(session, scopeTag, rangeId),

      )

      if (enrichment) {

        queryClient.setQueryData(queryKeys.rangeLogEnrichment(scopeTag, rangeId), enrichment)

      }

    }



    if (slices.includes("snapshots")) {

      const snapshots = snapshotsViewCache.peek(cacheKey, () =>

        cachedSnapshotsView(effectiveApiKey, scopeTag, rangeId),

      )

      if (snapshots) queryClient.setQueryData(queryKeys.snapshots(scopeTag, rangeId), snapshots)

    }



    if (slices.includes("config")) {

      const yaml = rangeConfigCache.peek(cacheKey, () =>

        cachedRangeConfig(effectiveApiKey, scopeTag, rangeId),

      )

      if (yaml != null) queryClient.setQueryData(queryKeys.rangeConfig(scopeTag, rangeId), yaml)

    }

  } catch { /* best-effort */ }

  return dehydrate(queryClient)

}



export async function prefetchDashboardData(session: ResolvedSession | null) {

  const hostResources = session ? peekHostResourcesPayload() : null

  const dehydratedState = await prefetchRangePageData(session, ["status", "logHistory", "logEnrichment"], {

    hostResources,

  })

  // The dashboard island renders host metrics during SSR only when this is

  // true, so its hydration output matches the server HTML.

  return { dehydratedState, hasHostResources: hostResources !== null }

}



export async function prefetchLogsData(session: ResolvedSession | null) {

  return prefetchRangePageData(session, ["logHistory", "logEnrichment"])

}



export async function prefetchSnapshotsData(session: ResolvedSession | null) {

  return prefetchRangePageData(session, ["snapshots"])

}



/** Testing page — same range-scoped log data as /logs. */

export async function prefetchTestingData(session: ResolvedSession | null) {

  return prefetchRangePageData(session, ["logHistory", "logEnrichment"])

}



export async function prefetchRangeConfigData(session: ResolvedSession | null) {

  return prefetchRangePageData(session, ["config", "status"])

}



export async function prefetchSourcesData(session: ResolvedSession | null) {

  const queryClient = new QueryClient()

  try {

    if (!session) return dehydrate(queryClient)

    const scopeTag = effectiveScopeTagFromSession(session)

    const effectiveApiKey = session.impersonationApiKey || session.apiKey

    try {

      const sources = await listVisibleLudusSources({
        isAdmin: session.isAdmin,
        apiKey: effectiveApiKey,
      })

      queryClient.setQueryData(queryKeys.sources(scopeTag), { sources, available: true })

    } catch (err) {

      if (!isHttp404Error(err)) throw err

      queryClient.setQueryData(queryKeys.sources(scopeTag), { sources: [], available: false })

    }

  } catch { /* best-effort */ }

  return dehydrate(queryClient)

}

/** Clear L1 SWRCache entries for a specific Ludus resource. */
export function invalidatePrefetchSwrCacheResource(resource: LudusCacheResource): void {
  switch (resource) {
    case "ranges":
      rangesCache.invalidate()
      rangeStatusCache.invalidate()
      rangeLogHistoryCache.invalidate()
      rangeLogEnrichmentCache.invalidate()
      snapshotsViewCache.invalidate()
      rangeConfigCache.invalidate()
      break
    case "version":
      versionCache.invalidate()
      break
    case "users":
      usersCache.invalidate()
      break
    case "templates":
      templatesCache.invalidate()
      break
    case "groups":
      groupsCache.invalidate()
      break
    case "ansible":
      ansibleCache.invalidate()
      break
    case "admin":
      adminDataCache.invalidate()
      break
    case "blueprints":
      // Blueprints skip L1 SSR hydration; nothing to clear in L1.
      break
  }
}

/** Clear L1 SWRCache entries after Ludus mutations (Next `"use cache"` tags are separate). */
export function invalidatePrefetchSwrCaches(): void {
  rangesCache.invalidate()
  versionCache.invalidate()
  usersCache.invalidate()
  templatesCache.invalidate()
  groupsCache.invalidate()
  ansibleCache.invalidate()
  adminDataCache.invalidate()
  rangeStatusCache.invalidate()
  rangeLogHistoryCache.invalidate()
  rangeLogEnrichmentCache.invalidate()
  snapshotsViewCache.invalidate()
  rangeConfigCache.invalidate()
}

registerLudusSwrInvalidator(invalidatePrefetchSwrCacheResource)


