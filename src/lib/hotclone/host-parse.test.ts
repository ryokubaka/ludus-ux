import { describe, expect, it } from "vitest"
import {
  PLUGIN_PROBLEMS,
  contentTypes,
  parseCleanup,
  parseCloneOutput,
  parseCloneStart,
  parseCloneStatus,
  parseDependents,
  parseGuestAddresses,
  parseGuestExec,
  parseGuestReboot,
  parseHostFacts,
  parseKeyValues,
  parsePluginStatus,
  parseSourceGc,
  parseSourceHeal,
  parseTargetProbe,
  storageListNote,
} from "@/lib/hotclone/host-parse"

const CHECK_JSON = JSON.stringify({
  ok: true,
  node: "ludus",
  proxmox_version: "pve-manager/9.2.3/abc",
  qemu_version: "QEMU emulator version 11.0.0",
  instant_available: true,
  storage: [
    { name: "local", type: "dir", path: "/var/lib/vz", content: "images,iso", active: true, snapshot_capable: true, supported: true },
    { name: "local-lvm", type: "lvmthin", path: null, content: "images", active: true, snapshot_capable: true, supported: false },
  ],
  warnings: ["storage local-lvm is lvmthin; v0.1.0 supports directory storage"],
})

function statusText(over: Record<string, string> = {}): string {
  const kv: Record<string, string> = {
    installed: "yes",
    version: "0.1.0",
    cli: "ok",
    helper: "ok",
    module: "ok",
    registered: "yes",
    module_loads: "yes",
    api: "ok",
    needs_repair: "no",
    source_repo: "https://github.com/ryokubaka/pve-hotclone",
    source_tag: "v0.1.0",
    source_commit: "d95a99500741e2bdf47cffe7cfcecfccfe1472b3",
    busy: "no",
    lux_host_version: "19",
    node: "ludus",
    check_json: CHECK_JSON,
    ...over,
  }
  return Object.entries(kv).map(([k, v]) => `${k}=${v}`).join("\n") + "\n"
}

const FACTS = {
  node: "ludus",
  rangeId: "HC1A2B3C",
  pool: "HC1A2B3C",
  vms: [
    {
      vmid: 212,
      name: "HC1A2B3C-elk",
      status: "running",
      template: false,
      lock: null,
      ostype: "l26",
      agentEnabled: true,
      memoryMb: 4096,
      description: '{ "groups": ["HC1A2B3C", "HC1A2B3C_linux_endpoints", ] }',
      nics: [{ index: 0, model: "virtio", bridge: "vmbr1026", tag: 10, mac: "BC:24:11:8B:D2:A4", extraOptions: ["firewall"] }],
      disks: [
        { key: "scsi0", volume: "local:212/vm-212-disk-0.qcow2", storage: "local", format: "qcow2", cdrom: false, sizeBytes: 34359738368, backingDepth: 3 },
        { key: "ide2", volume: null, storage: null, format: "unknown", cdrom: true, sizeBytes: null, backingDepth: 0 },
      ],
      snapshots: [],
    },
  ],
  storage: [{ name: "local", type: "dir", path: "/var/lib/vz", active: true, snapshotCapable: true, supported: true }],
  memAvailableMb: 51234,
  collectedAt: 1796239273000,
}

describe("parseKeyValues", () => {
  it("splits at the first = and keeps the rest", () => {
    expect(parseKeyValues("a=1\nb=x=y\nnoise\nc=\n")).toEqual({ a: "1", b: "x=y", c: "" })
  })
})

describe("parsePluginStatus", () => {
  it("reads a ready host", () => {
    const status = parsePluginStatus(statusText(), 42)
    expect(status).toMatchObject({
      installed: true,
      version: "0.1.0",
      parts: { cli: true, helper: true, module: true, registered: true, moduleLoads: true, api: true },
      needsRepair: false,
      busy: false,
      source: { tag: "v0.1.0", commit: "d95a99500741e2bdf47cffe7cfcecfccfe1472b3" },
      luxHostVersion: 19,
      ready: true,
      problem: null,
      checkedAt: 42,
    })
    expect(status.host).toMatchObject({ ok: true, node: "ludus", qemuVersion: "QEMU emulator version 11.0.0", instantAvailable: true })
    expect(status.host?.storage[0]).toEqual({
      name: "local", type: "dir", path: "/var/lib/vz", active: true, snapshotCapable: true, supported: true,
      content: ["images", "iso"],
    })
  })

  it("names a stock Proxmox layout instead of saying directory storage is missing", () => {
    const check = JSON.stringify({
      ok: true,
      node: "ludus",
      proxmox_version: "pve-manager/9.2.26/41a0e2e09b9e6f9d",
      qemu_version: "QEMU emulator version 11.1.3 (pve-qemu-kvm_11.1.3-1)",
      instant_available: true,
      storage: [
        { name: "local", type: "dir", path: "/var/lib/vz", content: "iso,vztmpl,backup", active: true, snapshot_capable: false, supported: false },
        { name: "vm-storage", type: "lvm", path: null, content: "images", active: true, snapshot_capable: false, supported: false },
        { name: "local-lvm", type: "lvmthin", path: null, content: "images,rootdir", active: true, snapshot_capable: true, supported: false },
        { name: "iso-store", type: "dir", path: "/mnt/iso", content: "iso", active: true, snapshot_capable: false, supported: false },
        { name: "ludus", type: "cifs", path: "/mnt/pve/ludus", content: "iso,vztmpl", active: true, snapshot_capable: false, supported: false },
      ],
      warnings: [
        "storage local is dir; v0.1.0 supports directory storage",
        "storage vm-storage is lvm; v0.1.0 supports directory storage",
        "storage local-lvm is lvmthin; v0.1.0 supports directory storage",
        "storage iso-store is dir; v0.1.0 supports directory storage",
        "storage ludus is cifs; v0.1.0 supports directory storage",
      ],
    })
    const status = parsePluginStatus(statusText({ check_json: check }))
    expect(status.ready).toBe(false)
    expect(status.problem).toBe(
      "pve-hotclone 0.1.0 clones qcow2 only on directory storage whose content includes VM disk images. local and iso-store are directory storage with no disk images. Disk images on this host are on vm-storage (lvm) and local-lvm (lvm-thin), which 0.1.0 cannot clone.",
    )
    expect(status.host?.storage.map((s) => [s.name, s.content, storageListNote(s)])).toEqual([
      ["local", ["iso", "vztmpl", "backup"], "dir, no disk images"],
      ["vm-storage", ["images"], "lvm, disk images"],
      ["local-lvm", ["images", "rootdir"], "lvm-thin, disk images"],
      ["iso-store", ["iso"], "dir, no disk images"],
      ["ludus", ["iso", "vztmpl"], "cifs"],
    ])
    expect(contentTypes([" images ", "iso"])).toEqual(["images", "iso"])
    expect(contentTypes({ images: 1, rootdir: 1, iso: 0 })).toEqual(["images", "rootdir"])
  })

  it("keeps the short sentence when the check omits content, and trims a spaced images token", () => {
    const omitted = parsePluginStatus(statusText({
      check_json: JSON.stringify({
        ok: true, node: "ludus", proxmox_version: "pve-manager/9.2.26", qemu_version: "QEMU emulator version 11.1.3",
        instant_available: true,
        storage: [{ name: "local", type: "dir", active: true, supported: false }],
        warnings: [],
      }),
    }))
    expect(omitted.problem).toBe(PLUGIN_PROBLEMS.noStorage)
    expect(omitted.host?.storage[0].content).toBeUndefined()

    const spaced = parsePluginStatus(statusText({
      check_json: JSON.stringify({
        ok: true, node: "ludus", proxmox_version: "pve-manager/9.2.26", qemu_version: "QEMU emulator version 11.1.3",
        instant_available: true,
        storage: [{ name: "local", type: "dir", content: "iso, images", active: true, supported: false }],
        warnings: [],
      }),
    }))
    expect(spaced.problem).toBe("local allows VM disk images, but pve-hotclone 0.1.0 did not accept that directory storage.")

    const current = parsePluginStatus(statusText({
      version: "0.2.0",
      check_json: JSON.stringify({
        ok: true, node: "ludus", proxmox_version: "pve-manager/9.2.26", qemu_version: "QEMU emulator version 11.1.3",
        instant_available: true,
        storage: [
          { name: "local", type: "dir", content: "iso,vztmpl,backup", active: true, supported: false, reason: "content does not include VM disk images" },
          { name: "local-lvm", type: "lvmthin", content: "images,rootdir", active: true, supported: true, reason: null },
          { name: "vm-storage", type: "lvm", content: "images", active: true, supported: true, reason: null },
          { name: "ludus", type: "cifs", content: "images", active: true, supported: true, reason: null },
        ],
        warnings: [],
      }),
    }))
    expect(current.ready).toBe(true)
    expect(current.problem).toBeNull()
    expect(current.host?.storage.find((row) => row.name === "local")?.reason).toBe("content does not include VM disk images")
    expect(spaced.host?.storage[0].content).toEqual(["iso", "images"])
  })

  it("reads a host without the plugin and a skipped API probe", () => {
    const status = parsePluginStatus(statusText({ installed: "no", cli: "missing", api: "skipped", version: "", check_json: "" }))
    expect(status.installed).toBe(false)
    expect(status.parts.api).toBeNull()
    expect(status.version).toBeNull()
    expect(status.host).toBeNull()
    expect(status.ready).toBe(false)
    expect(status.problem).toBe(PLUGIN_PROBLEMS.notInstalled)
  })

  it("keeps a broken check_json out of host", () => {
    expect(parsePluginStatus(statusText({ check_json: "{oops" })).host).toBeNull()
  })

  it("throws without installed=", () => {
    expect(() => parsePluginStatus("lux-host: operation not allowed\n")).toThrow(/installed/)
  })
})

describe("parseHostFacts", () => {
  it("reads a real-shaped facts document with a decoded description", () => {
    const facts = parseHostFacts(JSON.stringify(FACTS))
    expect(facts).toEqual(FACTS)
    expect(facts.vms[0].description).toContain('"groups": [')
  })

  it("throws on a shape error", () => {
    expect(() => parseHostFacts("not json")).toThrow(/not JSON/)
    expect(() => parseHostFacts(JSON.stringify({ ...FACTS, vms: "x" }))).toThrow(/vms/)
    const badStatus = { ...FACTS, vms: [{ ...FACTS.vms[0], status: "migrating" }] }
    expect(() => parseHostFacts(JSON.stringify(badStatus))).toThrow(/status/)
    const badDisk = { ...FACTS, vms: [{ ...FACTS.vms[0], disks: [{ ...FACTS.vms[0].disks[0], format: "vmdk" }] }] }
    expect(() => parseHostFacts(JSON.stringify(badDisk))).toThrow(/format/)
    const { memAvailableMb: _omit, ...noMem } = FACTS
    expect(() => parseHostFacts(JSON.stringify(noMem))).toThrow(/memAvailableMb/)
  })
})

describe("parseTargetProbe", () => {
  it("reads pool, bridges, and memory", () => {
    const probe = parseTargetProbe(
      "pool=yes\npool_vms=LAB7-router-debian13-x64:214,LAB7-elk:800000\nbridge_vmbr=yes\nbridge_sdn=no\nmem_available_mb=51234\nnode=ludus\n",
    )
    expect(probe).toEqual({
      poolExists: true,
      poolVms: [{ name: "LAB7-router-debian13-x64", vmid: 214 }, { name: "LAB7-elk", vmid: 800000 }],
      bridgeVmbr: true,
      bridgeSdn: false,
      memAvailableMb: 51234,
      node: "ludus",
    })
    expect(parseTargetProbe("pool=no\npool_vms=\nbridge_vmbr=no\nbridge_sdn=no\nmem_available_mb=1\nnode=ludus\n").poolVms).toEqual([])
  })

  it("throws on a malformed probe", () => {
    expect(() => parseTargetProbe("bridge_vmbr=yes\n")).toThrow(/pool/)
    expect(() => parseTargetProbe("pool=yes\npool_vms=elk\n")).toThrow(/pool_vms/)
  })
})

describe("clone job parsers", () => {
  it("parseCloneStart reads the VMIDs in draft order", () => {
    expect(parseCloneStart("started\nvmids=800001,800000\n")).toEqual({ vmids: [800001, 800000] })
    expect(() => parseCloneStart("vmids=800001\n")).toThrow(/started/)
    expect(() => parseCloneStart("started\nvmids=\n")).toThrow(/vmids/)
    expect(() => parseCloneStart("started\nvmids=80000x\n")).toThrow(/vmids/)
  })

  it("parseCloneStatus keeps the chunk verbatim, including a --- line inside it", () => {
    const status = parseCloneStatus("state=running\nrc=-\nbytes=120\n---\n  freeze 2 VMs\n---\n  212 -> 800000 pause=8ms\n")
    expect(status).toEqual({ state: "running", rc: null, bytes: 120, chunk: "  freeze 2 VMs\n---\n  212 -> 800000 pause=8ms\n" })
    expect(parseCloneStatus("startup=tracked\nstate=done\nrc=137\nbytes=0\n---\n")).toEqual({ state: "done", rc: 137, bytes: 0, chunk: "" })
    expect(parseCloneStatus("startup=tracked\nstate=missing\nrc=-\nbytes=0\n---\n").state).toBe("missing")
    expect(parseCloneStatus("startup=tracked\nstate=unknown\nrc=-\nbytes=0\n---\n").state).toBe("starting")
    expect(parseCloneStatus("startup=tracked\nstate=starting\nrc=-\nbytes=0\n---\n").state).toBe("starting")
  })

  it("parseCloneStatus takes an older helper's missing or killed job as possibly starting", () => {
    expect(parseCloneStatus("state=missing\nrc=-\nbytes=0\n---\n").state).toBe("starting")
    expect(parseCloneStatus("state=done\nrc=137\nbytes=0\n---\n").state).toBe("starting")
    expect(parseCloneStatus("state=done\nrc=0\nbytes=0\n---\n").state).toBe("done")
  })

  it("parseCloneStatus throws on a malformed status", () => {
    expect(() => parseCloneStatus("state=running\nrc=-\nbytes=1\n")).toThrow(/---/)
    expect(() => parseCloneStatus("state=paused\nrc=-\nbytes=1\n---\n")).toThrow(/state/)
    expect(() => parseCloneStatus("state=done\nrc=0\n---\n")).toThrow(/bytes/)
  })

  it("parseCloneOutput finds the result array after progress lines", () => {
    const text = [
      "waiting for the host clone lock",
      "migration listens on unix:/run/qemu-server/800000.migrate",
      "VM 800000 is listening on unix:/run/qemu-server/800000.migrate",
      "  freeze 1 VMs",
      "  212 -> 800000 pause=8 ms",
      "[",
      "  {",
      '    "target_vmid": 800000,',
      '    "source_vmid": 212,',
      '    "name": "LAB7-elk",',
      '    "ok": true,',
      '    "elapsed_ms": 5712,',
      '    "error": null,',
      '    "timings": { "pause_ms": 8, "freeze_ms": 3, "migrate_ms": 2900, "ready_ms": 5700, "copy_ms": 0 }',
      "  }",
      "]",
      "",
    ].join("\n")
    const out = parseCloneOutput(text)
    expect(out.progress).toHaveLength(5)
    expect(out.progress[4]).toBe("  212 -> 800000 pause=8 ms")
    expect(out.results).toEqual([
      {
        target_vmid: 800000,
        source_vmid: 212,
        name: "LAB7-elk",
        ok: true,
        elapsed_ms: 5712,
        error: null,
        timings: { pause_ms: 8, freeze_ms: 3, migrate_ms: 2900, ready_ms: 5700, copy_ms: 0 },
      },
    ])
  })

  it("parseCloneOutput returns null results while the array is missing or incomplete", () => {
    expect(parseCloneOutput("  freeze 1 VMs\n")).toEqual({ results: null, progress: ["  freeze 1 VMs"] })
    expect(parseCloneOutput("  freeze 1 VMs\n[\n  {\n").results).toBeNull()
    expect(parseCloneOutput("[\n  {\"x\": 1}\n]\n").results).toBeNull()
    expect(parseCloneOutput("")).toEqual({ results: null, progress: [] })
  })
})

describe("guest parsers", () => {
  it("parseGuestReboot", () => {
    expect(parseGuestReboot("reboot=reboot\nagent=ok\nmacs=bc:24:11:5a:00:01,BC:24:11:5A:00:02\n")).toEqual({
      method: "reboot",
      agentOk: true,
      macs: ["bc:24:11:5a:00:01", "bc:24:11:5a:00:02"],
    })
    expect(parseGuestReboot("reboot=stopstart\nagent=timeout\nmacs=\n")).toEqual({ method: "stopstart", agentOk: false, macs: [] })
    expect(() => parseGuestReboot("agent=ok\n")).toThrow(/reboot/)
    expect(() => parseGuestReboot("reboot=reboot\n")).toThrow(/agent/)
  })

  it("parseGuestExec keeps the output after the first --- line", () => {
    expect(parseGuestExec("exit=0\n---\nLUX_HOTCLONE_READDRESS_OK\n---\n")).toEqual({
      exitCode: 0,
      output: "LUX_HOTCLONE_READDRESS_OK\n---\n",
    })
    expect(parseGuestExec("exit=124\n---\n")).toEqual({ exitCode: 124, output: "" })
    expect(() => parseGuestExec("LUX_HOTCLONE_READDRESS_OK\n")).toThrow(/exit/)
    expect(() => parseGuestExec("exit=x\n---\n")).toThrow(/exit/)
  })

  it("parseGuestAddresses", () => {
    expect(parseGuestAddresses("vmid=800000 agent=ok ips=10.7.10.11,10.7.20.11\nvmid=800001 agent=timeout ips=\n")).toEqual([
      { vmid: 800000, agentOk: true, ips: ["10.7.10.11", "10.7.20.11"] },
      { vmid: 800001, agentOk: false, ips: [] },
    ])
    expect(parseGuestAddresses("")).toEqual([])
    expect(() => parseGuestAddresses("vmid=800000 agent=maybe ips=\n")).toThrow()
  })
})

describe("source parsers", () => {
  it("parseDependents", () => {
    expect(
      parseDependents('{"dependents":[{"vmid":800000,"name":"LAB7-elk","pool":"LAB7","status":"running"},{"vmid":800001,"name":"x","pool":null,"status":"stopped"}],"layer_bytes":123456}'),
    ).toEqual({
      dependents: [
        { vmid: 800000, name: "LAB7-elk", pool: "LAB7", status: "running" },
        { vmid: 800001, name: "x", pool: null, status: "stopped" },
      ],
      layerBytes: 123456,
    })
    expect(() => parseDependents("[]")).toThrow(/dependents/)
    expect(() => parseDependents("lux-host: cannot read")).toThrow(/JSON/)
    expect(() => parseDependents('{"dependents":[{"name":"x"}],"layer_bytes":0}')).toThrow(/dependents\[0\]/)
  })

  it("parseSourceHeal", () => {
    expect(parseSourceHeal("vmid=212 status=running action=none\nvmid=213 status=paused action=resumed\nnoise\n")).toEqual([
      { vmid: 212, status: "running", action: "none" },
      { vmid: 213, status: "paused", action: "resumed" },
    ])
    expect(parseSourceHeal("vmid=212 status=paused action=maybe\n")).toEqual([])
  })

  it("parseSourceGc", () => {
    expect(parseSourceGc("freed_bytes=1048576\nremoved=3\nskipped=214:dependents,215:exists\n")).toEqual({
      freedBytes: 1048576,
      removed: 3,
      skipped: ["214:dependents", "215:exists"],
    })
    expect(parseSourceGc("freed_bytes=0\nremoved=0\nskipped=\n").skipped).toEqual([])
    expect(() => parseSourceGc("removed=1\n")).toThrow(/freed_bytes/)
  })

  it("parseCleanup", () => {
    expect(parseCleanup('[\n  {"vmid": 800000, "status": "destroyed"},\n  {"vmid": 800001, "status": "missing"}\n]\n')).toEqual([
      { vmid: 800000, status: "destroyed" },
      { vmid: 800001, status: "missing" },
    ])
    expect(() => parseCleanup('{"vmid": 1}')).toThrow(/array/)
    expect(() => parseCleanup("[{\"vmid\": \"x\"}]")).toThrow(/row 0/)
  })
})
