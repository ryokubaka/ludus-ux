import { spawnSync } from "child_process"
import { mkdtempSync, rmSync, writeFileSync } from "fs"
import os from "os"
import path from "path"
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { resetDbForTests } from "@/lib/core/db"
import { buildBatchedCheckCommand, buildGuestAgentCheckCommand, parseBatchedCheckOutput } from "@/lib/exercise/checks"
import { allowedEffectTargets, canReceiveDelivery, suggestEffectTarget } from "@/lib/exercise/effect-targets"
import { createExerciseGateway, createExerciseScenarioVersion, decideGatewayProposal, submitGatewayProposal } from "@/lib/exercise/gateway-store"
import { computeExerciseScoreboard, runExerciseCheckSweep } from "@/lib/exercise/grading-engine"
import { parseScenarioYaml } from "@/lib/exercise/scenario"
import { scenarioDraftToYaml, yamlToScenarioDraft } from "@/lib/exercise/scenario-builder"
import {
  approveAndSendExerciseEffect,
  archiveSlotEffects,
  chooseExerciseEffect,
  clearExerciseGradeOverride,
  createExerciseInject,
  createExerciseRecord,
  createExerciseSlot,
  getExerciseGradeForEffect,
  getExerciseRecord,
  listExerciseCheckRuns,
  listExerciseEffects,
  listExerciseInjects,
  raiseExerciseRoeViolation,
  recordExerciseGrade,
  reviewExerciseRoeViolation,
  setExerciseMember,
  updateExerciseInjectStatus,
  updateExerciseLifecycle,
  updateExerciseSettings,
  upsertExerciseVm,
} from "@/lib/exercise/store"
import type { ExerciseCheckSpec, ExerciseSlot } from "@/lib/exercise/types"
import { exerciseView, exercisesForActor } from "@/lib/exercise/view"

const scenarioYaml = (name: string, score: number) => `
name: ${name}
scoring: { starting_score: ${score}, check_interval_seconds: 90 }
effects:
  - id: marker
    label: Marker
    points_penalty: 10
    points_recovery: 5
    target_roles: [hmi, sim]
    check: { kind: linux_file_exists, file_path: /var/tmp/marker }
  - id: second
    label: Second marker
    target_host: hmi
    check: { kind: linux_file_exists, file_path: /var/tmp/second }
  - id: weak
    label: Weak setting
    objective: hardening
    points_penalty: 10
    points_recovery: 5
    check: { kind: linux_user_exists, username: svc, group_name: sudo }
  - id: ot
    label: Setpoint
    target_roles: [sim, hmi]
    caldera: { ability_id: ab, host: hmi, facts: { a.b: "1" } }
    check: { kind: modbus_register_changed, modbus_host: 127.0.0.1 }
injects:
  - { title: "${name} brief", body: Hello, audience: blue }
  - { title: "${name} later", body: Again, audience: blue }
`

const dir = mkdtempSync(path.join(os.tmpdir(), "lux-grading-"))
process.env.DATA_DIR = dir
afterAll(() => {
  resetDbForTests()
  rmSync(dir, { recursive: true, force: true })
})

let exId: string
let a: ExerciseSlot
let b: ExerciseSlot
let clock = 1_800_000_000_000
const advance = (ms: number) => (clock += ms)

beforeEach(() => {
  resetDbForTests()
  for (const suffix of ["", "-wal", "-shm"]) rmSync(path.join(dir, `ludus-ux.db${suffix}`), { force: true })
  vi.spyOn(Date, "now").mockImplementation(() => clock)
  const scenario = createExerciseScenarioVersion({ yamlContent: scenarioYaml("One", 100), createdBy: "admin", status: "approved" })
  exId = createExerciseRecord({ name: "Ex", scenarioId: scenario.id, createdBy: "admin", redOpsMode: "manual" }).id
  a = createExerciseSlot({ exerciseId: exId, name: "A", rangeId: "A1" })
  b = createExerciseSlot({ exerciseId: exId, name: "B", rangeId: "B1" })
  setExerciseMember(exId, "bluea", "blue", a.id)
  setExerciseMember(exId, "blueb", "blue", b.id)
  upsertExerciseVm({ exerciseId: exId, slotId: a.id, proxmoxId: 101, name: "A1-hmi", cell: "blue", os: "linux", roleTag: "hmi", ip: "10.2.40.10" })
  upsertExerciseVm({ exerciseId: exId, slotId: a.id, proxmoxId: 102, name: "A1-sim", cell: "blue", os: "linux", roleTag: "sim", ip: "10.2.40.30" })
  upsertExerciseVm({ exerciseId: exId, slotId: a.id, proxmoxId: 103, name: "A1-dc01", cell: "blue", os: "windows", roleTag: "dc" })
  upsertExerciseVm({ exerciseId: exId, slotId: a.id, proxmoxId: 104, name: "A1-velo", cell: "blue", os: "linux", roleTag: "velociraptor" })
  updateExerciseLifecycle(exId, "start")
})
afterEach(() => vi.restoreAllMocks())

const choose = (catalogId: string, targetProxmoxId = 101, params?: Record<string, string>) =>
  chooseExerciseEffect({ exerciseId: exId, slotId: a.id, catalogId, chosenBy: "red", targetProxmoxId, params })
const send = (catalogId = "marker") => approveAndSendExerciseEffect(choose(catalogId).id, "white").id
const score = (slot = a) => computeExerciseScoreboard(exId).find((s) => s.slotId === slot.id)!

function guest(exitCode: number) {
  return vi.fn(async (_c: unknown, _v: number, argv: string[]) => {
    const count = (argv[2] ?? "").split("@@LUXCHECK").length - 1
    const stdout = count > 0 ? Array.from({ length: count }, (_, i) => `@@LUXCHECK ${i} ${exitCode} out`).join("\n") : "out"
    return { ok: true, exitCode: count > 0 ? 0 : exitCode, stdout, stderr: "", durationMs: 10 }
  })
}
const sweep = (exec: ReturnType<typeof guest>, force = false) =>
  runExerciseCheckSweep(exId, { source: "auto", force, execOverride: exec as never })

describe("confirmed grading", () => {
  it("counts nothing until a check has seen the effect", async () => {
    const id = send()
    expect(await sweep(guest(1))).toMatchObject({ awaiting: 1, blocked: 0 })
    expect(score()).toMatchObject({ currentScore: 100, effectsAwaiting: 1, effectsBlocked: 0, meanTimeToRemediateMs: null })
    advance(60_000)
    await sweep(guest(0))
    expect(getExerciseGradeForEffect(id)).toMatchObject({ status: "in_effect", firstInEffectAt: clock })
    expect(score().currentScore).toBe(90)
    advance(30_000)
    await sweep(guest(1))
    expect(score()).toMatchObject({ currentScore: 95, meanTimeToRemediateMs: 30_000 })
  })

  it("credits a hardening objective fixed before it was sent", async () => {
    const id = send("weak")
    await sweep(guest(1))
    expect(getExerciseGradeForEffect(id)).toMatchObject({ status: "blocked", firstInEffectAt: null })
    expect(score()).toMatchObject({ currentScore: 105, effectsBlocked: 1, meanTimeToRemediateMs: null })
  })

  it("keeps a manual override until it is handed back", async () => {
    const id = send()
    await sweep(guest(0))
    recordExerciseGrade({ exerciseId: exId, effectId: id, status: "blocked", recordedBy: "white", note: "Seen fixed", override: true })
    const exec = guest(0)
    expect((await sweep(exec, true)).checked).toBe(0)
    expect(getExerciseGradeForEffect(id)).toMatchObject({ status: "blocked", note: "Seen fixed", override: true })
    clearExerciseGradeOverride(id)
    await sweep(exec)
    expect(getExerciseGradeForEffect(id)).toMatchObject({ status: "in_effect", note: null, override: false })
  })

  it("measures on the exercise clock and counts open effects", async () => {
    send()
    await sweep(guest(0))
    advance(60_000)
    updateExerciseLifecycle(exId, "pause")
    advance(3_600_000)
    expect(score().meanTimeToRemediateMs).toBe(60_000)
    updateExerciseLifecycle(exId, "resume")
    advance(60_000)
    expect(score().meanTimeToRemediateMs).toBe(120_000)
  })

  it("batches checks per VM, stores only changes, and slows down for settled effects", async () => {
    send("marker")
    send("second")
    const present = guest(0)
    expect(await sweep(present)).toMatchObject({ checked: 2, inEffect: 2 })
    expect(present).toHaveBeenCalledTimes(1)
    await sweep(present)
    expect(listExerciseCheckRuns(exId)).toHaveLength(2)

    await sweep(guest(1))
    advance(11 * 60_000)
    await sweep(guest(1))
    advance(90_000)
    expect((await sweep(guest(1))).checked).toBe(0)
    expect((await sweep(guest(1), true)).checked).toBe(2)
  })

  it("records a failed check without changing the grade", async () => {
    const id = send()
    await sweep(guest(2))
    expect(getExerciseGradeForEffect(id)).toMatchObject({ status: "awaiting", lastError: "out" })
  })

  it("drops archived effects from the score", async () => {
    send()
    await sweep(guest(0))
    archiveSlotEffects(exId, a.id)
    expect(score().currentScore).toBe(100)
    expect(listExerciseEffects(exId, a.id, { includeArchived: true })).toHaveLength(1)
  })
})

describe("checks", () => {
  const run = (argv: string[]) => {
    const r = spawnSync(argv[0]!, argv.slice(1), { encoding: "utf8" })
    return { ok: true, exitCode: r.status, stdout: r.stdout, stderr: r.stderr }
  }

  it.skipIf(process.platform === "win32")("runs a Linux batch in a real shell", () => {
    const here = path.join(dir, "it's here")
    writeFileSync(here, "")
    const specs: ExerciseCheckSpec[] = [
      { kind: "linux_file_exists", os: "linux", filePath: here },
      { kind: "linux_file_exists", os: "linux", filePath: path.join(dir, "missing") },
      { kind: "linux_user_exists", os: "linux", username: "no-such-user-lux" },
    ]
    const out = parseBatchedCheckOutput(
      run(buildBatchedCheckCommand("linux", specs.map((spec) => ({ spec, argv: buildGuestAgentCheckCommand(spec).argv })))),
      3,
    )
    expect(out?.map((r) => r.exitCode)).toEqual([0, 1, 1])
  })

  it("treats a missing service as an error", () => {
    const win = buildGuestAgentCheckCommand({ kind: "windows_service_stopped", os: "windows", serviceName: "Nope" }).argv.join(" ")
    expect(win).toContain("if errorlevel 1060 (echo ERROR:service not found& exit /b 2)")
    const linux = buildGuestAgentCheckCommand({ kind: "linux_service_stopped", os: "linux", serviceName: "nope" }).argv.join(" ")
    expect(linux).toContain("exit 2")
  })
})

describe("targets", () => {
  it("enforces OS, role, host, and known parameters", () => {
    expect(() => choose("marker", 103)).toThrow(/needs a linux host/)
    expect(() => choose("marker", 104)).toThrow(/hmi or sim/)
    expect(() => choose("second", 102)).toThrow(/written for hmi/)
    expect(() => choose("marker", 101, { other: "x" })).toThrow(/no parameter/)
    expect(() => choose("weak", 101, { username: "bad name;" })).toThrow(/Invalid username/)
  })

  it("points a Modbus check at the team's simulator", () => {
    expect(choose("ot", 101).checkSpec?.modbusHost).toBe("10.2.40.30")
    expect(choose("ot", 102).checkSpec?.modbusHost).toBe("127.0.0.1")
  })

  it("suggests the host an effect names and adapts to a smaller range", () => {
    const vm = (proxmoxId: number, name: string, roleTag: string) => ({ proxmoxId, name, roleTag, zone: "it", os: "windows" as const })
    const vms = [vm(1, "EX1-ws01", "workstation"), vm(2, "EX1-ws02", "workstation"), vm(3, "EX1-analyst01", "analyst")]
    const effect = { id: "d1", label: "Stage script on WS02", summary: "", pointsPenalty: 1, pointsRecovery: 1, targetRoles: ["workstation"] }
    expect(suggestEffectTarget(effect, vms)?.proxmoxId).toBe(2)
    expect(allowedEffectTargets({ ...effect, targetRoles: ["dc"] }, vms).map((v) => v.proxmoxId)).toEqual([1, 2])
    expect(canReceiveDelivery({ cell: "blue", roleTag: "analyst", zone: "it" })).toBe(false)
    expect(canReceiveDelivery({ cell: "blue", roleTag: "so", zone: "soc" })).toBe(false)
    expect(canReceiveDelivery({ cell: "blue", roleTag: "workstation", zone: "it" })).toBe(true)
  })

  it("keeps the new scenario fields through the builder", () => {
    const parsed = yamlToScenarioDraft(scenarioYaml("One", 100))
    if (!parsed.ok) throw new Error(parsed.error)
    const before = parseScenarioYaml(scenarioYaml("One", 100)).effects
    const after = parseScenarioYaml(scenarioDraftToYaml(parsed.draft)).effects
    expect(after[1]!.targetHost).toBe("hmi")
    expect(after[2]!.check).toMatchObject({ objective: "hardening", groupName: "sudo" })
    expect(after[3]).toMatchObject({ calderaHost: "hmi", calderaFacts: before[3]!.calderaFacts })
  })
})

describe("notifications and scenarios", () => {
  it("lets each team acknowledge a shared notification", () => {
    const inj = createExerciseInject({ exerciseId: exId, title: "T", body: "B", audience: "blue", createdBy: "white", deliverImmediately: true })
    advance(5_000)
    updateExerciseInjectStatus(exId, inj.id, "acknowledge", "bluea")
    const seenByB = exerciseView({ username: "blueb", isAdmin: false, impersonating: false }, exId)!.injects
    expect(seenByB).toMatchObject([{ id: inj.id, acknowledgedBy: null }])
    expect(score(a)).toMatchObject({ notificationsAcknowledged: 1, meanTimeToAckMs: 5_000 })
    expect(score(b)).toMatchObject({ notificationsAcknowledged: 0, notificationsPending: 1 })
    updateExerciseInjectStatus(exId, inj.id, "acknowledge", "blueb")
    expect(score(b).notificationsAcknowledged).toBe(1)
  })

  it("shows blue only its own range", () => {
    const actor = { username: "blueb", isAdmin: false, impersonating: false }
    expect(exercisesForActor(actor)[0]!.rangeId).toBe("B1")
    expect(exerciseView(actor, exId)!.exercise.rangeId).toBe("B1")
  })

  it("adopts scoring and unsent notifications when the scenario changes", () => {
    const [first] = listExerciseInjects(exId)
    updateExerciseInjectStatus(exId, first!.id, "deliver", "white")
    createExerciseInject({ exerciseId: exId, title: "Mine", body: "B", audience: "blue", createdBy: "white" })
    updateExerciseLifecycle(exId, "pause")
    const next = createExerciseScenarioVersion({ yamlContent: scenarioYaml("Two", 500), createdBy: "admin", status: "approved" })
    updateExerciseSettings(exId, { scenarioId: next.id })
    expect(getExerciseRecord(exId)).toMatchObject({ startingScore: 500, checkIntervalSeconds: 90 })
    expect(listExerciseInjects(exId).map((i) => i.title).sort()).toEqual(["Mine", first!.title, "Two brief", "Two later"].sort())
  })

  it("passes an accepted ability proposal to red", () => {
    const { gateway } = createExerciseGateway({ name: "gw", createdBy: "admin" })
    const proposal = submitGatewayProposal({ gateway, exerciseId: exId, kind: "ability", title: "Marker", payloadText: "ability: x" })
    const { createdInjectId } = decideGatewayProposal({ proposalId: proposal.id, decision: "accept", decidedBy: "admin" })
    expect(listExerciseInjects(exId).find((i) => i.id === createdInjectId)).toMatchObject({ audience: "red", status: "scheduled" })
  })

  it("does not repeat an automatic violation, but tells hosts apart", () => {
    const raise = (targetHost: string) =>
      raiseExerciseRoeViolation({ exerciseId: exId, slotId: a.id, ruleId: "guest_agent_tamper", source: "auto", targetHost, createdBy: "x", dedupeWindowMs: 60_000 })
    const first = raise("h1")
    advance(600_000)
    expect(raise("h1").id).toBe(first.id)
    expect(raise("h2").id).not.toBe(first.id)
    reviewExerciseRoeViolation({ exerciseId: exId, violationId: first.id, decision: "dismiss", reviewedBy: "white" })
    expect(raise("h1").id).toBe(first.id)
  })
})
