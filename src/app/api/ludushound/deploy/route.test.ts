import { beforeEach, describe, expect, it, vi } from "vitest"
import { NextRequest } from "next/server"

const mocks = vi.hoisted(() => ({
  resolveLudushoundSession: vi.fn(),
  hotcloneRangeGuard: vi.fn(),
  isLudushoundCollectionInstalled: vi.fn(async () => true),
  ludusFetch: vi.fn(),
  ludusRequest: vi.fn(),
  writeLudushoundRangeId: vi.fn(),
  logLuxRouteAction: vi.fn(),
}))

vi.mock("@/lib/ludushound/ludushound-session", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/ludushound/ludushound-session")>()
  return {
    ...actual,
    resolveLudushoundSession: mocks.resolveLudushoundSession,
    requireLudushoundSession: async (request: NextRequest) => {
      try {
        return { ok: true, ctx: await mocks.resolveLudushoundSession(request) }
      } catch (err) {
        return { ok: false, response: Response.json({ error: String(err) }, { status: (err as { status: number }).status }) }
      }
    },
  }
})

vi.mock("@/lib/hotclone/guard", () => ({
  hotcloneRangeGuard: mocks.hotcloneRangeGuard,
}))

vi.mock("@/lib/ludushound/ludushound-ansible-requirements", () => ({
  isLudushoundCollectionInstalled: mocks.isLudushoundCollectionInstalled,
}))

vi.mock("@/lib/ludushound/ludushound-ssh", () => ({
  writeLudushoundRangeId: mocks.writeLudushoundRangeId,
}))

vi.mock("@/lib/ludus/ludus-fetch", () => ({
  ludusFetch: mocks.ludusFetch,
}))

vi.mock("@/lib/ludus/ludus-client", () => ({
  ludusRequest: mocks.ludusRequest,
}))

vi.mock("@/lib/lux/lux-api-audit", () => ({
  logLuxRouteAction: mocks.logLuxRouteAction,
}))

import { POST } from "./route"

function post(body: Record<string, unknown>) {
  return new NextRequest("http://localhost/api/ludushound/deploy", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  })
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.resolveLudushoundSession.mockResolvedValue({
    session: { username: "alice", isAdmin: false, apiKey: "k", sshPassword: "pw" },
    creds: { username: "alice", password: "pw" },
    apiKey: "k",
    isAdmin: false,
    impersonating: false,
    linuxUser: "alice",
  })
  mocks.hotcloneRangeGuard.mockReturnValue({ allowed: true })
})

describe("POST /api/ludushound/deploy security guards", () => {
  it("blocks deploying into a protected Hot Clone source range with 409", async () => {
    mocks.hotcloneRangeGuard.mockReturnValue({
      allowed: false,
      status: 409,
      code: "source_protected",
      error: "HC-SRC is a Hot Clone source and cannot change while it is ready. Use Rebuild.",
    })
    const res = await POST(post({ rangeId: "HC-SRC", yaml: "ludus: []" }))
    expect(res.status).toBe(409)
    const body = await res.json()
    expect(body.code).toBe("source_protected")
    expect(mocks.ludusFetch).not.toHaveBeenCalled()
    expect(mocks.ludusRequest).not.toHaveBeenCalled()
  })

  it("rejects traversal workspaceId with 400", async () => {
    const res = await POST(post({ rangeId: "LAB1", yaml: "ludus: []", workspaceId: "../escape" }))
    expect(res.status).toBe(400)
    expect(mocks.ludusFetch).not.toHaveBeenCalled()
    expect(mocks.writeLudushoundRangeId).not.toHaveBeenCalled()
  })
})
