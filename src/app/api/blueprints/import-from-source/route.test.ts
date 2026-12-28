import { beforeEach, describe, expect, it, vi } from "vitest"
import { NextRequest } from "next/server"

const mocks = vi.hoisted(() => ({ listSources: vi.fn(), ensureGitSource: vi.fn() }))

vi.mock("@/lib/session/session", () => ({
  resolveSession: async () => ({ sessionId: "s", username: "bob", isAdmin: false, apiKey: "k" }),
}))
vi.mock("@/lib/session/session-admin-check", () => ({
  liveSessionIsAdmin: async () => false,
  resolveLudusIsAdmin: async () => false,
  getCachedLiveSessionIsAdmin: () => false,
  refreshRevokedAdminCookie: async (res: Response) => res,
}))
vi.mock("@/lib/sources/ludus-source-client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/sources/ludus-source-client")>()),
  listSources: mocks.listSources,
  ensureGitSource: mocks.ensureGitSource,
}))
vi.mock("@/lib/blueprints/blueprint-global-install", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/blueprints/blueprint-global-install")>()),
  resolveExistingSourceBlueprintInstall: async () => null,
  resolveGlobalBlueprintServiceApiKeyLive: async () => null,
}))
vi.mock("@/lib/lux/lux-api-audit", () => ({ logLuxRouteAction: vi.fn() }))

import { POST } from "./route"

const SSH_URL = "git@git.example.com:labs/blueprints"
const post = (gitUrl: string, apiBase = "https://gitlab.com/api/v4/projects/1/repository") =>
  POST(
    new NextRequest("http://localhost/api/blueprints/import-from-source", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ blueprints: [{ name: "ad-lab", path: "blueprints/ad-lab", ref: "main", apiBase, gitUrl }] }),
    }),
  )

beforeEach(() => {
  vi.clearAllMocks()
  mocks.listSources.mockResolvedValue([])
  mocks.ensureGitSource.mockRejectedValue(new Error("stop here"))
})

describe("POST /api/blueprints/import-from-source git URLs", () => {
  it.each([SSH_URL, "http://10.0.0.5/labs/blueprints", "file:///etc"])("refuses %s when it is not registered", async (url) => {
    expect((await post(url)).status).toBe(400)
    expect(mocks.ensureGitSource).not.toHaveBeenCalled()
  })

  it("accepts the ssh URL of a source Ludus already has", async () => {
    mocks.listSources.mockResolvedValue([{ sourceID: "labs", url: `${SSH_URL}.git` }])
    expect((await post(SSH_URL)).status).not.toBe(400)
    expect(mocks.ensureGitSource).toHaveBeenCalledWith("k", SSH_URL, "main")
  })

  it("accepts a private apiBase only for a source Ludus already has", async () => {
    const lan = "http://10.0.0.5/labs/blueprints"
    expect((await post("https://gitlab.com/labs/x", lan)).status).toBe(400)
    mocks.listSources.mockResolvedValue([{ sourceID: "labs", url: lan }])
    expect((await post(lan, lan)).status).not.toBe(400)
  })
})
