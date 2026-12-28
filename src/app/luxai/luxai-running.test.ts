import { describe, expect, it } from "vitest"
import { anyLuxaiChatRunning } from "./luxai-running"

describe("anyLuxaiChatRunning", () => {
  const panes = new Map([["old", { status: "running" }], ["open", { status: "idle" }]])
  const base = { sessions: [{ runStatus: "done" }], panes, streaming: new Set<string>(), selectedId: "open" }

  it("ignores the stale status of a chat the user left", () => {
    expect(anyLuxaiChatRunning(base)).toBe(false)
  })

  it("counts the open chat, a local stream, and a run the server reports", () => {
    expect(anyLuxaiChatRunning({ ...base, selectedId: "old" })).toBe(true)
    expect(anyLuxaiChatRunning({ ...base, streaming: new Set(["old"]) })).toBe(true)
    expect(anyLuxaiChatRunning({ ...base, sessions: [{ runStatus: "running" }] })).toBe(true)
  })
})
