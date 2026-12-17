import { describe, expect, it } from "vitest"
import { HOTCLONE_DEFAULT_REPO } from "@/lib/hotclone/constants"
import { pluginUpdateOffer } from "@/lib/hotclone/plugin-update"
import type { HotclonePluginStatus, HotcloneRelease } from "@/lib/hotclone/types"

const OLD = "d95a99500741e2bdf47cffe7cfcecfccfe1472b3"
const PRERELEASE = "8ea01f44e1133e1fa50b674296500efd5243c199"
const PUBLISHED = "bc1e397c9780dad88c3e432032227602e8df4e18"

const release: HotcloneRelease = {
  repo: HOTCLONE_DEFAULT_REPO,
  tag: "v0.2.0",
  commit: PUBLISHED,
}

function status(over: Partial<Pick<HotclonePluginStatus, "installed" | "version" | "source">> = {}) {
  return {
    installed: true,
    version: "0.1.0",
    source: { repo: HOTCLONE_DEFAULT_REPO, tag: "v0.1.0", commit: OLD },
    ...over,
  }
}

describe("pluginUpdateOffer", () => {
  it("offers the resolved tag when official 0.1.0 is installed", () => {
    expect(pluginUpdateOffer(status(), release)).toEqual({
      targetTag: "v0.2.0",
      targetCommit: PUBLISHED,
      installedVersion: "0.1.0",
    })
  })

  it("offers the published tag when the official 0.2.0 commit is an older build", () => {
    expect(pluginUpdateOffer(status({
      version: "0.2.0",
      source: { repo: HOTCLONE_DEFAULT_REPO, tag: "v0.2.0", commit: PRERELEASE },
    }), release)).toEqual({
      targetTag: "v0.2.0",
      targetCommit: PUBLISHED,
      installedVersion: "0.2.0",
    })
  })

  it("offers the resolved tag when an official install recorded no commit and an older version", () => {
    expect(pluginUpdateOffer(status({ source: { repo: null, tag: null, commit: null } }), release)?.targetTag).toBe("v0.2.0")
    expect(pluginUpdateOffer(status({ source: { repo: `${HOTCLONE_DEFAULT_REPO}.git`, tag: "v0.1.0", commit: OLD } }), release)?.targetCommit).toBe(PUBLISHED)
  })

  it("is quiet when the resolved commit is already installed", () => {
    expect(pluginUpdateOffer(status({
      version: "0.2.0",
      source: { repo: HOTCLONE_DEFAULT_REPO, tag: "v0.2.0", commit: PUBLISHED },
    }), release)).toBeNull()
  })

  it("does not offer a downgrade when the official install is newer than the resolved tag", () => {
    expect(pluginUpdateOffer(status({
      version: "0.3.0",
      source: { repo: HOTCLONE_DEFAULT_REPO, tag: "v0.3.0", commit: "b".repeat(40) },
    }), release)).toBeNull()
  })

  it("is quiet when the host could not resolve a tag", () => {
    expect(pluginUpdateOffer(status(), null)).toBeNull()
  })

  it("leaves a custom source alone", () => {
    expect(pluginUpdateOffer(status({
      source: { repo: "https://example.com/me/pve-hotclone", tag: "v0.1.0", commit: OLD },
    }), release)).toBeNull()
  })

  it("is null when nothing is installed", () => {
    expect(pluginUpdateOffer(status({ installed: false, version: null, source: { repo: null, tag: null, commit: null } }), release)).toBeNull()
  })
})
