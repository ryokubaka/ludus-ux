import { describe, expect, it } from "vitest"
import { rangeConfigYaml } from "@/lib/range/range-config-yaml"

describe("rangeConfigYaml", () => {
  it("returns the same string for both response shapes", () => {
    expect(rangeConfigYaml("ludus: []")).toBe("ludus: []")
    expect(rangeConfigYaml({ result: "ludus: []" })).toBe("ludus: []")
  })
  it("never puts a JSON wrapper in the editor", () => {
    for (const empty of [undefined, null, {}, { result: "" }, { result: 3 }]) expect(rangeConfigYaml(empty)).toBe("")
  })
})
