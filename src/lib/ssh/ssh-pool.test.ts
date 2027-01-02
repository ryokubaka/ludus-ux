import net, { type AddressInfo } from "net"
import { Server, utils, type Connection } from "ssh2"
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { notifyInvalidation } from "@/lib/core/process-invalidation"
import { sshExec } from "@/lib/ssh/proxmox-ssh"
import { closeSshPool, sshPoolTiming } from "@/lib/ssh/ssh-pool"

vi.mock("@/lib/ssh/ssh-host-key", () => ({
  attachSshHostVerifier: (config: unknown) => config,
  explainSshHostKeyError: (message: string) => message,
}))

let server: Server
let proxy: net.Server
let port = 0
let connections = 0
let commands: string[] = []
let clients: Connection[] = []
let links: Array<{ drop: () => void; freeze: () => void }> = []
let refuseSessions = 0
let dropOnOpen = 0
const defaults = { ...sshPoolTiming }

const run = (command: string, opts?: Parameters<typeof sshExec>[5], password = "pw") =>
  sshExec("127.0.0.1", port, "root", password, command, opts)
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

beforeAll(async () => {
  server = new Server({ hostKeys: [utils.generateKeyPairSync("ed25519").private] }, (client) => {
    connections++
    clients.push(client)
    let user = ""
    client.on("error", () => {})
    client.on("authentication", (ctx) => {
      user = ctx.username
      if (ctx.method === "password" && ctx.password !== "bad") ctx.accept()
      else ctx.reject(["password"])
    })
    client.on("ready", () => {
      client.on("session", (acceptSession, rejectSession) => {
        if (dropOnOpen > 0) {
          dropOnOpen--
          client.end()
          return
        }
        if (refuseSessions > 0) {
          refuseSessions--
          rejectSession()
          return
        }
        acceptSession().on("exec", (accept, _reject, info) => {
          const cmd = info.command.replace(/^bash -l -c '/, "").replace(/'$/, "")
          commands.push(cmd)
          const reply = (text: string, code = 0) => {
            const stream = accept()
            stream.write(text)
            stream.exit(code)
            stream.end()
          }
          if (cmd === "drop-before-ack") return client.end()
          if (cmd === "drop-during") {
            accept()
            setTimeout(() => client.end(), 10)
            return
          }
          if (cmd === "drop-once" && commands.filter((c) => c === cmd).length === 1) {
            accept()
            setTimeout(() => client.end(), 10)
            return
          }
          if (cmd === "slow") return void setTimeout(() => reply("slow"), 80)
          if (cmd === "fail") return reply("", 3)
          if (cmd === "spaces") return reply("  x\n")
          if (cmd === "stdin") {
            const stream = accept()
            let input = ""
            stream.on("data", (d: Buffer) => (input += d.toString()))
            stream.on("end", () => {
              stream.write(input)
              stream.exit(0)
              stream.end()
            })
            return
          }
          reply(`${user}:${cmd}`)
        })
      })
    })
  })
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r))
  const target = (server.address() as AddressInfo).port
  proxy = net.createServer((down) => {
    const up = net.connect(target, "127.0.0.1")
    let frozen = false
    const drop = () => {
      down.destroy()
      up.destroy()
    }
    down.on("data", (d) => !frozen && up.write(d))
    up.on("data", (d) => !frozen && down.write(d))
    for (const s of [down, up]) {
      s.setNoDelay(true)
      s.on("error", drop)
      s.on("close", drop)
    }
    links.push({ drop, freeze: () => (frozen = true) })
  })
  await new Promise<void>((r) => proxy.listen(0, "127.0.0.1", r))
  port = (proxy.address() as AddressInfo).port
})

beforeEach(() => {
  connections = 0
  commands = []
  clients = []
  refuseSessions = 0
})

afterEach(() => {
  closeSshPool()
  Object.assign(sshPoolTiming, defaults)
  for (const link of links) link.drop()
  links = []
})

afterAll(async () => {
  await new Promise((r) => proxy.close(r))
  await new Promise((r) => server.close(r))
})

describe("SSH pool", () => {
  it("reuses one connection for sequential commands", async () => {
    for (let i = 0; i < 3; i++) await run(`c${i}`, { fresh: true })
    expect(connections).toBe(3)
    connections = 0
    for (let i = 0; i < 20; i++) expect(await run(`c${i}`)).toBe(`root:c${i}`)
    expect(connections).toBe(1)
  })

  it("shares connections across a burst and overflows instead of queueing", async () => {
    const out = await Promise.all(Array.from({ length: 6 }, (_, i) => run(`b${i}`)))
    expect(out).toHaveLength(6)
    expect(connections).toBe(1)
    const wide = await Promise.all(Array.from({ length: 24 }, () => run("slow")))
    expect(wide.every((o) => o === "slow")).toBe(true)
    expect(connections).toBeLessThanOrEqual(9)
  })

  it("keeps exit codes, stdin, and raw output", async () => {
    await expect(run("fail")).rejects.toThrow("Exit code 3")
    expect(await run("stdin", { stdin: "hello" })).toBe("hello")
    expect(await run("spaces")).toBe("x")
    expect(await run("spaces", { raw: true })).toBe("  x\n")
    expect(connections).toBe(1)
  })

  it("never shares a connection across accounts or credentials", async () => {
    await run("a")
    expect(await sshExec("127.0.0.1", port, "alice", "pw", "a", { elevate: false })).toBe("alice:a")
    await expect(run("a", undefined, "bad")).rejects.toThrow(/authentication/i)
    expect(connections).toBe(3)
  })

  it("reconnects after the server closed an idle connection", async () => {
    await run("a")
    clients[0].end()
    await sleep(50)
    expect(await run("b")).toBe("root:b")
    expect(connections).toBe(2)
  })

  it("replaces a silent dead connection before sending the command", async () => {
    sshPoolTiming.probeAfterMs = 0
    sshPoolTiming.probeTimeoutMs = 100
    await run("a")
    expect(await run("b")).toBe("root:b")
    expect(connections).toBe(1)
    links[0].freeze()
    expect(await run("c")).toBe("root:c")
    expect(commands).toEqual(["a", "b", "c"])
    expect(connections).toBe(2)
  })

  it("retries once when the server refused to open a channel", async () => {
    await run("a")
    refuseSessions = 1
    expect(await run("b")).toBe("root:b")
    expect(commands).toEqual(["a", "b"])
  })

  it("retries when the connection drops before the channel opens", async () => {
    await run("a")
    dropOnOpen = 1
    expect(await run("b")).toBe("root:b")
    expect(commands).toEqual(["a", "b"])
  })

  it.each(["drop-before-ack", "drop-during"])("does not replay %s", async (cmd) => {
    await run("a")
    await expect(run(cmd)).rejects.toThrow()
    expect(commands.filter((c) => c === cmd)).toHaveLength(1)
    expect(await run("after")).toBe("root:after")
  })

  it("fails a running command when the link goes silent", async () => {
    sshPoolTiming.keepaliveMs = 40
    await run("a")
    const pending = run("slow")
    await vi.waitFor(() => expect(commands).toContain("slow"), { interval: 5 })
    links[0].freeze()
    await expect(pending).rejects.toThrow("keepalive")
  })

  it("retries a command marked idempotent", async () => {
    await run("a")
    expect(await run("drop-once", { idempotent: true })).toBe("root:drop-once")
  })

  it("closes idle, aged, and invalidated connections", async () => {
    sshPoolTiming.idleMs = 30
    await run("a")
    await sleep(80)
    await run("b")
    expect(connections).toBe(2)
    notifyInvalidation("ssh-credentials")
    await run("c")
    expect(connections).toBe(3)
    sshPoolTiming.maxAgeMs = 0
    await run("d")
    expect(connections).toBe(4)
  })

  it("lets a running command finish when the pool is invalidated", async () => {
    const pending = run("slow")
    await vi.waitFor(() => expect(commands).toContain("slow"))
    closeSshPool()
    expect(await pending).toBe("slow")
  })
})
