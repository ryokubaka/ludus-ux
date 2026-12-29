import { beforeEach, describe, expect, it, vi } from "vitest"

const m = vi.hoisted(() => ({
  settings: { ludusUrl: "https://ludus.example:8080", rootApiKey: "ROOT.key" },
  fetch: vi.fn(),
}))

vi.mock("@/lib/settings/settings-store", () => ({ getSettings: () => m.settings }))
vi.mock("@/lib/ludus/ludus-fetch", () => ({
  ludusFetch: (...args: unknown[]) => m.fetch(...args),
  ludusHttpsFetch: (...args: unknown[]) => m.fetch(...args),
}))

type Handler = (url: URL, token: string | null) => Response | Promise<Response>
let handler: Handler
let logins = 0

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })
}

async function client() {
  vi.resetModules()
  return import("@/lib/core/pocketbase-client")
}

beforeEach(() => {
  vi.spyOn(console, "warn").mockImplementation(() => {})
  vi.spyOn(console, "log").mockImplementation(() => {})
  m.settings = { ludusUrl: "https://ludus.example:8080", rootApiKey: "ROOT.key" }
  logins = 0
  m.fetch.mockReset().mockImplementation(async (input: string, init?: RequestInit) => {
    const url = new URL(input)
    if (url.pathname.includes("auth-with-password")) {
      logins++
      return json({ token: `token-${logins}` })
    }
    return handler(url, new Headers(init?.headers).get("authorization"))
  })
})

describe("PocketBase client", () => {
  it("logs in again and retries once when a token is rejected", async () => {
    handler = (_url, token) =>
      token === "Bearer token-1" ? json({}, 401) : json({ items: [{ rangeID: "lab", rangeState: "SUCCESS" }] })
    const { fetchPbRangeStatus } = await client()
    expect((await fetchPbRangeStatus("lab"))?.rangeState).toBe("SUCCESS")
    expect(logins).toBe(2)
  })

  it("stops after one retry when every token is rejected", async () => {
    handler = () => json({}, 401)
    const { fetchPbRangeStatus } = await client()
    expect(await fetchPbRangeStatus("lab")).toBeNull()
    expect(logins).toBe(2)
  })

  it("logs in with the new key after the settings change", async () => {
    handler = () => json({ items: [{ rangeID: "lab" }] })
    const { fetchPbRangeStatus } = await client()
    await fetchPbRangeStatus("lab")
    await fetchPbRangeStatus("lab")
    expect(logins).toBe(1)
    m.settings = { ...m.settings, rootApiKey: "ROOT.rotated" }
    await fetchPbRangeStatus("lab")
    expect(logins).toBe(2)
  })

  it("ends paging on an empty page even when totalItems is larger", async () => {
    const pages: string[] = []
    handler = (url) => {
      const page = url.searchParams.get("page") ?? ""
      pages.push(page)
      return json({ totalItems: 900, items: page === "1" ? [{ rangeID: "a", userID: "alice" }] : [] })
    }
    const { fetchPbUserRanges } = await client()
    expect(await fetchPbUserRanges("alice")).toHaveLength(1)
    expect(pages).toEqual(["1", "2"])
  })

  it("keeps using the range filter after a 500 and falls back to a scan only on 400", async () => {
    const filtered: boolean[] = []
    let status = 500
    handler = (url) => {
      const hasFilter = url.searchParams.has("filter")
      filtered.push(hasFilter)
      if (hasFilter && status !== 200) return json({}, status)
      return json({ totalItems: 1, items: [{ rangeID: "a", userID: "alice" }] })
    }
    const { fetchPbUserRanges } = await client()
    await fetchPbUserRanges("alice").catch(() => [])
    status = 200
    expect(await fetchPbUserRanges("alice")).toHaveLength(1)
    expect(filtered).toEqual([true, true])
    status = 400
    expect(await fetchPbUserRanges("alice")).toHaveLength(1)
    expect(await fetchPbUserRanges("alice")).toHaveLength(1)
    expect(filtered.slice(2)).toEqual([true, false, false])
  })
})
