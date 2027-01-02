import { beforeEach, describe, expect, it, vi } from "vitest"

const ludus = vi.hoisted(() => ({
  blueprints: [] as Array<{ id: string }>,
  ansible: [] as Array<{ name: string; type: string }>,
  templates: [] as Array<{ name: string; built: boolean; status?: string }>,
  sources: [] as Array<{ sourceID: string; url?: string; ref?: string }>,
  sourceBlueprints: {} as Record<string, string[]>,
  sourceTemplates: {} as Record<string, string[]>,
  posts: [] as Array<{ path: string; body: unknown }>,
}))

const client = vi.hoisted(() => ({
  createGitSource: vi.fn(),
  installFromSource: vi.fn(),
  syncSource: vi.fn(),
}))

const listRepoDirectory = vi.hoisted(() => vi.fn())

const CONFIG = [
  "ludus:",
  "  - vm_name: a",
  "    template: debian-13-x64-server-template",
  "    roles:",
  "      - ryokubaka.ludus_sysmon",
  "  - vm_name: b",
  "    template: securityonion-3.5-x64-template",
].join("\n")

vi.mock("@/lib/ludus/ludus-client", () => ({
  ludusGet: vi.fn(async (path: string) => {
    if (path === "/blueprints") return { data: ludus.blueprints.map((b) => ({ id: b.id, name: b.id })), status: 200 }
    if (path === "/ansible") return { data: ludus.ansible, status: 200 }
    if (path === "/templates") return { data: ludus.templates, status: 200 }
    if (path === "/templates/status") return { data: null, status: 200 }
    return { data: {}, status: 200 }
  }),
  ludusRequest: vi.fn(async (path: string, opts?: { method?: string; body?: unknown }) => {
    if (opts?.method === "POST") ludus.posts.push({ path, body: opts.body })
    return { data: { result: CONFIG }, status: 200 }
  }),
}))

vi.mock("@/lib/sources/ludus-source-client", () => ({
  ...client,
  listSources: vi.fn(async () => ludus.sources),
  listSourceBlueprints: vi.fn(async (_key: string, sid: string) =>
    (ludus.sourceBlueprints[sid] ?? []).map((name) => ({ sourceBlueprintID: `${sid}/${name}`, name })),
  ),
  listSourceTemplates: vi.fn(async (_key: string, sid: string) =>
    (ludus.sourceTemplates[sid] ?? []).map((name) => ({ name })),
  ),
  sourceRowId: (row: { sourceID: string }) => row.sourceID,
}))

vi.mock("@/lib/blueprints/blueprint-global-install", () => ({
  finalizeGlobalSourceBlueprintInstall: vi.fn(async () => []),
  resolveExistingSourceBlueprintInstall: vi.fn(async (_k: string, name: string, sid: string) =>
    ludus.blueprints.find((b) => b.id === `${sid}/${name}`)?.id ?? null,
  ),
}))

vi.mock("@/lib/ansible/ansible-requirements-server", () => ({
  fetchInstalledAnsibleServer: vi.fn(async () => ludus.ansible),
  installMissingAnsibleRequirementsServer: vi.fn(async (_key: string, missing: Array<{ name: string }>) => {
    for (const m of missing) ludus.ansible.push({ name: m.name, type: "role" })
    return { ok: true, installed: missing.map((m) => m.name), failed: [] }
  }),
}))

vi.mock("@/lib/hotclone/blueprint-deps", () => ({
  tryInstallFromRegisteredSources: vi.fn(async (opts: { stillMissing: unknown[] }) => ({
    installed: [],
    remaining: opts.stillMissing,
    errors: [],
  })),
}))

vi.mock("@/lib/ludus/ludus-cache-revalidate", () => ({ revalidateLudusResource: vi.fn() }))
vi.mock("@/lib/templates/template-repo-client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/templates/template-repo-client")>()),
  listRepoDirectory,
}))

import {
  checkExercisePrerequisites,
  installExercisePrerequisites,
  resolveExerciseSourceRef,
} from "@/lib/exercise/prerequisites"

beforeEach(() => {
  ludus.blueprints = []
  ludus.ansible = []
  ludus.templates = [{ name: "debian-13-x64-server-template", built: false }]
  ludus.sources = []
  ludus.sourceBlueprints = {}
  ludus.sourceTemplates = {}
  ludus.posts = []
  vi.clearAllMocks()
  listRepoDirectory.mockImplementation(async (_base: string, _dir: string, ref: string) => {
    if (ref === "main") throw new Error("404")
    return [{ name: "blueprint.yml" }]
  })
})

describe("checkExercisePrerequisites", () => {
  it("reports a blueprint that no registered source has", async () => {
    const status = await checkExercisePrerequisites("key")
    expect(status.ready).toBe(false)
    expect(status.blueprints).toEqual([{ name: "training-range", id: null, sourceId: null }])
  })

  it("names missing roles, unbuilt templates, and where an absent template comes from", async () => {
    ludus.blueprints = [{ id: "meow/training-range" }]
    ludus.sources = [{ sourceID: "meow" }]
    ludus.sourceTemplates = { meow: ["securityonion-3.5-x64-template"] }
    const status = await checkExercisePrerequisites("key")
    expect(status.missingRoles).toEqual(["ryokubaka.ludus_sysmon"])
    expect(status.missingTemplates).toEqual([
      { name: "debian-13-x64-server-template", state: "unbuilt", sourceId: null },
      { name: "securityonion-3.5-x64-template", state: "missing", sourceId: "meow" },
    ])
  })

  it("does not let a preselected unrelated blueprint stand in for the training range", async () => {
    ludus.blueprints = [{ id: "bsl/ad-elastic-range" }]
    const preselected = await checkExercisePrerequisites("key", { blueprintId: "bsl/ad-elastic-range" })
    expect(preselected.blueprints).toEqual([{ name: "training-range", id: null, sourceId: null }])
    const deploying = await checkExercisePrerequisites("key", { blueprintId: "bsl/ad-elastic-range", exact: true })
    expect(deploying.blueprints[0]!.id).toBe("bsl/ad-elastic-range")
  })

  it("also requires the Control Zone blueprint when asked", async () => {
    ludus.blueprints = [{ id: "meow/training-range" }]
    const status = await checkExercisePrerequisites("key", { controlZone: true })
    expect(status.blueprints.map((b) => [b.name, b.id])).toEqual([
      ["training-range", "meow/training-range"],
      ["training-control-zone", null],
    ])
  })
})

describe("resolveExerciseSourceRef", () => {
  it("skips a branch that does not hold the training range", async () => {
    await expect(resolveExerciseSourceRef("https://github.com/o/r")).resolves.toBe("cursor/cpt-range-blueprint-ffce")
  })

  it("uses an explicit ref as given", async () => {
    await expect(resolveExerciseSourceRef("https://github.com/o/r", "dev")).resolves.toBe("dev")
    expect(listRepoDirectory).not.toHaveBeenCalled()
  })
})

describe("installExercisePrerequisites", () => {
  it("adds the source, installs the blueprint and roles, adds templates and starts builds", async () => {
    client.createGitSource.mockImplementation(async () => {
      ludus.sources.push({ sourceID: "meow", url: "https://github.com/ryokubaka/ludus-source-meow" })
      ludus.sourceBlueprints.meow = ["training-range"]
      ludus.sourceTemplates.meow = ["securityonion-3.5-x64-template"]
      return "meow"
    })
    client.installFromSource.mockImplementation(async (_k, sid, selection) => {
      if (selection.blueprints) ludus.blueprints.push({ id: `${sid}/training-range` })
      for (const name of selection.templates ?? []) ludus.templates.push({ name, built: false })
      return { warnings: [], data: null }
    })

    // The wizard had an unrelated blueprint preselected when the button was clicked.
    ludus.blueprints = [{ id: "bsl/ad-elastic-range" }]

    const { steps, status } = await installExercisePrerequisites("key", { blueprintId: "bsl/ad-elastic-range" })

    expect(steps.map((s) => [s.label, s.ok])).toEqual([
      ["Add the exercise source", true],
      ["Install the training-range blueprint", true],
      ["Install roles and collections", true],
      ["Add templates from meow", true],
      ["Start template builds", true],
    ])
    expect(ludus.posts.at(-1)).toEqual({
      path: "/templates",
      body: { templates: ["debian-13-x64-server-template", "securityonion-3.5-x64-template"] },
    })
    expect(status.missingRoles).toEqual([])
    expect(status.missingTemplates.map((t) => t.state)).toEqual(["building", "building"])
  })

  it("keeps going with templates when the blueprint install fails", async () => {
    ludus.blueprints = [{ id: "meow/training-range" }]
    ludus.ansible = [{ name: "ryokubaka.ludus_sysmon", type: "role" }]
    ludus.sources = [{ sourceID: "other" }]
    ludus.sourceBlueprints = { other: ["training-control-zone"] }
    ludus.templates.push({ name: "securityonion-3.5-x64-template", built: true })
    client.installFromSource.mockRejectedValue(new Error("boom"))

    const { steps } = await installExercisePrerequisites("key", { controlZone: true })

    expect(steps).toEqual([
      { label: "Install the training-control-zone blueprint", ok: false, detail: "boom" },
      { label: "Start template builds", ok: true, detail: "debian-13-x64-server-template" },
    ])
  })
})
