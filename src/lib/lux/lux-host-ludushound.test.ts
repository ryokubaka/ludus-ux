import { execFileSync, spawnSync } from "node:child_process"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"

let base = ""
let opt = ""
let origin = ""
let helper = ""

function git(cwd: string, ...args: string[]) {
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { cwd, stdio: "pipe" })
}

/** The real helper, with /opt moved into the test directory and GitHub pointed at a local origin. */
function run(...args: string[]) {
  const res = spawnSync("bash", [helper, ...args], {
    encoding: "utf8",
    env: {
      NODE_ENV: "test",
      HOME: base,
      PATH: `${path.join(base, "bin")}:${process.env.PATH}`,
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: `url.${origin}.insteadOf`,
      GIT_CONFIG_VALUE_0: "https://github.com/bagelByt3s/LudusHound.git",
    },
  })
  return { status: res.status, output: `${res.stdout}${res.stderr}` }
}

beforeEach(() => {
  base = mkdtempSync(path.join(tmpdir(), "lux-ludushound-"))
  opt = path.join(base, "opt")
  mkdirSync(opt)
  mkdirSync(path.join(base, "bin"))
  // The helper insists on root. File access still uses the real test account.
  writeFileSync(path.join(base, "bin", "id"), "#!/bin/sh\necho 0\n", { mode: 0o755 })
  writeFileSync(
    path.join(base, "bin", "go"),
    `#!/bin/sh
echo "$PWD $*" >> ${base}/go.log
case "$1" in
  mod) [ "$2" != init ] || echo module LudusHound > go.mod ;;
  build) [ -f LudusHound.go ] && [ ! -e Collections ] || exit 1; printf built > "$4" ;;
esac
`,
    { mode: 0o755 },
  )
  origin = path.join(base, "origin")
  mkdirSync(path.join(origin, "Collections"), { recursive: true })
  writeFileSync(path.join(origin, "LudusHound.go"), "package main\n")
  writeFileSync(path.join(origin, ".gitignore"), "LudusHound\nTmp/\n")
  writeFileSync(path.join(origin, "Collections", "c.tar.gz"), "x")
  git(origin, "init", "-q", "-b", "main")
  git(origin, "add", ".")
  git(origin, "commit", "-qm", "one")

  const source = readFileSync(path.join(process.cwd(), "scripts/lux-host/lux-host"), "utf8")
  const moved = source.replace(/^is_goad_root\(\).*$/m, (line) => line.replaceAll("/opt/", `${opt}/`))
    .replace('realpath_under "$root" /opt)', `realpath_under "$root" ${opt})`)
    // A real Go on the test machine must not win over the stub.
    .replaceAll("/usr/local/go/bin", path.join(base, "bin"))
  expect(moved).not.toBe(source)
  helper = path.join(base, "lux-host")
  writeFileSync(helper, moved)
})

afterEach(() => rmSync(base, { recursive: true, force: true }))

describe("lux-host LudusHound operations", () => {
  it("clones, then fast-forwards, and opens the workspaces folder to every user", () => {
    const root = path.join(opt, "LudusHound")
    expect(run("ludushound-repo", root)).toMatchObject({ status: 0, output: expect.stringContaining("CLONE_OK clone") })
    expect(statSync(path.join(root, "workspaces")).mode & 0o7777).toBe(0o1777)

    writeFileSync(path.join(origin, "NEW"), "x")
    git(origin, "add", ".")
    git(origin, "commit", "-qm", "two")
    expect(run("ludushound-repo", root)).toMatchObject({ status: 0, output: expect.stringContaining("CLONE_OK pull") })
    expect(existsSync(path.join(root, "NEW"))).toBe(true)
  })

  it("builds in a copy and leaves only the binary in the clone", () => {
    const root = path.join(opt, "LudusHound")
    run("ludushound-repo", root)
    expect(run("ludushound-build", root)).toMatchObject({ status: 0, output: expect.stringContaining("BUILD_OK") })
    expect(readFileSync(path.join(root, "LudusHound"), "utf8")).toBe("built")
    expect(existsSync(path.join(root, "go.mod"))).toBe(false)
    const buildDir = readFileSync(path.join(base, "go.log"), "utf8").split(" ")[0]
    expect(buildDir).toMatch(/^\/tmp\/lux-ludushound-build\./)
    expect(existsSync(path.dirname(buildDir))).toBe(false)
  })

  it("fails when the workspaces folder cannot be opened to every user", () => {
    const root = path.join(opt, "LudusHound")
    run("ludushound-repo", root)
    chmodSync(path.join(root, "workspaces"), 0o700)
    writeFileSync(path.join(base, "bin", "chmod"), "#!/bin/sh\nexit 1\n", { mode: 0o755 })
    for (const op of ["ludushound-repo", "ludushound-build"]) {
      const res = run(op, root)
      expect(res).toMatchObject({ status: 2, output: expect.stringContaining("cannot be opened to every user") })
      expect(res.output).not.toMatch(/CLONE_OK|BUILD_OK/)
    }
  })

  it("leaves a folder that is not a LudusHound clone alone", () => {
    const other = path.join(opt, "other")
    mkdirSync(other)
    writeFileSync(path.join(other, "keep"), "x")
    for (const op of ["ludushound-repo", "ludushound-build"]) {
      expect(run(op, other)).toMatchObject({ status: 2, output: expect.stringContaining("not a LudusHound clone") })
    }
    expect(existsSync(path.join(other, "keep"))).toBe(true)
  })

  it("refuses paths outside /opt, inside /opt/ludus, and through a symlink", () => {
    symlinkSync("/etc", path.join(opt, "link"))
    mkdirSync(path.join(opt, "ludus", "ranges"), { recursive: true })
    symlinkSync(path.join(opt, "ludus", "ranges"), path.join(opt, "alias"))
    for (const bad of ["/etc/LudusHound", `${opt}/ludus`, `${opt}/ludus/x`, `${opt}/../x`, `${opt}/a;id`, path.join(opt, "link"), path.join(opt, "alias"), ""]) {
      for (const op of ["ludushound-repo", "ludushound-build"]) expect(run(op, bad).status, `${op} ${bad}`).toBe(2)
    }
    expect(run("ludushound-repo").status).toBe(2)
    expect(run("ludushound-repo", path.join(opt, "a"), "b").status).toBe(2)
  })
})
