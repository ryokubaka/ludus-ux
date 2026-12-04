/**
 * GOAD workspace registration for a clone: instance ID choice, the host copy, the range link, and removal.
 */
import { mkdtempSync, rmSync } from "fs"
import os from "os"
import path from "path"
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest"

const m = vi.hoisted(() => ({
  instances: [] as string[],
  calls: [] as string[],
  cloneArgs: null as null | Record<string, unknown>,
  cloneError: null as unknown,
  removeError: null as unknown,
  listError: false,
  ownership: [] as string[],
}))

vi.mock("@/lib/core/runtime-paths", () => ({ resolveGoadPath: () => "/opt/goad-mod/" }))
vi.mock("@/lib/goad/goad-ssh", () => ({
  invalidateGoadInstanceCache: vi.fn(() => m.calls.push("invalidate")),
  listGoadInstances: vi.fn(async () => {
    if (m.listError) throw new Error("ssh down")
    return m.instances.map((instanceId) => ({ instanceId }))
  }),
}))
vi.mock("@/lib/hotclone/host-ops", () => ({
  hostOps: {
    goadCloneWorkspace: vi.fn(async (args: Record<string, unknown>) => {
      m.calls.push(`clone:${String(args.srcInstance)}>${String(args.dstInstance)}`)
      m.cloneArgs = args
      if (m.cloneError) throw m.cloneError
    }),
    goadRemoveWorkspace: vi.fn(async (goadPath: string, instanceId: string, uuid: string) => {
      m.calls.push(`remove:${goadPath}:${instanceId}:${uuid}`)
      if (m.removeError) throw m.removeError
    }),
  },
}))
vi.mock("@/lib/range/range-ownership-store", () => ({
  setOwnership: vi.fn((rangeId: string, userId: string, by: string) => m.ownership.push(`${rangeId}:${userId}:${by}`)),
}))

import { getDb, resetDbForTests } from "@/lib/core/db"
import { getInstanceRangeLocal, setInstanceRangeLocal } from "@/lib/goad/goad-instance-range-store"
import { HotcloneError } from "@/lib/hotclone/errors"
import { chooseGoadCloneInstanceId, newGoadInstanceId, registerGoadClone, unregisterGoadClone } from "@/lib/hotclone/goad-workspace"
import type { HotcloneSourceInternal } from "@/lib/hotclone/types"

const prevData = process.env.DATA_DIR
const dirs: string[] = []
const UUID = "11111111-2222-4333-8444-555555555555"
const SRC_INSTANCE = "a3f1c2-goad-mini-ludus"

beforeEach(() => {
  resetDbForTests()
  const dir = mkdtempSync(path.join(os.tmpdir(), "lux-hotclone-goadws-"))
  dirs.push(dir)
  process.env.DATA_DIR = dir
  getDb()
  Object.assign(m, { instances: [SRC_INSTANCE], calls: [], cloneArgs: null, cloneError: null, removeError: null, listError: false, ownership: [] })
})

afterAll(() => {
  resetDbForTests()
  if (prevData === undefined) delete process.env.DATA_DIR
  else process.env.DATA_DIR = prevData
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
})

function source(over: Partial<HotcloneSourceInternal> = {}): HotcloneSourceInternal {
  return { id: "hcs_aaaaaaaaaaaa", kind: "goad", rangeId: "HC1A2B3C", goadInstanceId: SRC_INSTANCE, goadLab: "GOAD-Mini", ...over } as HotcloneSourceInternal
}

function args(over: Partial<Parameters<typeof registerGoadClone>[0]> = {}): Parameters<typeof registerGoadClone>[0] {
  return {
    source: source(), targetRangeId: "LAB7", srcOctet: 26, tgtOctet: 28, targetLinuxUser: "bob",
    targetUserId: "U1", actor: "admin", jobUuid: UUID, ...over,
  }
}

describe("newGoadInstanceId", () => {
  const seq = (...values: string[]) => {
    let i = 0
    return () => values[Math.min(i++, values.length - 1)]!
  }
  it("replaces the leading hex run with six fresh hex characters", () => {
    expect(newGoadInstanceId(SRC_INSTANCE, new Set(), seq("7be04d"))).toBe("7be04d-goad-mini-ludus")
    expect(newGoadInstanceId("85ba0a12-goad-ludus", new Set(), seq("0000aa"))).toBe("0000aa-goad-ludus")
  })
  it("prefixes six hex characters and a hyphen when there is no leading hex run", () => {
    expect(newGoadInstanceId("goad-mini-ludus", new Set(), seq("7be04d"))).toBe("7be04d-goad-mini-ludus")
    // `bad` is hex, but too short to be an instance prefix, and `deadwood` is not followed by a hyphen at the run's end.
    expect(newGoadInstanceId("bad-lab", new Set(), seq("7be04d"))).toBe("7be04d-bad-lab")
    expect(newGoadInstanceId("deadwood-lab", new Set(), seq("7be04d"))).toBe("7be04d-deadwood-lab")
  })
  it("retries while the ID exists, and never returns the source ID", () => {
    const existing = new Set(["111111-goad-mini-ludus"])
    expect(newGoadInstanceId(SRC_INSTANCE, existing, seq("a3f1c2", "111111", "222222"))).toBe("222222-goad-mini-ludus")
  })
  it("gives up with goad_workspace_failed when no ID is free", () => {
    expect(() => newGoadInstanceId(SRC_INSTANCE, new Set(["111111-goad-mini-ludus"]), seq("111111"))).toThrowError(
      expect.objectContaining({ code: "goad_workspace_failed" }),
    )
  })
  it("uses random hex that matches the helper's instance rule by default", () => {
    const id = newGoadInstanceId(SRC_INSTANCE, new Set())
    expect(id).toMatch(/^[0-9a-f]{6}-goad-mini-ludus$/)
    expect(id).not.toBe(SRC_INSTANCE)
  })
})

describe("chooseGoadCloneInstanceId", () => {
  it("returns an ID that is not listed on the host", async () => {
    const id = await chooseGoadCloneInstanceId(source())
    expect(id).toMatch(/^[0-9a-f]{6}-goad-mini-ludus$/)
    expect(m.instances).not.toContain(id)
  })
  it("fails for a source with no workspace on record and when the host list fails", async () => {
    await expect(chooseGoadCloneInstanceId(source({ goadInstanceId: null }))).rejects.toMatchObject({ code: "goad_workspace_failed" })
    m.listError = true
    await expect(chooseGoadCloneInstanceId(source())).rejects.toMatchObject({ code: "goad_workspace_failed" })
  })
})

describe("registerGoadClone", () => {
  it("copies the workspace for the target user and links it to the target range", async () => {
    const { instanceId } = await registerGoadClone(args({ instanceId: "7be04d-goad-mini-ludus" }))
    expect(instanceId).toBe("7be04d-goad-mini-ludus")
    expect(m.cloneArgs).toEqual({
      goadPath: "/opt/goad-mod", srcInstance: SRC_INSTANCE, dstInstance: "7be04d-goad-mini-ludus", dstUser: "bob",
      srcRangeId: "HC1A2B3C", dstRangeId: "LAB7", srcOctet: 26, dstOctet: 28, jobUuid: UUID,
    })
    expect(getInstanceRangeLocal("7be04d-goad-mini-ludus")).toBe("LAB7")
    expect(m.ownership).toEqual(["LAB7:U1:admin"])
    expect(m.calls[m.calls.length - 1]).toBe("invalidate")
  })

  it("picks an ID itself when none is given, and skips ownership when the user ID is unknown", async () => {
    const { instanceId } = await registerGoadClone(args({ targetUserId: undefined }))
    expect(instanceId).toMatch(/^[0-9a-f]{6}-goad-mini-ludus$/)
    expect(getInstanceRangeLocal(instanceId)).toBe("LAB7")
    expect(m.ownership).toEqual([])
  })

  it("does not copy again when a resumed job finds its workspace on the host", async () => {
    m.instances = [SRC_INSTANCE, "7be04d-goad-mini-ludus"]
    await registerGoadClone(args({ instanceId: "7be04d-goad-mini-ludus" }))
    expect(m.calls.some((c) => c.startsWith("clone:"))).toBe(false)
    expect(getInstanceRangeLocal("7be04d-goad-mini-ludus")).toBe("LAB7")
  })

  it("wraps a host failure as goad_workspace_failed and writes no link", async () => {
    m.cloneError = new HotcloneError("host_op_failed", "lux-host goad-clone-workspace failed (exit 3): copy failed")
    await expect(registerGoadClone(args({ instanceId: "7be04d-goad-mini-ludus" }))).rejects.toMatchObject({ code: "goad_workspace_failed" })
    expect(getInstanceRangeLocal("7be04d-goad-mini-ludus")).toBeNull()
    expect(m.ownership).toEqual([])
  })

  it("keeps helper_outdated as it is", async () => {
    m.cloneError = new HotcloneError("helper_outdated", "lux-host is older than this LUX build.")
    await expect(registerGoadClone(args({ instanceId: "7be04d-goad-mini-ludus" }))).rejects.toMatchObject({ code: "helper_outdated" })
  })

  it.each([
    ["a source with no workspace", { source: source({ goadInstanceId: null }) }],
    ["no Linux user", { targetLinuxUser: " " }],
    ["the source instance ID as the target", { instanceId: SRC_INSTANCE }],
    ["an instance ID with a slash", { instanceId: "../x" }],
  ])("refuses %s before calling the host", async (_name, over) => {
    await expect(registerGoadClone(args(over))).rejects.toMatchObject({ code: "goad_workspace_failed" })
    expect(m.calls.some((c) => c.startsWith("clone:"))).toBe(false)
  })
})

describe("unregisterGoadClone", () => {
  it("removes the workspace by its job marker and deletes the range link", async () => {
    setInstanceRangeLocal("7be04d-goad-mini-ludus", "LAB7")
    await unregisterGoadClone("7be04d-goad-mini-ludus", UUID)
    expect(m.calls).toContain(`remove:/opt/goad-mod:7be04d-goad-mini-ludus:${UUID}`)
    expect(getInstanceRangeLocal("7be04d-goad-mini-ludus")).toBeNull()
  })

  it("treats a workspace that is already gone as removed", async () => {
    setInstanceRangeLocal("7be04d-goad-mini-ludus", "LAB7")
    m.removeError = new HotcloneError("host_op_failed", "lux-host goad-remove-workspace failed (exit 2): lux-host: missing /opt/goad-mod/workspace/7be04d-goad-mini-ludus")
    await unregisterGoadClone("7be04d-goad-mini-ludus", UUID)
    expect(getInstanceRangeLocal("7be04d-goad-mini-ludus")).toBeNull()
  })

  it("fails and keeps the link when the marker belongs to another job", async () => {
    setInstanceRangeLocal("7be04d-goad-mini-ludus", "LAB7")
    m.removeError = new HotcloneError("host_op_failed", "lux-host goad-remove-workspace failed (exit 2): lux-host: Hot Clone marker belongs to another job")
    await expect(unregisterGoadClone("7be04d-goad-mini-ludus", UUID)).rejects.toMatchObject({ code: "goad_workspace_failed" })
    expect(getInstanceRangeLocal("7be04d-goad-mini-ludus")).toBe("LAB7")
  })

  it("refuses an instance ID that is not a workspace name", async () => {
    await expect(unregisterGoadClone("../etc", UUID)).rejects.toMatchObject({ code: "goad_workspace_failed" })
    expect(m.calls.some((c) => c.startsWith("remove:"))).toBe(false)
  })
})
