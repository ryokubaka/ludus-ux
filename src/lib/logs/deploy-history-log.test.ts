import { beforeEach, describe, expect, it, vi } from "vitest"

const m = vi.hoisted(() => ({ byId: vi.fn(), goadLines: vi.fn() }))
vi.mock("@/lib/ui/api", () => ({
  ludusApi: { getRangeLogHistoryById: m.byId },
  getImpersonationHeaders: () => ({}),
}))
vi.mock("@/lib/goad/goad-task-lines", () => ({ fetchGoadTaskLogLines: m.goadLines }))
vi.mock("@/lib/logs/deploy-log-clock", () => ({
  stampHistoryWithRecordedClock: async (_range: string, lines: string[]) => lines,
}))

import { loadDeployHistoryLines, resolveDeployHistoryRow } from "@/lib/logs/deploy-history-log"

describe("deploy history log", () => {
  beforeEach(() => vi.clearAllMocks())

  it("falls back to the clicked deploy when nothing correlates", () => {
    expect(resolveDeployHistoryRow("d1", [], [])).toEqual({ deployIds: ["d1"], goadTaskId: null })
  })

  it("joins a batch and its GOAD task, dropping blank Ansible lines", async () => {
    m.byId.mockImplementation(async (id: string) => ({ data: { result: `TASK ${id}\n\nok`, start: "", end: "" } }))
    m.goadLines.mockResolvedValue(["goad"])
    const { lines, error } = await loadDeployHistoryLines({ rangeId: "R", deployIds: ["a", "b"], goadTaskId: "t" })
    expect(error).toBeNull()
    expect(lines).toEqual([
      "--- Ludus range deploy a ---", "TASK a", "ok",
      "--- Ludus range deploy b ---", "TASK b", "ok",
      "", "--- GOAD ---", "goad",
    ])
  })

  it("reports a failed single deploy but still shows the GOAD log", async () => {
    m.byId.mockResolvedValue({ error: "not found" })
    m.goadLines.mockResolvedValue(["goad"])
    expect(await loadDeployHistoryLines({ rangeId: "R", deployIds: ["a"], goadTaskId: "t" })).toEqual({
      lines: ["--- GOAD ---", "goad"],
      error: "not found",
    })
  })
})
