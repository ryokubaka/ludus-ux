const SAFE_NODE = /^[a-zA-Z0-9._-]+$/

export function unwrapPveshJson(raw: string): unknown {
  const j = JSON.parse(raw) as unknown
  if (j && typeof j === "object" && "data" in j) {
    return (j as { data: unknown }).data
  }
  return j
}

export function parseNodeList(raw: string): string[] {
  const j = unwrapPveshJson(raw)
  const arr = Array.isArray(j) ? j : []
  const names: string[] = []
  for (const row of arr) {
    if (!row || typeof row !== "object") continue
    const n = (row as { node?: string }).node
    if (typeof n === "string" && SAFE_NODE.test(n)) names.push(n)
  }
  return names
}

function parseLoad1(loadavg: unknown): number | null {
  if (typeof loadavg === "string") {
    const first = loadavg.trim().split(/\s+/)[0]
    const v = parseFloat(first)
    return Number.isFinite(v) ? v : null
  }
  if (Array.isArray(loadavg) && loadavg.length > 0) {
    const v = parseFloat(String(loadavg[0]))
    return Number.isFinite(v) ? v : null
  }
  return null
}

/** Proxmox returns CPU as a 0–1 fraction (cluster/resources) or occasionally >1 as percent. */
export function fractionToPct(value: unknown): number | null {
  const n =
    typeof value === "number" && Number.isFinite(value)
      ? value
      : typeof value === "string"
        ? parseFloat(value)
        : NaN
  if (!Number.isFinite(n)) return null
  const ratio = n > 1 ? n / 100 : n
  return Math.round(Math.min(1, Math.max(0, ratio)) * 1000) / 10
}

export type NodeResourceSample = {
  cpuPct: number | null
  memPct: number | null
  memBytes: number | null
  maxMemBytes: number | null
  /** Proxmox `maxcpu` (core count). Used to weight a cluster CPU total. */
  maxCpu: number | null
  /** Node root disk used, when `pvesh` reports `disk`. */
  diskBytes?: number | null
  maxDiskBytes?: number | null
  diskPct?: number | null
}

export type ClusterResourceSample = {
  cpuPct: number | null
  memPct: number | null
  memBytes: number | null
  maxMemBytes: number | null
  nodeCount: number
  totalCpus: number | null
  availableMemBytes: number | null
  diskBytes: number | null
  maxDiskBytes: number | null
  diskPct: number | null
}

/** Cluster-wide VM and storage totals from the same `/cluster/resources` payload. */
export type ClusterResourceSummary = {
  runningVms: number
  totalVms: number
  allocatedMemBytes: number
  allocatedCpus: number
  diskBytes: number | null
  maxDiskBytes: number | null
  diskPct: number | null
  /** Storage names the disk totals add up. Absent when they are node root disks. */
  storages?: string[]
}

/** CPU/mem from pvestatd via cluster/resources — reliable unlike /nodes/{node}/status cpu. */
export function parseClusterResourceNodes(raw: string): Map<string, NodeResourceSample> {
  const out = new Map<string, NodeResourceSample>()
  let inner: unknown
  try {
    inner = unwrapPveshJson(raw)
  } catch {
    return out
  }
  const arr = Array.isArray(inner) ? inner : []
  for (const row of arr) {
    if (!row || typeof row !== "object") continue
    const o = row as Record<string, unknown>
    if (o.type !== "node") continue
    const name = typeof o.node === "string" ? o.node : typeof o.name === "string" ? o.name : null
    if (!name || !SAFE_NODE.test(name)) continue

    let memPct: number | null = null
    let memBytes: number | null = null
    let maxMemBytes: number | null = null
    let maxCpu: number | null = null
    let diskBytes: number | null = null
    let maxDiskBytes: number | null = null
    let diskPct: number | null = null
    const maxmem = o.maxmem
    const mem = o.mem
    const maxcpu = o.maxcpu
    const disk = o.disk
    const maxdisk = o.maxdisk
    if (typeof mem === "number" && Number.isFinite(mem) && mem >= 0) memBytes = mem
    if (typeof maxmem === "number" && Number.isFinite(maxmem) && maxmem > 0) maxMemBytes = maxmem
    if (typeof maxcpu === "number" && Number.isFinite(maxcpu) && maxcpu > 0) maxCpu = maxcpu
    if (typeof disk === "number" && Number.isFinite(disk) && disk >= 0) diskBytes = disk
    if (typeof maxdisk === "number" && Number.isFinite(maxdisk) && maxdisk > 0) maxDiskBytes = maxdisk
    if (memBytes != null && maxMemBytes != null && maxMemBytes > 0) {
      memPct = Math.round(Math.min(1, Math.max(0, memBytes / maxMemBytes)) * 1000) / 10
    }
    if (diskBytes != null && maxDiskBytes != null && maxDiskBytes > 0) {
      diskPct = Math.round(Math.min(1, Math.max(0, diskBytes / maxDiskBytes)) * 1000) / 10
    }

    out.set(name, {
      cpuPct: fractionToPct(o.cpu),
      memPct,
      memBytes,
      maxMemBytes,
      maxCpu,
      diskBytes,
      maxDiskBytes,
      diskPct,
    })
  }
  return out
}

function finiteNonNeg(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null
}

function finitePositive(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : null
}

function isTemplateGuest(value: unknown): boolean {
  return value === 1 || value === true || value === "1"
}

function storageHoldsVmImages(content: unknown): boolean {
  if (typeof content !== "string" || !content.trim()) return false
  return content.split(",").some((part) => {
    const token = part.trim().toLowerCase()
    return token === "images" || token === "rootdir"
  })
}

function diskPctOf(used: number | null, max: number | null): number | null {
  if (used == null || max == null || max <= 0) return null
  return Math.round(Math.min(1, Math.max(0, used / max)) * 1000) / 10
}

/**
 * VM counts, allocated guest RAM/CPU, and VM-image storage from the same
 * `pvesh get /cluster/resources` JSON used for node CPU and memory. With
 * `ludusStorage`, the disk totals are that storage only; without it, or when no
 * row has that name, every VM-image storage is added up.
 */
export function parseClusterResourceSummary(raw: string, ludusStorage?: string | null): ClusterResourceSummary {
  const empty: ClusterResourceSummary = {
    runningVms: 0,
    totalVms: 0,
    allocatedMemBytes: 0,
    allocatedCpus: 0,
    diskBytes: null,
    maxDiskBytes: null,
    diskPct: null,
  }
  let inner: unknown
  try {
    inner = unwrapPveshJson(raw)
  } catch {
    return empty
  }
  const arr = Array.isArray(inner) ? inner : []

  let runningVms = 0
  let totalVms = 0
  let allocatedMemBytes = 0
  let allocatedCpus = 0

  let nodeDiskBytes = 0
  let nodeMaxDiskBytes = 0
  let nodeDiskCount = 0

  const storageByKey = new Map<string, { storage: string; diskBytes: number; maxDiskBytes: number }>()

  for (const row of arr) {
    if (!row || typeof row !== "object") continue
    const o = row as Record<string, unknown>

    if (o.type === "qemu") {
      if (isTemplateGuest(o.template)) continue
      totalVms += 1
      if (o.status === "running") runningVms += 1
      const maxmem = finiteNonNeg(o.maxmem)
      const maxcpu = finitePositive(o.maxcpu)
      if (maxmem != null) allocatedMemBytes += maxmem
      if (maxcpu != null) allocatedCpus += maxcpu
      continue
    }

    if (o.type === "node") {
      const diskBytes = finiteNonNeg(o.disk)
      const maxDiskBytes = finitePositive(o.maxdisk)
      if (diskBytes != null && maxDiskBytes != null) {
        nodeDiskBytes += diskBytes
        nodeMaxDiskBytes += maxDiskBytes
        nodeDiskCount += 1
      }
      continue
    }

    if (o.type !== "storage") continue
    if (!storageHoldsVmImages(o.content)) continue
    const status = typeof o.status === "string" ? o.status.toLowerCase() : ""
    if (status && status !== "available" && status !== "unknown") continue
    const diskBytes = finiteNonNeg(o.disk)
    const maxDiskBytes = finitePositive(o.maxdisk)
    if (diskBytes == null || maxDiskBytes == null) continue
    const storage = typeof o.storage === "string" ? o.storage : typeof o.id === "string" ? o.id : null
    if (!storage) continue
    const node = typeof o.node === "string" ? o.node : ""
    const shared = o.shared === 1 || o.shared === true || o.shared === "1"
    const key = shared ? storage : `${node}/${storage}`
    const existing = storageByKey.get(key)
    if (existing && existing.maxDiskBytes === maxDiskBytes && existing.diskBytes === diskBytes) continue
    storageByKey.set(key, { storage, diskBytes, maxDiskBytes })
  }

  let diskBytes: number | null = null
  let maxDiskBytes: number | null = null
  let storages: string[] | undefined
  if (storageByKey.size > 0) {
    const all = [...storageByKey.values()]
    const ludus = all.filter((s) => s.storage === ludusStorage)
    const counted = ludus.length > 0 ? ludus : all
    storages = [...new Set(counted.map((s) => s.storage))].sort()
    diskBytes = 0
    maxDiskBytes = 0
    for (const sample of counted) {
      diskBytes += sample.diskBytes
      maxDiskBytes += sample.maxDiskBytes
    }
  } else if (nodeDiskCount > 0) {
    diskBytes = nodeDiskBytes
    maxDiskBytes = nodeMaxDiskBytes
  }

  return {
    runningVms,
    totalVms,
    allocatedMemBytes,
    allocatedCpus,
    diskBytes,
    maxDiskBytes,
    diskPct: diskPctOf(diskBytes, maxDiskBytes),
    ...(storages ? { storages } : {}),
  }
}

function roundTenth(n: number): number {
  return Math.round(n * 10) / 10
}

/** One cluster total. CPU is weighted by core count. Memory is the sum of used and installed RAM. */
export function consolidateNodeResources(nodes: readonly NodeResourceSample[]): ClusterResourceSample {
  let memBytes = 0
  let maxMemBytes = 0
  let memNodes = 0
  let cpuWeighted = 0
  let cores = 0
  let cpuSum = 0
  let cpuNodes = 0
  let cpuNodesWithCores = 0
  let totalCpus = 0
  let cpuCountNodes = 0
  let diskBytes = 0
  let maxDiskBytes = 0
  let diskNodes = 0

  for (const node of nodes) {
    if (node.memBytes != null && node.maxMemBytes != null && node.maxMemBytes > 0) {
      memBytes += node.memBytes
      maxMemBytes += node.maxMemBytes
      memNodes += 1
    }
    if (node.maxCpu != null && node.maxCpu > 0) {
      totalCpus += node.maxCpu
      cpuCountNodes += 1
    }
    if (node.diskBytes != null && node.maxDiskBytes != null && node.maxDiskBytes > 0) {
      diskBytes += node.diskBytes
      maxDiskBytes += node.maxDiskBytes
      diskNodes += 1
    }
    if (node.cpuPct == null) continue
    cpuSum += node.cpuPct
    cpuNodes += 1
    if (node.maxCpu != null && node.maxCpu > 0) {
      cpuWeighted += (node.cpuPct / 100) * node.maxCpu
      cores += node.maxCpu
      cpuNodesWithCores += 1
    }
  }

  const cpuPct =
    cpuNodes > 0 && cpuNodesWithCores === cpuNodes && cores > 0
      ? roundTenth((cpuWeighted / cores) * 100)
      : cpuNodes > 0
        ? roundTenth(cpuSum / cpuNodes)
        : null
  const memPct = memNodes > 0 && maxMemBytes > 0 ? roundTenth((memBytes / maxMemBytes) * 100) : null

  return {
    cpuPct,
    memPct,
    memBytes: memNodes > 0 ? memBytes : null,
    maxMemBytes: memNodes > 0 ? maxMemBytes : null,
    nodeCount: nodes.length,
    totalCpus: cpuCountNodes > 0 ? totalCpus : null,
    availableMemBytes: memNodes > 0 ? Math.max(0, maxMemBytes - memBytes) : null,
    diskBytes: diskNodes > 0 ? diskBytes : null,
    maxDiskBytes: diskNodes > 0 ? maxDiskBytes : null,
    diskPct: diskNodes > 0 && maxDiskBytes > 0 ? roundTenth((diskBytes / maxDiskBytes) * 100) : null,
  }
}

export function parseNodeStatusLoad(raw: string): number | null {
  let inner: unknown
  try {
    inner = unwrapPveshJson(raw)
  } catch {
    return null
  }
  const o = inner && typeof inner === "object" ? (inner as Record<string, unknown>) : null
  if (!o) return null
  return parseLoad1(o.loadavg)
}
