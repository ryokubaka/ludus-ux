import { describe, expect, it, vi } from "vitest"

vi.mock("@/lib/session/effective-scope-context", () => ({ useEffectiveScopeTag: () => "alice|self" }))

import { nextScopeGeneration } from "@/hooks/use-scope-generation"

describe("nextScopeGeneration", () => {
  const alice = { tag: "admin|alice", id: 3 }

  it("keeps the page while the identity is the same", () => {
    expect(nextScopeGeneration(alice, "admin|alice")).toBe(alice)
  })

  it("replaces the page for another identity, and again when switching back", () => {
    const bob = nextScopeGeneration(alice, "admin|bob")
    expect(bob.id).toBe(4)
    expect(nextScopeGeneration(bob, "admin|alice").id).toBe(5)
  })

  it("keeps the page only for the switch it made itself", () => {
    const own = (tag: string) => tag.endsWith("|hotclone")
    expect(nextScopeGeneration(alice, "admin|hotclone", own)).toEqual({ tag: "admin|hotclone", id: 3 })
    expect(nextScopeGeneration(alice, "admin|bob", own).id).toBe(4)
  })
})
