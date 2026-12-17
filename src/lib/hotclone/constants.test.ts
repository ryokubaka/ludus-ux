import { readFileSync } from "node:fs"
import path from "node:path"
import { describe, expect, it } from "vitest"
import {
  HOTCLONE_ALLOWED_NIC_MODELS,
  HOTCLONE_DEFAULT_REPO,
  HOTCLONE_MAX_TAG,
  HOTCLONE_MIN_TAG,
  HOTCLONE_SOURCE_RANGE_ID,
  HOTCLONE_TARGET_RANGE_ID,
  HOTCLONE_VMID_MAX,
  HOTCLONE_VMID_MIN,
} from "@/lib/hotclone/constants"
import { isHotcloneTagAllowed } from "@/lib/hotclone/plugin-tags"

const helper = readFileSync(path.join(process.cwd(), "scripts/lux-host/lux-host"), "utf8")

/** `NAME=value` or `NAME="value"` at the start of a line in the helper. Undefined when absent. */
function helperConstant(name: string): string | undefined {
  const match = new RegExp(`^${name}=(?:"([^"\\n]*)"|([^\\s#]+))`, "m").exec(helper)
  return match ? (match[1] ?? match[2]) : undefined
}

describe("Hot Clone constants", () => {
  it("accepts 0.2.x and refuses older and breaking tags", () => {
    expect(isHotcloneTagAllowed(HOTCLONE_MIN_TAG)).toBe(true)
    expect(isHotcloneTagAllowed("v0.2.1")).toBe(true)
    expect(isHotcloneTagAllowed("v0.2.99")).toBe(true)
    expect(isHotcloneTagAllowed("v0.1.0")).toBe(false)
    expect(isHotcloneTagAllowed(HOTCLONE_MAX_TAG)).toBe(false)
    expect(isHotcloneTagAllowed("v1.0.0")).toBe(false)
    expect(isHotcloneTagAllowed("main")).toBe(false)
    expect(helper).not.toContain("HC_PINS=")
    expect(helper).not.toContain("HC_PIN_REFS=")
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
  it("HC_TAG_MIN and HC_TAG_MAX equal the TypeScript bounds", () => {
    expect(helperConstant("HC_TAG_MIN")).toBe(HOTCLONE_MIN_TAG)
    expect(helperConstant("HC_TAG_MAX")).toBe(HOTCLONE_MAX_TAG)
  })

  it("HC_DEFAULT_REPO equals HOTCLONE_DEFAULT_REPO", () => {
    expect(helperConstant("HC_DEFAULT_REPO")).toBe(HOTCLONE_DEFAULT_REPO)
  })

  it("HC_VMID_MIN equals HOTCLONE_VMID_MIN", () => {
    expect(Number(helperConstant("HC_VMID_MIN"))).toBe(HOTCLONE_VMID_MIN)
  })

  it("HC_VMID_MAX equals HOTCLONE_VMID_MAX", () => {
    expect(Number(helperConstant("HC_VMID_MAX"))).toBe(HOTCLONE_VMID_MAX)
  })
})
