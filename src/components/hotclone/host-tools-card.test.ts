import { describe, expect, it } from "vitest"
import { luxHostOutdated } from "@/components/hotclone/host-tools-card"
import type { HotclonePluginStatus } from "@/lib/hotclone/types"

function statusWithVersion(luxHostVersion: number | null): HotclonePluginStatus {
  return {
    installed: false,
    version: null,
    parts: { cli: false, helper: false, module: false, registered: false, moduleLoads: false, api: null },
    needsRepair: false,
    busy: false,
    source: { repo: null, tag: null, commit: null },
    host: null,
    ready: false,
    problem: null,
    luxHostVersion,
    checkedAt: 1,
  }
}

describe("luxHostOutdated", () => {
  it("treats null (missing or < v10 helper) as outdated", () => {
    expect(luxHostOutdated(statusWithVersion(null))).toBe(true)
  })

  it("treats versions below v10 as outdated and v10+ as current", () => {
    expect(luxHostOutdated(statusWithVersion(9))).toBe(true)
    expect(luxHostOutdated(statusWithVersion(10))).toBe(false)
    expect(luxHostOutdated(statusWithVersion(11))).toBe(false)
  })
})
