import { EventEmitter } from "node:events"
import { mkdtempSync, rmSync } from "node:fs"
import http from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { AddressInfo } from "node:net"
import net from "node:net"
import ssh2, { type Client as SSHClient } from "ssh2"
import { WebSocket } from "ws"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const proxmox = vi.hoisted(() => ({ login: vi.fn(), create: vi.fn() }))
vi.mock("@/lib/proxmox/proxmox-http", () => ({
  proxmoxLogin: proxmox.login,
  proxmoxCreateVncProxy: proxmox.create,
}))

// Key discovery also looks in ~/.ssh, so a developer's own key would open a real tunnel.
vi.mock("@/lib/ssh/root-ssh-auth", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/ssh/root-ssh-auth")>()),
  readPrivateKey: () => null,
}))

import { revokeExerciseCellVncSessions, storeVncSession } from "@/lib/proxmox/vnc-token-store"
import { acceptsTcp, bridgeAdminSocket, defaultAdminUrl, meansTunnel, openAdminTunnel, recheckAdminUrl, startAdminTunnel } from "./admin-tunnel"
import { resetDbForTests } from "@/lib/core/db"
import { getSettings, updateSettings } from "@/lib/settings/settings-store"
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

  it("cuts off active blue consoles and revokes pending blue tokens on PAUSEX without closing white consoles", async () => {
    const releaseFns: Array<(value: unknown) => void> = []
    proxmox.login.mockImplementation(() => new Promise((r) => { releaseFns.push(r) }))

    const blueActiveToken = storeVncSession({
      username: "blue1",
      pveHost: "127.0.0.9",
      wsPath: "/x",
      port: "5900",
      vncticket: "t-blue",
      pveAuthCookie: "c",
      pveUser: "svc@pam",
      pvePassword: "p",
      node: "pve",
      vmid: "128",
      exerciseId: "ex-pause",
      exerciseCell: "blue",
    })
    const bluePendingToken = storeVncSession({
      username: "blue2",
      pveHost: "127.0.0.9",
      wsPath: "/x",
      port: "5900",
      vncticket: "t-blue-pending",
      pveAuthCookie: "c",
      node: "pve",
      vmid: "128",
      exerciseId: "ex-pause",
      exerciseCell: "blue",
    })
    const whiteActiveToken = storeVncSession({
      username: "white1",
      pveHost: "127.0.0.9",
      wsPath: "/x",
      port: "5900",
      vncticket: "t-white",
      pveAuthCookie: "c",
      pveUser: "svc@pam",
      pvePassword: "p",
      node: "pve",
      vmid: "128",
      viewOnly: true,
      exerciseId: "ex-pause",
      exerciseCell: "white",
    })

    const origin = `http://127.0.0.1:${port}`
    const blueWs = open(`/api/vnc-ws?token=${blueActiveToken}`, origin)
    const whiteWs = open(`/api/vnc-ws?token=${whiteActiveToken}`, origin)
    await Promise.all([
      new Promise<void>((res) => blueWs.once("open", res)),
      new Promise<void>((res) => whiteWs.once("open", res)),
    ])

    const blueClosed = closed(blueWs)
    const revoked = revokeExerciseCellVncSessions("ex-pause", "blue", "PAUSEX")
    expect(revoked).toEqual({ revokedTokens: 1, closedConnections: 1 })
    expect(await blueClosed).toBe(4008)
    // Pending unconsumed blue token is now rejected with 4001
    expect(await closed(open(`/api/vnc-ws?token=${bluePendingToken}`, origin))).toBe(4001)
    // White cell console stays connected!
    expect(whiteWs.readyState).toBe(WebSocket.OPEN)

    const whiteClosed = closed(whiteWs)
    whiteWs.close()
    await whiteClosed
    for (const r of releaseFns) r({ cookie: "c" })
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

describe("default admin API URL", () => {
  afterEach(() => vi.unstubAllEnvs())

  it("keeps a direct address that answers and uses the tunnel for one that does not", async () => {
    const asked: string[] = []
    const answers = (ok: boolean) => async (host: string, port: number) => {
      asked.push(`${host}:${port}`)
      return ok
    }
    expect(await defaultAdminUrl("ludus.example", answers(true))).toBe("https://ludus.example:8081")
    expect(await defaultAdminUrl("ludus.example", answers(false))).toBe("https://127.0.0.1:18081")
    expect(asked).toEqual(["ludus.example:8081", "ludus.example:8081"])
  })

  it("tells a listening port from a closed one", async () => {
    const server = http.createServer()
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r))
    const port = (server.address() as AddressInfo).port
    expect(await acceptsTcp("127.0.0.1", port)).toBe(true)
    await new Promise((r) => server.close(r))
    expect(await acceptsTcp("127.0.0.1", port)).toBe(false)
    expect(await acceptsTcp("127.0.0.1", 65_536)).toBe(false)
  })

  it("names the direct address when SSH is not configured, and never replaces a set URL", async () => {
    vi.stubEnv("LUDUS_SSH_HOST", "ludus.example")
    vi.stubEnv("PROXMOX_SSH_PASSWORD", "")
    vi.stubEnv("LUDUS_ADMIN_URL", "")
    vi.stubEnv("LUX_AUTO_ADMIN_HOST", undefined)
    await startAdminTunnel()
    expect(getSettings().ludusAdminUrl).toBe("https://ludus.example:8081")
    vi.stubEnv("LUDUS_SSH_HOST", "changed.example")
    expect(getSettings().ludusAdminUrl).toBe("https://changed.example:8081")
    vi.stubEnv("LUDUS_ADMIN_URL", "https://other.example:9443")
    await startAdminTunnel()
    expect(getSettings().ludusAdminUrl).toBe("https://other.example:9443")
  })

  it("treats only a loopback 8081 or the tunnel port as the tunnel", () => {
    for (const url of ["https://127.0.0.1:8081", "https://localhost:8081", "https://127.0.0.1:18081", "not a url"]) {
      expect(meansTunnel(url), url).toBe(true)
    }
    for (const url of ["https://localhost:9443", "https://ludus.example:8081", "https://10.0.0.5:18081"]) {
      expect(meansTunnel(url), url).toBe(false)
    }
  })

  it("goes back to the direct address when a host that was down at startup returns", async () => {
    vi.useFakeTimers()
    try {
      vi.stubEnv("LUDUS_SSH_HOST", "ludus.example")
      vi.stubEnv("LUDUS_SSH_PORT", "22")
      let up = false
      let direct = false
      const reachable = async (_host: string, port: number) => (port === 8081 ? direct : up)
      vi.stubEnv("LUDUS_ADMIN_URL", "")
      vi.stubEnv("LUX_AUTO_ADMIN_HOST", "")
      recheckAdminUrl({ everyMs: 10, checksWhileUp: 3, reachable })
      await vi.advanceTimersByTimeAsync(200)
      expect(getSettings().ludusAdminUrl).toBe("https://127.0.0.1:18081")
      up = true
      await vi.advanceTimersByTimeAsync(10)
      direct = true
      await vi.advanceTimersByTimeAsync(10)
      expect(getSettings().ludusAdminUrl).toBe("https://ludus.example:8081")

      // sshd was up at startup and Ludus opens 8081 a little later.
      direct = false
      vi.stubEnv("LUDUS_ADMIN_URL", "")
      vi.stubEnv("LUX_AUTO_ADMIN_HOST", "")
      recheckAdminUrl({ everyMs: 10, checksWhileUp: 3, reachable })
      await vi.advanceTimersByTimeAsync(20)
      direct = true
      await vi.advanceTimersByTimeAsync(10)
      expect(getSettings().ludusAdminUrl).toBe("https://ludus.example:8081")

      // sshd is up and 8081 stays closed: settle on the tunnel.
      direct = false
      vi.stubEnv("LUDUS_ADMIN_URL", "")
      vi.stubEnv("LUX_AUTO_ADMIN_HOST", "")
      recheckAdminUrl({ everyMs: 10, checksWhileUp: 3, reachable })
      await vi.advanceTimersByTimeAsync(100)
      expect(vi.getTimerCount()).toBe(0)
      expect(getSettings().ludusAdminUrl).toBe("https://127.0.0.1:18081")
    } finally {
      vi.useRealTimers()
    }
  })
})

describe("admin tunnel account", () => {
  afterEach(() => vi.unstubAllEnvs())

  it("signs in with the account saved in Settings, not the one in .env, and follows a change", async () => {
    const logins: string[] = []
    const sshd = new ssh2.Server({ hostKeys: [ssh2.utils.generateKeyPairSync("ed25519").private] }, (client) => {
      client.on("error", () => {})
      client.on("authentication", (ctx) => {
        if (ctx.method !== "password") return ctx.reject(["password"])
        logins.push(`${ctx.username}:${ctx.password}`)
        ctx.accept()
      })
      client.on("ready", () => {
        client.on("tcpip", (accept, _reject, info) => accept().end(`${info.destIP}:${info.destPort}`))
      })
    })
    await new Promise<void>((r) => sshd.listen(0, "127.0.0.1", r))
    const tunnel = net.createServer(openAdminTunnel)
    await new Promise<void>((r) => tunnel.listen(0, "127.0.0.1", r))
    const fetchOnce = () =>
      new Promise<string>((resolve) => {
        let text = ""
        net.connect((tunnel.address() as AddressInfo).port, "127.0.0.1")
          .on("data", (d) => (text += d))
          .on("error", () => {})
          .on("close", () => resolve(text))
      })
    vi.stubEnv("LUDUS_SSH_HOST", "127.0.0.1")
    vi.stubEnv("LUDUS_SSH_PORT", String((sshd.address() as AddressInfo).port))
    vi.stubEnv("PROXMOX_SSH_USER", "root")
    vi.stubEnv("PROXMOX_SSH_PASSWORD", "env-password")
    try {
      expect(await fetchOnce()).toBe("127.0.0.1:8081")
      updateSettings({ proxmoxSshUser: "ludusadmin", proxmoxSshPassword: "saved-password" })
      expect(await fetchOnce()).toBe("127.0.0.1:8081")
      expect(logins).toEqual(["root:env-password", "ludusadmin:saved-password"])
      // Closes the caller instead of taking the server down.
      updateSettings({ sshPort: 70_000 })
      expect(await fetchOnce()).toBe("")
    } finally {
      resetDbForTests()
      await new Promise((r) => tunnel.close(r))
      await new Promise<void>((r) => sshd.close(() => r()))
    }
  })

  it("discards a direct probe when Settings changes host and checks the new host", async () => {
    vi.useFakeTimers()
    const dir = mkdtempSync(join(tmpdir(), "lux-admin-recheck-"))
    resetDbForTests()
    vi.stubEnv("DATA_DIR", dir)
    vi.stubEnv("LUDUS_SSH_HOST", "old.example")
    vi.stubEnv("LUDUS_ADMIN_URL", "")
    vi.stubEnv("LUX_AUTO_ADMIN_HOST", "")
    try {
      const probes: string[] = []
      recheckAdminUrl({
        everyMs: 10,
        reachable: async (host, port) => {
          probes.push(`${host}:${port}`)
          if (probes.length === 1) updateSettings({ sshHost: "new.example" })
          return true
        },
      })
      await vi.advanceTimersByTimeAsync(10)
      expect(getSettings().ludusAdminUrl).toBe("https://127.0.0.1:18081")
      await vi.advanceTimersByTimeAsync(10)
      expect(probes).toEqual(["old.example:8081", "new.example:8081"])
      expect(getSettings().ludusAdminUrl).toBe("https://new.example:8081")
      updateSettings({ sshHost: "next.example" })
      expect(getSettings().ludusAdminUrl).toBe("https://127.0.0.1:18081")
      vi.stubEnv("LUDUS_ADMIN_URL", "https://new.example:8081")
      expect(getSettings().ludusAdminUrl).toBe("https://new.example:8081")
      updateSettings({ ludusAdminUrl: "https://custom.example:9443" })
      expect(getSettings().ludusAdminUrl).toBe("https://custom.example:9443")
    } finally {
      vi.useRealTimers()
      resetDbForTests()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
