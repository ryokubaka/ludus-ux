/**
 * pve-hotclone tags this LUX build will install. Browser-safe.
 *
 * The same floor and ceiling are repeated in `scripts/lux-host/lux-host`.
 * `constants.test.ts` fails when they differ. The helper resolves the tag
 * with `git ls-remote` and does not accept a commit the UI names.
 */
import { HOTCLONE_MAX_TAG, HOTCLONE_MIN_TAG } from "@/lib/hotclone/constants"

export const HOTCLONE_TAG_RE = /^v[0-9]{1,4}\.[0-9]{1,4}\.[0-9]{1,4}$/

export const HOTCLONE_TAGS_UNAVAILABLE =
  "The host could not read tags from the pve-hotclone repository. Install and update stay off until it can."

export const HOTCLONE_TAG_MOVED =
  "That tag moved since Host Tools looked it up. Check again, then install."

function parts(tag: string): [number, number, number] | null {
  const match = HOTCLONE_TAG_RE.exec(tag.trim())
  if (!match) return null
  const body = match[0].slice(1).split(".")
  return [Number(body[0]), Number(body[1]), Number(body[2])]
}

/** Negative when `left` is older than `right`. Null when either tag is not vX.Y.Z. */
export function compareHotcloneTags(left: string, right: string): number | null {
  const a = parts(left)
  const b = parts(right)
  if (!a || !b) return null
  for (let i = 0; i < 3; i++) {
    if (a[i] !== b[i]) return a[i]! - b[i]!
  }
  return 0
}

/** Inclusive floor, exclusive ceiling. This build stays inside 0.2.x. */
export function isHotcloneTagAllowed(tag: string): boolean {
  const floor = compareHotcloneTags(tag, HOTCLONE_MIN_TAG)
  const ceiling = compareHotcloneTags(tag, HOTCLONE_MAX_TAG)
  return floor !== null && ceiling !== null && floor >= 0 && ceiling < 0
}
