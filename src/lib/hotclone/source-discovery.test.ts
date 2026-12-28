import { mkdtempSync, rmSync } from "fs"
import os from "os"
import path from "path"
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest"
import type { HotcloneSourceStatus } from "@/lib/hotclone/types"

const m = vi.hoisted(() => ({
  ranges: [] as Record<string, unknown>[],
  users: [] as Record<string, unknown>[],
  /** Range ID to the users Ludus says hold it directly. Default: hotclone. `null` fails the read. */
  holders: {} as Record<string, string[] | null>,
  listError: null as string | null,
  goadConfigured: true,
  goad: { ok: true, instances: [] } as { ok: true; instances: Record<string, unknown>[] } | { ok: false; error: string },
  blueprints: {} as Record<string, string | null>,
  rangeConfig: "",
  status: "ready" as HotcloneSourceStatus,
  readinessError: null as Error | null,
  readyAtDuringCheck: undefined as number | null | undefined,
  instanceReads: 0,
  checked: {} as Record<string, unknown>,
  dependentScans: [] as string[],
}))

vi.mock("@/lib/goad/goad-ssh", () => ({
  isGoadConfigured: () => m.goadConfigured,
  invalidateGoadInstanceCache: () => void m.instanceReads++,
  listGoadInstancesResult: vi.fn(async () => m.goad),
}))
vi.mock("@/lib/settings/settings-store", () => ({ getSettings: () => ({ goadPath: "/opt/GOAD" }) }))
vi.mock("@/lib/ssh/root-ssh-auth", () => ({ rootPasswordCredsIfSet: () => undefined }))
vi.mock("@/lib/hotclone/ludus-range", () => ({ getRangeConfigYaml: vi.fn(async () => m.rangeConfig) }))
vi.mock("@/lib/ludus/ludus-client", () => ({
  ludusRequest: vi.fn(async (path: string) => {
    if (path === "/range/all") {
      return m.listError ? { status: 500, error: m.listError } : { status: 200, data: { result: m.ranges } }
    }
    if (path === "/user/all") return { status: 200, data: { result: m.users } }
    const users = /^\/ranges\/([^/]+)\/users$/.exec(path)
    if (users) {
      const held = m.holders[users[1]!]
      if (held === null) return { status: 500, error: "no" }
      return {
        status: 200,
        data: [
          ...(held ?? ["HOTCLONE"]).map((userID) => ({ userID, accessType: "Direct" })),
          { userID: "CAROL", accessType: "Group Member" },
        ],
      }
    }
    return { status: 200, data: Object.keys(m.blueprints).map((id) => ({ blueprintID: id })) }
  }),
}))
vi.mock("@/lib/hotclone/hotclone-operator", async () => {
  const { sameOperator } = await import("@/lib/users/operator-name")
  return {
    HOTCLONE_USERNAME: "hotclone",
    findHotcloneUser: (users: Array<{ name?: string }>) => users.find((u) => sameOperator(u.name ?? "", "hotclone")),
  }
})
vi.mock("@/lib/hotclone/source-service", async () => {
  const store = await import("@/lib/hotclone/store")
  return {
    publicSource: (s: unknown) => s,
    readBlueprintConfig: vi.fn(async (_key: string, id: string) => {
      const yaml = m.blueprints[id]
      if (yaml == null) throw new Error("unreadable")
      return yaml
    }),
    refreshSourceDependents: vi.fn(async (id: string) => void m.dependentScans.push(id)),
    runReadiness: vi.fn(async (id: string) => {
      m.readyAtDuringCheck = store.getSource(id)?.readyAt
      if (m.readinessError) throw m.readinessError
      return store.updateSource(id, { status: m.status, facts: { vms: [] } as never, configYaml: m.rangeConfig || "ludus: []", ...m.checked })
    }),
  }
})

import { resetDbForTests } from "@/lib/core/db"
import { getInstanceIdForRange } from "@/lib/goad/goad-instance-range-store"
import type { HotcloneCaller } from "@/lib/hotclone/access"
import { hotcloneRangeGuard } from "@/lib/hotclone/guard"
import { normalizeSourceConfig } from "@/lib/hotclone/range-config"
import { addDiscoveredSource, listDiscoveredSources } from "@/lib/hotclone/source-discovery"
import { getSourceInternal, insertSource, listSources } from "@/lib/hotclone/store"

const prevData = process.env.DATA_DIR
const dirs: string[] = []
const admin: HotcloneCaller = {
  actorUsername: "admin", ownerUsername: "admin", apiKey: "admin-key", isAdmin: true, impersonating: false, linuxUser: "admin",
}

const blueprint = (template: string) => `ludus:
  - vm_name: "{{ range_id }}-dc01"
    hostname: dc01
    template: ${template}
    vlan: 10
    ip_last_octet: 10
    ram_gb: 4
    cpus: 2
`

function range(rangeID: string, over: Record<string, unknown> = {}) {
  return {
    rangeID,
    name: rangeID,
    rangeNumber: 6,
    rangeState: "SUCCESS",
    lastDeployment: "2026-12-20T18:50:00Z",
    VMs: [
      { name: `${rangeID}-dc01`, poweredOn: false },
      { name: `${rangeID}-router-debian11-x64`, poweredOn: true },
    ],
    ...over,
  }
}
const workspace = (ludusRangeId: string | undefined, over: Record<string, unknown> = {}) => ({
  instanceId: `ws-${ludusRangeId ?? "none"}`, lab: "GOAD-Light", extensions: [], ipRange: "10.6.10", ludusRangeId, status: "installed", ...over,
})

beforeEach(() => {
  resetDbForTests()
  const dir = mkdtempSync(path.join(os.tmpdir(), "lux-hotclone-found-"))
  dirs.push(dir)
  process.env.DATA_DIR = dir
  Object.assign(m, {
    ranges: [],
    users: [{ userID: "HOTCLONE", name: "hotclone" }, { userID: "BOB", name: "bob" }],
    holders: {},
    listError: null,
    goadConfigured: true,
    goad: { ok: true, instances: [] },
    blueprints: {},
    rangeConfig: "",
    status: "ready",
    readinessError: null,
    readyAtDuringCheck: undefined,
    instanceReads: 0,
    checked: {},
    dependentScans: [],
  })
})

afterAll(() => {
  resetDbForTests()
  if (prevData === undefined) delete process.env.DATA_DIR
  else process.env.DATA_DIR = prevData
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
})

describe("Hot Clone sources found on the Ludus server", () => {
  it("reads lab, extensions, and label back from the range and its GOAD workspace", async () => {
    m.ranges = [range("HCGLFSTL", { name: "Hot Clone source: GOAD-Light" }), range("HCBP7XLK", { name: "test" })]
    m.goad = { ok: true, instances: [workspace("HCGLFSTL", { extensions: ["ws01", "elk"] })] }
    expect((await listDiscoveredSources(admin)).sources).toEqual([
      {
        rangeId: "HCGLFSTL", label: "GOAD-Light", kind: "goad", goadLab: "GOAD-Light", goadExtensions: ["elk", "ws01"],
        goadInstanceId: "ws-HCGLFSTL", vmCount: 1, runningVmCount: 0, reason: null,
      },
      {
        rangeId: "HCBP7XLK", label: "test", kind: "blueprint", goadLab: null, goadExtensions: [],
        goadInstanceId: null, vmCount: 1, runningVmCount: 0, reason: null,
      },
    ])
  })

  it("counts running guests by powerState and rejects a router-only range by vmName", async () => {
    m.ranges = [
      range("HCBP0001", { VMs: undefined, vms: [
        { vmName: "HCBP0001-dc01", powerState: "running" },
        { vmName: "HCBP0001-router-debian11-x64", powerState: "running" },
      ] }),
      range("HCBP0002", { VMs: [{ vmName: "HCBP0002-router-debian11-x64", poweredOn: true }] }),
    ]
    const { sources } = await listDiscoveredSources(admin)
    expect(sources.find((s) => s.rangeId === "HCBP0001")).toMatchObject({ vmCount: 1, runningVmCount: 1, reason: null })
    expect(sources.find((s) => s.rangeId === "HCBP0002")).toMatchObject({
      vmCount: 0, runningVmCount: 0, reason: "The range has no deployed VMs.",
    })
  })

  it("lists only source-shaped ranges of the hotclone user that have no row here", async () => {
    insertSource({ kind: "blueprint", matchKey: "range:HCBP0001", label: "known", rangeId: "HCBP0001", ownerUsername: "hotclone" })
    m.ranges = [
      range("HCBP0001"),
      range("HCBP0002"),
      range("HCBP0003"),
      range("LAB1"),
      range("HCBP0004"),
    ]
    m.holders = { HCBP0002: ["BOB"], HCBP0003: [] }
    expect((await listDiscoveredSources(admin)).sources.map((s) => s.rangeId)).toEqual(["HCBP0004"])
    m.users = [{ userID: "BOB", name: "bob" }]
    expect((await listDiscoveredSources(admin)).sources).toEqual([])
  })

  it("explains what cannot be added, and refuses to add it", async () => {
    m.ranges = [
      range("HCBP0001", { rangeState: "DEPLOYING" }),
      range("HCBP0002", { VMs: [] }),
      range("HCGL0003"),
    ]
    // Same address block, other range: a range number is reused, so it is not a link.
    m.goad = { ok: true, instances: [workspace(undefined)] }
    const reasons = async () => Object.fromEntries((await listDiscoveredSources(admin)).sources.map((s) => [s.rangeId, s.reason]))
    expect(await reasons()).toEqual({
      HCBP0001: expect.stringContaining("DEPLOYING"),
      HCBP0002: expect.stringContaining("no deployed VMs"),
      HCGL0003: expect.stringContaining("No GOAD workspace under /opt/GOAD/workspace"),
    })
    for (const id of ["HCBP0001", "HCBP0002", "HCGL0003"]) {
      await expect(addDiscoveredSource(admin, id)).rejects.toMatchObject({ code: "source_not_ready" })
    }
    m.goad = { ok: false, error: "ssh root@10.0.0.1 failed" }
    expect((await reasons()).HCGL0003).toBe("LUX could not read the GOAD workspaces on the Ludus host.")
    expect(listSources()).toEqual([])
  })

  it("adds a GOAD source unpublished, linked, protected, and with no claim to have built it", async () => {
    m.ranges = [range("HCGLFSTL", { name: "Hot Clone source: GOAD-Light" })]
    m.goad = { ok: true, instances: [workspace("HCGLFSTL")] }
    m.status = "stopped"
    expect(hotcloneRangeGuard("HCGLFSTL", "delete_range").allowed).toBe(true)
    const source = await addDiscoveredSource(admin, " HCGLFSTL ")
    expect(source).toMatchObject({
      kind: "goad", goadLab: "GOAD-Light", matchKey: "goad:GOAD-Light|", goadInstanceId: "ws-HCGLFSTL",
      label: "GOAD-Light", rangeNumber: 6, status: "stopped", published: false, createdByLux: false,
    })
    expect(getInstanceIdForRange("HCGLFSTL")).toBe("ws-HCGLFSTL")
    expect(hotcloneRangeGuard("HCGLFSTL", "delete_range")).toMatchObject({ allowed: false, code: "source_protected" })
    // Set before the check: an unready source would have its disks converted and its clones ignored.
    expect(m.readyAtDuringCheck).toBe(Date.parse("2026-12-20T18:50:00Z"))
    expect(m.dependentScans).toEqual([source.id])
    expect(m.instanceReads).toBe(1)
    expect(getSourceInternal(source.id)?.imported).toBe(true)
    expect((await listDiscoveredSources(admin)).sources).toEqual([])
    await expect(addDiscoveredSource(admin, "HCGLFSTL")).rejects.toMatchObject({ code: "target_exists" })
  })

  it("links a blueprint only when exactly one gives this config", async () => {
    m.ranges = [range("HCBP7XLK")]
    m.rangeConfig = normalizeSourceConfig(blueprint("win2022"), "HCBP7XLK").yaml
    const add = async (blueprints: Record<string, string | null>) => {
      resetDbForTests()
      const dir = mkdtempSync(path.join(os.tmpdir(), "lux-hotclone-found-"))
      dirs.push(dir)
      process.env.DATA_DIR = dir
      m.blueprints = blueprints
      return addDiscoveredSource(admin, "HCBP7XLK")
    }
    expect(await add({ ad: blueprint("win2022"), other: blueprint("win2019") })).toMatchObject({
      blueprintId: "ad", matchKey: "blueprint:ad", contentHash: expect.any(String),
    })
    const unlinked = { blueprintId: null, matchKey: "range:HCBP7XLK", contentHash: null }
    expect(await add({ other: blueprint("win2019") })).toMatchObject(unlinked)
    expect(await add({ ad: blueprint("win2022"), copy: blueprint("win2022") })).toMatchObject(unlinked)
    expect(await add({ ad: blueprint("win2022"), hidden: null })).toMatchObject(unlinked)
  })

  it("does not add a range someone else also holds, or whose holders cannot be read", async () => {
    m.ranges = [range("HCBP0001"), range("HCBP0002")]
    m.holders = { HCBP0001: ["hotclone", "BOB"], HCBP0002: null }
    const { sources } = await listDiscoveredSources(admin)
    expect(sources.map((s) => s.reason)).toEqual([expect.stringContaining("also assigned to BOB"), expect.stringContaining("could not read who")])
    await expect(addDiscoveredSource(admin, "HCBP0001")).rejects.toMatchObject({ code: "source_not_ready" })
  })

  it("does not add a GOAD range that is unfinished or named by two workspaces", async () => {
    m.ranges = [range("HCGLFSTL")]
    const reason = async () => (await listDiscoveredSources(admin)).sources[0]!.reason
    for (const status of ["CREATED", "ready for provisioning"]) {
      m.goad = { ok: true, instances: [workspace("HCGLFSTL", { status })] }
      expect(await reason()).toContain(status)
    }
    m.goad = { ok: true, instances: [workspace("HCGLFSTL", { instanceId: "b" }), workspace("HCGLFSTL", { instanceId: "a" })] }
    expect(await reason()).toContain("a, b")
    await expect(addDiscoveredSource(admin, "HCGLFSTL")).rejects.toMatchObject({ code: "source_not_ready" })
  })

  it("adds a range whose ID was typed by hand only when something proves what built it", async () => {
    m.ranges = [range("HCABC123")]
    const reason = async () => (await listDiscoveredSources(admin)).sources[0]!.reason
    m.goad = { ok: false, error: "ssh failed" }
    expect(await reason()).toContain("cannot tell whether GOAD built")
    await expect(addDiscoveredSource(admin, "HCABC123")).rejects.toMatchObject({ code: "source_not_ready" })

    m.goad = { ok: true, instances: [] }
    await expect(addDiscoveredSource(admin, "HCABC123")).rejects.toThrow(/cannot tell what built/)
    expect(listSources()).toEqual([])
    m.goad = { ok: true, instances: [workspace("HCABC123", { status: "CREATED" })] }
    expect(await reason()).toContain("CREATED")

    m.goad = { ok: true, instances: [] }
    m.rangeConfig = normalizeSourceConfig(blueprint("win2022"), "HCABC123").yaml
    m.blueprints = { ad: blueprint("win2022") }
    expect(await addDiscoveredSource(admin, "HCABC123")).toMatchObject({ kind: "blueprint", blueprintId: "ad" })
  })

  it("reports a failed Ludus list instead of an empty one", async () => {
    m.listError = "admin only"
    await expect(listDiscoveredSources(admin)).rejects.toMatchObject({ code: "ludus_error", message: expect.stringContaining("admin only") })
  })

  it("leaves no row behind when the range disappears or its config changes during the check", async () => {
    m.ranges = [range("HCBP7XLK")]
    m.checked = { facts: null, status: "error", statusDetail: "The Ludus range no longer exists." }
    await expect(addDiscoveredSource(admin, "HCBP7XLK")).rejects.toMatchObject({ code: "source_not_found" })
    m.rangeConfig = normalizeSourceConfig(blueprint("win2022"), "HCBP7XLK").yaml
    m.blueprints = { ad: blueprint("win2022") }
    m.checked = { configYaml: normalizeSourceConfig(blueprint("win2019"), "HCBP7XLK").yaml }
    await expect(addDiscoveredSource(admin, "HCBP7XLK")).rejects.toThrow(/changed while/)
    expect(listSources()).toEqual([])
  })

  it("leaves no row behind when the check cannot run", async () => {
    m.ranges = [range("HCBP7XLK")]
    m.readinessError = new Error("host down")
    await expect(addDiscoveredSource(admin, "HCBP7XLK")).rejects.toThrow("host down")
    expect(listSources()).toEqual([])
  })

  it("rejects a range ID that is not a source, or that Ludus does not list for hotclone", async () => {
    for (const bad of [undefined, 7, "", "LAB1", "hcbp7xlk"]) {
      await expect(addDiscoveredSource(admin, bad)).rejects.toMatchObject({ code: "bad_request" })
    }
    m.ranges = [range("HCBP7XLK")]
    m.holders = { HCBP7XLK: ["BOB"] }
    await expect(addDiscoveredSource(admin, "HCBP7XLK")).rejects.toMatchObject({ code: "source_not_found" })
  })
})
