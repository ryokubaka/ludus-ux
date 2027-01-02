import { beforeEach, describe, expect, it, vi } from "vitest"
import { NextRequest } from "next/server"

const mockResolveSession = vi.fn()
const mockResolveImpersonation = vi.fn()
const mockDenyExerciseRange = vi.fn()
const mockFetchPbRangeStatuses = vi.fn()
const mockFetchPbRangeStatus = vi.fn()
const mockFetchPbUserRanges = vi.fn()
const mockEnrichRangesWithPbRecords = vi.fn()
const mockLudusRequest = vi.fn()

vi.mock("@/lib/session/session", () => ({
  resolveSession: (...args: unknown[]) => mockResolveSession(...args),
}))

vi.mock("@/lib/admin/admin-impersonation-request", () => ({
  resolveAdminImpersonationFromRequest: (...args: unknown[]) => mockResolveImpersonation(...args),
}))

vi.mock("@/lib/exercise/guard", () => ({
  denyExerciseRangeIfNeeded: (...args: unknown[]) => mockDenyExerciseRange(...args),
}))

vi.mock("@/lib/core/pocketbase-client", () => ({
  fetchPbRangeStatuses: (...args: unknown[]) => mockFetchPbRangeStatuses(...args),
  fetchPbRangeStatus: (...args: unknown[]) => mockFetchPbRangeStatus(...args),
  fetchPbUserRanges: (...args: unknown[]) => mockFetchPbUserRanges(...args),
  enrichRangesWithPbRecords: (...args: unknown[]) => mockEnrichRangesWithPbRecords(...args),
}))

vi.mock("@/lib/ludus/ludus-client", () => ({
  ludusRequest: (...args: unknown[]) => mockLudusRequest(...args),
}))

import { GET } from "./route"
import { clearLudusRangeFetchCache } from "@/lib/ludus/ludus-range-fetch"
import { clearRangeAccessCache } from "@/lib/session/range-access-cache"
import { NextResponse } from "next/server"

describe("GET /api/range/pb-status?rangeIds=...", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    clearLudusRangeFetchCache()
    clearRangeAccessCache()
    mockDenyExerciseRange.mockResolvedValue(null)
    mockResolveSession.mockResolvedValue({
      apiKey: "test-key",
      username: "alice",
      isAdmin: true,
    })
    mockResolveImpersonation.mockResolvedValue({
      apiKey: undefined,
      ludusUserId: undefined,
      ludusPrincipal: undefined,
    })
  })

  it("falls back to per-range Ludus lookups for non-default ranges when PocketBase returns no rows", async () => {
    mockFetchPbRangeStatuses.mockResolvedValue({})
    mockLudusRequest.mockImplementation(async (path: string) => {
      if (path === "/ranges/accessible") {
        return {
          data: [
            { rangeID: "DEFAULT1" },
            { rangeID: "EMUL1" },
          ],
        }
      }
      if (path === "/range") {
        return {
          data: {
            rangeID: "DEFAULT1",
            rangeState: "SUCCESS",
            testingEnabled: false,
          },
        }
      }
      if (path === "/range?rangeID=EMUL1") {
        return {
          data: {
            rangeID: "EMUL1",
            rangeState: "SUCCESS",
            testingEnabled: true,
          },
        }
      }
      return { error: "not found", status: 404 }
    })

    const req = new NextRequest("https://localhost/api/range/pb-status?rangeIds=DEFAULT1,EMUL1")
    const res = await GET(req)
    expect(res.status).toBe(200)
    const body = (await res.json()) as {
      ranges: Record<string, { rangeID: string; testingEnabled: boolean } | null>
      sources: Record<string, string>
    }
    expect(body.ranges.DEFAULT1?.testingEnabled).toBe(false)
    expect(body.ranges.EMUL1?.testingEnabled).toBe(true)
    expect(body.sources).toEqual({ DEFAULT1: "ludus", EMUL1: "ludus" })
  })

  it("enforces exercise range visibility consistently in bulk mode and normalizes wrapped single-range fallback", async () => {
    mockFetchPbRangeStatuses.mockResolvedValue({})
    mockFetchPbRangeStatus.mockResolvedValue(null)
    mockDenyExerciseRange.mockImplementation(async (_session: unknown, _req: unknown, rid: string) =>
      rid === "RESTRICTED1" ? NextResponse.json({ error: "Denied" }, { status: 403 }) : null,
    )
    mockLudusRequest.mockImplementation(async (path: string) => {
      if (path === "/ranges/accessible") {
        return { data: [{ rangeID: "EMUL1" }, { rangeID: "RESTRICTED1" }] }
      }
      if (path === "/range") {
        return { data: { rangeID: "EMUL1", rangeState: "SUCCESS", testingEnabled: true } }
      }
      if (path === "/range?rangeID=EMUL1") {
        return { data: { result: { rangeID: "EMUL1", rangeState: "SUCCESS", testingEnabled: true } } }
      }
      return { error: "not found", status: 404 }
    })

    const bulkRes = await GET(new NextRequest("https://localhost/api/range/pb-status?rangeIds=EMUL1,RESTRICTED1"))
    expect(bulkRes.status).toBe(200)
    const bulkBody = (await bulkRes.json()) as { ranges: Record<string, unknown> }
    expect(Object.keys(bulkBody.ranges)).toEqual(["EMUL1"])

    const singleRes = await GET(new NextRequest("https://localhost/api/range/pb-status?rangeId=EMUL1"))
    expect(singleRes.status).toBe(200)
    const singleBody = (await singleRes.json()) as { rangeID: string; testingEnabled: boolean }
    expect(singleBody.rangeID).toBe("EMUL1")
    expect(singleBody.testingEnabled).toBe(true)
  })

  it("reuses the access list per key across polls", async () => {
    mockFetchPbRangeStatus.mockResolvedValue({ rangeID: "R1", rangeState: "SUCCESS" })
    mockLudusRequest.mockImplementation(async (_path: string, opts: { apiKey: string }) => ({
      data: opts.apiKey === "test-key" ? [{ rangeID: "R1" }] : [],
      status: 200,
    }))
    const poll = () => GET(new NextRequest("https://localhost/api/range/pb-status?rangeId=R1"))
    for (let i = 0; i < 10; i++) expect((await poll()).status).toBe(200)
    expect(mockLudusRequest).toHaveBeenCalledTimes(1)

    mockResolveImpersonation.mockResolvedValue({ apiKey: "other-key", ludusUserId: "BOB" })
    expect((await poll()).status).toBe(404)
  })
})
