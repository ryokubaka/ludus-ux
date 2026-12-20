import { beforeEach, describe, expect, it, vi } from "vitest"
import { NextRequest, NextResponse } from "next/server"
import { DELETE, POST } from "@/app/api/admin/deploy-shared-service/route"
import { requireAdmin } from "@/lib/session/require-admin"
import {
  assertSharedServiceTemplateReady,
  ensureSharedServiceAnsibleDeps,
  resolveSharedServiceDeployRange,
} from "@/lib/admin/shared-service-deploy"
import { ensureRangeDeployHostPatches } from "@/lib/range/range-deploy-host-patches"
import { ludusRequest } from "@/lib/ludus/ludus-client"
import { bustAdminCache } from "@/lib/admin/admin-data"
import { revalidateLudusResource } from "@/lib/ludus/ludus-cache-revalidate"
import { getSettings } from "@/lib/settings/settings-store"

vi.mock("@/lib/session/require-admin", () => ({
  requireAdmin: vi.fn(),
  finishAdminResponse: vi.fn((res: NextResponse) => res),
}))

vi.mock("@/lib/admin/shared-service-deploy", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/admin/shared-service-deploy")>()
  return {
    ...actual,
    assertSharedServiceTemplateReady: vi.fn(),
    resolveSharedServiceDeployRange: vi.fn(),
    ensureSharedServiceAnsibleDeps: vi.fn(),
  }
})

vi.mock("@/lib/range/range-deploy-host-patches", () => ({
  ensureRangeDeployHostPatches: vi.fn(),
}))

vi.mock("@/lib/ludus/ludus-client", () => ({
  ludusRequest: vi.fn(),
}))

vi.mock("@/lib/admin/admin-data", () => ({
  bustAdminCache: vi.fn(),
}))

vi.mock("@/lib/ludus/ludus-cache-revalidate", () => ({
  revalidateLudusResource: vi.fn(),
}))

vi.mock("@/lib/lux/lux-api-audit", () => ({
  logLuxRouteAction: vi.fn(),
}))

vi.mock("@/lib/settings/settings-store", () => ({
  getSettings: vi.fn(() => ({ ludusAnsibleVerbose: true })),
}))

describe("/api/admin/deploy-shared-service", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(requireAdmin).mockResolvedValue({
      ok: true,
      session: { username: "ludusadmin", apiKey: "ADM.secret", isAdmin: true },
      liveAdmin: true,
    } as never)
    vi.mocked(getSettings).mockReturnValue({ ludusAnsibleVerbose: true } as never)
    vi.mocked(assertSharedServiceTemplateReady).mockResolvedValue({
      ok: true,
      template: "debian-13-x64-server-template",
    })
    vi.mocked(resolveSharedServiceDeployRange).mockResolvedValue({
      ok: true,
      rangeId: "admin-shared",
      createdRange: true,
      reason: "auto_created",
      callerUserId: "ludusadmin",
      callerLinuxUser: "ludusadmin",
    })
    vi.mocked(ensureSharedServiceAnsibleDeps).mockResolvedValue({
      ok: true,
      installed: [],
    })
    vi.mocked(ensureRangeDeployHostPatches).mockResolvedValue({
      ok: true,
      changed: false,
      skipped: null,
    })
    vi.mocked(ludusRequest).mockResolvedValue({
      status: 200,
      data: { result: "Range deployment started" },
    })
  })

  it("denies non-admin callers", async () => {
    vi.mocked(requireAdmin).mockResolvedValue({
      ok: false,
      response: NextResponse.json({ error: "Admin access required" }, { status: 403 }),
    })

    const res = await POST(
      new NextRequest("http://localhost/api/admin/deploy-shared-service", {
        method: "POST",
        body: JSON.stringify({ service: "nexus" }),
      }),
    )
    expect(res.status).toBe(403)
  })

  it("rejects unknown service names with 400", async () => {
    const res = await POST(
      new NextRequest("http://localhost/api/admin/deploy-shared-service", {
        method: "POST",
        body: JSON.stringify({ service: "other" }),
      }),
    )
    expect(res.status).toBe(400)
  })

  it("blocks with 409 when required template for share is not built", async () => {
    vi.mocked(assertSharedServiceTemplateReady).mockResolvedValue({
      ok: false,
      template: "debian-12-x64-server-template",
      reason: "need_build",
      error: "debian-12-x64-server-template is not built yet.",
    })

    const res = await POST(
      new NextRequest("http://localhost/api/admin/deploy-shared-service", {
        method: "POST",
        body: JSON.stringify({ service: "share" }),
      }),
    )
    expect(res.status).toBe(409)
    const json = await res.json()
    expect(json.code).toBe("shared_service_template_required")
    expect(json.template).toBe("debian-12-x64-server-template")
    expect(ludusRequest).not.toHaveBeenCalled()
  })

  it("deploys nexus with resolved rangeId, admin API key, and invalidates caches", async () => {
    const res = await POST(
      new NextRequest("http://localhost/api/admin/deploy-shared-service", {
        method: "POST",
        body: JSON.stringify({ service: "nexus" }),
      }),
    )

    expect(res.status).toBe(200)
    const json = await res.json()
    expect(json.ok).toBe(true)
    expect(json.service).toBe("nexus")
    expect(json.rangeId).toBe("admin-shared")
    expect(json.createdRange).toBe(true)
    expect(ludusRequest).toHaveBeenCalledWith("/range/deploy?rangeID=admin-shared", {
      method: "POST",
      body: { tags: "nexus", verbose: true },
      apiKey: "ADM.secret",
    })
    expect(bustAdminCache).toHaveBeenCalled()
    expect(revalidateLudusResource).toHaveBeenCalledWith("ranges")
  })

  it("returns 502 when required Ansible dependency install fails", async () => {
    vi.mocked(ensureSharedServiceAnsibleDeps).mockResolvedValue({
      ok: false,
      installed: [],
      error: "Failed to install required Ansible role ansible-thoteam.nexus3-oss",
    })

    const res = await POST(
      new NextRequest("http://localhost/api/admin/deploy-shared-service", {
        method: "POST",
        body: JSON.stringify({ service: "nexus" }),
      }),
    )
    expect(res.status).toBe(502)
    expect(ludusRequest).not.toHaveBeenCalled()
  })

  it("aborts a running shared-service deploy via DELETE with admin API key", async () => {
    const res = await DELETE(
      new NextRequest("http://localhost/api/admin/deploy-shared-service?rangeId=admin-shared", {
        method: "DELETE",
      }),
    )

    expect(res.status).toBe(200)
    expect(ludusRequest).toHaveBeenCalledWith("/range/abort?rangeID=admin-shared", {
      method: "POST",
      apiKey: "ADM.secret",
    })
    expect(bustAdminCache).toHaveBeenCalled()
  })

  it("rejects invalid rangeId on DELETE with 400", async () => {
    const res = await DELETE(
      new NextRequest("http://localhost/api/admin/deploy-shared-service?rangeId=../bad", {
        method: "DELETE",
      }),
    )
    expect(res.status).toBe(400)
    expect(ludusRequest).not.toHaveBeenCalled()
  })
})
