import { EventEmitter } from "node:events"
import http from "node:http"
import type { AddressInfo } from "node:net"
import type net from "node:net"
import type { Client as SSHClient } from "ssh2"
import { WebSocket } from "ws"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const proxmox = vi.hoisted(() => ({ login: vi.fn(), create: vi.fn() }))
vi.mock("@/lib/proxmox/proxmox-http", () => ({
  proxmoxLogin: proxmox.login,
  proxmoxCreateVncProxy: proxmox.create,
}))

import { storeVncSession } from "@/lib/proxmox/vnc-token-store"
import { bridgeAdminSocket } from "./admin-tunnel"
import { attachVncUpgrade, keepAlive, safeCloseCode, vncUpgradeOriginAllowed } from "./vnc-proxy"

describe("console WebSocket origin", () => {
  it("accepts the nginx and plain HTTP deployments", () => {
    expect(vncUpgradeOriginAllowed({ host: "lux.example", origin: "https://lux.example" })).toBe(true)
    // nginx forwards the port of an 8443:443 mapping in Host.
    expect(vncUpgradeOriginAllowed({ host: "lux.example:8443", origin: "https://lux.example:8443" })).toBe(true)
    expect(vncUpgradeOriginAllowed({ host: "localhost:3000", origin: "http://localhost:3000" })).toBe(true)
    // An outer proxy that drops the port: the browser's own header decides.
    expect(
      vncUpgradeOriginAllowed({ host: "lux.example", origin: "https://lux.example:8443", "sec-fetch-site": "same-origin" }),
    ).toBe(true)
    expect(vncUpgradeOriginAllowed({ host: "lux.example" })).toBe(true)
  })

  it("rejects another site, another port, and an opaque origin", () => {
    expect(vncUpgradeOriginAllowed({ host: "lux.example", origin: "https://evil.example" })).toBe(false)
    expect(vncUpgradeOriginAllowed({ host: "lux.example", origin: "https://lux.example:8006" })).toBe(false)
    expect(vncUpgradeOriginAllowed({ host: "lux.example", origin: "null" })).toBe(false)
    expect(
      vncUpgradeOriginAllowed({ host: "lux.example", origin: "https://lux.example", "sec-fetch-site": "same-site" }),
    ).toBe(false)
  })
})

describe("console WebSocket upgrade", () => {
  let server: http.Server
  let port: number
  const clients: WebSocket[] = []

  beforeEach(async () => {
    vi.clearAllMocks()
    server = http.createServer()
    attachVncUpgrade(server)
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r))
    port = (server.address() as AddressInfo).port
  })
  afterEach(async () => {
    for (const ws of clients.splice(0)) ws.terminate()
    await new Promise((r) => server.close(r))
  })

  function open(path: string, origin: string) {
    const ws = new WebSocket(`ws://127.0.0.1:${port}${path}`, { origin })
    clients.push(ws)
    ws.on("error", () => {})
    return ws
  }
  const status = (ws: WebSocket) =>
    new Promise<number>((r) => ws.on("unexpected-response", (_req, res) => r(res.statusCode ?? 0)))
  const closed = (ws: WebSocket) => new Promise<number>((r) => ws.on("close", (code) => r(code)))
  const session = () =>
    storeVncSession({
      username: "alice",
      // Nothing listens on 127.0.0.9:8006, so every connect attempt fails at once.
      pveHost: "127.0.0.9",
      wsPath: "/x",
      port: "5900",
      vncticket: "t",
      pveAuthCookie: "c",
      pveUser: "alice@pam",
      pvePassword: "p",
      node: "pve",
      vmid: "100",
    })

  it("answers 403 to a cross-origin page and leaves the token unused", async () => {
    const token = session()
    expect(await status(open(`/api/vnc-ws?token=${token}`, "https://evil.example"))).toBe(403)
    expect(proxmox.login).not.toHaveBeenCalled()
  })

  it("closes with 4001 when the token is missing or unknown", async () => {
    const origin = `http://127.0.0.1:${port}`
    expect(await closed(open("/api/vnc-ws", origin))).toBe(4001)
    expect(await closed(open("/api/vnc-ws?token=nope", origin))).toBe(4001)
  })

  it("closes a client that sends an oversized message", async () => {
    let release: (value: unknown) => void = () => {}
    proxmox.login.mockReturnValue(new Promise((r) => { release = r }))
    const ws = open(`/api/vnc-ws?token=${session()}`, `http://127.0.0.1:${port}`)
    ws.on("open", () => ws.send(Buffer.alloc(5 * 1024 * 1024)))
    expect(await closed(ws)).toBe(1009)
    release({ cookie: "c" })
  })

  it("does not open another upstream after the client leaves during a ticket refresh", async () => {
    let release: (value: unknown) => void = () => {}
    const loginStarted = new Promise<void>((started) => {
      proxmox.login.mockImplementation(() => {
        started()
        return new Promise((r) => { release = r })
      })
    })
    proxmox.create.mockResolvedValue({ wsPath: "/x", port: "5900", ticket: "t2" })
    const log = vi.spyOn(console, "log")
    const ws = open(`/api/vnc-ws?token=${session()}`, `http://127.0.0.1:${port}`)
    await loginStarted
    const gone = closed(ws)
    ws.close()
    await gone
    await vi.waitFor(() => expect(log.mock.calls.flat().join("\n")).toContain("client disconnected"))
    release({ cookie: "c" })
    await vi.waitFor(() => expect(proxmox.create).toHaveBeenCalledTimes(1))
    await new Promise((r) => setTimeout(r, 50))
    const connects = log.mock.calls.filter(([line]) => String(line).startsWith("[VNC upstream] connecting"))
    expect(connects).toHaveLength(1)
    log.mockRestore()
  })
})

describe("console WebSocket keepalive", () => {
  it("terminates a peer that stops answering and keeps one that answers", () => {
    vi.useFakeTimers()
    try {
      const peer = () =>
        Object.assign(new EventEmitter(), { readyState: WebSocket.OPEN, ping: vi.fn(), terminate: vi.fn() })
      const live = peer()
      live.ping.mockImplementation(() => live.emit("pong"))
      const dead = peer()
      keepAlive(live as unknown as WebSocket, 1000)
      keepAlive(dead as unknown as WebSocket, 1000)
      vi.advanceTimersByTime(5000)
      expect(live.terminate).not.toHaveBeenCalled()
      expect(live.ping).toHaveBeenCalledTimes(5)
      expect(dead.terminate).toHaveBeenCalled()
      live.emit("close")
      dead.emit("close")
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it("never forwards a reserved close code", () => {
    for (const code of [1004, 1005, 1006, 0, 5000]) expect(safeCloseCode(code)).toBe(1011)
    expect(safeCloseCode(4001)).toBe(4001)
  })
})

describe("admin API tunnel", () => {
  function pair() {
    const socket = Object.assign(new EventEmitter(), { destroy: vi.fn(), pipe: vi.fn() })
    const conn = Object.assign(new EventEmitter(), { end: vi.fn(), forwardOut: vi.fn() })
    bridgeAdminSocket(socket as unknown as net.Socket, conn as unknown as SSHClient)
    return { socket, conn }
  }

  it("ends the SSH session when the caller leaves before the channel opens", () => {
    const { socket, conn } = pair()
    expect(() => socket.emit("error", new Error("ECONNRESET"))).not.toThrow()
    socket.emit("close")
    expect(conn.end).toHaveBeenCalledTimes(1)
    conn.emit("ready")
    expect(conn.forwardOut).not.toHaveBeenCalled()
  })

  it("drops a channel that opens after the caller left", () => {
    const { socket, conn } = pair()
    conn.emit("ready")
    socket.emit("close")
    const stream = Object.assign(new EventEmitter(), { destroy: vi.fn(), pipe: vi.fn() })
    conn.forwardOut.mock.calls[0][4](undefined, stream)
    expect(stream.destroy).toHaveBeenCalled()
    expect(socket.pipe).not.toHaveBeenCalled()
  })

  it("closes the local socket when SSH fails or the connection closes", () => {
    const failed = pair()
    failed.conn.emit("error", new Error("auth"))
    expect(failed.socket.destroy).toHaveBeenCalled()
    const dropped = pair()
    dropped.conn.emit("close")
    expect(dropped.socket.destroy).toHaveBeenCalled()
  })
})
