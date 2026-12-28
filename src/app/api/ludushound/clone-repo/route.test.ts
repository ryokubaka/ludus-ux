import { beforeEach, describe, expect, it, vi } from "vitest"
import { NextRequest, NextResponse } from "next/server"

const mocks = vi.hoisted(() => ({
  requireAdmin: vi.fn(),
  finishAdminResponse: vi.fn(async (res: NextResponse) => res),
  cloneLudushoundRepo: vi.fn(),
  isLudushoundSshConfigured: vi.fn(() => true),
  logLuxRouteAction: vi.fn(),
}))

vi.mock("@/lib/session/require-admin", () => ({
  requireAdmin: mocks.requireAdmin,
  finishAdminResponse: mocks.finishAdminResponse,
}))

vi.mock("@/lib/ludushound/ludushound-ssh", () => ({
  cloneLudushoundRepo: mocks.cloneLudushoundRepo,
  isLudushoundSshConfigured: mocks.isLudushoundSshConfigured,
}))

vi.mock("@/lib/core/runtime-paths", () => ({
  resolveLudushoundPath: () => "/opt/LudusHound",
}))

vi.mock("@/lib/lux/lux-api-audit", () => ({
  logLuxRouteAction: mocks.logLuxRouteAction,
}))

import { POST } from "./route"

beforeEach(() => {
  vi.clearAllMocks()
})

describe("POST /api/ludushound/clone-repo", () => {
  it("blocks non-admin callers with 403", async () => {
    mocks.requireAdmin.mockResolvedValue({
      ok: false,
      response: NextResponse.json({ error: "Admin access required" }, { status: 403 }),
    })
    const res = await POST(new NextRequest("http://localhost/api/ludushound/clone-repo", { method: "POST" }))
    expect(res.status).toBe(403)
    expect(mocks.cloneLudushoundRepo).not.toHaveBeenCalled()
  })
})
