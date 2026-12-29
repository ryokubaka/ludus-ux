import { describe, expect, it } from "vitest"
import { EXERCISE_EFFECT_CATALOG } from "@/lib/exercise/catalog"
import {
  generateNextRangeId,
  generateRangeIdBatch,
  isHotcloneRangeId,
  isInternalExerciseSystemUser,
  pickDefaultTargetVmId,
  rankExerciseBlueprints,
  rankExerciseHotcloneSources,
  suggestExerciseName,
} from "@/lib/exercise/options-helpers"

describe("exercise autopopulation helpers", () => {
  it("ranks branch-prefixed training-range blueprints at the top as recommended", () => {
    const ranked = rankExerciseBlueprints([
      { id: "ludus-source-bsl/ad-elastic-range", name: "AD + Elastic Security Range" },
      {
        id: "ryokubaka-ludus-source-meow-dev/training-range",
        name: "Cyber Training Exercise Range",
        sourceID: "ryokubaka-ludus-source-meow-dev",
      },
      { id: "ryokubaka-ludus-source-meow/securityonion3-lab", name: "Security Onion 3 Lab" },
    ])
    expect(ranked[0]!.id).toBe("ryokubaka-ludus-source-meow-dev/training-range")
    expect(ranked[0]!.recommended).toBe(true)
    expect(ranked[1]!.recommended).toBe(false)
  })

  it("ranks ready Hot Clone sources with training blueprints first", () => {
    const ranked = rankExerciseHotcloneSources([
      {
        id: "hcs_goad11111111",
        kind: "goad",
        label: "GOAD-Light",
        blueprintId: null,
        goadLab: "GOAD-Light",
        goadExtensions: [],
        vmCount: 5,
        ramMb: 16384,
        published: true,
      },
      {
        id: "hcs_trng22222222",
        kind: "blueprint",
        label: "Cyber Training Exercise Range",
        blueprintId: "ryokubaka-ludus-source-meow/training-range",
        goadLab: null,
        goadExtensions: [],
        vmCount: 9,
        ramMb: 32768,
        published: true,
      },
    ])
    expect(ranked[0]!.id).toBe("hcs_trng22222222")
    expect(ranked[0]!.recommended).toBe(true)
    expect(ranked[1]!.recommended).toBe(false)
  })

  it("generates collision-free Ludus range IDs and batches", () => {
    const used = ["melchior", "EX1", "ex2", "EX4"]
    expect(generateNextRangeId(used, "EX", 1)).toBe("EX3")
    expect(generateRangeIdBatch(3, used, "EX")).toEqual(["EX3", "EX5", "EX6"])
  })

  it("suggests non-colliding exercise names", () => {
    const date = new Date("2026-12-29T12:00:00Z")
    expect(suggestExerciseName([], date)).toBe("Cyber Exercise — Dec 2026")
    expect(suggestExerciseName(["Cyber Exercise — Dec 2026"], date)).toBe(
      "Cyber Exercise #2 — Dec 2026",
    )
  })

  it("identifies hotclone ranges and internal service users", () => {
    expect(isHotcloneRangeId("HCGLHZDQ")).toBe(true)
    expect(isHotcloneRangeId("HCBP7XLK")).toBe(true)
    expect(isHotcloneRangeId("EX1")).toBe(false)
    expect(isInternalExerciseSystemUser("hotclone")).toBe(true)
    expect(isInternalExerciseSystemUser("melchior")).toBe(false)
  })

  it("picks the best matching target VM based on effect targetRoles", () => {
    const targets = [
      { proxmoxId: 101, roleTag: "so", zone: "soc", name: "EX1-so" },
      { proxmoxId: 102, roleTag: "dc", zone: "it", name: "EX1-dc01" },
      { proxmoxId: 103, roleTag: "sim", zone: "ot", name: "EX1-sim" },
    ]
    const otEffect = EXERCISE_EFFECT_CATALOG.find((e) => e.id === "tamper-ot-setpoint") ?? null
    const winEffect = EXERCISE_EFFECT_CATALOG.find((e) => e.id === "disable-blue-service") ?? null
    expect(pickDefaultTargetVmId(otEffect, targets)).toBe(103)
    expect(pickDefaultTargetVmId(winEffect, targets)).toBe(102)
  })
})
