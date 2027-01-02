import { describe, expect, it, vi } from "vitest"
import { createLudusStorageLookup } from "@/lib/proxmox/host-resources-cache"
import { formatByteSize, ludusStorageProbeVmids, mostCommon, vmDiskStorages } from "@/lib/proxmox/ludus-storage"

describe("ludusStorageProbeVmids", () => {
  it("reads Ludus templates before range VMs and ignores guests outside a pool", () => {
    const raw = JSON.stringify([
      { type: "qemu", vmid: 50 },
      { type: "qemu", vmid: 100, pool: "EX1", template: 0 },
      { type: "qemu", vmid: 900, pool: "SHARED", template: 1 },
      { type: "storage", storage: "local-lvm" },
    ])
    expect(ludusStorageProbeVmids(raw)).toEqual([900, 100])
  })
})

describe("vmDiskStorages", () => {
  it("names disk storages and skips CD-ROMs and network devices", () => {
    const config = [
      "boot: order=scsi0;ide2",
      "efidisk0: local-lvm:base-900-disk-0,efitype=4m",
      "ide2: iso-store:iso/virtio.iso,media=cdrom,size=1G",
      "net0: virtio=AA:BB:CC:DD:EE:FF,bridge=vmbr1000",
      "scsi0: local-lvm:base-900-disk-1,size=250G",
    ].join("\n")
    expect(vmDiskStorages(config)).toEqual(["local-lvm", "local-lvm"])
    expect(mostCommon(["ceph", "local-lvm", "local-lvm"])).toBe("local-lvm")
    expect(mostCommon([])).toBeNull()
  })
})

describe("formatByteSize", () => {
  it("picks the unit that keeps the number short", () => {
    expect(formatByteSize(549_541_776_038)).toBe("512 GiB")
    expect(formatByteSize(1_836_090_130_432)).toBe("1.67 TiB")
    expect(formatByteSize(40_000_907_378_688)).toBe("36.4 TiB")
    expect(formatByteSize(0)).toBe("0 B")
  })
})

describe("createLudusStorageLookup", () => {
  const raw = JSON.stringify([
    { type: "qemu", vmid: 900, pool: "SHARED", template: 1 },
    { type: "qemu", vmid: 901, pool: "SHARED", template: 1 },
  ])

  it("skips a VM it cannot read, remembers the answer, and asks again later", async () => {
    let now = 0
    const lookup = createLudusStorageLookup(() => now)
    const read = vi.fn(async (vmid: number) => {
      if (vmid === 900) throw new Error("no such VM on this node")
      return "scsi0: local-lvm:base-901-disk-0,size=50G"
    })
    expect(await lookup(raw, read)).toBe("local-lvm")
    expect(await lookup(raw, read)).toBe("local-lvm")
    expect(read).toHaveBeenCalledTimes(2)
    now = 11 * 60_000
    await lookup(raw, read)
    expect(read).toHaveBeenCalledTimes(4)
  })
})
