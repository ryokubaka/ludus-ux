import { describe, expect, it } from "vitest"
import { parseNpcSettings } from "@/lib/exercise/emulation-users"

describe("parseNpcSettings", () => {
  it("uses the role's OU when the range sets nothing", () => {
    expect(parseNpcSettings("ludus: []")).toEqual({ ou: "EmulatedUsers", password: null })
    expect(parseNpcSettings("::not yaml")).toEqual({ ou: "EmulatedUsers", password: null })
  })

  it("reads the OU and password the range sets for its emulated users", () => {
    const config = [
      "ludus:",
      "  - vm_name: dc01",
      "    role_vars:",
      "      ludus_badblood_npc_ou: Staff",
      "      ludus_badblood_npc_password: lab-pass",
    ].join("\n")
    expect(parseNpcSettings(config)).toEqual({ ou: "Staff", password: "lab-pass" })
  })

  it("refuses an OU name that is not a plain name", () => {
    const config = "ludus:\n  - role_vars:\n      ludus_badblood_npc_ou: 'x)(objectClass=*'"
    expect(parseNpcSettings(config).ou).toBe("EmulatedUsers")
  })
})
