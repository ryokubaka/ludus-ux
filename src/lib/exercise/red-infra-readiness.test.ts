import { describe, expect, it } from "vitest"
import {
  adaptixDetail,
  listenersEmptyText,
  payloadBlock,
  redirectorBlock,
  type RedInfraReadiness,
} from "@/lib/exercise/red-infra-readiness"

function state(patch: Partial<RedInfraReadiness["adaptix"]> = {}): RedInfraReadiness {
  return {
    adaptix: {
      present: true,
      vmName: "R-kali01",
      state: "ready",
      payloadBuilder: true,
      error: null,
      listeners: [{ regName: "BeaconHTTP", status: "Listen" }],
      ...patch,
    },
    redirector: { present: true, reachable: true },
    fakeInternet: { reachable: true, serviceActive: true, caReady: true },
  }
}

describe("red infrastructure readiness", () => {
  it("allows everything when all three VMs are ready", () => {
    expect(redirectorBlock(state(), "https-terminate", true)).toBeNull()
    expect(payloadBlock(state())).toBeNull()
    expect(adaptixDetail(state(), "ready")).toBeNull()
  })

  it("needs Adaptix only to create a listener", () => {
    const missing = state({ state: "not_installed", listeners: [] })
    expect(redirectorBlock(missing, "https-terminate", true)).toContain("Adaptix is not installed")
    expect(redirectorBlock(missing, "https-terminate", false)).toBeNull()
    expect(redirectorBlock(missing, "redirect", true)).toBeNull()
    expect(payloadBlock(missing)).toContain("Adaptix is not installed")
    expect(listenersEmptyText("not_installed", true)).not.toContain("Add a redirector")
    expect(adaptixDetail(missing, "error")).toContain("deploy failed")
  })

  it("needs the fake internet for any domain", () => {
    const data = state()
    data.fakeInternet.caReady = false
    expect(redirectorBlock(data, "redirect", false)).toContain("fake internet")
  })

  it("says what a payload is missing", () => {
    expect(payloadBlock(state({ payloadBuilder: false }))).toContain("Reflectra")
    expect(payloadBlock(state({ listeners: [] }))).toContain("through a listener")
    expect(payloadBlock(state({ listeners: [{ regName: "BeaconHTTP", status: "Stopped" }] }))).toContain("restart")
  })
})
