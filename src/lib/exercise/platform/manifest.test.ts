import { readFileSync } from "fs"
import yaml from "js-yaml"
import { describe, expect, it } from "vitest"
import { allowedEffectTargets } from "@/lib/exercise/effect-targets"
import { FIXTURE_BLUEPRINTS, fixtureConfig, fixtureManifest } from "@/lib/exercise/fixtures/manifests"
import { hotcloneWarnings, manifestVmFor, parseExerciseManifest, roleShortName } from "@/lib/exercise/platform/manifest"
import { cloneSourceProblem, configRoles, countAnalystSeats, expandAnalystSeats, planPostClone, readIngress, writeIngress } from "@/lib/exercise/platform/range-config"
import { hasControlZonePlaceholder, patchSlotBlueprintYamlForExercise } from "@/lib/exercise/slot-blueprint-patch"
import { parseRangeVmConfig } from "@/lib/exercise/vm-config"

const full = parseExerciseManifest(fixtureManifest("training-range"))
const lite = parseExerciseManifest(fixtureManifest("training-range-lite"))
const control = parseExerciseManifest(fixtureManifest("training-control-zone"))
type Vm = { vm_name: string; hostname: string; ip_last_octet: number; roles?: unknown; role_vars?: Record<string, string> }
const vms = (text: string) => (yaml.load(text) as { ludus: Vm[] }).ludus

describe.each(FIXTURE_BLUEPRINTS)("%s manifest contract", (bp) => {
  const m = parseExerciseManifest(fixtureManifest(bp))
  const config = fixtureConfig(bp)

  it("matches what LUX has built in", () => {
    expect(m.drift).toEqual([])
    expect(m.vms).toHaveLength(m.resources.vms)
  })

  it("matches its range config", () => {
    const parsed = parseRangeVmConfig(config, "EX1")!
    expect(parsed.vms.size).toBe(m.vms.length)
    for (const vm of m.vms) {
      const c = parsed.vms.get(`ex1-${vm.name}`)!
      expect(c).toMatchObject({ hostname: vm.hostname, vlan: vm.vlan, os: vm.os, cell: vm.cell })
      if (m.kind === "team_range") expect(c.zone).toBe(vm.zone)
      const raw = vms(config).find((v) => v.vm_name === `EX1-${vm.name}`)!
      expect(raw.ip_last_octet).toBe(vm.ipLastOctet)
      if (m.teamCaldera) expect(!!raw.role_vars?.[m.teamCaldera.urlVar]).toBe(vm.calderaAgent)
    }
  })

  it("supports LUX's config rewrites", () => {
    if (m.controlCaldera) {
      const c = m.controlCaldera
      expect(readIngress(config, c.inboundRuleComment!, c.inboundSource!)).toEqual({ sources: [c.inboundSource], restricted: false })
      return
    }
    expect(hasControlZonePlaceholder(config)).toBe(true)
    expect(patchSlotBlueprintYamlForExercise(config, { redOpsMode: "caldera", controlRangeNumber: 9 }).changed).toBe(true)
    const stripped = patchSlotBlueprintYamlForExercise(config, { redOpsMode: "manual" })
    expect(configRoles(stripped.yaml)).not.toContain(m.teamCaldera!.agentRole)
    expect(cloneSourceProblem(config, m)).toBeNull()
    expect(countAnalystSeats(expandAnalystSeats(config, m.seats!, m.seats!.max), m.seats!)).toBe(m.seats!.max)
  })
})

it("keeps the built-in values in step with LUX's scripts", () => {
  const src = ["emulation.ts", "red-infra.ts", "adaptix-client.ts"].map((f) => readFileSync(`src/lib/exercise/${f}`, "utf8")).join("\n")
  for (const v of ["'hollownet'", "/var/lib/hollownet/state", "/var/lib/hollownet/custom", "C:\\\\opt\\\\ghosts", "LUX-GHOSTS-Emulation", "/opt/adaptix/profile.yaml", "/usr/local/sbin/lux-redirector-apply", "/opt/lux-redirector/state.json", "/opt/lux-redirector/artifacts", "/usr/local/bin/lux-reflectra", "/opt/lux-reflectra-artifacts"]) {
    expect(src).toContain(v)
  }
})

describe("parsing", () => {
  const text = fixtureManifest("training-range")
  it("refuses unknown schemas and bad fields, ignores new fields", () => {
    expect(() => parseExerciseManifest(text.replace("schema_version: 1", "schema_version: 2"))).toThrow(/schema 2/)
    expect(() => parseExerciseManifest(text.replace("cell: blue", "cell: green"))).toThrow(/cell/)
    expect(() => parseExerciseManifest(text.replace("kind: linux_file_exists", "kind: custom_sh"))).toThrow(/custom/)
    expect(parseExerciseManifest(`${text}\nfuture: 1\n`).blueprint).toBe("training-range")
    expect(parseExerciseManifest(text.replace("max: 8099", "max: 8100")).drift[0]).toMatch(/listener_ports.max/)
  })
  it("maps the control zone and reads run_from", () => {
    expect(control.vms[0]).toMatchObject({ cell: "red", zone: "red" })
    expect(full.markers.find((k) => k.key === "marker-setpoint-high")).toMatchObject({ runFrom: "hmi", checks: [{ modbusHost: "sim" }] })
  })
  it("uses stand-in roles", () => {
    const team = lite.vms.map((v, i) => ({ proxmoxId: i, name: v.name, roleTag: v.role, zone: v.zone, os: v.os, acceptsRoles: v.acceptsRoles, targetable: v.targetable }))
    expect(allowedEffectTargets({ targetRoles: ["hmi"] }, team).map((v) => v.name)).toEqual(["target01"])
  })
})

describe("analyst seats", () => {
  it("copies the template seat after the original", () => {
    const config = fixtureConfig("training-range")
    expect(expandAnalystSeats(config, full.seats!, 1)).toBe(config)
    const out = vms(expandAnalystSeats(config, full.seats!, 3))
    const at = out.findIndex((v) => v.vm_name === "EX1-analyst01")
    expect(out[at + 1]).toEqual({ ...out[at], vm_name: "EX1-analyst02", hostname: "ANALYST02", ip_last_octet: 30 })
    expect(out[at + 2]).toMatchObject({ vm_name: "EX1-analyst03", ip_last_octet: 31 })
    expect(manifestVmFor(full, "EX1", "EX1-analyst03")).toMatchObject({ role: "analyst", ipLastOctet: 31 })
    expect(() => expandAnalystSeats(config, full.seats!, 7)).toThrow(/1 to 6/)
  })
})

describe("post-clone plan", () => {
  const opts = { rangeId: "EX1", redOpsMode: "caldera" as const, controlCalderaUrl: "http://10.9.99.10:8888" }
  it("rewrites the placeholder or a stale address and group", () => {
    const stale = fixtureConfig("training-range").replaceAll("http://10.CTRL.99.10:8888", "http://10.3.99.10:8888").replaceAll("EX1-blue", "SRC-blue")
    for (const config of [fixtureConfig("training-range"), stale]) {
      const plan = planPostClone(config, full, opts)
      expect(plan.onlyRoles).toEqual(full.hotclone!.onlyRoles)
      expect(plan.tags).toEqual(["user-defined-roles"])
      const dc = vms(plan.yaml).find((v) => v.vm_name === "EX1-dc01")!
      expect(dc.role_vars).toMatchObject({ ludus_caldera_server_url: opts.controlCalderaUrl, ludus_caldera_agent_group: "EX1-blue" })
    }
    expect(hotcloneWarnings(full.hotclone!.onlyRoles)).toHaveLength(1)
    expect(hotcloneWarnings(lite.hotclone!.onlyRoles)).toHaveLength(0)
  })
  it("drops the agent in manual mode and follows other namespaces", () => {
    const plan = planPostClone(fixtureConfig("training-range-lite").replaceAll("ryokubaka.", "acme."), lite, { ...opts, redOpsMode: "manual" })
    expect(plan.onlyRoles).toEqual(["acme.ludus_analyst_desktop"])
    expect(configRoles(plan.yaml).map(roleShortName)).not.toContain("ludus_caldera_agent")
  })
  it("refuses sources from older blueprints", () => {
    expect(cloneSourceProblem(fixtureConfig("training-range").replaceAll("ludus_analyst_desktop", "x"), full)).toMatch(/Rebuild/)
  })
})

it("rewrites Control Zone ingress", () => {
  const c = control.controlCaldera!
  const out = writeIngress(fixtureConfig("training-control-zone"), c.inboundRuleComment!, ["10.5.0.0/16", "10.6.0.0/16"])
  expect(readIngress(out, c.inboundRuleComment!, c.inboundSource!)).toEqual({ sources: ["10.5.0.0/16", "10.6.0.0/16"], restricted: true })
})
