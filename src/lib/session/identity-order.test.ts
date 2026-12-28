import { describe, expect, it } from "vitest"
import { createIdentityOrder } from "@/lib/session/identity-order"

describe("createIdentityOrder", () => {
  it("drops a cookie read that answers after a newer broadcast", () => {
    const order = createIdentityOrder()
    const isLatest = order.beginRead()
    expect(order.accept(10)).toBe(true)
    expect(isLatest()).toBe(false)
  })

  it("drops a cookie read that answers after a switch in this tab", () => {
    const order = createIdentityOrder()
    const isLatest = order.beginRead()
    order.local(10)
    expect(isLatest()).toBe(false)
  })

  it("keeps only the newest cookie read", () => {
    const order = createIdentityOrder()
    const first = order.beginRead()
    const second = order.beginRead()
    expect(first()).toBe(false)
    expect(second()).toBe(true)
  })

  it("ignores an older broadcast, and accepts the same one from both channels", () => {
    const order = createIdentityOrder()
    order.local(20)
    expect(order.accept(10)).toBe(false)
    expect(order.accept(30)).toBe(true)
    expect(order.accept(30)).toBe(true)
  })
})
