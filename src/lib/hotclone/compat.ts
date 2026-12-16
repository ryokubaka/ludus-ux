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
    const notCloneable = vm.disks.filter((d) => {
      if (d.cdrom || !hasVolume(d.volume)) return false
      if (d.format === "qcow2") return false
      if (d.format === "raw" && !isEfiDisk(d.key) && !isTpmDisk(d.key)) return false
      return true
    })
    if (notCloneable.length > 0) {
      block("disk_not_qcow2", name, `\`${name}\` has disks Hot Clone cannot clone: ${notCloneable.map((d) => `${d.key} (${d.format})`).join(", ")}. Raw VM disks are cloned. EFI and TPM disks must be qcow2.`)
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
