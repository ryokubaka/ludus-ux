import http from "http"
import type { AddressInfo } from "net"
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { revalidateLudusResource } from "@/lib/ludus/ludus-cache-revalidate"
import { ludusRequest } from "@/lib/ludus/ludus-client"
import { cachedAccessibleRangeIds, clearRangeAccessCache, RANGE_ACCESS_TTL_MS } from "@/lib/session/range-access-cache"
import { updateSettings } from "@/lib/settings/settings-store"

vi.mock("next/cache", () => ({ revalidateTag: vi.fn() }))

let server: http.Server
let access: Record<string, string[]>
let reads = 0
let fail = false

beforeAll(async () => {
  server = http.createServer((req, res) => {
    res.setHeader("content-type", "application/json")
    if (req.url !== "/api/v2/ranges/accessible") return res.end("{}")
    reads++
    if (fail) {
      res.statusCode = 500
      return res.end('{"error":"down"}')
    }
    res.end(JSON.stringify((access[String(req.headers["x-api-key"])] ?? []).map((rangeID) => ({ rangeID }))))
  })
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r))
  updateSettings({ ludusUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}` })
})
afterAll(() => new Promise((r) => server.close(r)))
beforeEach(() => {
  clearRangeAccessCache()
  access = { a: ["R1"], b: ["R2"] }
  reads = 0
  fail = false
})
afterEach(() => vi.useRealTimers())

const ids = async (key: string, wanted?: string[]) => {
  const set = await cachedAccessibleRangeIds(key, wanted)
  return set && [...set]
}

describe("cachedAccessibleRangeIds", () => {
  it("asks once per 45 seconds of 15-second polling", async () => {
    vi.useFakeTimers({ toFake: ["Date"] })
    for (let i = 0; i < 40; i++) {
      expect(await ids("a", ["R1"])).toEqual(["R1"])
      vi.advanceTimersByTime(15_000)
    }
    expect(reads).toBe(14)
  })

  it("separates keys and coalesces concurrent lookups", async () => {
    expect(await Promise.all([ids("a"), ids("a"), ids("b")])).toEqual([["R1"], ["R1"], ["R2"]])
    expect(reads).toBe(2)
  })

  it("drops revoked access after any Ludus write or revalidation", async () => {
    await ids("a")
    access.a = []
    await ludusRequest("/ranges/revoke/A/R1", { method: "DELETE", apiKey: "admin" })
    expect(await ids("a")).toEqual([])
    access.a = ["R3"]
    revalidateLudusResource("groups")
    expect(await ids("a")).toEqual(["R3"])
  })

  it("expires access revoked outside LUX", async () => {
    vi.useFakeTimers({ toFake: ["Date"] })
    await ids("a")
    access.a = []
    vi.advanceTimersByTime(RANGE_ACCESS_TTL_MS)
    expect(await ids("a")).toEqual([])
  })

  it("rechecks an id the cached list lacks", async () => {
    await ids("a")
    access.a = ["R1", "NEW"]
    expect(await ids("a", ["NEW"])).toEqual(["R1", "NEW"])
  })

  it("does not cache failures", async () => {
    fail = true
    expect(await ids("a")).toBeNull()
    fail = false
    expect(await ids("a")).toEqual(["R1"])
  })

  it("does not store an answer that raced a write", async () => {
    const pending = ids("a")
    clearRangeAccessCache()
    await pending
    await ids("a")
    expect(reads).toBe(2)
  })
})
