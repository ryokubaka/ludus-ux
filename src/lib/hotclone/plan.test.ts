import { describe, expect, it } from "vitest"
import {
  buildPlanDraft,
  containsRangeToken,
  generateCloneMac,
  mapNicToTarget,
  rangeBridgeKind,
  rewriteRangeToken,
  targetVmName,
} from "@/lib/hotclone/plan"
import type { HotcloneCloneMember, HotcloneHostFacts, HotcloneNic, HotcloneVmFacts } from "@/lib/hotclone/types"

const SRC = "HC1A2B3C"
const TGT = "LAB7"
const MAC_RE = /^BC:24:11(:[0-9A-F]{2}){3}$/

function nic(over: Partial<HotcloneNic> = {}): HotcloneNic {
  return { index: 0, model: "virtio", bridge: "vmbr1003", tag: 10, mac: "BC:24:11:00:00:01", extraOptions: [], ...over }
}

function vm(over: Partial<HotcloneVmFacts> = {}): HotcloneVmFacts {
  return {
    vmid: 111,
    name: `${SRC}-DC01`,
    status: "running",
    template: false,
    lock: null,
    ostype: "win10",
    agentEnabled: true,
    memoryMb: 4096,
    description: `{ "groups": ["${SRC}", "${SRC}_windows", ] }`,
    nics: [nic()],
    disks: [{ key: "virtio0", volume: "local:111/vm-111-disk-0.qcow2", storage: "local", format: "qcow2", cdrom: false, sizeBytes: 1, backingDepth: 1 }],
    snapshots: [],
    ...over,
  }
}

function facts(vms: HotcloneVmFacts[]): HotcloneHostFacts {
  return { node: "ludus", rangeId: SRC, pool: SRC, vms, storage: [], memAvailableMb: 64000, collectedAt: 1 }
}

function member(v: HotcloneVmFacts, over: Partial<HotcloneCloneMember> = {}): HotcloneCloneMember {
  return { sourceVmName: v.name, sourceVmid: v.vmid, os: "windows", vlan: 10, ipLastOctet: 11, hostname: "DC01", isDc: true, ...over }
}

describe("mapNicToTarget", () => {
  it("maps vmbr1003 to vmbr1007 and keeps the tag", () => {
    expect(mapNicToTarget(nic({ bridge: "vmbr1003", tag: 10 }), 3, 7)).toEqual({ model: "virtio", bridge: "vmbr1007", tag: 10, mac: "" })
  })

  it("maps the SDN vnet r3 to r7 and keeps the tag", () => {
    expect(mapNicToTarget(nic({ bridge: "r3", tag: 20, model: "e1000" }), 3, 7)).toEqual({ model: "e1000", bridge: "r7", tag: 20, mac: "" })
  })

  it("leaves tag out when the NIC has none", () => {
    const out = mapNicToTarget(nic({ tag: null }), 3, 7)
    expect(out).toEqual({ model: "virtio", bridge: "vmbr1007", mac: "" })
    expect("tag" in out).toBe(false)
  })

  it.each(["vmbr0", "vmbr1000", "vmbr1004", "r4", "r30", "vmbr10030"])("returns an error for the foreign bridge %s", (bridge) => {
    const out = mapNicToTarget(nic({ bridge }), 3, 7)
    expect(out).toHaveProperty("error")
    expect((out as { error: string }).error).toContain(bridge)
  })

  it("returns an error for a NIC model hotclone cannot set", () => {
    expect(mapNicToTarget(nic({ model: "ne2k_pci" }), 3, 7)).toHaveProperty("error")
  })

  it("returns an error for a bad range number or tag", () => {
    expect(mapNicToTarget(nic(), 0, 7)).toHaveProperty("error")
    expect(mapNicToTarget(nic(), 3, 1.5)).toHaveProperty("error")
    expect(mapNicToTarget(nic({ tag: 4095 }), 3, 7)).toHaveProperty("error")
  })
})

describe("rangeBridgeKind", () => {
  it("knows both bridge kinds and nothing else", () => {
    expect(rangeBridgeKind("vmbr1026", 26)).toBe("vmbr")
    expect(rangeBridgeKind("r26", 26)).toBe("sdn")
    expect(rangeBridgeKind("vmbr1027", 26)).toBeNull()
    expect(rangeBridgeKind("vmbr1026", 0)).toBeNull()
  })
})

describe("generateCloneMac", () => {
  it("returns unique upper-case BC:24:11 MACs and records them", () => {
    const used = new Set<string>()
    const macs = Array.from({ length: 500 }, () => generateCloneMac(used))
    for (const mac of macs) expect(mac).toMatch(MAC_RE)
    expect(new Set(macs).size).toBe(500)
    expect(used.size).toBe(500)
  })

  it("skips a MAC already in use, in either case", () => {
    const seq = [
      [0xab, 0xcd, 0xef],
      [0x12, 0x34, 0x56],
      [0x00, 0x0a, 0xff],
    ]
    let i = 0
    const random = () => Uint8Array.from(seq[i++]!)
    const used = new Set(["BC:24:11:AB:CD:EF", "bc:24:11:12:34:56"])
    expect(generateCloneMac(used, random)).toBe("BC:24:11:00:0A:FF")
    expect(used.has("BC:24:11:00:0A:FF")).toBe(true)
  })

  it("throws when every attempt collides", () => {
    const used = new Set(["BC:24:11:01:02:03"])
    expect(() => generateCloneMac(used, () => Uint8Array.from([1, 2, 3]))).toThrow(/unused MAC/)
  })
})

describe("rewriteRangeToken", () => {
  it("replaces the ID where no letter or digit touches it", () => {
    expect(rewriteRangeToken(`${SRC}-DC01`, SRC, TGT)).toBe("LAB7-DC01")
    expect(rewriteRangeToken(`{ "groups": ["${SRC}", "${SRC}_linux_endpoints", ] }`, SRC, TGT)).toBe(
      `{ "groups": ["LAB7", "LAB7_linux_endpoints", ] }`,
    )
    expect(rewriteRangeToken(`a ${SRC}.b/${SRC}`, SRC, TGT)).toBe("a LAB7.b/LAB7")
  })

  it("leaves XHC1A2B3C and HC1A2B3CX alone", () => {
    expect(rewriteRangeToken("XHC1A2B3C", SRC, TGT)).toBe("XHC1A2B3C")
    expect(rewriteRangeToken("HC1A2B3CX", SRC, TGT)).toBe("HC1A2B3CX")
    expect(rewriteRangeToken("hc1a2b3c-dc01", SRC, TGT)).toBe("hc1a2b3c-dc01")
  })

  it("treats a hyphenated range ID literally", () => {
    expect(rewriteRangeToken("alexa-GOAD-ZOG4WG-DC01", "alexa-GOAD-ZOG4WG", "bob-X")).toBe("bob-X-DC01")
    expect(rewriteRangeToken("a.b", "a.b", "c")).toBe("c")
    expect(rewriteRangeToken("axb", "a.b", "c")).toBe("axb")
  })

  it("returns the text for an empty source ID", () => {
    expect(rewriteRangeToken("abc", "", TGT)).toBe("abc")
  })
})

describe("targetVmName / containsRangeToken", () => {
  it("renames a VM that holds the ID", () => {
    expect(targetVmName(`${SRC}-GOAD-DC01`, SRC, TGT)).toBe("LAB7-GOAD-DC01")
    expect(containsRangeToken(`${SRC}-x`, SRC)).toBe(true)
  })

  it("returns null when the ID is missing or only part of a word", () => {
    expect(targetVmName("GOAD-DC01", SRC, TGT)).toBeNull()
    expect(targetVmName(`X${SRC}-DC01`, SRC, TGT)).toBeNull()
    expect(containsRangeToken("anything", "")).toBe(false)
  })
})

describe("buildPlanDraft", () => {
  const dc = vm()
  const ws = vm({
    vmid: 112,
    name: `${SRC}-WS01`,
    description: `{ "groups": ["${SRC}", "${SRC}_windows", ] }`,
    nics: [
      nic({ index: 1, bridge: "vmbr1003", tag: 20, mac: "BC:24:11:00:00:03" }),
      nic({ index: 0, bridge: "vmbr1003", tag: 10, mac: "BC:24:11:00:00:02", model: "e1000" }),
    ],
  })
  const router = vm({ vmid: 110, name: `${SRC}-router-debian11-x64`, nics: [nic({ bridge: "vmbr1000", tag: null })] })
  const f = facts([router, dc, ws])

  it("drafts one target per member with renamed names, descriptions, and fresh MACs", () => {
    const { draft, macsBySourceVmid } = buildPlanDraft({
      facts: f, members: [member(dc), member(ws, { hostname: "WS01", isDc: false })],
      sourceRangeId: SRC, targetRangeId: TGT, srcN: 3, tgtN: 7,
    })
    expect(draft.version).toBe(1)
    expect(draft.node).toBe("ludus")
    expect(draft.storage).toBe("local")
    expect(Object.keys(draft).sort()).toEqual(["node", "storage", "targets", "version"])
    expect(draft.targets.map((t) => t.source_vmid)).toEqual([111, 112])
    expect(draft.targets.map((t) => t.name)).toEqual(["LAB7-DC01", "LAB7-WS01"])
    expect(draft.targets[0]!.description).toBe(`{ "groups": ["LAB7", "LAB7_windows", ] }`)
    for (const t of draft.targets) expect(Object.keys(t).sort()).toEqual(["description", "name", "net", "source_vmid"])

    const wsNet = draft.targets[1]!.net
    expect(wsNet.map((n) => [n.model, n.bridge, n.tag])).toEqual([
      ["e1000", "vmbr1007", 10],
      ["virtio", "vmbr1007", 20],
    ])

    const allMacs = draft.targets.flatMap((t) => t.net.map((n) => n.mac))
    expect(allMacs).toHaveLength(3)
    expect(new Set(allMacs).size).toBe(3)
    for (const mac of allMacs) {
      expect(mac).toMatch(MAC_RE)
      expect(["BC:24:11:00:00:01", "BC:24:11:00:00:02", "BC:24:11:00:00:03"]).not.toContain(mac)
    }
    expect(macsBySourceVmid[111]).toEqual(draft.targets[0]!.net.map((n) => n.mac))
    expect(macsBySourceVmid[112]).toEqual(wsNet.map((n) => n.mac))
    expect(macsBySourceVmid[110]).toBeUndefined()
  })

  it("never includes the router unless the caller passes it", () => {
    const { draft } = buildPlanDraft({ facts: f, members: [member(dc)], sourceRangeId: SRC, targetRangeId: TGT, srcN: 3, tgtN: 7 })
    expect(draft.targets.map((t) => t.source_vmid)).toEqual([111])
  })

  it("throws on a foreign bridge, an unknown VMID, a duplicate, an empty set, or a name without the ID", () => {
    const base = { sourceRangeId: SRC, targetRangeId: TGT, srcN: 3, tgtN: 7 }
    const off = vm({ vmid: 120, name: `${SRC}-X`, nics: [nic({ bridge: "vmbr0" })] })
    expect(() => buildPlanDraft({ ...base, facts: facts([off]), members: [member(off)] })).toThrow(/vmbr0/)
    expect(() => buildPlanDraft({ ...base, facts: f, members: [member(vm({ vmid: 999 }))] })).toThrow(/999/)
    expect(() => buildPlanDraft({ ...base, facts: f, members: [member(dc), member(dc)] })).toThrow(/twice/)
    expect(() => buildPlanDraft({ ...base, facts: f, members: [] })).toThrow(/empty/)
    const noId = vm({ vmid: 121, name: "plain-vm" })
    expect(() => buildPlanDraft({ ...base, facts: facts([noId]), members: [member(noId)] })).toThrow(/range ID/)
    const noNic = vm({ vmid: 122, name: `${SRC}-nonic`, nics: [] })
    expect(() => buildPlanDraft({ ...base, facts: facts([noNic]), members: [member(noNic)] })).toThrow(/network device/)
  })

  it("uses the first non-cdrom disk's storage as the target storage", () => {
    const v = vm({
      disks: [
        { key: "ide2", volume: "iso:iso/x.iso", storage: "iso", format: "iso", cdrom: true, sizeBytes: null, backingDepth: 0 },
        { key: "scsi0", volume: "fast:111/a.qcow2", storage: "fast", format: "qcow2", cdrom: false, sizeBytes: 1, backingDepth: 0 },
      ],
    })
    const { draft } = buildPlanDraft({ facts: facts([v]), members: [member(v)], sourceRangeId: SRC, targetRangeId: TGT, srcN: 3, tgtN: 7 })
    expect(draft.storage).toBe("fast")
  })
})
