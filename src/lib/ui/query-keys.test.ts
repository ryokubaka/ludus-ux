import { describe, expect, it } from "vitest"
import { isVolatileQueryKey, queryKeys } from "@/lib/ui/query-keys"

describe("isVolatileQueryKey", () => {
  it("flags range status and logs", () => {
    expect(isVolatileQueryKey(queryKeys.rangeStatus("u1", "r1"))).toBe(true)
    expect(isVolatileQueryKey(queryKeys.rangeLogHistory("u1", "r1"))).toBe(true)
  })

  it("flags accessible ranges and template build status", () => {
    expect(isVolatileQueryKey(queryKeys.accessibleRangesList("u1"))).toBe(true)
    expect(isVolatileQueryKey(queryKeys.templateStatus("u1"))).toBe(true)
  })

  it("does not flag long-lived catalog queries", () => {
    expect(isVolatileQueryKey(queryKeys.templates("u1"))).toBe(false)
    expect(isVolatileQueryKey(queryKeys.ansible("u1"))).toBe(false)
    expect(isVolatileQueryKey(queryKeys.version("u1"))).toBe(false)
    expect(isVolatileQueryKey(["lux", "releases", "update"])).toBe(true)
  })
})

describe("Hot Clone query keys", () => {
  const keys = [
    queryKeys.hotclonePlugin("alice|alice"),
    queryKeys.hotcloneSources("alice|alice"),
    queryKeys.hotcloneSource("alice|alice", "hcs_abc123def456"),
    queryKeys.hotcloneAvailable("alice|alice", "blueprint", "bp-1"),
    queryKeys.hotcloneDeploys("alice|alice"),
    queryKeys.hotcloneJob("alice|alice", "hcj_1_deadbeef"),
  ]

  it("carries the scope tag so a login or impersonation view never reads another one's cache", () => {
    for (const key of keys) {
      expect(key.slice(0, 3)).toEqual(["@sc", "alice|alice", "hotclone"])
    }
    expect(queryKeys.hotcloneSources("alice|bob")).not.toEqual(queryKeys.hotcloneSources("alice|alice"))
    expect(queryKeys.hotcloneAvailable("alice|bob", "goad", "GOAD-Mini|")).not.toEqual(
      queryKeys.hotcloneAvailable("alice|alice", "goad", "GOAD-Mini|"),
    )
  })

  it("puts one source under the sources prefix", () => {
    const list = queryKeys.hotcloneSources("u1")
    expect(queryKeys.hotcloneSource("u1", "hcs_x").slice(0, list.length)).toEqual([...list])
  })

  it("is never persisted to localStorage", () => {
    for (const key of keys) {
      expect(isVolatileQueryKey(key)).toBe(true)
    }
  })
})
