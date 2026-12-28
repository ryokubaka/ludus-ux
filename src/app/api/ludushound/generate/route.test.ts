import { beforeEach, describe, expect, it, vi } from "vitest"
import { NextRequest } from "next/server"

const mocks = vi.hoisted(() => ({
  resolveLudushoundSession: vi.fn(),
  liveSessionIsAdmin: vi.fn(),
  probeLudushoundHost: vi.fn(),
  buildLudushoundBinary: vi.fn(),
  ensureLudushoundWorkspace: vi.fn(),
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

vi.mock("@/lib/session/session-admin-check", () => ({
  liveSessionIsAdmin: mocks.liveSessionIsAdmin,
}))

vi.mock("@/lib/ludushound/ludushound-ssh", () => ({
  buildLudushoundBinary: mocks.buildLudushoundBinary,
  ensureLudushoundWorkspace: mocks.ensureLudushoundWorkspace,
  probeLudushoundHost: mocks.probeLudushoundHost,
  readRemoteTextFile: vi.fn(),
  runLudushoundGenerate: vi.fn(),
  writeLudushoundRangeId: mocks.writeLudushoundRangeId,
  writeRemoteTextFile: vi.fn(),
}))

vi.mock("@/lib/lux/lux-api-audit", () => ({
  logLuxRouteAction: mocks.logLuxRouteAction,
}))

import { POST } from "./route"
import { LudushoundSshPasswordRequiredError } from "@/lib/ludushound/ludushound-session"

function post(body: Record<string, unknown>) {
  return new NextRequest("http://localhost/api/ludushound/generate", {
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
  mocks.liveSessionIsAdmin.mockResolvedValue(false)
  mocks.probeLudushoundHost.mockResolvedValue({
    configured: true,
    ludushoundPath: "/opt/LudusHound",
    repoPresent: true,
    binaryPresent: false,
    goAvailable: false,
    collectionTarballPresent: true,
    collectionTarballPath: "/opt/LudusHound/Collections/t.tar.gz",
  })
})

describe("POST /api/ludushound/generate security guards", () => {
  it("returns 503 when session lacks SSH password", async () => {
    mocks.resolveLudushoundSession.mockRejectedValue(new LudushoundSshPasswordRequiredError())
    const res = await POST(post({ mode: "full" }))
    expect(res.status).toBe(503)
  })

  it("rejects traversal workspaceId with 400 before probing or writing", async () => {
    const res = await POST(post({ mode: "full", workspaceId: "../../etc" }))
    expect(res.status).toBe(400)
    expect(mocks.probeLudushoundHost).not.toHaveBeenCalled()
    expect(mocks.ensureLudushoundWorkspace).not.toHaveBeenCalled()
  })

  it("refuses to auto-install Go / build LudusHound as root for non-admin callers", async () => {
    const res = await POST(post({ mode: "full", workspaceId: "lh-1234" }))
    expect(res.status).toBe(403)
    expect(mocks.buildLudushoundBinary).not.toHaveBeenCalled()
  })

  it("returns the reason when the workspace cannot be created", async () => {
    const probe = await mocks.probeLudushoundHost()
    mocks.probeLudushoundHost.mockResolvedValue({ ...probe, binaryPresent: true })
    mocks.ensureLudushoundWorkspace.mockRejectedValue(new Error("mkdir: Permission denied"))
    const res = await POST(post({ mode: "full", workspaceId: "lh-1234" }))
    expect(res.status).toBe(500)
    expect(await res.json()).toEqual({ error: "mkdir: Permission denied" })
  })
})
