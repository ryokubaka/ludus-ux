import { beforeEach, describe, expect, it, vi } from "vitest"
import { NextRequest, NextResponse } from "next/server"

const mocks = vi.hoisted(() => ({
  requireAdmin: vi.fn(),
  finishAdminResponse: vi.fn(async (res: NextResponse) => res),
  buildLudushoundBinary: vi.fn(),
  probeLudushoundHost: vi.fn(),
  installLudushoundCollectionFromTarball: vi.fn(),
  logLuxRouteAction: vi.fn(),
}))

vi.mock("@/lib/session/require-admin", () => ({
  requireAdmin: mocks.requireAdmin,
  finishAdminResponse: mocks.finishAdminResponse,
}))

vi.mock("@/lib/admin/admin-impersonation-request", () => ({
  resolveAdminImpersonationFromRequest: vi.fn(async () => ({})),
}))

vi.mock("@/lib/ludushound/ludushound-ssh", () => ({
  buildLudushoundBinary: mocks.buildLudushoundBinary,
  probeLudushoundHost: mocks.probeLudushoundHost,
}))

vi.mock("@/lib/ludushound/ludushound-ansible-requirements", () => ({
  installLudushoundCollectionFromTarball: mocks.installLudushoundCollectionFromTarball,
}))

vi.mock("@/lib/lux/lux-api-audit", () => ({
  logLuxRouteAction: mocks.logLuxRouteAction,
}))

import { POST } from "./route"

beforeEach(() => {
  vi.clearAllMocks()
})

describe("POST /api/ludushound/install-collection", () => {
  it("blocks non-admin callers with 403", async () => {
    mocks.requireAdmin.mockResolvedValue({
      ok: false,
      response: NextResponse.json({ error: "Admin access required" }, { status: 403 }),
    })
    const res = await POST(
      new NextRequest("http://localhost/api/ludushound/install-collection", { method: "POST" }),
    )
    expect(res.status).toBe(403)
    expect(mocks.buildLudushoundBinary).not.toHaveBeenCalled()
    expect(mocks.installLudushoundCollectionFromTarball).not.toHaveBeenCalled()
  })
})
