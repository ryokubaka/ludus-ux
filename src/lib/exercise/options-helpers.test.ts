import { describe, expect, it } from "vitest"
import { EXERCISE_EFFECT_CATALOG } from "@/lib/exercise/catalog"
import {
  AUTO_TARGET_VM,
  controlZoneSetupState,
  detectControlZoneRanges,
  generateNextRangeId,
  generateRangeIdBatch,
  isExerciseControlZoneReady,
  isHotcloneRangeId,
  isInternalExerciseSystemUser,
  pickDefaultTargetVmId,
  rankExerciseBlueprints,
  rankExerciseHotcloneSources,
  resolveTargetVmSelection,
  suggestExerciseName,
  type ExerciseExistingRangeVmOption,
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

const CALDERA_VM: ExerciseExistingRangeVmOption = {
  proxmoxId: 125,
  name: "CTRL-caldera",
  ip: "10.1.99.10",
  cell: "control",
  zone: "control",
  roleTag: "caldera",
}

function zone(rangeId: string, rangeState: string, vms: ExerciseExistingRangeVmOption[] = [CALDERA_VM]) {
  return { rangeId, name: rangeId, rangeNumber: 1, rangeState, vms }
}

describe("Control Zone readiness", () => {
  it.each(["ERROR", "NEVER DEPLOYED", "DEPLOYING", "WAITING", "ABORTED", "DESTROYING", "UNKNOWN", ""])(
    "lists a %s zone with its state but does not recommend it",
    (state) => {
      const { detectedRanges, recommendedRangeId } = detectControlZoneRanges([zone("CTRL1", state)], [])
      expect(detectedRanges).toEqual([
        {
          rangeId: "CTRL1",
          name: "CTRL1",
          rangeNumber: 1,
          rangeState: state,
          calderaVmProxmoxId: 125,
          calderaUrl: "http://10.1.99.10:8888",
          ready: false,
        },
      ])
      expect(recommendedRangeId).toBeNull()
    },
  )

  it("does not treat a deployed zone without a Caldera VM as ready", () => {
    const { detectedRanges, recommendedRangeId } = detectControlZoneRanges([zone("CTRL1", "SUCCESS", [])], [])
    expect(detectedRanges).toMatchObject([{ rangeId: "CTRL1", ready: false }])
    expect(recommendedRangeId).toBeNull()
  })

  it.each(["SUCCESS", "TESTING"])("recommends a %s zone that has a Caldera VM, ahead of an unready one", (state) => {
    const { detectedRanges, recommendedRangeId } = detectControlZoneRanges(
      [zone("CTRL1", "ERROR"), zone("CTRL2", state, [{ ...CALDERA_VM, ip: null }])],
      [],
    )
    expect(detectedRanges.map((r) => [r.rangeId, r.ready])).toEqual([
      ["CTRL2", true],
      ["CTRL1", false],
    ])
    expect(recommendedRangeId).toBe("CTRL2")
  })

  it("detects linked zones case-insensitively and ignores blue ranges that host their own Caldera", () => {
    const blue: ExerciseExistingRangeVmOption = { ...CALDERA_VM, proxmoxId: 9, name: "ws01", cell: "blue", roleTag: null }
    const { detectedRanges } = detectControlZoneRanges(
      [zone("SHARED", "SUCCESS", []), zone("EX1", "SUCCESS", [blue, CALDERA_VM])],
      ["shared"],
    )
    expect(detectedRanges.map((r) => r.rangeId)).toEqual(["SHARED"])
  })

  it("completes the exercise step only for a saved Caldera URL or a ready attached zone", () => {
    const { detectedRanges } = detectControlZoneRanges([zone("CTRL1", "DEPLOYING"), zone("CTRL2", "SUCCESS")], [])
    const ready = (controlRangeId: string | null, controlCalderaUrl: string | null = null) =>
      isExerciseControlZoneReady({ controlRangeId, controlCalderaUrl }, detectedRanges)
    expect(ready("CTRL1")).toBe(false)
    expect(ready("ctrl2")).toBe(true)
    expect(ready("GONE")).toBe(false)
    expect(ready(null)).toBe(false)
    expect(ready(null, "http://10.1.99.10:8888")).toBe(true)
    expect(isExerciseControlZoneReady({ controlRangeId: "CTRL2", controlCalderaUrl: null }, undefined)).toBe(false)
  })

  it("reports the wizard state of the selected zone, not of another ready one", () => {
    const { detectedRanges } = detectControlZoneRanges(
      [zone("CTRL1", "SUCCESS"), zone("CTRL2", "DEPLOYING"), zone("CTRL3", "ERROR"), zone("CTRL4", "NEVER DEPLOYED", [])],
      [],
    )
    const state = (selectedRangeId: string, startedRangeId: string | null = null, deployRequestPending = false) =>
      controlZoneSetupState({ detectedRanges, selectedRangeId, startedRangeId, deployRequestPending })
    expect(state("CTRL1")).toBe("ready")
    expect(state("")).toBe("ready")
    expect(state("CTRL2")).toBe("deploying")
    expect(state("CTRL3", "CTRL3")).toBe("required")
    expect(state("CTRL4")).toBe("required")
    expect(state("CTRL4", "CTRL4")).toBe("deploying")
    expect(state("CTRL9", "CTRL9")).toBe("deploying")
    expect(state("", null, true)).toBe("deploying")
    expect(
      controlZoneSetupState({ detectedRanges: [], selectedRangeId: "", startedRangeId: null, deployRequestPending: false }),
    ).toBe("required")
  })
})

describe("manual objective target selection", () => {
  const targets = [
    { proxmoxId: 101, roleTag: "dc", zone: "it", name: "dc01" },
    { proxmoxId: 102, roleTag: "workstation", zone: "it", name: "ws01" },
  ]

  it("suggests a target until one is chosen and keeps an explicit slot-wide choice", () => {
    expect(resolveTargetVmSelection(AUTO_TARGET_VM, null, targets)).toBe("101")
    expect(resolveTargetVmSelection("102", null, targets)).toBe("102")
    expect(resolveTargetVmSelection("", null, targets)).toBe("")
  })

  it("replaces a VM from another slot with a suggestion", () => {
    expect(resolveTargetVmSelection("999", null, targets)).toBe("101")
    expect(resolveTargetVmSelection("999", null, [])).toBe("")
  })
})
