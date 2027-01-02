import { spawn } from "node:child_process"
import { createServer, type Server } from "node:http"
import type { AddressInfo } from "node:net"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const guest = vi.hoisted(() => ({ run: vi.fn() }))
vi.mock("@/lib/exercise/guest-exec-json", () => ({
  execGuestPythonJson: (...args: unknown[]) => guest.run(...args),
}))

import { adaptixInspect, resetAdaptixProfileCacheForTests } from "./adaptix-client"
import type { ExerciseVm } from "./types"

const PROFILE = `
Teamserver:
  interface: "0.0.0.0"
  port: 4321
  endpoint: "/endpoint"
  password: "pass"
`

/** Runs the relay script the way the guest does, against a stand-in teamserver. */
function runRelay(script: string, input: object): Promise<{ ok: boolean; error?: string; data?: unknown }> {
  return new Promise((resolve, reject) => {
    const child = spawn("python3", ["-c", script], { stdio: ["pipe", "pipe", "inherit"] })
    let out = ""
    child.stdout.on("data", (chunk) => (out += chunk))
    child.on("error", reject)
    child.on("close", () => {
      const parsed = JSON.parse(out) as { ok: boolean; error?: string }
      resolve(parsed.ok ? { ok: true, data: parsed } : { ok: false, error: parsed.error })
    })
    child.stdin.end(JSON.stringify(input))
  })
}

describe("adaptixInspect", () => {
  let server: Server
  let listeners: { status: number; body: unknown }

  beforeEach(async () => {
    resetAdaptixProfileCacheForTests()
    server = createServer((req, res) => {
      const reply =
        req.url === "/login"
          ? { status: 200, body: { access_token: "t" } }
          : req.url === "/listener/list"
            ? listeners
            : { status: 200, body: null }
      res.writeHead(reply.status, { "Content-Type": "application/json" })
      res.end(JSON.stringify(reply.body))
    })
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done))
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    guest.run.mockImplementation((_id: number, script: string, input?: { base?: string }) =>
      input?.base
        ? runRelay(script, { ...input, base })
        : Promise.resolve({ ok: true, data: { ok: true, raw: PROFILE, builder: true } }),
    )
  })
  afterEach(() => new Promise((done) => server.close(done)))

  const kali = { proxmoxId: 122 } as ExerciseVm

  it("treats the null a fresh teamserver returns as no listeners", async () => {
    listeners = { status: 200, body: null }
    expect(await adaptixInspect(kali)).toMatchObject({ reachable: true, listeners: [], agents: [] })
  })

  it("reports a teamserver that refuses the listener call", async () => {
    listeners = { status: 403, body: { message: "token expired" } }
    expect(await adaptixInspect(kali)).toMatchObject({
      reachable: false,
      error: "Could not list Adaptix listeners: token expired",
    })
  })
})
