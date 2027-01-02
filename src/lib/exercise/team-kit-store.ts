import "server-only"

import { resolveExerciseLudusApiKey } from "@/lib/exercise/service-auth"
import { sharedRead } from "@/lib/exercise/shared-read"
import { readRangeConfig } from "@/lib/exercise/slot-lifecycle"
import { parseKitConfig, type VmKitConfig } from "@/lib/exercise/team-kit"

const configs = sharedRead<Map<string, VmKitConfig> | null>(5 * 60_000)

/** The range config of a team, or null when it cannot be read. */
export async function loadKitConfig(rangeId: string, fallbackAdminKey?: string, fresh = false): Promise<Map<string, VmKitConfig> | null> {
  const apiKey = resolveExerciseLudusApiKey(fallbackAdminKey)
  if (!apiKey) return null
  return configs
    .get(rangeId, async () => {
      const read = await readRangeConfig(apiKey, rangeId)
      if (read.error) throw new Error(read.error)
      return parseKitConfig(read.yaml, rangeId)
    }, fresh)
    .catch(() => null)
}
