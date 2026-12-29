import { execFileSync, spawnSync } from "node:child_process"
import { fileURLToPath } from "node:url"
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdtempSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { describe, expect, it } from "vitest"

/** Stands in for the joined upgrade script this build sends to the host. */
const SCRIPT = "#!/usr/bin/env bash\nexit 0\n"
import { luxUpgradeFailureFromLog } from "@/lib/lux/lux-version"
import {
  LINUX_MAX_ARG_BYTES,
  bindMountRepoRoot,
  buildHostProbeCmd,
  buildHostReleaseRefsCmd,
  buildStartUpgradeCmd,
  hostScriptCallerPathFirst,
  upgradeStartArgs,
  parseHostReleaseRefs,
  filterHostShellRepoCandidates,
  isSafeLuxRepoPath,
  normalizeLuxHostRepoPath,
  parseHostProbe,
  readLuxUpgradeLogTail,
} from "@/lib/lux/lux-upgrade-host"

describe("lux-upgrade-host", () => {
  it("normalizes path separators without rewriting host layout", () => {
    expect(normalizeLuxHostRepoPath("E:\\gitlab\\ludus-ux\\data")).toBe("E:/gitlab/ludus-ux/data")
    expect(isSafeLuxRepoPath("E:/gitlab/ludus-ux")).toBe(true)
    expect(isSafeLuxRepoPath("/opt/ludus-ux")).toBe(true)
  })

  it("accepts absolute host paths and rejects injection", () => {
    expect(isSafeLuxRepoPath("/opt/ludus-ux")).toBe(true)
    expect(isSafeLuxRepoPath("/home/user/ludus-ux")).toBe(true)
    expect(isSafeLuxRepoPath("ludus-ux")).toBe(false)
    expect(isSafeLuxRepoPath("/opt/../etc")).toBe(false)
    expect(isSafeLuxRepoPath("/opt/ludus-ux;rm -rf /")).toBe(false)
    expect(isSafeLuxRepoPath("/opt/ludus-ux$(id)")).toBe(false)
    expect(isSafeLuxRepoPath("/opt/ludus-ux\n/tmp")).toBe(false)
  })

  it("derives repo root from bind-mount sources with backslashes", () => {
    expect(bindMountRepoRoot("E:\\gitlab\\ludus-ux\\data")).toBe("E:/gitlab/ludus-ux")
    expect(filterHostShellRepoCandidates(["E:/gitlab/ludus-ux", "/opt/ludus-ux"])).toEqual([
      "/opt/ludus-ux",
    ])
  })

  it("builds probe with client-path translation for Docker API mount sources", () => {
    const cmd = buildHostProbeCmd({
      containerRef: "ludus-ux",
      candidates: [],
      clientPaths: ["E:\\gitlab\\ludus-ux\\data", "E:/gitlab/ludus-ux"],
    })
    expect(cmd).toContain("base64 -d | /bin/sh")
  })

  it("builds probe with container ref and host-validated candidates", () => {
    const cmd = buildHostProbeCmd({
      containerRef: "ludus-ux",
      candidates: ["/opt/ludus-ux"],
    })
    expect(cmd).toContain("cd / 2>/dev/null || cd /tmp")
    expect(cmd).toContain("base64 -d | /bin/sh")
    const b64 = /printf '%s' '([A-Za-z0-9+/=]+)'/.exec(cmd)?.[1]
    expect(b64).toBeTruthy()
    const inner = Buffer.from(b64!, "base64").toString("utf8")
    expect(inner).toContain("'/opt/ludus-ux'")
    expect(inner).toContain('eq .Destination "/app/data"')
  })

  it("rejects an unsafe path before listing the clone remote", () => {
    expect(() => buildHostReleaseRefsCmd("/opt/ludus-ux;id")).toThrow(/Unsafe/)
  })

  it("parses version heads and tags from the clone remote", () => {
    const parsed = parseHostReleaseRefs(
      [
        "url=git@gitlab.example.com:group/ludus-ux.git",
        "head=v1.4.1",
        "head=main",
        "tag=v1.4.0",
        "tag=v1.4.0^{}",
        "ok=yes",
      ].join("\n"),
    )
    expect(parsed.error).toBeUndefined()
    expect(parsed.url).toBe("git@gitlab.example.com:group/ludus-ux.git")
    expect(parsed.heads).toEqual(["v1.4.1"])
    expect(parsed.tags).toEqual(["v1.4.0"])
  })

  it("parses a ready host probe when the tty added carriage returns", () => {
    const cap = parseHostProbe(
      ["repo=/opt/ludus-ux", "compose=yes", "script=yes", "git=yes", "dirty=yes", "checkout=v1.3.2", "ok=yes"].join(
        "\r\n",
      ) + "\r\n",
    )
    expect(cap).toEqual({
      canSwitch: true,
      repoPath: "/opt/ludus-ux",
      dirty: true,
      checkout: "v1.3.2",
      reason: null,
    })
  })

  it("parses a ready host probe", () => {
    const cap = parseHostProbe(
      [
        "repo=/opt/ludus-ux",
        "compose=yes",
        "script=yes",
        "git=yes",
        "dirty=no",
        "checkout=v1.3.2",
        "ok=yes",
      ].join("\n"),
    )
    expect(cap).toEqual({
      canSwitch: true,
      repoPath: "/opt/ludus-ux",
      dirty: false,
      checkout: "v1.3.2",
      reason: null,
    })
  })

  it("rejects a missing or unsafe repo from probe output", () => {
    const missing = parseHostProbe("repo=\nok=no\nreason=not_found\n")
    expect(missing.canSwitch).toBe(false)
    expect(missing.repoPath).toBeNull()

    const injected = parseHostProbe("repo=/opt/ludus-ux;rm -rf /\ncompose=yes\nscript=yes\ngit=yes\n")
    expect(injected.canSwitch).toBe(false)
    expect(injected.repoPath).toBeNull()
  })

  it("queues the upgrade with systemd-run and reports started only after that returns", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "lux-upgrade-"))
    const data = path.join(dir, "data")
    const bin = path.join(dir, "bin")
    const argLog = path.join(dir, "systemd-run.args")
    mkdirSync(bin)
    writeFileSync(path.join(bin, "docker"), `#!/bin/sh\nprintf '%s' ${JSON.stringify(data)}\n`, { mode: 0o755 })
    writeFileSync(
      path.join(bin, "systemd-run"),
      `#!/bin/sh\nprintf '%s\\n' "$@" > ${JSON.stringify(argLog)}\nsleep 0.3\nexit 0\n`,
      { mode: 0o755 },
    )
    chmodSync(path.join(bin, "docker"), 0o755)
    chmodSync(path.join(bin, "systemd-run"), 0o755)
    delete process.env.LUX_UPGRADE_TRUSTED_KEY
    delete process.env.LUX_UPGRADE_TRUSTED_FPR
    const cmd = withStubsFirst(buildStartUpgradeCmd("/opt/ludus-ux", "v1.3.3", SCRIPT))
    const started = Date.now()
    const out = execFileSync("bash", ["-c", cmd], {
      encoding: "utf8",
      env: { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH ?? ""}`, NODE_ENV: "test" },
    })
    expect(Date.now() - started).toBeGreaterThanOrEqual(250)
    expect(out.trim()).toBe("started")
    const args = readFileSync(argLog, "utf8").split("\n").filter(Boolean)
    expect(args).toContain("--collect")
    expect(args).not.toContain("--wait")
    expect(args).not.toContain("--scope")
    expect(args).toContain("--setenv=REPO=/opt/ludus-ux")
    expect(args).toContain("--setenv=TAG=v1.3.3")
    expect(args).toContain("--setenv=LUX_UPGRADE_YES=1")
    expect(args.some((arg) => arg.startsWith("--setenv=LUX_UPGRADE_TRUSTED_"))).toBe(false)
    expect(args.some((arg) => arg.includes("LUX_UPGRADE_EXIT:"))).toBe(true)
    expect(args.some((arg) => arg.includes("scripts/upgrade.sh"))).toBe(false)
    expect(readFileSync(path.join(data, "lux-upgrade.log"), "utf8")).toContain("v1.3.3")
  })

  it("forwards a trusted key path and fingerprint into the host switch", () => {
    process.env.LUX_UPGRADE_TRUSTED_KEY = "/opt/lux-release.asc"
    process.env.LUX_UPGRADE_TRUSTED_FPR = "ab".repeat(20)
    try {
      const cmd = buildStartUpgradeCmd("/opt/ludus-ux", "v1.4.6", SCRIPT)
      const b64 = /printf '%s' '([A-Za-z0-9+/=]+)'/.exec(cmd)?.[1]
      const inner = Buffer.from(b64 ?? "", "base64").toString("utf8")
      expect(inner).toContain("--setenv=LUX_UPGRADE_TRUSTED_KEY=/opt/lux-release.asc")
      expect(inner).toContain(`--setenv=LUX_UPGRADE_TRUSTED_FPR=${"ab".repeat(20)}`)
      expect(upgradeStartArgs("/opt/ludus-ux", "v1.4.6")).toEqual([
        "upgrade-start",
        "/opt/ludus-ux",
        "v1.4.6",
        "/opt/lux-release.asc",
        "ab".repeat(20),
      ])
    } finally {
      delete process.env.LUX_UPGRADE_TRUSTED_KEY
      delete process.env.LUX_UPGRADE_TRUSTED_FPR
    }
  })

  it("records a numeric exit code in the upgrade log", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "lux-upgrade-spec-"))
    const data = path.join(dir, "data")
    const bin = path.join(dir, "bin")
    const repo = path.join(dir, "repo")
    const upgradeSh = path.join(repo, "scripts/upgrade.sh")
    mkdirSync(bin)
    mkdirSync(path.join(repo, "scripts"), { recursive: true })
    writeFileSync(path.join(bin, "docker"), `#!/bin/sh\nprintf '%s' ${JSON.stringify(data)}\n`, { mode: 0o755 })
    writeFileSync(path.join(bin, "systemd-run"), systemdRunStub(repo), { mode: 0o755 })
    chmodSync(path.join(bin, "docker"), 0o755)
    chmodSync(path.join(bin, "systemd-run"), 0o755)
    const env = {
      ...process.env,
      PATH: `${bin}${path.delimiter}${process.env.PATH ?? ""}`,
      NODE_ENV: "test" as const,
    }
    const logFile = path.join(data, "lux-upgrade.log")

    // Root must not run this copy: the checkout's owner can write it.
    const planted = path.join(dir, "planted")
    writeFileSync(upgradeSh, `#!/bin/sh\ntouch ${planted}\n`, { mode: 0o755 })
    const sentTo = path.join(dir, "sent-to")
    const failing =
      `#!/usr/bin/env bash\necho "$0" > ${sentTo}; stat -c %a "$0" >> ${sentTo}\ni=0\nwhile [ "$i" -lt 500 ]; do printf '%s\\n' 'Step 12/40 : RUN npm run build'; i=$((i + 1)); done\nprintf '%s\\n' 'Error: compose build failed'\nexit 1\n`
    const failed = execFileSync("bash", ["-c", withStubsFirst(buildStartUpgradeCmd("/opt/ludus-ux", "v1.3.3", failing))], {
      encoding: "utf8",
      env,
    })
    expect(failed.trim()).toBe("started")
    const [ranFrom, mode] = readFileSync(sentTo, "utf8").trim().split("\n")
    expect(ranFrom.startsWith(repo)).toBe(false)
    expect(mode).toBe("600")
    expect(existsSync(ranFrom)).toBe(false)
    expect(existsSync(planted)).toBe(false)
    const failedLog = readFileSync(logFile, "utf8")
    expect(failedLog.length).toBeGreaterThan(8000)
    const failedTail = readLuxUpgradeLogTail(8000, logFile)
    expect(luxUpgradeFailureFromLog(failedTail, "v1.3.3")).toBe("Error: compose build failed")
    expect(failedLog).toMatch(/^LUX_UPGRADE_EXIT:1$/m)
    expect(failedLog).not.toMatch(/LUX_UPGRADE_EXIT:\/bin\/bash/)

    const passing = "#!/usr/bin/env bash\nprintf '%s\\n' 'Done. Running:'\n"
    const ok = execFileSync("bash", ["-c", withStubsFirst(buildStartUpgradeCmd("/opt/ludus-ux", "v1.3.4", passing))], {
      encoding: "utf8",
      env,
    })
    expect(ok.trim()).toBe("started")
    const okLog = readFileSync(logFile, "utf8")
    expect(okLog).toMatch(/^LUX_UPGRADE_EXIT:0$/m)
    expect(luxUpgradeFailureFromLog(readLuxUpgradeLogTail(8000, logFile), "v1.3.4")).toBeNull()
  })

  it("does not report started when systemd-run fails", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "lux-upgrade-fail-"))
    const bin = path.join(dir, "bin")
    mkdirSync(bin)
    writeFileSync(path.join(bin, "docker"), `#!/bin/sh\nprintf '%s' ${JSON.stringify(path.join(dir, "data"))}\n`, {
      mode: 0o755,
    })
    writeFileSync(path.join(bin, "systemd-run"), "#!/bin/sh\nexit 1\n", { mode: 0o755 })
    const result = spawnSync("bash", ["-c", withStubsFirst(buildStartUpgradeCmd("/opt/ludus-ux", "v1.3.3", SCRIPT))], {
      encoding: "utf8",
      env: { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH ?? ""}`, NODE_ENV: "test" },
    })
    expect(result.status).not.toBe(0)
    expect(result.stdout ?? "").not.toMatch(/\bstarted\b/)
  })

  it("leaves no script behind when systemd-run fails", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "lux-upgrade-left-"))
    const bin = path.join(dir, "bin")
    const tmp = path.join(dir, "tmp")
    mkdirSync(bin)
    mkdirSync(tmp)
    writeFileSync(path.join(bin, "docker"), `#!/bin/sh\nprintf '%s' ${JSON.stringify(path.join(dir, "data"))}\n`, { mode: 0o755 })
    writeFileSync(path.join(bin, "systemd-run"), `#!/bin/sh\nls ${tmp} > ${dir}/during\nexit 1\n`, { mode: 0o755 })
    spawnSync("bash", ["-c", withStubsFirst(buildStartUpgradeCmd("/opt/ludus-ux", "v1.3.3", SCRIPT))], {
      env: { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH ?? ""}`, TMPDIR: tmp, NODE_ENV: "test" },
    })
    expect(readFileSync(path.join(dir, "during"), "utf8").trim()).not.toBe("")
    expect(readdirSync(tmp)).toEqual([])
  })

  it("keeps the whole host command below the size of one Linux argument", () => {
    const real = ["lux-git-identity.sh", "lux-verify-tag.sh", "upgrade.sh"]
      .map((name) => readFileSync(path.join("scripts", name), "utf8")).join("\n")
    const cmd = buildStartUpgradeCmd("/opt/ludus-ux", "v1.3.3", real)
    expect(cmd.length).toBeLessThan(LINUX_MAX_ARG_BYTES)
    // execve accepts it, as the one-shot container needs.
    expect(spawnSync("/bin/sh", ["-n", "-c", cmd]).status).toBe(0)
    expect(() => buildStartUpgradeCmd("/opt/ludus-ux", "v1.3.3", "#".repeat(80_000))).toThrow("size limit")
  })

  it("refuses to start an upgrade with a bad tag or path", () => {
    expect(() => buildStartUpgradeCmd("/opt/ludus-ux", "v1.3.3;rm", SCRIPT)).toThrow("Invalid release tag")
    expect(() => buildStartUpgradeCmd("/opt/ludus-ux", "main", SCRIPT)).toThrow("Invalid release tag")
    expect(() => buildStartUpgradeCmd("/opt/../tmp", "v1.3.3", SCRIPT)).toThrow("Unsafe repository path")
  })

  it("trusts only this clone when root git would otherwise refuse it, and reports a dirty tree", () => {
    const repo = realpathSync(mkdtempSync(path.join(tmpdir(), "lux-probe-owned-")))
    const bin = path.join(repo, "bin")
    const log = path.join(repo, "git.args")
    mkdirSync(path.join(repo, "scripts"))
    mkdirSync(bin)
    mkdirSync(path.join(repo, ".git"))
    writeFileSync(path.join(repo, "docker-compose.yml"), "services: {}\n")
    writeFileSync(path.join(repo, "scripts/upgrade.sh"), "#!/bin/sh\nexit 0\n")
    writeFileSync(path.join(repo, "README"), "dirty\n")
    writeFileSync(
      path.join(bin, "git"),
      `#!/bin/sh
printf '%s\\n' "$*" >> ${JSON.stringify(log)}
found=
i=0
count=\${GIT_CONFIG_COUNT:-0}
while [ "$i" -lt "$count" ]; do
  eval "key=\\$GIT_CONFIG_KEY_$i"
  eval "val=\\$GIT_CONFIG_VALUE_$i"
  if [ "$key" = "safe.directory" ] && [ "$val" = "*" ]; then
    echo "fatal: wildcard safe.directory" >&2
    exit 1
  fi
  if [ "$key" = "safe.directory" ] && [ -f "$val/docker-compose.yml" ] && [ -f "$val/scripts/upgrade.sh" ]; then found=1; fi
  i=$((i + 1))
done
case "$*" in
  *"--global"*) echo "fatal: global git config" >&2; exit 1 ;;
esac
if [ "$found" != 1 ]; then
  echo "fatal: detected dubious ownership in repository" >&2
  exit 128
fi
case "$1" in
  rev-parse)
    if [ "$2" = "--is-inside-work-tree" ]; then exit 0; fi
    if [ "$2" = "--abbrev-ref" ]; then printf 'main\\n'; exit 0; fi
    exit 1
    ;;
  status)
    printf ' M README\\n'
    exit 0
    ;;
  describe)
    exit 1
    ;;
esac
exit 1
`,
      { mode: 0o755 },
    )
    chmodSync(path.join(bin, "git"), 0o755)
    const out = execFileSync("bash", ["-c", withStubsFirst(buildHostProbeCmd({ containerRef: "ludus-ux", candidates: [repo] }))], {
      encoding: "utf8",
      env: gitEnv(bin),
    })
    expect(parseHostProbe(out)).toMatchObject({
      canSwitch: true,
      repoPath: normalizeLuxHostRepoPath(repo),
      dirty: true,
      checkout: "main",
      reason: null,
    })
    expect(readFileSync(log, "utf8")).not.toContain("--global")
  })

  it("keeps upgrade disabled when git still cannot read the clone", () => {
    const repo = realpathSync(mkdtempSync(path.join(tmpdir(), "lux-probe-refused-")))
    const bin = path.join(repo, "bin")
    mkdirSync(path.join(repo, "scripts"))
    mkdirSync(bin)
    mkdirSync(path.join(repo, ".git"))
    writeFileSync(path.join(repo, "docker-compose.yml"), "services: {}\n")
    writeFileSync(path.join(repo, "scripts/upgrade.sh"), "#!/bin/sh\nexit 0\n")
    writeFileSync(
      path.join(bin, "git"),
      "#!/bin/sh\necho 'fatal: detected dubious ownership in repository' >&2\nexit 128\n",
      { mode: 0o755 },
    )
    chmodSync(path.join(bin, "git"), 0o755)
    const out = execFileSync("bash", ["-c", withStubsFirst(buildHostProbeCmd({ containerRef: "ludus-ux", candidates: [repo] }))], {
      encoding: "utf8",
      env: gitEnv(bin),
    })
    const cap = parseHostProbe(out)
    expect(cap.canSwitch).toBe(false)
    expect(cap.dirty).toBe(false)
    expect(cap.repoPath).toBe(normalizeLuxHostRepoPath(repo))
    expect(cap.reason).toMatch(/Git could not read this clone/)
  })

  it("reports a failed switch when the build log is longer than the tail", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "lux-upgrade-log-"))
    const file = path.join(dir, "lux-upgrade.log")
    const marker = "=== LUX switch to v1.3.2 started 2026-09-28T00:00:00Z ===\n"
    const error = "Error: tag 'v1.3.2' not found after fetch.\n"
    const build = "Step 12/40 : RUN npm run build\n".repeat(400)
    const exit = "LUX_UPGRADE_EXIT:1\n"
    const early = marker + error + build + exit
    expect(early.length).toBeGreaterThan(8000)
    writeFileSync(file, early)

    const earlyTail = readLuxUpgradeLogTail(8000, file)
    expect(earlyTail.length).toBeLessThan(early.length)
    expect(luxUpgradeFailureFromLog(earlyTail, "v1.3.2")).toBe(
      "Error: tag 'v1.3.2' not found after fetch.",
    )
    expect(luxUpgradeFailureFromLog(earlyTail, "v1.3.4")).toBeNull()

    const late = `${marker}${build}Error: compose build failed\n${exit}`
    writeFileSync(file, late)
    expect(luxUpgradeFailureFromLog(readLuxUpgradeLogTail(8000, file), "v1.3.2")).toBe(
      "Error: compose build failed",
    )

    writeFileSync(file, `${marker}${build}LUX_UPGRADE_EXIT:0\n`)
    expect(luxUpgradeFailureFromLog(readLuxUpgradeLogTail(8000, file), "v1.3.2")).toBeNull()

    const short = marker + error + exit
    writeFileSync(file, short)
    expect(readLuxUpgradeLogTail(8000, file)).toBe(short)
  })

  it("keeps the latest start line and does not reuse an older exit status", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "lux-upgrade-log-"))
    const file = path.join(dir, "lux-upgrade.log")
    const older =
      "=== LUX switch to v1.3.0 started 2026-09-27T00:00:00Z ===\n" +
      "old\n".repeat(5000) +
      "LUX_UPGRADE_EXIT:1\n"
    const newer =
      "=== LUX switch to v1.3.2 started 2026-09-28T00:00:00Z ===\nError: boom\nLUX_UPGRADE_EXIT:1\n"
    writeFileSync(file, older + newer)
    const tail = readLuxUpgradeLogTail(8000, file)
    expect(luxUpgradeFailureFromLog(tail, "v1.3.2")).toBe("Error: boom")
    expect(luxUpgradeFailureFromLog(tail, "v1.3.0")).toBeNull()

    const stillRunning =
      older + "=== LUX switch to v1.3.2 started 2026-09-28T00:00:00Z ===\n" + "build\n".repeat(5000)
    writeFileSync(file, stillRunning)
    expect(luxUpgradeFailureFromLog(readLuxUpgradeLogTail(8000, file), "v1.3.2")).toBeNull()

    const marker = "=== LUX switch to v1.3.2 started 2026-09-28T00:00:00Z ===\n"
    const exit = "LUX_UPGRADE_EXIT:1\n"
    writeFileSync(file, marker + "build\n".repeat(5000) + exit)
    expect(marker.length).toBeLessThan(60)
    expect(marker.length + exit.length).toBeGreaterThan(60)
    expect(luxUpgradeFailureFromLog(readLuxUpgradeLogTail(60, file), "v1.3.2")).toBe(
      "Version switch exited 1",
    )
  })

  it("sees a dirty file in a real clone the current user owns", () => {
    const repo = realpathSync(mkdtempSync(path.join(tmpdir(), "lux-probe-real-")))
    mkdirSync(path.join(repo, "scripts"))
    writeFileSync(path.join(repo, "docker-compose.yml"), "services: {}\n")
    writeFileSync(path.join(repo, "scripts/upgrade.sh"), "#!/bin/sh\nexit 0\n")
    execFileSync("git", ["init", "-q"], { cwd: repo })
    writeFileSync(path.join(repo, "README"), "dirty\n")
    const out = execFileSync("bash", ["-c", withStubsFirst(buildHostProbeCmd({ containerRef: "ludus-ux", candidates: [repo] }))], {
      encoding: "utf8",
      env: gitEnv(""),
    })
    const cap = parseHostProbe(out)
    expect(cap.canSwitch).toBe(true)
    expect(cap.dirty).toBe(true)
    expect(cap.repoPath).toBe(normalizeLuxHostRepoPath(repo))
    expect(cap.reason).toBeNull()
  })
})

function systemdRunStub(repo: string): string {
  return `#!/bin/sh
script=""
while [ $# -gt 0 ]; do
  case "$1" in
    --setenv=*)
      export "\${1#--setenv=}"
      ;;
    -c)
      shift
      script=$1
      ;;
  esac
  shift
done
export REPO=${JSON.stringify(repo)}
exec /bin/bash -c "$script"
`
}

/** Stub docker so host probe tests do not pick up a real ludus-ux bind mount from the dev machine. */
function writeProbeDockerStub(bin: string): void {
  const docker = path.join(bin, "docker")
  try {
    writeFileSync(docker, "#!/bin/sh\nexit 0\n", { mode: 0o755, flag: "wx" })
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EEXIST") return
    throw err
  }
  chmodSync(docker, 0o755)
}

/**
 * The host script puts the system PATH first, so /usr/bin/git, docker, and
 * systemd-run on a CI image run instead of the test stubs. Re-encode the same
 * script with the caller's PATH first so those stubs are the ones called.
 */
function withStubsFirst(command: string): string {
  return hostScriptCallerPathFirst(command)
}

function gitEnv(bin: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env }
  const pathParts: string[] = []
  const binHasDocker = Boolean(bin && existsSync(path.join(bin, "docker")))
  if (!binHasDocker) {
    const dockerStubBin = mkdtempSync(path.join(tmpdir(), "lux-docker-stub-"))
    writeProbeDockerStub(dockerStubBin)
    pathParts.push(dockerStubBin)
  }
  if (bin) pathParts.push(bin)
  env.PATH = `${pathParts.join(path.delimiter)}${path.delimiter}${env.PATH ?? ""}`
  delete env.GIT_CONFIG_COUNT
  for (const key of Object.keys(env)) {
    if (key.startsWith("GIT_CONFIG_KEY_") || key.startsWith("GIT_CONFIG_VALUE_")) delete env[key]
  }
  return env
}

describe("upgrade.sh dubious ownership", () => {
  it("marks this clone safe for the switch and stops when git still refuses it", () => {
    const root = realpathSync(mkdtempSync(path.join(tmpdir(), "lux-upgrade-sh-")))
    const bin = path.join(root, "bin")
    const log = path.join(root, "git.args")
    mkdirSync(path.join(root, "scripts"))
    mkdirSync(bin)
    writeFileSync(path.join(root, "docker-compose.yml"), "services: {}\n")
    copyFileSync(
      path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../scripts/upgrade.sh"),
      path.join(root, "scripts/upgrade.sh"),
    )
    copyFileSync(
      path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../scripts/lux-verify-tag.sh"),
      path.join(root, "scripts/lux-verify-tag.sh"),
    )
    copyFileSync(
      path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../scripts/lux-git-identity.sh"),
      path.join(root, "scripts/lux-git-identity.sh"),
    )
    writeFileSync(
      path.join(bin, "git"),
      `#!/bin/sh
printf '%s\\n' "$*" >> ${JSON.stringify(log)}
case "$*" in
  *"--global"*|config*) echo "fatal: global git config" >&2; exit 1 ;;
esac
found=
i=0
count=\${GIT_CONFIG_COUNT:-0}
while [ "$i" -lt "$count" ]; do
  eval "key=\\$GIT_CONFIG_KEY_$i"
  eval "val=\\$GIT_CONFIG_VALUE_$i"
  if [ "$key" = "safe.directory" ] && [ "$val" = "*" ]; then
    echo "fatal: wildcard safe.directory" >&2
    exit 1
  fi
  if [ "$key" = "safe.directory" ] && [ -f "$val/scripts/upgrade.sh" ]; then found=1; fi
  i=$((i + 1))
done
if [ "$found" != 1 ]; then
  echo "fatal: detected dubious ownership in repository" >&2
  exit 128
fi
case "$1" in
  rev-parse) exit 0 ;;
esac
exit 0
`,
      { mode: 0o755 },
    )
    writeFileSync(
      path.join(bin, "docker"),
      `#!/bin/sh
printf '%s\\n' "docker $*" >> ${JSON.stringify(log)}
case "$1" in
  compose) exit 0 ;;
esac
exit 1
`,
      { mode: 0o755 },
    )
    writeFileSync(path.join(bin, "docker-compose"), "#!/bin/sh\nexit 1\n", { mode: 0o755 })
    chmodSync(path.join(bin, "git"), 0o755)
    chmodSync(path.join(bin, "docker"), 0o755)
    chmodSync(path.join(bin, "docker-compose"), 0o755)
    const trusted = spawnSync("bash", [path.join(root, "scripts/upgrade.sh")], {
      encoding: "utf8",
      env: gitEnv(bin),
    })
    const trustedText = `${trusted.stdout ?? ""}${trusted.stderr ?? ""}`
    const trustedLog = readFileSync(log, "utf8")
    expect(trusted.status).not.toBe(0)
    expect(trustedText).not.toMatch(/not a git repository/)
    expect(trustedText).not.toMatch(/another user owns it/)
    expect(trustedLog).toContain("rev-parse --is-inside-work-tree")
    expect(trustedLog).toMatch(/docker compose/)
    expect(trustedLog).not.toContain("--global")

    writeFileSync(log, "")
    writeFileSync(path.join(bin, "git"), "#!/bin/sh\necho 'fatal: detected dubious ownership in repository' >&2\nexit 128\n", {
      mode: 0o755,
    })
    chmodSync(path.join(bin, "git"), 0o755)
    const refused = spawnSync("bash", [path.join(root, "scripts/upgrade.sh")], {
      encoding: "utf8",
      env: gitEnv(bin),
    })
    const refusedText = `${refused.stdout ?? ""}${refused.stderr ?? ""}`
    expect(refused.status).not.toBe(0)
    expect(refusedText).toMatch(/another user owns it/)
    expect(refusedText).not.toMatch(/Checking out/)
    expect(readFileSync(log, "utf8")).toBe("")
  })
})
