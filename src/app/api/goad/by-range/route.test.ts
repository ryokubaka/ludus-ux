import { beforeEach, describe, expect, it, vi } from "vitest"
import { NextRequest } from "next/server"

const m = vi.hoisted(() => ({
  session: { username: "bob", apiKey: "bob-key", isAdmin: false } as null | {
    username: string
    apiKey: string
    isAdmin: boolean
  },
  liveIsAdmin: false,
  sqliteInstance: null as string | null,
  source: null as null | { id: string; goadInstanceId: string | null; rangeNumber: number | null },
  fetchedInstances: [] as Array<{ instanceId: string; ludusRangeId?: string; ipRange?: string }>,
}))

vi.mock("@/lib/session/session", () => ({
  resolveSession: vi.fn(async () => m.session),
}))
vi.mock("@/lib/session/session-admin-check", () => ({
  liveSessionIsAdmin: vi.fn(async () => m.liveIsAdmin),
}))
vi.mock("@/lib/goad/goad-instance-range-store", () => ({
  getInstanceIdForRange: vi.fn(() => m.sqliteInstance),
  setInstanceRangeLocal: vi.fn(),
}))
vi.mock("@/lib/hotclone/store", () => ({
  getSourceByRangeId: vi.fn(() => m.source),
  updateSource: vi.fn(),
}))
vi.mock("@/lib/goad/fetch-goad-instances-for-request", () => ({
  fetchGoadInstancesForRequest: vi.fn(async () => ({
    configured: true,
    instances: m.fetchedInstances,
  })),
}))
vi.mock("@/lib/admin/admin-impersonation-request", () => ({
  resolveAdminImpersonationFromRequest: vi.fn(async () => ({ apiKey: null })),
}))
vi.mock("@/lib/hotclone/ludus-range", () => ({
  getRange: vi.fn(async () => {
    throw new Error("forbidden")
  }),
}))
vi.mock("@/lib/settings/settings-store", () => ({
  getSettings: vi.fn(() => ({ rootApiKey: "root-secret" })),
}))

import { GET } from "@/app/api/goad/by-range/route"

describe("GET /api/goad/by-range", () => {
  beforeEach(() => {
    m.session = { username: "bob", apiKey: "bob-key", isAdmin: false }
    m.liveIsAdmin = false
    m.sqliteInstance = null
    m.source = null
    m.fetchedInstances = []
  })

  it("does not disclose a private Hot Clone source workspace ID to a non-admin", async () => {
    m.source = { id: "hcs_1", goadInstanceId: "secret-src-goad", rangeNumber: 28 }
    m.sqliteInstance = "secret-src-goad"
    const req = new NextRequest("http://localhost/api/goad/by-range?rangeId=HCGM1234")
    const res = await GET(req)
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ instanceId: null })
  })

  it("returns the Hot Clone source workspace ID to a live-verified admin", async () => {
    m.session = { username: "admin", apiKey: "admin-key", isAdmin: true }
    m.liveIsAdmin = true
    m.source = { id: "hcs_1", goadInstanceId: "secret-src-goad", rangeNumber: 28 }
    const req = new NextRequest("http://localhost/api/goad/by-range?rangeId=HCGM1234")
    const res = await GET(req)
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ instanceId: "secret-src-goad" })
  })
})
