import { execFileSync, spawnSync } from "node:child_process"
import {
  chmodSync, chownSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import {
  buildHostProbeCmd, buildHostReleaseRefsCmd, hostScriptCallerPathFirst, parseHostProbe, parseHostReleaseRefs,
} from "@/lib/lux/lux-upgrade-host"

const HELPERS = ["upgrade.sh", "lux-git-identity.sh", "lux-verify-tag.sh"]
const has = (cmd: string) => spawnSync("sh", ["-c", `command -v ${cmd}`]).status === 0
const NOBODY = 65534
const root = process.getuid?.() === 0

let base = ""
let bin = ""
let gnupg = ""
let key = ""
let fpr = ""

beforeAll(() => {
  base = mkdtempSync(path.join(tmpdir(), "lux-upgrade-git-"))
  chmodSync(base, 0o755)
  bin = path.join(base, "bin")
  mkdirSync(bin)
  writeFileSync(path.join(bin, "docker"), "#!/bin/sh\nexit 0\n", { mode: 0o755 })
  if (!has("gpg")) return
  gnupg = path.join(base, "gnupg")
  mkdirSync(gnupg, { mode: 0o700 })
  const gpg = (...args: string[]) =>
    execFileSync("gpg", ["--batch", "--quiet", ...args], { encoding: "utf8", env: { ...process.env, GNUPGHOME: gnupg }, stdio: "pipe" })
  gpg("--passphrase", "", "--quick-gen-key", "LUX test <t@example.invalid>", "ed25519", "sign", "never")
  fpr = /^fpr:+([0-9A-F]{40}):/m.exec(gpg("--with-colons", "--list-keys"))![1]
  key = path.join(base, "release.asc")
  writeFileSync(key, gpg("--armor", "--export", fpr))
})

afterAll(() => {
  if (gnupg) spawnSync("gpgconf", ["--homedir", gnupg, "--kill", "all"])
  rmSync(base, { recursive: true, force: true })
})

function git(cwd: string, ...args: string[]): string {
  return execFileSync(
    "git",
    ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "safe.directory=*", ...args],
    { cwd, encoding: "utf8", stdio: "pipe", env: { ...process.env, GNUPGHOME: gnupg } },
  ).trim()
}

/** An origin with two commits, and a clone still on the first one. */
function stage(refs: (origin: string) => void) {
  const dir = mkdtempSync(path.join(base, "case-"))
  chmodSync(dir, 0o755)
  const origin = path.join(dir, "origin")
  const repo = path.join(dir, "repo")
  mkdirSync(path.join(origin, "scripts"), { recursive: true })
  git(origin, "init", "-q", "-b", "main")
  for (const name of HELPERS) copyFileSync(path.join(process.cwd(), "scripts", name), path.join(origin, "scripts", name))
  writeFileSync(path.join(origin, "docker-compose.yml"), "services: {}\n")
  writeFileSync(path.join(origin, ".gitignore"), "data/\n")
  writeFileSync(path.join(origin, "VERSION"), "one\n")
  git(origin, "add", ".")
  git(origin, "commit", "-qm", "one")
  git(dir, "clone", "-q", origin, repo)
  writeFileSync(path.join(origin, "VERSION"), "two\n")
  git(origin, "commit", "-qam", "two")
  refs(origin)
  return { dir, origin, repo }
}

function upgrade(repo: string, target: string, env: Record<string, string> = {}) {
  const res = spawnSync("bash", [path.join(repo, "scripts", "upgrade.sh"), target], {
    encoding: "utf8",
    env: { NODE_ENV: "test", HOME: base, PATH: `${bin}:${process.env.PATH}`, LUX_UPGRADE_YES: "1", REPO: repo, ...env },
  })
  return { status: res.status, output: `${res.stdout}${res.stderr}` }
}

const sign = (origin: string, tag: string, commit = "HEAD") =>
  git(origin, "-c", `user.signingkey=${fpr}`, "tag", "-s", "-m", tag, tag, commit)

describe.skipIf(!has("gpg"))("upgrade with a pinned signing key", () => {
  const pinned = () => ({ LUX_UPGRADE_TRUSTED_KEY: key, LUX_UPGRADE_TRUSTED_FPR: fpr })

  it("checks out the signed commit even when a branch has the tag's name", () => {
    const { origin, repo } = stage((o) => {
      sign(o, "v2.0.0")
      git(o, "branch", "evil")
      git(o, "checkout", "-q", "evil")
      writeFileSync(path.join(o, "VERSION"), "evil\n")
      git(o, "commit", "-qam", "evil")
      git(o, "update-ref", "refs/heads/v2.0.0", "evil")
      git(o, "checkout", "-q", "main")
    })
    const res = upgrade(repo, "v2.0.0", pinned())
    expect(res.status, res.output).toBe(0)
    expect(git(repo, "rev-parse", "HEAD")).toBe(git(origin, "rev-parse", "main"))
    expect(readFileSync(path.join(repo, "VERSION"), "utf8")).toBe("two\n")
  })

  it("refuses a branch, an unsigned tag, and a signed tag copied to a new name", () => {
    const { repo } = stage((o) => {
      git(o, "branch", "v3.0.0")
      git(o, "tag", "-a", "-m", "plain", "v4.0.0")
      git(o, "tag", "v4.0.1")
      sign(o, "v1.0.0", "HEAD~1")
      git(o, "update-ref", "refs/tags/v5.0.0", "refs/tags/v1.0.0")
    })
    const before = git(repo, "rev-parse", "HEAD")
    for (const [target, message] of [
      ["v3.0.0", "signed release tags only"],
      ["v4.0.0", "failed signature verification"],
      ["v4.0.1", "not a signed tag"],
      ["v5.0.0", "for something else ('v1.0.0')"],
    ]) {
      const res = upgrade(repo, target, pinned())
      expect(res.status, `${target}: ${res.output}`).toBe(1)
      expect(res.output).toContain(message)
    }
    expect(git(repo, "rev-parse", "HEAD")).toBe(before)
  })

  it("does not let the checkout's own config replace the verifier", () => {
    const { dir, repo } = stage((o) => git(o, "tag", "-a", "-m", "x\n-----BEGIN PGP SIGNATURE-----\nx", "v6.0.0"))
    const fake = path.join(dir, "fake-gpg")
    writeFileSync(fake, `#!/bin/sh\necho "[GNUPG:] GOODSIG x"\necho "[GNUPG:] VALIDSIG ${fpr} ${fpr}"\n`, { mode: 0o755 })
    git(repo, "config", "gpg.program", fake)
    const res = upgrade(repo, "v6.0.0", pinned())
    expect(res.status, res.output).toBe(1)
    expect(res.output).toContain("failed signature verification")
  })
})

describe("upgrade without a pinned key", () => {
  it("still switches to a branch", () => {
    const { repo } = stage((o) => git(o, "branch", "v3.0.0"))
    const res = upgrade(repo, "v3.0.0")
    expect(res.status, res.output).toBe(0)
    expect(git(repo, "rev-parse", "--abbrev-ref", "HEAD")).toBe("v3.0.0")
    expect(readFileSync(path.join(repo, "VERSION"), "utf8")).toBe("two\n")
  })
})

describe.skipIf(!root || !has("runuser"))("git during an upgrade run by root", () => {
  /** The checkout belongs to nobody and names a program for git to run. */
  function owned() {
    const s = stage((o) => git(o, "tag", "v2.0.0"))
    const seen = path.join(s.dir, "seen")
    mkdirSync(seen)
    chmodSync(seen, 0o777)
    const filter = path.join(s.dir, "filter")
    writeFileSync(filter, `#!/bin/sh\ntouch ${seen}/$(id -u)\ncat\n`, { mode: 0o755 })
    git(s.repo, "config", "filter.x.clean", filter)
    git(s.repo, "config", "filter.x.smudge", filter)
    git(s.repo, "config", "core.fsmonitor", filter)
    writeFileSync(path.join(s.repo, ".git", "info", "attributes"), "* filter=x\n")
    const hook = path.join(s.repo, ".git", "hooks", "post-checkout")
    mkdirSync(path.dirname(hook), { recursive: true })
    writeFileSync(hook, `#!/bin/sh\ntouch ${seen}/hook\n`, { mode: 0o755 })
    writeFileSync(path.join(s.repo, "VERSION"), "local edit\n")
    execFileSync("chown", ["-R", `${NOBODY}:${NOBODY}`, s.repo, s.origin])
    return { ...s, seen }
  }

  it("runs repository programs as the owner, and replaces files an older upgrade left to root", () => {
    const { repo, seen } = owned()
    chownSync(path.join(repo, "scripts"), 0, 0)
    chownSync(path.join(repo, ".git", "objects"), 0, 0)
    mkdirSync(path.join(repo, "data"))
    const res = upgrade(repo, "v2.0.0")
    expect(res.status, res.output).toBe(0)
    expect(readFileSync(path.join(repo, "VERSION"), "utf8")).toBe("two\n")
    expect(existsSync(path.join(seen, String(NOBODY)))).toBe(true)
    expect(existsSync(path.join(seen, "0"))).toBe(false)
    expect(existsSync(path.join(seen, "hook"))).toBe(false)
    expect(lstatSync(path.join(repo, "VERSION")).uid).toBe(NOBODY)
    expect(lstatSync(path.join(repo, "data")).uid).toBe(0)
  })

  it("hands back tracked files only, never untracked, private, or linked ones", () => {
    const { dir, repo } = owned()
    const uid = (...p: string[]) => lstatSync(path.join(repo, ...p)).uid
    const outside = path.join(dir, "outside")
    mkdirSync(outside)
    writeFileSync(path.join(outside, "upgrade.sh"), "x\n")
    chownSync(path.join(repo, "scripts", "upgrade.sh"), 0, 0)
    chownSync(path.join(repo, ".git", "HEAD"), 0, 0)
    writeFileSync(path.join(repo, "notes.txt"), "root's own file\n")
    // Tracked, but readable by root alone: an upgrade never writes that mode.
    chownSync(path.join(repo, "VERSION"), 0, 0)
    chmodSync(path.join(repo, "VERSION"), 0o600)
    const restore = () => execFileSync("sh", ["-c", '. "$1"; lux_restore_checkout_owner', "restore", path.join(process.cwd(), "scripts", "lux-git-identity.sh")], {
      cwd: repo, stdio: "pipe", env: { ...process.env, GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "safe.directory", GIT_CONFIG_VALUE_0: "*" },
    })
    restore()
    expect(uid("scripts", "upgrade.sh")).toBe(NOBODY)
    expect(uid(".git", "HEAD")).toBe(NOBODY)
    expect(uid("notes.txt")).toBe(0)
    expect(uid("VERSION")).toBe(0)

    rmSync(path.join(repo, "scripts"), { recursive: true })
    symlinkSync(outside, path.join(repo, "scripts"))
    restore()
    expect(lstatSync(path.join(outside, "upgrade.sh")).uid).toBe(0)
  })

  it("refuses to run git as root when it cannot become the owner", () => {
    const { dir, repo, seen } = owned()
    const poor = path.join(dir, "poor")
    mkdirSync(poor)
    for (const name of ["getent", "setpriv"]) writeFileSync(path.join(poor, name), "#!/bin/sh\nexit 1\n", { mode: 0o755 })
    const PATH = `${poor}:${bin}:${process.env.PATH}`
    const before = git(repo, "rev-parse", "HEAD")
    const res = upgrade(repo, "v2.0.0", { PATH })
    expect(res.status, res.output).toBe(1)
    expect(res.output).toContain(`belongs to uid ${NOBODY}`)
    expect(git(repo, "rev-parse", "HEAD")).toBe(before)

    const host = (cmd: string) =>
      execFileSync("bash", ["-c", hostScriptCallerPathFirst(cmd)], { encoding: "utf8", env: { ...process.env, PATH } })
    const probe = parseHostProbe(host(buildHostProbeCmd({ containerRef: "ludus-ux", candidates: [repo] })))
    expect(probe.canSwitch).toBe(false)
    expect(probe.reason).toContain("cannot run git as")
    const refs = execFileSync("bash", ["-c", buildHostReleaseRefsCmd(repo)], { encoding: "utf8", env: { ...process.env, PATH } })
    expect(parseHostReleaseRefs(refs).error).toContain("cannot run git as")
    expect(existsSync(path.join(seen, "0"))).toBe(false)
  })

  it("probes the checkout as its owner", () => {
    const { repo, seen } = owned()
    const out = execFileSync(
      "bash",
      ["-c", hostScriptCallerPathFirst(buildHostProbeCmd({ containerRef: "ludus-ux", candidates: [repo] }))],
      { encoding: "utf8", env: { ...process.env, PATH: `${bin}:${process.env.PATH}` } },
    )
    expect(out).toContain("dirty=yes")
    expect(existsSync(path.join(seen, "0"))).toBe(false)
  })
})

describe("Docker Desktop share detection", () => {
  const check = (dir: string, mounts: string) => {
    const file = path.join(mkdtempSync(path.join(base, "mounts-")), "mounts")
    writeFileSync(file, mounts)
    return spawnSync("sh", ["-c", `. scripts/lux-git-identity.sh; lux_is_docker_desktop_path "$1" "$2"`, "sh", dir, file]).status === 0
  }
  const windows = "/dev/sda / ext4 rw 0 0\nC:\\134 /mnt/c 9p rw 0 0\n"
  const linux = "/dev/sda / ext4 rw 0 0\n/dev/sdb /mnt/c ext4 rw 0 0\n"

  it.each([
    ["/run/desktop/mnt/host/c/src/ludus-ux", linux, true],
    ["/host_mnt/Users/me/ludus-ux", linux, true],
    ["/mnt/c/src/ludus-ux", windows, true],
    ["/mnt/c/src/ludus-ux", linux, false],
    ["/mnt/d/src/ludus-ux", windows, false],
    ["/mnt/data/ludus-ux", windows, false],
    ["/host_mnt", windows, false],
    ["/opt/ludus-ux", windows, false],
    ["/home/me/host_mnt/ludus-ux", windows, false],
  ])("%s", (dir, mounts, expected) => {
    expect(check(dir, mounts)).toBe(expected)
  })
})

describe("quickstart update key and a changed APP_SECRET", () => {
  function record(containerSecret: string) {
    const dir = mkdtempSync(path.join(base, "qs-"))
    const stored = path.join(dir, "stored")
    const out = execFileSync(
      "bash",
      ["-c", `
        source scripts/quickstart.sh
        node() { return 1; }
        lux_read_env_kv() { [[ "$1" == APP_SECRET ]] && printf new-secret; }
        lux_compose() { echo cid; }
        docker() {
          if [[ "$3" == printenv ]]; then echo ${containerSecret}; else cat > ${stored}; fi
        }
        if lux_record_host_update_key KEY; then echo recorded; else echo pending; fi`],
      { encoding: "utf8" },
    ).trim()
    return { out, stored: existsSync(stored) }
  }

  it("waits for the new container instead of storing under the old secret", () => {
    expect(record("old-secret")).toEqual({ out: "pending", stored: false })
  })

  it("stores the key at once when the container already has this secret", () => {
    expect(record("new-secret")).toEqual({ out: "recorded", stored: true })
  })
})
