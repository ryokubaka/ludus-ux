import http from "node:http"
import type { AddressInfo } from "node:net"
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"
import { WebSocket, WebSocketServer } from "ws"
import { revokeExerciseVncSessions, storeVncSession } from "@/lib/proxmox/vnc-token-store"
import { attachVncUpgrade } from "./vnc-proxy"

const up = vi.hoisted(() => ({ port: 0, urls: [] as string[], api: [] as Array<Record<string, string>> }))

// Proxmox is always wss on 8006. Send that connection to a local mock.
vi.mock("ws", async (importOriginal) => {
  const real = await importOriginal<typeof import("ws")>()
  class Routed extends real.WebSocket {
    constructor(url: string | URL, opts?: import("ws").ClientOptions) {
      const u = String(url)
      if (u.startsWith("wss://")) up.urls.push(u)
      super(u.replace(/^wss:\/\/[^/]+/, `ws://127.0.0.1:${up.port}`), opts)
    }
  }
  return { ...real, WebSocket: Routed }
})
vi.mock("@/lib/ludus/ludus-fetch", () => ({
  ludusFetch: async (_url: string, init: { headers: Record<string, string> }) => {
    up.api.push(init.headers)
    return Response.json({ data: { port: "5901", ticket: "PVEVNC:second", user: "lux@pve" } })
  },
}))

const TOKEN = "lux@pve!ex=12345678-aaaa"
const seen: Array<{ auth?: string; cookie?: string }> = []
let dropFirst = false
const pve = http.createServer()
const wss = new WebSocketServer({ noServer: true })
const lux = http.createServer()
let luxPort = 0

beforeAll(async () => {
  pve.on("upgrade", (req, socket, head) => {
    seen.push({ auth: req.headers.authorization, cookie: req.headers.cookie })
    if (dropFirst) {
      dropFirst = false
      socket.destroy()
      return
    }
    if (req.headers.authorization !== `PVEAPIToken=${TOKEN}`) {
      socket.end("HTTP/1.1 401 Unauthorized\r\n\r\n")
      return
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      ws.send(Buffer.from("RFB 003.008\n"))
      ws.on("message", (d) => ws.send(d))
    })
  })
  attachVncUpgrade(lux)
  await Promise.all([pve, lux].map((s) => new Promise<void>((r) => s.listen(0, "127.0.0.1", r))))
  up.port = (pve.address() as AddressInfo).port
  luxPort = (lux.address() as AddressInfo).port
})
afterAll(() => {
  for (const c of wss.clients) c.terminate()
  pve.close()
  lux.close()
})

function connect() {
  const token = storeVncSession({
    username: "ex.a", pveHost: "pve", wsPath: "/api2/json/nodes/n1/qemu/101/vncwebsocket", port: "5900", vncticket: "PVEVNC:first",
    pveAuthCookie: "", pveApiToken: TOKEN, pveUser: "lux@pve!ex", pvePassword: "", node: "n1", vmid: "101",
    exerciseId: "ex_1", exerciseUser: "ex.a", participantSession: "s1",
  })
  return new WebSocket(`ws://127.0.0.1:${luxPort}/api/vnc-ws?token=${token}`)
}
const next = (ws: WebSocket) => new Promise<string>((r) => ws.once("message", (d) => r(String(d))))

describe("console WebSocket with a Proxmox API token", () => {
  it("relays both ways and closes with its session", async () => {
    const ws = connect()
    expect(await next(ws)).toBe("RFB 003.008\n")
    expect(seen[0]).toEqual({ auth: `PVEAPIToken=${TOKEN}`, cookie: undefined })
    ws.send(Buffer.from("ping"))
    expect(await next(ws)).toBe("ping")
    const closed = new Promise((r) => ws.once("close", r))
    revokeExerciseVncSessions("ex_1", (s) => s.participantSession === "s1", "ended")
    expect(await closed).toBe(4008)
  })

  it("refreshes the ticket with the token", async () => {
    dropFirst = true
    const ws = connect()
    expect(await next(ws)).toBe("RFB 003.008\n")
    expect(up.api[0]!.Authorization).toBe(`PVEAPIToken=${TOKEN}`)
    expect(up.urls.at(-1)).toContain("second")
    ws.close()
  })
})
