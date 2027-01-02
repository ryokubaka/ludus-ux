import { spawnSync } from "child_process"
import { mkdtempSync, rmSync } from "fs"
import os from "os"
import path from "path"
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest"
import { resetDbForTests } from "@/lib/core/db"
import { invalidateCalderaSlotSnapshotCache } from "@/lib/exercise/caldera-client"
import { fakeCaldera } from "@/lib/exercise/fixtures/fake-caldera"
import { createExerciseScenarioVersion } from "@/lib/exercise/gateway-store"
import { loadExerciseSetupOptions } from "@/lib/exercise/options"
import { matchScenarioBlueprint } from "@/lib/exercise/options-helpers"
import { runExercisePreflight } from "@/lib/exercise/preflight"
import { sharedRead } from "@/lib/exercise/shared-read"
import { createExerciseRecord, createExerciseSlot, listExerciseVms, setExerciseMember, updateExerciseSettings, updateExerciseSlot, upsertExerciseVm } from "@/lib/exercise/store"
import { buildTeamKit, parseKitConfig } from "@/lib/exercise/team-kit"
import type { ExerciseSlot, ExerciseVm } from "@/lib/exercise/types"
import { powerActionRule, validPowerActions } from "@/lib/exercise/vm-power"

const fetchMock = vi.hoisted(() => vi.fn())
const ludusMock = vi.hoisted(() => vi.fn())
vi.mock("@/lib/ludus/ludus-fetch", () => ({ ludusFetch: (...args: unknown[]) => fetchMock(...args) }))
vi.mock("@/lib/ludus/ludus-client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/ludus/ludus-client")>()),
  ludusRequest: (...args: unknown[]) => ludusMock(...args),
}))
vi.mock("@/lib/admin/admin-data", () => ({
  bustAdminCache: vi.fn(),
  getAdminData: async () => ({
    ranges: [{ rangeID: "R1", name: "R1", VMs: [] }],
    users: [{ userID: "ADM", name: "Admin", isAdmin: true }, { userID: "JD", name: "Jane Doe", isAdmin: false }],
    ownership: {},
    ts: 0,
  }),
}))
vi.mock("@/lib/proxmox/host-resources-cache", () => ({ getHostResourcesPayload: async () => null }))

const dir = mkdtempSync(path.join(os.tmpdir(), "lux-preflight-"))
process.env.DATA_DIR = dir
afterAll(() => {
  resetDbForTests()
  rmSync(dir, { recursive: true, force: true })
})

const CONFIG = `
ludus:
  - vm_name: "{{ range_id }}-target01"
    template: debian-13-x64-server-template
    roles: [{ name: x.ludus_caldera_agent }, { name: x.ludus_velociraptor_server }]
    role_vars: { ludus_velociraptor_gui_port: 9999, ludus_velociraptor_admin_password: custom }
  - vm_name: "{{ range_id }}-ws01"
    template: win11-x64-template
    domain: { fqdn: meow.local, role: member }
    roles: [x.ludus_caldera_agent]
  - vm_name: "{{ range_id }}-kali01"
    template: kali
    roles: [x.ludus_openvas]
`

let caldera: ReturnType<typeof fakeCaldera>
let exId: string
let slot: ExerciseSlot

beforeEach(() => {
  resetDbForTests()
  for (const s of ["", "-wal", "-shm"]) rmSync(path.join(dir, `ludus-ux.db${s}`), { force: true })
  invalidateCalderaSlotSnapshotCache()
  caldera = fakeCaldera()
  fetchMock.mockReset().mockImplementation(caldera.fetch)
  const scenario = createExerciseScenarioVersion({
    yamlContent: `name: S\neffects:\n  - { id: aa, label: Present, target_host: target01, check: { kind: linux_file_exists, file_path: ${dir} } }\n  - { id: bb, label: Absent, target_host: target01, caldera: { ability_id: ab-marker }, check: { kind: linux_file_exists, file_path: /nonexistent/x } }\n  - { id: cc, label: Nowhere, target_host: hmi, check: { kind: linux_file_exists, file_path: /x } }`,
    createdBy: "admin",
    status: "approved",
  })
  exId = createExerciseRecord({ name: "Ex", scenarioId: scenario.id, createdBy: "admin" }).id
  updateExerciseSettings(exId, { controlCalderaUrl: "http://10.1.99.10:8888", controlCalderaApiKey: "k", controlCalderaTransport: "direct" })
  slot = createExerciseSlot({ exerciseId: exId, name: "Alpha", rangeId: "EXA" })
  createExerciseSlot({ exerciseId: exId, name: "Bravo", rangeId: "EXB" })
  updateExerciseSlot(slot.id, { status: "ready", testingEnabled: true })
  upsertExerciseVm({ exerciseId: exId, slotId: slot.id, proxmoxId: 101, name: "EXA-target01", hostname: "target01", cell: "blue", os: "linux", ip: "10.2.10.10" })
  upsertExerciseVm({ exerciseId: exId, slotId: slot.id, proxmoxId: 102, name: "EXA-ws01", hostname: "WS01", cell: "blue", os: "windows", ip: "10.2.10.11" })
  upsertExerciseVm({ exerciseId: exId, slotId: slot.id, proxmoxId: 103, name: "EXA-kali01", hostname: "kali01", cell: "red", os: "linux", ip: "10.2.99.1" })
  setExerciseMember(exId, "blue1", "blue", slot.id)
})

const exec = async (vm: ExerciseVm, argv: string[]) => {
  if (vm.os === "windows") return { ok: false, exitCode: null, stdout: "", stderr: "", error: "down" }
  const r = spawnSync(argv[0]!, argv.slice(1), { encoding: "utf8" })
  return { ok: true, exitCode: r.status, stdout: r.stdout, stderr: r.stderr }
}

describe("preflight", () => {
  it("reports staffing, ranges, agents, and dry-run checks", async () => {
    caldera.addAgent("pa", "target01", "exa-blue")
    const res = await runExercisePreflight(exId, { exec, config: (s) => parseKitConfig(CONFIG, s.rangeId) })
    const text = res.items.map((i) => `${i.level} ${i.area}: ${i.message}`).join("\n")
    expect(text).toContain("fail Staffing: No blue members on: Bravo.")
    expect(text).toContain("warn Staffing: No red members")
    expect(text).toContain("fail Range: The range is not ready.")
    expect(text).toContain("pass Isolation")
    expect(text).toContain("warn Snapshot")
    expect(text).toContain("fail Caldera: 1 agent checked in. Missing: WS01.")
    expect(text).toContain("fail Guest agents: No answer from: WS01.")
    expect(text).toContain("pass Checks: 2 checks ran.")
    expect(text).toContain("warn Checks: Already present before the start: Present.")
    expect(text).toContain("warn Checks: No fitting host for: Nowhere.")
    expect(res.failures).toBe(4)
  })
})

describe("team kit", () => {
  it("reads tools and accounts for blue VMs only", () => {
    const kit = buildTeamKit(listExerciseVms(exId), parseKitConfig(CONFIG, "EXA"))
    expect(kit.domain).toBe("meow.local")
    expect(kit.tools).toEqual([{ name: "Velociraptor", url: "https://10.2.10.10:9999", host: "target01", username: "admin", password: "custom" }])
    expect(kit.accounts.map((a) => a.username)).toEqual(["MEOW\\domainadmin", "MEOW\\domainuser", "localuser", "debian"])
    expect(kit.accounts[3]?.scope).toBe("target01")
  })
})

describe("power", () => {
  it("offers valid actions and names the rule", () => {
    expect(validPowerActions(false)).toEqual(["start"])
    expect(validPowerActions(true)).not.toContain("start")
    expect(powerActionRule({ zone: "ot", roleTag: "hmi" }, "reboot")?.id).toBe("unauthorized_ot_reboot")
    expect(powerActionRule({ zone: "it", roleTag: "dc" }, "start")).toBeNull()
  })
})

describe("setup options", () => {
  it("gives exercise control assignable users and nothing else", async () => {
    ludusMock.mockResolvedValue({ status: 200, data: [] })
    const opts = await loadExerciseSetupOptions({ isAdmin: false, actorUsername: "c1", fallbackAdminApiKey: "svc.key" })
    expect(opts.users).toEqual([{ username: "JD", displayName: "Jane Doe (JD)", isAdmin: false }])
    expect(opts.existingRanges).toEqual([])
    expect(opts.blueprints).toEqual([])
  })

  it("hides the Control Zone blueprint and estimates only exercise blueprints", async () => {
    ludusMock.mockReset().mockImplementation(async (p: string) =>
      p === "/blueprints"
        ? { status: 200, data: [{ blueprintID: "src/training-range", name: "Training" }, { blueprintID: "src/training-control-zone", name: "Control Zone" }, { blueprintID: "src/other", name: "Other" }] }
        : { status: 200, data: { result: "ludus:\n  - { vm_name: a, ram_gb: 2, cpus: 1 }" } },
    )
    const opts = await loadExerciseSetupOptions({ isAdmin: true, actorUsername: "admin", fallbackAdminApiKey: "svc.key" })
    expect(opts.blueprints.map((b) => b.id)).toEqual(["src/training-range", "src/other"])
    expect(opts.controlZone.blueprintId).toBe("src/training-control-zone")
    expect(ludusMock.mock.calls.some(([p]) => String(p).includes("other"))).toBe(false)
    expect(matchScenarioBlueprint(opts.blueprints, "elsewhere/other")?.id).toBe("src/other")
  })

  it("shares reads", async () => {
    const cache = sharedRead<number>(1000)
    const load = vi.fn(async () => 1)
    await Promise.all([cache.get("a", load), cache.get("a", load)])
    expect(load).toHaveBeenCalledTimes(1)
    cache.drop("a")
    await cache.get("a", load)
    expect(load).toHaveBeenCalledTimes(2)
  })
})
