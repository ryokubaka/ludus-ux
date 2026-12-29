import { describe, expect, it } from "vitest"
import { beginGoadRunRequest, isGoadRunRequestId, readGoadRunRequest, stopGoadRunRequest } from "@/lib/goad/goad-run-requests"

describe("GOAD run requests", () => {
  it("tells a run that is starting a stop is wanted", () => {
    const run = beginGoadRunRequest("alice", "run-00000001")!
    expect(stopGoadRunRequest("alice", "run-00000001")).toEqual({ status: "pending" })
    expect(run.stopRequested()).toBe(true)
    run.finish()
    expect(readGoadRunRequest("alice", "run-00000001")).toEqual({ status: "ended" })
  })

  it("names the task only to the login that started it", () => {
    beginGoadRunRequest("alice", "run-00000002")!.created("goad-1")
    expect(readGoadRunRequest("alice", "run-00000002")).toEqual({ status: "task", taskId: "goad-1" })
    expect(readGoadRunRequest("bob", "run-00000002")).toEqual({ status: "unknown" })
    expect(stopGoadRunRequest("bob", "run-00000002")).toEqual({ status: "unknown" })
  })

  it("reports an id it never saw as unknown, and refuses that run if it arrives later", () => {
    expect(stopGoadRunRequest("alice", "run-00000003")).toEqual({ status: "unknown" })
    expect(beginGoadRunRequest("alice", "run-00000003")).toBeNull()
  })

  it("cannot be confused with a task id", () => {
    expect(isGoadRunRequestId("goad-1700000000000-abcd")).toBe(false)
    expect(isGoadRunRequestId("run-x")).toBe(false)
    expect(isGoadRunRequestId("run-0123abcd-ef")).toBe(true)
  })
})
