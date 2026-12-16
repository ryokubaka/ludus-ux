import { describe, expect, it } from "vitest"
import { HOTCLONE_DEFAULT_REPO, HOTCLONE_DEFAULT_TAG, HOTCLONE_PINS } from "@/lib/hotclone/constants"
import { pluginUpdateOffer } from "@/lib/hotclone/plugin-update"
import type { HotclonePluginStatus } from "@/lib/hotclone/types"

const OLD = "d95a99500741e2bdf47cffe7cfcecfccfe1472b3"
const PIN = HOTCLONE_PINS[HOTCLONE_DEFAULT_TAG]!

function status(over: Partial<Pick<HotclonePluginStatus, "installed" | "version" | "source">> = {}) {
  return {
    installed: true,
    version: "0.1.0",
    source: { repo: HOTCLONE_DEFAULT_REPO, tag: "v0.1.0", commit: OLD },
    ...over,
  }
}

describe("pluginUpdateOffer", () => {
  it("offers the pin when official 0.1.0 is installed, including a host that is not compatible", () => {
    expect(pluginUpdateOffer(status())).toEqual({
      targetTag: "v0.2.0",
      targetCommit: PIN,
      installedVersion: "0.1.0",
    })
  })

  it("offers the pin when the official commit does not match, even if the version string matches", () => {
    expect(pluginUpdateOffer(status({ version: "0.2.0", source: { repo: HOTCLONE_DEFAULT_REPO, tag: "v0.2.0", commit: "a".repeat(40) } }))).toEqual({
      targetTag: "v0.2.0",
      targetCommit: PIN,
      installedVersion: "0.2.0",
    })
  })

  it("offers the pin when an official install recorded no commit and an older version", () => {
    expect(pluginUpdateOffer(status({ source: { repo: null, tag: null, commit: null } }))?.targetTag).toBe("v0.2.0")
    expect(pluginUpdateOffer(status({ source: { repo: `${HOTCLONE_DEFAULT_REPO}.git`, tag: "v0.1.0", commit: OLD } }))?.targetTag).toBe("v0.2.0")
  })

  it("is quiet when the pinned commit is already installed", () => {
    expect(pluginUpdateOffer(status({
      version: "0.2.0",
      source: { repo: HOTCLONE_DEFAULT_REPO, tag: "v0.2.0", commit: PIN },
    }))).toBeNull()
  })

  it("does not offer a downgrade when the official install is newer than the pin", () => {
    expect(pluginUpdateOffer(status({
      version: "0.3.0",
      source: { repo: HOTCLONE_DEFAULT_REPO, tag: "v0.3.0", commit: "b".repeat(40) },
    }))).toBeNull()
  })

  it("leaves a custom source alone", () => {
    expect(pluginUpdateOffer(status({
      source: { repo: "https://example.com/me/pve-hotclone", tag: "v0.1.0", commit: OLD },
    }))).toBeNull()
  })

  it("is null when nothing is installed, including a not-compatible empty host", () => {
    expect(pluginUpdateOffer(status({ installed: false, version: null, source: { repo: null, tag: null, commit: null } }))).toBeNull()
  })
})
