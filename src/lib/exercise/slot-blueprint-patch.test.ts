import { describe, expect, it } from "vitest"
import {
  extractPrivateIpv4FromUrl,
  patchSlotBlueprintYamlForExercise,
  resolveControlCalderaUrl,
} from "@/lib/exercise/slot-blueprint-patch"

const SAMPLE_BLUEPRINT = `
network:
  inter_vlan_default: DROP
ludus:
  - vm_name: "EX1-dc01"
    hostname: "DC01"
    roles:
      - name: ryokubaka.ludus_sysmon
      - name: ryokubaka.ludus_caldera_agent
    role_vars:
      ludus_caldera_server_url: "http://10.CTRL.99.10:8888"
      ludus_caldera_agent_group: "EX1-blue"
      ludus_badblood_user_count: 350
`

describe("slot-blueprint-patch", () => {
  it("substitutes 10.CTRL.99.10 with resolved Control Zone Caldera URL in caldera mode", () => {
    const res = patchSlotBlueprintYamlForExercise(SAMPLE_BLUEPRINT, {
      redOpsMode: "caldera",
      controlCalderaUrl: "http://10.12.99.10:8888/",
    })
    expect(res.changed).toBe(true)
    expect(res.unresolvedControlPlaceholder).toBe(false)
    expect(res.reason).toBe("substituted_control_url")
    expect(res.yaml).toContain('ludus_caldera_server_url: "http://10.12.99.10:8888"')
    expect(res.yaml).not.toContain("10.CTRL.99.10")
  })

  it("derives the Control Zone URL from controlRangeNumber when explicit URL is not stored yet", () => {
    const res = patchSlotBlueprintYamlForExercise(SAMPLE_BLUEPRINT, {
      redOpsMode: "caldera",
      controlRangeNumber: 9,
    })
    expect(res.changed).toBe(true)
    expect(res.yaml).toContain("http://10.9.99.10:8888")
  })

  it("flags missing_control_zone in caldera mode when no Control Zone URL or range number is known", () => {
    const res = patchSlotBlueprintYamlForExercise(SAMPLE_BLUEPRINT, {
      redOpsMode: "caldera",
    })
    expect(res.changed).toBe(false)
    expect(res.unresolvedControlPlaceholder).toBe(true)
    expect(res.reason).toBe("missing_control_zone")
  })

  it("strips ryokubaka.ludus_caldera_agent and placeholder role_vars in non-caldera modes", () => {
    const res = patchSlotBlueprintYamlForExercise(SAMPLE_BLUEPRINT, {
      redOpsMode: "manual",
    })
    expect(res.changed).toBe(true)
    expect(res.unresolvedControlPlaceholder).toBe(false)
    expect(res.reason).toBe("stripped_caldera_agent")
    expect(res.yaml).not.toContain("ludus_caldera_agent")
    expect(res.yaml).not.toContain("10.CTRL.99.10")
    expect(res.yaml).toContain("ryokubaka.ludus_sysmon")
    expect(res.yaml).toContain("ludus_badblood_user_count: 350")
  })

  it("extracts private RFC1918 IPv4 hosts only for Testing Mode allowlists", () => {
    expect(extractPrivateIpv4FromUrl("http://10.12.99.10:8888")).toBe("10.12.99.10")
    expect(extractPrivateIpv4FromUrl("http://192.168.50.10:8888")).toBe("192.168.50.10")
    expect(extractPrivateIpv4FromUrl("https://1.1.1.1:8888")).toBeNull()
    expect(extractPrivateIpv4FromUrl("http://10.CTRL.99.10:8888")).toBeNull()
    expect(resolveControlCalderaUrl({ controlCalderaUrl: "http://10.CTRL.99.10:8888", controlRangeNumber: 11 })).toBe(
      "http://10.11.99.10:8888",
    )
  })

  it("resolves a placeholder Control Caldera URL the same way on repeated calls", () => {
    const opts = { controlCalderaUrl: "http://10.CTRL.99.10:8888", controlRangeNumber: 12 }
    expect(resolveControlCalderaUrl({ controlCalderaUrl: opts.controlCalderaUrl })).toBeNull()
    expect(resolveControlCalderaUrl(opts)).toBe("http://10.12.99.10:8888")
    expect(resolveControlCalderaUrl(opts)).toBe("http://10.12.99.10:8888")
  })
})
