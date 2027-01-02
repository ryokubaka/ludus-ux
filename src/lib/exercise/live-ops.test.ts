import { describe, expect, it } from "vitest"
import { runOfShow, teamBoard } from "@/lib/exercise/live-ops"
import { proposalHistory, sameSeat } from "@/lib/exercise/proposal-history"
import { summarizeEmulation } from "@/lib/exercise/emulation"
import { rankExerciseBlueprints } from "@/lib/exercise/options-helpers"
import type { ExerciseInject, SlotScoreSummary } from "@/lib/exercise/types"

const inject = (patch: Partial<ExerciseInject>): ExerciseInject => ({
  id: "i",
  exerciseId: "x",
  slotId: null,
  title: "t",
  body: "",
  audience: "blue",
  offsetMinutes: null,
  status: "scheduled",
  deliveredAt: null,
  deliveredBy: null,
  acknowledgedBy: null,
  acknowledgedAt: null,
  createdBy: "a",
  createdAt: 1,
  ...patch,
})

describe("runOfShow", () => {
  const plan = [
    inject({ id: "later", offsetMinutes: 90 }),
    inject({ id: "due", offsetMinutes: 10 }),
    inject({ id: "sent-old", status: "delivered", deliveredAt: 100 }),
    inject({ id: "sent-new", status: "delivered", deliveredAt: 200 }),
    inject({ id: "cancelled", status: "cancelled", offsetMinutes: 5 }),
    inject({ id: "draft-no-time" }),
  ]

  it("puts late first, then upcoming, then sent with the newest on top", () => {
    const rows = runOfShow(plan, 30 * 60_000, "running")
    expect(rows.map((r) => [r.inject.id, r.state, r.minutes])).toEqual([
      ["due", "overdue", 20],
      ["later", "upcoming", 60],
      ["sent-new", "sent", null],
      ["sent-old", "sent", null],
    ])
  })

  it("calls nothing late before the clock starts", () => {
    expect(runOfShow([inject({ offsetMinutes: 0 })], 0, "draft")[0].state).toBe("upcoming")
  })
})

describe("teamBoard", () => {
  const score = (slotId: string, since: number | null) =>
    ({ slotId, slotName: slotId, oldestPendingNotificationAt: since }) as SlotScoreSummary

  it("lists the team that has been silent longest first and counts its open attacks", () => {
    const rows = teamBoard(
      [score("a", null), score("b", 900), score("c", 400)],
      [
        { slotId: "c", status: "pending" },
        { slotId: "c", status: "approved" },
        { slotId: "c", status: "sent" },
      ],
      1_000,
    )
    expect(rows.map((r) => [r.score.slotId, r.unreadForMs])).toEqual([["c", 600], ["b", 100], ["a", null]])
    expect(rows[0]).toMatchObject({ proposalsWaiting: 1, readyToRun: 1 })
  })
})

describe("proposalHistory", () => {
  const fx = (catalogId: string, note: string, chosenAt: number) => ({
    catalogId,
    label: catalogId,
    mitreTactic: null,
    mitreTechnique: null,
    params: note ? { objectiveNote: note } : null,
    chosenAt,
    targetName: null,
    exerciseName: "x",
  })

  it("keeps the newest of each distinct proposal and leaves Caldera picks out", () => {
    const out = proposalHistory([
      fx("manual:a", "n", 1),
      fx("manual:a", "n", 3),
      fx("manual:a", "other", 2),
      fx("caldera:ability:1", "", 4),
    ])
    expect(out.map((t) => [t.catalogId, t.objectiveNote, t.usedAt])).toEqual([
      ["manual:a", "n", 3],
      ["manual:a", "other", 2],
    ])
  })

  it("matches the same VM across team ranges", () => {
    expect(sameSeat("IW1-dc01", "EX2-DC01")).toBe(true)
    expect(sameSeat("IW1-ws01", "IW1-ws02")).toBe(false)
  })
})

describe("summarizeEmulation", () => {
  it("counts cover traffic without naming VMs", () => {
    const summary = summarizeEmulation({
      slotId: "s",
      slotName: "s",
      rangeId: "R",
      testingEnabled: true,
      fakeInternet: {
        vmProxmoxId: 1,
        vmName: "R-inet",
        ip: "10.0.0.1",
        reachable: true,
        serviceActive: true,
        siteCount: 360,
        customSiteCount: 2,
        caReady: true,
      },
      workstations: [{ ghostsRunning: true }, { ghostsRunning: false }] as never,
      directory: null,
      checkedAt: 1,
    })
    expect(summary).toEqual({
      fakeInternet: { running: true, siteCount: 360, customSiteCount: 2 },
      workstations: 2,
      activeUsers: 1,
    })
    expect(JSON.stringify(summary)).not.toContain("R-inet")
  })
})

describe("rankExerciseBlueprints", () => {
  it("names the source when two blueprints share a name", () => {
    const names = rankExerciseBlueprints([
      { id: "one/training-range", name: "Range", sourceID: "one" },
      { id: "two/training-range", name: "Range", sourceID: "two" },
      { id: "one/lab", name: "Lab", sourceID: "one" },
    ]).map((bp) => bp.name)
    expect(names).toEqual(["Range · one", "Range · two", "Lab"])
  })
})
