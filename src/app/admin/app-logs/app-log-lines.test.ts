import { describe, expect, it } from "vitest"
import { appendAppLogBatch } from "./app-log-lines"
import { MAX_APP_LOG_LOADED_LINES, MAX_APP_LOG_STREAM_LINES } from "@/lib/logs/log-buffer"

const lines = (n: number, prefix = "l") => Array.from({ length: n }, (_, i) => `${prefix}${i}`)

describe("appendAppLogBatch", () => {
  it("drops lines the server replays after a reconnect", () => {
    expect(appendAppLogBatch(["a", "b"], ["a", "b", "c"], true)).toEqual(["a", "b", "c"])
  })

  it("keeps identical live lines", () => {
    expect(appendAppLogBatch(["a"], ["a"], false)).toEqual(["a", "a"])
  })

  it("caps a plain stream", () => {
    const out = appendAppLogBatch(lines(MAX_APP_LOG_STREAM_LINES), ["new"], false)
    expect(out).toHaveLength(MAX_APP_LOG_STREAM_LINES)
    expect(out.at(-1)).toBe("new")
  })

  it("does not discard loaded history when a live line arrives", () => {
    const out = appendAppLogBatch(lines(900), ["new"], false)
    expect(out).toHaveLength(900)
    expect(appendAppLogBatch(lines(MAX_APP_LOG_LOADED_LINES + 5), ["new"], false)).toHaveLength(
      MAX_APP_LOG_LOADED_LINES,
    )
  })
})
