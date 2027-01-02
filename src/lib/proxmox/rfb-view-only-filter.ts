/**
 * Server-side RFB 3.x (RFC 6143) client-to-server frame filter for strictly
 * view-only VNC sessions (e.g. cyber training exercise White Cell observers).
 *
 * Security invariants:
 * - Handshake (ProtocolVersion, SecurityType, VNC DES challenge-response,
 *   ClientInit) is parsed statefuly across arbitrary WebSocket chunk boundaries.
 * - ClientInit `shared-flag` is forced to 1 so an observer never disconnects a
 *   blue-team analyst currently attached to the same VM.
 * - Once in normal RFB message mode, ONLY read-only viewing messages pass
 *   through: SetPixelFormat (0), SetEncodings (2), FramebufferUpdateRequest (3),
 *   EnableContinuousUpdates (150), ClientFence (248).
 * - SetEncodings never advertises the xvp pseudo-encoding (-309), so the
 *   server never enables xvp power control for the observer.
 * - Interactive / mutating messages are silently dropped: KeyEvent (4),
 *   PointerEvent (5), ClientCutText (6), xvp (250), SetDesktopSize (251),
 *   QEMU Extended Key Event (255, sub=0).
 * - Any unknown message type fails closed (sets `fatalError` so the WS proxy
 *   closes the socket instead of forwarding unparsed bytes upstream).
 */

export type RfbFilterOutput = {
  /** Safe chunks to forward upstream to Proxmox VNC. */
  forward: Buffer[]
  /** Number of interactive client messages dropped in this push. */
  droppedCount: number
  /** Non-null when an unsupported/malformed message triggers fail-closed close. */
  fatalError: string | null
}

type Phase =
  | "version"
  | "security_type"
  | "vnc_auth"
  | "client_init"
  | "normal"
  | "closed"

const MAX_BUFFER_BYTES = 2 * 1024 * 1024
const XVP_PSEUDO_ENCODING = -309

export class RfbViewOnlyFilter {
  private phase: Phase = "version"
  private buf: Buffer = Buffer.alloc(0)
  private totalDropped = 0

  get droppedMessages(): number {
    return this.totalDropped
  }

  get currentPhase(): Phase {
    return this.phase
  }

  push(chunk: Buffer): RfbFilterOutput {
    const forward: Buffer[] = []
    let droppedCount = 0

    if (this.phase === "closed") {
      return { forward, droppedCount, fatalError: "RFB filter already closed" }
    }

    this.buf = this.buf.length === 0 ? Buffer.from(chunk) : Buffer.concat([this.buf, chunk])
    if (this.buf.length > MAX_BUFFER_BYTES) {
      this.phase = "closed"
      this.buf = Buffer.alloc(0)
      return { forward, droppedCount, fatalError: "RFB client buffer exceeded safety limit" }
    }

    while (this.buf.length > 0) {
      if (this.phase === "version") {
        if (this.buf.length < 12) break
        const ver = this.buf.subarray(0, 12)
        const text = ver.toString("ascii")
        if (!/^RFB \d{3}\.\d{3}\n$/.test(text)) {
          this.phase = "closed"
          this.buf = Buffer.alloc(0)
          return { forward, droppedCount, fatalError: "Invalid RFB protocol version header" }
        }
        forward.push(Buffer.from(ver))
        this.buf = this.buf.subarray(12)
        // RFB 3.7 / 3.8 clients send a 1-byte SecurityType selection next.
        // RFB 3.3 skips SecurityType selection and goes straight to auth/init.
        const minor = parseInt(text.slice(8, 11), 10)
        this.phase = minor >= 7 ? "security_type" : "vnc_auth"
        continue
      }

      if (this.phase === "security_type") {
        if (this.buf.length < 1) break
        const secType = this.buf[0]!
        if (secType !== 1 && secType !== 2) {
          this.phase = "closed"
          this.buf = Buffer.alloc(0)
          return {
            forward,
            droppedCount,
            fatalError: `Unsupported RFB security type ${secType} in view-only proxy`,
          }
        }
        forward.push(Buffer.from([secType]))
        this.buf = this.buf.subarray(1)
        this.phase = secType === 2 ? "vnc_auth" : "client_init"
        continue
      }

      if (this.phase === "vnc_auth") {
        if (this.buf.length < 16) break
        forward.push(Buffer.from(this.buf.subarray(0, 16)))
        this.buf = this.buf.subarray(16)
        this.phase = "client_init"
        continue
      }

      if (this.phase === "client_init") {
        if (this.buf.length < 1) break
        // Force shared-flag = 1 so white-cell viewers never kick blue-team users.
        forward.push(Buffer.from([1]))
        this.buf = this.buf.subarray(1)
        this.phase = "normal"
        continue
      }

      // Normal RFB client-to-server message loop
      const msgType = this.buf[0]!

      switch (msgType) {
        case 0: {
          // SetPixelFormat: fixed 20 bytes
          if (this.buf.length < 20) return { forward, droppedCount, fatalError: null }
          forward.push(Buffer.from(this.buf.subarray(0, 20)))
          this.buf = this.buf.subarray(20)
          break
        }
        case 2: {
          // SetEncodings: 4 + 4 * numEncodings
          if (this.buf.length < 4) return { forward, droppedCount, fatalError: null }
          const count = this.buf.readUInt16BE(2)
          const total = 4 + count * 4
          if (this.buf.length < total) return { forward, droppedCount, fatalError: null }
          const kept: Buffer[] = []
          for (let off = 4; off < total; off += 4) {
            if (this.buf.readInt32BE(off) !== XVP_PSEUDO_ENCODING) kept.push(this.buf.subarray(off, off + 4))
          }
          const header = Buffer.from(this.buf.subarray(0, 4))
          header.writeUInt16BE(kept.length, 2)
          forward.push(Buffer.concat([header, ...kept]))
          this.buf = this.buf.subarray(total)
          break
        }
        case 3: {
          // FramebufferUpdateRequest: fixed 10 bytes
          if (this.buf.length < 10) return { forward, droppedCount, fatalError: null }
          forward.push(Buffer.from(this.buf.subarray(0, 10)))
          this.buf = this.buf.subarray(10)
          break
        }
        case 4: {
          // KeyEvent: fixed 8 bytes — DROP
          if (this.buf.length < 8) return { forward, droppedCount, fatalError: null }
          this.buf = this.buf.subarray(8)
          droppedCount++
          this.totalDropped++
          break
        }
        case 5: {
          // PointerEvent: fixed 6 bytes — DROP
          if (this.buf.length < 6) return { forward, droppedCount, fatalError: null }
          this.buf = this.buf.subarray(6)
          droppedCount++
          this.totalDropped++
          break
        }
        case 6: {
          // ClientCutText: 8 + length (negative int32 length = extended clipboard) — DROP
          if (this.buf.length < 8) return { forward, droppedCount, fatalError: null }
          const rawLen = this.buf.readInt32BE(4)
          const bodyLen = rawLen < 0 ? -rawLen : rawLen
          if (bodyLen > MAX_BUFFER_BYTES) {
            this.phase = "closed"
            this.buf = Buffer.alloc(0)
            return { forward, droppedCount, fatalError: "ClientCutText frame exceeds limit" }
          }
          const total = 8 + bodyLen
          if (this.buf.length < total) return { forward, droppedCount, fatalError: null }
          this.buf = this.buf.subarray(total)
          droppedCount++
          this.totalDropped++
          break
        }
        case 150: {
          // EnableContinuousUpdates: fixed 10 bytes — ALLOW
          if (this.buf.length < 10) return { forward, droppedCount, fatalError: null }
          forward.push(Buffer.from(this.buf.subarray(0, 10)))
          this.buf = this.buf.subarray(10)
          break
        }
        case 248: {
          // ClientFence (TigerVNC / noVNC): 1 + 3 pad + 4 flags + 1 len + len bytes — ALLOW
          if (this.buf.length < 9) return { forward, droppedCount, fatalError: null }
          const len = this.buf[8]!
          const total = 9 + len
          if (this.buf.length < total) return { forward, droppedCount, fatalError: null }
          forward.push(Buffer.from(this.buf.subarray(0, total)))
          this.buf = this.buf.subarray(total)
          break
        }
        case 250: {
          // xvp (shutdown / reboot / reset): fixed 4 bytes — DROP
          if (this.buf.length < 4) return { forward, droppedCount, fatalError: null }
          this.buf = this.buf.subarray(4)
          droppedCount++
          this.totalDropped++
          break
        }
        case 251: {
          // SetDesktopSize: 8 + 16 * numScreens — DROP so observer cannot resize blue's display
          if (this.buf.length < 8) return { forward, droppedCount, fatalError: null }
          const numScreens = this.buf[6]!
          const total = 8 + numScreens * 16
          if (this.buf.length < total) return { forward, droppedCount, fatalError: null }
          this.buf = this.buf.subarray(total)
          droppedCount++
          this.totalDropped++
          break
        }
        case 255: {
          // QEMU Client Message: byte 1 is subtype
          if (this.buf.length < 2) return { forward, droppedCount, fatalError: null }
          const subtype = this.buf[1]!
          if (subtype === 0) {
            // QEMU Extended Key Event: fixed 12 bytes — DROP
            if (this.buf.length < 12) return { forward, droppedCount, fatalError: null }
            this.buf = this.buf.subarray(12)
            droppedCount++
            this.totalDropped++
            break
          }
          this.phase = "closed"
          this.buf = Buffer.alloc(0)
          return {
            forward,
            droppedCount,
            fatalError: `Blocked QEMU RFB submessage ${subtype} in view-only session`,
          }
        }
        default: {
          // Fail closed on any unknown RFB client message type.
          this.phase = "closed"
          this.buf = Buffer.alloc(0)
          return {
            forward,
            droppedCount,
            fatalError: `Blocked unsupported RFB client message type ${msgType} in view-only session`,
          }
        }
      }
    }

    return { forward, droppedCount, fatalError: null }
  }
}
