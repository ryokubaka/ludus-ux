import { describe, expect, it } from "vitest"
import {
  deployRequestForBlueprintDialog,
  deployRequestForBuilder,
  deployRequestForGoadWizard,
  deployRequestForRangeWizard,
} from "./deploy-request"

const SOURCE = "hcs_abcd1234"
const RULES = { inter_vlan_default: "REJECT", rules: [{ name: "dc", vlan_src: 10, vlan_dst: 10, protocol: "all", ports: "all", action: "ACCEPT" }] }

describe("deployRequestForBlueprintDialog", () => {
  it("targets a new range with the dialog's ID and name", () => {
    expect(deployRequestForBlueprintDialog({ sourceId: SOURCE, rangeId: " bp-range ", name: " My range " })).toEqual({
      sourceId: SOURCE,
      target: { mode: "new", rangeId: "bp-range", name: "My range" },
      entry: "blueprints",
    })
  })

  it("names the range after its ID when the name is blank and keeps a description", () => {
    expect(
      deployRequestForBlueprintDialog({ sourceId: SOURCE, rangeId: "bp-range", name: "  ", description: "From blueprint" }),
    ).toEqual({
      sourceId: SOURCE,
      target: { mode: "new", rangeId: "bp-range", name: "bp-range", description: "From blueprint" },
      entry: "blueprints",
    })
  })

  it("never sends network rules", () => {
    expect(deployRequestForBlueprintDialog({ sourceId: SOURCE, rangeId: "r1", name: "n" })).not.toHaveProperty("networkRules")
  })

  it("rejects a missing range ID or source", () => {
    expect(() => deployRequestForBlueprintDialog({ sourceId: SOURCE, rangeId: " ", name: "n" })).toThrow(/range ID/)
    expect(() => deployRequestForBlueprintDialog({ sourceId: "", rangeId: "r1", name: "n" })).toThrow(/source/)
  })
})

describe("deployRequestForRangeWizard", () => {
  it("builds a new-range target", () => {
    expect(deployRequestForRangeWizard({ sourceId: SOURCE, rangeMode: "new", rangeId: "wiz-1", name: "Wizard range" })).toEqual({
      sourceId: SOURCE,
      target: { mode: "new", rangeId: "wiz-1", name: "Wizard range" },
      entry: "range-new",
    })
  })

  it("builds an existing-range target and drops the name", () => {
    expect(deployRequestForRangeWizard({ sourceId: SOURCE, rangeMode: "existing", rangeId: "user1", name: "ignored" })).toEqual({
      sourceId: SOURCE,
      target: { mode: "existing", rangeId: "user1" },
      entry: "range-new",
    })
  })
})

describe("deployRequestForGoadWizard", () => {
  it("sends network rules only when the user edited them", () => {
    const edited = deployRequestForGoadWizard({
      sourceId: SOURCE, rangeMode: "new", rangeId: "u-GOAD-ABC123", name: "u-GOAD-ABC123", networkRules: RULES, rulesEdited: true,
    })
    expect(edited).toEqual({
      sourceId: SOURCE,
      target: { mode: "new", rangeId: "u-GOAD-ABC123", name: "u-GOAD-ABC123" },
      networkRules: RULES,
      entry: "goad-new",
    })

    const untouched = deployRequestForGoadWizard({
      sourceId: SOURCE, rangeMode: "new", rangeId: "u-GOAD-ABC123", networkRules: RULES, rulesEdited: false,
    })
    expect(untouched).not.toHaveProperty("networkRules")
    expect(untouched.entry).toBe("goad-new")
  })

  it("omits rules that are edited but empty, and targets an existing range", () => {
    expect(
      deployRequestForGoadWizard({ sourceId: SOURCE, rangeMode: "existing", rangeId: "user1", networkRules: null, rulesEdited: true }),
    ).toEqual({ sourceId: SOURCE, target: { mode: "existing", rangeId: "user1" }, entry: "goad-new" })
  })
})

describe("deployRequestForBuilder", () => {
  it("always targets the selected existing range", () => {
    expect(deployRequestForBuilder({ sourceId: SOURCE, rangeId: "user1" })).toEqual({
      sourceId: SOURCE,
      target: { mode: "existing", rangeId: "user1" },
      entry: "range-builder",
    })
  })

  it("carries canvas rules only when they were edited", () => {
    expect(deployRequestForBuilder({ sourceId: SOURCE, rangeId: "user1", networkRules: RULES, rulesEdited: true })).toMatchObject({
      networkRules: RULES,
      entry: "range-builder",
    })
    expect(deployRequestForBuilder({ sourceId: SOURCE, rangeId: "user1", networkRules: RULES })).not.toHaveProperty("networkRules")
  })
})
