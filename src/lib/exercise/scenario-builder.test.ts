import { describe, expect, it } from "vitest"
import { EXERCISE_EFFECT_CATALOG } from "@/lib/exercise/catalog"
import { DEFAULT_TRAINING_SCENARIO_YAML, parseScenarioYaml } from "@/lib/exercise/scenario"
import {
  catalogItemToEffectDraft,
  createCustomEffectDraft,
  createEmptyScenarioDraft,
  effectWithCheckKind,
  scenarioCatalogCategory,
  scenarioDraftIssues,
  scenarioDraftToYaml,
  uniqueScenarioId,
  yamlToScenarioDraft,
  type ScenarioDraft,
} from "@/lib/exercise/scenario-builder"

function load(text: string): ScenarioDraft {
  const result = yamlToScenarioDraft(text)
  if (!result.ok) throw new Error(result.error)
  return result.draft
}

function catalogItem(id: string) {
  return EXERCISE_EFFECT_CATALOG.find((item) => item.id === id)!
}

describe("scenario builder round trip", () => {
  it("keeps every field of the built-in training scenario", () => {
    const yamlText = scenarioDraftToYaml(load(DEFAULT_TRAINING_SCENARIO_YAML))
    expect(parseScenarioYaml(yamlText)).toEqual(parseScenarioYaml(DEFAULT_TRAINING_SCENARIO_YAML))
  })

  it("is stable when the generated YAML is loaded again", () => {
    const first = scenarioDraftToYaml(load(DEFAULT_TRAINING_SCENARIO_YAML))
    expect(scenarioDraftToYaml(load(first))).toBe(first)
  })

  it("writes notifications under the injects key the server reads", () => {
    const yamlText = scenarioDraftToYaml(load(DEFAULT_TRAINING_SCENARIO_YAML))
    expect(yamlText).toMatch(/^injects:$/m)
    expect(yamlText).not.toMatch(/^notifications:/m)
  })

  it("keeps custom scripts, exit codes, Caldera ids, Modbus targets, and unknown parameters", () => {
    const source = `
name: Custom
effects:
  - id: script
    label: Script
    default_params: { campaign: "7" }
    caldera: { ability_id: ab-1, adversary_id: adv-1 }
    check:
      kind: custom_sh
      command: |
        test -e /tmp/a
        exit $?
      in_effect_exit_code: 1
  - id: plc
    label: PLC
    check: { kind: modbus_register_changed, modbus_host: 10.0.40.5, modbus_port: 1502, modbus_register: 7, expected_baseline_value: 12 }
  - id: manual
    label: Manual
    default_params: { note: "graded by hand" }
injects:
  - title: Sent by hand
    audience: all
`
    const out = parseScenarioYaml(scenarioDraftToYaml(load(source)))
    expect(out.effects[0]).toMatchObject({
      defaultParams: { campaign: "7" },
      calderaAbilityId: "ab-1",
      calderaAdversaryId: "adv-1",
      check: { kind: "custom_sh", os: "linux", command: "test -e /tmp/a\nexit $?", inEffectExitCode: 1 },
    })
    expect(out.effects[1]!.check).toEqual({
      kind: "modbus_register_changed",
      os: "linux",
      modbusHost: "10.0.40.5",
      modbusPort: 1502,
      modbusRegister: 7,
      expectedBaselineValue: 12,
    })
    expect(out.effects[2]!.check).toBeUndefined()
    expect(out.effects[2]!.defaultParams).toEqual({ note: "graded by hand" })
    expect(out.injects[0]).toMatchObject({ audience: "all", offsetMinutes: null })
  })

  it("quotes text that YAML would read as another type", () => {
    const draft = createEmptyScenarioDraft()
    draft.name = "2026"
    draft.description = "null"
    draft.effects = [{ ...catalogItemToEffectDraft(catalogItem("create-blue-account")), label: "yes: # no", checkParamValue: "1234" }]
    draft.notifications = [{ id: "n1", title: "true", body: "Line one\n\n  - line two: \"quoted\"", audience: "white", offsetMinutes: 0 }]
    const out = parseScenarioYaml(scenarioDraftToYaml(draft))
    expect(out.name).toBe("2026")
    expect(out.description).toBe("null")
    expect(out.effects[0]).toMatchObject({ label: "yes: # no", check: { username: "1234" } })
    expect(out.injects[0]).toMatchObject({ title: "true", body: "Line one\n\n  - line two: \"quoted\"", offsetMinutes: 0 })
  })

  it("loads the default_params value that grading uses, and an edit updates both places", () => {
    const draft = load(`
name: Override
effects:
  - id: acct
    label: Account
    default_params: { username: in_force }
    check: { kind: windows_local_user_exists, username: ignored }
`)
    expect(draft.effects[0]!.checkParamValue).toBe("in_force")
    draft.effects[0]!.checkParamValue = "edited"
    const out = parseScenarioYaml(scenarioDraftToYaml(draft)).effects[0]!
    expect(out.defaultParams).toEqual({ username: "edited" })
    expect(out.check?.username).toBe("edited")
  })
})

describe("adding effects", () => {
  it("turns every catalog action into YAML with the same check and points", () => {
    const draft = createEmptyScenarioDraft("some/blueprint")
    draft.name = "Catalog"
    draft.effects = EXERCISE_EFFECT_CATALOG.map((item) => catalogItemToEffectDraft(item))
    const out = parseScenarioYaml(scenarioDraftToYaml(draft))
    expect(out.blueprint).toBe("some/blueprint")
    expect(out.effects).toHaveLength(EXERCISE_EFFECT_CATALOG.length)
    EXERCISE_EFFECT_CATALOG.forEach((item, idx) => {
      expect(out.effects[idx]).toMatchObject({
        id: item.id,
        check: item.check,
        defaultParams: item.defaultParams,
        pointsPenalty: item.pointsPenalty,
        pointsRecovery: item.pointsRecovery,
      })
    })
    expect(scenarioDraftIssues(draft)).toEqual([])
  })

  it("gives a repeated action its own id", () => {
    const item = catalogItem("drop-blue-file")
    const ids = new Set<string>()
    for (let i = 0; i < 3; i++) ids.add(catalogItemToEffectDraft(item, ids).id)
    expect([...ids]).toEqual(["drop-blue-file", "drop-blue-file-2", "drop-blue-file-3"])
  })

  it("keeps generated ids inside the 64 character limit", () => {
    const long = "a".repeat(80)
    const first = uniqueScenarioId(long)
    const second = uniqueScenarioId(long, new Set([first]))
    expect(first).toHaveLength(64)
    expect(second).toHaveLength(64)
    expect(second.endsWith("-2")).toBe(true)
    expect(uniqueScenarioId("!!")).toBe("effect")
  })

  it("does not share arrays with the catalog", () => {
    const item = catalogItem("drop-blue-file")
    catalogItemToEffectDraft(item).targetRoles.push("plc")
    expect(item.targetRoles).not.toContain("plc")
  })

  it("sorts catalog actions into Windows, Linux, and OT", () => {
    expect(scenarioCatalogCategory(catalogItem("drop-blue-file"))).toBe("windows")
    expect(scenarioCatalogCategory(catalogItem("drop-linux-file"))).toBe("linux")
    expect(scenarioCatalogCategory(catalogItem("tamper-ot-setpoint"))).toBe("ot")
  })

  it("keeps the entered value only when the new check reads the same parameter", () => {
    const file = catalogItemToEffectDraft(catalogItem("drop-linux-file"))
    const windowsFile = effectWithCheckKind(file, "windows_file_exists")
    expect(windowsFile).toMatchObject({ checkOs: "windows", checkParamKey: "filePath", checkParamValue: "/tmp/sysupdate.sh" })
    expect(effectWithCheckKind(file, "linux_user_exists")).toMatchObject({ checkParamKey: "username", checkParamValue: "" })
    expect(effectWithCheckKind(file, "")).toMatchObject({ checkKind: "", checkParamKey: "" })
  })
})

describe("scenario validation", () => {
  it.each([
    ["empty text", "   ", /empty/i],
    ["broken YAML", "name: [unclosed", /Invalid scenario YAML/],
    ["a list at the root", "- one", /mapping/],
    ["a missing name", "description: x", /name/],
    ["an unknown check", "name: x\neffects:\n  - { id: ab, label: A, check: { kind: nope } }", /Unsupported check kind/],
    ["a repeated effect id", "name: x\neffects:\n  - { id: ab, label: A }\n  - { id: ab, label: B }", /Duplicate effect id/],
    ["an unknown audience", "name: x\ninjects:\n  - { title: T, audience: green }", /audience/],
  ])("reports %s", (_name, text, pattern) => {
    const result = yamlToScenarioDraft(text)
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.error).toMatch(pattern)
  })

  it("gives repeated notification ids their own id", () => {
    const draft = load("name: x\ninjects:\n  - { id: n, title: A }\n  - { id: n, title: B }")
    expect(new Set(draft.notifications.map((n) => n.id)).size).toBe(2)
  })

  it("separates fields the server refuses from checks that cannot run", () => {
    const draft = createEmptyScenarioDraft()
    const custom = createCustomEffectDraft()
    draft.effects = [
      custom,
      { ...custom, id: "b", label: " ", checkParamValue: "C:\\x" },
      { ...effectWithCheckKind(custom, "windows_local_user_exists"), id: "c", checkParamValue: "bad name!" },
    ]
    draft.notifications = [{ id: "n", title: "", body: "", audience: "blue", offsetMinutes: 5 }]
    expect(scenarioDraftIssues(draft).map((i) => [i.step, i.itemId, i.blocksSave])).toEqual([
      [0, undefined, true],
      [1, "custom-effect", false],
      [1, "b", true],
      [1, "c", false],
      [2, "n", true],
    ])
  })
})
