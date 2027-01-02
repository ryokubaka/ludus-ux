/**
 * What the Red infrastructure tab can do right now, and why not. Each action depends on VMs
 * and services that a range deploy brings up one after another, so the tab says which is missing.
 */
import type { ExerciseSlotStatus } from "@/lib/exercise/types"

export type AdaptixState = "ready" | "not_installed" | "unreachable" | "no_vm"

export interface RedInfraReadiness {
  adaptix: {
    present: boolean
    vmName: string | null
    state: AdaptixState
    payloadBuilder: boolean | null
    error: string | null
    listeners: Array<{ regName: string; status: string }>
  }
  redirector: { present: boolean; reachable: boolean }
  fakeInternet: { reachable: boolean; serviceActive: boolean; caReady: boolean }
}

export const ADAPTIX_BADGE: Record<AdaptixState, { label: string; tone: "success" | "warning" | "error" | "neutral" }> = {
  ready: { label: "Running", tone: "success" },
  not_installed: { label: "Not installed", tone: "warning" },
  unreachable: { label: "Not answering", tone: "error" },
  no_vm: { label: "No VM", tone: "neutral" },
}

/** What is wrong with Adaptix and what gets it going. Null when it is running. */
export function adaptixDetail(data: RedInfraReadiness, slotStatus: ExerciseSlotStatus): string | null {
  switch (data.adaptix.state) {
    case "ready":
      return null
    case "not_installed":
      return slotStatus === "error"
        ? "The range deploy failed before it installed Adaptix. The range has to be deployed again."
        : "The range deploy installs Adaptix. If the deploy has finished, deploy the range again."
    case "no_vm":
      return "This team's range has no Kali VM for Adaptix."
    case "unreachable":
      return [data.adaptix.error, "Check that the VM is on, then refresh."].filter(Boolean).join(" ")
  }
}

const adaptixProblem = (state: AdaptixState) =>
  state === "not_installed" ? "Adaptix is not installed" : state === "no_vm" ? "There is no Adaptix VM" : "Adaptix is not answering"

/** Why a redirector domain cannot be added with these choices, or null when it can. */
export function redirectorBlock(
  data: RedInfraReadiness,
  mode: "https-terminate" | "redirect",
  createListener: boolean,
): string | null {
  if (!data.redirector.present) return "This team's range has no redirector VM, so no domain can be added."
  if (!data.redirector.reachable) return "The redirector is not answering, so no domain can be added."
  const { reachable, serviceActive, caReady } = data.fakeInternet
  if (!reachable || !serviceActive || !caReady) {
    return "The fake internet server issues the domain and its certificate, and it is not ready."
  }
  if (mode !== "https-terminate") return null
  if (!data.adaptix.present) return "Forwarding needs an Adaptix VM, and this team's range has none."
  if (createListener && data.adaptix.state !== "ready") {
    return `${adaptixProblem(data.adaptix.state)}, so LUX cannot create the listener. Untick "Create the listener too" or redirect to another site.`
  }
  return null
}

const isRunningBeacon = (listener: { regName: string; status: string }) =>
  (!listener.regName || listener.regName === "BeaconHTTP") && listener.status === "Listen"

/** Why no payload can be built, or null when one can. */
export function payloadBlock(data: RedInfraReadiness): string | null {
  const { state, payloadBuilder, vmName, listeners } = data.adaptix
  if (state !== "ready") return `${adaptixProblem(state)}, so no payload can be built.`
  if (payloadBuilder === false) {
    return `The Reflectra loader is not installed on ${vmName ?? "the Adaptix VM"}, so payloads cannot be built. The range deploy installs it.`
  }
  if (listeners.length === 0) {
    return 'A payload calls back through a listener. Add a redirector with "Create the listener too" first.'
  }
  if (!listeners.some(isRunningBeacon)) {
    return "No BeaconHTTP listener is running. Add its redirector again to restart it."
  }
  return null
}

export function listenersEmptyText(state: AdaptixState, canAct: boolean): string {
  if (state !== "ready") return "Listeners show here once Adaptix is running."
  return canAct ? 'None yet. Add a redirector below with "Create the listener too" ticked.' : "None yet."
}

export function agentsEmptyText(listenerCount: number): string {
  return listenerCount > 0
    ? "None have checked in yet. An agent appears after a payload is run on a target."
    : "None yet. Agents check in through a listener."
}
