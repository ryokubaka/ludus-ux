import { dynamicPageClient } from "@/lib/ui/dynamic-page-client"
import { getLayoutSession } from "@/lib/session/session-layout"
import { requireExerciseGradingPage } from "@/lib/exercise/page-gate"

const ExerciseGradingPageClient = dynamicPageClient(
  () => import("./_grading"),
  "ExerciseGradingPageClient",
)

export default async function ExerciseGradingPage() {
  await getLayoutSession()
  await requireExerciseGradingPage()
  return <ExerciseGradingPageClient />
}
