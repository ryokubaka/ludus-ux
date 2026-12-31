import { describe, expect, it } from "vitest"
import { findAdaptixKaliVm, parseAdaptixProfileYaml } from "@/lib/exercise/adaptix-client"
import { findRedirectorVm } from "@/lib/exercise/red-infra"
import type { ExerciseVm } from "@/lib/exercise/types"

function vm(partial: Partial<ExerciseVm> & Pick<ExerciseVm, "name">): ExerciseVm {
  return {
    exerciseId: "ex1",
    slotId: "slot-1",
    rangeId: "EX1",
    proxmoxId: 100,
    ludusId: 1,
    ip: "10.9.99.1",
    vlan: 99,
    os: "linux",
    zone: "red",
    roleTag: null,
    cell: "red",
    ...partial,
  }
}

describe("Adaptix profile parsing & teamserver VM selection", () => {
  it("parses the Adaptix teamserver profile YAML", () => {
    const profile = parseAdaptixProfileYaml([
      "Teamserver:",
      "  port: 4321",
      '  endpoint: "/endpoint"',
      '  password: "pass"',
      "  only_password: true",
    ].join("\n"))
    expect(profile).toEqual({
      port: 4321,
      endpoint: "/endpoint",
      password: "pass",
      baseUrl: "https://127.0.0.1:4321/endpoint",
    })
  })

  it("normalizes endpoint slashes and rejects malformed profiles", () => {
    const noEdgeSlashes = parseAdaptixProfileYaml(
      "teamserver:\n  port: 7443\n  endpoint: api/v1\n  password: secret\n",
    )
    expect(noEdgeSlashes.endpoint).toBe("/api/v1")
    expect(noEdgeSlashes.baseUrl).toBe("https://127.0.0.1:7443/api/v1")

    const trailing = parseAdaptixProfileYaml(
      "Teamserver:\n  port: 7443\n  endpoint: /endpoint/\n  password: secret\n",
    )
    expect(trailing.endpoint).toBe("/endpoint")

    expect(() => parseAdaptixProfileYaml("Teamserver: [not valid")).toThrow(/not valid YAML/)
    expect(() => parseAdaptixProfileYaml("")).toThrow(/empty or malformed/)
    expect(() => parseAdaptixProfileYaml("Other: true")).toThrow(/no Teamserver/)
    expect(() => parseAdaptixProfileYaml("Teamserver:\n  port: 0\n  password: x")).toThrow(/port/)
    expect(() => parseAdaptixProfileYaml("Teamserver:\n  port: 4321\n  endpoint: /bad path\n  password: x")).toThrow(
      /endpoint/,
    )
    expect(() => parseAdaptixProfileYaml("Teamserver:\n  port: 4321\n  endpoint: /endpoint")).toThrow(/password/)
  })

  it("picks kali01 and never treats a redirector or control VM as the Adaptix teamserver", () => {
    const redirector = vm({
      name: "EX1-cdn01",
      roleTag: "redirector",
      zone: "inet",
      ip: "10.9.50.20",
    })
    const inet = vm({
      name: "EX1-inet",
      roleTag: "inet",
      cell: "control",
      zone: "inet",
      ip: "10.9.50.10",
    })
    const kali = vm({ name: "EX1-kali01", roleTag: "kali", ip: "10.9.99.1" })
    const secondKali = vm({ name: "EX1-kali02", roleTag: "kali", ip: "10.9.99.2" })

    expect(findAdaptixKaliVm([redirector, inet, secondKali, kali])?.proxmoxId).toBe(kali.proxmoxId)
    expect(findAdaptixKaliVm([redirector, inet, secondKali])?.proxmoxId).toBe(secondKali.proxmoxId)
    expect(findAdaptixKaliVm([redirector, inet])).toBeNull()
    expect(
      findAdaptixKaliVm([vm({ name: "EX1-kali01", roleTag: null }), vm({ name: "EX1-cdn01", roleTag: null })]),
    ).not.toBeNull()
  })
})

describe("redirector VM selection", () => {
  it("finds the redirector by role tag or naming convention", () => {
    const byRole = vm({ proxmoxId: 201, name: "EX1-edge", roleTag: "redirector", zone: "inet" })
    const byName = vm({ proxmoxId: 202, name: "EX1-cdn01", roleTag: null, zone: "inet" })
    const byHostname = vm({ proxmoxId: 203, name: "EX1-cdn-edge", roleTag: null, zone: "inet" })
    const other = vm({ proxmoxId: 204, name: "EX1-kali01", roleTag: "kali" })

    expect(findRedirectorVm([other, byName, byRole])?.proxmoxId).toBe(201)
    expect(findRedirectorVm([other, byName])?.proxmoxId).toBe(202)
    expect(findRedirectorVm([other, byHostname])?.proxmoxId).toBe(203)
    expect(findRedirectorVm([other])).toBeNull()
  })
})
