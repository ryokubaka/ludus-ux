import { beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({
  sshExec: vi.fn(),
  sshExecAccount: vi.fn(),
  ensureLuxHostCurrent: vi.fn(),
  hostUser: "ludusadmin",
}))

vi.mock("@/lib/goad/goad-ssh-transport", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/goad/goad-ssh-transport")>()),
  sshExec: mocks.sshExec,
  sshExecAccount: mocks.sshExecAccount,
  sshExecAccountOrUser: (command: string, creds?: unknown, opts?: unknown) =>
    creds ? mocks.sshExec(command, creds, opts) : mocks.sshExecAccount(command, opts),
  isGoadConfigured: () => true,
}))

vi.mock("@/lib/settings/settings-store", () => ({
  getSettings: () => ({ proxmoxSshUser: mocks.hostUser, proxmoxSshPassword: "pw", sshHost: "ludus" }),
}))

vi.mock("@/lib/lux/lux-host-sync", () => ({ ensureLuxHostCurrent: mocks.ensureLuxHostCurrent }))

vi.mock("@/lib/core/runtime-paths", () => ({
  resolveLudushoundPath: () => "/opt/LudusHound",
}))

import {
  buildLudushoundBinary,
  cloneLudushoundRepo,
  ensureLudushoundWorkspace,
  listLudushoundWorkspaces,
  probeLudushoundHost,
  probeNeo4jFromHost,
  runLudushoundGenerate,
  writeLudushoundRangeId,
  writeRemoteTextFile,
} from "@/lib/ludushound/ludushound-ssh"

beforeEach(() => {
  vi.clearAllMocks()
  mocks.hostUser = "ludusadmin"
  mocks.sshExec.mockResolvedValue({ stdout: "200", stderr: "", code: 0 })
  mocks.sshExecAccount.mockResolvedValue({ stdout: "REPO:1\nBIN:0\nGO:1\nTB:1\n", stderr: "", code: 0 })
  mocks.ensureLuxHostCurrent.mockResolvedValue({ ok: true, updated: false, detail: "current" })
})

const alice = { creds: { username: "alice", password: "p" }, linuxUser: "alice" }

describe("ludushound host setup", () => {
  it("clones through a named lux-host operation, never a shell string", async () => {
    mocks.sshExec.mockResolvedValue({ stdout: "CLONE_OK pull\n", stderr: "", code: 0 })
    expect(await cloneLudushoundRepo()).toEqual({
      ok: true,
      detail: "LudusHound updated (git pull) at /opt/LudusHound",
    })
    expect(mocks.sshExec.mock.calls).toEqual([[["ludushound-repo", "/opt/LudusHound"]]])
  })

  it("installs Go only when it is missing, then builds", async () => {
    mocks.sshExec.mockResolvedValue({ stdout: "GO_OK\nBUILD_OK\n", stderr: "", code: 0 })
    expect(await buildLudushoundBinary()).toEqual({ ok: true })
    expect(mocks.sshExec.mock.calls).toEqual([[["ludushound-build", "/opt/LudusHound"]]])

    mocks.sshExec.mockClear()
    mocks.sshExecAccount.mockResolvedValue({ stdout: "REPO:1\nBIN:0\nGO:0\nTB:1\n", stderr: "", code: 0 })
    expect(await buildLudushoundBinary()).toEqual({ ok: true })
    expect(mocks.sshExec.mock.calls.map(([args]) => args[0])).toEqual(["install-go", "ludushound-build"])
  })

  it("returns the host's reason instead of throwing", async () => {
    mocks.sshExec.mockResolvedValue({ stdout: "", stderr: "lux-host: go build failed", code: 2 })
    expect(await buildLudushoundBinary()).toEqual({ ok: false, error: "lux-host: go build failed" })
    mocks.sshExec.mockRejectedValue(new Error("SSH connection error"))
    expect(await buildLudushoundBinary()).toEqual({ ok: false, error: "SSH connection error" })
    expect(await cloneLudushoundRepo()).toEqual({ ok: false, detail: "SSH connection error" })
  })

  it("says so when the helper on the host is too old to know the operation", async () => {
    mocks.ensureLuxHostCurrent.mockResolvedValue({ ok: false, updated: false, detail: "Install lux-host once" })
    mocks.sshExec.mockResolvedValue({ stdout: "", stderr: "lux-host: unknown operation", code: 2 })
    expect((await cloneLudushoundRepo()).detail).toBe(
      "lux-host on the Ludus host could not be updated: Install lux-host once",
    )
  })
})

describe("ludushound impersonation", () => {
  const bob = { linuxUser: "bob" }

  it("runs workspace commands as the impersonated user through run-as-user", async () => {
    mocks.sshExec.mockResolvedValue({ stdout: "", stderr: "", code: 0 })
    await ensureLudushoundWorkspace("lh-1", bob)
    const [args, creds, opts] = mocks.sshExec.mock.calls[0]
    expect(args).toEqual(["run-as-user", "bob"])
    expect(creds).toBeUndefined()
    expect(opts.stdin).toContain("mkdir -p '/opt/LudusHound/workspaces/lh-1/uploads'")
  })

  it("switches with sudo when the host account is root", async () => {
    mocks.hostUser = "root"
    await ensureLudushoundWorkspace("lh-1", bob)
    expect(mocks.sshExec.mock.calls[0][0]).toContain("sudo -H -u 'bob' bash -c")
  })

  it("writes a large file in commands the host accepts, for every kind of account", async () => {
    const { execFileSync } = await import("node:child_process")
    const { mkdtempSync, readFileSync, readdirSync, rmSync } = await import("node:fs")
    const { tmpdir } = await import("node:os")
    const path = await import("node:path")
    const dir = mkdtempSync(path.join(tmpdir(), "lux-lh-write-"))
    try {
      for (const [hostUser, actor] of [["ludusadmin", bob], ["root", bob], ["ludusadmin", alice]] as const) {
        mocks.hostUser = hostUser
        const scripts: string[] = []
        mocks.sshExec.mockImplementation(async (command: string | string[], _creds: unknown, opts?: { stdin?: string }) => {
          const text = opts?.stdin ?? String(command)
          expect(text.length).toBeLessThan(128 * 1024)
          scripts.push(text)
          return { stdout: "", stderr: "", code: 0 }
        })
        const content = `{"é":"${"x'".repeat(200 * 1024)}"}`
        const file = path.join(dir, `${hostUser}-${actor.linuxUser}.json`)
        await writeRemoteTextFile(file, content, actor)
        expect(scripts.length).toBeGreaterThan(5)
        // Drop the account switch and run what the account itself would run.
        for (const script of scripts) {
          const inner = script.replace(/^if ! id [\s\S]*?\nfi\n/, "").replace(/^if ! id .*?fi; sudo -H -u 'bob' /, "")
          execFileSync("bash", ["-s"], { input: inner })
        }
        expect(readFileSync(file, "utf8") === content).toBe(true)
        await writeRemoteTextFile(file, "", actor)
        expect(scripts.at(-1)).toContain("mv -f")
      }
      expect(readdirSync(dir).filter((name) => name.endsWith(".part"))).toEqual([])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("reads host state as the plain host account", async () => {
    expect((await probeLudushoundHost()).repoPresent).toBe(true)
    await listLudushoundWorkspaces()
    expect(mocks.sshExec).not.toHaveBeenCalled()
  })

  it("reports a workspace that cannot be created", async () => {
    mocks.sshExec.mockResolvedValue({ stdout: "", stderr: "mkdir: Permission denied", code: 1 })
    await expect(ensureLudushoundWorkspace("lh-1", alice)).rejects.toThrow(/Permission denied.*Update repo/)
  })
})

it("runs LudusHound inside the workspace, where it can write ./Tmp", async () => {
  const ws = "/opt/LudusHound/workspaces/lh-1"
  await runLudushoundGenerate(
    { mode: "attackpath", attackPath: `${ws}/a.json`, domainController: "DC01.X.LOCAL", output: `${ws}/out.yml` },
    ws,
    alice,
  )
  const [command, creds] = mocks.sshExec.mock.calls[0]
  expect(command.startsWith(`cd '${ws}' && '/opt/LudusHound/LudusHound'`)).toBe(true)
  expect(creds).toEqual(alice.creds)
})

describe("ludushound-ssh security guards", () => {
  it("rejects traversal workspaceIds in ensureLudushoundWorkspace and writeLudushoundRangeId", async () => {
    for (const bad of ["..", ".", ".hidden", "../etc", "foo..bar", "a/b", "a\\b"]) {
      await expect(ensureLudushoundWorkspace(bad, alice)).rejects.toThrow()
      await expect(writeLudushoundRangeId(bad, "range-1", alice)).rejects.toThrow()
    }
    expect(mocks.sshExec).not.toHaveBeenCalled()
  })

  it("rejects SSRF/URL injection in probeNeo4jFromHost without calling sshExec", async () => {
    for (const bad of [
      "127.0.0.1:8081/api/v2#",
      "http://10.0.0.5",
      "user@10.0.0.5",
      "10.0.0.5/path",
      "10.0.0.5?x=1",
      "10.0.0.5#frag",
      "10.0.0.5 extra",
    ]) {
      const res = await probeNeo4jFromHost(bad, "neo4j", "pw", { username: "u", password: "p" })
      expect(res.ok, bad).toBe(false)
    }
    expect(mocks.sshExec).not.toHaveBeenCalled()
  })

  it("writes curl output to /dev/null instead of a predictable /tmp file", async () => {
    const res = await probeNeo4jFromHost("10.0.0.5", "neo4j", "pw", { username: "u", password: "p" })
    expect(res.ok).toBe(true)
    const [cmd] = mocks.sshExec.mock.calls[0]
    expect(String(cmd)).toContain("-o /dev/null")
    expect(String(cmd)).not.toContain("/tmp/")
    expect(String(cmd)).toContain("http://10.0.0.5:7474/db/neo4j/tx/commit")
  })

  it("brackets IPv6 literals cleanly in the Neo4j URL", async () => {
    const res = await probeNeo4jFromHost("2001:db8::5", "neo4j", "pw", { username: "u", password: "p" })
    expect(res.ok).toBe(true)
    const [cmd] = mocks.sshExec.mock.calls[0]
    expect(String(cmd)).toContain("http://[2001:db8::5]:7474/db/neo4j/tx/commit")
  })
})
