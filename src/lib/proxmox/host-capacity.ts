/**
 * Pure host-capacity helpers for deploy screens.
 *
 * Range YAML estimates include the Ludus range router. Capacity status is
 * based on remaining host RAM after the requested deploy.
 */

import yaml from "js-yaml"
import { formatByteSize } from "@/lib/proxmox/ludus-storage"
import type { HostResourcesPayload } from "@/lib/proxmox/host-resources"
import { consolidateNodeResources } from "@/lib/proxmox/proxmox-node-metrics-parse"

const GIB = 1024 ** 3
const ROUTER_RAM_GB = 0.5
const ROUTER_CPUS = 1
const TIGHT_REMAINING_GIB = 4
const TIGHT_REMAINING_FRACTION = 0.15
const INSUFFICIENT_REMAINING_GIB = 1

export type RangeConfigResources = {
  ramGb: number
  cpus: number
  vmCount: number
}

export type HostCapacityStatus = "ok" | "tight" | "insufficient" | "unknown"

export type HostCapacityRequired = {
  ramGb: number
  cpus?: number
  vmCount?: number
  multiplier?: number
}

export type HostCapacityEvaluation = {
  status: HostCapacityStatus
  requiredRamGb: number
  requiredCpus: number
  availableRamGb: number | null
  totalRamGb: number | null
  remainingRamGb: number | null
  totalCpus: number | null
  cpuPct: number | null
  freeDiskGb: number | null
  totalDiskGb: number | null
  headline: string
  detail: string
}

function numericField(value: unknown): number | null {
  const n = typeof value === "number" ? value : typeof value === "string" ? Number(value) : NaN
  return Number.isFinite(n) && n > 0 ? n : null
}

function bytesToGb(bytes: number | null | undefined): number | null {
  if (bytes == null || !Number.isFinite(bytes)) return null
  return bytes / GIB
}

function formatGb(value: number): string {
  return value >= 10 ? value.toFixed(0) : value.toFixed(1)
}

/**
 * Sum `ram_gb` and `cpus` from `ludus:` VMs. When the config has VMs, add
 * 0.5 GiB and 1 vCPU for the Ludus range router.
 */
export function estimateRangeConfigResources(configYaml: string): RangeConfigResources | null {
  try {
    const doc = yaml.load(configYaml) as { ludus?: unknown } | null
    if (!doc || typeof doc !== "object" || !Array.isArray(doc.ludus)) return null
    let ramGb = 0
    let cpus = 0
    let vmCount = 0
    for (const vm of doc.ludus) {
      if (!vm || typeof vm !== "object") continue
      vmCount += 1
      const ram = numericField((vm as { ram_gb?: unknown }).ram_gb)
      const cpu = numericField((vm as { cpus?: unknown }).cpus)
      if (ram != null) ramGb += ram
      if (cpu != null) cpus += cpu
    }
    if (vmCount > 0) {
      ramGb += ROUTER_RAM_GB
      cpus += ROUTER_CPUS
    }
    return { ramGb, cpus, vmCount }
  } catch {
    return null
  }
}

function unknownEvaluation(requiredRamGb: number, requiredCpus: number): HostCapacityEvaluation {
  return {
    status: "unknown",
    requiredRamGb,
    requiredCpus,
    availableRamGb: null,
    totalRamGb: null,
    remainingRamGb: null,
    totalCpus: null,
    cpuPct: null,
    freeDiskGb: null,
    totalDiskGb: null,
    headline: "Host memory is unavailable",
    detail: "LUX could not read current Proxmox host RAM, so this deploy cannot be checked against free memory.",
  }
}

export function evaluateHostCapacity(
  payload: HostResourcesPayload | null | undefined,
  required: HostCapacityRequired,
): HostCapacityEvaluation {
  const multiplier = required.multiplier != null && required.multiplier > 0 ? required.multiplier : 1
  const requiredRamGb = Math.max(0, required.ramGb) * multiplier
  const requiredCpus = Math.max(0, required.cpus ?? 0) * multiplier

  if (!payload || !Array.isArray(payload.nodes) || payload.nodes.length === 0) {
    return unknownEvaluation(requiredRamGb, requiredCpus)
  }

  const cluster = consolidateNodeResources(payload.nodes)
  const availableRamGb = bytesToGb(cluster.availableMemBytes)
  const totalRamGb = bytesToGb(cluster.maxMemBytes)
  if (availableRamGb == null || totalRamGb == null || totalRamGb <= 0) {
    return unknownEvaluation(requiredRamGb, requiredCpus)
  }

  const remainingRamGb = availableRamGb - requiredRamGb
  const summary = payload.summary
  const diskBytes = summary?.diskBytes ?? cluster.diskBytes
  const maxDiskBytes = summary?.maxDiskBytes ?? cluster.maxDiskBytes
  const totalDiskGb = bytesToGb(maxDiskBytes)
  const usedDiskGb = bytesToGb(diskBytes)
  const freeDiskGb =
    totalDiskGb != null && usedDiskGb != null ? Math.max(0, totalDiskGb - usedDiskGb) : null

  let status: HostCapacityStatus = "ok"
  if (requiredRamGb > availableRamGb || remainingRamGb < INSUFFICIENT_REMAINING_GIB) {
    status = "insufficient"
  } else if (remainingRamGb < TIGHT_REMAINING_GIB || remainingRamGb < totalRamGb * TIGHT_REMAINING_FRACTION) {
    status = "tight"
  }

  const need = `${formatGb(requiredRamGb)} GiB RAM${requiredCpus > 0 ? ` and ${requiredCpus} vCPU` : ""}`
  const have = `${formatGb(availableRamGb)} GiB free of ${formatGb(totalRamGb)} GiB`
  const disk =
    freeDiskGb != null && totalDiskGb != null
      ? ` ${formatByteSize(freeDiskGb * GIB)} disk free of ${formatByteSize(totalDiskGb * GIB)}.`
      : ""

  let headline: string
  let detail: string
  switch (status) {
    case "ok":
      headline = "Host has enough memory for this deploy"
      detail = `Needs ${need}. ${have} now; about ${formatGb(remainingRamGb)} GiB would remain.${disk}`
      break
    case "tight":
      headline = "Host memory will be tight after this deploy"
      detail = `Needs ${need}. ${have} now; about ${formatGb(Math.max(0, remainingRamGb))} GiB would remain.${disk}`
      break
    case "insufficient":
      headline = "Not enough host memory for this deploy"
      detail = `Needs ${need}. ${have} now.${disk}`
      break
    default: {
      const _exhaustive: never = status
      throw new Error(`Unhandled host capacity status: ${_exhaustive}`)
    }
  }

  return {
    status,
    requiredRamGb,
    requiredCpus,
    availableRamGb,
    totalRamGb,
    remainingRamGb,
    totalCpus: cluster.totalCpus,
    cpuPct: cluster.cpuPct,
    freeDiskGb,
    totalDiskGb,
    headline,
    detail,
  }
}
