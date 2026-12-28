import { afterEach, describe, expect, it, vi } from "vitest"
import { fetchAdminRangesData } from "@/components/admin/admin-ranges-data"

afterEach(() => vi.unstubAllGlobals())

function stubFetch(body: unknown, status = 200) {
  const fetchMock = vi.fn(async (_url: string) => new Response(JSON.stringify(body), { status }))
  vi.stubGlobal("fetch", fetchMock)
  return fetchMock
}

describe("fetchAdminRangesData", () => {
  it("keeps ranges, ownership, and partial alongside users", async () => {
    const body = {
      ranges: [{ rangeID: "R1" }],
      users: [{ userID: "U1" }],
      ownership: { R1: "U1" },
      partial: { truncated: true },
    }
    stubFetch(body)
    await expect(fetchAdminRangesData()).resolves.toEqual(body)
  })

  it("asks the server to bypass its cache when forced", async () => {
    const fetchMock = stubFetch({})
    await expect(fetchAdminRangesData(true)).resolves.toEqual({ ranges: [], users: [], ownership: {} })
    expect(fetchMock).toHaveBeenCalledWith("/api/admin/ranges-data?refresh=1")
  })

  it("throws instead of caching an empty result on failure", async () => {
    stubFetch({ error: "Admin access required" }, 403)
    await expect(fetchAdminRangesData()).rejects.toThrow("Admin access required")
  })
})
