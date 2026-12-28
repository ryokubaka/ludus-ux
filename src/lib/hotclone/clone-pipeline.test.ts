import { beforeEach, describe, expect, it, vi } from "vitest"
import { HotcloneError } from "@/lib/hotclone/errors"
import { hostOps } from "@/lib/hotclone/host-ops"
import { createRangeForOwner } from "@/lib/hotclone/ludus-range"
import {
  assertNoSourceAddresses,
  type CreateOrAdoptRangeState,
  createOrAdoptRange,
  isInHotcloneBand,
  isNonBandVmid,
  probeResumedHostClone,
  retryWhileBusy,
  rollbackCreatedRange,
  rollbackHostClone,
  runGuestScriptsOrdered,
  waitForStableGuestAgents,
} from "@/lib/hotclone/clone-pipeline"

const m = vi.hoisted(() => ({
  calls: [] as string[],
  rangeExists: false,
  poolVms: [] as Array<{ name: string; vmid: number }>,
  getRangeResult: { rangeID: "LAB7", name: "Lab 7", rangeNumber: 28, userID: "U1", rangeState: "SUCCESS", VMs: [] } as Record<string, unknown>,
  cloneStatusQueue: [] as Array<{ state: "starting" | "waiting" | "running" | "done" | "missing"; rc: number | null; bytes: number; chunk: string }>,
}))

vi.mock("@/lib/hotclone/host-ops", () => ({
  hostOps: {
    targetProbe: vi.fn(async () => ({ poolVms: m.poolVms, poolRead: "ok", otherMembers: 0 })),
    cloneStatus: vi.fn(async (_uuid: string, offset: number) => {
      m.calls.push(`cloneStatus:${offset}`)
      return m.cloneStatusQueue.shift() ?? { state: "done" as const, rc: 0, bytes: 0, chunk: "" }
    }),
  },
}))

vi.mock("@/lib/hotclone/ludus-range", () => ({
  createRangeForOwner: vi.fn(async (args: { rangeId: string }) => {
    m.calls.push(`createRange:${args.rangeId}`)
    return { userId: "U1", rangeNumber: 28 }
  }),
  deleteRangeAndWait: vi.fn(async (_k: string, rangeId: string, opts: { confirm: (range: unknown) => Promise<void> }) => {
    await opts.confirm({ ...m.getRangeResult, rangeID: rangeId })
    m.calls.push(`deleteRange:${rangeId}`)
  }),
  getRange: vi.fn(async (_k: string, rangeId: string) => {
    m.calls.push(`getRange:${rangeId}`)
    if (!m.rangeExists) throw Object.assign(new Error("not found"), { notFound: true })
    return { ...m.getRangeResult, rangeID: rangeId }
  }),
  isLudusNotFound: (err: unknown) => Boolean((err as { notFound?: boolean })?.notFound),
  readRangeLogsTail: vi.fn(async () => ({ lines: [], summary: null })),
  waitRangeSettled: vi.fn(async () => "SUCCESS" as const),
}))

vi.mock("@/lib/range/range-ownership-store", () => ({
  setOwnership: vi.fn(),
  removeOwnership: vi.fn((rangeId: string) => {
    m.calls.push(`removeOwnership:${rangeId}`)
  }),
}))

beforeEach(() => {
  vi.clearAllMocks()
  m.calls = []
  m.rangeExists = false
  m.poolVms = []
  m.cloneStatusQueue = []
  m.getRangeResult = { rangeID: "LAB7", name: "Lab 7", rangeNumber: 28, userID: "U1", rangeState: "SUCCESS", VMs: [] }
})

describe("clone-pipeline", () => {
  it("classifies Hot Clone band and non-band VMIDs", () => {
    expect(isInHotcloneBand(800000)).toBe(true)
    expect(isInHotcloneBand(899999)).toBe(true)
    expect(isInHotcloneBand(799999)).toBe(false)
    expect(isNonBandVmid(100)).toBe(true)
    expect(isNonBandVmid(799999)).toBe(true)
    expect(isNonBandVmid(99)).toBe(false)
    expect(isNonBandVmid(800000)).toBe(false)
  })

  const MARK = "[lux-job:hcj_1_aa]"
  const create = (state: CreateOrAdoptRangeState, onMark: (ts: number | undefined) => void = () => {}) =>
    createOrAdoptRange({
      apiKey: "k", jobId: "hcj_1_aa", rangeId: "LAB7", name: "Lab 7", ownerHint: "bob", assignedBy: "bob",
      state, markCreateStarted: onMark, log: () => {},
    })
  const left: string[] = []
  const removed = vi.fn()
  const rollback = (over: Partial<Parameters<typeof rollbackCreatedRange>[0]> = {}) => {
    left.length = 0
    m.calls = []
    removed.mockClear()
    return rollbackCreatedRange({
      rangeId: "LAB7", claim: { jobId: "hcj_1_aa", name: "Lab 7" }, createRangeStartedAt: 10, hostJobEnded: true, apiKey: "k",
      log: () => {},
      attempt: async (label, fn) => fn().catch(() => void left.push(label)),
      recordLeft: (item) => left.push(item),
      onRemoved: removed,
      onDeleting: () => {},
      ...over,
    })
  }
  const deleted = () => m.calls.includes("deleteRange:LAB7")
  const describeRange = (over: Record<string, unknown>) => {
    m.rangeExists = true
    m.getRangeResult = { ...m.getRangeResult, ...over }
  }

  it("marks a new range with the job and records whether Ludus returns the marker", async () => {
    describeRange({ description: MARK })
    const started = vi.fn()
    expect(await create({}, started)).toEqual({ rangeNumber: 28, userId: "U1", adopted: false, markerSeen: true })
    expect(started).toHaveBeenCalledTimes(1)
    expect(vi.mocked(createRangeForOwner).mock.calls[0]![0].description).toContain(MARK)
    describeRange({ description: undefined })
    expect((await create({})).markerSeen).toBe(false)
  })

  it("adopts a half-created range only by its marker", async () => {
    describeRange({ description: `note ${MARK}` })
    expect(await create({ createRangeStartedAt: 10 })).toMatchObject({ rangeNumber: 28, adopted: true })
    // A matching name, and no name at all, are not proof.
    for (const over of [{ description: "", name: "Lab 7" }, { description: undefined, name: undefined }, { description: "other" }]) {
      describeRange(over)
      await expect(create({ createRangeStartedAt: 10 })).rejects.toMatchObject({ code: "target_exists" })
    }
    expect(m.calls).not.toContain("createRange:LAB7")
  })

  it("does not continue in a range that replaced the created one", async () => {
    describeRange({ rangeNumber: 31, description: "" })
    await expect(create({ createdRange: true, targetRangeNumber: 28 })).rejects.toMatchObject({ code: "target_exists" })
  })

  it("clears the start marker only when Ludus says the ID was taken", async () => {
    let marker: number | undefined
    const onMark = (ts: number | undefined) => { marker = ts }
    vi.mocked(createRangeForOwner).mockRejectedValueOnce(new HotcloneError("target_exists", "taken"))
    await expect(create({}, onMark)).rejects.toMatchObject({ code: "target_exists" })
    expect(marker).toBeUndefined()
    vi.mocked(createRangeForOwner).mockRejectedValueOnce(new HotcloneError("ludus_error", "timeout"))
    await expect(create({}, onMark)).rejects.toMatchObject({ code: "ludus_error" })
    expect(marker).toBeTypeOf("number")
  })

  it("keeps the start marker after a restart: the taken ID may be its own earlier create", async () => {
    let marker: number | undefined = 10
    vi.mocked(createRangeForOwner).mockRejectedValueOnce(new HotcloneError("target_exists", "taken"))
    await expect(create({ createRangeStartedAt: 10 }, (ts) => { marker = ts })).rejects.toMatchObject({ code: "target_exists" })
    expect(marker).toBeTypeOf("number")
  })

  it("does not resume in a created range it cannot prove", async () => {
    const state = { createdRange: true, targetRangeNumber: 28, targetUserId: "U1", rangeMarkerSeen: false, createdRangeName: "Lab 7" }
    describeRange({ description: undefined })
    expect(await create(state)).toMatchObject({ adopted: true })
    for (const over of [{ userID: undefined }, { userID: "U1", name: "" }, { name: "Lab 7", rangeNumber: undefined }]) {
      describeRange(over)
      await expect(create(state)).rejects.toMatchObject({ code: "target_exists" })
    }
  })

  it("matches the recorded VMs again on every busy retry", async () => {
    const mac = "BC:24:11:00:00:01"
    const vmNow = (name: string) => ({ vms: [{ vmid: 800001, name, nics: [{ mac }] }] })
    const facts = vi.fn().mockResolvedValueOnce(vmNow("LAB7-dc")).mockResolvedValue(vmNow("someone-else"))
    Object.assign(hostOps, { facts, jobCleanup: vi.fn(async () => { throw new HotcloneError("helper_outdated", "old") }) })
    const cleanupVmids = vi.fn(async () => { throw new HotcloneError("plugin_busy", "busy") })
    const res = await rollbackHostClone({
      hostJobUuid: "u", rangeId: "LAB7", cloneDone: true,
      members: [{ sourceVmid: 1, targetVmid: 800001, name: "LAB7-dc", os: "linux", macs: [mac], isDc: false }],
      waitOpts: { maxMs: 0, pollMs: 0 }, busyOpts: { retryMs: 1, maxMs: 1000 },
      cleanupVmids, log: () => {}, attempt: async (_l, fn) => fn(), recordLeft: () => {},
    })
    expect(cleanupVmids).toHaveBeenCalledTimes(1)
    expect(res.vmsLeft).toEqual([{ vmid: 800001, name: "LAB7-dc" }])
  })

  it("does not take a job that may still be starting for one that ended", async () => {
    m.cloneStatusQueue = Array.from({ length: 50 }, () => ({ state: "starting", rc: null, bytes: 0, chunk: "" }))
    const left: string[] = []
    const res = await rollbackHostClone({
      hostJobUuid: "u", rangeId: "LAB7", members: [], waitOpts: { maxMs: 5, pollMs: 1 }, busyOpts: { retryMs: 0, maxMs: 0 },
      cleanupVmids: async () => {}, log: () => {}, attempt: async (_l, fn) => fn(), recordLeft: (item) => left.push(item),
    })
    expect(res).toEqual({ hostJobEnded: false, vmsLeft: null })
    expect(left.join()).toContain("still running")
  })

  it("rolls back a half-created range by its marker, and reports one it cannot prove", async () => {
    await rollback()
    expect(m.calls).toEqual(["getRange:LAB7"])
    expect(removed).toHaveBeenCalled()

    describeRange({ description: MARK })
    await rollback()
    expect(deleted()).toBe(true)
    expect(m.calls).toContain("removeOwnership:LAB7")
    expect(left).toEqual([])

    for (const over of [{ description: "", name: "Lab 7" }, { description: undefined, name: undefined }]) {
      describeRange(over)
      await rollback()
      expect(deleted()).toBe(false)
      expect(removed).not.toHaveBeenCalled()
      expect(left.join()).toContain("range LAB7")
    }
  })

  it("re-checks a confirmed range before the delete", async () => {
    const claim = { jobId: "hcj_1_aa", name: "Lab 7", createdNumber: 28, createdUserId: "U1", markerSeen: true }
    // Deleted and recreated with the same ID, name, and number.
    describeRange({ description: "" })
    await rollback({ createdRange: true, claim })
    expect(deleted()).toBe(false)
    expect(left).toHaveLength(1)
    // Ludus hides descriptions: the recorded create answer decides.
    await rollback({ createdRange: true, claim: { ...claim, markerSeen: false } })
    expect(deleted()).toBe(true)
    describeRange({ userID: "U2" })
    await rollback({ createdRange: true, claim: { ...claim, markerSeen: false } })
    expect(deleted()).toBe(false)
  })

  it("keeps the range while the host job may run, without a key, and while foreign VMs are in its pool", async () => {
    describeRange({ description: MARK })
    await rollback({ hostJobEnded: false })
    expect(m.calls).toEqual([])
    expect(left).toEqual(["range LAB7"])
    await rollback({ apiKey: null })
    expect(left).toEqual(["range LAB7"])
    m.poolVms = [{ name: "LAB7-router-debian11", vmid: 100 }, { name: "mine", vmid: 101 }]
    await rollback()
    expect(deleted()).toBe(false)
    expect(left.join()).toContain("mine (101)")
  })

  it("never asks for a VM cleanup when the host job never started", async () => {
    m.cloneStatusQueue = [{ state: "missing", rc: null, bytes: 0, chunk: "" }]
    const res = await rollbackHostClone({
      hostJobUuid: "u", rangeId: "LAB7", members: [], waitOpts: { maxMs: 0, pollMs: 0 }, busyOpts: { retryMs: 0, maxMs: 0 },
      cleanupVmids: async () => { m.calls.push("cleanupVmids") }, log: () => {}, attempt: async (_l, fn) => fn(), recordLeft: () => {},
    })
    expect(res).toEqual({ hostJobEnded: true, vmsLeft: [] })
    expect(m.calls).toEqual(["cloneStatus:0"])
  })

  it("probeResumedHostClone classifies missing/unrecorded/recorded jobs accurately", async () => {
    m.cloneStatusQueue = [{ state: "missing", rc: null, bytes: 0, chunk: "" }]
    expect(await probeResumedHostClone({ uuid: "u", offset: 0, hasRecordedVmids: false })).toBe("restart_fresh")

    m.cloneStatusQueue = [{ state: "missing", rc: null, bytes: 0, chunk: "" }]
    await expect(
      probeResumedHostClone({ uuid: "u", offset: 0, hasRecordedVmids: true }),
    ).rejects.toMatchObject({ code: "clone_failed" })

    m.cloneStatusQueue = [{ state: "running", rc: null, bytes: 0, chunk: "" }]
    expect(await probeResumedHostClone({ uuid: "u", offset: 0, hasRecordedVmids: false })).toBe("abandon_unrecorded")

    m.cloneStatusQueue = [{ state: "running", rc: null, bytes: 0, chunk: "" }]
    expect(await probeResumedHostClone({ uuid: "u", offset: 0, hasRecordedVmids: true })).toBe("resume")
  })

  it("runGuestScriptsOrdered runs DCs before non-DCs and rethrows helper_outdated immediately", async () => {
    const order: string[] = []
    await runGuestScriptsOrdered({
      members: [
        { name: "ws1", targetVmid: 302, isDc: false },
        { name: "dc1", targetVmid: 301, isDc: true },
      ],
      concurrency: 4,
      exec: async (member) => {
        order.push(member.name)
        return { exitCode: 0, output: "OK" }
      },
      script: () => ({ shell: "powershell", text: "echo OK" }),
      marker: "OK",
      attempts: 2,
      retryMs: 1,
      failCode: "guest_readdress_failed",
      what: "re-address",
      log: () => {},
    })
    expect(order).toEqual(["dc1", "ws1"])

    let tries = 0
    await expect(
      runGuestScriptsOrdered({
        members: [{ name: "dc1", targetVmid: 301, isDc: true }],
        concurrency: 1,
        exec: async () => {
          tries++
          throw new HotcloneError("helper_outdated", "old helper")
        },
        script: () => ({ shell: "sh", text: "true" }),
        marker: "OK",
        attempts: 3,
        retryMs: 1,
        failCode: "guest_readdress_failed",
        what: "re-address",
        log: () => {},
      }),
    ).rejects.toMatchObject({ code: "helper_outdated" })
    expect(tries).toBe(1)
  })

  it("assertNoSourceAddresses and waitForStableGuestAgents enforce H9 and agent stability", async () => {
    let calls = 0
    await expect(
      assertNoSourceAddresses({
        fetchAddresses: async () => {
          calls++
          return [{ vmid: 800001, agentOk: true, ips: ["10.12.10.10"] }]
        },
        vmids: [800001],
        srcOctet: 12,
        tgtOctet: 44,
        attempts: 3,
        retryMs: 1,
        retryOnSourceAddress: false,
        subjectLabel: "clones",
        sourceLabel: "source range",
      }),
    ).rejects.toMatchObject({ code: "guest_readdress_failed" })
    expect(calls).toBe(1)

    let settleReads = 0
    await waitForStableGuestAgents({
      fetchAddresses: async () => {
        settleReads++
        return [{ vmid: 301, agentOk: settleReads >= 2, ips: [] }]
      },
      vmids: [301],
      attempts: 4,
      retryMs: 1,
    })
    expect(settleReads).toBe(3)
  })

  it("retryWhileBusy retries on plugin_busy and honors notifyOnce", async () => {
    let attempts = 0
    let waits = 0
    const res = await retryWhileBusy(
      async () => {
        attempts++
        if (attempts < 3) throw new HotcloneError("plugin_busy", "busy")
        return "done"
      },
      { retryMs: 1, maxMs: 500, onWait: () => waits++, notifyOnce: true },
    )
    expect(res).toBe("done")
    expect(attempts).toBe(3)
    expect(waits).toBe(1)
  })
})
