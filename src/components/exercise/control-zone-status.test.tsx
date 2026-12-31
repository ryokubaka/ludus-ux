import { renderToStaticMarkup } from "react-dom/server"
import { describe, expect, it } from "vitest"
import { ExerciseLaunchChecklist } from "@/components/exercise/exercise-launch-checklist"
import { ExerciseSetupWizard } from "@/components/exercise/exercise-setup-wizard"
import type { ExerciseControlZoneRangeOption, ExerciseSetupOptions } from "@/lib/exercise/options-helpers"
import type { ExerciseRecord } from "@/lib/exercise/types"

function setupOptions(zone: Partial<ExerciseControlZoneRangeOption> | null): ExerciseSetupOptions {
  const range: ExerciseControlZoneRangeOption = {
    rangeId: "CTRL1",
    name: "Control Zone",
    rangeNumber: 7,
    rangeState: "SUCCESS",
    calderaVmProxmoxId: 125,
    calderaUrl: null,
    ready: true,
    ...zone,
  }
  return {
    suggestedExerciseName: "Exercise",
    recommendedBlueprintId: null,
    users: [],
    blueprints: [],
    hotclone: { pluginReady: false, pluginProblem: null, recommendedSourceId: null, sources: [] },
    controlZone: {
      blueprintInstalled: true,
      blueprintId: "src/training-control-zone",
      detectedRanges: zone ? [range] : [],
      recommendedRangeId: zone && range.ready ? range.rangeId : null,
      suggestedNewRangeId: "CTRL2",
    },
    existingRanges: [],
    usedRangeIds: [],
    scenarios: [],
    builtInDefaultScenario: {
      name: "Default",
      description: "",
      blueprint: "src/training-range",
      startingScore: 100,
      checkIntervalSeconds: 60,
      effectCount: 0,
      injectCount: 0,
    },
    injectTemplates: [],
    preflight: {
      ludusServiceKeyReady: true,
      proxmoxServiceCredsReady: true,
      proxmoxServiceError: null,
      trainingBlueprintInstalled: true,
      controlZoneReady: Boolean(zone && range.ready),
      hotcloneReady: false,
      nonAdminUsersCount: 0,
    },
  }
}

function checklist(exercise: Partial<ExerciseRecord>, options: ExerciseSetupOptions): string {
  const noop = () => {}
  return renderToStaticMarkup(
    <ExerciseLaunchChecklist
      exercise={{ status: "draft", redOpsMode: "caldera", controlRangeId: null, controlCalderaUrl: null, ...exercise } as ExerciseRecord}
      slots={[]}
      vms={[]}
      members={[]}
      setupOptions={options}
      canManage
      canManageClock
      busy={null}
      onJumpToSetup={noop}
      onProvisionAllSlots={noop}
      onSyncAllSlots={noop}
      onSnapshotAllSlots={noop}
      onStartExercise={noop}
      onDeployControlZone={noop}
      onAttachControlZone={noop}
    />,
  )
}

describe("launch checklist Control Zone step", () => {
  it("stays open, with the state and next step, while the attached zone deploys", () => {
    const html = checklist({ controlRangeId: "CTRL1" }, setupOptions({ rangeState: "DEPLOYING", ready: false }))
    expect(html).toContain("0 of 5 setup steps ready")
    expect(html).toContain("CTRL1 is attached (DEPLOYING)")
    expect(html).toContain("Auto-discover Caldera")
  })

  it("is done for a ready attached zone and for a saved Caldera URL", () => {
    expect(checklist({ controlRangeId: "CTRL1" }, setupOptions({}))).toContain("1 of 5 setup steps ready")
    expect(checklist({ controlCalderaUrl: "http://10.1.99.10:8888" }, setupOptions(null))).toContain(
      "1 of 5 setup steps ready",
    )
  })

  it("offers to attach a ready zone but not a failed one", () => {
    expect(checklist({}, setupOptions({}))).toContain("Attach CTRL1")
    const failed = checklist({}, setupOptions({ rangeState: "ERROR", ready: false }))
    expect(failed).not.toContain("Attach CTRL1")
    expect(failed).toContain("not ready (ERROR)")
    expect(failed).toContain("Deploy Control Zone (CTRL2)")
  })
})

describe("setup wizard Control Zone badge", () => {
  const wizard = (options: ExerciseSetupOptions) =>
    renderToStaticMarkup(<ExerciseSetupWizard options={options} onCreated={() => {}} />)

  it("says ready only for a ready zone", () => {
    expect(wizard(setupOptions({}))).toContain("Control Zone ready")
    for (const options of [setupOptions(null), setupOptions({ rangeState: "ERROR", ready: false })]) {
      const html = wizard(options)
      expect(html).toContain("Requires Control Zone")
      expect(html).not.toContain("Control Zone ready")
    }
  })
})
