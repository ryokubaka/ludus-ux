/**
 * Source compatibility rules. Pure (spec §3.4, §5.3).
 */
import { HOTCLONE_MAX_CLONE_VMS } from "@/lib/hotclone/constants"
import { isAllowedNicModel, rangeBridgeKind } from "@/lib/hotclone/plan"
import {
  deriveDnsPlanFromLudusConfig,
  isRouterVmName,
  osKindFromOstype,
  parseHotcloneConfig,
  vmNameHasRangeId,
} from "@/lib/hotclone/range-config"
import type {
  HotcloneCompatIssue,
  HotcloneCompatReport,
  HotcloneDnsPlan,
  HotcloneHostFacts,
  HotclonePluginStatus,
  HotcloneSourceStatus,
  HotcloneStorageInfo,
  HotcloneVmFacts,
} from "@/lib/hotclone/types"

/** Above this many qcow2 backing layers a disk gets the `backing_depth` warning. */
export const HOTCLONE_BACKING_DEPTH_WARN = 16

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

/** Clone members in facts: every pool VM except the range router. */
function memberFacts(facts: HotcloneHostFacts, routerName: string | null = null): HotcloneVmFacts[] {
  return facts.vms.filter((vm) => !isRouterVmName(vm.name, routerName))
}

function isEfiDisk(key: string): boolean {
  return /^efidisk\d+$/.test(key)
}

function isTpmDisk(key: string): boolean {
  return /^tpmstate\d+$/.test(key)
}

function hasVolume(volume: string | null): boolean {
  return volume != null && volume !== "" && volume !== "none"
}

export function evaluateSourceCompatibility(input: {
  facts: HotcloneHostFacts; configYaml: string; sourceRangeId: string; rangeNumber: number
  plugin: HotclonePluginStatus; testingEnabled: boolean; rangeState: string
  /** The stored DNS plan. Omitted → derived from the config's `domain:` blocks. GOAD callers pass it. */
  dnsPlan?: HotcloneDnsPlan
}): HotcloneCompatReport {
  const { facts, configYaml, sourceRangeId, rangeNumber, plugin, testingEnabled, rangeState } = input
  const blockers: HotcloneCompatIssue[] = []
  const warnings: HotcloneCompatIssue[] = []
  const block = (code: string, vm: string | null, message: string) => blockers.push({ code, vm, message })
  const warn = (code: string, vm: string | null, message: string) => warnings.push({ code, vm, message })

  // ── Host and range ──
  if (!plugin.ready) {
    block("plugin_not_ready", null, plugin.problem ?? "The Hot Clone plugin is not ready on the Ludus host.")
  }
  if (rangeState !== "SUCCESS") {
    block("range_not_success", null, `The source range state is ${rangeState || "unknown"}, not SUCCESS.`)
  }
  if (testingEnabled) {
    block("testing_mode", null, "Testing mode is on for the source range. Testing mode takes snapshots.")
  }

  // ── Config entries ──
  const parsed = parseHotcloneConfig(configYaml, sourceRangeId)
  for (const err of parsed.errors) block("config_invalid", null, err)
  const hostnameIdRe = new RegExp(escapeRegExp(sourceRangeId), "i")
  for (const cfg of parsed.vms) {
    if (!vmNameHasRangeId(cfg.vmName, sourceRangeId)) {
      block("vm_name_no_range_id", cfg.resolvedName, `The vm_name \`${cfg.vmName}\` does not contain the range ID ${sourceRangeId}.`)
    } else if (!cfg.resolvedName.startsWith(sourceRangeId)) {
      // hotclone-clone-start requires every target name to start with the target range ID (§1.4).
      block("vm_name_no_range_id", cfg.resolvedName, `The vm_name \`${cfg.vmName}\` must start with the range ID ${sourceRangeId}.`)
    }
    if (!cfg.hostname) {
      block("hostname_missing", cfg.resolvedName, `\`${cfg.resolvedName}\` has no hostname in the range config.`)
    } else if (/\{\{\s*range_id\s*\}\}/i.test(cfg.hostname) || (sourceRangeId && hostnameIdRe.test(cfg.hostname))) {
      block("hostname_has_range_id", cfg.resolvedName, `The hostname of \`${cfg.resolvedName}\` contains the range ID. A clone keeps its hostname.`)
    }
  }
  if (parsed.vms.length > HOTCLONE_MAX_CLONE_VMS) {
    block("too_many_vms", null, `The source has ${parsed.vms.length} VMs. Hot Clone clones at most ${HOTCLONE_MAX_CLONE_VMS}.`)
  }

  // ── Join with facts ──
  const byName = new Map(facts.vms.map((vm) => [vm.name, vm]))
  const configNames = new Set(parsed.vms.map((cfg) => cfg.resolvedName))
  const members: HotcloneVmFacts[] = []
  for (const cfg of parsed.vms) {
    const vm = byName.get(cfg.resolvedName)
    if (!vm) block("vm_missing", cfg.resolvedName, `\`${cfg.resolvedName}\` is in the range config but not in the source range.`)
    else members.push(vm)
  }
  for (const vm of facts.vms) {
    if (configNames.has(vm.name) || isRouterVmName(vm.name, parsed.routerName)) continue
    warn("extra_vms", vm.name, `\`${vm.name}\` is in the source range but not in its config. It is not cloned.`)
  }

  // ── Per member ──
  const allStopped = members.length > 0 && members.every((vm) => vm.status === "stopped")
  const storageInfo = new Map(facts.storage.map((s) => [s.name, s]))
  const memberStorages = new Set<string>()
  for (const vm of members) {
    const name = vm.name
    if (vm.status !== "running" && !allStopped) {
      block("vm_not_running", name, `\`${name}\` is ${vm.status}, not running.`)
    }
    if (vm.lock) block("vm_locked", name, `\`${name}\` is locked (${vm.lock}).`)
    if (vm.template) block("vm_template", name, `\`${name}\` is a template.`)
    if (vm.snapshots.length > 0) {
      block("snapshots_present", name, `\`${name}\` has snapshots (${vm.snapshots.join(", ")}). Delete them first.`)
    }
    if (!vm.agentEnabled) {
      block("agent_disabled", name, `Enable the QEMU guest agent on \`${name}\`. Without it the clone cannot be re-addressed before Ludus runs.`)
    }
    if (osKindFromOstype(vm.ostype) === "other") {
      block("os_unsupported", name, `\`${name}\` has OS type "${vm.ostype || "unknown"}". Hot Clone can re-address only Linux and Windows guests.`)
    }

    const efi = vm.disks.some((d) => isEfiDisk(d.key))
    if (efi) {
      warn("efi_disk", name, `\`${name}\` is an OVMF/EFI guest. A qcow2 efidisk0 is cloned. A raw EFI disk is not.`)
    }
    if (vm.disks.some((d) => isTpmDisk(d.key))) {
      block("tpm_state", name, `\`${name}\` has a TPM state disk. pve-hotclone does not clone TPM state.`)
    }
    if (vm.disks.some((d) => d.cdrom && hasVolume(d.volume))) {
      block("cdrom_media", name, `Eject the ISO from \`${name}\`.`)
    }
    const effectiveDiskFormat = (d: HotcloneVmFacts["disks"][number]): HotcloneVmFacts["disks"][number]["format"] => {
      if (d.format !== "unknown") return d.format
      const store = d.storage ? storageInfo.get(d.storage) : undefined
      if (store && isBlockStorageType(store.type)) return "raw"
      return d.format
    }
    const notCloneable = vm.disks.filter((d) => {
      if (d.cdrom || !hasVolume(d.volume)) return false
      const fmt = effectiveDiskFormat(d)
      if (fmt === "qcow2") return false
      if (fmt === "raw" && !isEfiDisk(d.key) && !isTpmDisk(d.key)) return false
      return true
    })
    if (notCloneable.length > 0) {
      block("disk_not_qcow2", name, `\`${name}\` has disks Hot Clone cannot clone: ${notCloneable.map((d) => `${d.key} (${effectiveDiskFormat(d)})`).join(", ")}. Raw VM disks are cloned. EFI and TPM disks must be qcow2.`)
    }
    const badStorage = new Set<string>()
    for (const d of vm.disks) {
      if (d.cdrom || !hasVolume(d.volume) || !d.storage) continue
      memberStorages.add(d.storage)
      if (!storageInfo.get(d.storage)?.supported) badStorage.add(d.storage)
    }
    if (badStorage.size > 0) {
      block("storage_unsupported", name, `\`${name}\` has disks on storage Hot Clone does not support: ${[...badStorage].join(", ")}.`)
    }
    const deep = vm.disks.filter((d) => d.backingDepth > HOTCLONE_BACKING_DEPTH_WARN)
    if (deep.length > 0) {
      warn("backing_depth", name, `\`${name}\` has ${deep.map((d) => d.key).join(", ")} over ${HOTCLONE_BACKING_DEPTH_WARN} disk layers. Rebuild this source: each clone adds a disk layer.`)
    }

    const offBridge = vm.nics.filter((n) => !rangeBridgeKind(n.bridge, rangeNumber))
    if (offBridge.length > 0) {
      block("nic_bridge", name, `\`${name}\` has NICs off the range bridge: ${offBridge.map((n) => `net${n.index} on ${n.bridge}`).join(", ")}.`)
    }
    const badModel = vm.nics.filter((n) => !isAllowedNicModel(n.model))
    if (badModel.length > 0) {
      block("nic_model", name, `\`${name}\` has NIC models Hot Clone cannot clone: ${badModel.map((n) => `net${n.index} ${n.model}`).join(", ")}.`)
    }
    const dropped = vm.nics.filter((n) => n.extraOptions.length > 0)
    if (dropped.length > 0) {
      warn("nic_options_dropped", name, `The clone of \`${name}\` loses these NIC options: ${dropped.map((n) => `net${n.index} ${n.extraOptions.join(",")}`).join("; ")}.`)
    }
  }
  if (memberStorages.size > 1) {
    warn("storage_mixed", null, `Member disks span ${memberStorages.size} storages (${[...memberStorages].join(", ")}). The first disk's storage is the target.`)
  }

  // ── DNS ──
  const dnsPlan = input.dnsPlan ?? deriveDnsPlanFromLudusConfig(configYaml)
  const dcCount = dnsPlan.filter((e) => e.role === "dc").length
  if (dcCount > 1) {
    warn("multi_dc_unverified", null, `The source has ${dcCount} domain controllers. Clones of multi-DC labs are not verified on a host yet.`)
  }

  return { ok: blockers.length === 0, blockers, warnings }
}

const FILE_STORAGE_TYPES = new Set(["dir", "cifs", "nfs"])
const BLOCK_STORAGE_TYPES = new Set(["lvm", "lvmthin", "zfspool", "rbd", "iscsi", "iscsidirect"])

export function isFileStorageType(type: string | null | undefined): boolean {
  return !!type && FILE_STORAGE_TYPES.has(type.trim().toLowerCase())
}

export function isBlockStorageType(type: string | null | undefined): boolean {
  return !!type && BLOCK_STORAGE_TYPES.has(type.trim().toLowerCase())
}

/** True when at least one active supported file storage (`dir`/`cifs`/`nfs`) is available. */
export function hasActiveFileStorage(storage: readonly HotcloneStorageInfo[] | null | undefined): boolean {
  return (storage ?? []).some((s) => s.active && s.supported && isFileStorageType(s.type))
}

/**
 * Picks an active supported file storage (`dir`/`cifs`/`nfs`) to hold a `qcow2` EFI disk.
 * Prefers `preferredStorage` when it is already an active supported file storage, then `local`,
 * then the first active supported file storage.
 */
export function chooseEfiFileStorage(
  storage: readonly HotcloneStorageInfo[],
  preferredStorage?: string | null,
): string | null {
  const fileStorages = storage.filter((s) => s.active && s.supported && isFileStorageType(s.type))
  if (fileStorages.length === 0) return null
  if (preferredStorage) {
    const same = fileStorages.find((s) => s.name === preferredStorage)
    if (same) return same.name
  }
  return (fileStorages.find((s) => s.name === "local") ?? fileStorages[0])!.name
}

export interface RawEfiVmTarget {
  vmid: number
  name: string
  preferredStorage: string | null
}

/**
 * Returns eligible member VMs whose `efidisk*` volume is not `qcow2` and can be converted
 * via `lux-host hotclone-convert-efi`.
 */
export function findRawEfiDiskVms(
  facts: HotcloneHostFacts,
  memberVmids: ReadonlySet<number>,
): RawEfiVmTarget[] {
  const out: RawEfiVmTarget[] = []
  for (const vm of facts.vms) {
    if (!memberVmids.has(vm.vmid)) continue
    if (vm.template || vm.lock || vm.snapshots.length > 0) continue
    if (vm.status !== "running" && vm.status !== "stopped") continue
    const rawEfi = vm.disks.find(
      (d) => !d.cdrom && isEfiDisk(d.key) && hasVolume(d.volume) && d.format !== "qcow2",
    )
    if (!rawEfi) continue
    out.push({ vmid: vm.vmid, name: vm.name, preferredStorage: rawEfi.storage })
  }
  return out
}

export interface ConversionStorageChoice {
  targetStorage: string | null
  targetStorageType: string | null
  migratesStorage: boolean
  needsEfiFileStorage: boolean
}

/**
 * Picks the target storage for full-clone conversion onto `pve-hotclone`-compatible storage.
 * Keeps the source storage when every member disk is already on one active supported storage
 * (and file-backed if any member has an EFI disk); otherwise migrates onto an active file
 * storage (`dir`/`cifs`/`nfs`) or, when no EFI disk exists, an active `lvmthin`/`lvm` storage.
 */
export function chooseConversionTargetStorage(
  facts: HotcloneHostFacts,
  members: HotcloneVmFacts[],
): ConversionStorageChoice {
  const needsEfiFileStorage = members.some((vm) => vm.disks.some((d) => isEfiDisk(d.key) && hasVolume(d.volume)))
  const activeSupported = facts.storage.filter((s) => s.active && s.supported)
  const byName = new Map(activeSupported.map((s) => [s.name, s]))

  const currentStorages = new Set<string>()
  for (const vm of members) {
    for (const d of vm.disks) {
      if (d.cdrom || !hasVolume(d.volume) || !d.storage) continue
      currentStorages.add(d.storage)
    }
  }

  if (currentStorages.size === 1) {
    const only = [...currentStorages][0]!
    const info = byName.get(only)
    if (info && (!needsEfiFileStorage || isFileStorageType(info.type))) {
      return {
        targetStorage: info.name,
        targetStorageType: info.type,
        migratesStorage: false,
        needsEfiFileStorage,
      }
    }
  }

  const fileStorages = activeSupported.filter((s) => isFileStorageType(s.type))
  if (fileStorages.length > 0) {
    const picked = fileStorages.find((s) => s.name === "local") ?? fileStorages[0]!
    return {
      targetStorage: picked.name,
      targetStorageType: picked.type,
      migratesStorage: currentStorages.size !== 1 || !currentStorages.has(picked.name),
      needsEfiFileStorage,
    }
  }

  if (!needsEfiFileStorage) {
    const blockStorages = activeSupported.filter((s) => !isFileStorageType(s.type))
    const picked = blockStorages.find((s) => s.type === "lvmthin") ?? blockStorages[0]
    if (picked) {
      return {
        targetStorage: picked.name,
        targetStorageType: picked.type,
        migratesStorage: currentStorages.size !== 1 || !currentStorages.has(picked.name),
        needsEfiFileStorage,
      }
    }
  }

  return {
    targetStorage: null,
    targetStorageType: null,
    migratesStorage: false,
    needsEfiFileStorage,
  }
}

export interface ConversionCompatResult extends HotcloneCompatReport {
  targetStorage: string | null
  migratesStorage: boolean
  vmCount: number
  runningVmCount: number
  stoppedVmCount: number
}

/**
 * Eligibility rules for full-cloning an existing range into a fresh `HC*` Hot Clone source.
 * Unlike in-place source readiness, stopped VMs are allowed (they boot after full clone) and
 * disks on unsupported or mixed storage can be migrated onto a compatible active storage.
 * Snapshots on the original range are ignored: `qm clone --full` copies current VM state and
 * does not copy snapshot history onto the new source. Testing mode must still be off.
 */
export function evaluateConversionCompatibility(input: {
  facts: HotcloneHostFacts
  configYaml: string
  sourceRangeId: string
  rangeNumber: number
  plugin: HotclonePluginStatus
  testingEnabled: boolean
  rangeState: string
  dnsPlan?: HotcloneDnsPlan
}): ConversionCompatResult {
  const { facts, configYaml, sourceRangeId, rangeNumber, plugin, testingEnabled, rangeState } = input
  const blockers: HotcloneCompatIssue[] = []
  const warnings: HotcloneCompatIssue[] = []
  const block = (code: string, vm: string | null, message: string) => blockers.push({ code, vm, message })
  const warn = (code: string, vm: string | null, message: string) => warnings.push({ code, vm, message })

  if (!plugin.ready) {
    block("plugin_not_ready", null, plugin.problem ?? "The Hot Clone plugin is not ready on the Ludus host.")
  }
  if (!Number.isInteger(rangeNumber) || rangeNumber < 1 || rangeNumber > 255) {
    block("range_number_invalid", null, `Range number ${rangeNumber} is outside 1-255 and cannot be re-addressed.`)
  }
  if (rangeState !== "SUCCESS") {
    block("range_not_success", null, `The source range state is ${rangeState || "unknown"}, not SUCCESS.`)
  }
  if (testingEnabled) {
    block("testing_mode", null, "Testing mode is on for this range. Turn off testing mode before converting.")
  }

  const parsed = parseHotcloneConfig(configYaml, sourceRangeId)
  for (const err of parsed.errors) block("config_invalid", null, err)
  const hostnameIdRe = new RegExp(escapeRegExp(sourceRangeId), "i")
  for (const cfg of parsed.vms) {
    if (!vmNameHasRangeId(cfg.vmName, sourceRangeId)) {
      block("vm_name_no_range_id", cfg.resolvedName, `The vm_name \`${cfg.vmName}\` does not contain the range ID ${sourceRangeId}.`)
    } else if (!cfg.resolvedName.startsWith(`${sourceRangeId}-`)) {
      block("vm_name_no_range_id", cfg.resolvedName, `The vm_name \`${cfg.vmName}\` must start with ${sourceRangeId}-.`)
    }
    if (!cfg.hostname) {
      block("hostname_missing", cfg.resolvedName, `\`${cfg.resolvedName}\` has no hostname in the range config.`)
    } else if (/\{\{\s*range_id\s*\}\}/i.test(cfg.hostname) || (sourceRangeId && hostnameIdRe.test(cfg.hostname))) {
      block("hostname_has_range_id", cfg.resolvedName, `The hostname of \`${cfg.resolvedName}\` contains the range ID. A clone keeps its hostname.`)
    }
  }
  if (parsed.vms.length > HOTCLONE_MAX_CLONE_VMS) {
    block("too_many_vms", null, `This range has ${parsed.vms.length} VMs. Hot Clone supports at most ${HOTCLONE_MAX_CLONE_VMS}.`)
  }

  const byName = new Map(facts.vms.map((vm) => [vm.name, vm]))
  const configNames = new Set(parsed.vms.map((cfg) => cfg.resolvedName))
  const members: HotcloneVmFacts[] = []
  for (const cfg of parsed.vms) {
    const vm = byName.get(cfg.resolvedName)
    if (!vm) block("vm_missing", cfg.resolvedName, `\`${cfg.resolvedName}\` is in the range config but not in Proxmox.`)
    else members.push(vm)
  }
  for (const vm of facts.vms) {
    if (configNames.has(vm.name) || isRouterVmName(vm.name, parsed.routerName)) continue
    warn("extra_vms", vm.name, `\`${vm.name}\` is in the Proxmox pool but not in range-config.yml. It will not be cloned.`)
  }

  const storageChoice = chooseConversionTargetStorage(facts, members)
  if (members.length > 0 && !storageChoice.targetStorage) {
    block(
      "no_compatible_storage",
      null,
      storageChoice.needsEfiFileStorage
        ? "No active file storage (dir, nfs, or cifs) is available on the host to hold qcow2 EFI disks for the new source."
        : "No active Hot Clone-supported storage is available on the host for the new source.",
    )
  } else if (storageChoice.migratesStorage && storageChoice.targetStorage) {
    warn(
      "storage_migration",
      null,
      `Member disks will be full-cloned onto storage \`${storageChoice.targetStorage}\` for Hot Clone compatibility.`,
    )
  }

  const targetIsFileStorage = isFileStorageType(storageChoice.targetStorageType)
  let runningVmCount = 0
  let stoppedVmCount = 0

  for (const vm of members) {
    const name = vm.name
    if (vm.status === "running") {
      runningVmCount += 1
    } else if (vm.status === "stopped") {
      stoppedVmCount += 1
    } else {
      block("vm_not_running", name, `\`${name}\` is ${vm.status}. VMs must be running or stopped before converting.`)
    }
    if (vm.lock) block("vm_locked", name, `\`${name}\` is locked (${vm.lock}).`)
    if (vm.template) block("vm_template", name, `\`${name}\` is a template.`)
    if (!vm.agentEnabled) {
      block("agent_disabled", name, `Enable the QEMU guest agent on \`${name}\`. Without it the new source cannot be re-addressed.`)
    }
    if (osKindFromOstype(vm.ostype) === "other") {
      block("os_unsupported", name, `\`${name}\` has OS type "${vm.ostype || "unknown"}". Hot Clone can re-address only Linux and Windows guests.`)
    }
    if (vm.disks.some((d) => isTpmDisk(d.key))) {
      block("tpm_state", name, `\`${name}\` has a TPM state disk. pve-hotclone does not clone TPM state.`)
    }
    if (vm.disks.some((d) => d.cdrom && hasVolume(d.volume))) {
      block("cdrom_media", name, `Eject the mounted ISO from \`${name}\`.`)
    }
    const hasRawEfi = vm.disks.some((d) => isEfiDisk(d.key) && hasVolume(d.volume) && d.format !== "qcow2")
    if (hasRawEfi && targetIsFileStorage) {
      warn("efi_disk_converted", name, `\`${name}\` has a non-qcow2 EFI disk that will be converted to qcow2 during full clone.`)
    }
    const offBridge = vm.nics.filter((n) => !rangeBridgeKind(n.bridge, rangeNumber))
    if (offBridge.length > 0) {
      block("nic_bridge", name, `\`${name}\` has NICs off the range bridge: ${offBridge.map((n) => `net${n.index} on ${n.bridge}`).join(", ")}.`)
    }
    const badModel = vm.nics.filter((n) => !isAllowedNicModel(n.model))
    if (badModel.length > 0) {
      block("nic_model", name, `\`${name}\` has NIC models Hot Clone cannot clone: ${badModel.map((n) => `net${n.index} ${n.model}`).join(", ")}.`)
    }
    const dropped = vm.nics.filter((n) => n.extraOptions.length > 0)
    if (dropped.length > 0) {
      warn("nic_options_dropped", name, `The converted source of \`${name}\` loses these NIC options: ${dropped.map((n) => `net${n.index} ${n.extraOptions.join(",")}`).join("; ")}.`)
    }
  }

  if (stoppedVmCount > 0) {
    warn(
      "vms_stopped",
      null,
      `${stoppedVmCount} VM${stoppedVmCount === 1 ? " is" : "s are"} stopped. Full clone will copy and start ${stoppedVmCount === 1 ? "it" : "them"} in the new Hot Clone source.`,
    )
  }

  const dnsPlan = input.dnsPlan ?? deriveDnsPlanFromLudusConfig(configYaml)
  const dcCount = dnsPlan.filter((e) => e.role === "dc").length
  if (dcCount > 1) {
    warn("multi_dc_unverified", null, `This range has ${dcCount} domain controllers. Clones of multi-DC labs are not verified on a host yet.`)
  }

  return {
    ok: blockers.length === 0,
    blockers,
    warnings,
    targetStorage: storageChoice.targetStorage,
    migratesStorage: storageChoice.migratesStorage,
    vmCount: members.length,
    runningVmCount,
    stoppedVmCount,
  }
}

/**
 * `stopped` when every clone member is stopped, `degraded` on any blocker, else `ready`.
 * The caller turns `degraded` into `error` for a source that was never ready (§5.3).
 */
export function sourceStatusFromReport(report: HotcloneCompatReport, facts: HotcloneHostFacts): HotcloneSourceStatus {
  const members = memberFacts(facts)
  if (members.length > 0 && members.every((vm) => vm.status === "stopped")) return "stopped"
  if (report.blockers.length > 0) return "degraded"
  return "ready"
}
