import { describe, expect, it } from "vitest"
import {
  describeReadyExtensionSets,
  findReadyBlueprintSource,
  findReadyGoadSourcesForLab,
  matchBestGoadHotclone,
} from "@/lib/hotclone/ready-match"
import type { HotcloneReadyCatalog, HotcloneReadyItem } from "@/lib/hotclone/types"

function item(partial: Partial<HotcloneReadyItem> & Pick<HotcloneReadyItem, "id" | "kind" | "label">): HotcloneReadyItem {
  return {
    blueprintId: null,
    goadLab: null,
    goadExtensions: [],
    published: true,
    vmCount: 2,
    ramMb: 4096,
    vms: [],
    vlans: [10],
    readyAt: 1000,
    cloneCount: 0,
    ...partial,
  }
}

const catalog: HotcloneReadyCatalog = {
  pluginReady: true,
  items: [
    item({ id: "hcs_bp_pub", kind: "blueprint", label: "Smoke BP", blueprintId: "bp-1", published: true }),
    item({ id: "hcs_bp_unpub", kind: "blueprint", label: "Smoke BP Draft", blueprintId: "bp-1", published: false }),
    item({ id: "hcs_goad_base", kind: "goad", label: "GOAD-Mini Base", goadLab: "GOAD-Mini", goadExtensions: [] }),
    item({ id: "hcs_goad_elk", kind: "goad", label: "GOAD-Mini + ELK", goadLab: "GOAD-Mini", goadExtensions: ["elk"] }),
  ],
}

describe("ready-match", () => {
  it("finds a published blueprint source first and respects pluginReady", () => {
    expect(findReadyBlueprintSource(catalog, "bp-1")?.id).toBe("hcs_bp_pub")
    expect(findReadyBlueprintSource(catalog, "missing")).toBeNull()
    expect(findReadyBlueprintSource({ ...catalog, pluginReady: false }, "bp-1")).toBeNull()
  })

  it("lists all ready GOAD sources for a lab", () => {
    expect(findReadyGoadSourcesForLab(catalog, "GOAD-Mini").map((s) => s.id)).toEqual([
      "hcs_goad_base",
      "hcs_goad_elk",
    ])
    expect(findReadyGoadSourcesForLab(catalog, "NHA")).toEqual([])
  })

  it("picks the richest compatible GOAD Hot Clone subset and computes extra extensions", () => {
    const baseExact = matchBestGoadHotclone(catalog, "GOAD-Mini", [])
    expect(baseExact?.source.id).toBe("hcs_goad_base")
    expect(baseExact?.includedExtensions).toEqual([])
    expect(baseExact?.extraExtensions).toEqual([])

    const elkExact = matchBestGoadHotclone(catalog, "GOAD-Mini", ["elk"])
    expect(elkExact?.source.id).toBe("hcs_goad_elk")
    expect(elkExact?.includedExtensions).toEqual(["elk"])
    expect(elkExact?.extraExtensions).toEqual([])

    const elkPlusW11 = matchBestGoadHotclone(catalog, "GOAD-Mini", ["elk", "w11-23h2"])
    expect(elkPlusW11?.source.id).toBe("hcs_goad_elk")
    expect(elkPlusW11?.includedExtensions).toEqual(["elk"])
    expect(elkPlusW11?.extraExtensions).toEqual(["w11-23h2"])

    const w11Only = matchBestGoadHotclone(catalog, "GOAD-Mini", ["w11-23h2"])
    expect(w11Only?.source.id).toBe("hcs_goad_base")
    expect(w11Only?.includedExtensions).toEqual([])
    expect(w11Only?.extraExtensions).toEqual(["w11-23h2"])
  })

  it("returns null when no source is a subset of selected extensions", () => {
    const onlyElk: HotcloneReadyCatalog = {
      pluginReady: true,
      items: [item({ id: "hcs_goad_elk", kind: "goad", label: "GOAD-Mini + ELK", goadLab: "GOAD-Mini", goadExtensions: ["elk"] })],
    }
    expect(matchBestGoadHotclone(onlyElk, "GOAD-Mini", [])).toBeNull()
    expect(matchBestGoadHotclone(onlyElk, "GOAD-Mini", ["w11-23h2"])).toBeNull()
  })

  it("formats extension sets cleanly", () => {
    expect(describeReadyExtensionSets(findReadyGoadSourcesForLab(catalog, "GOAD-Mini"))).toBe("Base lab · elk")
  })
})
