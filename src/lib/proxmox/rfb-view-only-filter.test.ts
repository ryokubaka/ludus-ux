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

  it("forwards EnableContinuousUpdates (type 150, 10 bytes) unchanged", () => {
    const filter = new RfbViewOnlyFilter()
    performHandshake(filter, 1)
    const ecu = Buffer.from([150, 1, 0, 0, 0, 0, 0x04, 0x00, 0x03, 0x00])
    const fbUpdateReq = Buffer.alloc(10)
    fbUpdateReq[0] = 3
    const res = filter.push(Buffer.concat([ecu, fbUpdateReq]))
    expect(res.fatalError).toBeNull()
    expect(res.droppedCount).toBe(0)
    expect(Buffer.concat(res.forward)).toEqual(Buffer.concat([ecu, fbUpdateReq]))
  })

  it("drops a 4-byte xvp reset (type 250) and keeps parsing the next message", () => {
    const filter = new RfbViewOnlyFilter()
    performHandshake(filter, 1)
    // RFC 6143 §7.5.9 / xvp extension: type 250, pad, version 1, code 4 (reset)
    const xvpReset = Buffer.from([250, 0, 1, 4])
    const pointerEvent = Buffer.from([5, 1, 0, 100, 0, 200])
    const res = filter.push(Buffer.concat([xvpReset, pointerEvent]))
    expect(res.fatalError).toBeNull()
    expect(res.droppedCount).toBe(2)
    expect(res.forward).toEqual([])
  })

  it("strips the xvp pseudo-encoding (-309) from SetEncodings and fixes the count", () => {
    const filter = new RfbViewOnlyFilter()
    performHandshake(filter, 1)
    const encodings = [0 /* Raw */, -309 /* xvp */, -223 /* DesktopSize */]
    const msg = Buffer.alloc(4 + encodings.length * 4)
    msg[0] = 2
    msg.writeUInt16BE(encodings.length, 2)
    encodings.forEach((e, i) => msg.writeInt32BE(e, 4 + i * 4))

    const res = filter.push(msg)
    expect(res.fatalError).toBeNull()
    const out = Buffer.concat(res.forward)
    expect(out[0]).toBe(2)
    expect(out.readUInt16BE(2)).toBe(2)
    expect(out.length).toBe(4 + 8)
    expect([out.readInt32BE(4), out.readInt32BE(8)]).toEqual([0, -223])
  })

  it("fails closed on unknown RFB message types", () => {
    const filter = new RfbViewOnlyFilter()
    performHandshake(filter, 1)
    const res = filter.push(Buffer.from([99, 1, 2, 3]))
    expect(res.fatalError).toMatch(/unsupported RFB client message type 99/i)
    expect(filter.currentPhase).toBe("closed")
  })
})
