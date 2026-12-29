import { describe, expect, it } from "vitest"
import { deleteConfirmText } from "@/components/hotclone/source-table"

describe("deleteConfirmText", () => {
  it("says the range stays when LUX has no record of creating it", () => {
    const text = deleteConfirmText({ label: "GOAD", rangeId: "HC-goad" })
    expect(text).toContain("stay in Ludus")
    expect(text).not.toContain("destroys")
  })

  it("says the range is destroyed when LUX created it", () => {
    expect(deleteConfirmText({ label: "Lab", rangeId: "HC-lab", createdByLux: true })).toContain("destroys range HC-lab")
  })
})
