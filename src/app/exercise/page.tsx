import { dynamicPageClient } from "@/lib/ui/dynamic-page-client"
import { getLayoutSession } from "@/lib/session/session-layout"
import { requireExercisePage } from "@/lib/exercise/page-gate"

const ExercisePageClient = dynamicPageClient(
  () => import("./_exercise"),
  "ExercisePageClient",
)

export default async function ExercisePage() {
  await getLayoutSession()
  await requireExercisePage()
  return <ExercisePageClient />
}
