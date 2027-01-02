import { renderToStaticMarkup } from "react-dom/server"
import { describe, expect, it } from "vitest"
import { CellBoard, type CellBoardMember } from "@/components/exercise/cell-board"
import { controlZoneDetail, isSlotDeployed } from "@/components/exercise/exercise-status"
import { ExerciseVmsPanel, type ExerciseVmView } from "@/components/exercise/exercise-vms-panel"
import { viewedBuiltInCatalog, viewedSavedScenario } from "@/components/exercise/scenario-viewer-dialog"
import { TeamSetupPanel } from "@/components/exercise/team-setup-panel"
import { EXERCISE_EFFECT_CATALOG } from "@/lib/exercise/catalog"
import { yamlToScenarioDraft } from "@/lib/exercise/scenario-builder"
import type {
  ControlZoneState,
  ExerciseRecord,
  ExerciseScenarioRecord,
  ExerciseSlot,
} from "@/lib/exercise/types"

const noop = () => {}
const never = async () => false

const slot = (patch: Partial<ExerciseSlot>): ExerciseSlot => ({
  id: "s1",
  exerciseId: "x1",
  name: "Blue Team 1",
  rangeId: "EX1",
  rangeNumber: null,
  blueprintId: "src/training-range",
  hotcloneSourceId: null,
  hotcloneJobId: null,
  cleanSnapshotName: "clean",
  calderaUrl: null,
  calderaHasApiKey: false,
  calderaTransport: "guest_agent",
  calderaVmProxmoxId: null,
  testingEnabled: false,
  testingCheckedAt: null,
  cleanSnapshotAt: null,
  status: "ready",
  lastError: null,
  createdAt: 1,
  updatedAt: 1,
  ...patch,
})

const vm = (patch: Partial<ExerciseVmView> = {}) =>
  ({
    exerciseId: "x1",
    slotId: "s1",
    rangeId: "EX1",
    name: "EX1-dc01",
    proxmoxId: 201,
    cell: "blue",
    zone: "it",
    roleTag: "dc",
    ip: "10.1.20.10",
    viewOnly: false,
    canPower: true,
    ...patch,
  }) as ExerciseVmView

function setup(slots: ExerciseSlot[], vms: ExerciseVmView[], state: ControlZoneState = "ready") {
  return renderToStaticMarkup(
    <TeamSetupPanel
      exercise={{ id: "x1", redOpsMode: "caldera", controlRangeId: "CTRL1", controlCalderaTransport: "guest_agent" } as ExerciseRecord}
      controlZone={{ rangeId: "CTRL1", state, checkedAt: 1 }}
      slots={slots}
      vms={vms}
      members={[]}
      memberSlotId={null}
      setupOptions={null}
      canManage
      busy={null}
      pendingMembers={new Set()}
      onSlotAction={noop}
      onAddTeam={never}
      onRenameTeam={never}
      onRemoveTeam={noop}
      onMoveMember={noop}
      onMapVm={noop}
      onAttachControlZone={noop}
      onDeployControlZone={noop}
      onSaveCaldera={never}
      onRediscoverCaldera={noop}
    />,
  )
}

describe("isSlotDeployed", () => {
  it("needs VMs when the last action failed", () => {
    expect(isSlotDeployed({ status: "ready" }, 0)).toBe(true)
    expect(isSlotDeployed({ status: "error" }, 0)).toBe(false)
    expect(isSlotDeployed({ status: "error" }, 3)).toBe(true)
    expect(isSlotDeployed({ status: "not_deployed" }, 3)).toBe(false)
    expect(isSlotDeployed({ status: "provisioning" }, 3)).toBe(false)
  })
})

describe("team setup", () => {
  it("shows only Deploy for a range that does not exist", () => {
    const html = setup([slot({ status: "not_deployed" })], [])
    expect(html).toContain("Not deployed")
    expect(html).toContain("Deploy</button>")
    expect(html.toLowerCase()).not.toContain("testing mode")
    expect(html).not.toContain("snapshot")
  })

  it("warns about testing mode only while it is off on a deployed range", () => {
    expect(setup([slot({})], [vm()])).toContain("Testing mode off")
    const on = setup([slot({ testingEnabled: true })], [vm()])
    expect(on).not.toContain("Testing mode off")
    expect(on).toContain("internet blocked")
  })

  it("offers a reset only when there is a clean snapshot", () => {
    expect(setup([slot({})], [vm()])).not.toContain("Reset</button>")
    expect(setup([slot({ cleanSnapshotAt: 1 })], [vm()])).toContain("Reset</button>")
  })

  it("keeps the transport out of sight", () => {
    expect(setup([slot({})], [vm()])).not.toContain("guest_agent")
  })

  it("reports a deleted Control Zone", () => {
    expect(setup([], [], "missing")).toContain(controlZoneDetail("missing", "CTRL1"))
  })
})

describe("VM list", () => {
  const list = (patch: Partial<Parameters<typeof ExerciseVmsPanel>[0]>) =>
    renderToStaticMarkup(
      <ExerciseVmsPanel
        exerciseStatus="running"
        cell="admin"
        slots={[slot({})]}
        vms={[vm()]}
        canManage
        canReadDeployLog
        busy={null}
        onPower={noop}
        onRemoveVm={noop}
        onDeploy={noop}
        {...patch}
      />,
    )

  it("groups blue, red, and support VMs", () => {
    const html = list({
      vms: [vm(), vm({ proxmoxId: 202, name: "EX1-kali", cell: "red" }), vm({ proxmoxId: 203, name: "EX1-inet", cell: "control" })],
    })
    for (const text of ["IT network", "Red VMs", "Support VMs", "EX1-dc01", "EX1-kali", "EX1-inet"]) expect(html).toContain(text)
  })

  it("says what is wrong when a team has no VMs", () => {
    expect(list({ slots: [slot({ status: "not_deployed" })], vms: [] })).toContain("EX1 is not on Ludus.")
    expect(list({ slots: [slot({ status: "provisioning" })], vms: [] })).toContain("when the deploy finishes")
  })

  it("offers the failure details of a broken range to those who may read the log", () => {
    const broken = [slot({ status: "error", lastError: "Ludus reports the range deploy failed." })]
    expect(list({ slots: broken })).toContain("What failed?")
    expect(list({ slots: broken, canReadDeployLog: false, vms: [] })).not.toContain("What failed?")
  })

  it("hides VMs from blue cell during a pause", () => {
    const html = list({ cell: "blue", exerciseStatus: "paused" })
    expect(html).toContain("paused")
    expect(html).not.toContain("EX1-dc01")
  })
})

describe("cell board", () => {
  const teams = [
    { id: "s1", name: "Blue Team 1" },
    { id: "s2", name: "Blue Team 2" },
  ]
  const users = ["blue", "red", "white", "spare"].map((username) => ({ username }))
  const members: CellBoardMember[] = [
    { username: "Blue", cell: "blue", slotId: "s1" },
    { username: "red", cell: "red", slotId: null },
    { username: "white", cell: "white", slotId: null },
  ]
  /** Usernames per column, read from the rendered markup. */
  const columnsOf = (html: string) =>
    Object.fromEntries(
      html
        .split('data-cell-column="')
        .slice(1)
        .map((part) => [part.slice(0, part.indexOf('"')), [...part.matchAll(/data-cell-user="([^"]+)"/g)].map((m) => m[1])]),
    )

  it("puts each user in one column", () => {
    const html = renderToStaticMarkup(<CellBoard users={users} members={members} teams={teams} onMove={noop} />)
    expect(columnsOf(html)).toEqual({
      none: ["spare"],
      "blue:s1": ["blue"],
      "blue:s2": [],
      red: ["red"],
      white: ["white"],
      control: [],
    })
  })

  it("shows blue users whose team was removed", () => {
    const html = renderToStaticMarkup(
      <CellBoard users={users} members={[{ username: "blue", cell: "blue", slotId: "gone" }]} teams={teams} onMove={noop} />,
    )
    expect(columnsOf(html)["blue:none"]).toEqual(["blue"])
  })
})

describe("scenario viewer", () => {
  it("builds readable YAML for the built-in catalog", () => {
    const parsed = yamlToScenarioDraft(viewedBuiltInCatalog().yamlContent)
    expect(parsed.ok && parsed.draft.effects.length).toBe(EXERCISE_EFFECT_CATALOG.length)
  })

  it("names the file after the saved version", () => {
    const viewed = viewedSavedScenario({
      name: "IT and OT",
      slug: "it-ot",
      version: 3,
      status: "approved",
      yamlContent: "x",
    } as ExerciseScenarioRecord)
    expect(viewed).toMatchObject({ subtitle: "Version 3", fileName: "it-ot-v3.yml", yamlContent: "x" })
  })
})
