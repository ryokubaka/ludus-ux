import { renderToStaticMarkup } from "react-dom/server"
import { describe, expect, it } from "vitest"
import { FlowBanner } from "@/components/exercise/flow-controls"
import { checkChanges, ScoreChart } from "@/components/exercise/score-chart"
import { waveRows } from "@/components/exercise/wave-board"
import type { ExerciseCatalogItem, ExerciseCheckRun, ExerciseEffect, ExerciseRecord, ExerciseSlot, SlotScoreSummary } from "@/lib/exercise/types"

const fx = (id: string, over: Partial<ExerciseEffect>) => ({ id, slotId: "a", catalogId: "one", label: id, status: "pending", chosenAt: 1, ...over }) as ExerciseEffect

describe("flow panels", () => {
  it("builds matrix rows in planned order and prefers live effects", () => {
    const catalog = [{ id: "one", label: "One", offsetMinutes: 20 }, { id: "two", label: "Two", offsetMinutes: 5 }] as ExerciseCatalogItem[]
    const rows = waveRows({ catalog }, [fx("x", { status: "sent" }), fx("y", { status: "rejected", chosenAt: 2 }), fx("z", { catalogId: "manual:q", waveId: "w" }), fx("solo", { catalogId: "manual:q" })])
    expect(rows.map((r) => r.key)).toEqual(["two", "one", "w"])
    expect(rows[1]!.cells.get("a")!.id).toBe("x")
  })

  it("keeps only changes in check results", () => {
    const run = (id: string, effectId: string, status: string) => ({ id, effectId, status }) as ExerciseCheckRun
    const runs = [run("5", "a", "blocked"), run("4", "a", "blocked"), run("3", "b", "blocked"), run("2", "a", "in_effect"), run("1", "a", "in_effect")]
    expect(checkChanges(runs).map((r) => r.id)).toEqual(["4", "3", "1"])
  })

  it("renders the chart and the banner", () => {
    const team = { slotId: "a", slotName: "Alpha", currentScore: 80, startingScore: 100, scoringModel: "objectives", timeline: [{ timestamp: 1000, score: 80, event: "Recovered" }] } as SlotScoreSummary
    expect(renderToStaticMarkup(<ScoreChart teams={[team]} all={[team]} />)).toContain("Alpha 80%")
    const html = renderToStaticMarkup(<FlowBanner exercise={{ status: "paused", pauseReason: "Lunch" } as ExerciseRecord} slots={[{ name: "Alpha", heldAt: 1, holdReason: "Fix" } as ExerciseSlot]} cell="blue" />)
    expect(html).toContain("The exercise is paused. Lunch.")
    expect(html).toContain("Your team is on hold. Fix")
  })
})
