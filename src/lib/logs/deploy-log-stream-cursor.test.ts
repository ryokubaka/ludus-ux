import { describe, expect, it } from "vitest"
import {
  buildDeployLogStreamUrl,
  DEPLOY_LOG_ROTATE_COMMENT,
  formatDeployLogStreamCursor,
  isDeployLogRotateFrame,
  parseDeployLogStreamCursor,
  parseStreamOffsetParam,
} from "@/lib/logs/deploy-log-stream-cursor"

describe("deploy-log-stream-cursor", () => {
  it("parses non-negative integer offsets safely", () => {
    expect(parseStreamOffsetParam(null)).toBe(0)
    expect(parseStreamOffsetParam("")).toBe(0)
    expect(parseStreamOffsetParam("-5")).toBe(0)
    expect(parseStreamOffsetParam("abc")).toBe(0)
    expect(parseStreamOffsetParam("12.5")).toBe(0)
    expect(parseStreamOffsetParam("0")).toBe(0)
    expect(parseStreamOffsetParam("42")).toBe(42)
    expect(parseStreamOffsetParam(" 128 ")).toBe(128)
  })

  it("formats and parses SSE id cursors", () => {
    const formatted = formatDeployLogStreamCursor({ ludusOffset: 120, goadOffset: 15 })
    expect(formatted).toBe("120:15")
    expect(parseDeployLogStreamCursor(formatted)).toEqual({ ludusOffset: 120, goadOffset: 15 })
    expect(parseDeployLogStreamCursor("0:0")).toEqual({ ludusOffset: 0, goadOffset: 0 })
    expect(parseDeployLogStreamCursor("bad")).toBeNull()
    expect(parseDeployLogStreamCursor("-1:2")).toBeNull()
    expect(parseDeployLogStreamCursor("1:2:3")).toBeNull()
  })

  it("detects rotate comment frames", () => {
    expect(isDeployLogRotateFrame(DEPLOY_LOG_ROTATE_COMMENT)).toBe(true)
    expect(isDeployLogRotateFrame(": rotate\r")).toBe(true)
    expect(isDeployLogRotateFrame(": ping")).toBe(false)
    expect(isDeployLogRotateFrame(": ok")).toBe(false)
  })

  it("builds initial, snapshot, and cursor-resumed stream URLs", () => {
    const freshSnapshot = buildDeployLogStreamUrl("https://lux.local", {
      rangeId: "HCGLZIBJ",
      snapshotStart: true,
      cursor: null,
    })
    expect(freshSnapshot).toBe("https://lux.local/api/logs/stream?rangeId=HCGLZIBJ&snapshotStart=true")

    const freshBacklog = buildDeployLogStreamUrl("https://lux.local", {
      rangeId: "HCGLZIBJ",
      snapshotStart: false,
      cursor: null,
    })
    expect(freshBacklog).toBe("https://lux.local/api/logs/stream?rangeId=HCGLZIBJ")

    const resumed = buildDeployLogStreamUrl("https://lux.local", {
      rangeId: "HCGLZIBJ",
      snapshotStart: true,
      cursor: { ludusOffset: 340, goadOffset: 18 },
      wasDeploying: true,
    })
    expect(resumed).toBe(
      "https://lux.local/api/logs/stream?rangeId=HCGLZIBJ&ludusOffset=340&goadOffset=18&wasDeploying=true",
    )
    expect(resumed).not.toContain("snapshotStart")

    const adminScoped = buildDeployLogStreamUrl("https://lux.local", {
      rangeId: "admin-shared",
      snapshotStart: false,
      adminScope: true,
    })
    expect(adminScoped).toBe("https://lux.local/api/logs/stream?rangeId=admin-shared&adminScope=1")
  })
})
