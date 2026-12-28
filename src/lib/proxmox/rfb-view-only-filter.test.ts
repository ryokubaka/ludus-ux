import { describe, expect, it } from "vitest"
import { RfbViewOnlyFilter } from "@/lib/proxmox/rfb-view-only-filter"

function performHandshake(filter: RfbViewOnlyFilter, sharedFlag = 0): Buffer {
  const out: Buffer[] = []
  const ver = Buffer.from("RFB 003.008\n", "ascii")
  const secType = Buffer.from([2]) // VNC Auth
  const authResp = Buffer.alloc(16, 0xab)
  const clientInit = Buffer.from([sharedFlag])

  for (const chunk of [ver.subarray(0, 5), ver.subarray(5), secType, authResp.subarray(0, 7), authResp.subarray(7), clientInit]) {
    const res = filter.push(chunk)
    expect(res.fatalError).toBeNull()
    expect(res.droppedCount).toBe(0)
    out.push(...res.forward)
  }
  expect(filter.currentPhase).toBe("normal")
  return Buffer.concat(out)
}

describe("RfbViewOnlyFilter", () => {
  it("completes RFB 3.8 handshake across split chunks and forces shared-flag=1", () => {
    const filter = new RfbViewOnlyFilter()
    const forwarded = performHandshake(filter, 0)
    expect(forwarded.length).toBe(12 + 1 + 16 + 1)
    expect(forwarded.subarray(0, 12).toString("ascii")).toBe("RFB 003.008\n")
    // Last byte is ClientInit shared-flag: forced to 1 even though client sent 0.
    expect(forwarded[forwarded.length - 1]).toBe(1)
  })

  it("allows read-only viewing messages and drops KeyEvent, PointerEvent, ClientCutText, SetDesktopSize, and QEMU key events", () => {
    const filter = new RfbViewOnlyFilter()
    performHandshake(filter, 1)

    const setPixelFormat = Buffer.alloc(20)
    setPixelFormat[0] = 0

    const setEncodings = Buffer.alloc(4 + 8)
    setEncodings[0] = 2
    setEncodings.writeUInt16BE(2, 2) // 2 encodings

    const fbUpdateReq = Buffer.alloc(10)
    fbUpdateReq[0] = 3

    const keyEvent = Buffer.from([4, 1, 0, 0, 0, 0, 0, 0x41]) // 'A' down
    const pointerEvent = Buffer.from([5, 1, 0, 100, 0, 200]) // left click
    const cutTextBody = Buffer.from("malicious clipboard")
    const cutText = Buffer.alloc(8 + cutTextBody.length)
    cutText[0] = 6
    cutText.writeUInt32BE(cutTextBody.length, 4)
    cutTextBody.copy(cutText, 8)

    const setDesktopSize = Buffer.alloc(8 + 16)
    setDesktopSize[0] = 251
    setDesktopSize[6] = 1 // 1 screen

    const qemuExtKey = Buffer.alloc(12)
    qemuExtKey[0] = 255
    qemuExtKey[1] = 0

    const coalesced = Buffer.concat([
      setPixelFormat,
      keyEvent,
      setEncodings,
      pointerEvent,
      cutText,
      setDesktopSize,
      qemuExtKey,
      fbUpdateReq,
    ])

    const res = filter.push(coalesced)
    expect(res.fatalError).toBeNull()
    expect(res.droppedCount).toBe(5)
    expect(filter.droppedMessages).toBe(5)
    expect(Buffer.concat(res.forward)).toEqual(Buffer.concat([setPixelFormat, setEncodings, fbUpdateReq]))
  })

  it("fails closed on unknown RFB message types", () => {
    const filter = new RfbViewOnlyFilter()
    performHandshake(filter, 1)
    const res = filter.push(Buffer.from([99, 1, 2, 3]))
    expect(res.fatalError).toMatch(/unsupported RFB client message type 99/i)
    expect(filter.currentPhase).toBe("closed")
  })
})
