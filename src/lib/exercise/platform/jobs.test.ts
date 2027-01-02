import { NextRequest } from "next/server"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { GET as getClose, POST as postClose } from "@/app/api/exercise/[id]/close/route"
import { GET as getReport } from "@/app/api/exercise/[id]/report/route"
import { getDb } from "@/lib/core/db"
import { calderaRequest } from "@/lib/exercise/caldera-client"
import { fixtureConfig, fixtureFetcher } from "@/lib/exercise/fixtures/manifests"
import { computeExerciseScoreboard } from "@/lib/exercise/grading-engine"
import { finishCloseWithoutFailedTeams, getExerciseClosure, setDebriefReleased, startCloseExercise, type CloseOptions } from "@/lib/exercise/platform/closure"
import { getIngressView, startIngressChange } from "@/lib/exercise/platform/ingress"
import { cancelExerciseJob, enqueueExerciseJob, getExerciseJob, listExerciseJobs, registerExerciseJob, resumeExerciseJobs, waitForExerciseJobs } from "@/lib/exercise/platform/jobs"
import { extraSeatCost, withMarkerEffects } from "@/lib/exercise/platform/manifest-extras"
import { capacityWithSeats } from "@/lib/exercise/platform/types"
import { loadManifest, setManifestFetcherForTests } from "@/lib/exercise/platform/manifest-source"
import { partialDeployTiming } from "@/lib/exercise/platform/partial-deploy"
import { beginPostClone } from "@/lib/exercise/platform/post-clone"
import { readIngress } from "@/lib/exercise/platform/range-config"
import { registerExerciseJobHandlers, retryJob, startSlotJob } from "@/lib/exercise/platform/slot-jobs"
import { getSlotPlan, setSlotAnalystSeats } from "@/lib/exercise/platform/slot-plans"
import { refreshExercisePresence, resetExercisePresenceForTests } from "@/lib/exercise/range-presence"
import { ensureExerciseSlotTestingMode, forgetSlotConfig, provisionExerciseSlotRange, snapshotExerciseSlotClean, startQueuedDeployIfReady, syncSlotVmsFromLudus } from "@/lib/exercise/slot-lifecycle"
import {
  approveAndSendExerciseEffect,
  chooseExerciseEffect,
  createExerciseInject,
  createExerciseRecord,
  createExerciseSlot,
  getExerciseRecord,
  getProposableCatalog,
  getExerciseSlot,
  getExerciseSlotByRangeId,
  listExerciseInjects,
  listExerciseMembers,
  listExerciseVms,
  setExerciseMember,
  updateExerciseLifecycle,
  updateExerciseSettings,
  updateExerciseSlot,
} from "@/lib/exercise/store"
import { clearLudusRangeFetchCache } from "@/lib/ludus/ludus-range-fetch"

type FakeRange = { rangeState: string; rangeNumber: number; testingEnabled: boolean; config: string; VMs: Array<{ proxmoxID: number; name: string; ip: string }> }
const w = vi.hoisted(() => ({
  ranges: new Map<string, FakeRange>(),
  calls: [] as string[],
  failing: new Set<string>(),
  partial: vi.fn(),
  partialResult: "SUCCESS",
  actor: { username: "admin", isAdmin: true, impersonating: false },
  sourceConfig: "",
}))

vi.mock("@/lib/ludus/ludus-client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/ludus/ludus-client")>()),
  ludusRequest: async (rawPath: string, opts: { method?: string; body?: unknown } = {}) => {
    const url = new URL(rawPath, "http://ludus.test")
    const method = opts.method ?? "GET"
    const id = url.searchParams.get("rangeID") ?? ""
    const call = `${method} ${url.pathname}`
    w.calls.push(`${call} ${id}`)
    if (w.failing.has(`${call} ${id}`)) return { status: 500, error: "ludus broke" }
    if (url.pathname === "/user") return { status: 200, data: { userID: "admin", isAdmin: true } }
    if (url.pathname.startsWith("/blueprints") && url.pathname.endsWith("/config")) return { status: 200, data: { result: fixtureConfig("training-range-lite") } }
    if (url.pathname === "/ranges/create") {
      w.ranges.set((opts.body as { rangeID: string }).rangeID, { rangeState: "NEVER DEPLOYED", rangeNumber: 20 + w.ranges.size, testingEnabled: false, config: "", VMs: [] })
      return { status: 201, data: {} }
    }
    if (url.pathname.startsWith("/ranges/assign")) return { status: 200, data: {} }
    const range = w.ranges.get(id)
    if (!range) return { status: 404, error: `Range ${id} not found: not in database` }
    if (url.pathname === "/range") {
      if (method === "DELETE") {
        w.ranges.delete(id)
        return { status: 200, data: {} }
      }
      return { status: 200, data: { rangeID: id, ...range, numberOfVMs: range.VMs.length } }
    }
    if (url.pathname === "/range/logs") return { status: 200, data: { result: "fatal: [EX1-so]: FAILED! => boom" } }
    if (url.pathname.endsWith("/apply")) {
      range.config = fixtureConfig("training-range-lite", id)
      return { status: 200, data: {} }
    }
    if (url.pathname === "/range/config") {
      if (method === "PUT") {
        range.config = await ((opts.body as FormData).get("file") as Blob).text()
        return { status: 200, data: {} }
      }
      return { status: 200, data: { result: range.config } }
    }
    if (url.pathname === "/testing/start") range.testingEnabled = true
    return { status: 200, data: {} }
  },
}))
vi.mock("@/lib/ludus/ludus-fetch", () => ({ ludusFetch: async () => new Response("<html>403 Forbidden</html>", { status: 403 }) }))
vi.mock("@/lib/range/range-deploy", () => ({
  startRangeDeploy: async (_k: string, id: string) => {
    w.ranges.get(id)!.rangeState = "DEPLOYING"
  },
  startPartialRangeDeploy: async (_k: string, id: string, o: unknown) => {
    w.partial(id, o)
    w.calls.push(`partial ${id}`)
    w.ranges.get(id)!.rangeState = w.partialResult
  },
}))
vi.mock("@/lib/admin/admin-data", () => ({ bustAdminCache: vi.fn(), getAdminData: vi.fn() }))
vi.mock("@/lib/sdn/range-vnet-control", () => ({ ensureHubModeForPowerOn: async () => null, releaseRangeVnet: async () => null }))
vi.mock("@/lib/proxmox/proxmox-testing-stop-preflight", () => ({ runTestingStartEfiEnrollPreflight: async () => ({ fatal: false, errors: [] }) }))
vi.mock("@/lib/hotclone/deploy-service", () => ({ startHotcloneDeploy: async () => ({ jobId: "hcj_1" }) }))
vi.mock("@/lib/hotclone/store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/hotclone/store")>()),
  getJob: (id: string) => (id === "hcj_1" ? { id, status: "succeeded" } : null),
  getSourceInternal: (id: string) => (id === "hcs_1" ? { id, blueprintId: "src/training-range", configYaml: w.sourceConfig } : null),
}))
vi.mock("@/lib/session/require-session", () => ({
  requireSession: async () => ({ ok: true, session: { sessionId: "s", username: w.actor.username, apiKey: "k" } }),
  parseJsonBody: (req: NextRequest) => req.json(),
}))
vi.mock("@/lib/exercise/actor", () => ({ resolveExerciseActor: async () => w.actor }))
vi.mock("@/lib/exercise/enabled", () => ({ exerciseDisabledResponse: () => null }))

process.env.LUX_EXERCISE_API_KEY = "test-key"
Object.assign(partialDeployTiming, { pollMs: 1, graceMs: 0 })

let exId: string
let a: string
let b: string
const slot = (id: string) => getExerciseSlot(id)!
const lite = "src/training-range-lite"

function deployed(id: string, n: number, testing = true) {
  w.ranges.set(id, {
    rangeState: "SUCCESS",
    rangeNumber: n,
    testingEnabled: testing,
    config: fixtureConfig("training-range-lite", id),
    VMs: [{ proxmoxID: n * 100, name: `${id}-target01`, ip: `10.${n}.10.10` }],
  })
}
async function ready() {
  deployed("EX1", 5)
  deployed("EX2", 6)
  for (const id of [a, b]) await syncSlotVmsFromLudus(slot(id))
}
const closeOpts = (o: Partial<CloseOptions>): CloseOptions => ({ disposition: "power_off", releaseDebrief: true, debriefNote: "Well done", disableAccounts: false, ignoreSweepErrors: false, nextName: "", keepStaff: true, ...o })
async function close(o: Partial<CloseOptions>) {
  const job = startCloseExercise(exId, closeOpts(o), "admin")
  await waitForExerciseJobs()
  return getExerciseJob(job.id)!
}
const ctx = () => ({ params: Promise.resolve({ id: exId }) })

beforeEach(() => {
  getDb().exec("DELETE FROM exercises; DELETE FROM exercise_manifests;")
  w.ranges.clear()
  w.failing.clear()
  w.calls.length = 0
  w.partial.mockReset()
  w.partialResult = "SUCCESS"
  w.actor = { username: "admin", isAdmin: true, impersonating: false }
  w.sourceConfig = fixtureConfig("training-range", "SRC")
  process.env.LUX_EXERCISE_DEPLOY_GAP_SECONDS = "0"
  process.env.LUX_EXERCISE_MAX_PARALLEL_DEPLOYS = "2"
  forgetSlotConfig()
  resetExercisePresenceForTests()
  clearLudusRangeFetchCache()
  setManifestFetcherForTests(fixtureFetcher)
  registerExerciseJobHandlers()
  w.ranges.set("CTRL1", { rangeState: "SUCCESS", rangeNumber: 9, testingEnabled: false, config: fixtureConfig("training-control-zone", "CTRL1"), VMs: [{ proxmoxID: 900, name: "CTRL1-caldera", ip: "10.9.99.10" }] })
  exId = createExerciseRecord({ name: "Ex", controlRangeId: "CTRL1", createdBy: "admin" }).id
  a = createExerciseSlot({ exerciseId: exId, name: "A", rangeId: "EX1", blueprintId: lite }).id
  b = createExerciseSlot({ exerciseId: exId, name: "B", rangeId: "EX2", blueprintId: lite }).id
})

describe("background jobs", () => {
  it("records per-team results and retries only failures", async () => {
    await ready()
    w.failing.add("POST /snapshots/create EX2")
    const job = startSlotJob(exId, "clean_snapshot", [a, b], "admin")
    expect(() => startSlotJob(exId, "clean_snapshot", [a], "admin")).toThrow(/still running/)
    await waitForExerciseJobs()
    expect(getExerciseJob(job.id)).toMatchObject({ status: "failed", steps: [{ status: "done" }, { status: "failed" }] })
    w.failing.clear()
    w.calls.length = 0
    retryJob(exId, job.id, "admin")
    await waitForExerciseJobs()
    expect(getExerciseJob(job.id)!.status).toBe("succeeded")
    expect(w.calls.filter((c) => c.includes("snapshots"))).toEqual(["POST /snapshots/create EX2"])
  })

  it("resumes after a restart and can be cancelled", async () => {
    const seen: string[] = []
    registerExerciseJob("slots", async (c) => {
      for (const k of ["one", "two"]) await c.step(k, async ({ resumed }) => void seen.push(`${k}:${resumed}`))
    })
    getDb()
      .prepare("INSERT INTO exercise_jobs (id, exercise_id, kind, title, status, steps_json, created_by, created_at) VALUES ('j', ?, 'slots', 't', 'running', ?, 'admin', 1)")
      .run(exId, JSON.stringify([{ key: "one", label: "1", status: "done" }, { key: "two", label: "2", status: "running", startedAt: 1 }]))
    resumeExerciseJobs()
    await waitForExerciseJobs()
    expect(seen).toEqual(["two:true"])
    const job = enqueueExerciseJob({ exerciseId: exId, kind: "slots", title: "t", payload: {}, steps: [{ key: "one", label: "1" }], createdBy: "admin" })
    cancelExerciseJob(job.id)
    await waitForExerciseJobs()
    expect(getExerciseJob(job.id)!.status).toBe("cancelled")
  })
})

describe("staggered deploys", () => {
  it("holds deploys over the limit and starts them later", async () => {
    const c = createExerciseSlot({ exerciseId: exId, name: "C", rangeId: "EX3", blueprintId: lite }).id
    const results = await Promise.all([a, b, c].map((id) => provisionExerciseSlotRange(slot(id))))
    expect(results.filter((r) => r.deployStarted)).toHaveLength(2)
    const held = results.find((r) => r.queued)!.slot.id
    expect(await startQueuedDeployIfReady(slot(held))).toBe(false)
    updateExerciseSlot(results.find((r) => r.deployStarted)!.slot.id, { status: "ready" })
    expect(await startQueuedDeployIfReady(slot(held))).toBe(true)
  })

  it("spaces starts out, also without a Control Zone", async () => {
    process.env.LUX_EXERCISE_DEPLOY_GAP_SECONDS = "60"
    updateExerciseSettings(exId, { redOpsMode: "manual", controlRangeId: null })
    await provisionExerciseSlotRange(slot(a))
    expect((await provisionExerciseSlotRange(slot(b))).queued).toBe(true)
    getDb().prepare("UPDATE exercise_slot_plans SET deploy_started_at = 1").run()
    expect(await startQueuedDeployIfReady(slot(b))).toBe(true)
  })
})

describe("manifests and seats", () => {
  it("deploys extra seats and classifies them", async () => {
    setSlotAnalystSeats(a, 3)
    await provisionExerciseSlotRange(slot(a))
    const r = w.ranges.get("EX1")!
    expect(r.config).toContain("EX1-analyst03")
    Object.assign(r, { rangeState: "SUCCESS", VMs: [{ proxmoxID: 1, name: "EX1-analyst03", ip: "10.5.10.31" }] })
    await syncSlotVmsFromLudus(slot(a))
    expect(listExerciseVms(exId, a)[0]).toMatchObject({ roleTag: "analyst", os: "linux", cell: "blue" })
  })

  it("falls back without a manifest and keeps the last copy when offline", async () => {
    expect((await loadManifest("src/other")).manifest).toBeNull()
    await loadManifest(lite)
    setManifestFetcherForTests(async () => {
      throw new Error("offline")
    })
    expect((await loadManifest(lite, "", true)).manifest?.blueprint).toBe("training-range-lite")
    setSlotAnalystSeats(b, 2)
    updateExerciseSlot(b, { blueprintId: "src/other" })
    await expect(provisionExerciseSlotRange(slot(b))).rejects.toThrow(/analyst seats/)
  })
})

describe("post-clone", () => {
  async function clone() {
    updateExerciseSlot(a, { hotcloneSourceId: "hcs_1" })
    await provisionExerciseSlotRange(slot(a))
    expect(slot(a).blueprintId).toBe("src/training-range")
    w.ranges.set("EX1", { rangeState: "SUCCESS", rangeNumber: 5, testingEnabled: false, config: fixtureConfig("training-range"), VMs: [{ proxmoxID: 501, name: "EX1-dc01", ip: "10.5.10.10" }] })
    await syncSlotVmsFromLudus(slot(a), undefined, { autoEnableTesting: true })
    expect(slot(a).status).toBe("provisioning")
    expect((await ensureExerciseSlotTestingMode(slot(a))).ok).toBe(false)
    await waitForExerciseJobs()
  }

  it("reruns roles before testing mode", async () => {
    await clone()
    expect(w.partial).toHaveBeenCalledWith("EX1", expect.objectContaining({ tags: ["user-defined-roles"], onlyRoles: expect.arrayContaining(["ryokubaka.ludus_securityonion"]) }))
    expect(w.ranges.get("EX1")!.config).toContain("http://10.9.99.10:8888")
    expect(w.calls.indexOf("partial EX1")).toBeLessThan(w.calls.indexOf("PUT /testing/start EX1"))
    expect(slot(a)).toMatchObject({ status: "ready", testingEnabled: true })
    expect(listExerciseJobs(exId)[0]!.result!.warnings).toHaveLength(1)
  })

  it("fails visibly and can be retried", async () => {
    w.partialResult = "ERROR"
    await clone()
    expect(slot(a).status).toBe("error")
    expect(slot(a).lastError).toMatch(/Post-clone setup failed.*boom/)
    w.ranges.get("EX1")!.rangeState = "SUCCESS"
    await syncSlotVmsFromLudus(slot(a), undefined, { autoEnableTesting: true })
    expect(slot(a)).toMatchObject({ status: "error", testingEnabled: false })
    await expect(snapshotExerciseSlotClean(slot(a))).rejects.toThrow(/post-clone/)
    w.partialResult = "SUCCESS"
    beginPostClone(a, "test-key")
    await waitForExerciseJobs()
    expect(getSlotPlan(a).postClone).toBe("done")
    expect(slot(a).status).toBe("ready")
  })

  it("refuses an outdated source", async () => {
    w.sourceConfig = w.sourceConfig.replaceAll("ludus_analyst_desktop", "old")
    updateExerciseSlot(a, { hotcloneSourceId: "hcs_1" })
    await expect(provisionExerciseSlotRange(slot(a))).rejects.toThrow(/Rebuild/)
  })
})

describe("Control Zone access", () => {
  it("explains a 403 on direct transport", async () => {
    updateExerciseSettings(exId, { controlCalderaUrl: "http://10.9.99.10:8888", controlCalderaApiKey: "k", controlCalderaTransport: "direct" })
    expect((await calderaRequest(slot(a), "GET", "/api/v2/agents")).error).toMatch(/guest agent or SSH tunnel.*ludus_caldera_admin_cidrs/)
  })

  it("limits ingress to teams and admits later ones", async () => {
    await ready()
    await startIngressChange(exId, true, "admin")
    await waitForExerciseJobs()
    expect(w.partial).toHaveBeenCalledWith("CTRL1", expect.objectContaining({ tags: ["network"] }))
    expect(await getIngressView(exId)).toMatchObject({ restricted: true, sources: ["10.5.0.0/16", "10.6.0.0/16"] })
    const c = createExerciseSlot({ exerciseId: exId, name: "C", rangeId: "EX3", blueprintId: lite }).id
    await provisionExerciseSlotRange(slot(c))
    const n = w.ranges.get("EX3")!.rangeNumber
    expect(readIngress(w.ranges.get("CTRL1")!.config, "Allow other ranges to Caldera 8888", "10.0.0.0/8")!.sources).toContain(`10.${n}.0.0/16`)
    updateExerciseLifecycle(exId, "start")
    await expect(startIngressChange(exId, false, "admin")).rejects.toThrow(/in progress/)
  })
})

describe("closing", () => {
  beforeEach(async () => {
    await ready()
    updateExerciseSettings(exId, { redOpsMode: "manual" })
    setExerciseMember(exId, "bob", "blue", a)
    setExerciseMember(exId, "rita", "red")
    updateExerciseLifecycle(exId, "start")
    approveAndSendExerciseEffect(chooseExerciseEffect({ exerciseId: exId, slotId: a, catalogId: "manual:x", chosenBy: "rita" }).id, "w")
  })

  it("archives, releases one team's debrief, and powers off", async () => {
    const before = computeExerciseScoreboard(exId)
    expect((await close({ releaseDebrief: false })).status).toBe("succeeded")
    expect(w.calls).toContain("PUT /range/poweroff EX1")
    expect(getExerciseRecord(exId)!.status).toBe("ended")
    expect(getExerciseSlotByRangeId("EX1")).toBeNull()
    expect(() => updateExerciseLifecycle(exId, "start")).toThrow(/closed/)
    w.calls.length = 0
    await refreshExercisePresence(exId, { maxAgeMs: 0 })
    expect(w.calls).toEqual([])
    expect(computeExerciseScoreboard(exId).map((s) => s.currentScore)).toEqual(before.map((s) => s.currentScore))
    expect(await (await getReport(new NextRequest("http://l/r?format=markdown"), ctx())).text()).toContain("EX1")

    w.actor = { username: "bob", isAdmin: false, impersonating: false }
    const read = async () => (await (await getClose(new NextRequest("http://l/c"), ctx())).json()).closure
    expect(await read()).toBeNull()
    setDebriefReleased(exId, true)
    const seen = await read()
    expect(seen.teams).toHaveLength(1)
    expect(seen.teams[0]).toMatchObject({ teamName: "A", effects: [{ outcome: "in_effect" }] })
    expect((await postClose(new NextRequest("http://l/c", { method: "POST", body: "{}" }), ctx())).status).toBe(403)
  })

  it("destroys only confirmed ranges it recognizes", async () => {
    const res = await postClose(new NextRequest("http://l/c", { method: "POST", body: JSON.stringify({ disposition: "destroy" }) }), ctx())
    expect(res.status).toBe(400)
    w.ranges.get("EX2")!.VMs.push({ proxmoxID: 999, name: "EX2-stranger", ip: "10.6.10.99" })
    expect((await close({ disposition: "destroy" })).status).toBe("failed")
    expect(w.ranges.has("EX1")).toBe(false)
    expect(w.ranges.has("EX2")).toBe(true)
    finishCloseWithoutFailedTeams(exId)
    await waitForExerciseJobs()
    expect(getExerciseSlotByRangeId("EX2")).toBeNull()
  })

  it("hands reset ranges to the next cohort", async () => {
    expect(() => startCloseExercise(exId, closeOpts({ disposition: "next_cohort" }), "admin")).toThrow(/clean snapshot/)
    for (const id of [a, b]) await snapshotExerciseSlotClean(slot(id))
    createExerciseInject({ exerciseId: exId, slotId: a, title: "T", body: "B", audience: "blue", createdBy: "w" })
    expect((await close({ disposition: "next_cohort", nextName: "Round 2" })).error).toBeNull()
    const next = getExerciseClosure(exId)!.nextExerciseId!
    expect(getExerciseRecord(next)).toMatchObject({ name: "Round 2", status: "draft", controlRangeId: "CTRL1" })
    const moved = getExerciseSlotByRangeId("EX1")!
    expect(moved.exerciseId).toBe(next)
    expect(moved.cleanSnapshotAt).toBeTruthy()
    expect(listExerciseVms(next)).toHaveLength(2)
    expect(listExerciseMembers(next).map((m) => m.username)).toEqual(["rita"])
    expect(listExerciseInjects(next)[0]!.slotId).toBe(moved.id)
    expect(getExerciseClosure(exId)!.teams[0]!.effects).toHaveLength(1)
  })
})

describe("marker effects and seat capacity", () => {
  it("offers manifest markers as catalog effects", async () => {
    await loadManifest("src/training-range")
    await loadManifest(lite)
    updateExerciseSlot(a, { blueprintId: "src/training-range" })
    const items = getProposableCatalog(exId).filter((i) => i.id.startsWith("manifest-"))
    const high = items.find((i) => i.id === "manifest-marker-setpoint-high")!
    expect(high).toMatchObject({ targetHost: "sim", calderaHost: "hmi", check: { modbusHost: "sim" } })
    expect(items.find((i) => i.id === "manifest-marker-file-a-linux")!.targetRoles).toEqual(expect.arrayContaining(["hmi", "target"]))
    expect(withMarkerEffects(exId, [{ ...high, id: "own" }]).filter((i) => i.calderaAbilityId === high.calderaAbilityId)).toHaveLength(1)
    await ready()
    const fx = chooseExerciseEffect({ exerciseId: exId, slotId: b, catalogId: "manifest-marker-file-a-linux", chosenBy: "r", targetProxmoxId: 600 })
    expect(fx.calderaAbilityId).toBe("d4c3f9a7-a195-4cc3-a2c6-6e135fc64b45")
    updateExerciseSettings(exId, { redOpsMode: "manual" })
    expect(getProposableCatalog(exId).some((i) => i.id.startsWith("manifest-"))).toBe(false)
  })

  it("counts extra seats in capacity", async () => {
    await loadManifest(lite)
    setSlotAnalystSeats(a, 3)
    const extra = extraSeatCost(slot(a))
    expect(extra).toEqual({ vms: 2, ramGb: 4, cpus: 4 })
    const base = { ramGb: 10, cpus: 4, vmCount: 3 }
    expect(capacityWithSeats(base, [extra, extra])).toEqual({ requiredRamGb: 14, requiredCpus: 8, vmCount: 5, multiplier: 2 })
    expect(capacityWithSeats(base, [extra, undefined])).toEqual({ requiredRamGb: 24, requiredCpus: 12, vmCount: 8, multiplier: 1 })
  })
})
