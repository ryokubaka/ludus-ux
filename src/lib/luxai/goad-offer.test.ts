import { describe, expect, it, vi } from "vitest"
import { askHowToBuildRange, offerGoadDeploy, type GoadOfferInput } from "@/lib/luxai/goad-offer"
import type { LuxaiChangeView, LuxaiChoice, LuxaiStreamEvent } from "@/lib/luxai/types"

function fakeChange(rangeId: string, summary: string): LuxaiChangeView {
  return {
    id: "chg-1",
    sessionId: "s-1",
    rangeId,
    kind: "range_create",
    status: "pending",
    summary,
    preview: summary,
    revertable: false,
    createdAt: Date.now(),
  }
}

function baseInput(overrides: Partial<GoadOfferInput> = {}): GoadOfferInput {
  return {
    intent: { rangeId: "lab", labHint: "GOAD-Mini" },
    configured: true,
    catalogError: false,
    catalog: {
      labs: [{ name: "GOAD-Mini", description: "Small lab", ludusSupported: true, requiredTemplates: ["win2022-server-x64-template"] }],
      extensions: [
        { name: "elk", description: "ELK stack", compatibility: ["*"], requiredTemplates: [] },
        { name: "blocked-ext", description: "Needs missing template", compatibility: ["*"], requiredTemplates: ["missing-tpl"] },
      ],
    },
    ranges: [{ id: "lab", name: "Existing Lab" }],
    templates: [{ id: "win2022-server-x64-template", os: "windows", built: true }],
    inventory: {
      built: new Set([
        "win2022-server-x64-template",
        "win2019-server-x64-template",
        "debian-11-x64-server-template",
        "debian-12-x64-server-template",
        "ubuntu-22.04-x64-server-template",
      ]),
      registered: new Set([
        "win2022-server-x64-template",
        "win2019-server-x64-template",
        "debian-11-x64-server-template",
        "debian-12-x64-server-template",
        "ubuntu-22.04-x64-server-template",
      ]),
      ansibleRoles: new Set(),
      ansibleCollections: new Set(),
      ansibleKnown: true,
      ludusVersion: "2.0.0",
    },
    rangeExists: true,
    alreadyLinked: false,
    propose: (spec) => fakeChange(spec.rangeId, spec.summary),
    onEvent: () => undefined,
    ...overrides,
  }
}

describe("GOAD offer & build wizard", () => {
  it("times out waitForChoice instead of polling forever", async () => {
    const result = await offerGoadDeploy(baseInput({
      choiceTimeoutMs: 60,
      takeAnswer: () => null,
    }))
    expect(result.stopped).toBe(true)
    expect(result.text).toMatch(/timed out/i)
  })

  it("surfaces validation feedback when a disabled or unknown extension is submitted", async () => {
    let choiceId = ""
    let answered = false
    const propose = vi.fn((spec) => fakeChange(spec.rangeId, spec.summary))
    const result = await offerGoadDeploy(baseInput({
      onChoice: (choice: LuxaiChoice) => { choiceId = choice.id },
      takeAnswer: () => {
        if (!choiceId || answered) return null
        answered = true
        return { choiceId, selected: ["blocked-ext", "not-real"], values: {} }
      },
      propose,
    }))
    expect(result.stopped).toBe(false)
    expect(propose).not.toHaveBeenCalled()
    expect(result.text).toContain("blocked-ext")
    expect(result.text).toContain("not-real")
  })

  it("emits status feedback on mismatched choiceId and accepts the matching answer", async () => {
    let choiceId = ""
    let step = 0
    const events: LuxaiStreamEvent[] = []
    const result = await offerGoadDeploy(baseInput({
      onChoice: (choice) => { choiceId = choice.id },
      takeAnswer: () => {
        if (!choiceId) return null
        step += 1
        if (step === 1) return { choiceId: "stale-id", selected: [], values: {} }
        if (step === 2) return { choiceId, selected: ["elk"], values: {} }
        return null
      },
      onEvent: (event) => events.push(event),
    }))
    expect(result.stopped).toBe(false)
    expect(events.some((e) => e.type === "status" && /older prompt/i.test(e.text))).toBe(true)
    expect(result.text).toContain("with elk")
  })

  it("passes create: null when targeting an existing range instead of re-creating it", async () => {
    let choiceId = ""
    let answered = false
    const propose = vi.fn((spec) => fakeChange(spec.rangeId, spec.summary))
    const result = await askHowToBuildRange(baseInput({
      onChoice: (choice) => { choiceId = choice.id },
      takeAnswer: () => {
        if (!choiceId || answered) return null
        answered = true
        return {
          choiceId,
          selected: [],
          values: {
            kind: "ludus",
            start: "scratch",
            rangeMode: "lab",
            networks: JSON.stringify([{ vlan: "10" }]),
            domain: "corp.local",
            vms: JSON.stringify([{ hostname: "dc01", role: "primary-dc", template: "win2022-server-x64-template", vlan: "10" }]),
            rules: "[]",
            action: "create",
          },
        }
      },
      propose,
    }))
    expect(result.stopped).toBe(false)
    expect(propose).toHaveBeenCalledTimes(1)
    expect(propose.mock.calls[0][0].create).toBeNull()
    expect(propose.mock.calls[0][0].rangeId).toBe("lab")
  })

  it("does not tell the model to read blueprints when no blueprint-read tool exists and inlines loaded YAML", async () => {
    let choiceId = ""
    let answered = false
    const result = await askHowToBuildRange(baseInput({
      blueprints: [{ id: "bp-1", name: "Starter Lab" }],
      readBlueprintConfig: async (id) => id === "bp-1" ? "ludus:\n  - vm_name: dc01\n    password: SuperSecret\n" : null,
      onChoice: (choice) => { choiceId = choice.id },
      takeAnswer: () => {
        if (!choiceId || answered) return null
        answered = true
        return {
          choiceId,
          selected: [],
          values: {
            kind: "ludus",
            start: "blueprint",
            blueprint: "bp-1",
            rangeMode: "lab",
            action: "create",
          },
        }
      },
    }))
    expect(result.followUp).toBeTruthy()
    expect(result.followUp).not.toMatch(/Read that blueprint/i)
    expect(result.followUp).toContain("no blueprint-read tool")
    expect(result.followUp).toContain("vm_name: dc01")
    expect(result.followUp).toContain("[redacted-1]")
    expect(result.followUp).not.toContain("SuperSecret")
  })
})
