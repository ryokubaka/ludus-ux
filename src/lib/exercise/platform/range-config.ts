import yaml from "js-yaml"
import { roleShortName, seatValue, type ExerciseManifest, type ManifestSeats, type ManifestTeamCaldera } from "@/lib/exercise/platform/manifest"
import { patchSlotBlueprintYamlForExercise } from "@/lib/exercise/slot-blueprint-patch"
import type { ExerciseRedOpsMode } from "@/lib/exercise/types"

type Obj = Record<string, unknown>

const DEFAULT_CALDERA: ManifestTeamCaldera = {
  agentRole: "ryokubaka.ludus_caldera_agent",
  urlVar: "ludus_caldera_server_url",
  urlPlaceholder: "http://10.CTRL.99.10:8888",
  groupVar: "ludus_caldera_agent_group",
  group: "{range_id}-blue",
  groupLowercase: true,
}

function isObj(v: unknown): v is Obj {
  return !!v && typeof v === "object" && !Array.isArray(v)
}

function load(text: string): Obj & { ludus: Obj[] } {
  const doc = yaml.load(text, { schema: yaml.JSON_SCHEMA })
  if (!isObj(doc) || !Array.isArray(doc.ludus)) throw new Error("The range config has no VM list.")
  return doc as Obj & { ludus: Obj[] }
}

function dump(doc: Obj): string {
  return yaml.dump(doc, { lineWidth: 120, noRefs: true })
}

function roleName(role: unknown): string {
  if (typeof role === "string") return role.trim()
  return isObj(role) && typeof role.name === "string" ? role.name.trim() : ""
}

function rolesOf(vm: Obj): string[] {
  return Array.isArray(vm.roles) ? vm.roles.map(roleName).filter(Boolean) : []
}

export function configRoles(text: string): string[] {
  return [...new Set(load(text).ludus.flatMap(rolesOf))]
}

const vmName = (vm: Obj) => (typeof vm.vm_name === "string" ? vm.vm_name : "")

function findVm(vms: Obj[], short: string): number {
  return vms.findIndex((vm) => vmName(vm).toLowerCase().endsWith(`-${short.toLowerCase()}`))
}

// ── Analyst seats ─────────────────────────────────────────────────────────────

export function countAnalystSeats(text: string, seats: ManifestSeats): number {
  const vms = load(text).ludus
  if (findVm(vms, seats.templateVm) < 0) return 0
  let n = 1
  while (n < seats.max && findVm(vms, seatValue(seats.namePattern, n + 1)) >= 0) n++
  return n
}

/** Give the config `count` analyst seats by copying the template seat. */
export function expandAnalystSeats(text: string, seats: ManifestSeats, count: number): string {
  if (!Number.isInteger(count) || count < seats.min || count > seats.max) {
    throw new Error(`This blueprint supports ${seats.min} to ${seats.max} analyst seats.`)
  }
  const doc = load(text)
  const at = findVm(doc.ludus, seats.templateVm)
  if (at < 0) {
    if (count <= 1) return text
    throw new Error(`The range config has no ${seats.templateVm} VM to copy analyst seats from.`)
  }
  if (countAnalystSeats(text, seats) === count) return text
  const extra = new Set(Array.from({ length: seats.max - 1 }, (_, i) => seatValue(seats.namePattern, i + 2).toLowerCase()))
  const template = doc.ludus[at]!
  const prefix = vmName(template).slice(0, vmName(template).length - seats.templateVm.length)
  const base = doc.ludus.filter((vm) => !extra.has(vmName(vm).slice(prefix.length).toLowerCase()))
  const copies: Obj[] = []
  for (let n = 2; n <= count; n++) {
    const ip = seats.extraIpStart + n - 2
    const clash = base.find((vm) => vm.vlan === template.vlan && vm.ip_last_octet === ip)
    if (clash) throw new Error(`Analyst seat ${n} needs address .${ip}, which ${vmName(clash)} uses.`)
    copies.push({
      ...structuredClone(template),
      vm_name: `${prefix}${seatValue(seats.namePattern, n)}`,
      hostname: seatValue(seats.hostnamePattern, n),
      ip_last_octet: ip,
    })
  }
  base.splice(base.indexOf(template) + 1, 0, ...copies)
  doc.ludus = base
  return dump(doc)
}

// ── Hot Clone ─────────────────────────────────────────────────────────────────

/** Why a config cannot be cloned for an exercise, or null. */
export function cloneSourceProblem(text: string, manifest: ExerciseManifest): string | null {
  if (!manifest.hotclone?.supported) return `${manifest.blueprint} does not support Hot Clone.`
  let roles: Set<string>
  try {
    roles = new Set(configRoles(text).map(roleShortName))
  } catch (err) {
    return err instanceof Error ? err.message : String(err)
  }
  const agent = roleShortName(manifest.teamCaldera?.agentRole ?? DEFAULT_CALDERA.agentRole)
  const missing = manifest.hotclone.onlyRoles.map(roleShortName).filter((r) => r !== agent && !roles.has(r))
  if (missing.length > 0) {
    return `This source was built from an older ${manifest.blueprint} (it lacks ${missing.join(", ")}). Rebuild it from version ${manifest.blueprintVersion} or later.`
  }
  return null
}

export interface PostClonePlan {
  yaml: string
  changed: boolean
  tags: string[]
  onlyRoles: string[]
}

/** Point a clone's config at this exercise and choose the roles to rerun. */
export function planPostClone(
  text: string,
  manifest: ExerciseManifest,
  opts: { rangeId: string; redOpsMode: ExerciseRedOpsMode; controlCalderaUrl: string | null },
): PostClonePlan {
  const problem = cloneSourceProblem(text, manifest)
  if (problem) throw new Error(problem)
  const caldera = manifest.teamCaldera ?? DEFAULT_CALDERA
  const agent = roleShortName(caldera.agentRole)
  const doc = load(text)
  let changed = false
  const useCaldera = opts.redOpsMode === "caldera"
  const group = caldera.group.replace("{range_id}", opts.rangeId)

  for (const vm of doc.ludus) {
    const hasAgent = rolesOf(vm).some((r) => roleShortName(r) === agent)
    const vars = isObj(vm.role_vars) ? vm.role_vars : null
    if (!hasAgent && !(vars && caldera.urlVar in vars)) continue
    if (useCaldera) {
      if (!opts.controlCalderaUrl) throw new Error("The Control Zone Caldera address is unknown. Attach a Control Zone and retry.")
      const next = vars ?? {}
      if (next[caldera.urlVar] !== opts.controlCalderaUrl) {
        next[caldera.urlVar] = opts.controlCalderaUrl
        changed = true
      }
      if (next[caldera.groupVar] !== group) {
        next[caldera.groupVar] = group
        changed = true
      }
      vm.role_vars = next
    } else {
      if (Array.isArray(vm.roles)) vm.roles = vm.roles.filter((r) => roleShortName(roleName(r)) !== agent)
      if (vars) {
        delete vars[caldera.urlVar]
        delete vars[caldera.groupVar]
      }
      changed = true
    }
  }

  let out = changed ? dump(doc) : text
  if (useCaldera) {
    const patched = patchSlotBlueprintYamlForExercise(out, { redOpsMode: "caldera", controlCalderaUrl: opts.controlCalderaUrl })
    if (patched.unresolvedControlPlaceholder) throw new Error("The Control Zone placeholder could not be replaced in the clone's config.")
    if (patched.changed) {
      out = patched.yaml
      changed = true
    }
  }

  const present = configRoles(out)
  const onlyRoles = manifest.hotclone!.onlyRoles.flatMap((want) => {
    const short = roleShortName(want)
    return short === "ludus_deploy_dns" ? [] : present.filter((r) => roleShortName(r) === short)
  })
  return { yaml: out, changed, tags: manifest.hotclone!.tags, onlyRoles: [...new Set(onlyRoles)] }
}

// ── Control Zone ingress ──────────────────────────────────────────────────────

const SOURCE_RE = /(^|\s)-s\s+(\S+)/

export interface IngressState {
  /** Sources the rule admits now. */
  sources: string[]
  restricted: boolean
}

function ingressRules(doc: Obj, comment: string): { all: unknown[]; ours: string[] } {
  const all = isObj(doc.router) && Array.isArray(doc.router.iptables_commands) ? (doc.router.iptables_commands as unknown[]) : []
  const ours = all.filter((c): c is string => typeof c === "string" && c.includes(`"${comment}"`))
  return { all, ours }
}

export function readIngress(text: string, comment: string, openSource: string): IngressState | null {
  const { ours } = ingressRules(load(text), comment)
  if (ours.length === 0) return null
  const sources = ours.map((c) => SOURCE_RE.exec(c)?.[2] ?? "")
  if (sources.some((s) => !s)) return null
  return { sources, restricted: !sources.includes(openSource) }
}

/** Replace the ingress rule with one rule per source. */
export function writeIngress(text: string, comment: string, sources: string[]): string {
  if (sources.length === 0) throw new Error("At least one source is needed.")
  const doc = load(text)
  const { all, ours } = ingressRules(doc, comment)
  const template = ours[0]
  if (!template || !SOURCE_RE.test(template)) throw new Error(`The Control Zone config has no "${comment}" rule.`)
  const at = all.indexOf(template)
  const rest = all.filter((c) => !ours.includes(c as string))
  rest.splice(at, 0, ...sources.map((s) => template.replace(SOURCE_RE, `$1-s ${s}`)))
  ;(doc.router as Obj).iptables_commands = rest
  return dump(doc)
}
