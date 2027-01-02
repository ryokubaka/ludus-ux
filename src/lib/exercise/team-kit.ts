import yaml from "js-yaml"
import type { ExerciseVm } from "@/lib/exercise/types"

export interface TeamTool {
  name: string
  url: string
  host: string
  username: string | null
  password: string | null
}

export interface TeamAccount {
  label: string
  username: string
  password: string
  scope: string
}

export interface TeamKit {
  domain: string | null
  tools: TeamTool[]
  accounts: TeamAccount[]
}

/** What one VM's range config entry says that matters to defenders and to preflight. */
export interface VmKitConfig {
  template: string
  roles: string[]
  vars: Record<string, unknown>
  domain: string | null
}

type ToolDef = { role: string; tag?: string; name: string; scheme: "http" | "https"; port?: [string, number]; user?: [string, string]; pass?: [string, string] }

/** Defaults mirror the roles in ludus-source-meow. `role_vars` in the range config win. */
const TOOLS: ToolDef[] = [
  { role: "ludus_securityonion", tag: "so", name: "Security Onion", scheme: "https", user: ["ludus_so_web_user", "onion@ludus.local"], pass: ["ludus_so_web_password", "MeowMeow123"] },
  { role: "ludus_velociraptor_server", tag: "velociraptor", name: "Velociraptor", scheme: "https", port: ["ludus_velociraptor_gui_port", 8889], user: ["ludus_velociraptor_admin_user", "admin"], pass: ["ludus_velociraptor_admin_password", "MeowMeow123"] },
  { role: "ludus_openvas", tag: "openvas", name: "OpenVAS", scheme: "https", user: ["ludus_openvas_admin_user", "admin"], pass: ["ludus_openvas_admin_password", "MeowMeow123"] },
  { role: "ludus_ad_audit_tools", name: "BloodHound", scheme: "http", port: ["ludus_ad_audit_port", 8080], user: ["ludus_ad_audit_admin_user", "admin"], pass: ["ludus_ad_audit_admin_password", "MeowMeow123!Audit"] },
  { role: "ludus_fuxa_hmi", tag: "hmi", name: "FUXA HMI", scheme: "http", port: ["ludus_fuxa_port", 1881] },
]

const rec = (v: unknown): Record<string, unknown> => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {})
const str = (v: unknown) => (typeof v === "string" || typeof v === "number" ? String(v).trim() : "")

/** Keyed by lowercase VM name. Null when the text is not a range config. */
export function parseKitConfig(configYaml: string, rangeId: string): Map<string, VmKitConfig> | null {
  let doc: Record<string, unknown>
  try {
    doc = rec(yaml.load(configYaml, { schema: yaml.JSON_SCHEMA }))
  } catch {
    return null
  }
  if (!Array.isArray(doc.ludus)) return null
  const shared = rec(doc.global_role_vars)
  const out = new Map<string, VmKitConfig>()
  for (const entry of doc.ludus) {
    const vm = rec(entry)
    const name = str(vm.vm_name).replace(/\{\{\s*range_id\s*\}\}/g, rangeId)
    if (!name) continue
    out.set(name.toLowerCase(), {
      template: str(vm.template).toLowerCase(),
      roles: (Array.isArray(vm.roles) ? vm.roles : []).map((r) => str(typeof r === "string" ? r : rec(r).name).toLowerCase().split(".").pop() ?? ""),
      vars: { ...shared, ...rec(vm.role_vars) },
      domain: str(rec(vm.domain).fqdn) || null,
    })
  }
  return out
}

function setting(cfg: VmKitConfig | undefined, def: [string, string | number] | undefined): string | null {
  if (!def) return null
  const value = str(cfg?.vars[def[0]])
  // A templated value is resolved inside the range and is unknown here.
  if (value.includes("{{")) return null
  return value || String(def[1])
}

/** Tool addresses and the accounts defenders are given. Only blue VMs are read. */
export function buildTeamKit(vms: readonly ExerciseVm[], config: Map<string, VmKitConfig> | null): TeamKit {
  const blue = vms.filter((vm) => vm.cell === "blue")
  const cfgOf = (vm: ExerciseVm) => config?.get(vm.name.toLowerCase())
  const hostOf = (vm: ExerciseVm) => vm.hostname || vm.name
  const tools: TeamTool[] = []
  for (const def of TOOLS) {
    for (const vm of blue) {
      const cfg = cfgOf(vm)
      if (!vm.ip || !(cfg ? cfg.roles.includes(def.role) : def.tag && vm.roleTag === def.tag)) continue
      const port = setting(cfg, def.port)
      tools.push({ name: def.name, url: `${def.scheme}://${vm.ip}${port ? `:${port}` : ""}`, host: hostOf(vm), username: setting(cfg, def.user), password: setting(cfg, def.pass) })
    }
  }
  for (const vm of blue) {
    const extra = cfgOf(vm)?.vars.ludus_analyst_extra_links
    for (const link of Array.isArray(extra) ? extra.map(rec) : []) {
      const url = str(link.url)
      if (/^https?:\/\//.test(url) && !tools.some((t) => t.url === url)) tools.push({ name: str(link.name) || url, url, host: "", username: null, password: null })
    }
  }

  const domain = blue.map((vm) => cfgOf(vm)?.domain).find(Boolean) ?? null
  const accounts: TeamAccount[] = []
  if (domain) {
    const short = domain.split(".")[0]!.toUpperCase()
    accounts.push({ label: "Domain admin", username: `${short}\\domainadmin`, password: "password", scope: domain })
    accounts.push({ label: "Domain user", username: `${short}\\domainuser`, password: "password", scope: domain })
  }
  const add = (label: string, username: string, password: string, match: (vm: ExerciseVm, template: string) => boolean) => {
    const hosts = blue.filter((vm) => match(vm, cfgOf(vm)?.template ?? ""))
    if (hosts.length) accounts.push({ label, username, password, scope: hosts.map(hostOf).join(", ") })
  }
  add("Windows local admin", "localuser", "password", (vm) => vm.os === "windows")
  add("Security Onion host", "onion", "onion", (vm, t) => vm.roleTag === "so" || t.includes("securityonion"))
  add("Debian host", "debian", "debian", (vm, t) => vm.os === "linux" && vm.roleTag !== "so" && (config ? t.startsWith("debian") : true))
  add("Ubuntu host", "localuser", "password", (_, t) => t.startsWith("ubuntu"))
  return { domain, tools, accounts }
}
