import { findVmForHost } from "@/lib/exercise/effect-targets"
import type { ExerciseInject, ExerciseSlot, ExerciseVm } from "@/lib/exercise/types"

type Team = Pick<ExerciseSlot, "name" | "rangeId" | "rangeNumber">
type TeamVm = Pick<ExerciseVm, "name" | "hostname" | "ip">

const ADDRESS = /\b10\.(?:X|\{\{\s*range_second_octet\s*\}\})(?=\.)/g
const TOKEN = /\{\{\s*([A-Za-z_]+)(?:\.([A-Za-z0-9_-]+))?\s*\}\}/g

export function hasTeamPlaceholders(text: string): boolean {
  return new RegExp(ADDRESS.source).test(text) || new RegExp(TOKEN.source).test(text)
}

function rangeNumber(team: Team, vms: readonly TeamVm[]): string | null {
  if (team.rangeNumber != null) return String(team.rangeNumber)
  for (const vm of vms) {
    const m = /^10\.(\d+)\./.exec(vm.ip ?? "")
    if (m) return m[1]!
  }
  return null
}

/**
 * Fill one team's details into notification text: `10.X.`, `{{ range_second_octet }}`,
 * `{{ range_id }}`, `{{ team }}`, and `{{ ip.<host> }}`. Unknown placeholders stay as written.
 */
export function fillTeamText(text: string, team: Team, vms: readonly TeamVm[]): string {
  const octet = rangeNumber(team, vms)
  const filled = octet ? text.replace(ADDRESS, `10.${octet}`) : text
  return filled.replace(TOKEN, (whole, key: string, host: string | undefined) => {
    switch (key.toLowerCase()) {
      case "range_second_octet":
        return octet ?? whole
      case "range_id":
        return team.rangeId
      case "team":
        return team.name
      case "ip":
        return (host && findVmForHost(vms, host)?.ip) || whole
      default:
        return whole
    }
  })
}

export function injectTextForTeam<T extends Pick<ExerciseInject, "title" | "body">>(inject: T, team: Team, vms: readonly TeamVm[]): T {
  if (!hasTeamPlaceholders(inject.title) && !hasTeamPlaceholders(inject.body)) return inject
  return { ...inject, title: fillTeamText(inject.title, team, vms), body: fillTeamText(inject.body, team, vms) }
}
