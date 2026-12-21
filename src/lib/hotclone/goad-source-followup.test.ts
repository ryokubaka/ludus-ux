import { describe, expect, it } from "vitest"
import {
  deriveGoadHotclonePhase,
  hotcloneSourceStatusHref,
  isHotcloneSourceRangeId,
  shouldAutoRedirectHotcloneSource,
  shouldPollHotcloneSource,
} from "@/lib/hotclone/goad-source-followup"
import type { HotcloneSource, HotcloneSourceStatus } from "@/lib/hotclone/types"

function makeSource(status: HotcloneSourceStatus, over: Partial<HotcloneSource> = {}): HotcloneSource {
  return {
    id: "hcs_123456789abc",
    kind: "goad",
    blueprintId: null,
    goadLab: "GOAD-Light",
    goadExtensions: ["w11-25h2"],
    matchKey: "goad:GOAD-Light:w11-25h2",
    label: "GOAD-Light + w11-25h2",
    rangeId: "HCGLFSTL",
    rangeNumber: 12,
    ownerUsername: "hotclone",
    goadInstanceId: "inst-1",
    status,
    statusDetail: null,
    published: false,
    compat: null,
    contentHash: null,
    vmCount: 4,
    ramMb: 16384,
    cloneCount: 0,
    dependentCount: 0,
    activeJobId: null,
    pluginVersion: "0.2.0",
    createdAt: 1,
    updatedAt: 2,
    readyAt: status === "ready" ? 2 : null,
    lastCheckedAt: 2,
    lastClonedAt: null,
    retiredAt: null,
    replacesSourceId: null,
    generation: 1,
    ...over,
  }
}

describe("goad-source-followup", () => {
  it("recognizes HC* source range IDs and builds status links", () => {
    expect(isHotcloneSourceRangeId("HCGLFSTL")).toBe(true)
    expect(isHotcloneSourceRangeId("ALICE")).toBe(false)
    expect(isHotcloneSourceRangeId(null)).toBe(false)
    expect(hotcloneSourceStatusHref("hcs_123")).toBe("/admin/hotclones?source=hcs_123")
    expect(hotcloneSourceStatusHref(null)).toBe("/admin/hotclones")
  })

  it("derives banner phases for building, verifying, ready, failed, and stopped states", () => {
    expect(deriveGoadHotclonePhase({ source: makeSource("deploying"), isRunning: true, exitCode: null, reconciling: false })).toBe("building")
    expect(deriveGoadHotclonePhase({ source: makeSource("deploying"), isRunning: false, exitCode: 0, reconciling: true })).toBe("verifying")
    expect(deriveGoadHotclonePhase({ source: makeSource("deploying"), isRunning: false, exitCode: 0, reconciling: false })).toBe("verifying")
    expect(deriveGoadHotclonePhase({ source: makeSource("verifying"), isRunning: false, exitCode: null, reconciling: false })).toBe("verifying")
    expect(deriveGoadHotclonePhase({ source: makeSource("ready"), isRunning: false, exitCode: 0, reconciling: false })).toBe("ready")
    expect(deriveGoadHotclonePhase({ source: makeSource("error"), isRunning: false, exitCode: 0, reconciling: false })).toBe("failed")
    expect(deriveGoadHotclonePhase({ source: makeSource("degraded"), isRunning: false, exitCode: null, reconciling: false })).toBe("failed")
    expect(deriveGoadHotclonePhase({ source: makeSource("stopped"), isRunning: false, exitCode: null, reconciling: false })).toBe("stopped")
    expect(deriveGoadHotclonePhase({ source: makeSource("deploying"), isRunning: false, exitCode: 2, reconciling: false })).toBe("failed")
    expect(deriveGoadHotclonePhase({ source: makeSource("deleting"), isRunning: false, exitCode: null, reconciling: false })).toBeNull()
  })

  it("polls only while reconciling has not reached a terminal source status", () => {
    expect(shouldPollHotcloneSource(makeSource("deploying"), { isRunning: false, exitCode: 0, reconciling: false })).toBe(true)
    expect(shouldPollHotcloneSource(makeSource("verifying"), { isRunning: false, exitCode: null, reconciling: false })).toBe(true)
    expect(shouldPollHotcloneSource(makeSource("ready"), { isRunning: false, exitCode: 0, reconciling: false })).toBe(false)
    expect(shouldPollHotcloneSource(makeSource("error"), { isRunning: false, exitCode: 0, reconciling: false })).toBe(false)
    expect(shouldPollHotcloneSource(makeSource("deploying"), { isRunning: true, exitCode: null, reconciling: false })).toBe(false)
  })

  it("auto-redirects only after an observed successful deploy reaches ready and user did not stay on logs", () => {
    expect(shouldAutoRedirectHotcloneSource({ phase: "ready", observedDeployFinish: true, exitCode: 0, stayOnLogs: false })).toBe(true)
    expect(shouldAutoRedirectHotcloneSource({ phase: "ready", observedDeployFinish: false, exitCode: null, stayOnLogs: false })).toBe(false)
    expect(shouldAutoRedirectHotcloneSource({ phase: "ready", observedDeployFinish: true, exitCode: 0, stayOnLogs: true })).toBe(false)
    expect(shouldAutoRedirectHotcloneSource({ phase: "failed", observedDeployFinish: true, exitCode: 0, stayOnLogs: false })).toBe(false)
    expect(shouldAutoRedirectHotcloneSource({ phase: "ready", observedDeployFinish: true, exitCode: 1, stayOnLogs: false })).toBe(false)
  })
})
