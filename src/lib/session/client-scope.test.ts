import { describe, expect, it } from "vitest"
import { isSignedInScopeTag, loginReplaced, scopeTagWithView, seedScopeStorage, splitScopeTag } from "@/lib/session/client-scope"
import { IMPERSONATION_STORAGE_KEY } from "@/lib/session/impersonation-headers"

function fakeStorage(initial: Record<string, string> = {}) {
  const map = new Map(Object.entries(initial))
  return {
    map,
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => void map.set(k, v),
    removeItem: (k: string) => void map.delete(k),
  }
}

describe("client scope", () => {
  it("fills a fresh tab from the server scope", () => {
    const storage = fakeStorage()
    seedScopeStorage("admin|alice", storage)
    expect(storage.getItem("ludus-auth-username")).toBe("admin")
    expect(JSON.parse(storage.getItem(IMPERSONATION_STORAGE_KEY)!)).toEqual({ username: "alice" })
  })

  it("drops an impersonation copied from a duplicated tab once the cookie has none", () => {
    const storage = fakeStorage({ [IMPERSONATION_STORAGE_KEY]: '{"username":"alice"}' })
    seedScopeStorage("admin|self", storage)
    expect(storage.getItem(IMPERSONATION_STORAGE_KEY)).toBeNull()
  })

  it("leaves storage alone when the server saw no session", () => {
    const storage = fakeStorage({ "ludus-auth-username": "admin" })
    seedScopeStorage("_guest|self", storage)
    expect([...storage.map]).toEqual([["ludus-auth-username", "admin"]])
  })

  it("keeps the login when only the view changes", () => {
    expect(scopeTagWithView("admin|self", "bob")).toBe("admin|bob")
    expect(scopeTagWithView("admin|bob", null)).toBe("admin|self")
  })

  it("recognises placeholder logins", () => {
    for (const tag of ["_guest|self", "_pending|self", "_unknown|x", "|self"]) {
      expect(isSignedInScopeTag(tag)).toBe(false)
    }
    expect(isSignedInScopeTag("_svc|self")).toBe(true)
    expect(splitScopeTag("admin")).toEqual({ login: "admin", view: "self" })
  })

  it("sees a sign-out or another login behind the same tab, but not a view change", () => {
    expect(loginReplaced("admin|bob", "admin")).toBe(false)
    expect(loginReplaced("admin|bob", "alice")).toBe(true)
    expect(loginReplaced("admin|self", null)).toBe(true)
    expect(loginReplaced("_guest|self", "alice")).toBe(false)
  })
})
