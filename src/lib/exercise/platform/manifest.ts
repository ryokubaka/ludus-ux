import yaml from "js-yaml"
import { buildGuestAgentCheckCommand } from "@/lib/exercise/checks"
import type { ManifestSummary } from "@/lib/exercise/platform/types"
import { RED_INFRA_DEFAULT_LISTENER_PORT, RED_INFRA_LISTENER_PORT_MAX, RED_INFRA_LISTENER_PORT_MIN } from "@/lib/exercise/red-infra-schema"
import { parseCheckSpec } from "@/lib/exercise/scenario"
import {
  isExerciseVmCell,
  isExerciseVmZone,
  type ExerciseCheckSpec,
  type ExerciseVmCell,
  type ExerciseVmZone,
} from "@/lib/exercise/types"

/** `exercise-manifest.yml`, the contract a blueprint publishes for LUX. */

export const SUPPORTED_MANIFEST_SCHEMAS = [1]

export interface ManifestVm {
  name: string
  hostname: string
  vlan: number
  ipLastOctet: number
  os: "windows" | "linux"
  cell: ExerciseVmCell
  zone: ExerciseVmZone
  role: string
  acceptsRoles: string[]
  targetable: boolean
  calderaAgent: boolean
}

export interface ManifestSeats {
  templateVm: string
  default: number
  min: number
  max: number
  namePattern: string
  hostnamePattern: string
  vlan: number
  extraIpStart: number
  ramGb: number
  cpus: number
}

export interface ManifestHotclone {
  supported: boolean
  tags: string[]
  onlyRoles: string[]
  requiresInternet: boolean
}

export interface ManifestTeamCaldera {
  agentRole: string
  urlVar: string
  urlPlaceholder: string
  groupVar: string
  group: string
  groupLowercase: boolean
}

export interface ManifestControlCaldera {
  vm: string
  port: number
  configPath: string
  apiKeyField: string
  adminSources: string[]
  inboundRuleComment: string | null
  inboundSource: string | null
}

export interface ExerciseManifest {
  schemaVersion: number
  blueprint: string
  blueprintVersion: string
  kind: "team_range" | "control_zone"
  resources: { vms: number; ramGb: number; cpus: number }
  vms: ManifestVm[]
  teamCaldera: ManifestTeamCaldera | null
  controlCaldera: ManifestControlCaldera | null
  seats: ManifestSeats | null
  hotclone: ManifestHotclone | null
  markers: Array<{ key: string; abilityId: string; name: string; technique: string | null; runFrom: string | null; checks: ExerciseCheckSpec[]; nameFact?: string; defaultName?: string }>
  /** Values LUX has built in that this manifest states differently. */
  drift: string[]
}

/** Paths and ports written into LUX's own guest scripts. */
const BUILT_IN: Record<string, string | number> = {
  "fake_internet.service": "hollownet",
  "fake_internet.state_dir": "/var/lib/hollownet/state",
  "fake_internet.custom_dir": "/var/lib/hollownet/custom",
  "user_emulation.dir": "C:\\opt\\ghosts",
  "user_emulation.scheduled_task": "LUX-GHOSTS-Emulation",
  "red_infra.teamserver_profile": "/opt/adaptix/profile.yaml",
  "red_infra.listener_ports.min": RED_INFRA_LISTENER_PORT_MIN,
  "red_infra.listener_ports.max": RED_INFRA_LISTENER_PORT_MAX,
  "red_infra.listener_ports.default": RED_INFRA_DEFAULT_LISTENER_PORT,
  "red_infra.redirector_apply": "/usr/local/sbin/lux-redirector-apply",
  "red_infra.redirector_state": "/opt/lux-redirector/state.json",
  "red_infra.redirector_artifacts": "/opt/lux-redirector/artifacts",
  "red_infra.build_wrapper": "/usr/local/bin/lux-reflectra",
  "red_infra.build_artifacts": "/opt/lux-reflectra-artifacts",
}

type Obj = Record<string, unknown>

function fail(path: string, what: string): never {
  throw new Error(`Exercise manifest: ${path} ${what}.`)
}
function obj(v: unknown, path: string): Obj {
  if (!v || typeof v !== "object" || Array.isArray(v)) fail(path, "must be a mapping")
  return v as Obj
}
function list(v: unknown, path: string): unknown[] {
  if (!Array.isArray(v)) fail(path, "must be a list")
  return v
}
function str(v: unknown, path: string, re?: RegExp): string {
  if (typeof v !== "string" || !v.trim()) fail(path, "must be text")
  const s = (v as string).trim()
  if (re && !re.test(s)) fail(path, `has an unexpected value "${s.slice(0, 80)}"`)
  return s
}
function int(v: unknown, path: string, min = 0, max = 100_000): number {
  if (typeof v !== "number" || !Number.isInteger(v) || v < min || v > max) fail(path, `must be a whole number from ${min} to ${max}`)
  return v as number
}
function num(v: unknown, path: string): number {
  if (typeof v !== "number" || !Number.isFinite(v) || v < 0) fail(path, "must be a number")
  return v as number
}
function bool(v: unknown, path: string): boolean {
  if (typeof v !== "boolean") fail(path, "must be true or false")
  return v as boolean
}
const strings = (v: unknown, path: string, re?: RegExp) => list(v, path).map((x, i) => str(x, `${path}[${i}]`, re))

const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/
const VAR = /^[A-Za-z_][A-Za-z0-9_]*$/
const PATTERN = /^[A-Za-z0-9-]*\{nn\}[A-Za-z0-9-]*$/
const ABS_PATH = /^\/[A-Za-z0-9._/-]+$/

export function roleShortName(role: string): string {
  return role.trim().split(".").pop()!.toLowerCase()
}

export function seatValue(pattern: string, n: number): string {
  return pattern.replace("{nn}", String(n).padStart(2, "0"))
}

function parseVm(raw: unknown, path: string): ManifestVm {
  const v = obj(raw, path)
  const os = str(v.os, `${path}.os`)
  if (os !== "windows" && os !== "linux") fail(`${path}.os`, "must be windows or linux")
  if (!isExerciseVmCell(v.cell)) fail(`${path}.cell`, "must be blue, red, or control")
  const cell = v.cell as ExerciseVmCell
  // LUX has no control zone inside a team range.
  const zone = v.zone === "control" ? (cell === "red" ? "red" : "inet") : v.zone
  if (!isExerciseVmZone(zone)) fail(`${path}.zone`, `is unknown ("${String(v.zone)}")`)
  return {
    name: str(v.name, `${path}.name`, NAME),
    hostname: str(v.hostname, `${path}.hostname`),
    vlan: int(v.vlan, `${path}.vlan`, 0, 255),
    ipLastOctet: int(v.ip_last_octet, `${path}.ip_last_octet`, 1, 254),
    os: os as ManifestVm["os"],
    cell,
    zone: zone as ExerciseVmZone,
    role: str(v.role, `${path}.role`, NAME).toLowerCase(),
    acceptsRoles: v.accepts_roles == null ? [] : strings(v.accepts_roles, `${path}.accepts_roles`, NAME).map((r) => r.toLowerCase()),
    targetable: bool(v.targetable, `${path}.targetable`),
    calderaAgent: bool(v.caldera_agent, `${path}.caldera_agent`),
  }
}

function parseSeats(raw: unknown, vms: ManifestVm[]): ManifestSeats {
  const p = "analyst_seats"
  const s = obj(raw, p)
  const cost = obj(s.per_seat, `${p}.per_seat`)
  const seats: ManifestSeats = {
    templateVm: str(s.template_vm, `${p}.template_vm`, NAME),
    default: int(s.default, `${p}.default`, 1, 50),
    min: int(s.min, `${p}.min`, 1, 50),
    max: int(s.max, `${p}.max`, 1, 50),
    namePattern: str(s.name_pattern, `${p}.name_pattern`, PATTERN),
    hostnamePattern: str(s.hostname_pattern, `${p}.hostname_pattern`, PATTERN),
    vlan: int(s.vlan, `${p}.vlan`, 0, 255),
    extraIpStart: int(s.extra_ip_last_octet_start, `${p}.extra_ip_last_octet_start`, 1, 254),
    ramGb: num(cost.ram_gb, `${p}.per_seat.ram_gb`),
    cpus: num(cost.cpus, `${p}.per_seat.cpus`),
  }
  if (!vms.some((v) => v.name === seats.templateVm)) fail(`${p}.template_vm`, "names no VM")
  if (seats.min > seats.default || seats.default > seats.max) fail(p, "needs min <= default <= max")
  for (let n = 2; n <= seats.max; n++) {
    const ip = seats.extraIpStart + n - 2
    if (ip > 254) fail(`${p}.extra_ip_last_octet_start`, "leaves no room for every seat")
    const clash = vms.find((v) => (v.vlan === seats.vlan && v.ipLastOctet === ip) || v.name === seatValue(seats.namePattern, n))
    if (clash) fail(p, `seat ${n} collides with ${clash.name}`)
  }
  return seats
}

function parseHotclone(raw: unknown): ManifestHotclone {
  const h = obj(raw, "hotclone")
  const supported = bool(h.supported, "hotclone.supported")
  if (!supported) return { supported, tags: [], onlyRoles: [], requiresInternet: false }
  const post = obj(h.post_clone, "hotclone.post_clone")
  const onlyRoles = strings(post.only_roles, "hotclone.post_clone.only_roles", NAME)
  if (onlyRoles.some((r) => roleShortName(r) === "ludus_deploy_dns")) {
    fail("hotclone.post_clone.only_roles", "must not include ludus_deploy_dns")
  }
  const tags = strings(post.tags, "hotclone.post_clone.tags", NAME)
  if (tags.length === 0) fail("hotclone.post_clone.tags", "is empty")
  return { supported, tags, onlyRoles, requiresInternet: post.requires_internet == null ? true : bool(post.requires_internet, "hotclone.post_clone.requires_internet") }
}

export function parseExerciseManifest(text: string): ExerciseManifest {
  let doc: unknown
  try {
    doc = yaml.load(text, { schema: yaml.JSON_SCHEMA })
  } catch (err) {
    throw new Error(`Exercise manifest is not valid YAML: ${err instanceof Error ? err.message.split("\n")[0] : ""}`)
  }
  const m = obj(doc, "the document")
  const schemaVersion = int(m.schema_version, "schema_version", 1)
  if (!SUPPORTED_MANIFEST_SCHEMAS.includes(schemaVersion)) {
    throw new Error(`This blueprint uses exercise manifest schema ${schemaVersion}, and this LUX reads schema ${SUPPORTED_MANIFEST_SCHEMAS.join(", ")}. Update LUX.`)
  }
  const kind = m.kind
  if (kind !== "team_range" && kind !== "control_zone") fail("kind", "must be team_range or control_zone")
  const res = obj(m.resources, "resources")
  const vms = list(m.vms, "vms").map((v, i) => parseVm(v, `vms[${i}]`))
  if (new Set(vms.map((v) => v.name.toLowerCase())).size !== vms.length) fail("vms", "repeats a name")
  const c = obj(m.caldera, "caldera")

  const teamCaldera: ManifestTeamCaldera | null =
    kind === "team_range"
      ? {
          agentRole: str(c.agent_role, "caldera.agent_role", NAME),
          urlVar: str(c.url_var, "caldera.url_var", VAR),
          urlPlaceholder: str(c.url_placeholder, "caldera.url_placeholder", /^https?:\/\/\S+$/),
          groupVar: str(c.group_var, "caldera.group_var", VAR),
          group: str(c.group, "caldera.group"),
          groupLowercase: c.group_lowercase === true,
        }
      : null
  const controlCaldera: ManifestControlCaldera | null =
    kind === "control_zone"
      ? {
          vm: str(c.vm, "caldera.vm", NAME),
          port: int(c.port, "caldera.port", 1, 65535),
          configPath: str(c.config_path, "caldera.config_path", ABS_PATH),
          apiKeyField: str(c.api_key_field, "caldera.api_key_field", VAR),
          adminSources: c.admin_sources == null ? [] : strings(c.admin_sources, "caldera.admin_sources"),
          inboundRuleComment: c.inbound_rule_comment == null ? null : str(c.inbound_rule_comment, "caldera.inbound_rule_comment", /^[A-Za-z0-9 ._-]+$/),
          inboundSource: c.inbound_source == null ? null : str(c.inbound_source, "caldera.inbound_source", /^[0-9.]+\/\d+$/),
        }
      : null

  const markers = list(m.markers, "markers").map((raw, i) => {
    const p = `markers[${i}]`
    const k = obj(raw, p)
    const checks = list(k.checks, `${p}.checks`).map((check, j) => {
      try {
        const spec = parseCheckSpec(check)
        if (!spec) throw new Error("missing check")
        // A manifest comes from a git source, so it may not carry scripts to run in VMs.
        if (spec.kind.startsWith("custom_")) throw new Error("custom scripts are not accepted")
        buildGuestAgentCheckCommand(spec)
        return spec
      } catch (err) {
        return fail(`${p}.checks[${j}]`, `is not usable (${err instanceof Error ? err.message : "invalid"})`)
      }
    })
    const runFrom = k.run_from == null ? null : str(k.run_from, `${p}.run_from`, NAME)
    if (runFrom && kind === "team_range" && !vms.some((v) => v.name === runFrom && v.calderaAgent)) {
      fail(`${p}.run_from`, `names ${runFrom}, which has no agent`)
    }
    const named = k.name_fact == null ? {} : {
      nameFact: str(k.name_fact, `${p}.name_fact`, /^[A-Za-z0-9][A-Za-z0-9._-]{0,119}$/),
      defaultName: str(k.default_name, `${p}.default_name`, /^[A-Za-z0-9_-]{1,40}$/),
    }
    return {
      ...named,
      runFrom,
      key: str(k.key, `${p}.key`),
      abilityId: str(k.ability_id, `${p}.ability_id`),
      name: str(k.name, `${p}.name`),
      technique: typeof k.technique === "string" ? k.technique : null,
      checks,
    }
  })

  const drift: string[] = []
  for (const [path, expected] of Object.entries(BUILT_IN)) {
    let v: unknown = m
    for (const part of path.split(".")) v = v && typeof v === "object" ? (v as Obj)[part] : undefined
    if (v !== undefined && v !== expected) drift.push(`${path} is ${String(v)}, and LUX uses ${expected}.`)
  }

  return {
    schemaVersion,
    blueprint: str(m.blueprint, "blueprint", NAME),
    blueprintVersion: str(String(m.blueprint_version ?? ""), "blueprint_version"),
    kind: kind as ExerciseManifest["kind"],
    resources: { vms: int(res.vms, "resources.vms"), ramGb: num(res.ram_gb, "resources.ram_gb"), cpus: num(res.cpus, "resources.cpus") },
    vms,
    teamCaldera,
    controlCaldera,
    seats: m.analyst_seats == null ? null : parseSeats(m.analyst_seats, vms),
    hotclone: m.hotclone == null ? null : parseHotclone(m.hotclone),
    markers,
    drift,
  }
}

/** The manifest entry for a VM of this range, including extra analyst seats. */
export function manifestVmFor(manifest: ExerciseManifest, rangeId: string, vmName: string): ManifestVm | null {
  const prefix = `${rangeId}-`.toLowerCase()
  const full = vmName.toLowerCase()
  if (!full.startsWith(prefix)) return null
  const short = full.slice(prefix.length)
  const direct = manifest.vms.find((v) => v.name.toLowerCase() === short)
  if (direct) return direct
  const seats = manifest.seats
  if (!seats) return null
  for (let n = 2; n <= seats.max; n++) {
    if (seatValue(seats.namePattern, n).toLowerCase() !== short) continue
    const template = manifest.vms.find((v) => v.name === seats.templateVm)!
    return { ...template, name: short, hostname: seatValue(seats.hostnamePattern, n), ipLastOctet: seats.extraIpStart + n - 2 }
  }
  return null
}

export const SECURITY_ONION_CLONE_WARNING =
  "Security Onion changes its address after cloning with an experimental upstream procedure that has not been proven on a real install. Check that the sensor and its agents work before the exercise, or deploy from the blueprint."

export function hotcloneWarnings(roles: readonly string[]): string[] {
  return roles.some((r) => roleShortName(r) === "ludus_securityonion") ? [SECURITY_ONION_CLONE_WARNING] : []
}

function describeCheck(c: ExerciseCheckSpec): string {
  const what = c.filePath ?? c.taskName ?? c.serviceName ?? c.username ?? (c.modbusRegister != null ? `register ${c.modbusRegister}` : "")
  return `${c.kind} ${what}`.trim()
}

export function summarizeManifest(blueprintId: string, m: ExerciseManifest): ManifestSummary {
  return {
    blueprintId,
    blueprint: m.blueprint,
    version: m.blueprintVersion,
    kind: m.kind,
    resources: m.resources,
    seats: m.seats ? { min: m.seats.min, max: m.seats.max, default: m.seats.default, ramGb: m.seats.ramGb, cpus: m.seats.cpus } : null,
    hotclone: m.hotclone ? { supported: m.hotclone.supported, roles: m.hotclone.onlyRoles, warnings: hotcloneWarnings(m.hotclone.onlyRoles) } : null,
    markers: m.markers.map((k) => ({ key: k.key, abilityId: k.abilityId, name: k.name, technique: k.technique, runFrom: k.runFrom ?? null, checks: k.checks.map(describeCheck) })),
    vms: m.vms.map((v) => ({ name: v.name, cell: v.cell, zone: v.zone, role: v.role, targetable: v.targetable })),
  }
}
