/**
 * Whether Settings → Host Tools should offer an in-place update to the tag
 * the host just resolved. Official installs only. A custom source is left alone.
 */
import { HOTCLONE_DEFAULT_REPO } from "@/lib/hotclone/constants"
import { compareHotcloneTags } from "@/lib/hotclone/plugin-tags"
import type { HotclonePluginStatus, HotcloneRelease } from "@/lib/hotclone/types"

export interface HotcloneUpdateOffer {
  targetTag: string
  targetCommit: string
  installedVersion: string | null
}

export function normalizePluginRepo(repo: string): string {
  return repo.trim().replace(/\/+$/, "").replace(/\.git$/i, "").toLowerCase()
}

/** True when this install came from the default pve-hotclone repo, or recorded no repo. */
export function isOfficialPluginSource(source: HotclonePluginStatus["source"]): boolean {
  const repo = source.repo?.trim() ?? ""
  if (!repo) return true
  return normalizePluginRepo(repo) === normalizePluginRepo(HOTCLONE_DEFAULT_REPO)
}

/**
 * An installed official plugin that is older than `release`, or on the same
 * version with a different commit. Null when it is current, not installed,
 * newer than the release, from a custom repository, or when no release was resolved.
 */
export function pluginUpdateOffer(
  status: Pick<HotclonePluginStatus, "installed" | "version" | "source">,
  release: Pick<HotcloneRelease, "tag" | "commit"> | null,
): HotcloneUpdateOffer | null {
  if (!status.installed || !release) return null
  if (!isOfficialPluginSource(status.source)) return null
  const targetTag = release.tag
  const targetCommit = release.commit.trim().toLowerCase()
  if (!targetCommit) return null
  const installedCommit = status.source.commit?.trim().toLowerCase() ?? ""
  if (installedCommit === targetCommit) return null
  const installed = compareHotcloneTags(`v${(status.version ?? "").replace(/^v/, "")}`, targetTag)
  if (installed !== null && installed > 0) return null
  if (!installedCommit && installed === 0) return null
  return { targetTag, targetCommit, installedVersion: status.version }
}
