/**
 * Whether Settings → Host Tools should offer an in-place update to the pinned
 * pve-hotclone release. Official installs only. A custom source is left alone.
 */
import { HOTCLONE_DEFAULT_REPO, HOTCLONE_DEFAULT_TAG, HOTCLONE_PINS } from "@/lib/hotclone/constants"
import type { HotclonePluginStatus } from "@/lib/hotclone/types"

export interface HotcloneUpdateOffer {
  targetTag: string
  targetCommit: string
  installedVersion: string | null
}

function normalizeRepo(repo: string): string {
  return repo.trim().replace(/\/+$/, "").replace(/\.git$/i, "").toLowerCase()
}

function parseSemver(value: string | null | undefined): [number, number, number] | null {
  if (!value) return null
  const match = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(value.trim())
  if (!match) return null
  return [Number(match[1]), Number(match[2]), Number(match[3])]
}

function compareSemver(left: [number, number, number], right: [number, number, number]): number {
  for (let i = 0; i < 3; i++) {
    if (left[i] !== right[i]) return left[i]! - right[i]!
  }
  return 0
}

/** True when this install came from the default pve-hotclone repo, or recorded no repo. */
export function isOfficialPluginSource(source: HotclonePluginStatus["source"]): boolean {
  const repo = source.repo?.trim() ?? ""
  if (!repo) return true
  return normalizeRepo(repo) === normalizeRepo(HOTCLONE_DEFAULT_REPO)
}

/**
 * An installed official plugin that is older than the pin, or on the pin's
 * version with a different commit. Null when it is current, not installed,
 * newer than the pin, or from a custom repository.
 */
export function pluginUpdateOffer(
  status: Pick<HotclonePluginStatus, "installed" | "version" | "source">,
): HotcloneUpdateOffer | null {
  if (!status.installed) return null
  if (!isOfficialPluginSource(status.source)) return null
  const targetTag = HOTCLONE_DEFAULT_TAG
  const targetCommit = HOTCLONE_PINS[targetTag]
  if (!targetCommit) return null
  const installedCommit = status.source.commit?.trim().toLowerCase() ?? ""
  if (installedCommit === targetCommit) return null
  const installed = parseSemver(status.version)
  const target = parseSemver(targetTag)
  if (installed && target && compareSemver(installed, target) > 0) return null
  if (!installedCommit && installed && target && compareSemver(installed, target) === 0) return null
  return { targetTag, targetCommit, installedVersion: status.version }
}
