import { HydrationBoundary, QueryClient, dehydrate } from "@tanstack/react-query"
import { listJobs, listSources } from "@/lib/hotclone/store"
import { peekPluginStatus } from "@/lib/hotclone/plugin-service"
import type { HotcloneDeploysResponse, HotcloneSourcesResponse } from "@/lib/hotclone/types"
import { effectiveScopeTagFromSession } from "@/lib/session/effective-scope"
import type { ResolvedSession } from "@/lib/session/session"
import { requireAdminPage } from "@/lib/session/require-admin-page"
import { queryKeys } from "@/lib/ui/query-keys"
import { dynamicPageClient } from "@/lib/ui/dynamic-page-client"

const HotClonesPageClient = dynamicPageClient(
  () => import("./_hotclones"),
  "HotClonesPageClient",
)

/**
 * Sources and recent deploys come straight from SQLite, so the page paints
 * immediately without waiting on host SSH probes. Plugin readiness uses the
 * last known host check when one exists; otherwise Create stays disabled until
 * the client plugin query finishes. Client refetch reconciles in the background.
 */
function prefetchHotclonesPage(session: ResolvedSession) {
  const queryClient = new QueryClient()
  try {
    const scopeTag = effectiveScopeTagFromSession(session)
    const cachedPlugin = peekPluginStatus()
    // Sources come from SQLite. Seed them even when plugin status is still unknown
    // so the table can paint before the host SSH check finishes. Create stays
    // disabled until pluginReady is true.
    const sourcesData: HotcloneSourcesResponse = {
      sources: listSources(),
      pluginReady: cachedPlugin?.ready === true,
    }
    queryClient.setQueryData(queryKeys.hotcloneSources(scopeTag), sourcesData)
    // An impersonating admin sees the impersonated user's deploys through the route.
    if (!session.impersonationUserId) {
      const data: HotcloneDeploysResponse = { jobs: listJobs({ kind: "deploy", limit: 20 }) }
      queryClient.setQueryData(queryKeys.hotcloneDeploys(scopeTag), data)
    }
  } catch {
    /* best-effort: the client fetches on mount */
  }
  return dehydrate(queryClient)
}

export default async function AdminHotClonesPage() {
  const session = await requireAdminPage()
  const dehydratedState = prefetchHotclonesPage(session)
  return (
    <HydrationBoundary state={dehydratedState}>
      <HotClonesPageClient />
    </HydrationBoundary>
  )
}
