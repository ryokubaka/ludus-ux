import yaml from "js-yaml"
import { isExerciseVmCell, isExerciseVmZone, type ExerciseVmCell, type ExerciseVmOs, type ExerciseVmZone } from "@/lib/exercise/types"

/** What a range config says about one VM. */
export interface ConfiguredVm {
  hostname: string | null
  os: ExerciseVmOs
  vlan: number | null
  cell: ExerciseVmCell | null
  zone: ExerciseVmZone | null
  roleTag: string | null
}

export interface RangeVmConfig {
  /** Keyed by lowercase VM name. */
  vms: Map<string, ConfiguredVm>
  /** The config marks cells with `exercise_cell_*` groups. */
  marksCells: boolean
}

const ROLE_BY_ANSIBLE: Array<[RegExp, string]> = [
  [/caldera_server/, "caldera"],
  [/fake_internet$/, "inet"],
  [/redirector/, "redirector"],
  [/securityonion/, "so"],
  [/velociraptor_server/, "velociraptor"],
  [/openvas/, "openvas"],
  [/fuxa_hmi/, "hmi"],
  [/openplc/, "plc"],
  [/process_sim/, "sim"],
  [/adaptix/, "kali"],
]

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null
}

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : ""
}

function osOf(vm: Record<string, unknown>): ExerciseVmOs {
  if (vm.windows) return "windows"
  if (vm.linux) return "linux"
  const template = text(vm.template).toLowerCase()
  if (/(^|[^a-z])win|commando/.test(template)) return "windows"
  if (/debian|ubuntu|kali|rocky|centos|alma|fedora|rhel|parrot|securityonion/.test(template)) return "linux"
  return "unknown"
}

export function parseRangeVmConfig(configYaml: string, rangeId: string): RangeVmConfig | null {
  let doc: Record<string, unknown> | null
  try {
    doc = record(yaml.load(configYaml, { schema: yaml.JSON_SCHEMA }))
  } catch {
    return null
  }
  if (!doc || !Array.isArray(doc.ludus)) return null
  const fill = (value: string) => value.replace(/\{\{\s*range_id\s*\}\}/g, rangeId)
  const vms = new Map<string, ConfiguredVm>()
  let marksCells = false
  for (const entry of doc.ludus) {
    const vm = record(entry)
    const name = vm ? fill(text(vm.vm_name)) : ""
    if (!vm || !name) continue
    const groups = (Array.isArray(vm.ansible_groups) ? vm.ansible_groups : []).map((g) => text(g).toLowerCase())
    const groupValue = (prefix: string) => groups.find((g) => g.startsWith(prefix))?.slice(prefix.length) ?? ""
    const cell = groupValue("exercise_cell_")
    const zone = groupValue("exercise_zone_")
    if (isExerciseVmCell(cell)) marksCells = true
    const roles = (Array.isArray(vm.roles) ? vm.roles : []).map((r) => text(typeof r === "string" ? r : record(r)?.name).toLowerCase())
    const domainRole = text(record(vm.domain)?.role)
    const roleTag =
      groupValue("exercise_role_") ||
      (/dc$/.test(domainRole) ? "dc" : "") ||
      ROLE_BY_ANSIBLE.find(([re]) => roles.some((r) => re.test(r)))?.[1] ||
      null
    vms.set(name.toLowerCase(), {
      hostname: fill(text(vm.hostname)) || null,
      os: osOf(vm),
      vlan: typeof vm.vlan === "number" ? vm.vlan : null,
      cell: isExerciseVmCell(cell) ? cell : null,
      zone: isExerciseVmZone(zone) ? zone : null,
      roleTag,
    })
  }
  return { vms, marksCells }
}
