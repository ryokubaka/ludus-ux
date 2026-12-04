/**
 * GET /api/hotclone/available with the real service and store; Ludus, the host, and slice B mocked.
 */
import { mkdtempSync, rmSync } from "fs"
import os from "os"
import path from "path"
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest"
import { NextRequest } from "next/server"

const m = vi.hoisted(() => ({
  session: { username: "bob", isAdmin: false, apiKey: "bob-key" } as { username: string; isAdmin: boolean; apiKey: string } | null,
  blueprints: ["bp-1"],
}))

vi.mock("@/lib/session/session", () => ({ resolveSession: vi.fn(async () => m.session) }))
vi.mock("@/lib/admin/admin-impersonation-request", () => ({
  resolveAdminImpersonationFromRequest: vi.fn(async () => ({ apiKey: null, ludusPrincipal: null, ludusUserId: null, sshLogin: null })),
  effectiveImpersonatedOperatorUsername: vi.fn(async () => m.session?.username ?? ""),
}))
vi.mock("@/lib/session/session-admin-check", () => ({ liveSessionIsAdmin: vi.fn(async () => m.session?.isAdmin === true) }))
vi.mock("@/lib/session/require-admin", () => ({ requireAdmin: vi.fn() }))
vi.mock("@/lib/ludus/ludus-client", () => ({
  ludusRequest: vi.fn(async (p: string) =>
    p === "/blueprints"
      ? { status: 200, data: m.blueprints.map((id) => ({ blueprintID: id })) }
      : { status: 200, data: { result: "bp yaml" } },
  ),
}))
vi.mock("@/lib/goad/goad-ssh", () => ({
  isGoadConfigured: () => true,
  readGoadDomainSources: vi.fn(),
  invalidateGoadInstanceCache: vi.fn(),
  sshExec: vi.fn(),
}))
vi.mock("@/lib/goad/goad-task-store", () => ({ getLatestTaskForInstance: vi.fn(), listTasks: vi.fn(() => []), subscribeToTaskStatusEvents: vi.fn() }))
vi.mock("@/lib/settings/settings-store", () => ({ getSettings: () => ({ goadEnabled: true }) }))
vi.mock("@/lib/hotclone/plugin-service", () => ({ getPluginStatus: vi.fn(async () => ({ ready: true, version: "0.1.0" })) }))
vi.mock("@/lib/hotclone/host-ops", () => ({ hostOps: {} }))
vi.mock("@/lib/hotclone/range-config", () => ({ hashConfig: (y: string) => `hash:${y}` }))
vi.mock("@/lib/hotclone/compat", () => ({}))
vi.mock("@/lib/ludus/ludus-router-template-assert", () => ({ assertRouterTemplateReady: vi.fn() }))
vi.mock("@/lib/range/range-deploy-host-patches", () => ({ ensureRangeDeployHostPatches: vi.fn() }))
vi.mock("@/lib/admin/admin-data", () => ({ bustAdminCache: vi.fn() }))
vi.mock("@/lib/ludus/ludus-cache-revalidate", () => ({ revalidateLudusResource: vi.fn() }))

import { resetDbForTests } from "@/lib/core/db"
import { insertSource, updateSource } from "@/lib/hotclone/store"
import { GET } from "./route"

const prevData = process.env.DATA_DIR
const dirs: string[] = []

beforeEach(() => {
  resetDbForTests()
  const dir = mkdtempSync(path.join(os.tmpdir(), "lux-hotclone-avail-"))
  dirs.push(dir)
  process.env.DATA_DIR = dir
  m.session = { username: "bob", isAdmin: false, apiKey: "bob-key" }
  m.blueprints = ["bp-1"]
})

afterAll(() => {
  resetDbForTests()
  if (prevData === undefined) delete process.env.DATA_DIR
  else process.env.DATA_DIR = prevData
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
})

let n = 0
function ready(over: Partial<Parameters<typeof insertSource>[0]>) {
  const s = insertSource({
    kind: "blueprint",
    matchKey: "blueprint:bp-1",
    label: "src",
    rangeId: `HCAAAA${String(n++).padStart(2, "0")}`,
    ownerUsername: "admin",
    contentHash: "hash:bp yaml",
    ...over,
  })
  return updateSource(s.id, { status: "ready", readyAt: 10, vmCount: 3, ramMb: 8192 })
}

const get = (qs: string) => GET(new NextRequest(`http://localhost/api/hotclone/available?${qs}`))

describe("GET /api/hotclone/available", () => {
  it("401 without a session, 400 for a bad query", async () => {
    m.session = null
    expect((await get("kind=blueprint&blueprintId=bp-1")).status).toBe(401)
    m.session = { username: "bob", isAdmin: false, apiKey: "bob-key" }
    expect((await get("kind=vm")).status).toBe(400)
    expect((await get("kind=goad&lab=GOAD;rm")).status).toBe(400)
  })

  it("hides an unpublished source from a non-admin", async () => {
    ready({ blueprintId: "bp-1" })
    const res = await get("kind=blueprint&blueprintId=bp-1")
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ pluginReady: true, source: null, reason: null, otherExtensionSets: [] })

    m.session = { username: "admin", isAdmin: true, apiKey: "admin-key" }
    const asAdmin = await (await get("kind=blueprint&blueprintId=bp-1")).json()
    expect(asAdmin.source).toMatchObject({ kind: "blueprint", vmCount: 3, stale: false })
  })

  it("offers a published source without its range ID or owner", async () => {
    const s = ready({ blueprintId: "bp-1", published: true })
    const body = await (await get("kind=blueprint&blueprintId=bp-1")).json()
    expect(body.source).toEqual({
      id: s.id, kind: "blueprint", label: "src", goadLab: null, goadExtensions: [], vmCount: 3, ramMb: 8192, readyAt: 10, stale: false,
    })
    expect(JSON.stringify(body)).not.toContain(s.rangeId)
    expect(JSON.stringify(body)).not.toContain("admin")
  })

  it("returns otherExtensionSets for the same GOAD lab", async () => {
    ready({ kind: "goad", goadLab: "GOAD", goadExtensions: ["elk"], matchKey: "goad:GOAD|elk", published: true })
    ready({ kind: "goad", goadLab: "GOAD", goadExtensions: ["wsus"], matchKey: "goad:GOAD|wsus" })
    const body = await (await get("kind=goad&lab=GOAD&extensions=adcs")).json()
    expect(body).toEqual({ pluginReady: true, source: null, reason: null, otherExtensionSets: [["elk"]] })
  })
})
