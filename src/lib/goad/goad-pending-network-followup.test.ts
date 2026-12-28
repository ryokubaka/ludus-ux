import { describe, expect, it } from "vitest"
import {
  goadTaskShouldApplyPendingNetwork,
  shouldStartPendingNetworkDeploy,
} from "@/lib/goad/goad-pending-network-followup"

const emptyRules = "network:\n  rules: []\n"
const withRule = `network:
  rules:
    - name: allow-rdp
      vlan_src: 10
      vlan_dst: 20
      ip_last_octet_src: 0
      ip_last_octet_dst: 0
      protocol: tcp
      ports: "3389"
`

describe("goadTaskShouldApplyPendingNetwork", () => {
  it("runs only after a successful task", () => {
    expect(goadTaskShouldApplyPendingNetwork(0)).toBe(true)
    expect(goadTaskShouldApplyPendingNetwork(1)).toBe(false)
    expect(goadTaskShouldApplyPendingNetwork(null)).toBe(false)
  })
})

describe("shouldStartPendingNetworkDeploy", () => {
  it("does not deploy when the range config already matches an empty rules snapshot", () => {
    expect(shouldStartPendingNetworkDeploy(emptyRules, { rules: [] }, true)).toBe(false)
  })

  it("deploys matching rules when the finished run left out the network tag", () => {
    expect(shouldStartPendingNetworkDeploy(emptyRules, { rules: [] }, false)).toBe(true)
  })

  it("deploys when the snapshot changes the network section", () => {
    expect(shouldStartPendingNetworkDeploy(emptyRules, { rules: [] }, true)).toBe(false)
    expect(shouldStartPendingNetworkDeploy(withRule, { rules: [] }, true)).toBe(true)
  })

  it("deploys when the current config could not be read", () => {
    expect(shouldStartPendingNetworkDeploy(null, { rules: [] }, true)).toBe(true)
    expect(shouldStartPendingNetworkDeploy(undefined, { rules: [] }, true)).toBe(true)
  })
})
