import { describe, expect, it } from "vitest"
import type { RangeObject, VMObject } from "@/lib/core/types"
import {
  mergePartialRangePayloads,
  shouldRetryPartialRangeVms,
} from "@/lib/ludus/ludus-range-partial-retry"

function makeVM(overrides: Partial<VMObject> = {}): VMObject {
  return {
    ID: 1,
    proxmoxID: 100,
    rangeNumber: 9,
    name: "EX1-target01",
    poweredOn: true,
    ip: "10.9.10.10",
    ...overrides,
  }
}

describe("shouldRetryPartialRangeVms", () => {
  it("returns true when settled range reports fewer VMs than numberOfVMs", () => {
    const payload: RangeObject = {
      rangeID: "EX1",
      name: "EX1",
      rangeNumber: 9,
      rangeState: "SUCCESS",
      numberOfVMs: 4,
      VMs: [
        makeVM({ proxmoxID: 126, name: "EX1-target01", ip: "10.9.10.10" }),
        makeVM({ proxmoxID: 127, name: "EX1-analyst01", ip: "10.9.10.11" }),
      ],
    }
    expect(shouldRetryPartialRangeVms(payload)).toBe(true)
  })

  it("returns false when VMs length meets or exceeds numberOfVMs", () => {
    const payload: RangeObject = {
      rangeID: "EX1",
      name: "EX1",
      rangeNumber: 9,
      rangeState: "SUCCESS",
      numberOfVMs: 2,
      VMs: [
        makeVM({ proxmoxID: 126, name: "EX1-target01" }),
        makeVM({ proxmoxID: 125, name: "EX1-caldera", ip: "10.9.99.10" }),
      ],
    }
    expect(shouldRetryPartialRangeVms(payload)).toBe(false)
  })

  it("skips retry during DESTROYING, NEVER DEPLOYED, DEPLOYING, or ERROR states", () => {
    const base = {
      rangeID: "EX1",
      name: "EX1",
      rangeNumber: 9,
      numberOfVMs: 4,
      VMs: [],
    }
    expect(shouldRetryPartialRangeVms({ ...base, rangeState: "DESTROYING" })).toBe(false)
    expect(shouldRetryPartialRangeVms({ ...base, rangeState: "NEVER DEPLOYED" })).toBe(false)
    expect(shouldRetryPartialRangeVms({ ...base, rangeState: "DEPLOYING" })).toBe(false)
    expect(shouldRetryPartialRangeVms({ ...base, rangeState: "ERROR" })).toBe(false)
  })
})

describe("mergePartialRangePayloads", () => {
  it("recovers missing VLAN 99 VMs by union-merging two partial snapshots", () => {
    const first: RangeObject = {
      rangeID: "EX1",
      name: "EX1",
      rangeNumber: 9,
      rangeState: "SUCCESS",
      numberOfVMs: 4,
      VMs: [
        makeVM({ proxmoxID: 119, name: "EX1-router", ip: "10.9.10.254" }),
        makeVM({ proxmoxID: 126, name: "EX1-target01", ip: "10.9.10.10" }),
      ],
    }
    const retry: RangeObject = {
      rangeID: "EX1",
      name: "EX1",
      rangeNumber: 9,
      rangeState: "SUCCESS",
      numberOfVMs: 4,
      VMs: [
        makeVM({ proxmoxID: 125, name: "EX1-caldera", ip: "10.9.99.10" }),
        makeVM({ proxmoxID: 127, name: "EX1-analyst01", ip: "10.9.10.11" }),
      ],
    }
    const merged = mergePartialRangePayloads(first, retry) as RangeObject
    expect(merged.VMs?.map((v) => v.proxmoxID).sort((a, b) => a - b)).toEqual([119, 125, 126, 127])
  })

  it("uses retry VMs directly when retry returned the full inventory", () => {
    const first: RangeObject = {
      rangeID: "EX1",
      name: "EX1",
      rangeNumber: 9,
      rangeState: "SUCCESS",
      numberOfVMs: 2,
      VMs: [makeVM({ proxmoxID: 999, name: "stale-vm" })],
    }
    const retry: RangeObject = {
      rangeID: "EX1",
      name: "EX1",
      rangeNumber: 9,
      rangeState: "SUCCESS",
      numberOfVMs: 2,
      VMs: [
        makeVM({ proxmoxID: 125, name: "EX1-caldera", ip: "10.9.99.10" }),
        makeVM({ proxmoxID: 126, name: "EX1-target01", ip: "10.9.10.10" }),
      ],
    }
    const merged = mergePartialRangePayloads(first, retry) as RangeObject
    expect(merged.VMs?.map((v) => v.proxmoxID).sort((a, b) => a - b)).toEqual([125, 126])
  })
})
