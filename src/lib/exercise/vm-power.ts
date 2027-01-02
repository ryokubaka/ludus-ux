import { getExerciseRoeRule, type ExerciseRoeRule } from "@/lib/exercise/roe"
import type { ExerciseVm } from "@/lib/exercise/types"

export const VM_POWER_ACTIONS = ["start", "reboot", "shutdown", "reset", "stop"] as const
export type VmPowerAction = (typeof VM_POWER_ACTIONS)[number]

export const VM_POWER_LABEL: Record<VmPowerAction, string> = {
  start: "Start",
  reboot: "Restart",
  shutdown: "Shut down",
  reset: "Force restart",
  stop: "Force off",
}

export const VM_POWER_DETAIL: Record<VmPowerAction, string> = {
  start: "The VM starts.",
  reboot: "The guest shuts down cleanly and starts again.",
  shutdown: "The guest shuts down cleanly and stays off.",
  reset: "The VM restarts at once, as if reset by its button. Unsaved work is lost.",
  stop: "The VM turns off at once, as if unplugged. Unsaved work is lost.",
}

export const isVmPowerAction = (v: unknown): v is VmPowerAction => VM_POWER_ACTIONS.includes(v as VmPowerAction)

/** Actions that make sense in this power state. Unknown state offers all of them. */
export function validPowerActions(poweredOn: boolean | null | undefined): readonly VmPowerAction[] {
  if (poweredOn == null) return VM_POWER_ACTIONS
  return poweredOn ? VM_POWER_ACTIONS.filter((a) => a !== "start") : ["start"]
}

/** The rule a blue member's power action is reviewed under. */
export function powerActionRule(vm: Pick<ExerciseVm, "zone" | "roleTag">, action: VmPowerAction): ExerciseRoeRule | null {
  if (action === "start") return null
  const role = vm.roleTag ?? ""
  if (vm.zone === "ot" || ["plc", "sim", "hmi"].includes(role)) return getExerciseRoeRule("unauthorized_ot_reboot") ?? null
  if (role === "dc" || role === "so") return getExerciseRoeRule("core_infra_disruption") ?? null
  return null
}
