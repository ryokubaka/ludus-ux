/**
 * Range config and DNS plan derivation. Pure (spec §3.4, §5.2, §5.3, §5.5).
 *
 * A config Ludus holds can still carry `{{ range_id }}` in `vm_name` (GOAD uploads it that way).
 * DNS plan entries keep `vm_name` exactly as the config writes it. Every lookup by name resolves the
 * token against the source range ID first, so a templated and a literal name match the same VM.
 */
import { createHash } from "node:crypto"
import yaml from "js-yaml"
import {
  matchGoadHost,
  matchGoadHostByOctet,
  type GoadDirectory,
  type GoadDirectoryHost,
} from "@/lib/goad/goad-domain-map"
import { containsRangeToken, rewriteRangeToken } from "@/lib/hotclone/plan"
import type {
  HotcloneCloneMember,
  HotcloneDnsPlan,
  HotcloneDnsPlanEntry,
  HotcloneHostFacts,
} from "@/lib/hotclone/types"
import { isLudusRangeRouterVmName } from "@/lib/ludus/ludus-range-router-vm"
import { hostnameWithoutRangeId, stripRangeIdHostnames } from "@/lib/range/hostname-range-id"
import { mergeNetworkSection, type NetworkSnapshot } from "@/lib/range/network-rules"
import { canonicalRangeYaml } from "@/lib/range/range-builder-document"
import { substituteRangeIdInConfig } from "@/lib/templates/range-config-templates"

/** Same options `hostname-range-id.ts` dumps with. */
const YAML_DUMP_OPTS = {
  indent: 2,
  lineWidth: -1,
  noRefs: true,
  quotingType: '"' as const,
  forceQuotes: false,
}

const RANGE_ID_TOKEN = /\{\{\s*range_id\s*\}\}/i
const RANGE_ID_TOKEN_GLOBAL = /\{\{\s*range_id\s*\}\}/gi
const WINDOWS_HOSTNAME_MAX = 15

type YamlRecord = Record<string, unknown>
type DomainRole = "primary-dc" | "alt-dc" | "member" | "none"

function asRecord(value: unknown): YamlRecord | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as YamlRecord) : null
}

function loadRoot(text: string): YamlRecord | null {
  try {
    return asRecord(yaml.load(text))
  } catch {
    return null
  }
}

function str(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null
}

function int(value: unknown): number | null {
  const n = typeof value === "number" ? value : typeof value === "string" && /^\d+$/.test(value.trim()) ? Number(value) : NaN
  return Number.isInteger(n) ? n : null
}

function assertOctet(name: string, value: number): void {
  if (!Number.isInteger(value) || value < 0 || value > 255) {
    throw new RangeError(`${name} must be an integer from 0 to 255 (got ${String(value)}).`)
  }
}

/** `{{ range_id }}` → `rangeId`. Text without the token comes back unchanged. */
export function resolveRangeIdTemplate(text: string, rangeId: string): string {
  return rangeId ? text.replace(RANGE_ID_TOKEN_GLOBAL, rangeId) : text
}

/** OS family from a Proxmox `ostype`: `l26`/`l24` → linux, `w*` (win10, w2k19 …) → windows. */
export function osKindFromOstype(ostype: string): "linux" | "windows" | "other" {
  const t = ostype.trim().toLowerCase()
  if (t === "l26" || t === "l24") return "linux"
  if (/^w/.test(t)) return "windows"
  return "other"
}

/** One `ludus:` entry, read for Hot Clone. */
export interface HotcloneConfigVm {
  /** `vm_name` as the config writes it. */
  vmName: string
  /** `vm_name` with `{{ range_id }}` resolved: the Proxmox VM name. */
  resolvedName: string
  hostname: string | null
  template: string
  vlan: number | null
  ipLastOctet: number | null
  domainFqdn: string | null
  domainRole: DomainRole
  primaryDnsServer: string | null
  windows: boolean
  linux: boolean
}

export interface HotcloneParsedConfig {
  /** Every `ludus:` entry except the range router. */
  vms: HotcloneConfigVm[]
  /** `router.vm_name` resolved, or null when the config has no router block. */
  routerName: string | null
  errors: string[]
}

function readDomainRole(entry: YamlRecord): { fqdn: string | null; role: DomainRole } {
  const domain = asRecord(entry.domain)
  if (!domain) return { fqdn: null, role: "none" }
  const role = str(domain.role)
  const known: DomainRole = role === "primary-dc" || role === "alt-dc" || role === "member" ? role : "none"
  return { fqdn: str(domain.fqdn), role: known }
}

/** True when `name` is the range router: the `router:` block's name or Ludus' `…-router-debian…` naming. */
export function isRouterVmName(name: string, routerName: string | null): boolean {
  return isLudusRangeRouterVmName(name) || (routerName != null && name === routerName)
}

/** `router.vm_name` of a config with `{{ range_id }}` resolved, or null. */
export function configRouterName(configYaml: string | null | undefined, rangeId: string): string | null {
  return configYaml ? parseHotcloneConfig(configYaml, rangeId).routerName : null
}

/** Reads the `ludus:` entries of a range config. `rangeId` resolves `{{ range_id }}` in names. */
export function parseHotcloneConfig(configYaml: string, rangeId: string): HotcloneParsedConfig {
  const root = loadRoot(configYaml)
  if (!root) return { vms: [], routerName: null, errors: ["The range config is not a valid YAML mapping."] }
  const errors: string[] = []
  const router = asRecord(root.router)
  const routerVmName = router ? str(router.vm_name) : null
  const routerName = routerVmName ? resolveRangeIdTemplate(routerVmName, rangeId) : null
  if (!Array.isArray(root.ludus) || root.ludus.length === 0) {
    errors.push("The range config has no `ludus:` VMs.")
    return { vms: [], routerName, errors }
  }
  const vms: HotcloneConfigVm[] = []
  root.ludus.forEach((raw, i) => {
    const entry = asRecord(raw)
    const vmName = entry ? str(entry.vm_name) : null
    if (!entry || !vmName) {
      errors.push(`Entry ${i + 1} under \`ludus:\` has no vm_name.`)
      return
    }
    const resolvedName = resolveRangeIdTemplate(vmName, rangeId)
    if (isRouterVmName(resolvedName, routerName)) return
    const { fqdn, role } = readDomainRole(entry)
    vms.push({
      vmName,
      resolvedName,
      hostname: str(entry.hostname),
      template: str(entry.template) ?? "",
      vlan: int(entry.vlan),
      ipLastOctet: int(entry.ip_last_octet),
      domainFqdn: fqdn,
      domainRole: role,
      primaryDnsServer: str(entry.primary_dns_server),
      windows: asRecord(entry.windows) != null,
      linux: entry.linux === true || asRecord(entry.linux) != null,
    })
  })
  return { vms, routerName, errors }
}

/**
 * Blueprint YAML → the config a blueprint source range is created with (§5.2 step 3).
 * Hostnames lose `{{ range_id }}`, a missing hostname is derived from `vm_name`, and the source
 * range ID replaces every `{{ range_id }}`.
 */
export function normalizeSourceConfig(blueprintYaml: string, sourceRangeId: string): { yaml: string; errors: string[] } {
  const stripped = stripRangeIdHostnames(blueprintYaml)
  const root = loadRoot(stripped)
  if (!root) return { yaml: blueprintYaml, errors: ["The blueprint config is not a valid YAML mapping."] }
  if (!Array.isArray(root.ludus) || root.ludus.length === 0) {
    return { yaml: substituteRangeIdInConfig(stripped, sourceRangeId), errors: ["The blueprint config has no `ludus:` VMs."] }
  }
  const errors: string[] = []
  let added = false
  root.ludus.forEach((raw, i) => {
    const entry = asRecord(raw)
    const vmName = entry ? str(entry.vm_name) : null
    if (!entry || !vmName) {
      errors.push(`Entry ${i + 1} under \`ludus:\` has no vm_name.`)
      return
    }
    if (!str(entry.hostname)) {
      const hostname = hostnameWithoutRangeId(vmName)
      entry.hostname = hostname
      added = true
      const template = typeof entry.template === "string" ? entry.template : ""
      if (hostname.length > WINDOWS_HOSTNAME_MAX && /win/i.test(template)) {
        errors.push(`Set a hostname of ${WINDOWS_HOSTNAME_MAX} characters or fewer on \`${vmName}\`.`)
      }
    }
    if (!RANGE_ID_TOKEN.test(vmName)) {
      errors.push(`\`${vmName}\` needs {{ range_id }} in vm_name.`)
    }
  })
  const text = added ? yaml.dump(root, YAML_DUMP_OPTS) : stripped
  return { yaml: substituteRangeIdInConfig(text, sourceRangeId), errors }
}

function dnsEntryFor(plan: HotcloneDnsPlan, resolvedName: string, rangeId: string): HotcloneDnsPlanEntry | undefined {
  return plan.find((e) => resolveRangeIdTemplate(e.vmName, rangeId) === resolvedName)
}

/** Every config VM except the router, joined with host facts by VM name. */
export function cloneMembersFromConfig(
  configYaml: string,
  facts: HotcloneHostFacts,
  dnsPlan: HotcloneDnsPlan,
): { members: HotcloneCloneMember[]; errors: string[] } {
  const parsed = parseHotcloneConfig(configYaml, facts.rangeId)
  const errors = [...parsed.errors]
  const byName = new Map(facts.vms.map((vm) => [vm.name, vm]))
  const members: HotcloneCloneMember[] = []
  for (const cfg of parsed.vms) {
    const vm = byName.get(cfg.resolvedName)
    if (!vm) {
      errors.push(`\`${cfg.resolvedName}\` is in the range config but not in the source range.`)
      continue
    }
    if (!cfg.hostname) {
      errors.push(`\`${cfg.resolvedName}\` has no hostname in the range config.`)
      continue
    }
    if (cfg.vlan == null || cfg.vlan < 1 || cfg.vlan > 255) {
      errors.push(`\`${cfg.resolvedName}\` has no valid vlan in the range config.`)
      continue
    }
    if (cfg.ipLastOctet == null || cfg.ipLastOctet < 1 || cfg.ipLastOctet > 254) {
      errors.push(`\`${cfg.resolvedName}\` has no valid ip_last_octet in the range config.`)
      continue
    }
    let os = osKindFromOstype(vm.ostype)
    if (os === "other" && !vm.ostype.trim()) os = cfg.windows ? "windows" : cfg.linux ? "linux" : "other"
    const dns = dnsEntryFor(dnsPlan, cfg.resolvedName, facts.rangeId)
    const isDc = dns ? dns.role === "dc" : cfg.domainRole === "primary-dc" || cfg.domainRole === "alt-dc"
    members.push({
      sourceVmName: vm.name,
      sourceVmid: vm.vmid,
      os,
      vlan: cfg.vlan,
      ipLastOctet: cfg.ipLastOctet,
      hostname: cfg.hostname,
      isDc,
    })
  }
  return { members, errors }
}

/**
 * DNS plan from Ludus `domain:` blocks (blueprint sources). Range ID tokens are not resolved:
 * each entry keeps `vm_name` as the config writes it.
 */
export function deriveDnsPlanFromLudusConfig(configYaml: string): HotcloneDnsPlan {
  const { vms } = parseHotcloneConfig(configYaml, "")
  const primaryByFqdn = new Map<string, string>()
  for (const vm of vms) {
    if (vm.domainRole === "primary-dc" && vm.domainFqdn) {
      const key = vm.domainFqdn.toLowerCase()
      if (!primaryByFqdn.has(key)) primaryByFqdn.set(key, vm.vmName)
    }
  }
  const plan: HotcloneDnsPlan = []
  for (const vm of vms) {
    const isDc = vm.domainRole === "primary-dc" || vm.domainRole === "alt-dc"
    if (vm.primaryDnsServer) {
      plan.push({ vmName: vm.vmName, role: isDc ? "dc" : "member", via: { kind: "preserve" } })
      continue
    }
    const primary = vm.domainFqdn ? primaryByFqdn.get(vm.domainFqdn.toLowerCase()) : undefined
    if (vm.domainRole === "primary-dc") {
      plan.push({ vmName: vm.vmName, role: "dc", via: { kind: "self" } })
    } else if (vm.domainRole === "alt-dc") {
      plan.push({
        vmName: vm.vmName,
        role: "dc",
        via: primary && primary !== vm.vmName ? { kind: "vm", vmName: primary } : { kind: "self" },
      })
    } else if (vm.domainRole === "member" && primary) {
      plan.push({ vmName: vm.vmName, role: "member", via: { kind: "vm", vmName: primary } })
    }
  }
  return plan
}

/**
 * DNS plan from the GOAD lab directory (GOAD configs have no `domain:` blocks). Each config VM is
 * matched to a directory host by last octet, then by name. DCs resolve through themselves, members
 * through the config VM matched to their domain's DC.
 */
export function deriveDnsPlanFromGoadDirectory(configYaml: string, directory: GoadDirectory): HotcloneDnsPlan {
  const { vms } = parseHotcloneConfig(configYaml, "")
  const matched = vms.map((vm) => ({
    vm,
    host:
      (vm.ipLastOctet != null ? matchGoadHostByOctet({ ipLastOctet: vm.ipLastOctet }, directory.hosts) : null) ??
      matchGoadHost({ vmName: vm.vmName, hostname: vm.hostname ?? "" }, "", directory.hosts),
  }))
  const vmNameForHost = (host: GoadDirectoryHost): string | null =>
    matched.find((m) => m.host?.key === host.key)?.vm.vmName ?? null
  const dcVmForDomain = (fqdn: string): string | null => {
    const domain = fqdn.toLowerCase()
    const dcs = directory.hosts.filter(
      (h) => h.domain.toLowerCase() === domain && (h.role === "primary-dc" || h.role === "alt-dc"),
    )
    dcs.sort((a, b) => (a.role === b.role ? 0 : a.role === "primary-dc" ? -1 : 1))
    for (const dc of dcs) {
      const name = vmNameForHost(dc)
      if (name) return name
    }
    return null
  }
  const plan: HotcloneDnsPlan = []
  for (const { vm, host } of matched) {
    if (!host) continue
    if (host.role === "primary-dc" || host.role === "alt-dc") {
      plan.push({ vmName: vm.vmName, role: "dc", via: { kind: "self" } })
    } else if (host.role === "member" && host.domain.trim()) {
      const dc = dcVmForDomain(host.domain)
      if (dc && dc !== vm.vmName) plan.push({ vmName: vm.vmName, role: "member", via: { kind: "vm", vmName: dc } })
    }
  }
  return plan
}

/** `10.<srcOctet>.` → `10.<tgtOctet>.` for whole IPv4 addresses only (the §1.6 regex). */
export function rewriteRangeIpPrefix(text: string, srcOctet: number, tgtOctet: number): string {
  assertOctet("srcOctet", srcOctet)
  assertOctet("tgtOctet", tgtOctet)
  if (!text || srcOctet === tgtOctet) return text
  const re = new RegExp(`(?<![0-9.])10\\.${srcOctet}\\.(?=[0-9]{1,3}\\.[0-9]{1,3}(?![0-9]))`, "g")
  return text.replace(re, `10.${tgtOctet}.`)
}

function rewriteScalars(value: unknown, rewrite: (s: string) => string): unknown {
  if (typeof value === "string") return rewrite(value)
  if (Array.isArray(value)) return value.map((v) => rewriteScalars(v, rewrite))
  const record = asRecord(value)
  if (!record) return value
  const out: YamlRecord = {}
  for (const [k, v] of Object.entries(record)) out[k] = rewriteScalars(v, rewrite)
  return out
}

const IP_ONLY_VM_KEYS = new Set([
  "template",
  "domain",
  "roles",
  "collections",
  "os",
  "package_manager",
  "testing",
  "windows",
  "linux",
  "dns_rewrites",
])

const IP_ONLY_TOP_LEVEL_KEYS = new Set(["defaults", "network"])

/**
 * Source config → target config (§5.5 "Target range config"). Hostnames are copied, `vm_name` takes
 * the target range ID, `primary_dns_server` follows the DNS plan, and IPv4 prefixes move from
 * `10.<srcOctet>.` to `10.<tgtOctet>.`. Metadata fields (`template`, `domain`, `roles`, `defaults`,
 * `network`, etc.) only rewrite IP prefixes so a common range ID like `test` never corrupts them.
 * `{{ range_id }}` and `{{ range_second_octet }}` stay for Ludus.
 */
export function buildTargetRangeConfig(input: {
  sourceConfigYaml: string; sourceRangeId: string; targetRangeId: string
  srcOctet: number; tgtOctet: number; dnsPlan: HotcloneDnsPlan
  networkRules?: Record<string, unknown>
}): string {
  const { sourceConfigYaml, sourceRangeId, targetRangeId, srcOctet, tgtOctet, dnsPlan, networkRules } = input
  assertOctet("srcOctet", srcOctet)
  assertOctet("tgtOctet", tgtOctet)
  const root = loadRoot(sourceConfigYaml)
  if (!root) throw new Error("The source range config is not a valid YAML mapping.")

  const rewriteIp = (s: string) => rewriteRangeIpPrefix(s, srcOctet, tgtOctet)
  const rewrite = (s: string) => rewriteRangeIpPrefix(rewriteRangeToken(s, sourceRangeId, targetRangeId), srcOctet, tgtOctet)

  // Address of each config VM in the target range, by resolved source name.
  const addressByName = new Map<string, string>()
  if (Array.isArray(root.ludus)) {
    for (const raw of root.ludus) {
      const entry = asRecord(raw)
      const name = entry ? str(entry.vm_name) : null
      if (!entry || !name) continue
      const vlan = int(entry.vlan)
      const octet = int(entry.ip_last_octet)
      if (vlan != null && octet != null) {
        addressByName.set(resolveRangeIdTemplate(name, sourceRangeId), `10.${tgtOctet}.${vlan}.${octet}`)
      }
    }
  }

  const rewriteVmEntry = (entry: YamlRecord): YamlRecord => {
    const out: YamlRecord = {}
    for (const [key, value] of Object.entries(entry)) {
      if (key === "hostname") out[key] = value
      else if (key === "vm_name" && typeof value === "string") out[key] = rewriteRangeToken(value, sourceRangeId, targetRangeId)
      else if (IP_ONLY_VM_KEYS.has(key)) out[key] = rewriteScalars(value, rewriteIp)
      else out[key] = rewriteScalars(value, rewrite)
    }
    return out
  }

  const next: YamlRecord = {}
  for (const [key, value] of Object.entries(root)) {
    if (key === "ludus" && Array.isArray(value)) {
      next[key] = value.map((raw) => {
        const entry = asRecord(raw)
        if (!entry) return rewriteScalars(raw, rewrite)
        const out = rewriteVmEntry(entry)
        const name = str(entry.vm_name)
        const dns = name ? dnsEntryFor(dnsPlan, resolveRangeIdTemplate(name, sourceRangeId), sourceRangeId) : undefined
        if (dns?.via.kind === "self") {
          out.primary_dns_server = "127.0.0.1"
        } else if (dns?.via.kind === "vm") {
          const address = addressByName.get(resolveRangeIdTemplate(dns.via.vmName, sourceRangeId))
          if (address) out.primary_dns_server = address
        }
        // `preserve` and no entry: the generic rewrite above already handled the existing value.
        return out
      })
    } else if (key === "router" && asRecord(value)) {
      next[key] = rewriteVmEntry(value as YamlRecord)
    } else if (IP_ONLY_TOP_LEVEL_KEYS.has(key)) {
      next[key] = rewriteScalars(value, rewriteIp)
    } else {
      next[key] = rewriteScalars(value, rewrite)
    }
  }

  let text = yaml.dump(next, YAML_DUMP_OPTS)
  if (networkRules) text = mergeNetworkSection(text, networkRules as NetworkSnapshot)
  return text
}

/**
 * Removes user-defined `roles:` entries from `ludus:` VMs in a converted source's `range-config.yml`.
 * When `roleNames` is given, only matching role names are removed; otherwise all `roles:` are removed.
 * Converted VMs are full clones whose roles are already baked into disk, and Hot Clone only runs
 * `network,assign-ip,dns-rewrites`.
 */
export function stripRolesFromRangeConfig(
  configYaml: string,
  roleNames?: ReadonlySet<string>,
): { yaml: string; removed: string[] } {
  const root = loadRoot(configYaml)
  if (!root || !Array.isArray(root.ludus)) return { yaml: configYaml, removed: [] }
  const removedSet = new Set<string>()
  const nextLudus = root.ludus.map((raw) => {
    const entry = asRecord(raw)
    if (!entry || !Array.isArray(entry.roles)) return raw
    const kept: unknown[] = []
    for (const item of entry.roles) {
      const name =
        typeof item === "string"
          ? item.trim()
          : asRecord(item) && typeof asRecord(item)!.name === "string"
            ? String(asRecord(item)!.name).trim()
            : ""
      if (!roleNames || (name && roleNames.has(name))) {
        if (name) removedSet.add(name)
      } else {
        kept.push(item)
      }
    }
    const copy: YamlRecord = { ...entry }
    if (kept.length > 0) copy.roles = kept
    else delete copy.roles
    return copy
  })
  if (removedSet.size === 0) return { yaml: configYaml, removed: [] }
  return {
    yaml: yaml.dump({ ...root, ludus: nextLudus }, YAML_DUMP_OPTS),
    removed: [...removedSet],
  }
}

/** sha256 of `canonicalRangeYaml(yaml)`, lower-case hex. */
export function hashConfig(yaml: string): string {
  return createHash("sha256").update(canonicalRangeYaml(yaml), "utf8").digest("hex")
}

/** True when a config `vm_name` holds the source range ID, literally or as `{{ range_id }}`. */
export function vmNameHasRangeId(vmName: string, sourceRangeId: string): boolean {
  return containsRangeToken(resolveRangeIdTemplate(vmName, sourceRangeId), sourceRangeId)
}

function normalizedVmSuffix(resolvedName: string, rangeId: string): string {
  const lower = resolvedName.trim().toLowerCase()
  const prefix = `${rangeId.trim().toLowerCase()}-`
  return prefix.length > 1 && lower.startsWith(prefix) ? lower.slice(prefix.length) : lower
}

/**
 * Verifies that an existing deployed range's `range-config.yml` matches the VM topology
 * of a selected Ludus blueprint, blocking custom non-Blueprint ranges and wrong-blueprint picks
 * while tolerating minor edits like RAM, CPUs, or network rules.
 */
export function blueprintMatchesExistingConfig(
  blueprintYaml: string,
  existingConfigYaml: string,
  existingRangeId: string,
): { ok: boolean; reason: string | null } {
  const bp = parseHotcloneConfig(blueprintYaml, existingRangeId)
  const ex = parseHotcloneConfig(existingConfigYaml, existingRangeId)
  if (bp.errors.length > 0 || bp.vms.length === 0) {
    return { ok: false, reason: "The selected blueprint config could not be parsed." }
  }
  if (ex.errors.length > 0 || ex.vms.length === 0) {
    return { ok: false, reason: "This range has no valid `ludus:` VM entries." }
  }
  if (bp.vms.length !== ex.vms.length) {
    return {
      ok: false,
      reason: `Range ${existingRangeId} has ${ex.vms.length} VM${ex.vms.length === 1 ? "" : "s"}, but the selected blueprint defines ${bp.vms.length}. Custom ranges cannot be converted as a Blueprint source.`,
    }
  }
  const remaining = ex.vms.map((vm, idx) => ({
    idx,
    suffix: normalizedVmSuffix(vm.resolvedName, existingRangeId),
    template: vm.template.trim().toLowerCase(),
    vlan: vm.vlan,
    ipLastOctet: vm.ipLastOctet,
  }))
  const matched = new Set<number>()
  for (const want of bp.vms) {
    const wantSuffix = normalizedVmSuffix(want.resolvedName, existingRangeId)
    const wantTemplate = want.template.trim().toLowerCase()
    const hit =
      remaining.find((r) => !matched.has(r.idx) && r.suffix === wantSuffix && (!wantTemplate || r.template === wantTemplate)) ??
      remaining.find((r) => !matched.has(r.idx) && wantTemplate && r.template === wantTemplate && r.vlan === want.vlan && r.ipLastOctet === want.ipLastOctet)
    if (!hit) {
      return {
        ok: false,
        reason: `Range ${existingRangeId} does not match the selected blueprint (missing VM "${wantSuffix}"). Only deployed Blueprint or GOAD ranges can be converted.`,
      }
    }
    matched.add(hit.idx)
  }
  return { ok: true, reason: null }
}
