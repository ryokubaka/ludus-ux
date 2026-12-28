import { execFileSync, spawnSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const UPDATE_KEY = "ab".repeat(32)

vi.mock("@/lib/settings/settings-store", () => ({
  getSettings: vi.fn(() => ({
    sshHost: "10.0.0.8",
    sshPort: 22,
    proxmoxSshUser: "ludus",
    proxmoxSshPassword: "",
  })),
  getLuxHostUpdateKey: vi.fn(() => UPDATE_KEY),
}))

vi.mock("@/lib/ssh/proxmox-ssh", () => ({
  sshExec: vi.fn(),
}))

vi.mock("@/lib/lux/lux-upgrade-docker", () => ({
  dockerSocketAvailable: vi.fn(),
  runHostScriptViaDocker: vi.fn(),
  discoverLuxRepoPathContext: vi.fn(async () => ({
    containerRef: "ludus-ux",
    candidates: ["/opt/ludus-ux"],
    clientPaths: ["E:/gitlab/ludus-ux/data"],
  })),
}))

vi.mock("@/lib/lux/lux-releases", () => ({
  getLuxReleasesSnapshot: vi.fn(async () => ({
    current: "1.4.0",
    latestStable: "v1.4.1",
    updateAvailable: true,
    releases: [{ tag: "v1.4.0" }, { tag: "v1.4.1" }],
  })),
}))

import { sshExec } from "@/lib/ssh/proxmox-ssh"
import { dockerSocketAvailable, runHostScriptViaDocker } from "@/lib/lux/lux-upgrade-docker"
import { getLuxHostUpdateKey } from "@/lib/settings/settings-store"
import { luxHostSelfUpdateStdin } from "@/lib/lux/lux-host-install"
import { buildHostProbeCmd } from "@/lib/lux/lux-upgrade-host"
import { SSH_UPGRADE_NEEDS_LUX_HOST_INSTALL, probeLuxUpgradeHost, startLuxUpgrade } from "@/lib/lux/lux-upgrade-run"

const signedUpgrade = luxHostSelfUpdateStdin(
  [
    "#!/usr/bin/env bash",
    ...["lux-git-identity.sh", "lux-verify-tag.sh", "upgrade.sh"]
      .map((name) => readFileSync(path.join(process.cwd(), "scripts", name), "utf8")),
  ].join("\n"),
  UPDATE_KEY,
)

const PROBE = [
  "repo=/opt/ludus-ux",
  "compose=yes",
  "script=yes",
  "git=yes",
  "dirty=no",
  "checkout=v1.4.0",
  "ok=yes",
].join("\n")

describe("lux upgrade host transport", () => {
  const prevRepo = process.env.LUX_REPO_PATH

  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(getLuxHostUpdateKey).mockReturnValue(UPDATE_KEY)
    process.env.LUX_REPO_PATH = "/opt/ludus-ux"
    delete process.env.LUX_UPGRADE_TRUSTED_KEY
    delete process.env.LUX_UPGRADE_TRUSTED_FPR
  })

  afterEach(() => {
    if (prevRepo === undefined) delete process.env.LUX_REPO_PATH
    else process.env.LUX_REPO_PATH = prevRepo
  })

  it("probes and starts through lux-host when the Docker socket is absent", async () => {
    vi.mocked(dockerSocketAvailable).mockReturnValue(false)
    vi.mocked(sshExec).mockImplementation(async (...args) => {
      const command = args[4]
      if (Array.isArray(command) && command[0] === "upgrade-probe") return PROBE
      if (Array.isArray(command) && command[0] === "upgrade-start") return "started"
      throw new Error(`unexpected host command ${JSON.stringify(command)}`)
    })

    const probed = await probeLuxUpgradeHost()
    expect(probed.canSwitch).toBe(true)
    expect(probed.repoPath).toBe("/opt/ludus-ux")
    expect(sshExec).toHaveBeenCalledWith(
      "10.0.0.8",
      22,
      "ludus",
      "",
      ["upgrade-probe", "/opt/ludus-ux"],
      { stdin: signedUpgrade },
    )
    expect(runHostScriptViaDocker).not.toHaveBeenCalled()

    const started = await startLuxUpgrade("v1.4.1", false)
    expect(started).toEqual({ ok: true, tag: "v1.4.1" })
    expect(sshExec).toHaveBeenCalledWith(
      "10.0.0.8",
      22,
      "ludus",
      "",
      ["upgrade-start", "/opt/ludus-ux", "v1.4.1"],
      { stdin: signedUpgrade },
    )
  })

  it("sends a body that passes the helper's own shebang check", async () => {
    vi.mocked(dockerSocketAvailable).mockReturnValue(false)
    vi.mocked(sshExec).mockResolvedValue(PROBE)
    await probeLuxUpgradeHost()
    const stdin = vi.mocked(sshExec).mock.calls[0][5]?.stdin ?? ""
    const body = stdin.slice(stdin.indexOf("\n") + 1)
    const helper = readFileSync(path.join(process.cwd(), "scripts", "lux-host", "lux-host"), "utf8")
    const check = helper.match(/head -n 1 "\$body" \| (grep -Eq '[^']+')/)?.[1]
    expect(check).toBeTruthy()
    const res = spawnSync("bash", ["-c", `head -n 1 | ${check}`], { input: body })
    expect(res.status).toBe(0)
  })

  it("does not offer the SSH fallback without the stored update key", async () => {
    vi.mocked(dockerSocketAvailable).mockReturnValue(false)
    vi.mocked(getLuxHostUpdateKey).mockReturnValue("")

    const probed = await probeLuxUpgradeHost()
    expect(probed.canSwitch).toBe(false)
    expect(probed.reason).toBe(SSH_UPGRADE_NEEDS_LUX_HOST_INSTALL)
    expect(sshExec).not.toHaveBeenCalled()
    expect(runHostScriptViaDocker).not.toHaveBeenCalled()
  })

  it("does not offer the SSH fallback when the host rejects the HMAC", async () => {
    vi.mocked(dockerSocketAvailable).mockReturnValue(false)
    vi.mocked(getLuxHostUpdateKey).mockReturnValue(UPDATE_KEY)
    vi.mocked(sshExec).mockRejectedValue(new Error("lux-host: update key"))

    const probed = await probeLuxUpgradeHost()
    expect(probed.canSwitch).toBe(false)
    expect(probed.reason).toBe(SSH_UPGRADE_NEEDS_LUX_HOST_INSTALL)
  })

  it("sends this build's upgrade script on the Docker socket path too", async () => {
    vi.mocked(dockerSocketAvailable).mockReturnValue(true)
    vi.mocked(runHostScriptViaDocker).mockResolvedValueOnce(PROBE).mockResolvedValueOnce("started")

    expect(await startLuxUpgrade("v1.4.1", false)).toEqual({ ok: true, tag: "v1.4.1" })
    const cmd = vi.mocked(runHostScriptViaDocker).mock.calls[1][0]
    const decode = (text: string) => Buffer.from(/printf '%s' '([A-Za-z0-9+/=]+)' \| base64 -d/.exec(text)?.[1] ?? "", "base64").toString("utf8")
    const outer = decode(cmd)
    expect(decode(outer)).toBe(signedUpgrade.slice(signedUpgrade.indexOf("\n") + 1))
    expect(outer).not.toContain("$REPO/scripts/upgrade.sh")
  })

  it("keeps the host shell on the Docker socket path", async () => {
    vi.mocked(dockerSocketAvailable).mockReturnValue(true)
    vi.mocked(runHostScriptViaDocker).mockResolvedValue(PROBE)

    const probed = await probeLuxUpgradeHost()
    expect(probed.canSwitch).toBe(true)
    expect(runHostScriptViaDocker).toHaveBeenCalledTimes(1)
    expect(runHostScriptViaDocker).toHaveBeenCalledWith(
      buildHostProbeCmd({
        containerRef: "ludus-ux",
        candidates: ["/opt/ludus-ux"],
        clientPaths: ["E:/gitlab/ludus-ux/data"],
      }),
    )
    expect(sshExec).not.toHaveBeenCalled()
  })
})

describe("scripts/upgrade.sh as the SSH fallback runs it", () => {
  const dirs: string[] = []
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  })

  /** One file holding the joined scripts, a scratch checkout, and a stand-in docker. */
  function stage(timeoutBody: string) {
    const base = mkdtempSync(path.join(tmpdir(), "lux-upgrade-sh-"))
    dirs.push(base)
    const [origin, repo, bin, drop] = ["origin", "repo", "bin", "drop"].map((name) => path.join(base, name))
    for (const dir of [origin, bin, drop]) mkdirSync(dir)
    const git = (cwd: string, ...args: string[]) =>
      execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { cwd, stdio: "pipe" })
    git(origin, "init", "-q", "-b", "main")
    writeFileSync(path.join(origin, "docker-compose.yml"), "services: {}\n")
    git(origin, "add", ".")
    git(origin, "commit", "-qm", "one")
    git(origin, "tag", "v9.9.9")
    git(base, "clone", "-q", origin, repo)

    const calls = path.join(base, "docker-calls")
    writeFileSync(path.join(bin, "docker"), `#!/bin/sh\necho "$*" >> ${calls}\n`, { mode: 0o755 })
    writeFileSync(path.join(bin, "timeout"), `#!/bin/sh\n${timeoutBody}\n`, { mode: 0o755 })

    const planted = path.join(base, "planted")
    for (const name of ["lux-git-identity.sh", "lux-verify-tag.sh"]) {
      writeFileSync(path.join(drop, name), `touch ${planted}\n`)
    }
    const script = path.join(drop, "tmp.abc")
    writeFileSync(script, signedUpgrade.slice(signedUpgrade.indexOf("\n") + 1))
    const result = spawnSync("bash", [script, "v9.9.9"], {
      encoding: "utf8",
      env: { NODE_ENV: "test", HOME: base, PATH: `${bin}:${process.env.PATH}`, REPO: repo, LUX_UPGRADE_YES: "1" },
    })
    return { result, planted, calls, output: `${result.stdout}${result.stderr}` }
  }

  it("switches the checkout and sources nothing from the directory it was dropped in", () => {
    const { result, planted, calls, output } = stage('shift; exec "$@"')
    expect(result.status, output).toBe(0)
    expect(output).toContain("Checking out tag v9.9.9")
    expect(readFileSync(calls, "utf8")).toContain("compose up -d --build")
    expect(existsSync(planted)).toBe(false)
  })

  it("names a timeout instead of a generic fetch failure", () => {
    const { result, output } = stage("exit 124")
    expect(result.status).toBe(1)
    expect(output).toContain("timed out")
  })
})
