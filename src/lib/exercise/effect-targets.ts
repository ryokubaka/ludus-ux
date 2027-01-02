import type { ExerciseCatalogItem, ExerciseCheckSpec, ExerciseVm, ExerciseVmOs } from "@/lib/exercise/types"

/** Browser-safe rules for which VM an effect may target. */

export type EffectTargetVm = {
  proxmoxId: number
  name: string
  roleTag: string | null
  zone: string
  os?: ExerciseVmOs
  hostname?: string | null
  ip?: string | null
  /** Other roles this VM stands in for, from the blueprint's manifest. */
  acceptsRoles?: string[]
  targetable?: boolean
}

/** Hosts defenders work from. Effects reach them only when a scenario names them. */
const DEFENDER_ROLES = new Set(["analyst", "so"])

export function isDefenderHost(vm: Pick<EffectTargetVm, "roleTag" | "zone" | "targetable">): boolean {
  if (vm.targetable === false) return true
  return DEFENDER_ROLES.has((vm.roleTag || "").toLowerCase()) || vm.zone === "soc"
}

function shortHost(value: string | null | undefined): string {
  return (value || "").trim().toLowerCase().split(".")[0] || ""
}

/** Whether `host` (such as `ws02` or `ws02.meow.local`) names this VM. */
export function vmMatchesHost(vm: Pick<EffectTargetVm, "name" | "hostname">, host: string | null | undefined): boolean {
  const full = (host || "").trim().toLowerCase()
  if (!full) return false
  const short = shortHost(full)
  const name = vm.name.toLowerCase()
  return name === full || name === short || shortHost(vm.hostname) === short || name.endsWith(`-${short}`)
}

export function findVmForHost<T extends Pick<EffectTargetVm, "name" | "hostname">>(
  vms: readonly T[],
  host: string | null | undefined,
): T | null {
  const full = (host || "").trim().toLowerCase()
  if (!full) return null
  const short = shortHost(full)
  const exact = vms.filter((vm) => vm.name.toLowerCase() === full || shortHost(vm.hostname) === short)
  if (exact.length > 0) return exact.length === 1 ? exact[0]! : null
  const loose = vms.filter((vm) => vmMatchesHost(vm, full))
  return loose.length === 1 ? loose[0]! : null
}

function osFits(effect: Pick<ExerciseCatalogItem, "check">, vm: EffectTargetVm): boolean {
  return !effect.check || !vm.os || vm.os === "unknown" || vm.os === effect.check.os
}

function rolesOf(effect: Pick<ExerciseCatalogItem, "targetRoles">): string[] {
  return (effect.targetRoles ?? []).map((r) => r.toLowerCase())
}

function hasRole(vm: EffectTargetVm, roles: readonly string[]): boolean {
  return !!vm.roleTag && roles.includes(vm.roleTag.toLowerCase())
}

function isLoopback(host: string | undefined): boolean {
  const h = (host || "127.0.0.1").trim().toLowerCase()
  return h === "127.0.0.1" || h === "localhost"
}

/**
 * The VMs of one team an effect may target.
 * The OS must always fit the check. Roles are enforced when the team's range has a VM in one of
 * them. A smaller range without that role may use any other VM that fits, except defender hosts.
 */
export function allowedEffectTargets<T extends EffectTargetVm>(
  effect: Pick<ExerciseCatalogItem, "check" | "targetRoles" | "targetHost">,
  teamVms: readonly T[],
): T[] {
  const fitting = teamVms.filter((vm) => osFits(effect, vm))
  if (effect.targetHost) return fitting.filter((vm) => vmMatchesHost(vm, effect.targetHost))
  const roles = rolesOf(effect)
  const inRole = fitting.filter((vm) => hasRole(vm, roles))
  if (inRole.length > 0) return inRole
  const standIns = fitting.filter((vm) => vm.acceptsRoles?.some((r) => roles.includes(r)))
  if (standIns.length > 0) return standIns
  return fitting.filter((vm) => !isDefenderHost(vm))
}

/** Why an effect cannot target this VM, or null when it can. */
export function effectTargetProblem(
  effect: Pick<ExerciseCatalogItem, "check" | "targetRoles" | "targetHost" | "label">,
  vm: EffectTargetVm,
  teamVms: readonly EffectTargetVm[],
): string | null {
  if (!osFits(effect, vm)) {
    return `${vm.name} runs ${vm.os}, but this effect needs a ${effect.check!.os} host.`
  }
  if (allowedEffectTargets(effect, teamVms).some((t) => t.proxmoxId === vm.proxmoxId)) return null
  if (effect.targetHost) return `This effect is written for ${effect.targetHost}.`
  if (isDefenderHost(vm)) return `${vm.name} is a defender host. Effects reach it only when the scenario names it.`
  return `This effect targets ${rolesOf(effect).join(" or ")} hosts, and ${vm.name} is ${vm.roleTag || "untagged"}.`
}

/** A host named in the effect's label or id, such as "on WS02". */
function hostNamedBy<T extends EffectTargetVm>(effect: Pick<ExerciseCatalogItem, "id" | "label">, vms: readonly T[]): T | null {
  const words = new Set(`${effect.label} ${effect.id}`.toLowerCase().split(/[^a-z0-9]+/))
  return (
    vms.find((vm) => {
      const host = shortHost(vm.hostname) || vm.name.toLowerCase().split("-").pop() || ""
      return /\d/.test(host) && words.has(host)
    }) ?? null
  )
}

export function suggestEffectTarget<T extends EffectTargetVm>(
  effect: ExerciseCatalogItem,
  teamVms: readonly T[],
): T | null {
  const allowed = allowedEffectTargets(effect, teamVms)
  const named = hostNamedBy(effect, allowed)
  if (named) return named
  for (const role of rolesOf(effect)) {
    const match = allowed.find((vm) => hasRole(vm, [role]))
    if (match) return match
  }
  for (const role of rolesOf(effect)) {
    const match = allowed.find((vm) => vm.name.toLowerCase().includes(role))
    if (match) return match
  }
  return allowed[0] ?? null
}

/**
 * Point a Modbus check at this team's simulator. `sim` or another host name resolves to that VM's
 * address, and a loopback check run from another host reads the team's simulator instead.
 */
export function resolveCheckForTarget(
  spec: ExerciseCheckSpec,
  vm: Pick<ExerciseVm, "name" | "roleTag" | "proxmoxId">,
  teamVms: readonly Pick<ExerciseVm, "name" | "roleTag" | "proxmoxId" | "ip" | "hostname">[],
): ExerciseCheckSpec {
  if (spec.kind !== "modbus_register_changed") return spec
  const sim = teamVms.find((t) => (t.roleTag || "").toLowerCase() === "sim")
  const host = (spec.modbusHost || "").trim()
  if (isLoopback(host)) {
    if (!sim || sim.proxmoxId === vm.proxmoxId) return spec
    if (!sim.ip) throw new Error(`The simulator ${sim.name} has no address yet.`)
    return { ...spec, modbusHost: sim.ip }
  }
  if (/^\d+\.\d+\.\d+\.\d+$/.test(host)) return spec
  const named = findVmForHost(teamVms, host) ?? (host.toLowerCase() === "sim" ? sim : null)
  if (!named) return spec
  if (named.proxmoxId === vm.proxmoxId) return { ...spec, modbusHost: "127.0.0.1" }
  if (!named.ip) throw new Error(`${named.name} has no address yet.`)
  return { ...spec, modbusHost: named.ip }
}

const CHECK_PARAM_KEYS = ["username", "serviceName", "filePath", "taskName", "groupName", "modbusHost", "modbusRegister", "expectedBaselineValue"]

/**
 * Parameters a proposer may change: the ones the effect declares, or the ones its check reads.
 * When Caldera runs the effect, only parameters passed on as facts may change, or the check
 * would look for something the ability never did.
 */
export function editableEffectParams(effect: ExerciseCatalogItem, viaCaldera = false): string[] {
  const keys = new Set(Object.keys(effect.defaultParams ?? {}))
  if (effect.check) {
    for (const key of CHECK_PARAM_KEYS) {
      if ((effect.check as Record<string, unknown>)[key] !== undefined) keys.add(key)
    }
  }
  if (!viaCaldera) return [...keys]
  const facts = Object.values(effect.calderaFacts ?? {}).join(" ")
  return [...keys].filter((key) => facts.includes(`{${key}}`))
}

const DEFENDER_TOOLING_ROLES = new Set(["velociraptor", "openvas"])

/** Whether a file from red infrastructure may be delivered to this VM. */
export function canReceiveDelivery(vm: Pick<ExerciseVm, "cell" | "roleTag" | "zone">): boolean {
  return vm.cell === "blue" && !isDefenderHost(vm) && !DEFENDER_TOOLING_ROLES.has((vm.roleTag || "").toLowerCase())
}
