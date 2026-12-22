import { dynamicPageClient } from "@/lib/ui/dynamic-page-client"
import { getLayoutSession } from "@/lib/session/session-layout"
import { requireCptPage } from "@/lib/cpt/page-gate"

const CptPageClient = dynamicPageClient(
  () => import("./_cpt"),
  "CptPageClient",
)

export default async function CptPage() {
  await getLayoutSession()
  await requireCptPage()
  return <CptPageClient />
}
