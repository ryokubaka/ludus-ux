import { describe, expect, it } from "vitest"
import { EXERCISE_EFFECT_CATALOG } from "@/lib/exercise/catalog"
import {
  generateNextRangeId,
  generateRangeIdBatch,
  isHotcloneRangeId,
  isInternalExerciseSystemUser,
  pickDefaultTargetVmId,
  rankExerciseBlueprints,
  suggestExerciseName,
} from "@/lib/exercise/options-helpers"

describe("exercise autopopulation helpers", () => {
  it("ranks branch-prefixed training-range blueprints at the top as recommended", () => {
    const ranked = rankExerciseBlueprints([
      { id: "ludus-source-bsl/ad-elastic-range", name: "AD + Elastic Security Range" },
      {
        id: "ryokubaka-ludus-source-meow-cursor-cpt-range-blueprint-ffce/training-range",
        name: "Cyber Training Exercise Range",
        sourceID: "ryokubaka-ludus-source-meow-cursor-cpt-range-blueprint-ffce",
      },
      { id: "ryokubaka-ludus-source-meow/securityonion3-lab", name: "Security Onion 3 Lab" },
    ])
    expect(ranked[0]!.id).toBe(
      "ryokubaka-ludus-source-meow-cursor-cpt-range-blueprint-ffce/training-range",
    )
    expect(ranked[0]!.recommended).toBe(true)
    expect(ranked[1]!.recommended).toBe(false)
  })

  it("generates collision-free Ludus range IDs and batches", () => {
    const used = ["melchior", "CPT1", "cpt2", "CPT4"]
    expect(generateNextRangeId(used, "CPT", 1)).toBe("CPT3")
    expect(generateRangeIdBatch(3, used, "CPT")).toEqual(["CPT3", "CPT5", "CPT6"])
  })

  it("suggests non-colliding exercise names", () => {
    const date = new Date("2026-12-29T12:00:00Z")
    expect(suggestExerciseName([], date)).toBe("CPT Exercise — Dec 2026")
    expect(suggestExerciseName(["CPT Exercise — Dec 2026"], date)).toBe(
      "CPT Exercise #2 — Dec 2026",
    )
  })

  it("identifies hotclone ranges and internal service users", () => {
    expect(isHotcloneRangeId("HCGLHZDQ")).toBe(true)
    expect(isHotcloneRangeId("HCBP7XLK")).toBe(true)
    expect(isHotcloneRangeId("CPT1")).toBe(false)
    expect(isInternalExerciseSystemUser("hotclone")).toBe(true)
    expect(isInternalExerciseSystemUser("melchior")).toBe(false)
  })

  it("picks the best matching target VM based on effect targetRoles", () => {
    const targets = [
      { proxmoxId: 101, roleTag: "so", zone: "soc", name: "CPT1-so" },
      { proxmoxId: 102, roleTag: "dc", zone: "it", name: "CPT1-dc01" },
      { proxmoxId: 103, roleTag: "sim", zone: "ot", name: "CPT1-sim" },
    ]
    const otEffect = EXERCISE_EFFECT_CATALOG.find((e) => e.id === "tamper-ot-setpoint") ?? null
    const winEffect = EXERCISE_EFFECT_CATALOG.find((e) => e.id === "disable-blue-service") ?? null
    expect(pickDefaultTargetVmId(otEffect, targets)).toBe(103)
    expect(pickDefaultTargetVmId(winEffect, targets)).toBe(102)
  })
})
