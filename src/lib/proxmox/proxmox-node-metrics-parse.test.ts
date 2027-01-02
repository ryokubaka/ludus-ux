import { describe, expect, it } from "vitest"
import {
  consolidateNodeResources,
  fractionToPct,
  parseClusterResourceNodes,
  parseClusterResourceSummary,
  parseNodeStatusLoad,
} from "@/lib/proxmox/proxmox-node-metrics-parse"

describe("fractionToPct", () => {
  it("converts 0–1 fraction to percent", () => {
    expect(fractionToPct(0.052)).toBe(5.2)
    expect(fractionToPct(0)).toBe(0)
  })

  it("accepts percent-style values over 1", () => {
    expect(fractionToPct(42.5)).toBe(42.5)
  })
})

describe("parseClusterResourceNodes", () => {
  it("reads node cpu and mem from cluster resources", () => {
    const raw = JSON.stringify([
      { type: "node", node: "pve1", cpu: 0.15, mem: 8e9, maxmem: 32e9 },
      { type: "qemu", node: "pve1", cpu: 0.5, vmid: 100 },
    ])
    const map = parseClusterResourceNodes(raw)
    expect(map.get("pve1")).toEqual({
      cpuPct: 15,
      memPct: 25,
      memBytes: 8e9,
      maxMemBytes: 32e9,
      maxCpu: null,
      diskBytes: null,
      maxDiskBytes: null,
      diskPct: null,
    })
  })

  it("reads node disk totals when present", () => {
    const raw = JSON.stringify([
      { type: "node", node: "pve1", cpu: 0.1, mem: 8e9, maxmem: 32e9, disk: 20e9, maxdisk: 100e9 },
    ])
    expect(parseClusterResourceNodes(raw).get("pve1")).toMatchObject({
      diskBytes: 20e9,
      maxDiskBytes: 100e9,
      diskPct: 20,
    })
  })
})

describe("consolidateNodeResources", () => {
  it("weights CPU by core count and sums memory", () => {
    const total = consolidateNodeResources([
      { cpuPct: 50, memPct: 50, memBytes: 16e9, maxMemBytes: 32e9, maxCpu: 4 },
      { cpuPct: 10, memPct: 25, memBytes: 32e9, maxMemBytes: 128e9, maxCpu: 16 },
    ])
    expect(total.nodeCount).toBe(2)
    expect(total.cpuPct).toBe(18)
    expect(total.memBytes).toBe(48e9)
    expect(total.maxMemBytes).toBe(160e9)
    expect(total.memPct).toBe(30)
    expect(total.totalCpus).toBe(20)
    expect(total.availableMemBytes).toBe(112e9)
  })

  it("sums node disk totals when every sample reports them", () => {
    const total = consolidateNodeResources([
      {
        cpuPct: 10,
        memPct: 10,
        memBytes: 8e9,
        maxMemBytes: 32e9,
        maxCpu: 4,
        diskBytes: 10e9,
        maxDiskBytes: 50e9,
        diskPct: 20,
      },
      {
        cpuPct: 10,
        memPct: 10,
        memBytes: 8e9,
        maxMemBytes: 32e9,
        maxCpu: 4,
        diskBytes: 30e9,
        maxDiskBytes: 50e9,
        diskPct: 60,
      },
    ])
    expect(total.diskBytes).toBe(40e9)
    expect(total.maxDiskBytes).toBe(100e9)
    expect(total.diskPct).toBe(40)
  })
})

describe("parseClusterResourceSummary", () => {
  it("counts qemu guests, skips templates, and prefers VM-image storage", () => {
    const raw = JSON.stringify([
      { type: "node", node: "pve1", disk: 10e9, maxdisk: 50e9 },
      { type: "qemu", vmid: 100, status: "running", maxmem: 4e9, maxcpu: 2, template: 0 },
      { type: "qemu", vmid: 101, status: "stopped", maxmem: 8e9, maxcpu: 4 },
      { type: "qemu", vmid: 900, status: "stopped", maxmem: 2e9, maxcpu: 1, template: 1 },
      {
        type: "storage",
        storage: "local-lvm",
        node: "pve1",
        status: "available",
        content: "images,rootdir",
        disk: 80e9,
        maxdisk: 200e9,
      },
      {
        type: "storage",
        storage: "local",
        node: "pve1",
        status: "available",
        content: "iso,vztmpl",
        disk: 5e9,
        maxdisk: 20e9,
      },
    ])
    expect(parseClusterResourceSummary(raw)).toEqual({
      runningVms: 1,
      totalVms: 2,
      allocatedMemBytes: 12e9,
      allocatedCpus: 6,
      diskBytes: 80e9,
      maxDiskBytes: 200e9,
      diskPct: 40,
      storages: ["local-lvm"],
    })
  })

  it("counts only the Ludus storage when a larger share also accepts VM images", () => {
    const store = (storage: string, disk: number, maxdisk: number) => ({
      type: "storage", storage, node: "pve1", status: "available", content: "images", disk, maxdisk,
    })
    const raw = JSON.stringify([store("ludus-cifs", 17e12, 40e12), store("local-lvm", 0.5e12, 2e12)])
    expect(parseClusterResourceSummary(raw, "local-lvm")).toMatchObject({
      diskBytes: 0.5e12,
      maxDiskBytes: 2e12,
      diskPct: 25,
      storages: ["local-lvm"],
    })
    expect(parseClusterResourceSummary(raw, "gone").storages).toEqual(["local-lvm", "ludus-cifs"])
  })

  it("falls back to node disk totals when no VM-image storage is present", () => {
    const raw = JSON.stringify([{ type: "node", node: "pve1", disk: 10e9, maxdisk: 50e9 }])
    expect(parseClusterResourceSummary(raw)).toMatchObject({
      diskBytes: 10e9,
      maxDiskBytes: 50e9,
      diskPct: 20,
    })
  })
})

describe("parseNodeStatusLoad", () => {
  it("reads loadavg from node status", () => {
    const raw = JSON.stringify({ loadavg: ["1.25", "0.98", "0.50"] })
    expect(parseNodeStatusLoad(raw)).toBe(1.25)
  })
})
