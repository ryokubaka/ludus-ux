import { renderToStaticMarkup } from "react-dom/server"
import { describe, expect, it } from "vitest"
import { ExerciseLaunchChecklist } from "@/components/exercise/exercise-launch-checklist"
import { ExerciseSetupWizard } from "@/components/exercise/exercise-setup-wizard"
import type { ExerciseControlZoneRangeOption, ExerciseSetupOptions } from "@/lib/exercise/options-helpers"
import type { ControlZoneState, ExerciseMember, ExerciseRecord, ExerciseSlot, ExerciseVm } from "@/lib/exercise/types"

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

const team = (patch: Partial<ExerciseSlot>) =>
  ({ id: "s1", name: "Blue Team 1", rangeId: "EX1", status: "not_deployed", cleanSnapshotAt: null, ...patch }) as ExerciseSlot

function checklist(
  input: {
    state?: ControlZoneState
    options?: ExerciseSetupOptions
    exercise?: Partial<ExerciseRecord>
    slots?: ExerciseSlot[]
    vms?: ExerciseVm[]
    members?: ExerciseMember[]
  } = {},
): string {
  const noop = () => {}
  const state = input.state ?? "none"
  return renderToStaticMarkup(
    <ExerciseLaunchChecklist
      exercise={{ status: "draft", redOpsMode: "caldera", ...input.exercise } as ExerciseRecord}
      controlZone={{ rangeId: state === "none" || state === "custom" ? null : "CTRL1", state, checkedAt: 1 }}
      slots={input.slots ?? []}
      vms={input.vms ?? []}
      members={input.members ?? []}
      setupOptions={input.options ?? setupOptions(null)}
      canManage
      canManageClock
      busy={null}
      onJumpToSetup={noop}
      onProvisionSlots={noop}
      onSyncAllSlots={noop}
      onSnapshotSlots={noop}
      onStartExercise={noop}
      onDeployControlZone={noop}
      onAttachControlZone={noop}
    />,
  )
}

describe("launch checklist", () => {
  it("counts Caldera as done only while its server is there", () => {
    expect(checklist({ state: "ready" })).toContain("1 of 5 done")
    expect(checklist({ state: "custom" })).toContain("1 of 5 done")
    for (const state of ["none", "missing", "not_deployed", "deploying", "failed", "no_caldera", "stopped"] as const) {
      expect(checklist({ state })).toContain("0 of 5 done")
    }
  })

  it("says a deleted Control Zone is gone, and offers a replacement", () => {
    const html = checklist({ state: "missing" })
    expect(html).toContain("CTRL1 is no longer on Ludus")
    expect(html).toContain("Deploy CTRL2")
  })

  it("offers to attach a ready zone, and nothing while the attached one deploys", () => {
    expect(checklist({ options: setupOptions({}) })).toContain("Attach CTRL1")
    const deploying = checklist({ state: "deploying", options: setupOptions({ rangeState: "DEPLOYING", ready: false }) })
    expect(deploying).not.toContain("Attach CTRL1")
    expect(deploying).not.toContain("Deploy CTRL2")
  })

  it("leaves Caldera out of a manual exercise", () => {
    const html = checklist({ exercise: { redOpsMode: "manual" } })
    expect(html).toContain("0 of 4 done")
    expect(html).not.toContain("Caldera")
  })

  it("does not call a failed deploy ready because it left VMs behind", () => {
    const html = checklist({
      state: "ready",
      slots: [team({ status: "error" })],
      vms: [{ slotId: "s1" } as ExerciseVm],
    })
    expect(html).toContain("Deploy failed: Blue Team 1.")
    expect(html).not.toContain("VMs are ready")
    expect(html).not.toContain("Take snapshots")
  })

  it("offers only the ranges that are not on Ludus", () => {
    const html = checklist({
      state: "ready",
      slots: [
        team({ status: "ready", cleanSnapshotAt: 1 }),
        team({ id: "s2", name: "Blue Team 2", rangeId: "EX2" }),
      ],
    })
    expect(html).toContain("Not deployed: Blue Team 2.")
    expect(html).toContain("Deploy EX2")
  })

  it("is hidden once the exercise has started", () => {
    expect(checklist({ exercise: { status: "running" } })).toBe("")
  })
})

describe("setup wizard Control Zone", () => {
  const wizard = (options: ExerciseSetupOptions) =>
    renderToStaticMarkup(<ExerciseSetupWizard options={options} onCreated={() => {}} />)

  it("says ready only for a ready zone", () => {
    expect(wizard(setupOptions({}))).toContain("Caldera is ready in CTRL1")
    for (const options of [setupOptions(null), setupOptions({ rangeState: "ERROR", ready: false })]) {
      const html = wizard(options)
      expect(html).toContain("No Control Zone selected")
      expect(html).not.toContain("Caldera is ready")
    }
  })
})
