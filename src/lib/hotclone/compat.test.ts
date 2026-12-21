import { describe, expect, it } from "vitest"
import {
  chooseConversionTargetStorage,
  chooseEfiFileStorage,
  evaluateConversionCompatibility,
  evaluateSourceCompatibility,
  findRawEfiDiskVms,
  hasActiveFileStorage,
  sourceStatusFromReport,
} from "@/lib/hotclone/compat"
import type {
  HotcloneCompatReport,
  HotcloneDisk,
  HotcloneDnsPlan,
  HotcloneHostFacts,
  HotcloneNic,
  HotclonePluginStatus,
  HotcloneVmFacts,
} from "@/lib/hotclone/types"

const SRC = "HC1A2B3C"
const N = 26

function disk(over: Partial<HotcloneDisk> = {}): HotcloneDisk {
  return { key: "virtio0", volume: "local:100/vm-100-disk-0.qcow2", storage: "local", format: "qcow2", cdrom: false, sizeBytes: 1, backingDepth: 2, ...over }
}

function nic(over: Partial<HotcloneNic> = {}): HotcloneNic {
  return { index: 0, model: "virtio", bridge: `vmbr${1000 + N}`, tag: 10, mac: "BC:24:11:00:00:01", extraOptions: [], ...over }
}

function vm(vmid: number, short: string, over: Partial<HotcloneVmFacts> = {}): HotcloneVmFacts {
  return {
    vmid, name: `${SRC}-${short}`, status: "running", template: false, lock: null, ostype: "win10", agentEnabled: true,
    memoryMb: 4096, description: "", nics: [nic()], disks: [disk(), disk({ key: "ide2", volume: "none", storage: null, format: "unknown", cdrom: true })],
    snapshots: [], ...over,
  }
}

const CONFIG = `
ludus:
  - { vm_name: "${SRC}-DC01", hostname: DC01, vlan: 10, ip_last_octet: 10, domain: { fqdn: a.local, role: primary-dc } }
  - { vm_name: "${SRC}-WS01", hostname: WS01, vlan: 10, ip_last_octet: 21, domain: { fqdn: a.local, role: member } }
  - { vm_name: "{{ range_id }}-elk", hostname: elk, vlan: 10, ip_last_octet: 50, linux: true }
router:
  vm_name: "${SRC}-router-debian11-x64"
  hostname: router
`

function baseVms(): HotcloneVmFacts[] {
  return [
    vm(100, "router-debian11-x64", { ostype: "l26", nics: [nic({ bridge: "vmbr1000", tag: null }), nic({ index: 1, tag: null })] }),
    vm(101, "DC01"),
    vm(102, "WS01", { ostype: "win11" }),
    vm(103, "elk", { ostype: "l26" }),
  ]
}

function plugin(over: Partial<HotclonePluginStatus> = {}): HotclonePluginStatus {
  return {
    installed: true, version: "0.1.0",
    parts: { cli: true, helper: true, module: true, registered: true, moduleLoads: true, api: true },
    needsRepair: false, busy: false, source: { repo: null, tag: null, commit: null },
    host: { ok: true, node: "ludus", proxmoxVersion: "9.2.3", qemuVersion: "11.0.0", instantAvailable: true, storage: [], warnings: [] },
    ready: true, problem: null, luxHostVersion: 10, checkedAt: 1, ...over,
  }
}

function facts(vms: HotcloneVmFacts[]): HotcloneHostFacts {
  return {
    node: "ludus", rangeId: SRC, pool: SRC, vms,
    storage: [
      { name: "local", type: "dir", path: "/var/lib/vz", active: true, snapshotCapable: true, supported: true },
      { name: "local2", type: "dir", path: "/srv/vz", active: true, snapshotCapable: true, supported: true },
      { name: "lvm", type: "lvmthin", path: null, active: true, snapshotCapable: true, supported: false },
    ],
    memAvailableMb: 64000, collectedAt: 1,
  }
}

type Input = Parameters<typeof evaluateSourceCompatibility>[0]

function input(over: Partial<Input> = {}): Input {
  return {
    facts: facts(baseVms()), configYaml: CONFIG, sourceRangeId: SRC, rangeNumber: N,
    plugin: plugin(), testingEnabled: false, rangeState: "SUCCESS", ...over,
  }
}

/** Baseline input with VM `vmid` changed by `patch`. */
function withVm(vmid: number, patch: Partial<HotcloneVmFacts>): Input {
  return input({ facts: facts(baseVms().map((v) => (v.vmid === vmid ? { ...v, ...patch } : v))) })
}

function find(report: HotcloneCompatReport, code: string) {
  return {
    blocker: report.blockers.find((i) => i.code === code),
    warning: report.warnings.find((i) => i.code === code),
  }
}

describe("evaluateSourceCompatibility baseline", () => {
  it("reports nothing for a clean source (the negative case for every code)", () => {
    const report = evaluateSourceCompatibility(input())
    expect(report).toEqual({ ok: true, blockers: [], warnings: [] })
  })
})

type Case = { code: string; level: "blocker" | "warning"; vm: string | null; positive: () => Input; negative: () => Input }

const manyVmConfig = (count: number) =>
  ["ludus:", ...Array.from({ length: count }, (_, i) => `  - { vm_name: "${SRC}-v${i}", hostname: v${i}, vlan: 10, ip_last_octet: ${i + 1} }`)].join("\n")
const manyVms = (count: number) => Array.from({ length: count }, (_, i) => vm(200 + i, `v${i}`))

const cases: Case[] = [
  {
    code: "plugin_not_ready", level: "blocker", vm: null,
    positive: () => input({ plugin: plugin({ ready: false, problem: "Repair the plugin." }) }),
    negative: () => input({ plugin: plugin({ busy: true }) }),
  },
  {
    code: "range_not_success", level: "blocker", vm: null,
    positive: () => input({ rangeState: "DEPLOYING" }),
    negative: () => input({ rangeState: "SUCCESS" }),
  },
  {
    code: "testing_mode", level: "blocker", vm: null,
    positive: () => input({ testingEnabled: true }),
    negative: () => input({ testingEnabled: false }),
  },
  {
    code: "vm_missing", level: "blocker", vm: `${SRC}-WS01`,
    positive: () => input({ facts: facts(baseVms().filter((v) => v.vmid !== 102)) }),
    negative: () => input(),
  },
  {
    code: "vm_not_running", level: "blocker", vm: `${SRC}-WS01`,
    positive: () => withVm(102, { status: "paused" }),
    // Every member stopped is status `stopped`, not a blocker.
    negative: () => input({ facts: facts(baseVms().map((v) => (v.vmid === 100 ? v : { ...v, status: "stopped" as const }))) }),
  },
  {
    code: "vm_locked", level: "blocker", vm: `${SRC}-DC01`,
    positive: () => withVm(101, { lock: "backup" }),
    negative: () => withVm(101, { lock: null }),
  },
  {
    code: "vm_template", level: "blocker", vm: `${SRC}-DC01`,
    positive: () => withVm(101, { template: true }),
    negative: () => withVm(101, { template: false }),
  },
  {
    code: "efi_disk", level: "warning", vm: `${SRC}-WS01`,
    positive: () => withVm(102, { disks: [disk(), disk({ key: "efidisk0", sizeBytes: 540672 })] }),
    negative: () => withVm(102, { disks: [disk({ key: "scsi0" })] }),
  },
  {
    code: "tpm_state", level: "blocker", vm: `${SRC}-WS01`,
    positive: () => withVm(102, { disks: [disk(), disk({ key: "tpmstate0", format: "raw" })] }),
    negative: () => withVm(102, { disks: [disk(), disk({ key: "efidisk0" })] }),
  },
  {
    code: "cdrom_media", level: "blocker", vm: `${SRC}-DC01`,
    positive: () => withVm(101, { disks: [disk(), disk({ key: "ide2", volume: "local:iso/virtio-win.iso", format: "iso", cdrom: true })] }),
    negative: () => withVm(101, { disks: [disk(), disk({ key: "ide2", volume: "none", storage: null, format: "unknown", cdrom: true })] }),
  },
  {
    code: "disk_not_qcow2", level: "blocker", vm: `${SRC}-DC01`,
    positive: () => withVm(101, { disks: [disk({ format: "unknown" })] }),
    negative: () => withVm(101, { disks: [disk({ format: "qcow2" }), disk({ key: "ide2", volume: "local:iso/x.iso", format: "iso", cdrom: true })] }),
  },
  {
    code: "storage_unsupported", level: "blocker", vm: `${SRC}-DC01`,
    positive: () => withVm(101, { disks: [disk({ storage: "lvm" })] }),
    negative: () => withVm(101, { disks: [disk({ storage: "local" })] }),
  },
  {
    code: "storage_mixed", level: "warning", vm: null,
    positive: () => withVm(101, { disks: [disk({ storage: "local2" })] }),
    negative: () => withVm(101, { disks: [disk({ storage: "local" }), disk({ key: "virtio1", storage: "local" })] }),
  },
  {
    code: "snapshots_present", level: "blocker", vm: `${SRC}-DC01`,
    positive: () => withVm(101, { snapshots: ["clean"] }),
    negative: () => withVm(101, { snapshots: [] }),
  },
  {
    code: "nic_bridge", level: "blocker", vm: `${SRC}-DC01`,
    positive: () => withVm(101, { nics: [nic({ bridge: "vmbr1027" })] }),
    negative: () => withVm(101, { nics: [nic({ bridge: `r${N}` })] }),
  },
  {
    code: "nic_model", level: "blocker", vm: `${SRC}-DC01`,
    positive: () => withVm(101, { nics: [nic({ model: "ne2k_pci" })] }),
    negative: () => withVm(101, { nics: [nic({ model: "e1000e" })] }),
  },
  {
    code: "nic_options_dropped", level: "warning", vm: `${SRC}-DC01`,
    positive: () => withVm(101, { nics: [nic({ extraOptions: ["firewall=1", "mtu=1400"] })] }),
    negative: () => withVm(101, { nics: [nic({ extraOptions: [] })] }),
  },
  {
    code: "agent_disabled", level: "blocker", vm: `${SRC}-elk`,
    positive: () => withVm(103, { agentEnabled: false }),
    negative: () => withVm(103, { agentEnabled: true }),
  },
  {
    code: "os_unsupported", level: "blocker", vm: `${SRC}-elk`,
    positive: () => withVm(103, { ostype: "other" }),
    negative: () => withVm(103, { ostype: "l24" }),
  },
  {
    code: "vm_name_no_range_id", level: "blocker", vm: "plain-elk",
    positive: () => input({
      configYaml: CONFIG.replace(`"{{ range_id }}-elk"`, `"plain-elk"`),
      facts: facts(baseVms().map((v) => (v.vmid === 103 ? { ...v, name: "plain-elk" } : v))),
    }),
    // `{{ range_id }}` in vm_name counts as the range ID.
    negative: () => input(),
  },
  {
    code: "hostname_has_range_id", level: "blocker", vm: `${SRC}-WS01`,
    positive: () => input({ configYaml: CONFIG.replace("hostname: WS01", `hostname: ${SRC.toLowerCase()}-ws01`) }),
    negative: () => input({ configYaml: CONFIG.replace("hostname: WS01", "hostname: HC-WS01") }),
  },
  {
    code: "hostname_missing", level: "blocker", vm: `${SRC}-WS01`,
    positive: () => input({ configYaml: CONFIG.replace("hostname: WS01, ", "") }),
    negative: () => input(),
  },
  {
    code: "too_many_vms", level: "blocker", vm: null,
    positive: () => input({ configYaml: manyVmConfig(65), facts: facts(manyVms(65)) }),
    negative: () => input({ configYaml: manyVmConfig(64), facts: facts(manyVms(64)) }),
  },
  {
    code: "backing_depth", level: "warning", vm: `${SRC}-DC01`,
    positive: () => withVm(101, { disks: [disk({ backingDepth: 17 })] }),
    negative: () => withVm(101, { disks: [disk({ backingDepth: 16 })] }),
  },
  {
    code: "extra_vms", level: "warning", vm: `${SRC}-stray`,
    positive: () => input({ facts: facts([...baseVms(), vm(150, "stray")]) }),
    negative: () => input(),
  },
  {
    code: "multi_dc_unverified", level: "warning", vm: null,
    positive: () => input({ configYaml: CONFIG.replace("role: member", "role: alt-dc") }),
    negative: () => input(),
  },
]

describe.each(cases)("$code ($level)", ({ code, level, vm: vmName, positive, negative }) => {
  it("is reported when the rule applies", () => {
    const report = evaluateSourceCompatibility(positive())
    const hit = find(report, code)
    const issue = level === "blocker" ? hit.blocker : hit.warning
    expect(issue, JSON.stringify(report)).toBeDefined()
    expect(issue!.vm).toBe(vmName)
    expect(issue!.message.length).toBeGreaterThan(10)
    expect(level === "blocker" ? hit.warning : hit.blocker).toBeUndefined()
    if (level === "blocker") expect(report.ok).toBe(false)
  })

  it("is not reported when the rule does not apply", () => {
    const hit = find(evaluateSourceCompatibility(negative()), code)
    expect(hit.blocker).toBeUndefined()
    expect(hit.warning).toBeUndefined()
  })
})

describe("compatibility details", () => {
  it("covers every code in spec §5.3", () => {
    expect(cases.map((c) => c.code).sort()).toEqual([
      "agent_disabled", "backing_depth", "cdrom_media", "disk_not_qcow2", "efi_disk", "extra_vms",
      "hostname_has_range_id", "hostname_missing", "multi_dc_unverified", "nic_bridge", "nic_model",
      "nic_options_dropped", "os_unsupported", "plugin_not_ready", "range_not_success", "snapshots_present",
      "storage_mixed", "storage_unsupported", "testing_mode", "too_many_vms", "tpm_state", "vm_locked",
      "vm_missing", "vm_name_no_range_id", "vm_not_running", "vm_template",
    ])
  })

  it("allows a raw VM disk", () => {
    const report = evaluateSourceCompatibility(withVm(102, { disks: [disk({ format: "raw" })] }))
    expect(report.ok).toBe(true)
    expect(report.blockers).toEqual([])
  })

  it("treats unknown-format VM disks on block storage (lvmthin) as raw, while still blocking EFI disks", () => {
    const storage = [
      { name: "local", type: "dir", path: "/var/lib/vz", active: true, snapshotCapable: true, supported: true },
      { name: "local-lvm", type: "lvmthin", path: null, active: true, snapshotCapable: true, supported: true },
    ]
    const vms = baseVms().map((v) =>
      v.vmid === 102
        ? { ...v, disks: [disk({ storage: "local-lvm", volume: "local-lvm:vm-102-disk-0", format: "unknown" })] }
        : v,
    )
    const okReport = evaluateSourceCompatibility(input({ facts: { ...facts(vms), storage } }))
    expect(okReport.ok).toBe(true)
    expect(okReport.blockers).toEqual([])

    const efiVms = baseVms().map((v) =>
      v.vmid === 102
        ? {
            ...v,
            disks: [
              disk({ storage: "local-lvm", volume: "local-lvm:vm-102-disk-0", format: "unknown" }),
              disk({ key: "efidisk0", storage: "local-lvm", volume: "local-lvm:vm-102-disk-1", format: "unknown" }),
            ],
          }
        : v,
    )
    const efiReport = evaluateSourceCompatibility(input({ facts: { ...facts(efiVms), storage } }))
    expect(efiReport.blockers.map((b) => b.code)).toEqual(["disk_not_qcow2"])
    expect(efiReport.blockers[0]!.message).toContain("efidisk0 (raw)")
  })

  it("keeps a qcow2 efidisk0 a warning and blocks a raw one with disk_not_qcow2", () => {
    const qcow = evaluateSourceCompatibility(withVm(102, { disks: [disk(), disk({ key: "efidisk0" })] }))
    expect(qcow.ok).toBe(true)
    expect(qcow.warnings.map((w) => w.code)).toEqual(["efi_disk"])
    const raw = evaluateSourceCompatibility(withVm(102, { disks: [disk(), disk({ key: "efidisk0", format: "raw" })] }))
    expect(raw.warnings.map((w) => w.code)).toEqual(["efi_disk"])
    expect(raw.blockers.map((b) => b.code)).toEqual(["disk_not_qcow2"])
  })

  it("treats tpm_state, agent_disabled, and os_unsupported as blockers", () => {
    const report = evaluateSourceCompatibility(withVm(102, {
      ostype: "solaris", agentEnabled: false, disks: [disk(), disk({ key: "tpmstate0" })],
    }))
    expect(report.ok).toBe(false)
    expect(report.blockers.map((b) => b.code).sort()).toEqual(["agent_disabled", "os_unsupported", "tpm_state"])
    expect(report.warnings).toEqual([])
  })

  it("accepts every Windows and Linux ostype", () => {
    for (const ostype of ["l26", "l24", "win10", "win11", "w2k19", "w2k8", "wxp"]) {
      expect(find(evaluateSourceCompatibility(withVm(103, { ostype })), "os_unsupported").blocker).toBeUndefined()
    }
  })

  it("blocks a vm_name that holds the range ID but does not start with it", () => {
    const report = evaluateSourceCompatibility(input({
      configYaml: CONFIG.replace(`"{{ range_id }}-elk"`, `"elk-{{ range_id }}"`),
      facts: facts(baseVms().map((v) => (v.vmid === 103 ? { ...v, name: `elk-${SRC}` } : v))),
    }))
    expect(find(report, "vm_name_no_range_id").blocker?.message).toMatch(/must start with/)
  })

  it("flags a {{ range_id }} token left in a hostname", () => {
    const report = evaluateSourceCompatibility(input({ configYaml: CONFIG.replace("hostname: WS01", `hostname: "{{ range_id }}-WS01"`) }))
    expect(find(report, "hostname_has_range_id").blocker).toBeDefined()
  })

  it("uses the DNS plan it is given for multi_dc_unverified", () => {
    const plan: HotcloneDnsPlan = [
      { vmName: `${SRC}-DC01`, role: "dc", via: { kind: "self" } },
      { vmName: `${SRC}-WS01`, role: "dc", via: { kind: "self" } },
    ]
    expect(find(evaluateSourceCompatibility(input({ dnsPlan: plan })), "multi_dc_unverified").warning).toBeDefined()
    expect(find(evaluateSourceCompatibility(input({ dnsPlan: [] })), "multi_dc_unverified").warning).toBeUndefined()
  })

  it("does not count the router as an extra VM, by name or by the router block", () => {
    const cfg = CONFIG.replace(`${SRC}-router-debian11-x64`, `${SRC}-gw`)
    const vms = baseVms().map((v) => (v.vmid === 100 ? { ...v, name: `${SRC}-gw` } : v))
    const report = evaluateSourceCompatibility(input({ configYaml: cfg, facts: facts(vms) }))
    expect(find(report, "extra_vms").warning).toBeUndefined()
    expect(find(report, "nic_bridge").blocker).toBeUndefined()
  })

  it("reports a config that is not YAML", () => {
    const report = evaluateSourceCompatibility(input({ configYaml: "- nope" }))
    expect(report.ok).toBe(false)
    expect(report.blockers[0]!.code).toBe("config_invalid")
  })
})

describe("sourceStatusFromReport", () => {
  const clean: HotcloneCompatReport = { ok: true, blockers: [], warnings: [] }
  const blocked: HotcloneCompatReport = { ok: false, blockers: [{ code: "tpm_state", vm: "x", message: "TPM" }], warnings: [] }
  const warned: HotcloneCompatReport = { ok: true, blockers: [], warnings: [{ code: "efi_disk", vm: "x", message: "EFI" }] }
  const allStopped = () => facts(baseVms().map((v) => (v.vmid === 100 ? v : { ...v, status: "stopped" as const })))

  it("is ready with no blockers, warnings or not", () => {
    expect(sourceStatusFromReport(clean, facts(baseVms()))).toBe("ready")
    expect(sourceStatusFromReport(warned, facts(baseVms()))).toBe("ready")
  })

  it("is stopped when every clone member is stopped, even while the router runs", () => {
    expect(sourceStatusFromReport(clean, allStopped())).toBe("stopped")
    expect(sourceStatusFromReport(blocked, allStopped())).toBe("stopped")
  })

  it("is degraded on any blocker while a member runs", () => {
    expect(sourceStatusFromReport(blocked, facts(baseVms()))).toBe("degraded")
    const oneStopped = facts(baseVms().map((v) => (v.vmid === 102 ? { ...v, status: "stopped" as const } : v)))
    const report = evaluateSourceCompatibility(input({ facts: oneStopped }))
    expect(sourceStatusFromReport(report, oneStopped)).toBe("degraded")
  })

  it("is not stopped for a range with no members", () => {
    expect(sourceStatusFromReport(blocked, facts([]))).toBe("degraded")
  })
})

describe("evaluateConversionCompatibility & chooseConversionTargetStorage", () => {
  it("allows stopped VMs (emitting a warning) and migrates disks from unsupported storage onto active file storage", () => {
    const f = facts(
      baseVms().map((v) =>
        v.vmid === 102
          ? {
              ...v,
              status: "stopped" as const,
              disks: [
                disk({ storage: "zfs-pool", format: "raw" }),
                disk({ key: "efidisk0", storage: "zfs-pool", format: "raw" }),
              ],
            }
          : v,
      ),
    )
    f.storage = [
      { name: "zfs-pool", type: "zfspool", path: null, active: true, snapshotCapable: true, supported: false },
      { name: "local", type: "dir", path: "/var/lib/vz", active: true, snapshotCapable: true, supported: true },
    ]
    const res = evaluateConversionCompatibility(input({ facts: f }))
    expect(res.ok).toBe(true)
    expect(res.targetStorage).toBe("local")
    expect(res.migratesStorage).toBe(true)
    expect(res.stoppedVmCount).toBe(1)
    expect(res.warnings.map((w) => w.code)).toContain("storage_migration")
    expect(res.warnings.map((w) => w.code)).toContain("vms_stopped")
    expect(res.warnings.map((w) => w.code)).toContain("efi_disk_converted")
  })

  it("blocks conversion when EFI disks exist and only block storage (lvmthin) is active", () => {
    const f = facts(
      baseVms().map((v) =>
        v.vmid === 102
          ? { ...v, disks: [disk({ storage: "local-lvm", format: "raw" }), disk({ key: "efidisk0", storage: "local-lvm", format: "raw" })] }
          : v,
      ),
    )
    f.storage = [
      { name: "local-lvm", type: "lvmthin", path: null, active: true, snapshotCapable: true, supported: true },
    ]
    const choice = chooseConversionTargetStorage(f, f.vms.filter((v) => v.vmid !== 100))
    expect(choice.targetStorage).toBeNull()
    const res = evaluateConversionCompatibility(input({ facts: f }))
    expect(res.ok).toBe(false)
    expect(res.blockers.map((b) => b.code)).toContain("no_compatible_storage")
  })

  it("enforces hostname_has_range_id, agent_disabled, tpm_state, cdrom_media, and os_unsupported blockers", () => {
    const bad = evaluateConversionCompatibility(
      input({
        configYaml: CONFIG.replace("hostname: WS01", `hostname: ${SRC}-WS01`),
        facts: facts(
          baseVms().map((v) =>
            v.vmid === 101
              ? {
                  ...v,
                  agentEnabled: false,
                  ostype: "other",
                  snapshots: ["snap1"],
                  disks: [
                    disk(),
                    disk({ key: "tpmstate0" }),
                    disk({ key: "ide2", cdrom: true, volume: "local:iso/win.iso", format: "iso" }),
                  ],
                }
              : v,
          ),
        ),
      }),
    )
    expect(bad.ok).toBe(false)
    const codes = new Set(bad.blockers.map((b) => b.code))
    expect(codes.has("hostname_has_range_id")).toBe(true)
    expect(codes.has("agent_disabled")).toBe(true)
    expect(codes.has("os_unsupported")).toBe(true)
    expect(codes.has("snapshots_present")).toBe(false)
    expect(codes.has("tpm_state")).toBe(true)
    expect(codes.has("cdrom_media")).toBe(true)
  })

  it("allows conversion when member VMs still have snapshots", () => {
    const res = evaluateConversionCompatibility(
      input({
        facts: facts(baseVms().map((v) => (v.vmid === 101 ? { ...v, snapshots: ["testing", "clean"] } : v))),
      }),
    )
    expect(res.ok).toBe(true)
    expect(res.blockers.map((b) => b.code)).not.toContain("snapshots_present")
  })

  it("still blocks conversion while testing mode is on", () => {
    const res = evaluateConversionCompatibility(input({ testingEnabled: true }))
    expect(res.ok).toBe(false)
    expect(res.blockers.map((b) => b.code)).toContain("testing_mode")
  })
})

describe("EFI disk file storage helpers", () => {
  it("detects active file storage and prefers existing file storage or local", () => {
    const stores = [
      { name: "local-lvm", type: "lvmthin", path: null, active: true, snapshotCapable: true, supported: true },
      { name: "nas", type: "nfs", path: "/mnt/pve/nas", active: true, snapshotCapable: true, supported: true },
      { name: "local", type: "dir", path: "/var/lib/vz", active: true, snapshotCapable: true, supported: true },
    ]
    expect(hasActiveFileStorage(stores)).toBe(true)
    expect(hasActiveFileStorage([stores[0]!])).toBe(false)
    expect(chooseEfiFileStorage(stores, "nas")).toBe("nas")
    expect(chooseEfiFileStorage(stores, "local-lvm")).toBe("local")
    expect(chooseEfiFileStorage([stores[0]!], "local-lvm")).toBeNull()
  })

  it("finds eligible member VMs with raw efidisk0 and skips qcow2, non-members, templates, and locked VMs", () => {
    const vms = [
      vm(113, "router-debian13-x64", { ostype: "l26" }),
      vm(114, "DC01", { disks: [disk({ format: "raw", storage: "local-lvm" })] }),
      vm(118, "W11-25H2", {
        ostype: "win11",
        disks: [
          disk({ key: "efidisk0", volume: "local-lvm:vm-118-disk-1", storage: "local-lvm", format: "raw" }),
          disk({ key: "virtio0", volume: "local-lvm:vm-118-disk-0", storage: "local-lvm", format: "raw" }),
        ],
      }),
      vm(119, "W11-OK", {
        ostype: "win11",
        disks: [
          disk({ key: "efidisk0", volume: "local:119/vm-119-disk-1.qcow2", storage: "local", format: "qcow2" }),
          disk({ key: "virtio0", volume: "local-lvm:vm-119-disk-0", storage: "local-lvm", format: "raw" }),
        ],
      }),
      vm(120, "W11-LOCKED", {
        ostype: "win11",
        lock: "backup",
        disks: [disk({ key: "efidisk0", volume: "local-lvm:vm-120-disk-1", storage: "local-lvm", format: "raw" })],
      }),
    ]
    const hits = findRawEfiDiskVms(facts(vms), new Set([114, 118, 119, 120]))
    expect(hits).toEqual([{ vmid: 118, name: `${SRC}-W11-25H2`, preferredStorage: "local-lvm" }])
  })
})
