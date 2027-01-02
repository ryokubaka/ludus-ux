import { beforeEach, describe, expect, it, vi } from "vitest"
import type { AnsibleItem } from "@/lib/core/types"

const state = vi.hoisted(() => ({
  hotcloneAnsible: [] as AnsibleItem[],
  adminAnsible: [] as AnsibleItem[],
  blueprintConfig: `
ludus:
  - vm_name: "{{ range_id }}-caldera"
    template: debian-12-x64-server-template
    roles:
      - name: ryokubaka.ludus_caldera_server
      - name: badsectorlabs.ludus_adaptix_c2
`,
  blueprintDetail: {
    sourceID: "ryokubaka-ludus-source-meow",
    roleStatus: [
      { name: "ryokubaka.ludus_caldera_server", installed: true },
      { name: "badsectorlabs.ludus_adaptix_c2", installed: true },
    ],
  } as Record<string, unknown>,
  templates: [{ name: "debian-12-x64-server-template", built: true }] as Array<{ name: string; built: boolean }>,
  sources: [{ sourceID: "ryokubaka-ludus-source-meow", url: "https://github.com/ryokubaka/ludus-source-meow" }],
  sourceRoles: [
    { name: "ryokubaka.ludus_caldera_server", scope: "local" },
    { name: "badsectorlabs.ludus_adaptix_c2", scope: "galaxy" },
  ],
  onBulkGlobalInstall: null as null | (() => void),
  onBulkHotcloneInstall: null as null | (() => void),
  onSourceInstall: null as null | ((selection: unknown, opts: unknown) => void),
  onPerItemInstall: null as null | ((apiKey: string, items: Array<{ name: string }>, opts: unknown) => void),
}))

vi.mock("@/lib/hotclone/hotclone-operator", () => ({
  HOTCLONE_USERNAME: "hotclone",
  ensureHotcloneOperator: vi.fn(async () => ({
    userId: "hotclone",
    linuxUser: "hotclone",
    apiKey: "HC.key",
  })),
}))

vi.mock("@/lib/ansible/ansible-requirements-server", () => ({
  fetchInstalledAnsibleServer: vi.fn(async (apiKey: string) =>
    apiKey === "HC.key" ? [...state.hotcloneAnsible] : [...state.adminAnsible],
  ),
  installMissingAnsibleRequirementsServer: vi.fn(
    async (apiKey: string, missing: Array<{ kind: string; name: string }>, opts?: Record<string, unknown>) => {
      state.onPerItemInstall?.(apiKey, missing, opts)
      return { ok: true, installed: missing.map((m) => m.name), failed: [] }
    },
  ),
}))

vi.mock("@/lib/ansible/ansible-home-repair", () => ({
  ensureAnsibleHomeLayoutAsRoot: vi.fn(async () => {}),
}))

vi.mock("@/lib/ludus/ludus-cache-revalidate", () => ({
  revalidateLudusResource: vi.fn(),
}))

vi.mock("@/lib/ludus/ludus-client", () => ({
  ludusGet: vi.fn(async (path: string) => {
    if (path === "/templates") return { status: 200, data: state.templates }
    if (path.startsWith("/blueprints/")) return { status: 200, data: state.blueprintDetail }
    return { status: 404, error: "HTTP 404 Not Found" }
  }),
  ludusRequest: vi.fn(async (path: string) => {
    if (path.endsWith("/config")) return { status: 200, data: { result: state.blueprintConfig } }
    return { status: 404, error: "HTTP 404 Not Found" }
  }),
  ludusPost: vi.fn(async (path: string, body: Record<string, unknown>, opts?: { apiKey?: string }) => {
    if (path.endsWith("/install")) {
      if (body?.global === true && opts?.apiKey === "ADMIN.key") {
        state.onBulkGlobalInstall?.()
      } else if (opts?.apiKey === "HC.key") {
        state.onBulkHotcloneInstall?.()
      }
      return { status: 200, data: { ansibleResults: [] } }
    }
    return { status: 200, data: { ok: true } }
  }),
}))

vi.mock("@/lib/sources/ludus-source-client", () => ({
  listSources: vi.fn(async () => state.sources),
  listSourceRoles: vi.fn(async () => state.sourceRoles),
  listSourceCollections: vi.fn(async () => []),
  installFromSource: vi.fn(async (_key: string, _sid: string, selection: unknown, opts: unknown) => {
    state.onSourceInstall?.(selection, opts)
    return { warnings: [], data: {} }
  }),
  sourceRowId: (row: { sourceID?: string; id?: string }) => row.sourceID || row.id || "",
}))

import {
  checkHotcloneBlueprintDependencies,
  installHotcloneBlueprintDependencies,
} from "@/lib/hotclone/blueprint-deps"
import { installMissingAnsibleRequirementsServer } from "@/lib/ansible/ansible-requirements-server"
import { installFromSource } from "@/lib/sources/ludus-source-client"
import { ludusPost } from "@/lib/ludus/ludus-client"

describe("hotclone blueprint-deps", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    state.hotcloneAnsible = []
    state.adminAnsible = [
      { name: "ryokubaka.ludus_caldera_server", version: "1.0.0", type: "role" },
      { name: "badsectorlabs.ludus_adaptix_c2", version: "1.1.0", type: "role" },
    ]
    state.templates = [{ name: "debian-12-x64-server-template", built: true }]
    state.onBulkGlobalInstall = null
    state.onBulkHotcloneInstall = null
    state.onSourceInstall = null
    state.onPerItemInstall = null
  })

  it("reports roles installed only on admin account as missing for hotclone", async () => {
    const check = await checkHotcloneBlueprintDependencies({
      blueprintId: "ryokubaka-ludus-source-meow/training-range",
      adminApiKey: "ADMIN.key",
    })

    expect(check.ready).toBe(false)
    expect(check.templatesReady).toBe(true)
    expect(check.targetUser).toBe("hotclone")
    expect(check.missing.map((m) => m.name)).toEqual([
      "badsectorlabs.ludus_adaptix_c2",
      "ryokubaka.ludus_caldera_server",
    ])
    expect(check.adminOnlyNames).toEqual([
      "badsectorlabs.ludus_adaptix_c2",
      "ryokubaka.ludus_caldera_server",
    ])
  })

  it("reports templatesReady=false when a required Packer template is unbuilt", async () => {
    state.hotcloneAnsible = [
      { name: "ryokubaka.ludus_caldera_server", version: "1.0.0", type: "role" },
      { name: "badsectorlabs.ludus_adaptix_c2", version: "1.1.0", type: "role" },
    ]
    state.templates = [{ name: "debian-12-x64-server-template", built: false }]

    const check = await checkHotcloneBlueprintDependencies({
      blueprintId: "ryokubaka-ludus-source-meow/training-range",
      adminApiKey: "ADMIN.key",
    })

    expect(check.ready).toBe(false)
    expect(check.templatesReady).toBe(false)
    expect(check.missing).toEqual([
      { kind: "template", name: "debian-12-x64-server-template", templateStatus: "unbuilt" },
    ])
  })

  it("stops after Tier 1 global blueprint install when all roles appear for hotclone", async () => {
    state.onBulkGlobalInstall = () => {
      state.hotcloneAnsible = [
        { name: "ryokubaka.ludus_caldera_server", version: "1.0.0", type: "role" },
        { name: "badsectorlabs.ludus_adaptix_c2", version: "1.1.0", type: "role" },
      ]
    }

    const res = await installHotcloneBlueprintDependencies({
      blueprintId: "ryokubaka-ludus-source-meow/training-range",
      adminApiKey: "ADMIN.key",
      hotcloneApiKey: "HC.key",
    })

    expect(res.ok).toBe(true)
    expect(res.installed).toEqual([
      "badsectorlabs.ludus_adaptix_c2",
      "ryokubaka.ludus_caldera_server",
    ])
    expect(res.failed).toEqual([])
    expect(ludusPost).toHaveBeenCalledWith(
      "/blueprints/ryokubaka-ludus-source-meow%2Ftraining-range/install",
      { global: true, forceRoles: true },
      expect.objectContaining({ apiKey: "ADMIN.key" }),
    )
    expect(installFromSource).not.toHaveBeenCalled()
    expect(installMissingAnsibleRequirementsServer).not.toHaveBeenCalled()
  })

  it("falls back to Ludus Source local role install and Galaxy global install when bulk install omits roles", async () => {
    // Tier 1 & Tier 2 omit both roles.
    // Tier 3 (Ludus Source local role install) installs ryokubaka.ludus_caldera_server.
    state.onSourceInstall = (selection) => {
      const sel = selection as { localRoles?: string[] }
      if (sel.localRoles?.includes("ryokubaka.ludus_caldera_server")) {
        state.hotcloneAnsible.push({
          name: "ryokubaka.ludus_caldera_server",
          version: "1.0.0",
          type: "role",
        })
      }
    }
    // Tier 4a (Galaxy global install) installs badsectorlabs.ludus_adaptix_c2.
    state.onPerItemInstall = (_key, items) => {
      for (const item of items) {
        if (item.name === "badsectorlabs.ludus_adaptix_c2") {
          state.hotcloneAnsible.push({
            name: "badsectorlabs.ludus_adaptix_c2",
            version: "1.1.0",
            type: "role",
          })
        }
      }
    }

    const res = await installHotcloneBlueprintDependencies({
      blueprintId: "ryokubaka-ludus-source-meow/training-range",
      adminApiKey: "ADMIN.key",
      hotcloneApiKey: "HC.key",
      hotcloneUserId: "hotclone",
    })

    expect(res.ok).toBe(true)
    expect(res.stillMissing).toEqual([])
    expect(res.failed).toEqual([])
    expect(installFromSource).toHaveBeenCalledWith(
      "ADMIN.key",
      "ryokubaka-ludus-source-meow",
      { localRoles: ["ryokubaka.ludus_caldera_server"] },
      expect.objectContaining({ global: true, force: true, noDeps: true }),
    )
    expect(installMissingAnsibleRequirementsServer).toHaveBeenCalledWith(
      "ADMIN.key",
      [{ kind: "role", name: "badsectorlabs.ludus_adaptix_c2", referencedBy: "badsectorlabs.ludus_adaptix_c2" }],
      expect.objectContaining({ global: true, force: true }),
    )
  })
})
