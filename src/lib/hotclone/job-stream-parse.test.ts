import { describe, expect, it } from "vitest"
import {
  applyStatusToJob,
  applyStepFrame,
  finalizeStepRows,
  initialStepRows,
  isTerminalJobStatus,
  mergeStepRows,
  parseJobStreamFrame,
  stepRowsFromJob,
  stepsForJobKind,
  type HotcloneStepRow,
} from "./job-stream-parse"
import { HOTCLONE_DEPLOY_STEPS, type HotcloneJob } from "@/lib/hotclone/types"

function job(over: Partial<HotcloneJob> = {}): HotcloneJob {
  return {
    id: "hcj_test1234",
    kind: "deploy",
    sourceId: "hcs_test1234",
    status: "running",
    step: null,
    stepIndex: 0,
    stepTotal: HOTCLONE_DEPLOY_STEPS.length,
    error: null,
    errorCode: null,
    username: "alice",
    actorUsername: "alice",
    targetRangeId: "alice-r1",
    goadInstanceId: null,
    cancelRequested: false,
    lineCount: 0,
    createdAt: 1,
    startedAt: 2,
    endedAt: null,
    ...over,
  }
}

describe("parseJobStreamFrame", () => {
  it("parses [STEP]", () => {
    expect(parseJobStreamFrame('[STEP] {"step":"clone","index":5,"total":10,"state":"running"}')).toEqual({
      type: "step",
      step: "clone",
      index: 5,
      total: 10,
      state: "running",
    })
    for (const state of ["done", "skipped", "failed"]) {
      const frame = parseJobStreamFrame(`[STEP] {"step":"verify","index":10,"total":11,"state":"${state}"}`)
      expect(frame).toMatchObject({ type: "step", state })
    }
  })

  it("keeps a malformed [STEP] as a log line", () => {
    expect(parseJobStreamFrame("[STEP] not json")).toEqual({ type: "line", line: "[STEP] not json" })
    expect(parseJobStreamFrame('[STEP] {"step":"clone","index":1,"total":2,"state":"bogus"}').type).toBe("line")
    expect(parseJobStreamFrame('[STEP] {"index":1,"total":2,"state":"done"}').type).toBe("line")
  })

  it("parses [STATUS] with and without error", () => {
    expect(
      parseJobStreamFrame('[STATUS] {"status":"rolling_back","error":"Clone failed.","errorCode":"clone_failed"}'),
    ).toEqual({ type: "status", status: "rolling_back", error: "Clone failed.", errorCode: "clone_failed" })
    expect(parseJobStreamFrame('[STATUS] {"status":"running"}')).toEqual({
      type: "status",
      status: "running",
      error: null,
      errorCode: null,
    })
  })

  it("keeps a [STATUS] with an unknown status as a log line", () => {
    expect(parseJobStreamFrame('[STATUS] {"status":"exploded"}').type).toBe("line")
  })

  it("parses [PING]", () => {
    expect(parseJobStreamFrame("[PING]")).toEqual({ type: "ping" })
    expect(parseJobStreamFrame("  [PING]  ")).toEqual({ type: "ping" })
  })

  it("parses [EXIT] for every terminal status", () => {
    for (const status of ["succeeded", "failed", "rolled_back", "rollback_failed", "cancelled"]) {
      expect(parseJobStreamFrame(`[EXIT] ${status}`)).toEqual({ type: "exit", status })
    }
    expect(parseJobStreamFrame("[EXIT] nonsense").type).toBe("line")
  })

  it("parses [ERROR]", () => {
    expect(parseJobStreamFrame("[ERROR] Not found")).toEqual({ type: "error", message: "Not found" })
  })

  it("drops blank lines, including a stamped blank", () => {
    expect(parseJobStreamFrame("")).toEqual({ type: "blank" })
    expect(parseJobStreamFrame("   ")).toEqual({ type: "blank" })
    expect(parseJobStreamFrame("[12:34:56] ")).toEqual({ type: "blank" })
  })

  it("returns a stamped log line verbatim", () => {
    expect(parseJobStreamFrame("[12:34:56] Cloning 3 VMs")).toEqual({
      type: "line",
      line: "[12:34:56] Cloning 3 VMs",
    })
  })

  it("does not treat a lookalike prefix as control", () => {
    expect(parseJobStreamFrame("[STEPS] 3 left")).toEqual({ type: "line", line: "[STEPS] 3 left" })
    expect(parseJobStreamFrame("[PINGED] host")).toEqual({ type: "line", line: "[PINGED] host" })
  })
})

describe("step rows", () => {
  it("seeds every canonical step as pending", () => {
    const rows = initialStepRows("deploy")
    expect(rows.map((r) => r.step)).toEqual([...HOTCLONE_DEPLOY_STEPS])
    expect(rows.every((r) => r.state === "pending")).toBe(true)
    expect(initialStepRows("source_create")).toHaveLength(stepsForJobKind("source_create").length)
    expect(initialStepRows("source_convert")).toHaveLength(stepsForJobKind("source_convert").length)
    expect(initialStepRows("source_delete")).toHaveLength(stepsForJobKind("source_delete").length)
    expect(initialStepRows(null)).toEqual([])
  })

  it("applies a [STEP] frame in place and appends an unknown step", () => {
    let rows = initialStepRows("deploy")
    rows = applyStepFrame(rows, { type: "step", step: "clone", index: 4, total: 11, state: "running" }, "deploy")
    expect(rows.find((r) => r.step === "clone")?.state).toBe("running")
    expect(rows).toHaveLength(HOTCLONE_DEPLOY_STEPS.length)

    rows = applyStepFrame(rows, { type: "step", step: "extra", index: 20, total: 21, state: "done" }, "deploy")
    expect(rows.at(-1)).toEqual({ step: "extra", index: 20, total: 21, state: "done" })
  })

  it("overlays reported rows onto the canonical list", () => {
    const reported: HotcloneStepRow[] = [
      { step: "clone", index: 4, total: 10, state: "done" },
      { step: "custom", index: 99, total: 10, state: "running" },
    ]
    const merged = mergeStepRows(initialStepRows("deploy"), reported, "deploy")
    expect(merged.find((r) => r.step === "clone")).toEqual(reported[0])
    expect(merged.find((r) => r.step === "create_range")?.state).toBe("pending")
    expect(merged.at(-1)?.step).toBe("custom")
    expect(merged).toHaveLength(HOTCLONE_DEPLOY_STEPS.length + 1)
    const base = initialStepRows("deploy")
    expect(mergeStepRows(base, [], "deploy")).toBe(base)
  })

  it("finalizes on success and failure", () => {
    const rows: HotcloneStepRow[] = [
      { step: "a", index: 0, total: 3, state: "done" },
      { step: "b", index: 1, total: 3, state: "running" },
      { step: "c", index: 2, total: 3, state: "pending" },
    ]
    expect(finalizeStepRows(rows, "succeeded").map((r) => r.state)).toEqual(["done", "done", "skipped"])
    expect(finalizeStepRows(rows, "rolled_back").map((r) => r.state)).toEqual(["done", "failed", "pending"])
    expect(finalizeStepRows(rows, "running")).toBe(rows)
  })

  it("derives rows from a polled job", () => {
    const rows = stepRowsFromJob([], job({ step: "clone" }))
    const states = Object.fromEntries(rows.map((r) => [r.step, r.state]))
    expect(states.create_range).toBe("done")
    expect(states.acquire_source).toBe("done")
    expect(states.clone).toBe("running")
    expect(states.verify).toBe("pending")

    const done = stepRowsFromJob([], job({ step: "verify", status: "succeeded" }))
    expect(done.every((r) => r.state === "done" || r.state === "skipped")).toBe(true)
  })
})

describe("job status helpers", () => {
  it("knows terminal statuses", () => {
    expect(isTerminalJobStatus("succeeded")).toBe(true)
    expect(isTerminalJobStatus("rolling_back")).toBe(false)
    expect(isTerminalJobStatus(null)).toBe(false)
  })

  it("merges status and exit frames into a job", () => {
    const j = job()
    const rolled = applyStatusToJob(j, {
      type: "status",
      status: "rolling_back",
      error: "boom",
      errorCode: "clone_failed",
    })
    expect(rolled).toMatchObject({ status: "rolling_back", error: "boom", errorCode: "clone_failed" })
    expect(applyStatusToJob(rolled, { type: "exit", status: "rolled_back" })).toMatchObject({
      status: "rolled_back",
      error: "boom",
    })
    expect(applyStatusToJob(null, { type: "exit", status: "failed" })).toBeNull()
  })
})
