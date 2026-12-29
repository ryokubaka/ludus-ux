/**
 * The delete gate and the created-range rollback, with the real `ludus-range` module and its real
 * confirm callback. Only the Ludus HTTP client and the host helper are fakes.
 */
import { beforeEach, describe, expect, it, vi } from "vitest"

type Range = { rangeNumber?: number; name?: string; userID?: string; description?: string; rangeState?: string }
const MARK = "[lux-job:hcj_1_aa]"
const w = vi.hoisted(() => ({
  range: null as Range | null,
  /** Answer of every read instead of the range, for example a 403. */
  readError: null as null | { status: number; error: string },
  /** Runs before the n-th `GET /range` answers (1-based). */
  onRead: null as null | ((n: number) => void),
  reads: 0,
  deletes: 0,
  deleteAnswer: null as null | { status: number; error: string },
  marks: [] as boolean[],
  probe: {} as Record<string, unknown>,
  onProbe: null as null | (() => void),
  facts: null as null | Array<{ name: string; vmid: number }>,
}))

vi.mock("@/lib/ludus/ludus-client", () => ({
  ludusRangeCreateApiKey: () => "k",
  ludusRequest: vi.fn(async (_path: string, opts: { method?: string } = {}) => {
    if (opts.method === "DELETE") {
      w.deletes++
      if (w.deleteAnswer) return w.deleteAnswer
      w.range = null
      return { status: 200, data: {} }
    }
    w.reads++
    w.onRead?.(w.reads)
    if (w.readError) return w.readError
    return w.range ? { status: 200, data: { ...w.range } } : { status: 404, error: "not found" }
  }),
}))
vi.mock("@/lib/hotclone/host-ops", () => ({
  hostOps: {
    targetProbe: vi.fn(async () => {
      w.onProbe?.()
      return { poolExists: true, poolVms: [], bridgeVmbr: true, bridgeSdn: false, memAvailableMb: 1, node: "n", ...w.probe }
    }),
    facts: vi.fn(async () => {
      if (!w.facts) throw new Error("pool LAB7 not found")
      return { vms: w.facts }
    }),
  },
}))
vi.mock("@/lib/ludus/ludus-fetch", () => ({ ludusFetch: vi.fn() }))
vi.mock("@/lib/range/range-ownership-store", () => ({ setOwnership: vi.fn(), removeOwnership: vi.fn() }))
vi.mock("@/lib/logs/range-log-markers-store", () => ({ insertLuxDeployTagRun: vi.fn(), updateLuxDeployTagRunLudusLogId: vi.fn() }))
vi.mock("@/lib/range/range-ludus-log-correlate", () => ({ correlateLudusLogIdAfterRangeAction: vi.fn(async () => null) }))
vi.mock("@/lib/settings/settings-store", () => ({ getSettings: () => ({}) }))
vi.mock("@/lib/admin/admin-data", () => ({ bustAdminCache: vi.fn() }))
vi.mock("@/lib/ludus/ludus-cache-revalidate", () => ({ revalidateLudusResource: vi.fn() }))

import { rollbackCreatedRange } from "@/lib/hotclone/clone-pipeline"
import { assertClaimedRange, destroyGateTiming, rangeClaimFromState, rangeIdentity, type RangeClaim } from "@/lib/hotclone/destroy-gate"
import { ludusRangeTiming } from "@/lib/hotclone/ludus-range"

/** Ludus hides descriptions, so only the recorded create answer identifies the range. */
const claim: RangeClaim = { jobId: "hcj_1_aa", name: "Lab 7", createdNumber: 28, createdUserId: "U1", markerSeen: false }
const OURS: Range = { rangeNumber: 28, name: "Lab 7", userID: "U1", rangeState: "SUCCESS" }

beforeEach(() => {
  w.range = { ...OURS }
  w.readError = null
  w.onRead = null
  w.reads = 0
  w.deletes = 0
  w.deleteAnswer = null
  w.marks = []
  w.probe = { poolRead: "ok", otherMembers: 0 }
  w.onProbe = null
  w.facts = null
  ludusRangeTiming.pollMs = 1
  ludusRangeTiming.deleteMaxMs = 40
  destroyGateTiming.readRetryMs = 1
})

async function rollback(over: Partial<RangeClaim> = {}, more: Partial<Parameters<typeof rollbackCreatedRange>[0]> = {}) {
  const left: string[] = []
  const onRemoved = vi.fn()
  await rollbackCreatedRange({
    rangeId: "LAB7", claim: { ...claim, ...over }, createdRange: true, hostJobEnded: true, apiKey: "k", log: () => {},
    attempt: async (label, fn) => fn().catch(() => void left.push(label)),
    recordLeft: (item) => left.push(item),
    onRemoved,
    onDeleting: (started) => void w.marks.push(started),
    ...more,
  })
  return { left, removed: onRemoved.mock.calls.length > 0 }
}

async function expectKept(over: Partial<RangeClaim> = {}) {
  const out = await rollback(over)
  expect(w.deletes).toBe(0)
  expect(out.removed).toBe(false)
  expect(out.left.join()).toContain("range LAB7")
  return out
}

describe("rollback of a created range", () => {
  it("deletes a fresh, fully evidenced range, with its router still in the pool", async () => {
    w.probe = { ...w.probe, poolVms: [{ name: "LAB7-router-debian11-x64", vmid: 100 }] }
    expect(await rollback()).toEqual({ left: [], removed: true })
    expect(w.deletes).toBe(1)

    w.range = { rangeNumber: 28, description: `note ${MARK}`, rangeState: "ERROR" }
    expect(await rollback({ markerSeen: true })).toEqual({ left: [], removed: true })
    expect(w.deletes).toBe(2)
  })

  it.each([
    ["the name", { name: undefined }],
    ["the name (blank)", { name: " " }],
    ["the owner", { userID: undefined }],
    ["the number", { rangeNumber: undefined }],
  ])("keeps a range when Ludus leaves out %s", async (_what, missing) => {
    w.range = { ...OURS, ...missing }
    await expectKept()
  })

  it.each([
    ["the owner", { createdUserId: undefined }],
    ["the number", { createdNumber: undefined }],
    ["whether Ludus hides descriptions", { markerSeen: undefined }],
  ])("keeps a range when the job never recorded %s", async (_what, missing) => {
    await expectKept(missing)
  })

  it.each([400, 403, 500])("keeps a range that answers %i: hidden is not gone", async (status) => {
    w.readError = { status, error: "no" }
    await expectKept()
  })

  it("keeps the range when the host could not read the pool", async () => {
    w.probe = { poolExists: false, poolRead: "failed" }
    await expectKept()
  })

  it("keeps the range when the pool holds something that is not a VM", async () => {
    w.probe = { poolRead: "ok", otherMembers: 1 }
    await expectKept()
  })

  it("asks an older helper again in a way that cannot hide a failed read", async () => {
    w.probe = {}
    await expectKept()
    w.facts = [{ name: "mine", vmid: 7 }]
    expect((await expectKept()).left.join()).toContain("mine (7)")
    w.facts = []
    expect((await rollback()).removed).toBe(true)
  })

  it.each(["LAB7-router-debian12-backup", "OTHER-router-debian12", "LAB77-router-debian11-x64", "x-LAB7-router-debian11-x64", "LAB7-router-debian11-x64-old"])(
    "does not take %s for the range's own router",
    async (name) => {
      w.probe = { ...w.probe, poolVms: [{ name, vmid: 9 }] }
      expect((await expectKept()).left.join()).toContain(`${name} (9)`)
    },
  )

  it("allows a router the uploaded config names itself", async () => {
    w.probe = { ...w.probe, poolVms: [{ name: "LAB7-gw", vmid: 9 }] }
    await expectKept()
    expect((await rollback({}, { routerName: "LAB7-gw" })).removed).toBe(true)
  })

  it("never touches the ID again once the job deleted its range", async () => {
    expect(await rollback({}, { rangeRemovedAt: 1 })).toEqual({ left: [], removed: false })
    expect([w.reads, w.deletes]).toEqual([0, 0])
  })

  it("records the delete before it is sent, and takes that back only when Ludus refused", async () => {
    w.deleteAnswer = { status: 409, error: "busy" }
    expect((await rollback()).left).toEqual(["range LAB7"])
    expect(w.marks).toEqual([true, false])
    w.marks = []
    w.deleteAnswer = { status: 502, error: "bad gateway" }
    await rollback()
    expect(w.marks).toEqual([true])
  })

  it("keeps a range made again after a delete whose answer was lost", async () => {
    const state = { rangeMarkerSeen: false, targetRangeNumber: 28, targetUserId: "U1", createdRangeName: "Lab 7" }
    expect(rangeIdentity(OURS, rangeClaimFromState("hcj_1_aa", state, ""))).toBe("ours")
    const resumed = rangeClaimFromState("hcj_1_aa", { ...state, rangeDeleteStartedAt: 5 }, "")
    expect(rangeIdentity(OURS, resumed)).toBe("unknown")
    expect(rangeIdentity({ ...OURS, description: MARK }, resumed)).toBe("ours")
  })

  it("sees a VM that joined the pool during the wait for a running deploy", async () => {
    w.range = { ...OURS, rangeState: "DEPLOYING" }
    w.onRead = (n) => {
      if (n < 4) return
      w.range = { ...OURS }
      w.probe = { ...w.probe, poolVms: [{ name: "mine", vmid: 101 }] }
    }
    expect((await expectKept()).left.join()).toContain("mine (101)")
  })

  it("sees a range that was replaced while the pool was read", async () => {
    w.onProbe = () => { w.range = { ...OURS, userID: "U2" } }
    await expectKept()
  })

  it("does not delete a range that stays in flight", async () => {
    w.range = { ...OURS, rangeState: "DEPLOYING" }
    await expectKept()
  })
})

describe("claim checks", () => {
  it("tells a replaced range from one it cannot judge", () => {
    expect(rangeIdentity({ ...OURS, rangeNumber: 29 }, claim)).toBe("other")
    expect(rangeIdentity({ ...OURS, description: "x" }, claim)).toBe("unknown")
    expect(rangeIdentity(OURS, { ...claim, markerSeen: true })).toBe("unknown")
  })

  it("rides out a short Ludus outage and refuses an unknown or missing range", async () => {
    w.readError = { status: 502, error: "bad gateway" }
    w.onRead = (n) => { if (n === 3) w.readError = null }
    await expect(assertClaimedRange("k", "LAB7", claim)).resolves.toMatchObject({ rangeNumber: 28 })
    w.range = { ...OURS, userID: undefined }
    await expect(assertClaimedRange("k", "LAB7", claim)).rejects.toMatchObject({ code: "target_exists" })
    w.range = null
    await expect(assertClaimedRange("k", "LAB7", claim)).rejects.toMatchObject({ code: "target_exists" })
  })
})
