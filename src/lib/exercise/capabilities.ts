import type { ExerciseSlot, ExerciseVm } from "@/lib/exercise/types"

export interface ExerciseCapabilities {
  redInfra: boolean
  emulation: boolean
}

const named = (vm: ExerciseVm, words: string) => new RegExp(`(^|[-_])(${words})\\d*(?=$|[-_])`, "i").test(vm.name)
const isRedirector = (vm: ExerciseVm) => vm.roleTag === "redirector" || named(vm, "cdn|redirector")
const isKali = (vm: ExerciseVm) => vm.cell !== "control" && (vm.roleTag === "kali" || named(vm, "kali"))
const isFakeInternet = (vm: ExerciseVm) => !isRedirector(vm) && (vm.roleTag === "inet" || (vm.zone === "inet" && vm.cell !== "red") || named(vm, "inet|hollownet|fakeinet"))
const isWorkstation = (vm: ExerciseVm) =>
  vm.cell === "blue" && vm.os === "windows" && (vm.roleTag === "workstation" || (vm.zone === "it" && vm.roleTag !== "dc" && vm.roleTag !== "analyst"))

/** Which optional tools the team ranges support. Both stay on until a range has VMs to judge by. */
export function exerciseCapabilities(slots: readonly Pick<ExerciseSlot, "id" | "blueprintId">[], vms: readonly ExerciseVm[]): ExerciseCapabilities {
  if (vms.length === 0) return { redInfra: true, emulation: true }
  // The lite blueprint has a Windows workstation without user emulation.
  const lite = new Set(slots.filter((s) => /training-range-lite$/.test(s.blueprintId || "")).map((s) => s.id))
  return {
    redInfra: vms.some((vm) => isKali(vm) || isRedirector(vm)),
    emulation: vms.some((vm) => isFakeInternet(vm) || (isWorkstation(vm) && !lite.has(vm.slotId))),
  }
}
