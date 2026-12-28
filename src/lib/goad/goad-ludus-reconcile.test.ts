import { beforeEach, describe, expect, it, vi } from "vitest"

const m = vi.hoisted(() => ({
  readRangeId: vi.fn(),
  pbState: "DEPLOYING",
  setState: vi.fn(),
}))

vi.mock("@/lib/ludus/ludus-client", () => ({ ludusGet: vi.fn(), ludusRequest: vi.fn() }))
vi.mock("@/lib/settings/settings-store", () => ({ getSettings: () => ({ rootApiKey: "ROOT.key" }) }))
vi.mock("@/lib/core/pocketbase-client", () => ({
  fetchPbRangeStatus: async () => ({ rangeState: m.pbState }),
  setPbRangeState: (...args: unknown[]) => m.setState(...args),
}))
vi.mock("@/lib/goad/goad-deploy-handoff-store", () => ({
  getHandoffByInstanceId: () => null,
  getHandoffByTaskId: () => null,
}))
vi.mock("@/lib/goad/goad-instance-range-store", () => ({ getInstanceRangeLocal: () => null }))
vi.mock("@/lib/goad/goad-ssh", () => ({ readGoadRangeId: () => m.readRangeId() }))
vi.mock("@/lib/ssh/proxmox-ssh", () => ({ sshExec: vi.fn() }))
vi.mock("@/lib/ssh/root-ssh-auth", () => ({
  isRootProxmoxSshConfigured: () => false,
  rootPasswordCredsIfSet: () => undefined,
}))

import { parseAnsibleRecapAllOk, tryReconcileStuckDeploySnapshot } from "@/lib/goad/goad-ludus-reconcile"

const recap = (unreachable: number, failed = 0) =>
  `PLAY RECAP *****\ndc01 : ok=5 changed=1 unreachable=${unreachable} failed=${failed} skipped=0\n`
const polls = "deployment in progress (DEPLOYING)\n".repeat(60)

beforeEach(() => {
  vi.spyOn(console, "info").mockImplementation(() => {})
  m.pbState = "DEPLOYING"
  m.readRangeId.mockReset().mockResolvedValue("lab")
  m.setState.mockReset().mockImplementation(async () => {
    m.pbState = "SUCCESS"
    return null
  })
})

const attempt = (taskId: string, logText: string) =>
  tryReconcileStuckDeploySnapshot({ taskId, instanceId: "inst", status: "running", logText })

describe("Ansible recap", () => {
  it("is clean only when no host failed or was unreachable", () => {
    expect(parseAnsibleRecapAllOk(recap(0), 0)).toBe(true)
    expect(parseAnsibleRecapAllOk(recap(1), 0)).toBe(false)
    expect(parseAnsibleRecapAllOk(recap(0, 1), 0)).toBe(false)
  })
})

describe("tryReconcileStuckDeploySnapshot", () => {
  it("marks a stuck deploy with a clean recap as SUCCESS", async () => {
    expect(await attempt("t-clean", recap(0) + polls)).toBe(true)
    expect(m.setState).toHaveBeenCalledWith("lab", "SUCCESS")
  })

  it("leaves a deploy with an unreachable host alone", async () => {
    expect(await attempt("t-unreachable", recap(1) + polls)).toBe(false)
    expect(m.setState).not.toHaveBeenCalled()
  })

  it("runs one probe for a burst of log lines", async () => {
    const results = await Promise.all(Array.from({ length: 5 }, () => attempt("t-burst", recap(0) + polls)))
    expect(m.readRangeId).toHaveBeenCalledTimes(1)
    expect(results.filter(Boolean)).toHaveLength(1)
  })
})
