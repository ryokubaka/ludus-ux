import { HydrationBoundary } from "@tanstack/react-query"
import { dynamicPageClient } from "@/lib/ui/dynamic-page-client"
import { getLayoutSession } from "@/lib/session/session-layout"
import { redirectExerciseOnlyUser } from "@/lib/exercise/page-gate"
import { prefetchDashboardData } from "@/lib/core/server-prefetch"

const DashboardPageClient = dynamicPageClient(
  () => import("./_dashboard"),
  "DashboardPageClient",
)

export default async function DashboardPage() {
  const { resolved } = await getLayoutSession()
  await redirectExerciseOnlyUser(resolved)
  const { dehydratedState, hasHostResources } = await prefetchDashboardData(resolved)
  return (
    <HydrationBoundary state={dehydratedState}>
      <DashboardPageClient initialHostResources={hasHostResources} />
    </HydrationBoundary>
  )
}
