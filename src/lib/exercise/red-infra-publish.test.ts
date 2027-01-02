import { createHash, randomBytes } from "node:crypto"
import { describe, expect, it, vi } from "vitest"
import { GUEST_EXEC_INPUT_MAX } from "@/lib/proxmox/proxmox-guest-agent"

const guest = vi.hoisted(() => ({ run: vi.fn() }))

vi.mock("@/lib/exercise/guest-exec-json", () => ({
  execGuestPythonJson: (...args: unknown[]) => guest.run(...args),
}))

vi.mock("@/lib/exercise/store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/exercise/store")>()),
  listExerciseVms: () => [
    { proxmoxId: 101, name: "kali01", roleTag: "kali", cell: "red" },
    { proxmoxId: 102, name: "cdn01", roleTag: "redirector", cell: "red" },
  ],
}))

import { publishPayloadArtifact } from "@/lib/exercise/red-infra"
import type { ExerciseSlot } from "@/lib/exercise/types"

const slot = { id: "slot-1", exerciseId: "ex-1" } as ExerciseSlot

describe("publishPayloadArtifact", () => {
  it("copies a payload in writes that Proxmox accepts", async () => {
    const payload = randomBytes(300 * 1024 + 17)
    const sha256 = createHash("sha256").update(payload).digest("hex")
    const written = Buffer.alloc(payload.length)
    let writes = 0

    guest.run.mockImplementation(async (vmid: number, _script: string, input: Record<string, unknown>) => {
      expect(JSON.stringify(input).length).toBeLessThanOrEqual(GUEST_EXEC_INPUT_MAX)
      if (vmid === 101 && "length" in input) {
        const from = Number(input.offset)
        const chunk = payload.subarray(from, from + Number(input.length))
        return { ok: true, data: { data: chunk.toString("base64"), size: payload.length } }
      }
      if (vmid === 101) {
        const manifest = {
          id: "art1",
          slotId: "slot-1",
          createdAt: 1,
          listenerName: "edge",
          files: [{ name: "beacon.exe", size: payload.length, sha256 }],
        }
        return { ok: true, data: { manifest } }
      }
      if ("data" in input) {
        writes++
        Buffer.from(String(input.data), "base64").copy(written, Number(input.offset))
        return { ok: true, data: {} }
      }
      if ("expectedSize" in input) return { ok: true, data: { size: payload.length, sha256 } }
      return { ok: true, data: {} }
    })

    const result = await publishPayloadArtifact(slot, { artifactId: "art1", fileName: "beacon.exe" })

    expect(result).toMatchObject({ ok: true, size: payload.length })
    expect(written.equals(payload)).toBe(true)
    expect(writes).toBeGreaterThan(1)
  })
})
