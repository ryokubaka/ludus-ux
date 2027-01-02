/** WebSocket proxy between the browser's noVNC client and Proxmox vncwebsocket. */
import type http from "http"
import type { Duplex } from "stream"
import { WebSocketServer, WebSocket } from "ws"
import { requestOriginAllowed } from "@/lib/core/request-origin"
import { consumeVncSession, registerActiveVncConsole, type VncSession } from "@/lib/proxmox/vnc-token-store"
import { RfbViewOnlyFilter } from "@/lib/proxmox/rfb-view-only-filter"
import { proxmoxAuthHeaders, proxmoxTokenAuth } from "@/lib/proxmox/proxmox-auth"
import { proxmoxCreateVncProxy, proxmoxLogin } from "@/lib/proxmox/proxmox-http"
import { isLudusTlsInsecure } from "@/lib/settings/tls-insecure-env"

export const VNC_WS_PATH = "/api/vnc-ws"

/** Keyboard, pointer, and clipboard messages. A large paste still fits. */
const CLIENT_MAX_PAYLOAD = 4 * 1024 * 1024
/** Proxmox sends framebuffer data in frames far below this. */
const UPSTREAM_MAX_PAYLOAD = 32 * 1024 * 1024
const UPSTREAM_HANDSHAKE_TIMEOUT_MS = 15_000
/**
 * A browser answers a ping by itself, so an open console that nobody touches
 * stays connected. Only a peer that is gone (sleep, lost network) misses one.
 */
const HEARTBEAT_MS = 30_000

/**
 * Browsers send Origin on every WebSocket handshake and do not apply CORS to
 * it. Use the same rule as a mutating API request, so nginx on any published
 * port and plain HTTP on :3000 both work. A client with no Origin header is not
 * a browser page and still needs the one-time token.
 */
export function vncUpgradeOriginAllowed(headers: http.IncomingHttpHeaders): boolean {
  return requestOriginAllowed({
    method: "POST",
    headers: {
      get: (name: string) => {
        const value = headers[name.toLowerCase()]
        return Array.isArray(value) ? value.join(", ") : value ?? null
      },
    } as Headers,
  })
}

/** Terminate a socket that did not answer the previous ping. */
export function keepAlive(ws: WebSocket, intervalMs = HEARTBEAT_MS): void {
  let alive = true
  ws.on("pong", () => { alive = true })
  const timer = setInterval(() => {
    if (!alive) {
      ws.terminate()
      return
    }
    alive = false
    if (ws.readyState === WebSocket.OPEN) ws.ping()
  }, intervalMs)
  timer.unref?.()
  ws.on("close", () => clearInterval(timer))
}

function rejectUpgrade(socket: Duplex, status: string): void {
  socket.on("error", () => socket.destroy())
  socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`)
}

export function attachVncUpgrade(server: http.Server): void {
  const wss = new WebSocketServer({ noServer: true, maxPayload: CLIENT_MAX_PAYLOAD })

  server.on("upgrade", (req: http.IncomingMessage, socket: Duplex, head: Buffer) => {
    const rawUrl = req.url || ""
    if (rawUrl.split("?")[0] !== VNC_WS_PATH) {
      socket.destroy()
      return
    }
    if (!vncUpgradeOriginAllowed(req.headers)) {
      console.warn("[VNC proxy] refused a WebSocket from another origin")
      rejectUpgrade(socket, "403 Forbidden")
      return
    }
    const qs = rawUrl.includes("?") ? rawUrl.slice(rawUrl.indexOf("?") + 1) : ""
    const token = new URLSearchParams(qs).get("token") || ""
    wss.handleUpgrade(req, socket, head, (clientWs) => {
      keepAlive(clientWs)
      handleVncProxy(clientWs, token)
    })
  })
}

function shouldRetryUpstream(code: number): boolean {
  // 1006 is the common "abnormal closure" seen when auth/ticket timing is off.
  return code === 1006 || code === 1002 || code === 1011
}

async function refreshUpstreamSession(session: VncSession) {
  if (!session.node || !session.vmid) return null
  if (!session.pveApiToken && (!session.pveUser || !session.pvePassword)) return null

  const auth = session.pveApiToken
    ? proxmoxTokenAuth(session.pveApiToken)
    : await proxmoxLogin(session.pveHost, session.pveUser!, session.pvePassword!)
  const vnc = await proxmoxCreateVncProxy(session.pveHost, auth, session.node, session.vmid)
  return {
    ...session,
    pveAuthCookie: auth.cookie,
    wsPath: vnc.wsPath,
    port: vnc.port,
    vncticket: vnc.ticket,
  }
}

const MAX_UPSTREAM_RETRIES = 3

/**
 * Normalise a WebSocket close code before forwarding it to another socket.
 *
 * Codes 1004, 1005, and 1006 are reserved/internal and MUST NOT appear in a
 * real close frame (the ws library throws TypeError if you try).  Map them to
 * 1011 (internal server error) so the close frame is always valid.
 */
export function safeCloseCode(code: number): number {
  if (code >= 1000 && code <= 4999 && code !== 1004 && code !== 1005 && code !== 1006) {
    return code
  }
  return 1011
}

export function handleVncProxy(clientWs: WebSocket, token: string): void {
  clientWs.on("error", (err) => {
    console.error("[VNC client error]", err.message)
  })

  if (!token) {
    clientWs.close(4001, "No token provided")
    return
  }

  const session = consumeVncSession(token)
  if (!session) {
    clientWs.close(4001, "Invalid or expired session token")
    return
  }

  const { pveHost, node, vmid, viewOnly } = session
  console.log(`[VNC proxy] new session — host=${pveHost} node=${node ?? "?"} vmid=${vmid ?? "?"} viewOnly=${!!viewOnly} canRefresh=${!!((session.pveApiToken || (session.pveUser && session.pvePassword)) && node && vmid)}`)

  let currentSession = session
  let upstreamWs: WebSocket | null = null
  let retryCount = 0
  let revoked = false
  const rfbFilter = viewOnly ? new RfbViewOnlyFilter() : null
  // A client that leaves (or is revoked by PAUSEX) during a backoff or ticket
  // refresh must not get a fresh upstream that nothing would ever close.
  const clientGone = () => revoked || clientWs.readyState !== WebSocket.OPEN

  const unregisterConsole = registerActiveVncConsole({
    username: session.username,
    vmid: session.vmid,
    exerciseId: session.exerciseId,
    exerciseCell: session.exerciseCell,
    exerciseUser: session.exerciseUser,
    participantSession: session.participantSession,
    close: (code, reason) => {
      revoked = true
      console.log(`[VNC proxy] revoking active console — user=${session.username} vmid=${vmid ?? "?"} reason=${reason}`)
      if (clientWs.readyState === WebSocket.OPEN || clientWs.readyState === WebSocket.CONNECTING) {
        clientWs.close(safeCloseCode(code), reason)
      }
      if (upstreamWs && upstreamWs.readyState < 2) {
        upstreamWs.close()
      }
    },
  })

  const connectUpstream = (targetSession: typeof currentSession) => {
    const upstreamUrl =
      `wss://${targetSession.pveHost}:8006${targetSession.wsPath}?port=${targetSession.port}&vncticket=${encodeURIComponent(targetSession.vncticket)}`
    console.log(`[VNC upstream] connecting → ${targetSession.pveHost}:8006${targetSession.wsPath} (attempt ${retryCount + 1}/${MAX_UPSTREAM_RETRIES + 1})`)
    const ws = new WebSocket(upstreamUrl, {
      headers: targetSession.pveApiToken
        ? proxmoxAuthHeaders(proxmoxTokenAuth(targetSession.pveApiToken))
        : { Cookie: `PVEAuthCookie=${targetSession.pveAuthCookie}` },
      rejectUnauthorized: !isLudusTlsInsecure(),
      maxPayload: UPSTREAM_MAX_PAYLOAD,
      handshakeTimeout: UPSTREAM_HANDSHAKE_TIMEOUT_MS,
    })
    upstreamWs = ws

    let opened = false
    ws.on("open", () => {
      opened = true
      retryCount = 0  // reset on successful connect so future drops can retry too
      console.log(`[VNC upstream] connected — host=${targetSession.pveHost} node=${targetSession.node ?? "?"} vmid=${targetSession.vmid ?? "?"}`)
    })

    ws.on("message", (data, isBinary) => {
      if (clientWs.readyState === WebSocket.OPEN) {
        clientWs.send(data, { binary: isBinary })
      }
    })

    ws.on("close", async (code, reason) => {
      if (clientGone()) return
      if (!opened && retryCount < MAX_UPSTREAM_RETRIES && shouldRetryUpstream(code)) {
        retryCount++
        // Exponential backoff: 300 ms, 600 ms, 1200 ms
        const backoffMs = 300 * Math.pow(2, retryCount - 1)
        console.log(`[VNC upstream] connection failed (code ${code}), retry ${retryCount}/${MAX_UPSTREAM_RETRIES} in ${backoffMs}ms`)
        await new Promise((r) => setTimeout(r, backoffMs))
        if (clientGone()) return
        try {
          const refreshed = await refreshUpstreamSession(currentSession)
          if (clientGone()) return
          if (refreshed) {
            console.log(`[VNC upstream] session refreshed — new ticket obtained for ${currentSession.pveHost}`)
            currentSession = refreshed
            connectUpstream(currentSession)
            return
          } else {
            console.warn(`[VNC upstream] session refresh returned null — missing pveUser/pvePassword/node/vmid, cannot re-authenticate`)
          }
        } catch (err) {
          console.error("[VNC upstream refresh error]", (err as Error).message)
        }
      }
      if (clientWs.readyState === WebSocket.OPEN) {
        clientWs.close(safeCloseCode(code), reason)
      }
    })

    ws.on("error", (err) => {
      // Errors (e.g. 401) always precede a close event — log here, let the
      // close handler decide whether to retry or close the client socket.
      // A client that left mid-handshake aborts it, which is not an error.
      if (!clientGone()) console.error(`[VNC upstream error] host=${targetSession.pveHost}:`, err.message)
    })
  }

  clientWs.on("message", (data, isBinary) => {
    if (upstreamWs?.readyState !== WebSocket.OPEN) return
    if (!rfbFilter) {
      upstreamWs.send(data, { binary: isBinary })
      return
    }
    const buf = Buffer.isBuffer(data)
      ? data
      : Array.isArray(data)
        ? Buffer.concat(data)
        : Buffer.from(data as ArrayBuffer)
    const filtered = rfbFilter.push(buf)
    for (const chunk of filtered.forward) {
      if (upstreamWs.readyState === WebSocket.OPEN) {
        upstreamWs.send(chunk, { binary: true })
      }
    }
    if (filtered.fatalError) {
      console.warn(`[VNC proxy] view-only RFB filter closed session vmid=${vmid ?? "?"}: ${filtered.fatalError}`)
      if (clientWs.readyState === WebSocket.OPEN) {
        clientWs.close(4003, "View-only console rejected interactive/unsupported RFB message")
      }
      if (upstreamWs.readyState < 2) upstreamWs.close()
    }
  })

  connectUpstream(currentSession)

  clientWs.on("close", (code) => {
    unregisterConsole()
    console.log(`[VNC proxy] client disconnected (code ${code}) — host=${pveHost} node=${node ?? "?"} vmid=${vmid ?? "?"}`)
    if (upstreamWs && upstreamWs.readyState < 2) upstreamWs.close()
  })
}
