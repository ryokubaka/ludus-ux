import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { createMutationQueue } from "@/lib/session/mutation-queue"

vi.mock("@/lib/range/sync-selected-range-cookie", () => ({ syncSelectedRangeCookie: vi.fn() }))

describe("createMutationQueue", () => {
  it("starts the next change only after the previous one ended, also when it failed", async () => {
    const queue = createMutationQueue()
    const order: string[] = []
    let fail!: (err: Error) => void
    const first = queue(() => new Promise<void>((_, reject) => { order.push("first"); fail = reject }))
    const second = queue(async () => { order.push("second") })
    await new Promise((r) => setTimeout(r, 0))
    expect(order).toEqual(["first"])
    fail(new Error("offline"))
    await expect(first).rejects.toThrow("offline")
    await second
    expect(order).toEqual(["first", "second"])
  })
})

describe("overlapping impersonation changes", () => {
  const storage = () => {
    const values = new Map<string, string>()
    return {
      getItem: (k: string) => values.get(k) ?? null,
      setItem: (k: string, v: string) => void values.set(k, v),
      removeItem: (k: string) => void values.delete(k),
    }
  }

  beforeEach(() => {
    vi.stubGlobal("sessionStorage", storage())
    vi.stubGlobal("localStorage", storage())
    vi.stubGlobal("window", new EventTarget())
    vi.stubGlobal("BroadcastChannel", undefined)
  })
  afterEach(() => vi.unstubAllGlobals())

  it("ends on the last user asked for when the first request is slower", async () => {
    let serverUser = ""
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init: RequestInit) => {
      const { ludusPrincipal } = JSON.parse(String(init.body)) as { ludusPrincipal: string }
      await new Promise((r) => setTimeout(r, ludusPrincipal === "alice" ? 30 : 1))
      serverUser = ludusPrincipal
      return Response.json({ ok: true })
    }))
    const { saveImpersonation, IMPERSONATION_STORAGE_KEY } = await import("@/lib/session/impersonation-context")
    const as = (name: string) => saveImpersonation({ apiKey: "k", ludusPrincipal: name, ludusUserId: name, sshLogin: name })
    await Promise.all([as("alice"), as("bob")])
    expect(serverUser).toBe("bob")
    expect(JSON.parse(sessionStorage.getItem(IMPERSONATION_STORAGE_KEY)!)).toEqual({ username: "bob" })
    expect(JSON.parse(localStorage.getItem("lux_impersonation_sync_v1")!)).toMatchObject({ username: "bob" })
  })

  it("does not send a session read, which renews the cookie, while a change is pending", async () => {
    const log: string[] = []
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      log.push(`start ${url}`)
      await new Promise((r) => setTimeout(r, url.endsWith("impersonate") ? 20 : 1))
      log.push(`end ${url}`)
      return Response.json({ username: "admin" })
    }))
    const { saveImpersonation } = await import("@/lib/session/impersonation-context")
    const { fetchSharedSession } = await import("@/lib/session/session-fetch")
    await Promise.all([
      saveImpersonation({ apiKey: "k", ludusPrincipal: "bob", ludusUserId: "b", sshLogin: "bob" }),
      fetchSharedSession(),
    ])
    expect(log).toEqual([
      "start /api/auth/impersonate", "end /api/auth/impersonate",
      "start /api/auth/session", "end /api/auth/session",
    ])
  })
})
