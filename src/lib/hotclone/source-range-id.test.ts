import { describe, expect, it } from "vitest"
import { HOTCLONE_SOURCE_RANGE_ID } from "@/lib/hotclone/constants"
import { hotcloneSourceRangeId, sourceRangeTypeCode, sourceRangeTypeLabel } from "@/lib/hotclone/source-range-id"

describe("hotclone source range ids", () => {
  it("encodes the range type in the two letters after HC", () => {
    expect(sourceRangeTypeCode("blueprint")).toBe("BP")
    expect(sourceRangeTypeCode("goad", "GOAD-Mini")).toBe("GM")
    expect(sourceRangeTypeCode("goad", "GOAD-Light")).toBe("GL")
    expect(sourceRangeTypeCode("goad", "GOAD")).toBe("GD")
    expect(sourceRangeTypeCode("goad", "DRACARYS")).toBe("DR")
    expect(sourceRangeTypeCode("goad", "custom-lab")).toBe("GX")
    expect(sourceRangeTypeLabel("blueprint")).toBe("Blueprint")
    expect(sourceRangeTypeLabel("goad", "GOAD-Mini")).toBe("GOAD-Mini")
  })

  it("keeps the reserved HC plus six letters or digits shape", () => {
    expect(hotcloneSourceRangeId("blueprint", null, "ab12cd")).toBe("HCBPAB12")
    expect(hotcloneSourceRangeId("goad", "GOAD-Mini", "q402ec")).toBe("HCGMQ402")
    expect(HOTCLONE_SOURCE_RANGE_ID.test(hotcloneSourceRangeId("goad", "GOAD"))).toBe(true)
    expect(HOTCLONE_SOURCE_RANGE_ID.test(hotcloneSourceRangeId("blueprint"))).toBe(true)
  })
})
