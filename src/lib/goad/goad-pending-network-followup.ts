/**
 * When the GOAD instance page should apply a saved network snapshot after a task.
 * A failed task must not consume the snapshot or start `tags=network`.
 */
import { networkSectionEqual, type NetworkSnapshot } from "@/lib/range/network-rules"

/** Only a successful GOAD task may consume pending-network. */
export function goadTaskShouldApplyPendingNetwork(exitCode: number | null): boolean {
  return exitCode === 0
}

/**
 * Skip `tags=network` when the range config already matches the snapshot
 * (for example an empty `rules: []` that GOAD just wrote) and the deploy that
 * wrote it ran the `network` tag. Saved rules alone have not reached the router.
 */
export function shouldStartPendingNetworkDeploy(
  yaml: string | null | undefined,
  snapshot: NetworkSnapshot,
  deployCoversNetwork: boolean,
): boolean {
  if (deployCoversNetwork && typeof yaml === "string" && yaml.length > 0 && networkSectionEqual(yaml, snapshot)) return false
  return true
}
