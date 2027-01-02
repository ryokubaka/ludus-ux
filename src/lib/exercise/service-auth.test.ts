import { afterEach, describe, expect, it, vi } from "vitest"
import { resolveExerciseLudusApiKey, resolveExerciseProxmoxCredentials } from "@/lib/exercise/service-auth"

const settings = vi.hoisted(() => ({
  blueprintOperatorApiKey: "",
  rootApiKey: "",
  sshHost: "pve",
  proxmoxSshUser: "root",
  proxmoxSshPassword: "",
}))
vi.mock("@/lib/settings/settings-store", () => ({ getSettings: () => settings }))

afterEach(() => {
  vi.unstubAllEnvs()
  Object.assign(settings, { blueprintOperatorApiKey: "", rootApiKey: "" })
})

describe("exercise service credentials", () => {
  it("skips a ROOT key, which cannot manage ranges", () => {
    vi.stubEnv("LUX_EXERCISE_API_KEY", "")
    settings.rootApiKey = "ROOT.abc"
    expect(resolveExerciseLudusApiKey()).toBe("")
    expect(resolveExerciseLudusApiKey("ADMIN.abc")).toBe("ADMIN.abc")
    settings.blueprintOperatorApiKey = "OPS.abc"
    expect(resolveExerciseLudusApiKey("ADMIN.abc")).toBe("OPS.abc")
    vi.stubEnv("LUX_EXERCISE_API_KEY", "SVC.abc")
    expect(resolveExerciseLudusApiKey()).toBe("SVC.abc")
  })

  it("says which setting is missing when there is no Proxmox password", () => {
    vi.stubEnv("LUX_EXERCISE_PROXMOX_PASSWORD", "")
    expect(() => resolveExerciseProxmoxCredentials()).toThrow(/SSH key is not enough.*LUX_EXERCISE_PROXMOX_PASSWORD/)
  })
})
