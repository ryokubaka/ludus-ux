import { mkdtempSync, readdirSync, readFileSync, rmSync } from "fs"
import os from "os"
import path from "path"
import { NextRequest } from "next/server"
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest"
import { POST as bulk } from "@/app/api/exercise/[id]/effects/bulk/route"
import { POST as act } from "@/app/api/exercise/[id]/effects/[effectId]/route"
import { POST as flow } from "@/app/api/exercise/[id]/flow/route"
import { POST as preflight } from "@/app/api/exercise/[id]/preflight/route"
import { PATCH as patchExercise } from "@/app/api/exercise/[id]/route"
import { POST as submit } from "@/app/api/exercise/[id]/submissions/route"
import { getDb, resetDbForTests } from "@/lib/core/db"
import { addBundledScenario, listBundledScenarios } from "@/lib/exercise/bundled-scenarios"
import { invalidateCalderaSlotSnapshotCache } from "@/lib/exercise/caldera-client"
import { exerciseCapabilities } from "@/lib/exercise/capabilities"
import { formatClock, formatOffset } from "@/lib/exercise/clock-format"
import { proposeExerciseEffect, releaseExerciseCaldera, sendApprovedExerciseEffect } from "@/lib/exercise/effect-actions"
import { freezeRed, holdTeam, proposeEffectWave, retryEffect, runDueScheduledEffects, scheduleEffect, voidEffect, withdrawEffect } from "@/lib/exercise/effect-flow"
import { fakeCaldera } from "@/lib/exercise/fixtures/fake-caldera"
import { listEffectEvents, markEffectPrevented, setExerciseClock } from "@/lib/exercise/flow-store"
import { createExerciseScenarioVersion, scenarioUsesCustomScripts } from "@/lib/exercise/gateway-store"
import { computeExerciseScoreboard } from "@/lib/exercise/grading-engine"
import { exerciseVmGuard } from "@/lib/exercise/guard"
import { buildExerciseReportData, renderExerciseReportHtml, renderExerciseReportMarkdown } from "@/lib/exercise/report"
import { parseScenarioYaml } from "@/lib/exercise/scenario"
import { scenarioDraftToYaml, yamlToScenarioDraft } from "@/lib/exercise/scenario-builder"
import { DEFAULT_OBJECTIVE_SCORING, DEFAULT_SCORING, parseScenarioScoring, recoveryCredit, roePenalty } from "@/lib/exercise/scoring-model"
import {
  approveAndSendExerciseEffect,
  chooseExerciseEffect,
  clearExerciseGradeOverride,
  createExerciseInject,
  createExerciseRecord,
  createExerciseSlot,
  decideExerciseEffect,
  getExerciseEffect,
  getExerciseRecord,
  getExerciseSlot,
  getExerciseVmByProxmoxId,
  listExerciseEffects,
  listExercisePauses,
  listExerciseVms,
  markExerciseEffectFailed,
  raiseExerciseRoeViolation,
  recordExerciseGrade,
  removeExerciseMember,
  setExerciseMember,
  updateExerciseLifecycle,
  updateExerciseSettings,
  upsertExerciseVm,
} from "@/lib/exercise/store"
import { fillTeamText } from "@/lib/exercise/team-text"
import { activeDurationMs, computeExerciseElapsedMs, type ExerciseSlot } from "@/lib/exercise/types"
import { exerciseView } from "@/lib/exercise/view"
import { exerciseViewResponse } from "@/lib/exercise/view-etag"
import { logLuxRouteAction } from "@/lib/lux/lux-api-audit"

const fetchMock = vi.hoisted(() => vi.fn())
const who = vi.hoisted(() => ({ username: "admin", isAdmin: true }))
vi.mock("@/lib/ludus/ludus-fetch", () => ({ ludusFetch: (...args: unknown[]) => fetchMock(...args) }))
vi.mock("@/lib/session/require-session", () => ({
  requireSession: async () => ({ ok: true, session: { sessionId: "s", ...who, apiKey: "k" } }),
  parseJsonBody: async (req: NextRequest) => req.json(),
}))
vi.mock("@/lib/exercise/actor", () => ({ resolveExerciseActor: async () => ({ ...who, impersonating: false }) }))
vi.mock("@/lib/exercise/enabled", () => ({ exerciseDisabledResponse: () => null }))
const readiness = vi.hoisted(() => vi.fn())
vi.mock("@/lib/exercise/preflight", () => ({ runExercisePreflight: (...args: unknown[]) => readiness(...args) }))
vi.mock("@/lib/lux/lux-api-audit", () => ({ logLuxRouteAction: vi.fn() }))

const SCENARIO = `
name: Objectives
clock: { day_minutes: 400 }
scoring: { model: objectives, rubric_weight: 0.5 }
rubric:
  - { id: reporting, label: Reporting, max: 20 }
effects:
  - id: one
    label: One
    weight: 10
    day: 1
    at: "00:30"
    target_host: target01
    caldera: { ability_id: ab-marker }
    check: { kind: linux_file_exists, file_path: /var/tmp/exercise-marker-a.txt }
  - id: two
    label: Two
    weight: 30
    delivery: manual
    caldera: { ability_id: ab-marker }
  - id: three
    label: Three
    target_host: hmi
injects:
  - { id: hello, title: "Hello {{ team }}", body: "Check 10.X.40.1 and {{ ip.target01 }} and {{ ip.kali01 }}", audience: blue, day: 2, at: "01:00" }
`

const dir = mkdtempSync(path.join(os.tmpdir(), "lux-flow-"))
process.env.DATA_DIR = dir
afterAll(() => {
  resetDbForTests()
  rmSync(dir, { recursive: true, force: true })
})

let caldera: ReturnType<typeof fakeCaldera>
let exId: string
let alpha: ExerciseSlot
let bravo: ExerciseSlot
const MIN = 60_000

beforeEach(() => {
  resetDbForTests()
  for (const s of ["", "-wal", "-shm"]) rmSync(path.join(dir, `ludus-ux.db${s}`), { force: true })
  invalidateCalderaSlotSnapshotCache()
  Object.assign(who, { username: "admin", isAdmin: true })
  caldera = fakeCaldera()
  caldera.addAgent("pa", "target01", "exa-blue")
  caldera.addAgent("pb", "target01", "exb-blue")
  fetchMock.mockReset().mockImplementation(caldera.fetch)
  const scenario = createExerciseScenarioVersion({ yamlContent: SCENARIO, createdBy: "admin", status: "approved" })
  exId = createExerciseRecord({ name: "Ex", scenarioId: scenario.id, createdBy: "admin" }).id
  updateExerciseSettings(exId, { controlCalderaUrl: "http://10.1.99.10:8888", controlCalderaApiKey: "k", controlCalderaTransport: "direct" })
  alpha = createExerciseSlot({ exerciseId: exId, name: "Alpha", rangeId: "EXA", rangeNumber: 2 })
  bravo = createExerciseSlot({ exerciseId: exId, name: "Bravo", rangeId: "EXB", rangeNumber: 3 })
  const vm = (slot: ExerciseSlot, proxmoxId: number, host: string, cell: "blue" | "red" = "blue") =>
    upsertExerciseVm({ exerciseId: exId, slotId: slot.id, proxmoxId, name: `${slot.rangeId}-${host}`, hostname: host, cell, os: "linux", roleTag: host === "target01" ? "target" : host, ip: `10.${slot.rangeNumber}.40.${proxmoxId % 100}` })
  vm(alpha, 101, "target01")
  vm(alpha, 102, "hmi")
  vm(alpha, 103, "kali01", "red")
  vm(bravo, 201, "target01")
  setExerciseMember(exId, "blue1", "blue", alpha.id)
  setExerciseMember(exId, "blue2", "blue", bravo.id)
  setExerciseMember(exId, "red1", "red")
  setExerciseMember(exId, "white1", "white")
  updateExerciseLifecycle(exId, "start")
})

const as = (username: string) => Object.assign(who, { username, isAdmin: username === "admin" })
const req = (body: unknown, method = "POST") => new NextRequest("http://lux/api/exercise/x", { method, body: JSON.stringify(body) })
const ctx = () => ({ params: Promise.resolve({ id: exId }) })
const propose = (catalogId = "two", slot = alpha, targetProxmoxId: number | null = null) =>
  proposeExerciseEffect({ exerciseId: exId, slotId: slot.id, catalogId, chosenBy: "red1", targetProxmoxId, params: null })
const approve = (id: string) => decideExerciseEffect({ effectId: id, decidedBy: "white1", decision: "approve" })
const ran = (catalogId = "two", slot = alpha) => approveAndSendExerciseEffect(chooseExerciseEffect({ exerciseId: exId, slotId: slot.id, catalogId, chosenBy: "red1", targetProxmoxId: catalogId === "one" ? 101 : null }).id, "white1")
const score = (slot = alpha) => computeExerciseScoreboard(exId).find((s) => s.slotId === slot.id)!
const grade = (effectId: string, status: "in_effect" | "blocked") => recordExerciseGrade({ exerciseId: exId, effectId, status, recordedBy: "white1" })
const backdate = (effectId: string, minutes: number) => getDb().prepare("UPDATE exercise_grades SET first_in_effect_at = first_in_effect_at - ? WHERE effect_id = ?").run(minutes * MIN, effectId)

describe("objective scoring", () => {
  it("weights recovery by time and counts each objective once", () => {
    expect(score().currentScore).toBe(100)
    const two = ran()
    expect(score()).toMatchObject({ currentScore: 0, startingScore: 100, objectivesScored: 1, scoringModel: "objectives" })
    grade(two.id, "blocked")
    expect(score().currentScore).toBe(80)
    ran()
    expect(score()).toMatchObject({ currentScore: 80, objectivesScored: 1 })
    const one = ran("one")
    markEffectPrevented(one, "white1")
    expect(score()).toMatchObject({ currentScore: 85, effectsPrevented: 1 })
    clearExerciseGradeOverride(one.id)
    expect(getExerciseEffect(one.id)?.prevented).toBe(false)
    expect(score().currentScore).toBe(80)
  })

  it("gives less credit for slow recovery", () => {
    expect(recoveryCredit(DEFAULT_OBJECTIVE_SCORING, 10 * MIN)).toBeCloseTo(0.8)
    expect(recoveryCredit(DEFAULT_OBJECTIVE_SCORING, 135 * MIN)).toBeCloseTo(0.56)
    const two = ran()
    backdate(two.id, 500)
    grade(two.id, "blocked")
    expect(score().currentScore).toBe(32)
  })

  it("does not score ad hoc Caldera steps", async () => {
    const fx = await proposeExerciseEffect({ exerciseId: exId, slotId: alpha.id, catalogId: "caldera:ab-marker", calderaAbilityId: "ab-marker", calderaAgentPaw: "pa", chosenBy: "red1", targetProxmoxId: null, params: null })
    expect(fx.pointsPenalty).toBe(0)
    approveAndSendExerciseEffect(fx.id, "white1")
    expect(score()).toMatchObject({ currentScore: 100, objectivesScored: 0, effectsSent: 1 })
  })

  it("keeps points scoring for scenarios without a model", () => {
    const old = createExerciseScenarioVersion({ yamlContent: "name: Old\nscoring: { starting_score: 200 }\neffects: [{ id: aa, label: A, points_penalty: 20, points_recovery: 10 }]", createdBy: "admin", status: "approved" })
    updateExerciseLifecycle(exId, "pause")
    updateExerciseSettings(exId, { scenarioId: old.id })
    const fx = ran("aa")
    expect(score()).toMatchObject({ currentScore: 180, startingScore: 200, scoringModel: "points" })
    grade(fx.id, "blocked")
    expect(score().currentScore).toBe(190)
  })
})

describe("scenario fields", () => {
  it("reads day-relative times and survives the builder", () => {
    const doc = parseScenarioYaml(SCENARIO)
    expect(doc.effects[0]).toMatchObject({ offsetMinutes: 30, weight: 10 })
    expect(doc.effects[1]?.delivery).toBe("manual")
    expect(doc.injects[0]?.offsetMinutes).toBe(460)
    const draft = yamlToScenarioDraft(SCENARIO)
    if (!draft.ok) throw new Error(draft.error)
    expect(parseScenarioYaml(scenarioDraftToYaml(draft.draft))).toMatchObject({ scoring: doc.scoring, dayMinutes: 400, injects: doc.injects, effects: [{ offsetMinutes: 30, weight: 10 }, { delivery: "manual", weight: 30 }, {}] })
    expect(formatOffset(460, 400)).toBe("Day 2 T+01:00")
    expect(formatClock(61_000)).toBe("T+00:01:01")
    expect(() => parseScenarioYaml("name: X\neffects: [{ id: aa, label: A, day: 2 }]")).toThrow(/day_minutes/)
  })

  it("bundles every sample in the playbook folder", () => {
    const folder = path.join(process.cwd(), "docs", "exercise-playbook")
    const files = readdirSync(folder).filter((f) => /\.ya?ml$/.test(f))
    expect(files.length).toBeGreaterThan(0)
    for (const f of files) {
      const text = readFileSync(path.join(folder, f), "utf8")
      expect(() => parseScenarioYaml(text), f).not.toThrow()
      expect(scenarioUsesCustomScripts(text), `${f} uses a custom check`).toBe(false)
    }
    expect(listBundledScenarios()).toHaveLength(files.length + 1)
    const first = addBundledScenario("starter", "admin")
    expect(addBundledScenario("starter", "admin").id).toBe(first.id)
    expect(listBundledScenarios().find((s) => s.id === "starter")?.scenarioId).toBe(first.id)
  })
})

describe("waves and schedules", () => {
  const wave = (catalogId: string, targetProxmoxId: number | null = null) =>
    proposeEffectWave({ exerciseId: exId, catalogId, chosenBy: "red1", targetProxmoxId, params: null })

  it("proposes for every team on the matching host and reports the rest", async () => {
    const res = await wave("one", 101)
    expect(res.results.every((r) => r.ok)).toBe(true)
    const effects = listExerciseEffects(exId)
    expect(effects.map((fx) => fx.targetProxmoxId).sort()).toEqual([101, 201])
    expect(new Set(effects.map((fx) => fx.waveId))).toEqual(new Set([res.waveId]))
    expect((await wave("one")).results[0]?.error).toMatch(/Already/)
    expect((await wave("three")).results.map((r) => r.ok)).toEqual([true, false])
  })

  it("runs approved effects when due and skips held teams", async () => {
    const a = approve((await propose()).id)
    const b = approve((await propose("two", bravo)).id)
    scheduleEffect(a, 5 * MIN, "red1")
    scheduleEffect(b, 5 * MIN, "red1")
    await holdTeam(bravo, true, "Broken VM")
    await runDueScheduledEffects(getExerciseRecord(exId)!)
    expect(getExerciseEffect(a.id)?.status).toBe("approved")
    setExerciseClock(exId, 6 * MIN)
    await runDueScheduledEffects(getExerciseRecord(exId)!)
    expect(getExerciseEffect(a.id)).toMatchObject({ status: "sent", sentBy: "red1", scheduledAtMs: null })
    expect(getExerciseEffect(b.id)?.status).toBe("approved")
    setExerciseClock(exId, 60 * MIN)
    await holdTeam(getExerciseSlot(bravo.id)!, false)
    await runDueScheduledEffects(getExerciseRecord(exId)!)
    expect(getExerciseEffect(b.id)?.status).toBe("sent")
  })

  it("drops a schedule that is far too late or whose owner left", async () => {
    const a = approve((await propose()).id)
    const b = approve((await propose("two", bravo)).id)
    scheduleEffect(a, 5 * MIN, "red1")
    scheduleEffect(b, 5 * MIN, "admin")
    removeExerciseMember(exId, "red1")
    expect(getExerciseEffect(a.id)?.scheduledAtMs).toBeNull()
    setExerciseClock(exId, 60 * MIN)
    await runDueScheduledEffects(getExerciseRecord(exId)!)
    expect(getExerciseEffect(b.id)).toMatchObject({ status: "approved", scheduledAtMs: null })
    expect(() => scheduleEffect(b, MIN, "admin")).toThrow(/passed/)
  })

  it("enforces cell rights on bulk actions", async () => {
    as("white1")
    expect((await bulk(req({ action: "propose", catalogId: "two" }), ctx())).status).toBe(403)
    as("red1")
    expect((await bulk(req({ action: "propose", catalogId: "two" }), ctx())).status).toBe(200)
    const effectIds = listExerciseEffects(exId).map((fx) => fx.id)
    expect((await bulk(req({ action: "approve", effectIds }), ctx())).status).toBe(403)
    as("white1")
    expect((await (await bulk(req({ action: "approve", effectIds }), ctx())).json()).results.every((r: { ok: boolean }) => r.ok)).toBe(true)
    expect((await bulk(req({ action: "send", effectIds }), ctx())).status).toBe(403)
    as("blue1")
    expect((await bulk(req({ action: "send", effectIds }), ctx())).status).toBe(403)
    as("red1")
    await bulk(req({ action: "send", effectIds }), ctx())
    expect(listExerciseEffects(exId).every((fx) => fx.status === "sent")).toBe(true)
  })
})

describe("corrections", () => {
  it("withdraws, retries, and voids with a trail", async () => {
    const w = await withdrawEffect(await propose(), "red1", "wrong team")
    expect(w.status).toBe("withdrawn")
    await expect(withdrawEffect(w, "red1")).rejects.toThrow()

    const f = approve((await propose("one", alpha, 101)).id)
    caldera.state.fail = (call) => call.endsWith("/potential-links")
    expect((await sendApprovedExerciseEffect(f.id, "red1")).ok).toBe(false)
    caldera.state.fail = null
    const failed = getExerciseEffect(f.id)!
    expect(failed.status).toBe("failed")
    expect((await retryEffect(failed, "red1")).status).toBe("approved")
    expect((await sendApprovedExerciseEffect(f.id, "red1")).ok).toBe(true)

    const sent = ran()
    await expect(voidEffect(sent, "white1", " ")).rejects.toThrow(/reason/)
    await voidEffect(sent, "white1", "Ran by mistake")
    expect(score().currentScore).toBe(100)
    expect(listEffectEvents(exId).map((e) => e.kind).sort()).toEqual(["retried", "voided", "withdrawn"])
    expect(renderExerciseReportMarkdown(exId)).toContain("Ran by mistake")
  })

  it("limits each correction to the right cell", async () => {
    const fx = approve((await propose()).id)
    markExerciseEffectFailed(fx.id, "boom")
    const call = (action: string) => act(req({ action, note: "n" }), { params: Promise.resolve({ id: exId, effectId: fx.id }) })
    as("blue1")
    expect((await call("retry")).status).toBe(403)
    as("red1")
    expect((await call("retry")).status).toBe(200)
    await sendApprovedExerciseEffect(fx.id, "red1")
    expect((await call("void")).status).toBe(403)
    expect((await call("prevent")).status).toBe(403)
    as("white1")
    expect((await call("withdraw")).status).toBe(403)
    expect((await call("prevent")).status).toBe(200)
    expect((await call("void")).status).toBe(200)
    expect((await call("kill")).status).toBe(409)
  })

  it("lets red carry out a Caldera effect by hand", async () => {
    expect((await propose("two")).calderaAbilityId).toBeNull()
    const fx = await proposeExerciseEffect({ exerciseId: exId, slotId: alpha.id, catalogId: "one", chosenBy: "red1", targetProxmoxId: 101, params: null, byHand: true })
    expect(fx.calderaAbilityId).toBeNull()
    expect(fx.checkSpec?.kind).toBe("linux_file_exists")
  })
})

describe("holds and clock", () => {
  it("holds one team only", async () => {
    const opA = caldera.addOperation({ id: "oa", group: "exa-blue" })
    const opB = caldera.addOperation({ id: "ob", group: "exb-blue" })
    const fx = approve((await propose()).id)
    as("white1")
    expect((await flow(req({ action: "hold_team", slotId: alpha.id, reason: "Fixing" }), ctx())).status).toBe(200)
    expect([opA.state, opB.state]).toEqual(["paused", "running"])
    expect(await sendApprovedExerciseEffect(fx.id, "red1")).toMatchObject({ ok: false })
    const blue = { username: "blue1", isAdmin: false, impersonating: false }
    expect(exerciseVmGuard(blue, getExerciseVmByProxmoxId(101), "console").allowed).toBe(false)
    expect(exerciseVmGuard({ ...blue, username: "blue2" }, getExerciseVmByProxmoxId(201), "console").allowed).toBe(true)
    expect(exerciseView(blue, exId)?.slots[0]).toMatchObject({ holdReason: "Fixing" })
    updateExerciseLifecycle(exId, "pause")
    updateExerciseLifecycle(exId, "resume")
    await releaseExerciseCaldera(exId)
    expect(opA.state).toBe("paused")
    expect(listExercisePauses(exId).find((p) => p.slotId === alpha.id)?.resumedAt).toBeNull()
    await flow(req({ action: "release_team", slotId: alpha.id }), ctx())
    expect(opA.state).toBe("running")
    expect((await sendApprovedExerciseEffect(fx.id, "red1")).ok).toBe(true)
  })

  it("freezes red while blue keeps access", async () => {
    const fx = approve((await propose()).id)
    await freezeRed(exId, true)
    expect((await sendApprovedExerciseEffect(fx.id, "red1")).ok).toBe(false)
    const blue = { username: "blue1", isAdmin: false, impersonating: false }
    expect(exerciseVmGuard(blue, getExerciseVmByProxmoxId(101), "console").allowed).toBe(true)
    expect(exerciseView(blue, exId)?.exercise.redFrozenAt).toBeNull()
    updateExerciseLifecycle(exId, "end")
    expect(getExerciseRecord(exId)?.redFrozenAt).toBeNull()
  })

  it("sets the clock and records why it paused", async () => {
    as("red1")
    expect((await flow(req({ action: "set_clock", elapsedMs: 1000 }), ctx())).status).toBe(403)
    as("white1")
    await flow(req({ action: "set_clock", elapsedMs: 400 * MIN }), ctx())
    expect(computeExerciseElapsedMs(getExerciseRecord(exId)!)).toBeGreaterThanOrEqual(400 * MIN)
    await patchExercise(req({ clockAction: "pause", pauseReason: "Lunch", pauseResumeAt: 123 }, "PATCH"), ctx())
    expect(getExerciseRecord(exId)).toMatchObject({ pauseReason: "Lunch", pauseResumeAt: 123 })
    updateExerciseLifecycle(exId, "resume")
    expect(getExerciseRecord(exId)?.pauseReason).toBeNull()
  })

  it("counts overlapping pauses once", () => {
    expect(activeDurationMs(0, 100, [{ pausedAt: 10, resumedAt: 50 }, { pausedAt: 30, resumedAt: 60 }])).toBe(50)
  })
})

describe("reports and rubric", () => {
  it("ties a report to an effect without telling blue", async () => {
    const fx = ran()
    as("blue1")
    const { id } = await (await submit(req({ action: "submit", kind: "incident", title: "Odd file", body: "<b>details</b>" }), ctx())).json()
    expect((await submit(req({ action: "review", submissionId: id, status: "accepted" }), ctx())).status).toBe(403)
    as("white1")
    const other = ran("two", bravo)
    expect((await submit(req({ action: "review", submissionId: id, effectId: other.id }), ctx())).status).toBe(400)
    await submit(req({ action: "review", submissionId: id, status: "accepted", effectId: fx.id, reply: "Thanks" }), ctx())
    await submit(req({ action: "rubric", slotId: alpha.id, criterion: "reporting", score: 10 }), ctx())
    expect((await submit(req({ action: "rubric", slotId: alpha.id, criterion: "reporting", score: 21 }), ctx())).status).toBe(400)
    expect(score()).toMatchObject({ rubricScore: 10, rubricMax: 20, combinedScore: 25 })
    expect(score().meanTimeToDetectMs).not.toBeNull()

    const view = (username: string) => exerciseView({ username, isAdmin: false, impersonating: false }, exId)!
    expect(view("blue1").submissions[0]).toMatchObject({ effectId: null, reply: "Thanks" })
    expect(view("blue1").scoring).toBeNull()
    expect(view("blue2").submissions).toEqual([])
    expect(view("red1").submissions).toEqual([])
    expect(view("red1").effects.every((e) => e.detectedAt == null)).toBe(true)
    expect(buildExerciseReportData(exId)?.rubricScores).toHaveLength(1)
    expect(renderExerciseReportMarkdown(exId)).toContain("Qualitative Rubric")
    expect(renderExerciseReportHtml(exId)).toContain("&lt;b&gt;details")
  })
})

describe("view", () => {
  it("fills each team's addresses", () => {
    createExerciseInject({ exerciseId: exId, title: "Hi {{ team }}", body: "10.X.40.1 {{ ip.target01 }} {{ ip.kali01 }} {{ other }}", audience: "blue", createdBy: "white1", deliverImmediately: true })
    const seen = (username: string) => exerciseView({ username, isAdmin: false, impersonating: false }, exId)!.injects[0]!
    expect(seen("blue1")).toMatchObject({ title: "Hi Alpha", body: "10.2.40.1 10.2.40.1 {{ ip.kali01 }} {{ other }}" })
    expect(seen("blue2").body).toContain("10.3.40.1")
    expect(seen("white1").body).toContain("10.X.40.1")
    expect(fillTeamText("{{range_id}}", { name: "A", rangeId: "R1", rangeNumber: null }, [])).toBe("R1")
  })

  it("answers unchanged polls with 304 and omits a known catalog", async () => {
    const view = () => exerciseView({ username: "admin", isAdmin: true, impersonating: false }, exId)!
    const first = exerciseViewResponse(new NextRequest("http://lux/x?poll=1"), view())
    const etag = first.headers.get("etag")!
    const { catalogVersion } = await first.json()
    const poll = () => exerciseViewResponse(new NextRequest(`http://lux/x?poll=1&catalog=${catalogVersion}`, { headers: { "if-none-match": etag } }), view())
    expect(poll().status).toBe(304)
    await propose()
    const next = await poll().json()
    expect(next.catalog).toBeUndefined()
    expect(next.effects).toHaveLength(1)
  })

  it("derives capabilities from the VMs", () => {
    const vms = listExerciseVms(exId)
    expect(exerciseCapabilities([alpha, bravo], vms)).toEqual({ redInfra: true, emulation: false })
    expect(exerciseCapabilities([bravo], vms.filter((v) => v.slotId === bravo.id)).redInfra).toBe(false)
    expect(exerciseCapabilities([alpha], [])).toEqual({ redInfra: true, emulation: true })
  })
})

describe("start gate", () => {
  const result = (failures: number) => ({
    checkedAt: Date.now(),
    failures,
    warnings: 0,
    items: failures ? [{ slotId: null, area: "Staffing", level: "fail", message: "No blue members." }] : [],
  })
  const clock = (clockAction: string, extra: object = {}) => patchExercise(req({ clockAction, ...extra }, "PATCH"), ctx())
  const status = () => getExerciseRecord(exId)?.status

  beforeEach(() => {
    readiness.mockReset().mockImplementation(async () => result(1))
    vi.mocked(logLuxRouteAction).mockClear()
    updateExerciseLifecycle(exId, "reset_clock")
  })

  it("refuses every way into a running exercise while the check fails", async () => {
    const res = await clock("start")
    expect(res.status).toBe(409)
    expect(await res.json()).toMatchObject({ error: expect.stringContaining("No blue members."), preflight: { failures: 1 } })
    expect((await clock("resume")).status).toBe(409)
    expect((await clock("start", { preflightOverride: "  " })).status).toBe(409)
    expect((await clock("pause")).status).toBe(409)
    expect(status()).toBe("draft")
    updateExerciseLifecycle(exId, "end")
    expect((await clock("start")).status).toBe(409)
    expect((await clock("pause")).status).toBe(409)
    expect(status()).toBe("ended")
  })

  it("logs an override and does not check a resume", async () => {
    expect((await clock("start", { preflightOverride: "Staffing: No blue members." })).status).toBe(200)
    expect(status()).toBe("running")
    expect(vi.mocked(logLuxRouteAction).mock.calls[0]![2]).toEqual({ detail: `exercise=${exId} started despite readiness check: Staffing: No blue members.` })
    await clock("pause")
    expect((await clock("resume")).status).toBe(200)
    expect(readiness).not.toHaveBeenCalled()
  })

  it("starts on a passed check and reuses the one just shown", async () => {
    readiness.mockImplementation(async () => result(0))
    await preflight(req({}), ctx())
    expect((await clock("start")).status).toBe(200)
    expect(readiness).toHaveBeenCalledTimes(1)
  })

  it("refuses when the check cannot run", async () => {
    readiness.mockRejectedValue(new Error("Host down."))
    expect((await clock("start")).status).toBe(503)
    expect(status()).toBe("draft")
  })
})

describe("ROE deductions", () => {
  const raise = (exerciseId: string, ruleId: string, pointsPenalty?: number) =>
    raiseExerciseRoeViolation({ exerciseId, ruleId, pointsPenalty, createdBy: "white1" }).pointsPenalty

  it("scales defaults under objective scoring only", () => {
    const plain = createExerciseRecord({ name: "Plain", createdBy: "admin" }).id
    expect(raise(plain, "ot_active_scan")).toBe(25)
    expect(raise(exId, "ot_active_scan")).toBe(6)
    expect(raise(exId, "pausex_access_attempt")).toBe(1)
    expect(raise(exId, "ot_active_scan", 12)).toBe(12)
  })

  it("uses the scenario's values and keeps them through the builder", () => {
    const yaml = SCENARIO.replace("rubric_weight: 0.5", "roe_scale: 0.5, roe_penalties: { ot_active_scan: 8, pausex_access_attempt: 0 }")
    const scenario = createExerciseScenarioVersion({ yamlContent: yaml, createdBy: "admin", status: "approved" })
    const id = createExerciseRecord({ name: "Custom", scenarioId: scenario.id, createdBy: "admin" }).id
    expect(raise(id, "ot_active_scan")).toBe(8)
    expect(raise(id, "pausex_access_attempt")).toBe(0)
    expect(raise(id, "scope_boundary_violation")).toBe(15)
    const draft = yamlToScenarioDraft(yaml)
    if (!draft.ok) throw new Error(draft.error)
    expect(parseScenarioYaml(scenarioDraftToYaml(draft.draft)).scoring).toEqual(parseScenarioYaml(yaml).scoring)
  })

  it("bounds the scale and rejects unknown rules", () => {
    expect(roePenalty({ ...DEFAULT_SCORING, roeScale: 0 }, "ot_active_scan")).toBe(0)
    expect(roePenalty({ ...DEFAULT_SCORING, roeScale: 0.01 }, "ot_active_scan")).toBe(1)
    expect(() => parseScenarioScoring({ roe_penalties: { nope: 3 } }, null)).toThrow(/unknown rule/)
    expect(() => parseScenarioScoring({ roe_penalties: [3] }, null)).toThrow(/must map/)
  })
})
