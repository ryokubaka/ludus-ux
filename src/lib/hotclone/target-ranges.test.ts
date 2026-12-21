import { beforeEach, describe, expect, it, vi } from "vitest"
import type { RangeObject } from "@/lib/core/types"
import type { HotcloneCaller } from "@/lib/hotclone/access"

const mocks = vi.hoisted(() => ({
  ludusRequest: vi.fn(),
  getRange: vi.fn(),
  listSources: vi.fn(() => [] as Array<{ rangeId: string }>),
  getAllOwnership: vi.fn(() => new Map<string, string>()),
}))

vi.mock("@/lib/ludus/ludus-client", () => ({
  ludusRequest: mocks.ludusRequest,
}))
vi.mock("@/lib/hotclone/ludus-range", async () => {
  const actual = await vi.importActual<typeof import("@/lib/hotclone/ludus-range")>("@/lib/hotclone/ludus-range")
  return { ...actual, getRange: mocks.getRange }
})
vi.mock("@/lib/hotclone/store", () => ({
  listSources: mocks.listSources,
}))
vi.mock("@/lib/range/range-ownership-store", () => ({
  getAllOwnership: mocks.getAllOwnership,
}))

import {
  countNonRouterRangeVms,
  isTargetRangeOwnedByEffectiveUser,
  listOwnedTargetRanges,
  verifyOwnedTargetRange,
} from "@/lib/hotclone/target-ranges"
import { isVolatileQueryKey, queryKeys } from "@/lib/ui/query-keys"

const adminSelf: HotcloneCaller = {
  actorUsername: "admin",
  ownerUsername: "admin",
  apiKey: "admin-key",
  isAdmin: true,
  impersonating: false,
  linuxUser: "admin",
}

const adminAsAlice: HotcloneCaller = {
  actorUsername: "admin",
  ownerUsername: "alice",
  apiKey: "alice-key",
  isAdmin: true,
  impersonating: true,
  linuxUser: "alice",
}

const regularBob: HotcloneCaller = {
  actorUsername: "bob",
  ownerUsername: "bob",
  apiKey: "bob-key",
  isAdmin: false,
  impersonating: false,
  linuxUser: "bob",
}

function rangeObj(rangeID: string, overrides: Partial<RangeObject> = {}): RangeObject {
  return {
    rangeID,
    name: rangeID,
    rangeNumber: 10,
    rangeState: "SUCCESS",
    testingEnabled: false,
    VMs: [],
    ...overrides,
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.listSources.mockReturnValue([])
  mocks.getAllOwnership.mockReturnValue(new Map())
})

describe("countNonRouterRangeVms", () => {
  it("distinguishes empty, router-only, and non-router VMs", () => {
    expect(countNonRouterRangeVms({ VMs: [], numberOfVMs: 0 })).toEqual({ vmCount: 0, routerOnly: false })
    expect(
      countNonRouterRangeVms({
        VMs: [{ ID: 1, proxmoxID: 100, rangeNumber: 10, name: "LAB1-router-debian13-x64", poweredOn: true, ip: "10.10.10.254" }],
        numberOfVMs: 1,
      }),
    ).toEqual({ vmCount: 0, routerOnly: true })
    expect(
      countNonRouterRangeVms({
        VMs: [
          { ID: 1, proxmoxID: 100, rangeNumber: 10, name: "LAB1-router-debian13-x64", poweredOn: true, ip: "10.10.10.254" },
          { ID: 2, proxmoxID: 101, rangeNumber: 10, name: "LAB1-dc01", poweredOn: true, ip: "10.10.10.10" },
        ],
        numberOfVMs: 2,
      }),
    ).toEqual({ vmCount: 1, routerOnly: false })
  })
})

describe("isTargetRangeOwnedByEffectiveUser", () => {
  const sources = new Set(["HC1A2B3C"])

  it("allows direct ranges owned by effective user and excludes sources, group shares, and other owners", () => {
    expect(
      isTargetRangeOwnedByEffectiveUser({
        rangeId: "ADM1",
        accessType: "Direct",
        effectiveOwnerId: "ADM",
        sourceRangeIds: sources,
      }),
    ).toBe(true)

    expect(
      isTargetRangeOwnedByEffectiveUser({
        rangeId: "HC1A2B3C",
        accessType: "Direct",
        effectiveOwnerId: "ADM",
        sourceRangeIds: sources,
      }),
    ).toBe(false)

    expect(
      isTargetRangeOwnedByEffectiveUser({
        rangeId: "TEAM1",
        accessType: "Group",
        effectiveOwnerId: "BOB",
        sourceRangeIds: sources,
      }),
    ).toBe(false)

    expect(
      isTargetRangeOwnedByEffectiveUser({
        rangeId: "BOB1",
        accessType: "Direct",
        effectiveOwnerId: "ADM",
        storedOwnerId: "BOB",
        sourceRangeIds: sources,
      }),
    ).toBe(false)

    expect(
      isTargetRangeOwnedByEffectiveUser({
        rangeId: "ALICE1",
        accessType: "Direct",
        effectiveOwnerId: "ADM",
        embeddedOwnerId: "ALICE",
        sourceRangeIds: sources,
      }),
    ).toBe(false)
  })
})

describe("listOwnedTargetRanges", () => {
  it("scopes strictly to admin's own ranges when admin is not impersonating (never calls /range/all)", async () => {
    mocks.listSources.mockReturnValue([{ rangeId: "HCBP0001" }])
    mocks.getAllOwnership.mockReturnValue(
      new Map([
        ["ADM1", "ADM"],
        ["BOB1", "BOB"],
      ]),
    )
    mocks.ludusRequest.mockImplementation(async (path: string, opts?: { apiKey?: string }) => {
      expect(path).not.toBe("/range/all")
      expect(opts?.apiKey).toBe("admin-key")
      if (path === "/ranges/accessible") {
        return {
          status: 200,
          data: [
            { rangeID: "ADM1", rangeNumber: 2, accessType: "Direct" },
            { rangeID: "ADM2", rangeNumber: 5, accessType: "Direct" },
            { rangeID: "BOB1", rangeNumber: 8, accessType: "Direct" },
            { rangeID: "ALICE1", rangeNumber: 9, accessType: "Direct" },
            { rangeID: "TEAM1", rangeNumber: 12, accessType: "Group" },
            { rangeID: "HCBP0001", rangeNumber: 20, accessType: "Direct" },
          ],
        }
      }
      if (path === "/user") {
        return { status: 200, data: [{ userID: "ADM", name: "admin", isAdmin: true }] }
      }
      throw new Error(`unexpected path ${path}`)
    })
    mocks.getRange.mockImplementation(async (_apiKey: string, id: string) => {
      if (id === "ADM1") {
        return rangeObj("ADM1", {
          name: "Admin Lab",
          rangeNumber: 2,
          userID: "ADM",
          VMs: [
            { ID: 1, proxmoxID: 100, rangeNumber: 2, name: "ADM1-router-debian13-x64", poweredOn: true, ip: "10.2.10.254" },
            { ID: 2, proxmoxID: 101, rangeNumber: 2, name: "ADM1-dc01", poweredOn: true, ip: "10.2.10.10" },
          ],
          numberOfVMs: 2,
        })
      }
      if (id === "ADM2") {
        return rangeObj("ADM2", {
          name: "ADM2",
          rangeNumber: 5,
          userID: "ADM",
          VMs: [{ ID: 3, proxmoxID: 102, rangeNumber: 5, name: "ADM2-router-debian13-x64", poweredOn: true, ip: "10.5.10.254" }],
          numberOfVMs: 1,
        })
      }
      if (id === "ALICE1") {
        return rangeObj("ALICE1", { rangeNumber: 9, userID: "ALICE" })
      }
      throw new Error(`unexpected getRange ${id}`)
    })

    const res = await listOwnedTargetRanges(adminSelf)
    expect(res.ranges).toEqual([
      { rangeId: "ADM1", name: "Admin Lab", rangeNumber: 2, rangeState: "SUCCESS", testingEnabled: false, vmCount: 1, routerOnly: false },
      { rangeId: "ADM2", name: "ADM2", rangeNumber: 5, rangeState: "SUCCESS", testingEnabled: false, vmCount: 0, routerOnly: true },
    ])
  })

  it("scopes strictly to the impersonated user's ranges when an admin impersonates another user", async () => {
    mocks.ludusRequest.mockImplementation(async (path: string, opts?: { apiKey?: string }) => {
      expect(opts?.apiKey).toBe("alice-key")
      if (path === "/ranges/accessible") {
        return {
          status: 200,
          data: [
            { rangeID: "ALICE1", rangeNumber: 14, accessType: "Direct" },
            { rangeID: "SHARED1", rangeNumber: 15, accessType: "Group" },
          ],
        }
      }
      if (path === "/user") {
        return { status: 200, data: [{ userID: "AL1", name: "alice", isAdmin: false }] }
      }
      throw new Error(`unexpected path ${path}`)
    })
    mocks.getRange.mockImplementation(async (apiKey: string, id: string) => {
      expect(apiKey).toBe("alice-key")
      return rangeObj(id, { rangeNumber: 14, userID: "AL1", testingEnabled: true, VMs: [] })
    })

    const res = await listOwnedTargetRanges(adminAsAlice)
    expect(res.ranges).toEqual([
      { rangeId: "ALICE1", name: "ALICE1", rangeNumber: 14, rangeState: "SUCCESS", testingEnabled: true, vmCount: 0, routerOnly: false },
    ])
  })

  it("lists only the regular user's own Direct ranges", async () => {
    mocks.ludusRequest.mockImplementation(async (path: string, opts?: { apiKey?: string }) => {
      expect(opts?.apiKey).toBe("bob-key")
      if (path === "/ranges/accessible") {
        return {
          status: 200,
          data: [
            { rangeID: "BOB1", rangeNumber: 20, accessType: "Direct" },
            { rangeID: "TEAM1", rangeNumber: 21, accessType: "Group" },
          ],
        }
      }
      if (path === "/user") {
        return { status: 200, data: [{ userID: "BOB", name: "bob", isAdmin: false }] }
      }
      throw new Error(`unexpected path ${path}`)
    })
    mocks.getRange.mockResolvedValue(rangeObj("BOB1", { rangeNumber: 20, userID: "BOB", VMs: [] }))

    const res = await listOwnedTargetRanges(regularBob)
    expect(res.ranges.map((r) => r.rangeId)).toEqual(["BOB1"])
  })
})

describe("verifyOwnedTargetRange", () => {
  it("rejects another user's range even when an admin calls without impersonating", async () => {
    mocks.ludusRequest.mockImplementation(async (path: string) => {
      if (path === "/ranges/accessible") {
        return { status: 200, data: [{ rangeID: "ADM1", rangeNumber: 2, accessType: "Direct" }] }
      }
      if (path === "/user") {
        return { status: 200, data: [{ userID: "ADM", name: "admin", isAdmin: true }] }
      }
      throw new Error(`unexpected path ${path}`)
    })
    mocks.getRange.mockResolvedValue(rangeObj("BOB1", { userID: "BOB" }))

    await expect(verifyOwnedTargetRange(adminSelf, "BOB1")).rejects.toMatchObject({
      code: "target_invalid",
      httpStatus: 404,
    })
    expect(mocks.getRange).not.toHaveBeenCalled()
  })

  it("allows targeting a user's range when an admin impersonates that user", async () => {
    mocks.ludusRequest.mockImplementation(async (path: string, opts?: { apiKey?: string }) => {
      expect(opts?.apiKey).toBe("alice-key")
      if (path === "/ranges/accessible") {
        return { status: 200, data: [{ rangeID: "ALICE1", rangeNumber: 14, accessType: "Direct" }] }
      }
      if (path === "/user") {
        return { status: 200, data: [{ userID: "AL1", name: "alice", isAdmin: false }] }
      }
      throw new Error(`unexpected path ${path}`)
    })
    mocks.getRange.mockResolvedValue(rangeObj("ALICE1", { rangeNumber: 14, userID: "AL1" }))

    const range = await verifyOwnedTargetRange(adminAsAlice, "ALICE1")
    expect(range.rangeID).toBe("ALICE1")
  })

  it("rejects group-shared ranges and ranges whose embedded userID belongs to another user", async () => {
    mocks.ludusRequest.mockImplementation(async (path: string) => {
      if (path === "/ranges/accessible") {
        return {
          status: 200,
          data: [
            { rangeID: "TEAM1", rangeNumber: 15, accessType: "Group" },
            { rangeID: "OTHER1", rangeNumber: 16, accessType: "Direct" },
          ],
        }
      }
      if (path === "/user") {
        return { status: 200, data: [{ userID: "BOB", name: "bob", isAdmin: false }] }
      }
      throw new Error(`unexpected path ${path}`)
    })
    mocks.getRange.mockResolvedValue(rangeObj("OTHER1", { rangeNumber: 16, userID: "ALICE" }))

    await expect(verifyOwnedTargetRange(regularBob, "TEAM1")).rejects.toMatchObject({
      code: "target_invalid",
      httpStatus: 404,
    })
    await expect(verifyOwnedTargetRange(regularBob, "OTHER1")).rejects.toMatchObject({
      code: "target_invalid",
      httpStatus: 404,
    })
  })
})

describe("hotcloneTargets query key scoping", () => {
  it("partitions cache keys by effectiveScopeTag and marks them volatile", () => {
    const kAdmin = queryKeys.hotcloneTargets("admin|admin")
    const kImp = queryKeys.hotcloneTargets("admin|alice")
    const kBob = queryKeys.hotcloneTargets("bob|bob")
    expect(kAdmin).not.toEqual(kImp)
    expect(kAdmin).not.toEqual(kBob)
    expect(kImp).not.toEqual(kBob)
    expect(isVolatileQueryKey(kAdmin)).toBe(true)
    expect(isVolatileQueryKey(kImp)).toBe(true)
  })
})
