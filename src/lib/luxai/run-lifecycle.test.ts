import Database from "better-sqlite3"
import { NextRequest } from "next/server"
import { beforeEach, describe, expect, it, vi } from "vitest"

const m = vi.hoisted(() => ({ agent: vi.fn() }))
vi.mock("@/lib/session/require-session", () => ({
  requireSession: vi.fn(async () => ({ ok: true, session: { username: "alice", apiKey: "k", isAdmin: false } })),
}))
vi.mock("@/lib/luxai/agent", () => ({ runLuxaiAgent: m.agent }))
vi.mock("@/lib/luxai/endpoint-policy", async (original) => ({
  ...(await original<typeof import("@/lib/luxai/endpoint-policy")>()),
  prepareModelUrl: vi.fn(async (url: string) => url),
}))

import { POST as chat } from "@/app/api/luxai/chat/route"
import { POST as control } from "@/app/api/luxai/runs/[id]/route"
import { failedChangeNote, guestOutputFailed } from "@/lib/luxai/guest-output"
import { completeProvider } from "@/lib/luxai/providers"
import {
  bindLuxaiDbForTests,
  claimPending,
  createRunIfIdle,
  createSession,
  getChangeForUser,
  getLuxaiSettings,
  insertChange,
  listMessages,
  readRun,
  saveLuxaiSettings,
  setRunStatus,
} from "@/lib/luxai/store"

let db: Database.Database
beforeEach(() => {
  db = new Database(":memory:")
  bindLuxaiDbForTests(db)
  m.agent.mockReset()
})

describe("run status", () => {
  it.each(["pause", "stop"])("a late %s cannot revive a finished run", async (action) => {
    const run = createRunIfIdle(createSession("alice", "c").id, "alice")!
    const request = new NextRequest("http://lux/api", { method: "POST" })
    // The run finishes while the route is still reading the request body.
    request.json = async () => {
      setRunStatus("alice", run, "done")
      return { action }
    }
    const res = await control(request, { params: Promise.resolve({ id: run }) })
    expect(res.status).toBe(409)
    expect(readRun("alice", run)?.status).toBe("done")
  })

  it("records a model failure as failed", async () => {
    saveLuxaiSettings(getLuxaiSettings(), { enabled: true, provider: "openai", egress: "local", baseUrl: "http://10.0.0.1/v1", model: "x" })
    m.agent.mockRejectedValue(new Error("The model server reported an error. overloaded"))
    const res = await chat(new NextRequest("http://lux/api", { method: "POST", body: JSON.stringify({ question: "hello" }) }))
    expect(await res.text()).toContain('"type":"error"')
    const run = readRun("alice", res.headers.get("X-Luxai-Run")!)
    expect(run?.status).toBe("failed")
    expect(run?.error).toContain("overloaded")
  })
})

it("shows an apply cut off by a restart as failed and does not offer it again", () => {
  const session = createSession("alice", "c")
  const change = insertChange({
    sessionId: session.id, username: "alice", rangeId: "lab", kind: "deploy",
    summary: "Deploy", preview: "all", beforeText: "", afterText: "{}", revertable: false,
  })
  claimPending(change.id, "alice")
  bindLuxaiDbForTests(db)
  const after = getChangeForUser("alice", change.id)!
  expect(after.status).toBe("applied")
  expect(guestOutputFailed(after.preview.split("--- output ---\n")[1])).toBe(true)
  expect(claimPending(change.id, "alice")).toBe(false)
  expect(listMessages(session.id).at(-1)?.content).toMatch(/may or may not have taken effect/)
})

it("keeps the partial answer in the chat when the stream fails", async () => {
  saveLuxaiSettings(getLuxaiSettings(), { enabled: true, provider: "openai", egress: "local", baseUrl: "http://10.0.0.1/v1", model: "x" })
  m.agent.mockRejectedValue(Object.assign(new Error("The model stream ended before the answer was complete."), { partial: "Half an answer" }))
  const res = await chat(new NextRequest("http://lux/api", { method: "POST", body: JSON.stringify({ question: "hello" }) }))
  await res.text()
  const saved = listMessages(res.headers.get("x-luxai-session")!).at(-1)!
  expect(saved.content).toContain("Half an answer")
  expect(saved.content).toContain("ended before the answer was complete")
})

describe("stream errors", () => {
  const ask = (provider: "openai" | "anthropic", lines: unknown[], type = "text/event-stream") =>
    completeProvider(
      { provider, baseUrl: "http://10.0.0.1/v1", apiKey: "sk-secret-value", model: "x", messages: [{ role: "user", content: "hi" }], tools: [], timeoutMs: 1000 },
      (async () => new Response(
        lines.map((line) => type.includes("ndjson") ? `${JSON.stringify(line)}\n` : `data: ${JSON.stringify(line)}\n\n`).join(""),
        { headers: { "content-type": type } },
      )) as typeof fetch,
    )
  const text = { type: "content_block_start", index: 0, content_block: { type: "text", text: "Partial" } }

  it("reports an error event after partial text", async () => {
    await expect(ask("anthropic", [text, { type: "error", error: { type: "overloaded_error", message: "Overloaded" } }])).rejects.toThrow(/Overloaded/)
    await expect(ask("openai", [{ choices: [{ delta: { content: "Partial" } }] }, { error: { message: "bad sk-secret-value" } }])).rejects.toThrow(/reported an error(?!.*sk-secret-value)/)
    await expect(ask("openai", [{ message: { content: "Partial" } }, { error: "out of memory" }], "application/x-ndjson")).rejects.toThrow(/out of memory/)
  })

  it("does not return a cut answer or half a tool call", async () => {
    await expect(ask("anthropic", [{ type: "message_start", message: {} }, text])).rejects.toThrow(/ended before/)
    await expect(ask("openai", [{ choices: [{ delta: { tool_calls: [{ index: 0, id: "a", function: { name: "list_ranges", arguments: '{"ra' } }] } }] }])).rejects.toThrow(/ended before/)
    expect((await ask("anthropic", [{ type: "message_start", message: {} }, text, { type: "message_stop" }])).text).toBe("Partial")
  })
  it("says when the model stopped at a token limit", async () => {
    const chunk = { choices: [{ delta: { content: "Partial" } }] }
    const cut = { text: "Partial", truncated: true }
    expect(await ask("openai", [chunk, { choices: [{ delta: {}, finish_reason: "length" }] }])).toMatchObject(cut)
    expect(await ask("anthropic", [text, { type: "message_delta", delta: { stop_reason: "max_tokens" } }])).toMatchObject(cut)
    expect(await ask("openai", [{ message: { content: "Partial" }, done: true, done_reason: "length" }], "application/x-ndjson")).toMatchObject(cut)
    expect((await ask("openai", [chunk, { choices: [{ delta: {}, finish_reason: "stop" }] }])).truncated).toBeUndefined()
  })

  it("fails when text stops without a completion signal, and accepts either signal alone", async () => {
    const chunk = { choices: [{ delta: { content: "Partial" } }] }
    const raw = (body: string) => completeProvider(
      { provider: "openai", baseUrl: "http://10.0.0.1/v1", apiKey: "k", model: "x", messages: [{ role: "user", content: "hi" }], tools: [], timeoutMs: 1000 },
      (async () => new Response(body, { headers: { "content-type": "text/event-stream" } })) as typeof fetch,
    )
    await expect(ask("openai", [chunk])).rejects.toThrow(/ended before/)
    await expect(ask("openai", [])).rejects.toThrow(/ended before/)
    await expect(ask("anthropic", [text])).rejects.toThrow(/ended before/)
    await expect(ask("openai", [{ message: { content: "Partial" }, done: false }], "application/x-ndjson")).rejects.toThrow(/ended before/)
    expect((await ask("openai", [chunk, { choices: [{ delta: {}, finish_reason: "stop" }] }])).text).toBe("Partial")
    expect((await raw(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`)).text).toBe("Partial")
    expect((await raw(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]`)).text).toBe("Partial")
    expect((await ask("anthropic", [text, { type: "message_delta", delta: { stop_reason: "end_turn" } }])).text).toBe("Partial")
  })
})

it("describes an interrupted apply without claiming the command ran", () => {
  expect(failedChangeNote("deploy", "Apply interrupted: LUX restarted before the host answered.")).toMatch(/result is unknown/)
  expect(failedChangeNote("guest_command", "rc=1")).toMatch(/command ran and failed/)
  expect(failedChangeNote("deploy", "HTTP 500 FAILED!")).not.toMatch(/command ran/)
})
