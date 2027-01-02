import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "fs"
import os from "os"
import path from "path"
import yaml from "js-yaml"
import { afterAll, afterEach, describe, expect, it, vi } from "vitest"
import { resetDbForTests } from "@/lib/core/db"
import { fillCalderaFacts } from "@/lib/exercise/caldera-client"
import { buildGuestAgentCheckCommand } from "@/lib/exercise/checks"
import { allowedEffectTargets, findVmForHost, suggestEffectTarget } from "@/lib/exercise/effect-targets"
import { FIXTURE_BLUEPRINTS, fixtureManifest } from "@/lib/exercise/fixtures/manifests"
import { createExerciseScenarioVersion } from "@/lib/exercise/gateway-store"
import { computeSlotScore, runExerciseCheckSweep } from "@/lib/exercise/grading-engine"
import { parseExerciseManifest } from "@/lib/exercise/platform/manifest"
import { storeManifest } from "@/lib/exercise/platform/manifest-cache"
import { markerEffects } from "@/lib/exercise/platform/manifest-extras"
import { EXERCISE_ROE_RULES } from "@/lib/exercise/roe"
import { parseScenarioYaml, type ParsedScenarioDocument } from "@/lib/exercise/scenario"
import { scenarioDraftIssues, scenarioDraftToYaml, yamlToScenarioDraft } from "@/lib/exercise/scenario-builder"
import { applyScenarioVariants, pickVariants } from "@/lib/exercise/scenario-variants"
import { recoveryCredit, roePenalty } from "@/lib/exercise/scoring-model"
import {
  approveAndSendExerciseEffect,
  chooseExerciseEffect,
  createExerciseRecord,
  createExerciseSlot,
  getCatalogForExercise,
  getExerciseGradeForEffect,
  listExerciseInjects,
  updateExerciseLifecycle,
  updateExerciseSettings,
  upsertExerciseVm,
} from "@/lib/exercise/store"
import { checkSubject } from "@/lib/exercise/superseded-checks"
import { fillTeamText } from "@/lib/exercise/team-text"
import type { ExerciseCatalogItem, ExerciseCheckSpec, ExerciseEffect, ExerciseGrade } from "@/lib/exercise/types"

const DIR = path.join(process.cwd(), "docs", "exercise-playbook")
const read = (f: string) => readFileSync(path.join(DIR, f), "utf8")
const MIN = 60_000

const PLAYBOOKS: Record<string, { days: number; maxGap: number }> = {
  "iron-water-5day-scenario.yml": { days: 5, maxGap: 90 },
  "iron-water-1day-scenario.yml": { days: 1, maxGap: 75 },
  "lite-marker-scenario.yml": { days: 1, maxGap: 30 },
}

type RawItem = { day?: number; at?: unknown; offset_minutes?: unknown; delivery?: string; weight?: number }
type RawManifest = { vms: Array<{ name: string; capabilities?: string[] }>; process_sim?: { vm: string; registers: Array<{ address: number; initial: number; writable: boolean }> } }

const subjectOf = (c: ExerciseCheckSpec) => c.filePath ?? c.taskName ?? c.username ?? c.serviceName ?? ""

/** Every choice of every variant, one index at a time. */
function allChoices(doc: ParsedScenarioDocument): ParsedScenarioDocument[] {
  const variants = doc.variants ?? {}
  const most = Math.max(1, ...Object.values(variants).map((v) => v.length))
  return Array.from({ length: most }, (_, i) =>
    applyScenarioVariants({ ...doc, variants: Object.fromEntries(Object.entries(variants).map(([k, v]) => [k, [v[i % v.length]!]])) }),
  )
}

it("ships the expected scenarios as .yml", () => {
  const files = readdirSync(DIR).filter((f) => /\.ya?ml$/i.test(f))
  expect(files.sort()).toEqual(Object.keys(PLAYBOOKS).sort())
})

describe.each(Object.entries(PLAYBOOKS))("%s", (file, plan) => {
  const text = read(file)
  const raw = yaml.load(text, { schema: yaml.JSON_SCHEMA }) as { effects: RawItem[]; injects: RawItem[] }
  const doc = parseScenarioYaml(text)
  const day = doc.dayMinutes!
  const bp = doc.blueprint.split("/").pop()!
  const manifest = parseExerciseManifest(fixtureManifest(bp))
  const rawManifest = yaml.load(fixtureManifest(bp)) as RawManifest
  const vms = manifest.vms
    .filter((v) => v.cell === "blue")
    .map((v, i) => ({ ...v, proxmoxId: 100 + i, short: v.name, name: `EX1-${v.name}`, roleTag: v.role, ip: `10.7.${v.vlan}.${v.ipLastOctet}` }))
  const targetOf = (fx: ExerciseCatalogItem) => findVmForHost(vms, fx.targetHost)!
  const scoring = doc.scoring.objectives

  it("keeps every planned time inside its day", () => {
    expect(day).toBeGreaterThan(0)
    for (const item of [...raw.effects, ...raw.injects]) {
      expect(item.offset_minutes).toBeUndefined()
      if (item.day == null && item.at == null) continue
      expect(item.at).toMatch(/^\d{2}:\d{2}$/)
      expect(item.day).toBeGreaterThanOrEqual(1)
      expect(item.day).toBeLessThanOrEqual(plan.days)
      const [h, m] = String(item.at).split(":").map(Number)
      // The end of one day is shown as the start of the next.
      expect(h! * 60 + m!).toBeLessThan(day)
    }
    const endex = doc.injects.find((i) => i.title.startsWith("ENDEX"))!.offsetMinutes!
    expect(Math.floor(endex / day) + 1).toBe(plan.days)
    for (const i of doc.injects) if (i.offsetMinutes != null) expect(i.offsetMinutes).toBeLessThanOrEqual(endex)
    for (const fx of doc.effects) {
      expect(fx.offsetMinutes, fx.id).toBeDefined()
      const dayEnd = Math.min(endex, (Math.floor(fx.offsetMinutes! / day) + 1) * day)
      expect(dayEnd - fx.offsetMinutes!, `${fx.id} leaves too little time`).toBeGreaterThanOrEqual(scoring.fullCreditMinutes)
    }
  })

  it("has no long idle stretch", () => {
    for (let d = 0; d < plan.days; d++) {
      const times = [...doc.effects, ...doc.injects]
        .flatMap((x) => (x.offsetMinutes != null && Math.floor(x.offsetMinutes / day) === d ? [x.offsetMinutes - d * day] : []))
        .sort((a, b) => a - b)
      expect(times[0]).toBe(0)
      times.slice(1).forEach((t, i) => expect(t - times[i]!, `gap after minute ${times[i]} of day ${d + 1}`).toBeLessThanOrEqual(plan.maxGap))
      expect(doc.effects.filter((fx) => Math.floor(fx.offsetMinutes! / day) === d).length).toBeGreaterThanOrEqual(5)
    }
  })

  it("scores objectives sensibly", () => {
    expect(doc.scoring.model).toBe("objectives")
    expect(scoring.recoveryCredit).toBeGreaterThanOrEqual(0.7)
    expect(scoring.decayMinutes).toBeGreaterThan(scoring.fullCreditMinutes)
    expect(scoring.decayMinutes).toBeLessThanOrEqual(day)
    expect(scoring.lateCredit).toBeGreaterThan(0)
    expect(scoring.lateCredit).toBeLessThan(1)
    expect(doc.scoring.rubricWeight).toBeGreaterThan(0)
    expect(doc.scoring.rubricWeight).toBeLessThanOrEqual(0.5)
    expect(doc.scoring.rubric.reduce((n, c) => n + c.max, 0)).toBe(100)
    for (const c of doc.scoring.rubric) expect(c.description).toBeTruthy()
    for (const r of EXERCISE_ROE_RULES) expect(roePenalty(doc.scoring, r.id), r.id).toBeLessThanOrEqual(10)

    const total = doc.effects.reduce((n, fx) => n + fx.weight!, 0)
    for (const fx of doc.effects) {
      expect(fx.weight, fx.id).toBeGreaterThan(0)
      expect(fx.weight! / total, fx.id).toBeLessThanOrEqual(0.25)
      expect(fx.check, `${fx.id} needs a check`).toBeDefined()
    }

    const score = (recoverAfter: number | null, count = doc.effects.length, extra: ExerciseEffect[] = []) => {
      const effects = doc.effects.slice(0, count).map((fx) => ({ id: fx.id, catalogId: fx.id, label: fx.label, slotId: "s", status: "sent", sentAt: 0, chosenAt: 0, pointsPenalty: 10, pointsRecovery: 5 }) as ExerciseEffect)
      const grades = effects.map((fx) => ({ effectId: fx.id, status: recoverAfter == null ? "in_effect" : "blocked", firstInEffectAt: 0, blockedAt: recoverAfter == null ? null : recoverAfter * MIN, recordedAt: 0 }) as ExerciseGrade)
      return computeSlotScore({ startingScore: 100 }, { id: "s", name: "S", rangeId: "R" }, [...effects, ...extra], grades, [], [], [], { now: 600 * MIN, scoring: doc.scoring, catalog: doc.effects }).currentScore
    }
    const prompt = score(scoring.fullCreditMinutes)
    expect(prompt).toBeCloseTo(scoring.recoveryCredit * 100, 0)
    expect(score(null)).toBe(0)
    expect(score(scoring.decayMinutes * 2)).toBeCloseTo(recoveryCredit(scoring, Infinity) * 100, 0)
    expect(score((scoring.fullCreditMinutes + scoring.decayMinutes) / 2)).toBeLessThan(prompt)
    expect(score(scoring.fullCreditMinutes, 3)).toBe(prompt)
    const adhoc = { id: "x", catalogId: "caldera:x", label: "x", slotId: "s", status: "sent", sentAt: 0, chosenAt: 0, pointsPenalty: 10, pointsRecovery: 5 } as ExerciseEffect
    expect(score(scoring.fullCreditMinutes, doc.effects.length, [adhoc])).toBe(prompt)
  })

  it("targets hosts the blueprint has", () => {
    expect(FIXTURE_BLUEPRINTS).toContain(bp)
    for (const fx of doc.effects) {
      const vm = targetOf(fx)
      expect(vm, `${fx.id} -> ${fx.targetHost}`).toBeTruthy()
      expect(vm.targetable, fx.id).toBe(true)
      expect(allowedEffectTargets(fx, vms)).toEqual([vm])
      expect(suggestEffectTarget(fx, vms)).toBe(vm)
      expect(fx.targetRoles).toContain(vm.role)
      const caps = rawManifest.vms.find((v) => v.name === vm.short)!.capabilities ?? []
      if (fx.check!.serviceName === "Sysmon64") expect(caps, fx.id).toContain("sysmon")
      if (fx.check!.serviceName === "exercise-marker") expect(vm.calderaAgent, fx.id).toBe(true)
      if (fx.check!.kind === "windows_adcs_esc1") {
        expect(caps).toContain("adcs")
        expect(fx.check!.objective).toBe("hardening")
      }
      if (fx.check!.kind === "modbus_register_changed") {
        expect(fx.check!.modbusHost).toBe(rawManifest.process_sim!.vm)
        expect(rawManifest.process_sim!.registers.find((r) => r.address === fx.check!.modbusRegister)).toMatchObject({ writable: true, initial: fx.check!.expectedBaselineValue })
      }
    }
    for (const i of doc.injects) {
      const filled = fillTeamText(`${i.title} ${i.body}`, { name: "T", rangeId: "EX1", rangeNumber: 7 }, vms)
      expect(filled, i.id).not.toMatch(/\{\{|10\.X\./)
    }
  })

  it("automates only with known markers and explains manual effects", () => {
    for (const chosen of allChoices(doc)) {
      for (const fx of chosen.effects) {
        expect(() => buildGuestAgentCheckCommand(fx.check!), fx.id).not.toThrow()
        expect(fx.summary, fx.id).toMatch(/Delivery: .+\nEvidence: .+\nExpected response: .+/)
        expect(JSON.stringify(fx)).not.toContain("[[")
        if (fx.check!.username && fx.check!.os === "windows") expect(fx.check!.username.length).toBeLessThanOrEqual(20)
        expect(fx.calderaAdversaryId).toBeUndefined()
        if (fx.delivery === "manual") {
          expect(fx.calderaAbilityId).toBeUndefined()
          for (const [, art] of fx.summary.matchAll(/artifacts\/([\w.-]+)/g)) expect(existsSync(path.join(DIR, "artifacts", art!)), art).toBe(true)
          continue
        }
        expect(fx.delivery, fx.id).toBe("caldera")
        const marker = manifest.markers.find((m) => m.abilityId === fx.calderaAbilityId)
        expect(marker, `${fx.id} uses an unknown ability`).toBeDefined()
        const runner = findVmForHost(vms, fx.calderaHost ?? fx.targetHost)!
        expect(runner.calderaAgent, fx.id).toBe(true)
        expect(fx.calderaHost ?? null).toBe(marker!.runFrom)
        const expected = { ...marker!.checks.find((c) => c.os === runner.os)! }
        if (marker!.nameFact) {
          const name = fx.calderaFacts![marker!.nameFact]!
          expect(Object.keys(fx.calderaFacts!)).toEqual([marker!.nameFact])
          expect(name).toMatch(/^[A-Za-z0-9_-]{1,40}$/)
          for (const k of ["filePath", "taskName"] as const) if (expected[k]) expected[k] = expected[k]!.replace(marker!.defaultName!, name)
        } else expect(fx.calderaFacts).toBeUndefined()
        expect(fx.check, fx.id).toEqual(expected)
        for (const [k, v] of Object.entries(fx.defaultParams ?? {})) expect(String((fx.check as unknown as Record<string, unknown>)[k])).toBe(v)
      }
    }
  })

  it("gives each effect its own artifact", () => {
    const names = Object.values(doc.variants ?? {}).flat().map((n) => n.toLowerCase())
    expect(new Set(names).size).toBe(names.length)
    for (const list of Object.values(doc.variants ?? {})) expect(list.length).toBeGreaterThanOrEqual(3)
    expect(new Set(doc.effects.map((fx) => fx.label)).size).toBe(doc.effects.length)
    const seen = new Map<string, number>()
    for (const fx of applyScenarioVariants(doc).effects) {
      const key = checkSubject(fx.check!, targetOf(fx).proxmoxId)
      const before = seen.get(key)
      // Only the single setpoint register is shared, and never within one day.
      if (before != null) {
        expect(fx.check!.kind, `${fx.id} reuses ${subjectOf(fx.check!)}`).toBe("modbus_register_changed")
        expect(Math.floor(fx.offsetMinutes! / day)).toBeGreaterThan(Math.floor(before / day))
      }
      seen.set(key, fx.offsetMinutes!)
    }
  })

  it("survives the scenario builder and is covered by the guide", () => {
    const draft = yamlToScenarioDraft(text)
    if (!draft.ok) throw new Error(draft.error)
    expect(scenarioDraftIssues(draft.draft)).toEqual([])
    const again = parseScenarioYaml(scenarioDraftToYaml(draft.draft))
    expect(again.variants).toEqual(doc.variants)
    expect(again.scoring).toEqual(doc.scoring)
    expect(again.injects).toEqual(doc.injects)
    again.effects.forEach((fx, i) => {
      const { defaultParams, ...was } = doc.effects[i]!
      if (defaultParams) expect(fx.defaultParams).toMatchObject(defaultParams)
      expect(fx).toMatchObject(was)
    })
    const guide = read("msel-and-grading.md")
    for (const fx of doc.effects) expect(guide).toContain(`\`${fx.id}\``)
    for (const i of doc.injects) expect(guide).toContain(i.title)
  })
})

it("keeps answers out of the blue brief", () => {
  const brief = read("blue-team-inbrief.md").toLowerCase()
  const doc = parseScenarioYaml(read("iron-water-5day-scenario.yml"))
  for (const name of Object.values(doc.variants!).flat()) {
    if (name.length > 6 && /[_0-9]|[a-z]{9,}/.test(name)) expect(brief).not.toContain(name.toLowerCase())
  }
  for (const word of ["hydrospider", "esc1", "cron.d", "exercise-marker", "sysmon64"]) expect(brief).not.toContain(word)
  expect(brief).toContain("caldera-sandcat")
  expect(brief).toContain("calderasandcatagent")
})

it("ships only inert artifacts", () => {
  const files = readdirSync(path.join(DIR, "artifacts"))
  expect(files.length).toBeGreaterThan(0)
  for (const f of files) {
    expect(f).toMatch(/\.txt$/)
    expect(read(`artifacts/${f}`)).toMatch(/^Exercise marker\./)
  }
})

describe("per-run names and repeated checks", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "lux-playbook-"))
  process.env.DATA_DIR = dir
  afterEach(() => vi.useRealTimers())
  afterAll(() => {
    resetDbForTests()
    rmSync(dir, { recursive: true, force: true })
  })
  const save = (yamlContent: string) => createExerciseScenarioVersion({ yamlContent, createdBy: "admin", status: "approved" }).id

  it("picks stable names per exercise for effects and notifications", () => {
    const text = `name: V
variants: { a: [one, two, three, four, five, six] }
effects:
  - { id: fx, label: "File [[a]]", caldera: { ability_id: ab, facts: { exercise.marker: "[[a]]" } }, check: { kind: linux_file_exists, file_path: "/tmp/[[a]].txt" } }
injects:
  - { title: "Seen [[a]]", body: "{{ team }} look for [[a]]" }`
    const id = save(text)
    const picks = new Set<string>()
    for (let i = 0; i < 12; i++) {
      const ex = createExerciseRecord({ name: `E${i}`, scenarioId: id, createdBy: "admin" }).id
      const fx = getCatalogForExercise(ex)[0]!
      const name = fx.calderaFacts!["exercise.marker"]!
      picks.add(name)
      expect(fx.check!.filePath).toBe(`/tmp/${name}.txt`)
      expect(listExerciseInjects(ex)[0]).toMatchObject({ title: `Seen ${name}`, body: `{{ team }} look for ${name}` })
      expect(getCatalogForExercise(ex)[0]).toEqual(fx)
      const other = createExerciseRecord({ name: `F${i}`, createdBy: "admin" }).id
      updateExerciseSettings(other, { scenarioId: id })
      expect(listExerciseInjects(other)[0]!.title).toBe(`Seen ${pickVariants(parseScenarioYaml(text).variants!, other).a}`)
    }
    expect(picks.size).toBeGreaterThan(1)
  })

  it("refuses unsafe or unknown names", () => {
    expect(() => parseScenarioYaml("name: V\nvariants: { a: ['x; rm'] }")).toThrow(/variants.a/)
    expect(() => parseScenarioYaml("name: V\nvariants: { a: [] }")).toThrow(/at least one/)
    expect(() => parseScenarioYaml("name: V\nvariants: { a: [x] }\neffects: [{ id: fx, label: '[[b]]' }]")).toThrow(/\[\[b\]\]/)
  })

  it("gives named blueprint markers their default name", () => {
    const item = markerEffects(parseExerciseManifest(fixtureManifest("training-range"))).find((i) => i.id === "manifest-named-task")!
    expect(item.calderaFacts).toEqual({ "exercise.marker": item.check!.taskName })
  })

  it("leaves extra markers and other unscored effects out of score and time to fix", () => {
    const doc = parseScenarioYaml(read("lite-marker-scenario.yml"))
    const extra = markerEffects(parseExerciseManifest(fixtureManifest("training-range-lite")))[0]!
    expect(extra.weight).toBe(0)
    const catalog = [...doc.effects, { ...doc.effects[1]!, id: "zero", weight: 0 }]
    const fx = (id: string, catalogId: string, points = 10) => ({ id, catalogId, label: id, slotId: "s", status: "sent", sentAt: 0, chosenAt: 0, pointsPenalty: points, pointsRecovery: points }) as ExerciseEffect
    const grade = (effectId: string, at: number | null) => ({ effectId, status: at == null ? "in_effect" : "blocked", firstInEffectAt: 0, blockedAt: at, recordedAt: 0 }) as ExerciseGrade
    const effects = [fx("a", doc.effects[0]!.id), fx("b", extra.id), fx("c", "zero"), fx("d", "caldera:x")]
    const grades = [grade("a", 5 * MIN), grade("b", 90 * MIN), grade("c", null), grade("d", null)]
    const team = { id: "s", name: "S", rangeId: "R" }
    const score = computeSlotScore({ startingScore: 100 }, team, effects, grades, [], [], [], { now: 100 * MIN, scoring: doc.scoring, catalog })
    expect(score).toMatchObject({ currentScore: 100, objectivesScored: 1, meanTimeToRemediateMs: 5 * MIN })
    const points = computeSlotScore({ startingScore: 100 }, team, [fx("a", "one"), fx("d", "caldera:x", 0)], grades, [], [], [], { now: 100 * MIN })
    expect(points.meanTimeToRemediateMs).toBe(5 * MIN)
  })

  it("refuses names that could change a command", () => {
    const bad = ["a;id", "$(id)", "`id`", "a'b", 'a"b', "a b", "a|b", "a&b", "../a", "a\\b", "a\nb", "a\u2019b", "#{x}", "x".repeat(41)]
    const scenario = (extra: object) => JSON.stringify({ name: "N", ...extra })
    for (const v of [...bad, ["ok"], { a: 1 }, null]) {
      expect(() => parseScenarioYaml(scenario({ variants: { a: [v] } })), JSON.stringify(v)).toThrow(/variants.a/)
    }
    const manifest = fixtureManifest("training-range-lite")
    for (const v of bad) {
      expect(() => parseExerciseManifest(manifest.replace("default_name: hostinfo", `default_name: ${JSON.stringify(v)}`))).toThrow(/default_name/)
      expect(() => parseExerciseManifest(manifest.replace("name_fact: exercise.marker", `name_fact: ${JSON.stringify(v + ";")}`))).toThrow(/name_fact/)
    }
    const custom = parseExerciseManifest(manifest.replaceAll("exercise.marker", "custom.name"))
    storeManifest("src/custom", custom, null)
    let vmid = 700
    for (const trait of ["exercise.marker", "custom.name"]) {
      const effect = (value: string) => ({ id: "fx", label: "F", default_params: { n: "fine" }, caldera: { ability_id: "ab", facts: { [trait]: value } } })
      const open = (value: string) => {
        const ex = createExerciseRecord({ name: "N", scenarioId: save(scenario({ effects: [effect(value)] })), createdBy: "admin" }).id
        const slot = createExerciseSlot({ exerciseId: ex, name: "A", rangeId: `R${ex.slice(-8)}` })
        const id = ++vmid
        upsertExerciseVm({ exerciseId: ex, slotId: slot.id, proxmoxId: id, name: "t", hostname: "t", cell: "blue", os: "linux" })
        return (n?: string) => chooseExerciseEffect({ exerciseId: ex, slotId: slot.id, catalogId: "fx", chosenBy: "r", targetProxmoxId: id, params: n ? { n } : null })
      }
      const choose = open("{n}")
      expect(choose().calderaFacts).toEqual({ [trait]: "fine" })
      for (const v of bad) expect(() => choose(v), v).toThrow(/must be 1-40|cannot be given/)
      expect(() => open("x'; id; '")()).toThrow(/must be 1-40/)
    }
    expect(fillCalderaFacts("#{constructor}", {})).toBe("#{constructor}")
  })

  it("does not reopen an earlier effect on the same register", async () => {
    vi.useFakeTimers({ toFake: ["Date"] })
    const ex = createExerciseRecord({ name: "R", scenarioId: save(read("iron-water-5day-scenario.yml")), redOpsMode: "manual", createdBy: "admin" }).id
    const slot = createExerciseSlot({ exerciseId: ex, name: "A", rangeId: "EXR" })
    upsertExerciseVm({ exerciseId: ex, slotId: slot.id, proxmoxId: 900, name: "EXR-sim", hostname: "sim", cell: "blue", os: "linux", roleTag: "sim", ip: "10.7.40.30" })
    updateExerciseLifecycle(ex, "start")
    const send = (catalogId: string) => approveAndSendExerciseEffect(chooseExerciseEffect({ exerciseId: ex, slotId: slot.id, catalogId, chosenBy: "r", targetProxmoxId: 900 }).id, "w").id
    const sweep = (exitCode: number) =>
      runExerciseCheckSweep(ex, { source: "manual", force: true, execOverride: (async () => ({ ok: true, exitCode, stdout: "out", stderr: "", durationMs: 1 })) as never })
    const first = send("d4-setpoint-high")
    await sweep(0)
    await sweep(1)
    const recovered = getExerciseGradeForEffect(first)!
    expect(recovered.status).toBe("blocked")
    vi.setSystemTime(Date.now() + 60 * MIN)
    const second = send("d5-setpoint-low")
    await sweep(0)
    expect(getExerciseGradeForEffect(second)!.status).toBe("in_effect")
    expect(getExerciseGradeForEffect(first)).toMatchObject({ status: "blocked", blockedAt: recovered.blockedAt })
  })
})
