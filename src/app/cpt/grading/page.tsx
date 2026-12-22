import { dynamicPageClient } from "@/lib/ui/dynamic-page-client"
import { getLayoutSession } from "@/lib/session/session-layout"
import { requireCptGradingPage } from "@/lib/cpt/page-gate"

const CptGradingPageClient = dynamicPageClient(
  () => import("./_grading"),
  "CptGradingPageClient",
)

export default async function CptGradingPage() {
  await getLayoutSession()
  await requireCptGradingPage()
  return <CptGradingPageClient />
}
