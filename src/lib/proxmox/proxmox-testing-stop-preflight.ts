/**
 * Proxmox helpers for Ludus testing-mode EFI / snapshot safety:
 * - Before testing **start**: enroll UEFI 2023 certs (`ms-cert=2023k`) on EFI disks
 *   that lack them, then snapshot — otherwise Proxmox rollback fails later
 *   (see badsectorlabs/ludus-source-bsl#3).
 * - Manual rescue: rollback / enroll shells (do NOT pre-rollback before Ludus stop).
 */

import { ludusRequest } from "@/lib/ludus/ludus-client"
import {
  isLudusRangeRouterVmName,
  isLudusVmRunning,
  snapshotTargetProxmoxIdsExcludingRouter,
} from "@/lib/ludus/ludus-range-router-vm"
import { sshExec } from "@/lib/ssh/proxmox-ssh"
import { requireProxmoxSsh, type ProxmoxSshCredentials } from "@/lib/ssh/root-ssh-auth"
import {
  clearTestingStopEfiCache,
  fingerprintRangeVmids,
  resolveTestingStopEfiCache,
  setTestingStopEfiCache,
} from "@/lib/testing/testing-stop-efi-cache"
import { extractArray } from "@/lib/core/utils"
import type { RangeAccessEntry, RangeObject, VMObject } from "@/lib/core/types"
import { logWarn } from "@/lib/logs/log-safe"

/** Snapshot name Ludus creates on testing start (Ansible `snapshot-management.yml`). */
export const LUDUS_TESTING_CLEAN_SNAPSHOT = "ludus_automated_clean_snapshot"

export type EfiEnrollCandidate = {
  vmid: number
  name: string
  node: string
}

export type TestingStopPreflightPreview = {
  ok: boolean
  error?: string
  /** VMs that need power-off + `qm enroll-efi-keys` before testing-start snapshot. */
  candidates: EfiEnrollCandidate[]
  /** True when result came from SQLite cache (same range VM set). */
  cached?: boolean
  vmFingerprint?: string
}

export type TestingStopPreflightResult = {
  attempted: boolean
  skippedReason?: string
  /** VMIDs that were targeted. */
  vmids: number[]
  enrolled: number[]
  rolledBack: number[]
  errors: string[]
}

/** Result of EFI enroll before Ludus `PUT /testing/start`. */
export type TestingStartEfiEnrollResult = {
  attempted: boolean
  /** When true, caller must abort testing_start (do not call Ludus). */
  fatal: boolean
  skippedReason?: string
  vmids: number[]
  enrolled: number[]
  errors: string[]
  candidates: EfiEnrollCandidate[]
}

type ClusterVmResource = {
  vmid?: number | string
  node?: string
  type?: string
}

/** Parse `pvesh get /cluster/resources --type vm` JSON into vmid → node. */
export function parseClusterVmidNodeMap(jsonText: string): Map<number, string> {
  const map = new Map<number, string>()
  let data: unknown
  try {
    data = JSON.parse(jsonText)
  } catch {
    return map
  }
  if (!Array.isArray(data)) return map
  for (const raw of data) {
    const item = raw as ClusterVmResource
    if (item.type && item.type !== "qemu") continue
    const id = typeof item.vmid === "number" ? item.vmid : Number(item.vmid)
    if (!Number.isFinite(id) || !item.node) continue
    map.set(id, String(item.node))
  }
  return map
}

/**
 * True when `qm config` shows an EFI disk that still lacks Microsoft 2023 UEFI certs.
 * Proxmox warns: EFI disk without 'ms-cert=2023k'.
 */
export function efiDiskNeedsMsCert2023(qmConfig: string): boolean {
  if (!qmConfig.trim()) return false
  const hasEfi = /^efidisk\d*:/im.test(qmConfig)
  if (!hasEfi) return false
  // Already enrolled — any efidisk line containing ms-cert=2023k
  if (/^efidisk\d*:.*ms-cert=2023k/im.test(qmConfig)) return false
  if (/\bms-cert=2023k\b/i.test(qmConfig)) return false
  return true
}

function assertSafeSnapname(snapname: string): string {
  if (!/^[A-Za-z0-9_.:-]+$/.test(snapname)) {
    throw new Error(`invalid snapname: ${snapname}`)
  }
  return snapname
}

function assertSafeNode(node: string): string {
  if (!/^[A-Za-z0-9._-]+$/.test(node)) {
    throw new Error(`invalid node: ${node}`)
  }
  return node
}

function assertSafeVmid(vmid: number): number {
  const id = Math.trunc(vmid)
  if (!Number.isFinite(id) || id <= 0) throw new Error(`invalid vmid: ${vmid}`)
  return id
}

/** Shell: dump qm config for one VM (read-only; no stop). */
export function buildQmConfigShell(vmid: number): readonly string[] {
  const id = assertSafeVmid(vmid)
  return ["qm-config", String(id)]
}

/**
 * Manual/rescue: stop + rollback testing snapshot only.
 * Do NOT call before Ludus — pre-rollback makes `proxmox_snap` return `changed=false`.
 * Do NOT enroll here — `qm rollback` restores the old EFI disk and wipes `ms-cert=2023k`.
 */
export function buildTestingStopVmRollbackShell(
  vmid: number,
  node: string,
  snapname: string,
): readonly string[] {
  const id = assertSafeVmid(vmid)
  const n = assertSafeNode(node)
  const snap = assertSafeSnapname(snapname)
  return ["testing-rollback", String(id), n, snap]
}

/**
 * Enroll UEFI 2023 certs (VM must be stopped). Leaves VM stopped.
 * Prefer {@link buildTestingStartEfiEnrollShell} before testing start (optional restart).
 */
export function buildTestingStopVmEnrollShell(vmid: number, node: string): readonly string[] {
  const id = assertSafeVmid(vmid)
  const n = assertSafeNode(node)
  return ["testing-enroll", String(id), n, "0"]
}

/**
 * Before testing-start snapshot: shutdown → `qm enroll-efi-keys` → verify → optional start.
 */
export function buildTestingStartEfiEnrollShell(
  vmid: number,
  node: string,
  opts: { restart: boolean },
): readonly string[] {
  const id = assertSafeVmid(vmid)
  const n = assertSafeNode(node)
  return ["testing-enroll", String(id), n, opts.restart ? "1" : "0"]
}

/** @deprecated Use buildTestingStopVmRollbackShell + buildTestingStopVmEnrollShell */
export function buildTestingStopVmPrepShell(
  vmid: number,
  node: string,
  snapname: string,
): readonly string[] {
  return buildTestingStopVmRollbackShell(vmid, node, snapname)
}

async function sshRun(creds: ProxmoxSshCredentials, command: string | readonly string[]): Promise<string> {
  return sshExec(creds.sshHost, creds.sshPort, creds.sshUser, creds.sshPass, command)
}

async function mapPool<T, R>(
  items: T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return []
  const out: R[] = new Array(items.length)
  let next = 0
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const idx = next++
      out[idx] = await fn(items[idx])
    }
  })
  await Promise.all(workers)
  return out
}

function proxmoxIdForVm(vm: VMObject): number | null {
  const raw = vm.proxmoxID ?? vm.ID
  const id = typeof raw === "number" ? raw : Number(raw)
  return Number.isInteger(id) && id > 0 ? id : null
}

function vmLabel(vm: VMObject): string {
  return (vm.name || vm.vmName || `VM ${proxmoxIdForVm(vm) ?? "?"}`).trim()
}

function extractMatchingRange(data: unknown, wantRangeId: string): { range: RangeObject; idMatched: boolean } | null {
  if (!data || typeof data !== "object") return null
  const unwrapped =
    !Array.isArray(data) && "result" in data && (data as { result?: unknown }).result && typeof (data as { result?: unknown }).result === "object"
      ? (data as { result: unknown }).result
      : data

  if (Array.isArray(unwrapped)) {
    const match = unwrapped.find((row) => {
      if (!row || typeof row !== "object") return false
      const r = row as Record<string, unknown>
      return String(r.rangeID ?? r.RangeID ?? "").trim() === wantRangeId
    })
    if (!match) return null
    return { range: match as RangeObject, idMatched: true }
  }

  const obj = unwrapped as Record<string, unknown>
  if (typeof obj.error === "string" && obj.error.trim()) return null
  const returnedId = String(obj.rangeID ?? obj.RangeID ?? "").trim()
  if (returnedId) {
    if (returnedId !== wantRangeId) return null
    return { range: obj as unknown as RangeObject, idMatched: true }
  }
  return { range: obj as unknown as RangeObject, idMatched: false }
}

async function fetchRangeVms(
  rangeId: string,
  apiKey: string,
  userOverride?: string,
): Promise<VMObject[]> {
  const rid = rangeId.trim()
  const key = apiKey.trim()
  if (!rid) throw new Error("rangeId is required")
  if (!key) throw new Error("API key is required")

  const result = await ludusRequest<unknown>(
    `/range?rangeID=${encodeURIComponent(rid)}`,
    { apiKey: key, userOverride },
  )
  // Fail closed when Ludus denies or cannot verify access to this range so
  // callers never fall through to another tenant's SQLite EFI cache or Proxmox VMs.
  if (result.error || result.status < 200 || result.status >= 300 || result.data == null) {
    throw new Error(result.error || `Range ${rid} is not accessible (HTTP ${result.status})`)
  }

  const extracted = extractMatchingRange(result.data, rid)
  if (!extracted) {
    throw new Error(`Range ${rid} is not accessible`)
  }
  if (!extracted.idMatched) {
    // If the payload omitted rangeID, verify membership in /ranges/accessible.
    const accRes = await ludusRequest<unknown>("/ranges/accessible", {
      apiKey: key,
      userOverride,
    })
    if (accRes.error || accRes.status < 200 || accRes.status >= 300 || accRes.data == null) {
      throw new Error(`Range ${rid} is not accessible`)
    }
    const entries = extractArray<RangeAccessEntry>(accRes.data)
    if (!entries.some((e) => (e?.rangeID ?? "").trim() === rid)) {
      throw new Error(`Range ${rid} is not accessible`)
    }
  }

  return extracted.range.VMs ?? extracted.range.vms ?? []
}

async function resolveVmidNodes(
  creds: ProxmoxSshCredentials,
  vmids: number[],
): Promise<Map<number, string>> {
  const json = await sshRun(creds, ["pvesh", "get", "/cluster/resources", "--type", "vm", "--output-format", "json"])
  const map = parseClusterVmidNodeMap(json)
  const missing = vmids.filter((id) => !map.has(id))
  if (missing.length === 0) return map

  const nodesJson = await sshRun(creds, ["pvesh", "get", "/nodes", "--output-format", "json"])
  let fallback = "localhost"
  try {
    const nodes = JSON.parse(nodesJson) as Array<{ node?: string }>
    if (nodes[0]?.node) fallback = nodes[0].node
  } catch {
    /* keep localhost */
  }
  for (const id of missing) map.set(id, fallback)
  return map
}

/** One entry per Proxmox VMID (Ludus may list the same VM twice). */
export function dedupeEfiEnrollCandidates(
  candidates: EfiEnrollCandidate[],
): EfiEnrollCandidate[] {
  const byId = new Map<number, EfiEnrollCandidate>()
  for (const c of candidates) {
    if (!Number.isFinite(c.vmid) || c.vmid <= 0) continue
    if (!byId.has(c.vmid)) byId.set(c.vmid, c)
  }
  return [...byId.values()].sort((a, b) => a.vmid - b.vmid)
}

/**
 * Probe range VMs over SSH; return those whose EFI disk needs `ms-cert=2023k`.
 * Read-only — does not stop VMs. Results cached in SQLite until the range VM set changes.
 */
export async function listTestingStopEfiEnrollCandidates(opts: {
  rangeId: string
  apiKey: string
  userOverride?: string
  /** Skip SQLite cache (e.g. after enroll). */
  forceRefresh?: boolean
}): Promise<TestingStopPreflightPreview> {
  let vms: VMObject[]
  try {
    vms = await fetchRangeVms(opts.rangeId, opts.apiKey, opts.userOverride)
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
      candidates: [],
    }
  }

  const vmids = snapshotTargetProxmoxIdsExcludingRouter(vms)
  const vmFingerprint = fingerprintRangeVmids(vmids)

  if (!opts.forceRefresh) {
    const cached = resolveTestingStopEfiCache(opts.rangeId, vmFingerprint)
    if (cached) {
      return {
        ok: true,
        candidates: dedupeEfiEnrollCandidates(cached.candidates),
        cached: true,
        vmFingerprint: cached.vmFingerprint,
      }
    }
  }

  // Empty VM list from Ludus is usually a transient API glitch — do not wipe cache.
  if (vmids.length === 0 && !opts.forceRefresh) {
    const cached = resolveTestingStopEfiCache(opts.rangeId, "")
    if (cached) {
      return {
        ok: true,
        candidates: dedupeEfiEnrollCandidates(cached.candidates),
        cached: true,
        vmFingerprint: cached.vmFingerprint,
      }
    }
  }

  const ssh = requireProxmoxSsh()
  if (!ssh.ok) {
    // Prefer last good cache over failing the notice open
    const cached = resolveTestingStopEfiCache(opts.rangeId, vmFingerprint)
    if (cached) {
      return {
        ok: true,
        candidates: dedupeEfiEnrollCandidates(cached.candidates),
        cached: true,
        vmFingerprint: cached.vmFingerprint,
      }
    }
    return { ok: false, error: ssh.error, candidates: [], vmFingerprint }
  }

  // Dedupe Ludus VM list by proxmox ID before probing
  const targetsById = new Map<number, VMObject>()
  for (const vm of vms) {
    const label = vm.name || vm.vmName || ""
    if (isLudusRangeRouterVmName(label)) continue
    const id = proxmoxIdForVm(vm)
    if (id == null) continue
    if (!targetsById.has(id)) targetsById.set(id, vm)
  }

  if (targetsById.size === 0) {
    // Do not overwrite a prior good cache with [] (empty Ludus VM list glitch).
    const cached = resolveTestingStopEfiCache(opts.rangeId, "")
    if (cached && cached.candidates.length > 0) {
      return {
        ok: true,
        candidates: dedupeEfiEnrollCandidates(cached.candidates),
        cached: true,
        vmFingerprint: cached.vmFingerprint,
      }
    }
    setTestingStopEfiCache(opts.rangeId, vmFingerprint, [])
    return { ok: true, candidates: [], cached: false, vmFingerprint }
  }

  let nodeMap: Map<number, string>
  try {
    nodeMap = await resolveVmidNodes(ssh.creds, [...targetsById.keys()])
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
      candidates: [],
      vmFingerprint,
    }
  }

  const probed = await mapPool(
    [...targetsById.entries()],
    6,
    async ([vmid, vm]) => {
      try {
        const cfg = await sshRun(ssh.creds, buildQmConfigShell(vmid))
        if (!efiDiskNeedsMsCert2023(cfg)) return null
        return {
          vmid,
          name: vmLabel(vm),
          node: nodeMap.get(vmid) || "localhost",
        } satisfies EfiEnrollCandidate
      } catch (err) {
        console.warn(
          `[testing-efi-preflight] qm config ${vmid} failed:`,
          err instanceof Error ? err.message : err,
        )
        return null
      }
    },
  )
  const candidates = probed.filter((row): row is EfiEnrollCandidate => row != null)

  const unique = dedupeEfiEnrollCandidates(candidates)
  setTestingStopEfiCache(opts.rangeId, vmFingerprint, unique)
  return { ok: true, candidates: unique, cached: false, vmFingerprint }
}

async function loadEfiCandidates(opts: {
  rangeId: string
  apiKey: string
  userOverride?: string
}): Promise<TestingStopPreflightPreview> {
  return listTestingStopEfiEnrollCandidates({
    ...opts,
    forceRefresh: true,
  })
}

/**
 * Before Ludus testing start: enroll `ms-cert=2023k` on needy EFI disks so the
 * clean snapshot includes updated UEFI certs (required for later rollback).
 * On verify failure sets `fatal: true` — caller must not call Ludus start.
 */
export async function runTestingStartEfiEnrollPreflight(opts: {
  rangeId: string
  apiKey: string
  userOverride?: string
}): Promise<TestingStartEfiEnrollResult> {
  const empty = (extra: Partial<TestingStartEfiEnrollResult> = {}): TestingStartEfiEnrollResult => ({
    attempted: false,
    fatal: false,
    vmids: [],
    enrolled: [],
    errors: [],
    candidates: [],
    ...extra,
  })

  let vms: VMObject[]
  try {
    vms = await fetchRangeVms(opts.rangeId, opts.apiKey, opts.userOverride)
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    return empty({ fatal: true, skippedReason: msg, errors: [msg] })
  }

  const preview = await listTestingStopEfiEnrollCandidates({
    rangeId: opts.rangeId,
    apiKey: opts.apiKey,
    userOverride: opts.userOverride,
    forceRefresh: true,
  })

  if (!preview.ok) {
    // No candidates known (e.g. Proxmox SSH unset) — do not block start.
    // When candidates exist we require SSH below and abort on enroll failure.
    const msg = preview.error || "EFI disk probe failed"
    logWarn(`[testing-start-efi] skip for ${opts.rangeId}: ${msg}`)
    return empty({ skippedReason: msg, errors: [msg] })
  }

  const candidates = dedupeEfiEnrollCandidates(preview.candidates)
  if (candidates.length === 0) {
    return empty({ skippedReason: "no VMs need EFI enroll", candidates })
  }

  const ssh = requireProxmoxSsh()
  if (!ssh.ok) {
    return empty({
      fatal: true,
      skippedReason: ssh.error,
      errors: [ssh.error],
      candidates,
      vmids: candidates.map((c) => c.vmid),
    })
  }

  const runningById = new Map<number, boolean>()
  for (const vm of vms) {
    const id = proxmoxIdForVm(vm)
    if (id == null) continue
    if (!runningById.has(id)) runningById.set(id, isLudusVmRunning(vm))
  }

  const enrolled: number[] = []
  const errors: string[] = []
  const vmids = candidates.map((c) => c.vmid)

  for (const c of candidates) {
    const restart = runningById.get(c.vmid) === true
    try {
      const script = buildTestingStartEfiEnrollShell(c.vmid, c.node, { restart })
      const out = await sshRun(ssh.creds, script)
      if (/ms-cert=2023k ok/i.test(out)) {
        enrolled.push(c.vmid)
        console.log(
          `[testing-start-efi] enroll vmid=${c.vmid} (${c.name}) ok restart=${restart ? 1 : 0}`,
        )
      } else {
        const msg = `vmid ${c.vmid}: enroll ran but ms-cert=2023k not in qm config`
        console.warn(`[testing-start-efi] ${msg}`)
        errors.push(msg)
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      console.warn(`[testing-start-efi] enroll vmid=${c.vmid} failed: ${msg}`)
      errors.push(`vmid ${c.vmid}: ${msg}`)
    }
  }

  if (enrolled.length > 0) {
    clearTestingStopEfiCache(opts.rangeId)
  }

  const fatal = errors.length > 0 || enrolled.length < candidates.length
  return {
    attempted: true,
    fatal,
    vmids,
    enrolled,
    errors:
      fatal && errors.length === 0
        ? [`EFI enroll incomplete: ${enrolled.length}/${candidates.length} succeeded`]
        : errors,
    candidates,
  }
}

/**
 * Manual/rescue only: stop + `qm rollback` for EFI-needy VMs.
 * Do NOT call before Ludus testing stop — pre-rollback makes `proxmox_snap`
 * return `changed=false`. Prefer enroll-before-snapshot via
 * {@link runTestingStartEfiEnrollPreflight}.
 */
export async function runTestingStopProxmoxPreflight(opts: {
  rangeId: string
  apiKey: string
  userOverride?: string
  snapname?: string
}): Promise<TestingStopPreflightResult> {
  const snapname = opts.snapname ?? LUDUS_TESTING_CLEAN_SNAPSHOT
  const preview = await loadEfiCandidates(opts)

  if (!preview.ok) {
    console.warn(
      `[testing-stop-preflight] skip rollback prep for ${opts.rangeId}: ${preview.error}`,
    )
    return {
      attempted: false,
      skippedReason: preview.error,
      vmids: [],
      enrolled: [],
      rolledBack: [],
      errors: preview.error ? [preview.error] : [],
    }
  }

  if (preview.candidates.length === 0) {
    return {
      attempted: false,
      skippedReason: "no VMs need EFI enroll",
      vmids: [],
      enrolled: [],
      rolledBack: [],
      errors: [],
    }
  }

  const ssh = requireProxmoxSsh()
  if (!ssh.ok) {
    return {
      attempted: false,
      skippedReason: ssh.error,
      vmids: [],
      enrolled: [],
      rolledBack: [],
      errors: [],
    }
  }

  const rolledBack: number[] = []
  const errors: string[] = []
  const vmids = preview.candidates.map((c) => c.vmid)

  for (const c of preview.candidates) {
    try {
      const script = buildTestingStopVmRollbackShell(c.vmid, c.node, snapname)
      const out = await sshRun(ssh.creds, script)
      if (/qm rollback/i.test(out) && !/snapshot .+ missing/i.test(out)) {
        rolledBack.push(c.vmid)
      }
      console.log(`[testing-stop-preflight] rollback vmid=${c.vmid} (${c.name}) ok`)
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      console.warn(`[testing-stop-preflight] rollback vmid=${c.vmid} failed: ${msg}`)
      errors.push(`vmid ${c.vmid}: ${msg}`)
    }
  }

  return { attempted: true, vmids, enrolled: [], rolledBack, errors }
}

/**
 * Manual/rescue: `qm enroll-efi-keys` after a snapshot rollback wiped certs.
 * Prefer {@link runTestingStartEfiEnrollPreflight} before the next testing start.
 */
export async function runTestingStopProxmoxPostflight(opts: {
  rangeId: string
  apiKey: string
  userOverride?: string
}): Promise<TestingStopPreflightResult> {
  const preview = await loadEfiCandidates(opts)

  if (!preview.ok) {
    return {
      attempted: false,
      skippedReason: preview.error,
      vmids: [],
      enrolled: [],
      rolledBack: [],
      errors: preview.error ? [preview.error] : [],
    }
  }

  if (preview.candidates.length === 0) {
    return {
      attempted: false,
      skippedReason: "no VMs need EFI enroll",
      vmids: [],
      enrolled: [],
      rolledBack: [],
      errors: [],
    }
  }

  const ssh = requireProxmoxSsh()
  if (!ssh.ok) {
    return {
      attempted: false,
      skippedReason: ssh.error,
      vmids: [],
      enrolled: [],
      rolledBack: [],
      errors: [],
    }
  }

  const enrolled: number[] = []
  const errors: string[] = []
  const vmids = preview.candidates.map((c) => c.vmid)

  for (const c of preview.candidates) {
    try {
      const script = buildTestingStopVmEnrollShell(c.vmid, c.node)
      const out = await sshRun(ssh.creds, script)
      if (/ms-cert=2023k ok/i.test(out)) {
        enrolled.push(c.vmid)
      } else if (/enroll-efi-keys/i.test(out)) {
        errors.push(`vmid ${c.vmid}: enroll ran but ms-cert=2023k not in qm config`)
      }
      console.log(`[testing-stop-postflight] enroll vmid=${c.vmid} (${c.name})`)
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      console.warn(`[testing-stop-postflight] enroll vmid=${c.vmid} failed: ${msg}`)
      errors.push(`vmid ${c.vmid}: ${msg}`)
    }
  }

  if (enrolled.length > 0) {
    clearTestingStopEfiCache(opts.rangeId)
  }

  return { attempted: true, vmids, enrolled, rolledBack: [], errors }
}

/** Confirm / alert copy when some VMs will be powered off for EFI enroll before snapshot. */
export function formatTestingStopEfiShutdownNotice(candidates: EfiEnrollCandidate[]): string {
  const unique = dedupeEfiEnrollCandidates(candidates)
  if (unique.length === 0) return ""
  const labels = unique.map((c) => `${c.name} (${c.vmid})`)
  const list =
    labels.length <= 3
      ? labels.join(", ")
      : `${labels.slice(0, 3).join(", ")} +${labels.length - 3} more`
  return (
    `These VM${unique.length === 1 ? "" : "s"} will power off briefly ` +
    `to enroll UEFI 2023 certificates (required for snapshot rollback): ${list}. ` +
    `Then testing snapshots continue.`
  )
}
