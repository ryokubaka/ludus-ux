/**
 * Parsers for lux-host Hot Clone output (spec §1.2, §1.7). Pure.
 *
 * Each parser takes the stdout of one lux-host operation. A parser that
 * returns a contract type throws when the output does not have that shape,
 * so a helper/LUX mismatch fails loudly instead of yielding half a record.
 */
import { HOTCLONE_MIN_LUX_HOST_VERSION } from "@/lib/hotclone/constants"
import type {
  HotcloneCloneResult,
  HotcloneConvertEfiResult,
  HotcloneDependents,
  HotcloneDisk,
  HotcloneGuestAddresses,
  HotcloneGuestExecResult,
  HotcloneHostFacts,
  HotcloneHostJobState,
  HotcloneNic,
  HotclonePluginStatus,
  HotcloneStorageAclResult,
  HotcloneStorageInfo,
  HotcloneTargetProbe,
  HotcloneVmFacts,
} from "@/lib/hotclone/types"

function lines(text: string): string[] {
  return text.replace(/\r\n/g, "\n").split("\n")
}

/** `key=value` lines. The first `=` splits. Lines without one are skipped. A later key wins. */
export function parseKeyValues(stdout: string): Record<string, string> {
  const out: Record<string, string> = {}
  for (const line of lines(stdout)) {
    const eq = line.indexOf("=")
    if (eq <= 0) continue
    const key = line.slice(0, eq).trim()
    if (!/^[a-z_][a-z0-9_]*$/.test(key)) continue
    out[key] = line.slice(eq + 1)
  }
  return out
}

/** Header `key=value` lines up to the first line that is exactly `---`, and everything after it verbatim. */
function splitHeader(stdout: string): { header: Record<string, string>; body: string } | null {
  const all = stdout.split("\n")
  const at = all.findIndex((line) => line.replace(/\r$/, "") === "---")
  if (at < 0) return null
  return { header: parseKeyValues(all.slice(0, at).join("\n")), body: all.slice(at + 1).join("\n") }
}

function shapeError(what: string, detail: string): Error {
  return new Error(`lux-host ${what} output: ${detail}`)
}

function toInt(value: string | undefined): number | null {
  if (value == null || !/^-?\d{1,15}$/.test(value.trim())) return null
  return Number.parseInt(value.trim(), 10)
}

function csv(value: string | undefined): string[] {
  return (value ?? "").split(",").map((part) => part.trim()).filter(Boolean)
}

// ── Plugin status ────────────────────────────────────────────────────────────

const PROBLEM_HELPER_OUTDATED = "lux-host on the Ludus host is older than this LUX build."
const PROBLEM_NOT_INSTALLED = "pve-hotclone is not installed on the Ludus host."
const PROBLEM_NEEDS_REPAIR = "A Proxmox upgrade removed the Hot Clone API registration. Run Repair."
const PROBLEM_HOST_CHECK = "The Ludus host failed the pve-hotclone host check."
const PROBLEM_NO_INSTANT = "The incoming-migration helper is missing. Run Repair."
const PROBLEM_NO_STORAGE = "No directory storage with VM images is available."

/** `images`, `iso`, `rootdir`, … Proxmox sends a comma list, a list, or a flag map. Tokens are trimmed. */
export function contentTypes(value: unknown): string[] {
  const raw: string[] = []
  if (Array.isArray(value)) {
    for (const item of value) {
      if (typeof item === "string") raw.push(item)
    }
  } else if (value && typeof value === "object") {
    for (const [key, flag] of Object.entries(value as Record<string, unknown>)) {
      if (flag === true || flag === 1 || flag === "1") raw.push(key)
    }
  } else if (typeof value === "string") {
    raw.push(...value.split(/[,;]/))
  }
  const out: string[] = []
  for (const part of raw) {
    const token = part.trim().toLowerCase()
    if (token && !out.includes(token)) out.push(token)
  }
  return out
}

function joinNames(names: string[]): string {
  if (names.length <= 1) return names[0] ?? ""
  if (names.length === 2) return `${names[0]} and ${names[1]}`
  return `${names.slice(0, -1).join(", ")}, and ${names[names.length - 1]}`
}

function storageTypeName(type: string): string {
  if (type === "lvmthin") return "lvm-thin"
  return type || "unknown"
}

function storageHasImages(storage: HotcloneStorageInfo): boolean | null {
  if (storage.content == null) return null
  return storage.content.includes("images")
}

/** Short label for one storage row on Settings → Host Tools. */
export function storageListNote(storage: HotcloneStorageInfo): string {
  if (storage.supported && storage.active) return "Supported"
  if (storage.supported) return "Inactive"
  const images = storageHasImages(storage)
  if (storage.type === "dir" && images === false) return "dir, no disk images"
  if (images) return `${storageTypeName(storage.type)}, disk images`
  return storage.type || "unknown"
}

/** pve-hotclone's per-storage warning. The host-check sentence replaces these when it can name the gap. */
export function isPluginStorageWarning(warning: string): boolean {
  return /^storage \S+ is \S+; v\d+\.\d+\.\d+ supports directory storage$/.test(warning)
}

/** True when `problem` already explains which stores lack VM disk images. */
export function storageProblemReplacesWarnings(problem: string | null): boolean {
  return !!problem && problem !== PROBLEM_NO_STORAGE && problem.includes("disk images")
}

export const PLUGIN_PROBLEMS = {
  helperOutdated: PROBLEM_HELPER_OUTDATED,
  notInstalled: PROBLEM_NOT_INSTALLED,
  needsRepair: PROBLEM_NEEDS_REPAIR,
  hostCheck: PROBLEM_HOST_CHECK,
  noInstant: PROBLEM_NO_INSTANT,
  noStorage: PROBLEM_NO_STORAGE,
} as const

/**
 * The first reason the plugin cannot be used, in the order of spec §5.1.
 * Null when nothing is wrong.
 */
export function pluginProblem(status: Omit<HotclonePluginStatus, "ready" | "problem">): string | null {
  if (status.luxHostVersion == null || status.luxHostVersion < HOTCLONE_MIN_LUX_HOST_VERSION) {
    return PROBLEM_HELPER_OUTDATED
  }
  if (!status.installed) return PROBLEM_NOT_INSTALLED
  if (status.needsRepair) return PROBLEM_NEEDS_REPAIR
  if (!status.host) return PROBLEM_HOST_CHECK
  if (!status.host.ok) return status.host.warnings[0] || PROBLEM_HOST_CHECK
  if (!status.host.instantAvailable) return PROBLEM_NO_INSTANT
  if (!status.host.storage.some((s) => s.supported && s.active)) return noStorageProblem(status.host.storage, status.version)
  return null
}

/**
 * Why no store is both supported and active.
 * A stock Proxmox has directory storage (`local`) whose content is iso, vztmpl,
 * and backup, and keeps VM disks on lvm-thin. pve-hotclone 0.1.0 marks every
 * such row unsupported. Name that gap when the check included content types.
 */
function noStorageProblem(storage: HotcloneStorageInfo[], version: string | null): string {
  const plugin = version ? `pve-hotclone ${version}` : "pve-hotclone"
  const supported = storage.filter((row) => row.supported)
  if (supported.length > 0) {
    const names = joinNames(supported.map((row) => row.name))
    return `Storage ${plugin} can clone is present (${names}) but it is not active.`
  }
  if (storage.some((row) => row.reason !== undefined)) {
    const rejected = storage
      .filter((row) => !row.supported)
      .map((row) => `${row.name} (${storageTypeName(row.type)}): ${row.reason || "not accepted"}`)
    return `${plugin} did not accept a storage it can clone. ${rejected.join(" ")}`
  }
  if (!storage.some((row) => row.content != null)) return PROBLEM_NO_STORAGE

  const dirs = storage.filter((row) => row.type === "dir")
  const dirsWithImages = dirs.filter((row) => row.content?.includes("images"))
  if (dirsWithImages.length > 0) {
    const names = joinNames(dirsWithImages.map((row) => row.name))
    const verb = dirsWithImages.length === 1 ? "allows" : "allow"
    return `${names} ${verb} VM disk images, but pve-hotclone 0.1.0 did not accept that directory storage.`
  }

  const imageHosts = storage.filter((row) => row.type !== "dir" && row.content?.includes("images"))
  const imageWhere = joinNames(imageHosts.map((row) => `${row.name} (${storageTypeName(row.type)})`))
  if (dirs.length > 0 && imageHosts.length > 0) {
    const dirNames = joinNames(dirs.map((row) => row.name))
    const verb = dirs.length === 1 ? "is directory storage with no disk images" : "are directory storage with no disk images"
    return `pve-hotclone 0.1.0 clones qcow2 only on directory storage whose content includes VM disk images. ${dirNames} ${verb}. Disk images on this host are on ${imageWhere}, which 0.1.0 cannot clone.`
  }
  if (dirs.length > 0) {
    const dirNames = joinNames(dirs.map((row) => row.name))
    const verb = dirs.length === 1 ? "is" : "are"
    return `${dirNames} ${verb} directory storage with no VM disk images. pve-hotclone 0.1.0 needs a directory storage whose content includes images.`
  }
  if (imageHosts.length > 0) {
    return `No directory storage is configured. pve-hotclone 0.1.0 clones qcow2 only on directory storage with VM disk images. Disk images on this host are on ${imageWhere}, which 0.1.0 cannot clone.`
  }
  return PROBLEM_NO_STORAGE
}

/** Sets `problem` and `ready` from the other fields. `ready` is true only when there is no problem. */
export function withPluginVerdict(status: Omit<HotclonePluginStatus, "ready" | "problem">): HotclonePluginStatus {
  const problem = pluginProblem(status)
  return { ...status, problem, ready: problem === null }
}

function parseStorageRow(row: unknown): HotcloneStorageInfo | null {
  if (!row || typeof row !== "object") return null
  const r = row as Record<string, unknown>
  if (typeof r.name !== "string" || !r.name) return null
  const info: HotcloneStorageInfo = {
    name: r.name,
    type: typeof r.type === "string" ? r.type : "",
    path: typeof r.path === "string" && r.path ? r.path : null,
    active: r.active === true,
    snapshotCapable: r.snapshot_capable === true || r.snapshotCapable === true,
    supported: r.supported === true,
  }
  if ("content" in r) info.content = contentTypes(r.content)
  if ("reason" in r) info.reason = typeof r.reason === "string" && r.reason ? r.reason : null
  return info
}

function parseCheckJson(text: string | undefined): HotclonePluginStatus["host"] {
  if (!text || !text.trim()) return null
  let data: unknown
  try {
    data = JSON.parse(text)
  } catch {
    return null
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) return null
  const d = data as Record<string, unknown>
  const storage = Array.isArray(d.storage)
    ? d.storage.map(parseStorageRow).filter((s): s is HotcloneStorageInfo => s !== null)
    : []
  return {
    ok: d.ok === true,
    node: typeof d.node === "string" ? d.node : "",
    proxmoxVersion: typeof d.proxmox_version === "string" ? d.proxmox_version : "",
    qemuVersion: typeof d.qemu_version === "string" ? d.qemu_version : "",
    instantAvailable: d.instant_available === true,
    storage,
    warnings: Array.isArray(d.warnings) ? d.warnings.filter((w): w is string => typeof w === "string") : [],
  }
}

/** `hotclone-tags`. Null when the host reported `ok=no`. Throws when the lines are not a status. */
export function parseHotcloneTags(stdout: string): { repo: string; tag: string; commit: string } | null {
  const kv = parseKeyValues(stdout)
  if (kv.ok !== "yes" && kv.ok !== "no") throw shapeError("hotclone-tags", "no ok= line")
  if (kv.ok === "no") return null
  const repo = kv.repo?.trim() ?? ""
  const tag = kv.tag?.trim() ?? ""
  const commit = kv.commit?.trim().toLowerCase() ?? ""
  if (!repo || !/^v[0-9]{1,4}\.[0-9]{1,4}\.[0-9]{1,4}$/.test(tag) || !/^[0-9a-f]{40}$/.test(commit)) {
    throw shapeError("hotclone-tags", "missing tag")
  }
  return { repo, tag, commit }
}

/** `hotclone-status`. `checkedAt` is now. */
export function parsePluginStatus(stdout: string, now: number = Date.now()): HotclonePluginStatus {
  const kv = parseKeyValues(stdout)
  if (kv.installed !== "yes" && kv.installed !== "no") {
    throw shapeError("hotclone-status", "no installed= line")
  }
  const yes = (key: string, word = "ok") => kv[key] === word
  return withPluginVerdict({
    installed: kv.installed === "yes",
    version: kv.version?.trim() || null,
    parts: {
      cli: yes("cli"),
      helper: yes("helper"),
      module: yes("module"),
      registered: yes("registered", "yes"),
      moduleLoads: yes("module_loads", "yes"),
      api: kv.api === "ok" ? true : kv.api === "fail" ? false : null,
    },
    needsRepair: kv.needs_repair === "yes",
    busy: kv.busy === "yes",
    source: {
      repo: kv.source_repo?.trim() || null,
      tag: kv.source_tag?.trim() || null,
      commit: kv.source_commit?.trim() || null,
    },
    host: parseCheckJson(kv.check_json),
    luxHostVersion: toInt(kv.lux_host_version),
    checkedAt: now,
  })
}

// ── Host facts ───────────────────────────────────────────────────────────────

type Obj = Record<string, unknown>

function isObj(value: unknown): value is Obj {
  return !!value && typeof value === "object" && !Array.isArray(value)
}

function req<T>(ok: boolean, value: T, where: string): T {
  if (!ok) throw shapeError("hotclone-facts", where)
  return value
}

function str(o: Obj, key: string, where: string): string {
  return req(typeof o[key] === "string", o[key] as string, `${where}.${key}`)
}

function num(o: Obj, key: string, where: string): number {
  const v = o[key]
  return req(typeof v === "number" && Number.isFinite(v), v as number, `${where}.${key}`)
}

function bool(o: Obj, key: string, where: string): boolean {
  return req(typeof o[key] === "boolean", o[key] as boolean, `${where}.${key}`)
}

function strOrNull(o: Obj, key: string, where: string): string | null {
  const v = o[key]
  return req(v === null || typeof v === "string", (v as string | null) ?? null, `${where}.${key}`)
}

function numOrNull(o: Obj, key: string, where: string): number | null {
  const v = o[key]
  return req(v === null || (typeof v === "number" && Number.isFinite(v)), (v as number | null) ?? null, `${where}.${key}`)
}

function arr(o: Obj, key: string, where: string): unknown[] {
  return req(Array.isArray(o[key]), o[key] as unknown[], `${where}.${key}`)
}

const VM_STATUSES = new Set<HotcloneVmFacts["status"]>(["running", "stopped", "paused", "unknown"])
const DISK_FORMATS = new Set<HotcloneDisk["format"]>(["qcow2", "raw", "iso", "unknown"])

function parseNic(raw: unknown, where: string): HotcloneNic {
  const o = req(isObj(raw), raw as Obj, where)
  return {
    index: num(o, "index", where),
    model: str(o, "model", where),
    bridge: str(o, "bridge", where),
    tag: numOrNull(o, "tag", where),
    mac: strOrNull(o, "mac", where),
    extraOptions: arr(o, "extraOptions", where).map((x, i) => req(typeof x === "string", x as string, `${where}.extraOptions[${i}]`)),
  }
}

function parseDisk(raw: unknown, where: string): HotcloneDisk {
  const o = req(isObj(raw), raw as Obj, where)
  const format = str(o, "format", where) as HotcloneDisk["format"]
  req(DISK_FORMATS.has(format), format, `${where}.format`)
  return {
    key: str(o, "key", where),
    volume: strOrNull(o, "volume", where),
    storage: strOrNull(o, "storage", where),
    format,
    cdrom: bool(o, "cdrom", where),
    sizeBytes: numOrNull(o, "sizeBytes", where),
    backingDepth: num(o, "backingDepth", where),
  }
}

function parseVm(raw: unknown, where: string): HotcloneVmFacts {
  const o = req(isObj(raw), raw as Obj, where)
  const status = str(o, "status", where) as HotcloneVmFacts["status"]
  req(VM_STATUSES.has(status), status, `${where}.status`)
  return {
    vmid: num(o, "vmid", where),
    name: str(o, "name", where),
    status,
    template: bool(o, "template", where),
    lock: strOrNull(o, "lock", where),
    ostype: str(o, "ostype", where),
    agentEnabled: bool(o, "agentEnabled", where),
    memoryMb: num(o, "memoryMb", where),
    description: str(o, "description", where),
    nics: arr(o, "nics", where).map((n, i) => parseNic(n, `${where}.nics[${i}]`)),
    disks: arr(o, "disks", where).map((d, i) => parseDisk(d, `${where}.disks[${i}]`)),
    snapshots: arr(o, "snapshots", where).map((s, i) => req(typeof s === "string", s as string, `${where}.snapshots[${i}]`)),
  }
}

function parseFactsStorage(raw: unknown, where: string): HotcloneStorageInfo {
  const o = req(isObj(raw), raw as Obj, where)
  const info: HotcloneStorageInfo = {
    name: str(o, "name", where),
    type: str(o, "type", where),
    path: strOrNull(o, "path", where),
    active: bool(o, "active", where),
    snapshotCapable: bool(o, "snapshotCapable", where),
    supported: bool(o, "supported", where),
  }
  if ("content" in o) info.content = contentTypes(o.content)
  return info
}

/** `hotclone-facts`. Descriptions arrive decoded (§0.5 observation 1). Throws on a shape error. */
export function parseHostFacts(stdout: string): HotcloneHostFacts {
  let data: unknown
  try {
    data = JSON.parse(stdout.trim())
  } catch {
    throw shapeError("hotclone-facts", "not JSON")
  }
  const o = req(isObj(data), data as Obj, "root")
  return {
    node: str(o, "node", "root"),
    rangeId: str(o, "rangeId", "root"),
    pool: str(o, "pool", "root"),
    vms: arr(o, "vms", "root").map((vm, i) => parseVm(vm, `vms[${i}]`)),
    storage: arr(o, "storage", "root").map((s, i) => parseFactsStorage(s, `storage[${i}]`)),
    memAvailableMb: num(o, "memAvailableMb", "root"),
    collectedAt: num(o, "collectedAt", "root"),
  }
}

// ── Target probe ─────────────────────────────────────────────────────────────

/** `hotclone-target-probe`. */
export function parseTargetProbe(stdout: string): HotcloneTargetProbe {
  const kv = parseKeyValues(stdout)
  if (kv.pool !== "yes" && kv.pool !== "no") throw shapeError("hotclone-target-probe", "no pool= line")
  const poolVms: HotcloneTargetProbe["poolVms"] = []
  for (const item of csv(kv.pool_vms)) {
    const at = item.lastIndexOf(":")
    const vmid = toInt(item.slice(at + 1))
    if (at < 0 || vmid == null || vmid <= 0) throw shapeError("hotclone-target-probe", `pool_vms entry ${item}`)
    poolVms.push({ name: item.slice(0, at), vmid })
  }
  return {
    poolExists: kv.pool === "yes",
    poolVms,
    ...(kv.pool_read === "ok" || kv.pool_read === "failed" ? { poolRead: kv.pool_read } : {}),
    ...(toInt(kv.pool_other) != null ? { otherMembers: toInt(kv.pool_other)! } : {}),
    bridgeVmbr: kv.bridge_vmbr === "yes",
    bridgeSdn: kv.bridge_sdn === "yes",
    memAvailableMb: toInt(kv.mem_available_mb) ?? 0,
    node: kv.node?.trim() ?? "",
  }
}

// ── Clone job ────────────────────────────────────────────────────────────────

/** `hotclone-clone-start`: `started` and `vmids=<csv in draft order>`. */
export function parseCloneStart(stdout: string): { vmids: number[] } {
  if (!lines(stdout).some((line) => line.trim() === "started")) {
    throw shapeError("hotclone-clone-start", "no started line")
  }
  const raw = parseKeyValues(stdout).vmids
  const vmids = csv(raw).map((v) => toInt(v))
  if (vmids.length === 0 || vmids.some((v) => v == null || v <= 0)) {
    throw shapeError("hotclone-clone-start", `vmids=${raw ?? ""}`)
  }
  return { vmids: vmids as number[] }
}

const HOST_JOB_STATES = new Set<HotcloneHostJobState>(["starting", "waiting", "running", "done", "missing"])

/** `hotclone-clone-status`: header, a line `---`, then the log chunk from the offset. */
export function parseCloneStatus(stdout: string): {
  state: HotcloneHostJobState
  rc: number | null
  bytes: number
  chunk: string
} {
  const split = splitHeader(stdout)
  if (!split) throw shapeError("hotclone-clone-status", "no --- line")
  // `unknown` is the host's own "cannot tell".
  let state = (split.header.state === "unknown" ? "starting" : split.header.state) as HotcloneHostJobState
  if (!HOST_JOB_STATES.has(state)) throw shapeError("hotclone-clone-status", `state=${split.header.state ?? ""}`)
  const bytes = toInt(split.header.bytes)
  if (bytes == null || bytes < 0) throw shapeError("hotclone-clone-status", `bytes=${split.header.bytes ?? ""}`)
  const rc = toInt(split.header.rc)
  // A helper before v20 also answers `missing`, or `done` with rc 137, for a job that is still starting.
  if (split.header.startup !== "tracked" && (state === "missing" || (state === "done" && rc === 137))) state = "starting"
  return { state, rc: state === "starting" ? null : rc, bytes, chunk: split.body }
}

function numberOrNull(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null
}

function parseCloneResult(raw: unknown): HotcloneCloneResult | null {
  if (!isObj(raw)) return null
  if (typeof raw.target_vmid !== "number" || typeof raw.source_vmid !== "number") return null
  let timings: HotcloneCloneResult["timings"] = null
  if (isObj(raw.timings)) {
    const t = raw.timings
    timings = {
      pause_ms: numberOrNull(t.pause_ms),
      freeze_ms: numberOrNull(t.freeze_ms),
      migrate_ms: numberOrNull(t.migrate_ms),
      ready_ms: numberOrNull(t.ready_ms),
      ...(t.copy_ms !== undefined ? { copy_ms: numberOrNull(t.copy_ms) } : {}),
    }
  }
  return {
    target_vmid: raw.target_vmid,
    source_vmid: raw.source_vmid,
    name: typeof raw.name === "string" ? raw.name : "",
    ok: raw.ok === true,
    elapsed_ms: numberOrNull(raw.elapsed_ms) ?? 0,
    error: typeof raw.error === "string" ? raw.error : null,
    timings,
  }
}

/**
 * The whole `clone.out` text. `results` is the JSON array that starts at the
 * last line that is exactly `[`, or null while it is missing or incomplete.
 * `progress` is every non-blank line before it.
 */
export function parseCloneOutput(text: string): { results: HotcloneCloneResult[] | null; progress: string[] } {
  const all = lines(text)
  let start = -1
  for (let i = all.length - 1; i >= 0; i--) {
    if (all[i] === "[") {
      start = i
      break
    }
  }
  const before = start < 0 ? all : all.slice(0, start)
  const progress = before.map((line) => line.trimEnd()).filter((line) => line.trim() !== "")
  if (start < 0) return { results: null, progress }
  let parsed: unknown
  try {
    parsed = JSON.parse(all.slice(start).join("\n"))
  } catch {
    return { results: null, progress }
  }
  if (!Array.isArray(parsed)) return { results: null, progress }
  const results = parsed.map(parseCloneResult)
  if (results.some((r) => r === null)) return { results: null, progress }
  return { results: results as HotcloneCloneResult[], progress }
}

// ── Guests ───────────────────────────────────────────────────────────────────

/** `hotclone-guest-reboot`. */
export function parseGuestReboot(stdout: string): { method: "reboot" | "stopstart"; agentOk: boolean; macs: string[] } {
  const kv = parseKeyValues(stdout)
  if (kv.reboot !== "reboot" && kv.reboot !== "stopstart") throw shapeError("hotclone-guest-reboot", "no reboot= line")
  if (kv.agent !== "ok" && kv.agent !== "timeout") throw shapeError("hotclone-guest-reboot", "no agent= line")
  return { method: kv.reboot, agentOk: kv.agent === "ok", macs: csv(kv.macs).map((m) => m.toLowerCase()) }
}

/** `exit=<code>`, a line `---`, then the guest output. */
export function parseGuestExec(stdout: string): HotcloneGuestExecResult {
  const split = splitHeader(stdout)
  const exitCode = split ? toInt(split.header.exit) : null
  if (!split || exitCode == null) throw shapeError("hotclone-guest-exec", "no exit= line")
  return { exitCode, output: split.body }
}

/** One line per VM: `vmid=<id> agent=ok|timeout ips=<csv>`. */
export function parseGuestAddresses(stdout: string): HotcloneGuestAddresses[] {
  const out: HotcloneGuestAddresses[] = []
  for (const line of lines(stdout)) {
    if (!line.startsWith("vmid=")) continue
    const fields: Record<string, string> = {}
    for (const token of line.trim().split(/\s+/)) {
      const eq = token.indexOf("=")
      if (eq > 0) fields[token.slice(0, eq)] = token.slice(eq + 1)
    }
    const vmid = toInt(fields.vmid)
    if (vmid == null || vmid <= 0 || (fields.agent !== "ok" && fields.agent !== "timeout")) {
      throw shapeError("hotclone-guest-addrs", line)
    }
    out.push({ vmid, agentOk: fields.agent === "ok", ips: csv(fields.ips) })
  }
  return out
}

// ── Sources ──────────────────────────────────────────────────────────────────

/** `hotclone-dependents`. Throws on a shape error. */
export function parseDependents(stdout: string): HotcloneDependents {
  let data: unknown
  try {
    data = JSON.parse(stdout.trim())
  } catch {
    throw shapeError("hotclone-dependents", "not JSON")
  }
  if (!isObj(data) || !Array.isArray(data.dependents) || typeof data.layer_bytes !== "number") {
    throw shapeError("hotclone-dependents", "missing dependents or layer_bytes")
  }
  const dependents = data.dependents.map((raw, i) => {
    if (!isObj(raw) || typeof raw.vmid !== "number") throw shapeError("hotclone-dependents", `dependents[${i}]`)
    return {
      vmid: raw.vmid,
      name: typeof raw.name === "string" ? raw.name : "",
      pool: typeof raw.pool === "string" && raw.pool ? raw.pool : null,
      status: typeof raw.status === "string" ? raw.status : "unknown",
    }
  })
  return { dependents, layerBytes: data.layer_bytes }
}

/** `hotclone-source-heal`: one line per VM, `vmid=<id> status=<qmpstatus> action=none|resumed|failed`. */
export function parseSourceHeal(stdout: string): Array<{ vmid: number; status: string; action: "none" | "resumed" | "failed" }> {
  const out: Array<{ vmid: number; status: string; action: "none" | "resumed" | "failed" }> = []
  for (const line of lines(stdout)) {
    const m = /^vmid=(\d+) status=(\S*) action=(none|resumed|failed)$/.exec(line.trim())
    if (m) out.push({ vmid: Number(m[1]), status: m[2] || "unknown", action: m[3] as "none" | "resumed" | "failed" })
  }
  return out
}

/** `hotclone-source-gc`. */
export function parseSourceGc(stdout: string): { freedBytes: number; removed: number; skipped: string[] } {
  const kv = parseKeyValues(stdout)
  const freedBytes = toInt(kv.freed_bytes)
  const removed = toInt(kv.removed)
  if (freedBytes == null || removed == null) throw shapeError("hotclone-source-gc", "no freed_bytes= or removed= line")
  return { freedBytes, removed, skipped: csv(kv.skipped) }
}

/** `hotclone cleanup --json` rows, passed through by `hotclone-cleanup`. */
export function parseCleanup(stdout: string): Array<{ vmid: number; status: string; error?: string }> {
  let data: unknown
  try {
    data = JSON.parse(stdout.trim())
  } catch {
    throw shapeError("hotclone-cleanup", "not JSON")
  }
  if (!Array.isArray(data)) throw shapeError("hotclone-cleanup", "not an array")
  return data.map((raw, i) => {
    if (!isObj(raw) || typeof raw.vmid !== "number" || typeof raw.status !== "string") {
      throw shapeError("hotclone-cleanup", `row ${i}`)
    }
    return { vmid: raw.vmid, status: raw.status, ...(typeof raw.error === "string" && raw.error ? { error: raw.error } : {}) }
  })
}

/** `hotclone-convert-efi`. */
export function parseConvertEfi(stdout: string): HotcloneConvertEfiResult {
  const kv = parseKeyValues(stdout)
  const converted = toInt(kv.converted)
  const vmid = toInt(kv.vmid)
  if (converted == null || converted < 0 || vmid == null || vmid <= 0) {
    throw shapeError("hotclone-convert-efi", "missing converted= or vmid= line")
  }
  return {
    converted,
    vmid,
    restarted: kv.restarted === "yes",
    agentReady: kv.agent_ready === "yes",
  }
}

/** `hotclone-ensure-storage-acl`. */
export function parseStorageAcl(stdout: string): HotcloneStorageAclResult {
  const kv = parseKeyValues(stdout)
  const status = kv.status
  if (status !== "ok" && status !== "missing_user") {
    throw shapeError("hotclone-ensure-storage-acl", `unexpected status=${status ?? "missing"}`)
  }
  return {
    status,
    checked: csv(kv.checked),
    granted: csv(kv.granted),
  }
}
