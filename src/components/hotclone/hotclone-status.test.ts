import { describe, expect, it } from "vitest"
import {
  formatRamGb,
  isActiveJobStatus,
  isBusySourceStatus,
  jobKindLabel,
  jobStatusView,
  sourceStatusView,
  stepLabel,
} from "./hotclone-status"
import {
  HOTCLONE_ACTIVE_JOB_STATUSES,
  HOTCLONE_DEPLOY_STEPS,
  HOTCLONE_SOURCE_CONVERT_STEPS,
  HOTCLONE_SOURCE_CREATE_STEPS,
  HOTCLONE_SOURCE_DELETE_STEPS,
  HOTCLONE_TERMINAL_JOB_STATUSES,
  type HotcloneJobStatus,
  type HotcloneSourceStatus,
} from "@/lib/hotclone/types"

describe("sourceStatusView", () => {
  const cases: Array<[HotcloneSourceStatus, string, string]> = [
    ["ready", "success", "Ready"],
    ["deploying", "info", "Deploying"],
    ["verifying", "info", "Checking"],
    ["stopped", "neutral", "Stopped"],
    ["degraded", "warning", "Needs attention"],
    ["error", "error", "Failed"],
    ["deleting", "neutral", "Deleting"],
  ]

  it.each(cases)("%s → %s / %s", (status, kind, label) => {
    expect(sourceStatusView(status)).toEqual({ kind, label })
  })

  it("covers every source status", () => {
    const all: Record<HotcloneSourceStatus, true> = {
      deploying: true, verifying: true, ready: true, stopped: true, degraded: true, error: true, deleting: true,
    }
    expect(cases.map((c) => c[0]).sort()).toEqual(Object.keys(all).sort())
  })

  it("shows an unknown status as neutral with its raw value", () => {
    expect(sourceStatusView("weird")).toEqual({ kind: "neutral", label: "weird" })
    expect(sourceStatusView("")).toEqual({ kind: "neutral", label: "Unknown" })
  })
})

describe("jobStatusView", () => {
  const cases: Array<[HotcloneJobStatus, string, string]> = [
    ["queued", "info", "Queued"],
    ["running", "info", "Running"],
    ["succeeded", "success", "Done"],
    ["rolling_back", "warning", "Rolling back"],
    ["rolled_back", "error", "Failed, rolled back"],
    ["failed", "error", "Failed"],
    ["rollback_failed", "error", "Failed, cleanup incomplete"],
    ["cancelled", "aborted", "Cancelled"],
  ]

  it.each(cases)("%s → %s / %s", (status, kind, label) => {
    expect(jobStatusView(status)).toEqual({ kind, label })
  })

  it("covers every job status", () => {
    const all = [...HOTCLONE_ACTIVE_JOB_STATUSES, ...HOTCLONE_TERMINAL_JOB_STATUSES].sort()
    expect(cases.map((c) => c[0]).sort()).toEqual(all)
  })

  it("shows an unknown status as neutral", () => {
    expect(jobStatusView("paused")).toEqual({ kind: "neutral", label: "paused" })
  })
})

describe("isActiveJobStatus", () => {
  it("is true only for queued, running, rolling_back", () => {
    for (const s of HOTCLONE_ACTIVE_JOB_STATUSES) expect(isActiveJobStatus(s)).toBe(true)
    for (const s of HOTCLONE_TERMINAL_JOB_STATUSES) expect(isActiveJobStatus(s)).toBe(false)
    expect(isActiveJobStatus(null)).toBe(false)
    expect(isActiveJobStatus(undefined)).toBe(false)
  })
})

describe("isBusySourceStatus", () => {
  it("is true for deploying, verifying, deleting", () => {
    expect(isBusySourceStatus("deploying")).toBe(true)
    expect(isBusySourceStatus("verifying")).toBe(true)
    expect(isBusySourceStatus("deleting")).toBe(true)
    expect(isBusySourceStatus("ready")).toBe(false)
    expect(isBusySourceStatus("stopped")).toBe(false)
    expect(isBusySourceStatus("degraded")).toBe(false)
    expect(isBusySourceStatus("error")).toBe(false)
  })
})

describe("stepLabel", () => {
  it("has a label for every step of every job kind", () => {
    const steps = [
      ...HOTCLONE_DEPLOY_STEPS,
      ...HOTCLONE_SOURCE_CREATE_STEPS,
      ...HOTCLONE_SOURCE_CONVERT_STEPS,
      ...HOTCLONE_SOURCE_DELETE_STEPS,
    ]
    for (const step of steps) {
      const label = stepLabel(step)
      expect(label).not.toContain("_")
      expect(label.length).toBeGreaterThan(0)
    }
    expect(stepLabel("clone")).toBe("Clone VMs")
    expect(stepLabel("readdress_guests")).toBe("Re-address guests")
  })

  it("falls back to a readable label", () => {
    expect(stepLabel("future_step")).toBe("Future step")
    expect(stepLabel("")).toBe("Step")
  })
})

describe("jobKindLabel", () => {
  it("names each job kind", () => {
    expect(jobKindLabel("deploy")).toBe("Deploy")
    expect(jobKindLabel("source_create")).toBe("Create source")
    expect(jobKindLabel("source_convert")).toBe("Convert existing range")
    expect(jobKindLabel("source_delete")).toBe("Delete source")
  })
})

describe("formatRamGb", () => {
  it("rounds to one decimal and drops .0", () => {
    expect(formatRamGb(8192)).toBe("8")
    expect(formatRamGb(6656)).toBe("6.5")
    expect(formatRamGb(1000)).toBe("1")
    expect(formatRamGb(0)).toBe("0")
  })
})
