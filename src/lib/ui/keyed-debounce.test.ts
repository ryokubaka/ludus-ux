import { afterEach, expect, it, vi } from "vitest"
import { createKeyedDebounce } from "@/lib/ui/keyed-debounce"

afterEach(() => { vi.useRealTimers() })

it("keeps the last call per key and never cancels another key", () => {
  vi.useFakeTimers()
  const calls: string[] = []
  const debounce = createKeyedDebounce(100)
  debounce("b", () => calls.push("b"))
  debounce("a", () => calls.push("a1"))
  debounce("a", () => calls.push("a2"))
  vi.advanceTimersByTime(100)
  expect(calls).toEqual(["b", "a2"])
})
