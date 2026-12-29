import { beforeEach, describe, expect, it, vi } from "vitest"

const m = vi.hoisted(() => ({ request: vi.fn() }))
vi.mock("next/cache", () => ({ cacheTag: vi.fn(), cacheLife: vi.fn() }))
vi.mock("@/lib/ludus/ludus-client", () => ({ ludusRequest: (...args: unknown[]) => m.request(...args) }))

import {
  cachedAccessibleRanges,
  cachedAnsible,
  cachedBlueprints,
  cachedGroups,
  cachedRangeConfig,
  cachedRangeLogHistory,
  cachedSnapshotsView,
  cachedTemplates,
  cachedUsers,
} from "@/lib/ludus/cached-ludus-fetch"

beforeEach(() => {
  m.request.mockReset()
})

describe("cached Ludus reads", () => {
  it("throw on a failed request, so Next.js does not cache an empty answer", async () => {
    m.request.mockResolvedValue({ error: "Connection failed", status: 0 })
    for (const read of [cachedAccessibleRanges, cachedTemplates, cachedGroups, cachedBlueprints, cachedAnsible, cachedUsers]) {
      await expect(read("key", "alice|self"), read.name).rejects.toThrow("Connection failed")
    }
    for (const read of [cachedRangeConfig, cachedRangeLogHistory, cachedSnapshotsView]) {
      await expect(read("key", "alice|self", "lab"), read.name).rejects.toThrow("Connection failed")
    }
  })

  it("still treats 404 as an empty range", async () => {
    m.request.mockResolvedValue({ error: "not found", status: 404 })
    await expect(cachedRangeConfig("key", "alice|self", "lab")).resolves.toBeNull()
    await expect(cachedRangeLogHistory("key", "alice|self", "lab")).resolves.toEqual([])
  })
})
