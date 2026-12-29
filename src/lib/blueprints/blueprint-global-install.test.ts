import { beforeEach, describe, expect, it, vi } from "vitest"

const m = vi.hoisted(() => ({
  resolveLudusIsAdmin: vi.fn(),
  getCachedLiveSessionIsAdmin: vi.fn(),
  ludusRequest: vi.fn(),
  getSettings: vi.fn(() => ({ blueprintOperatorApiKey: "OP.stored-key" })),
  updateSettings: vi.fn(),
}))

vi.mock("@/lib/session/session-admin-check", () => ({
  resolveLudusIsAdmin: (...args: unknown[]) => m.resolveLudusIsAdmin(...args),
  getCachedLiveSessionIsAdmin: (...args: unknown[]) => m.getCachedLiveSessionIsAdmin(...args),
}))

vi.mock("@/lib/ludus/ludus-client", () => ({
  ludusRequest: (...args: unknown[]) => m.ludusRequest(...args),
}))

vi.mock("@/lib/settings/settings-store", () => ({
  getSettings: () => m.getSettings(),
  updateSettings: (...args: unknown[]) => m.updateSettings(...args),
}))

import {
  rememberBlueprintOperator,
  resolveGlobalBlueprintServiceApiKeyLive,
  resolveGlobalSourceBlueprintInstallApiKey,
  resolveGlobalSourceBlueprintInstallApiKeyLive,
} from "@/lib/blueprints/blueprint-global-install"
import type { ResolvedSession } from "@/lib/session/session"

const staleAdminSession: ResolvedSession = {
  sessionId: "s1",
  username: "revoked-admin",
  isAdmin: true,
  loginAt: new Date().toISOString(),
  apiKey: "REVOKED.key",
}

beforeEach(() => {
  vi.clearAllMocks()
  m.getCachedLiveSessionIsAdmin.mockReturnValue(undefined)
})

describe("blueprint-global-install live admin checks", () => {
  it("denies global admin install when live Ludus check reports revoked admin", async () => {
    m.resolveLudusIsAdmin.mockResolvedValueOnce(false)
    const result = await resolveGlobalSourceBlueprintInstallApiKeyLive(staleAdminSession)
    expect(result).toEqual({ apiKey: null, isAdminInstall: false, liveIsAdmin: false })
  })

  it("falls back to stored operator key instead of revoked session key in live service key lookup", async () => {
    m.resolveLudusIsAdmin.mockResolvedValueOnce(false)
    const key = await resolveGlobalBlueprintServiceApiKeyLive(staleAdminSession)
    expect(key).toBe("OP.stored-key")
  })

  it("respects a cached revoked status in synchronous resolveGlobalSourceBlueprintInstallApiKey", () => {
    m.getCachedLiveSessionIsAdmin.mockReturnValueOnce(false)
    const result = resolveGlobalSourceBlueprintInstallApiKey(staleAdminSession)
    expect(result).toEqual({ apiKey: null, isAdminInstall: false })
  })

  it("does not overwrite blueprintOperatorApiKey for a non-admin key", async () => {
    m.ludusRequest.mockResolvedValueOnce({
      status: 200,
      data: [{ userID: "bob", name: "bob", isAdmin: false }],
    })
    await rememberBlueprintOperator("BOB.key")
    expect(m.updateSettings).not.toHaveBeenCalled()
  })

  it("persists blueprintOperatorApiKey only after Ludus confirms admin", async () => {
    m.ludusRequest.mockResolvedValueOnce({
      status: 200,
      data: [{ userID: "admin1", name: "admin1", isAdmin: true }],
    })
    await rememberBlueprintOperator("ADM.key")
    expect(m.updateSettings).toHaveBeenCalledWith({
      blueprintOperatorApiKey: "ADM.key",
      blueprintOperatorUserId: "admin1",
    })
  })
})
