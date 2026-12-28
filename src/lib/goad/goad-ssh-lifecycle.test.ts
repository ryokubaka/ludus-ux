import { spawnSync } from "child_process"
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "fs"
import type { AddressInfo } from "net"
import os from "os"
import path from "path"
import { Server, utils, type ServerChannel } from "ssh2"
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"

const gate = vi.hoisted(() => ({ port: 0, prepare: null as null | (() => void) }))

vi.mock("@/lib/settings/settings-store", () => ({
  getSettings: () => ({
    sshHost: "127.0.0.1",
    sshPort: gate.port,
    proxmoxSshUser: "root",
    proxmoxSshPassword: "root-pw",
  }),
}))
vi.mock("@/lib/ssh/ssh-host-key", () => ({
  attachSshHostVerifier: (config: unknown) => config,
  explainSshHostKeyError: (message: string) => message,
}))
vi.mock("@/lib/core/runtime-paths", () => ({
  resolveGoadPath: () => "/opt/GOAD",
  resolveLudusInstallPath: () => "/opt/ludus",
}))
vi.mock("@/lib/ludus/ludus-platform-ansible-requirements", () => ({
  ensureLudusPlatformAnsibleRequirements: async () => ({ ok: true }),
}))
vi.mock("@/lib/goad/goad-ansible-requirements", () => ({
  ensureGoadAnsibleRequirements: async () => ({ ok: true }),
}))
vi.mock("@/lib/ansible/ansible-home-repair", () => ({ ensureAnsibleHomeLayoutAsRoot: vi.fn(async () => undefined) }))
vi.mock("@/lib/lux/lux-host-sync", () => ({ ensureLuxHostCurrent: vi.fn(async () => ({ ok: true })) }))
vi.mock("@/lib/range/range-deploy-host-patches", () => ({ ensureRangeDeployHostPatches: vi.fn(async () => ({ ok: true })) }))
vi.mock("@/lib/ludus/ludus-proxmox-deploy-env", () => ({
  readLudusProxmoxDeployEnv: async () => null,
  proxmoxDeployEnvExports: () => [],
}))

import { getGoadLabConfig, getInstanceInventories, sshExec, streamGoadCommand } from "@/lib/goad/goad-ssh"

type Exec = { command: string; pty: boolean }
const execs: Exec[] = []
let onExec: (exec: Exec, stream: ServerChannel) => void
let server: Server
const clients = new Set<{ end(): void }>()

const exit = (stream: ServerChannel, code = 0) => {
  stream.exit(code)
  stream.end()
}

beforeAll(async () => {
  const host = utils.generateKeyPairSync("ed25519")
  server = new Server({ hostKeys: [host.private] }, (client) => {
    clients.add(client)
    client.on("close", () => clients.delete(client))
    client.on("authentication", (ctx) => ctx.accept())
    client.on("error", () => {})
    client.on("session", (acceptSession) => {
      const session = acceptSession()
      let pty = false
      session.on("pty", (accept) => {
        pty = true
        accept?.()
      })
      session.on("exec", (accept, _reject, info) => {
        const exec = { command: info.command, pty }
        execs.push(exec)
        const stream = accept()
        stream.resume()
        onExec(exec, stream)
      })
    })
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  gate.port = (server.address() as AddressInfo).port
})

afterAll(async () => {
  for (const client of clients) client.end()
  await new Promise<void>((resolve) => server.close(() => resolve()))
})

beforeEach(() => {
  execs.length = 0
  onExec = (_exec, stream) => exit(stream)
})

describe("sshExec", () => {
  it("rejects a command that never returns", async () => {
    onExec = () => {}
    await expect(sshExec("sleep infinity", undefined, { timeoutMs: 300 })).rejects.toThrow(/did not finish/)
  })

  it("does not report success when the connection drops", async () => {
    onExec = () => {
      for (const client of clients) client.end()
    }
    const outcome = await sshExec("true").then((r) => r.code, () => "rejected")
    expect(outcome).not.toBe(0)
  })
})

describe("GOAD path arguments", () => {
  it("refuses an instance id or lab name that leaves its directory", async () => {
    for (const bad of ["../bob-lab", "..", "a/b", "x';id;'", ""]) {
      expect(await getInstanceInventories(bad)).toEqual([])
      expect(await getGoadLabConfig(bad)).toBeNull()
    }
    expect(await getGoadLabConfig("$(id)")).toBeNull()
    expect(execs).toEqual([])
  })

  it("still reads a valid one", async () => {
    onExec = (exec, stream) => {
      stream.write(exec.command.startsWith("cat ") ? '{"lab":{}}' : "[]")
      exit(stream)
    }
    expect(await getGoadLabConfig("GOAD-Light")).toEqual({ lab: {} })
    await getInstanceInventories("3afced-goad-light-ludus")
    expect(execs[0]!.command).toContain("'/opt/GOAD/ad/GOAD-Light/data/config.json'")
    expect(execs[1]!.command).toContain("'3afced-goad-light-ludus'")
  })
})

function run(): { done: Promise<number>; cleanup: Promise<() => void> } {
  let finish!: (code: number) => void
  let fail!: (err: Error) => void
  const done = new Promise<number>((resolve, reject) => {
    finish = resolve
    fail = reject
  })
  const cleanup = streamGoadCommand(
    `--repl "use 3afced-goad-light-ludus;provide;provision_extension w11-25h2"`,
    "alice-key",
    () => {},
    finish,
    fail,
    { username: "alice", password: "pw" },
    undefined,
    undefined,
    "alice-range",
  )
  return { done, cleanup }
}

const isEnvStep = (exec: Exec) => !exec.pty && /\bbash -s$/.test(exec.command)
const answer = (exec: Exec, stream: ServerChannel) => {
  if (isEnvStep(exec)) stream.write("/tmp/lux-goad-env.TESTFILE1\n")
  exit(stream)
}

describe("streamGoadCommand stop", () => {
  it("does not start the extension phase when Stop lands between the phases", async () => {
    let held: ServerChannel | undefined
    let reached!: () => void
    const between = new Promise<void>((resolve) => { reached = resolve })
    onExec = (exec, stream) => {
      const phase1Done = execs.some((e) => e.pty)
      if (phase1Done && exec.command.includes("prepare-goad-submodule")) {
        held = stream
        reached()
        return
      }
      answer(exec, stream)
    }
    const { done, cleanup } = run()
    const stop = await cleanup
    await between
    stop()
    exit(held!)
    expect(await done).not.toBe(0)
    expect(execs.filter((e) => e.pty)).toHaveLength(1)
  })

  it("removes the key file when Stop lands before the session starts", async () => {
    let held: ServerChannel | undefined
    let reached!: () => void
    const envStep = new Promise<void>((resolve) => { reached = resolve })
    onExec = (exec, stream) => {
      if (!isEnvStep(exec)) return exit(stream)
      held = stream
      reached()
    }
    const { done, cleanup } = run()
    const stop = await cleanup
    await envStep
    stop()
    held!.write("/tmp/lux-goad-env.TESTFILE1\n")
    exit(held!)
    expect(await done).toBe(130)
    expect(execs.filter((e) => e.pty)).toHaveLength(0)
    expect(execs.at(-1)!.command).toBe("rm -f '/tmp/lux-goad-env.TESTFILE1'")
  })

  it("ends the task with an error when the connection drops during a run", async () => {
    onExec = (exec, stream) => {
      if (!exec.pty) return answer(exec, stream)
      for (const client of clients) client.end()
    }
    expect(await run().done).toBe(255)
  })
})

describe("ludus wrapper directory", () => {
  it.skipIf(process.platform === "win32")("is removed when the shell exits", async () => {
    onExec = answer
    await run().done
    const command = execs.find((e) => e.pty)!.command
    const start = command.indexOf("_LUDUS_REAL=")
    const setup = command.slice(start, command.indexOf("fi; fi", start) + "fi; fi".length)
    const dir = mkdtempSync(path.join(os.tmpdir(), "lux-wrap-"))
    try {
      const bin = path.join(dir, "bin")
      const tmp = path.join(dir, "tmp")
      mkdirSync(bin)
      mkdirSync(tmp)
      writeFileSync(path.join(bin, "ludus"), "#!/bin/sh\n", { mode: 0o755 })
      for (const ending of ["exit 3", "kill -TERM $$"]) {
        const res = spawnSync("bash", ["-c", `${setup}; command -v ludus; ${ending}`], {
          encoding: "utf8",
          env: { NODE_ENV: "test", PATH: `${bin}:/usr/bin:/bin`, TMPDIR: tmp },
        })
        expect(res.stdout).toContain(tmp)
        expect(res.status === 3 || res.signal === "SIGTERM").toBe(true)
        expect(readdirSync(tmp)).toEqual([])
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
