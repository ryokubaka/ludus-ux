"use client"

import { lazy, Suspense, type ComponentType } from "react"
import { Loader2 } from "lucide-react"

/** Panels load when first shown, so each cell downloads only what it uses. */
function panel<P extends object>(load: () => Promise<ComponentType<P>>): ComponentType<P> {
  const Loaded = lazy(async () => ({ default: await load() }))
  return function LazyPanel(props: P) {
    return (
      <Suspense
        fallback={
          <div className="flex items-center gap-2 py-6 text-sm text-muted-foreground">
            <Loader2 className="h-4 w-4 animate-spin" /> Loading…
          </div>
        }
      >
        <Loaded {...props} />
      </Suspense>
    )
  }
}

export const ExerciseEditDialog = panel(() => import("./exercise-edit-dialog").then((m) => m.ExerciseEditDialog))
export const ActiveScenarioViewer = panel(() => import("./scenario-viewer-dialog").then((m) => m.ActiveScenarioViewer))
export const TeamSetupPanel = panel(() => import("./team-setup-panel").then((m) => m.TeamSetupPanel))
export const ExerciseSetupWizard = panel(() => import("./exercise-setup-wizard").then((m) => m.ExerciseSetupWizard))
export const ExerciseLaunchChecklist = panel(() => import("./exercise-launch-checklist").then((m) => m.ExerciseLaunchChecklist))
export const CalderaConnectorPanel = panel(() => import("./caldera-connector-panel").then((m) => m.CalderaConnectorPanel))
export const ManualRedOpsPanel = panel(() => import("./manual-red-ops-panel").then((m) => m.ManualRedOpsPanel))
export const RedInfraPanel = panel(() => import("./red-infra-panel").then((m) => m.RedInfraPanel))
export const NotificationsQueuePanel = panel(() => import("./notifications-queue-panel").then((m) => m.NotificationsQueuePanel))
export const ScenarioBuilderWizard = panel(() => import("./scenario-builder-wizard").then((m) => m.ScenarioBuilderWizard))
export const GatewayBridgeCard = panel(() => import("./gateway-bridge-card").then((m) => m.GatewayBridgeCard))
export const EmulationPanel = panel(() => import("./emulation-panel").then((m) => m.EmulationPanel))
export const EmulationSummaryPanel = panel(() => import("./emulation-summary").then((m) => m.EmulationSummaryPanel))
export const LiveOpsPanel = panel(() => import("./live-ops-panel").then((m) => m.LiveOpsPanel))
export const WaveBoard = panel(() => import("./wave-board").then((m) => m.WaveBoard))
export const SubmissionsPanel = panel(() => import("./submissions-panel").then((m) => m.SubmissionsPanel))
export const PreflightDialog = panel(() => import("./preflight-dialog").then((m) => m.PreflightDialog))
export const FlowControls = panel(() => import("./flow-controls").then((m) => m.FlowControls))

export const isCalderaOperationRunning = (operation: { state: string }) =>
  operation.state !== "finished" && operation.state !== "cleanup" && operation.state !== "out_of_time"
