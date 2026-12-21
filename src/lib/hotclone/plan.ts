/**
 * Clone plan building. Pure (spec §1.4, §3.4, §5.5).
 *
 * No server-only import: the plan is built from host facts and clone members the caller already holds.
 */
import { HOTCLONE_ALLOWED_NIC_MODELS, HOTCLONE_MAX_CLONE_VMS } from "@/lib/hotclone/constants"
import type {
  HotcloneCloneMember,
  HotcloneHostFacts,
  HotcloneNic,
  HotclonePlanDraft,
  HotclonePlanDraftTarget,
  HotclonePlanNet,
  HotcloneVmFacts,
} from "@/lib/hotclone/types"

/** Proxmox-assigned OUI. The helper accepts no other prefix (`^BC:24:11(:[0-9A-F]{2}){3}$`). */
export const HOTCLONE_MAC_PREFIX = "BC:24:11"
/** Most NICs the helper accepts per target. */
export const HOTCLONE_MAX_NICS_PER_VM = 8

const MAC_ATTEMPTS = 4096

function isRangeNumber(n: number): boolean {
  return Number.isInteger(n) && n >= 1 && n <= 9999
}

/** `vmbr<1000+n>` for the classic Linux bridge, `r<n>` for an SDN vnet. Null for anything else. */
export function rangeBridgeKind(bridge: string, rangeNumber: number): "vmbr" | "sdn" | null {
  if (!isRangeNumber(rangeNumber)) return null
  if (bridge === `vmbr${1000 + rangeNumber}`) return "vmbr"
  if (bridge === `r${rangeNumber}`) return "sdn"
  return null
}

export function isAllowedNicModel(model: string): boolean {
  return (HOTCLONE_ALLOWED_NIC_MODELS as readonly string[]).includes(model)
}

/**
 * `vmbr<1000+srcN>` → `vmbr<1000+tgtN>`, `r<srcN>` → `r<tgtN>`. Any other bridge is an error.
 * The VLAN tag is kept. `mac` is empty: `buildPlanDraft` assigns a fresh one.
 */
export function mapNicToTarget(nic: HotcloneNic, srcN: number, tgtN: number): HotclonePlanNet | { error: string } {
  if (!isRangeNumber(srcN) || !isRangeNumber(tgtN)) {
    return { error: `Range numbers must be integers from 1 to 9999 (got ${srcN} and ${tgtN}).` }
  }
  if (!isAllowedNicModel(nic.model)) {
    return { error: `net${nic.index} uses NIC model "${nic.model}", which Hot Clone cannot clone.` }
  }
  const kind = rangeBridgeKind(nic.bridge, srcN)
  if (!kind) {
    return { error: `net${nic.index} is on bridge "${nic.bridge}", not on the source range bridge.` }
  }
  const bridge = kind === "vmbr" ? `vmbr${1000 + tgtN}` : `r${tgtN}`
  const out: HotclonePlanNet = { model: nic.model, bridge, mac: "" }
  if (nic.tag != null) {
    if (!Number.isInteger(nic.tag) || nic.tag < 1 || nic.tag > 4094) {
      return { error: `net${nic.index} has VLAN tag ${nic.tag}, outside 1 to 4094.` }
    }
    out.tag = nic.tag
  }
  return out
}

function defaultRandom(n: number): Uint8Array {
  const bytes = new Uint8Array(n)
  globalThis.crypto.getRandomValues(bytes)
  return bytes
}

function hex2(byte: number): string {
  return (byte & 0xff).toString(16).toUpperCase().padStart(2, "0")
}

/** A fresh `BC:24:11:XX:XX:XX` MAC, upper case, not in `used`. Adds it to `used`. */
export function generateCloneMac(used: Set<string>, random: (n: number) => Uint8Array = defaultRandom): string {
  for (let attempt = 0; attempt < MAC_ATTEMPTS; attempt++) {
    const bytes = random(3)
    if (bytes.length < 3) throw new Error("The random source returned fewer than 3 bytes.")
    const mac = `${HOTCLONE_MAC_PREFIX}:${hex2(bytes[0]!)}:${hex2(bytes[1]!)}:${hex2(bytes[2]!)}`
    if (used.has(mac) || used.has(mac.toLowerCase())) continue
    used.add(mac)
    return mac
  }
  throw new Error("Could not find an unused MAC address.")
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

function rangeTokenRegExp(rangeId: string, flags: string): RegExp {
  return new RegExp(`(?<![A-Za-z0-9])${escapeRegExp(rangeId)}(?![A-Za-z0-9])`, flags)
}

/** True when `text` holds `rangeId` with no letter or digit directly before or after it. */
export function containsRangeToken(text: string, rangeId: string): boolean {
  if (!rangeId) return false
  return rangeTokenRegExp(rangeId, "").test(text)
}

/** Replaces `sourceRangeId` where it is not preceded or followed by `[A-Za-z0-9]`. */
export function rewriteRangeToken(text: string, sourceRangeId: string, targetRangeId: string): string {
  if (!sourceRangeId || !text) return text
  return text.replace(rangeTokenRegExp(sourceRangeId, "g"), () => targetRangeId)
}

/** Null when the source VM name does not contain the source range ID as a whole token. */
export function targetVmName(sourceVmName: string, sourceRangeId: string, targetRangeId: string): string | null {
  if (!containsRangeToken(sourceVmName, sourceRangeId)) return null
  return rewriteRangeToken(sourceVmName, sourceRangeId, targetRangeId)
}

/** The storage the target disks go to: the first non-cdrom disk of the first member that has one. */
function targetStorage(vms: HotcloneVmFacts[]): string | null {
  for (const vm of vms) {
    for (const disk of vm.disks) {
      if (!disk.cdrom && disk.storage) return disk.storage
    }
  }
  return null
}

/**
 * Draft for `hotclone-clone-start`. Throws when a member cannot be planned; `evaluateSourceCompatibility`
 * reports each of these cases as a blocker first, so a throw here means the facts changed under the caller.
 */
export function buildPlanDraft(input: {
  facts: HotcloneHostFacts; members: HotcloneCloneMember[]
  sourceRangeId: string; targetRangeId: string; srcN: number; tgtN: number
  /** Override target storage (used by source conversion when migrating onto compatible storage). */
  storageOverride?: string
}): { draft: HotclonePlanDraft; macsBySourceVmid: Record<number, string[]> } {
  const { facts, members, sourceRangeId, targetRangeId, srcN, tgtN, storageOverride } = input
  if (members.length === 0) throw new Error("The clone set is empty.")
  if (members.length > HOTCLONE_MAX_CLONE_VMS) {
    throw new Error(`The clone set has ${members.length} VMs. Hot Clone clones at most ${HOTCLONE_MAX_CLONE_VMS}.`)
  }

  const byVmid = new Map(facts.vms.map((vm) => [vm.vmid, vm]))
  const used = new Set<string>()
  for (const vm of facts.vms) {
    for (const nic of vm.nics) if (nic.mac) used.add(nic.mac.toUpperCase())
  }

  const seen = new Set<number>()
  const memberVms: HotcloneVmFacts[] = []
  for (const member of members) {
    if (seen.has(member.sourceVmid)) throw new Error(`VM ${member.sourceVmid} is in the clone set twice.`)
    seen.add(member.sourceVmid)
    const vm = byVmid.get(member.sourceVmid)
    if (!vm) throw new Error(`VM ${member.sourceVmid} (${member.sourceVmName}) is not in the source range facts.`)
    memberVms.push(vm)
  }

  const storage = storageOverride?.trim() || targetStorage(memberVms)
  if (!storage) throw new Error("No member has a disk on a storage, so there is no target storage.")

  const targets: HotclonePlanDraftTarget[] = []
  const macsBySourceVmid: Record<number, string[]> = {}
  for (const vm of memberVms) {
    const name = targetVmName(vm.name, sourceRangeId, targetRangeId)
    if (!name) throw new Error(`VM name "${vm.name}" does not contain the source range ID ${sourceRangeId}.`)
    const nics = [...vm.nics].sort((a, b) => a.index - b.index)
    if (nics.length === 0) throw new Error(`${vm.name} has no network device.`)
    if (nics.length > HOTCLONE_MAX_NICS_PER_VM) {
      throw new Error(`${vm.name} has ${nics.length} network devices. Hot Clone clones at most ${HOTCLONE_MAX_NICS_PER_VM}.`)
    }
    const net: HotclonePlanNet[] = []
    for (const nic of nics) {
      const mapped = mapNicToTarget(nic, srcN, tgtN)
      if ("error" in mapped) throw new Error(`${vm.name}: ${mapped.error}`)
      net.push({ ...mapped, mac: generateCloneMac(used) })
    }
    macsBySourceVmid[vm.vmid] = net.map((n) => n.mac)
    targets.push({
      source_vmid: vm.vmid,
      name,
      description: rewriteRangeToken(vm.description, sourceRangeId, targetRangeId),
      net,
    })
  }

  return { draft: { version: 1, node: facts.node, storage, targets }, macsBySourceVmid }
}
