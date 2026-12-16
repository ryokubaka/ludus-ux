import { readFileSync } from "node:fs"
import path from "node:path"
import { describe, expect, it } from "vitest"
import {
  HOTCLONE_ALLOWED_NIC_MODELS,
  HOTCLONE_DEFAULT_REPO,
  HOTCLONE_DEFAULT_TAG,
  HOTCLONE_PIN_REFS,
  HOTCLONE_PINS,
  HOTCLONE_SOURCE_RANGE_ID,
  HOTCLONE_TARGET_RANGE_ID,
  HOTCLONE_VMID_MAX,
  HOTCLONE_VMID_MIN,
} from "@/lib/hotclone/constants"

const helper = readFileSync(path.join(process.cwd(), "scripts/lux-host/lux-host"), "utf8")

/** `NAME=value` or `NAME="value"` at the start of a line in the helper. Undefined when absent. */
function helperConstant(name: string): string | undefined {
  const match = new RegExp(`^${name}=(?:"([^"\\n]*)"|([^\\s#]+))`, "m").exec(helper)
  return match ? (match[1] ?? match[2]) : undefined
}

/**
 * Slice A adds the HC_* constants to the helper. Until the helper has them these
 * four checks are reported as todo. They run from the commit that adds HC_PINS.
 */
const helperIt = helperConstant("HC_PINS") === undefined ? it.todo : it

describe("Hot Clone constants", () => {
  it("pins the default tag to a full commit", () => {
    expect(HOTCLONE_PINS[HOTCLONE_DEFAULT_TAG]).toMatch(/^[0-9a-f]{40}$/)
    for (const [tag, commit] of Object.entries(HOTCLONE_PINS)) {
      expect(tag).toMatch(/^v[0-9]{1,4}\.[0-9]{1,4}\.[0-9]{1,4}$/)
      expect(commit).toMatch(/^[0-9a-f]{40}$/)
    }
  })

  it("keeps the VMID band inside the Proxmox range and away from Ludus", () => {
    expect(HOTCLONE_VMID_MIN).toBe(800000)
    expect(HOTCLONE_VMID_MAX).toBe(899999)
    expect(HOTCLONE_VMID_MIN).toBeLessThan(HOTCLONE_VMID_MAX)
  })

  it("separates source range IDs from ordinary target range IDs", () => {
    expect(HOTCLONE_SOURCE_RANGE_ID.test("HC1A2B3C")).toBe(true)
    expect(HOTCLONE_SOURCE_RANGE_ID.test("HC1a2b3c")).toBe(false)
    expect(HOTCLONE_SOURCE_RANGE_ID.test("HC1A2B3")).toBe(false)
    expect(HOTCLONE_SOURCE_RANGE_ID.test("XHC1A2B3C")).toBe(false)
    expect(HOTCLONE_TARGET_RANGE_ID.test("LAB7")).toBe(true)
    expect(HOTCLONE_TARGET_RANGE_ID.test("alice-GOAD-Mini_2")).toBe(true)
    expect(HOTCLONE_TARGET_RANGE_ID.test("7LAB")).toBe(false)
    expect(HOTCLONE_TARGET_RANGE_ID.test("a")).toBe(false)
    expect(HOTCLONE_TARGET_RANGE_ID.test("a".repeat(33))).toBe(false)
    expect(HOTCLONE_TARGET_RANGE_ID.test("lab 7")).toBe(false)
  })

  it("lists the NIC models the helper accepts", () => {
    expect([...HOTCLONE_ALLOWED_NIC_MODELS]).toEqual(["virtio", "e1000", "e1000e", "rtl8139", "vmxnet3"])
  })
})

describe("Hot Clone constants match scripts/lux-host/lux-host", () => {
  helperIt("HC_PIN_REFS equals HOTCLONE_PIN_REFS", () => {
    const refs = Object.fromEntries(
      (helperConstant("HC_PIN_REFS") ?? "")
        .split(/\s+/)
        .filter(Boolean)
        .map((pair) => pair.split("=") as [string, string]),
    )
    expect(refs).toEqual({ ...HOTCLONE_PIN_REFS })
  })

  helperIt("HC_PINS equals HOTCLONE_PINS", () => {
    const pins = Object.fromEntries(
      (helperConstant("HC_PINS") ?? "")
        .split(/\s+/)
        .filter(Boolean)
        .map((pair) => pair.split("=") as [string, string]),
    )
    expect(pins).toEqual({ ...HOTCLONE_PINS })
  })

  helperIt("HC_DEFAULT_REPO equals HOTCLONE_DEFAULT_REPO", () => {
    expect(helperConstant("HC_DEFAULT_REPO")).toBe(HOTCLONE_DEFAULT_REPO)
  })

  helperIt("HC_VMID_MIN equals HOTCLONE_VMID_MIN", () => {
    expect(Number(helperConstant("HC_VMID_MIN"))).toBe(HOTCLONE_VMID_MIN)
  })

  helperIt("HC_VMID_MAX equals HOTCLONE_VMID_MAX", () => {
    expect(Number(helperConstant("HC_VMID_MAX"))).toBe(HOTCLONE_VMID_MAX)
  })
})
