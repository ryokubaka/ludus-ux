import { describe, expect, it } from "vitest"
import { estimateRangeConfigResources, evaluateHostCapacity } from "@/lib/proxmox/host-capacity"
import type { HostResourcesPayload } from "@/lib/proxmox/host-resources"

const GIB = 1024 ** 3

function payload(partial?: Partial<HostResourcesPayload>): HostResourcesPayload {
  return {
    capturedAt: 1_000_000,
    refreshing: false,
    nodes: [
      {
        name: "pve1",
        cpuPct: 20,
        memPct: 25,
        memBytes: 32 * GIB,
        maxMemBytes: 128 * GIB,
        maxCpu: 16,
        diskBytes: 40 * GIB,
        maxDiskBytes: 200 * GIB,
        diskPct: 20,
      },
    ],
    ...partial,
  }
}

describe("estimateRangeConfigResources", () => {
  it("sums VM RAM and CPUs and adds router overhead", () => {
    const yaml = `
ludus:
  - vm_name: a
    ram_gb: 4
    cpus: 2
  - vm_name: b
    ram_gb: 8
    cpus: 4
`
    expect(estimateRangeConfigResources(yaml)).toEqual({ ramGb: 12.5, cpus: 7, vmCount: 2 })
  })

  it("returns zeros without router overhead when the config has no VMs", () => {
    expect(estimateRangeConfigResources("ludus: []\n")).toEqual({ ramGb: 0, cpus: 0, vmCount: 0 })
  })

  it("returns null for unreadable YAML", () => {
    expect(estimateRangeConfigResources(":")).toBeNull()
    expect(estimateRangeConfigResources("network: {}\n")).toBeNull()
  })
})

describe("evaluateHostCapacity", () => {
  it("reports unknown when host metrics are missing", () => {
    const result = evaluateHostCapacity(null, { ramGb: 8 })
    expect(result.status).toBe("unknown")
    expect(result.requiredRamGb).toBe(8)
    expect(result.availableRamGb).toBeNull()
  })

  it("reports ok when remaining RAM stays comfortable", () => {
    const result = evaluateHostCapacity(payload(), { ramGb: 16, cpus: 4 })
    expect(result.status).toBe("ok")
    expect(result.availableRamGb).toBe(96)
    expect(result.totalRamGb).toBe(128)
    expect(result.remainingRamGb).toBe(80)
    expect(result.requiredCpus).toBe(4)
    expect(result.totalCpus).toBe(16)
  })

  it("applies the slot multiplier to required RAM and CPUs", () => {
    const result = evaluateHostCapacity(payload(), { ramGb: 16, cpus: 4, multiplier: 3 })
    expect(result.requiredRamGb).toBe(48)
    expect(result.requiredCpus).toBe(12)
    expect(result.remainingRamGb).toBe(48)
    expect(result.status).toBe("ok")
  })

  it("reports tight when remaining RAM is under 4 GiB", () => {
    const tight = payload({
      nodes: [
        {
          name: "pve1",
          cpuPct: 10,
          memPct: 90,
          memBytes: 118 * GIB,
          maxMemBytes: 128 * GIB,
          maxCpu: 16,
        },
      ],
    })
    const result = evaluateHostCapacity(tight, { ramGb: 7 })
    expect(result.availableRamGb).toBe(10)
    expect(result.remainingRamGb).toBe(3)
    expect(result.status).toBe("tight")
  })

  it("reports tight when remaining RAM is under 15% of host RAM", () => {
    const result = evaluateHostCapacity(payload(), { ramGb: 80 })
    expect(result.remainingRamGb).toBe(16)
    expect(result.status).toBe("tight")
  })

  it("reports insufficient when required RAM exceeds available RAM", () => {
    const result = evaluateHostCapacity(payload(), { ramGb: 100 })
    expect(result.status).toBe("insufficient")
  })

  it("reports insufficient when less than 1 GiB would remain", () => {
    const result = evaluateHostCapacity(payload(), { ramGb: 95.5 })
    expect(result.remainingRamGb).toBeCloseTo(0.5)
    expect(result.status).toBe("insufficient")
  })

  it("prefers summary disk totals when present", () => {
    const result = evaluateHostCapacity(
      payload({
        summary: {
          runningVms: 4,
          totalVms: 6,
          allocatedMemBytes: 40 * GIB,
          allocatedCpus: 12,
          diskBytes: 100 * GIB,
          maxDiskBytes: 400 * GIB,
          diskPct: 25,
        },
      }),
      { ramGb: 8 },
    )
    expect(result.freeDiskGb).toBe(300)
    expect(result.totalDiskGb).toBe(400)
  })
})
