/**
 * Mutating browser requests are refused at the proxy, before a route runs.
 * A route the proxy matcher skips has to refuse them itself.
 */
import { existsSync, readdirSync } from "node:fs"
import path from "node:path"
import { NextRequest } from "next/server"
import { beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({
  getSessionFromRequest: vi.fn(),
  resolveSession: vi.fn(),
}))

vi.mock(import("@/lib/session/session-edge"), async (original) => ({
  ...(await original()),
  getSessionFromRequest: mocks.getSessionFromRequest,
}))

vi.mock(import("@/lib/session/session"), async (original) => ({
  ...(await original()),
  resolveSession: mocks.resolveSession,
}))

import { config, proxy } from "@/proxy"

const SESSION = { username: "alice", userID: "alice", isAdmin: true, apiKey: "alice-key", sshPassword: "secret" }
const MUTATING = ["POST", "PUT", "PATCH", "DELETE"] as const

function crossSite(url: string, method: string) {
  return new NextRequest(url, {
    method,
    headers: {
      "content-type": "application/json",
      "sec-fetch-site": "cross-site",
      origin: "https://evil.test",
      host: "lux.test",
    },
    body: "{}",
  })
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.getSessionFromRequest.mockResolvedValue(SESSION)
  mocks.resolveSession.mockResolvedValue(SESSION)
})

describe("origin gate", () => {
  it("Next loads the proxy, not a middleware file", () => {
    expect(existsSync("middleware.ts")).toBe(false)
    expect(existsSync("src/middleware.ts")).toBe(false)
  })

  it("the proxy rejects a mutating cross-site request before reading the session", async () => {
    for (const method of MUTATING) {
      const res = await proxy(crossSite("https://lux.test/api/range/abort", method))
      expect(res.status, method).toBe(403)
      expect(await res.json()).toEqual({ error: "Cross-origin request blocked" })
    }
    expect(mocks.getSessionFromRequest).not.toHaveBeenCalled()

    const sameOrigin = await proxy(
      new NextRequest("https://lux.test/api/range/abort", { method: "POST", headers: { "sec-fetch-site": "same-origin" } }),
    )
    expect(sameOrigin.status).not.toBe(403)
    expect(mocks.getSessionFromRequest).toHaveBeenCalledTimes(1)

    const read = await proxy(new NextRequest("https://lux.test/api/range/abort", { headers: { "sec-fetch-site": "cross-site" } }))
    expect(read.status).not.toBe(403)
  })

  it("a mutating route the matcher skips rejects a cross-site request itself", async () => {
    expect(config.matcher).toHaveLength(1)
    const covered = new RegExp(`^${config.matcher[0]}$`)
    const apiRoot = path.join(process.cwd(), "src", "app", "api")
    const checked: string[] = []
    for (const file of readdirSync(apiRoot, { recursive: true, encoding: "utf8" })) {
      if (!/(^|[\\/])route\.ts$/.test(file)) continue
      const dir = file.replace(/\\/g, "/").replace(/\/?route\.ts$/, "")
      const urlPath = `/api/${dir.replace(/\[+[^\]]+\]+/g, "x")}`
      if (covered.test(urlPath)) continue
      const mod = (await import(path.join(apiRoot, file))) as Record<string, unknown>
      for (const method of MUTATING) {
        const handler = mod[method]
        if (typeof handler !== "function") continue
        const res = (await handler(crossSite(`https://lux.test${urlPath}`, method), { params: Promise.resolve({}) })) as Response
        expect(res.status, `${method} ${dir}`).toBe(403)
        checked.push(`${method} ${dir}`)
      }
    }
    expect(checked).toContain("POST goad/execute")
  })
})
