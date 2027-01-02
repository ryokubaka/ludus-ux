import type { RangeObject } from "@/lib/core/types"

export const BASE_POLL_MS = 15_000
export const MAX_IDLE_POLL_MS = 60_000
/** Unchanged polls before backing off. Actions often take effect a little later. */
const GRACE_POLLS = 4

export function idlePollIntervalMs(unchangedPolls: number): number {
  if (unchangedPolls < GRACE_POLLS) return BASE_POLL_MS
  const steps = Math.floor((unchangedPolls - GRACE_POLLS) / 2) + 1
  return Math.min(BASE_POLL_MS * 2 ** Math.min(steps, 4), MAX_IDLE_POLL_MS)
}

export function isBusyRangeState(state: unknown): boolean {
  const s = String(state ?? "").toUpperCase()
  return s === "DEPLOYING" || s === "WAITING" || s === "DESTROYING"
}

/** The fields a viewer would notice changing. */
export function rangeSignature(range: RangeObject | null | undefined): string {
  if (!range) return ""
  const vms = (range.VMs ?? range.vms ?? [])
    .map((vm) => `${vm.proxmoxID}:${vm.name}:${vm.poweredOn ? 1 : 0}:${vm.ip ?? ""}`)
    .sort()
  return JSON.stringify([
    range.rangeID, range.name, range.rangeState, range.lastDeployment, range.numberOfVMs,
    range.testingEnabled, range.description, range.purpose, range.allowedDomains, range.allowedIPs, vms,
  ])
}

/** Tracks how long one polled value has stayed the same. */
export function createIdlePollTracker(now: () => number = Date.now) {
  let key = ""
  let signature = ""
  let unchanged = 0
  let lastAt = 0
  return {
    record(nextKey: string, nextSignature: string): void {
      const at = now()
      // A read well before its turn was asked for by an action or a returning user.
      const early = at - lastAt < idlePollIntervalMs(unchanged) / 2
      unchanged = nextKey === key && nextSignature === signature && !early ? unchanged + 1 : 0
      key = nextKey
      signature = nextSignature
      lastAt = at
    },
    reset(): void {
      unchanged = 0
    },
    intervalMs(forKey: string): number {
      return forKey === key ? idlePollIntervalMs(unchanged) : BASE_POLL_MS
    },
  }
}
