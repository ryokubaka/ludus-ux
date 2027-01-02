/**
 * Which Proxmox storage Ludus puts VM disks on, and how to print its size.
 *
 * A host often has other stores that accept VM images (a CIFS share, say), so
 * their sum is not what Ludus can use. Ludus builds every template on its
 * `proxmox_vm_storage_pool` and keeps them in the `SHARED` pool, so a template's
 * own disks name that storage.
 */

import { unwrapPveshJson } from "@/lib/proxmox/proxmox-node-metrics-parse"

const LUDUS_TEMPLATE_POOL = "SHARED"

/** VM IDs whose disks are worth reading: Ludus templates first, then other pooled VMs. */
export function ludusStorageProbeVmids(clusterResourcesJson: string, limit = 3): number[] {
  let rows: unknown
  try {
    rows = unwrapPveshJson(clusterResourcesJson)
  } catch {
    return []
  }
  const guests: Array<{ vmid: number; rank: number }> = []
  for (const row of Array.isArray(rows) ? rows : []) {
    const o = (row ?? {}) as Record<string, unknown>
    if (o.type !== "qemu" || typeof o.vmid !== "number" || typeof o.pool !== "string" || !o.pool) continue
    const template = o.template === 1 || o.template === true
    guests.push({ vmid: o.vmid, rank: o.pool === LUDUS_TEMPLATE_POOL && template ? 0 : 1 })
  }
  return guests
    .sort((a, b) => a.rank - b.rank || a.vmid - b.vmid)
    .slice(0, limit)
    .map((g) => g.vmid)
}

/** Storage names holding the disks in `qm config` output. CD-ROMs live on the ISO store. */
export function vmDiskStorages(qmConfig: string): string[] {
  const names: string[] = []
  for (const line of qmConfig.split("\n")) {
    const disk = /^(?:scsi|virtio|sata|ide|efidisk|tpmstate)\d+:\s*([A-Za-z][\w.-]*):(.*)$/.exec(line.trim())
    if (disk && !/media=cdrom/.test(disk[2]!)) names.push(disk[1]!)
  }
  return names
}

export function mostCommon(names: readonly string[]): string | null {
  const counts = new Map<string, number>()
  for (const name of names) counts.set(name, (counts.get(name) ?? 0) + 1)
  return [...counts].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null
}

/** Binary units, so a value stays short: `512 GiB`, `1.67 TiB`. */
export function formatByteSize(bytes: number): string {
  const units = ["B", "KiB", "MiB", "GiB", "TiB", "PiB"]
  let value = Math.max(0, bytes)
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024
    unit += 1
  }
  const digits = unit === 0 || value >= 100 ? 0 : value >= 10 ? 1 : 2
  return `${value.toFixed(digits)} ${units[unit]}`
}
