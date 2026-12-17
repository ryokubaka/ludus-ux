/**
 * pve-hotclone install runs as root. The helper resolves vX.Y.Z itself.
 * A commit on the command line is only an equality check against that lookup.
 */
import { readFileSync } from "node:fs"
import path from "node:path"
import { describe, expect, it } from "vitest"
import { HOTCLONE_MAX_TAG, HOTCLONE_MIN_TAG } from "@/lib/hotclone/constants"

const helper = readFileSync(path.join(process.cwd(), "scripts/lux-host/lux-host"), "utf8")
const hostOps = readFileSync(path.join(process.cwd(), "src/lib/hotclone/host-ops.ts"), "utf8")

describe("hotclone tag resolution", () => {
  it("does not check out a commit the caller supplies", () => {
    expect(helper).not.toContain("HC_PINS=")
    expect(helper).not.toContain("HC_PIN_REFS=")
    expect(helper).toContain(`HC_TAG_MIN=${HOTCLONE_MIN_TAG}`)
    expect(helper).toContain(`HC_TAG_MAX=${HOTCLONE_MAX_TAG}`)
    expect(helper).toContain('ls-remote --tags -- "$repo"')
    expect(helper).toContain("-c protocol.file.allow=never")
    expect(helper).toContain('die "tag moved"')
    expect(helper).toContain('clone --quiet --depth 1 --branch "$tag"')
    expect(helper).not.toContain('--branch "$commit"')
    expect(helper).not.toContain('--branch "$ref"')
    expect(helper).toContain("verify_update_hmac")
    const install = hostOps.slice(hostOps.indexOf("async installPinned"))
    expect(install).toContain('["hotclone-install", "pinned", tag, commit.toLowerCase()]')
    expect(install).not.toContain("git clone")
    expect(install).not.toContain("checkout")
  })
})
