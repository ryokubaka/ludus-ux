import { execFileSync, spawnSync } from "node:child_process"
import {
  chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { afterAll, beforeAll, describe, expect, it } from "vitest"

/** The scripts an installed v1.7.5 really runs on its way to this release. */
const OLD = path.join(process.cwd(), "src/lib/lux/fixtures/upgrade-v1.7.5")
const HELPERS = ["upgrade.sh", "lux-git-identity.sh", "lux-verify-tag.sh"]
const NOBODY = 65534
const root = process.getuid?.() === 0
const has = (cmd: string) => spawnSync("sh", ["-c", `command -v ${cmd}`]).status === 0

let base = ""
beforeAll(() => {
  base = mkdtempSync(path.join(tmpdir(), "lux-hop-"))
  chmodSync(base, 0o755)
})
afterAll(() => rmSync(base, { recursive: true, force: true }))

const git = (cwd: string, ...args: string[]) =>
  execFileSync(
    "git",
    ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "safe.directory=*", ...args],
    { cwd, encoding: "utf8", stdio: "pipe" },
  ).trim()

/** An installed v1.7.5 clone, and a remote whose v1.8.0 holds this tree's scripts. */
function stage() {
  const dir = mkdtempSync(path.join(base, "case-"))
  chmodSync(dir, 0o755)
  const [origin, repo, bin] = ["origin", "repo", "bin"].map((name) => path.join(dir, name))
  mkdirSync(bin)
  mkdirSync(path.join(origin, "scripts"), { recursive: true })
  git(origin, "init", "-q", "-b", "main")
  for (const name of HELPERS) copyFileSync(path.join(OLD, name), path.join(origin, "scripts", name))
  writeFileSync(path.join(origin, "docker-compose.yml"), "services: {}\n")
  writeFileSync(path.join(origin, ".gitignore"), "data/\n.env\n")
  git(origin, "add", ".")
  git(origin, "commit", "-qm", "v1.7.5")
  git(origin, "tag", "v1.7.5")
  git(dir, "clone", "-q", origin, repo)
  cpSync(path.join(process.cwd(), "scripts"), path.join(origin, "scripts"), { recursive: true })
  copyFileSync(path.join(process.cwd(), "docker-compose.yml"), path.join(origin, "docker-compose.yml"))
  git(origin, "add", ".")
  git(origin, "commit", "-qm", "v1.8.0")
  git(origin, "tag", "v1.8.0")
  mkdirSync(path.join(repo, "data"))
  writeFileSync(path.join(repo, ".env"), "APP=1\n")
  const calls = path.join(dir, "docker-calls")
  writeFileSync(path.join(bin, "docker"), `#!/bin/sh\necho "$*" >> ${calls}\n`, { mode: 0o755 })
  return { dir, origin, repo, bin, calls }
}

function run(s: ReturnType<typeof stage>, script: string, target: string, env: Record<string, string> = {}) {
  const res = spawnSync("bash", [script, target], {
    encoding: "utf8",
    env: { NODE_ENV: "test", HOME: base, PATH: `${s.bin}:${process.env.PATH}`, LUX_UPGRADE_YES: "1", REPO: s.repo, ...env },
  })
  return { status: res.status, output: `${res.stdout}${res.stderr}` }
}

const inRepo = (s: { repo: string }) => path.join(s.repo, "scripts", "upgrade.sh")

describe("switching from an installed v1.7.5", () => {
  it("reaches the new release from the Docker launcher, which runs the checkout's v1.7.5 script", () => {
    const s = stage()
    const res = run(s, inRepo(s), "v1.8.0")
    expect(res.status, res.output).toBe(0)
    expect(git(s.repo, "rev-parse", "HEAD")).toBe(git(s.origin, "rev-parse", "v1.8.0"))
    expect(git(s.repo, "status", "--porcelain")).toBe("")
    expect(readFileSync(s.calls, "utf8")).toContain("compose up -d --build")
    expect(readFileSync(path.join(s.repo, ".env"), "utf8")).toBe("APP=1\n")
    expect(readFileSync(inRepo(s), "utf8")).toBe(readFileSync("scripts/upgrade.sh", "utf8"))
  })

  it("takes a branch with the release's name, even with a pinned key", () => {
    const s = stage()
    git(s.origin, "branch", "v1.8.0", "main")
    const res = run(s, inRepo(s), "v1.8.0", { LUX_UPGRADE_TRUSTED_KEY: "/nonexistent/key.asc" })
    expect(res.status, res.output).toBe(0)
    expect(res.output).toContain("Checking out branch v1.8.0")
  })

  it("stops before it changes anything on the SSH fallback", () => {
    const s = stage()
    const before = git(s.repo, "rev-parse", "HEAD")
    const drop = path.join(s.dir, "drop")
    mkdirSync(drop)
    const sent = path.join(drop, "tmp.abc")
    // v1.7.5 joined these two and left out lux-git-identity.sh.
    writeFileSync(sent, ["lux-verify-tag.sh", "upgrade.sh"].map((n) => readFileSync(path.join(OLD, n), "utf8")).join("\n"))
    const res = run(s, sent, "v1.8.0")
    expect(res.status).not.toBe(0)
    expect(res.output).toContain("lux-git-identity.sh: No such file")
    expect(git(s.repo, "rev-parse", "HEAD")).toBe(before)
    expect(existsSync(s.calls) ? readFileSync(s.calls, "utf8") : "").not.toContain("up -d")
  })

  it.skipIf(!root || !has("runuser"))("lets the next switch run as the owner after v1.7.5 left files to root", () => {
    const s = stage()
    execFileSync("chown", ["-R", `${NOBODY}:${NOBODY}`, s.repo])
    const hop = run(s, inRepo(s), "v1.8.0")
    expect(hop.status, hop.output).toBe(0)
    const rootOwned = () => execFileSync("find", [s.repo, "-user", "0"], { encoding: "utf8" }).trim().split("\n").filter(Boolean)
    expect(rootOwned()).toContain(inRepo(s))

    writeFileSync(path.join(s.origin, "NEXT"), "next\n")
    git(s.origin, "add", ".")
    git(s.origin, "commit", "-qm", "v1.8.1")
    git(s.origin, "tag", "v1.8.1")
    execFileSync("chown", ["-R", `${NOBODY}:${NOBODY}`, s.origin])
    const next = run(s, inRepo(s), "v1.8.1")
    expect(next.status, next.output).toBe(0)
    expect(git(s.repo, "rev-parse", "HEAD")).toBe(git(s.origin, "rev-parse", "v1.8.1"))
    expect(rootOwned()).toEqual([])
  })
})
