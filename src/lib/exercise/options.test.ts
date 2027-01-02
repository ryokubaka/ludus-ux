import { beforeEach, describe, expect, it, vi } from "vitest"

const state = vi.hoisted(() => ({ ranges: [] as Array<Record<string, unknown>> }))

vi.mock("@/lib/admin/admin-data", () => ({
  getAdminData: async () => ({ ranges: state.ranges, users: [], ownership: {}, ts: 0 }),
  bustAdminCache: vi.fn(),
}))
vi.mock("@/lib/ludus/ludus-client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/ludus/ludus-client")>()),
  ludusRequest: async () => ({ status: 200, data: [] }),
}))
vi.mock("@/lib/hotclone/plugin-service", () => ({ getPluginStatus: async () => null }))
vi.mock("@/lib/hotclone/source-service", () => ({ getReadyCatalog: async () => null }))
vi.mock("@/lib/proxmox/host-resources-cache", () => ({ getHostResourcesPayload: async () => null }))

import { loadExerciseSetupOptions } from "@/lib/exercise/options"

function controlRange(rangeState: string, withCaldera = true) {
  return {
    rangeID: "CTRL1",
    name: "Exercise Control Zone",
    rangeNumber: 7,
    rangeState,
    VMs: withCaldera ? [{ name: "CTRL1-caldera", proxmoxID: 125, ip: "10.7.99.10" }] : [],
  }
}

function load() {
  return loadExerciseSetupOptions({ isAdmin: true, actorUsername: "admin", fallbackAdminApiKey: "ludus-test-key" })
}

beforeEach(() => {
  state.ranges = []
})

describe("loadExerciseSetupOptions Control Zone preflight", () => {
  it.each([
    ["ERROR", true],
    ["NEVER DEPLOYED", false],
    ["SUCCESS", false],
  ])("keeps the preflight closed for a %s zone (Caldera VM: %s)", async (rangeState, withCaldera) => {
    state.ranges = [controlRange(rangeState, withCaldera)]
    const options = await load()
    expect(options.controlZone.detectedRanges).toMatchObject([{ rangeId: "CTRL1", rangeState, ready: false }])
    expect(options.controlZone.recommendedRangeId).toBeNull()
    expect(options.controlZone.suggestedNewRangeId).toBe("CTRL2")
    expect(options.preflight.controlZoneReady).toBe(false)
  })

  it("opens the preflight for a deployed zone with a Caldera VM", async () => {
    state.ranges = [controlRange("SUCCESS")]
    const options = await load()
    expect(options.controlZone.detectedRanges).toMatchObject([
      { rangeId: "CTRL1", calderaVmProxmoxId: 125, calderaUrl: "http://10.7.99.10:8888", ready: true },
    ])
    expect(options.controlZone.recommendedRangeId).toBe("CTRL1")
    expect(options.preflight.controlZoneReady).toBe(true)
  })
})
