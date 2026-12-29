/**
 * A signed upgrade must verify the tag in a keyring that holds only the
 * configured public key. A key that is already in the caller's own keyring,
 * or that git would use, must not make a tag pass.
 */
import { execFileSync, spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { afterAll, beforeAll, describe, expect, it } from "vitest"

const VERIFIER = path.join(process.cwd(), "scripts", "lux-verify-tag.sh")

let base = ""
let ambient = ""
let repo = ""
let trustedKey = ""
let trustedFpr = ""
let otherFpr = ""
let commit = ""

const isolatedEnv = (): NodeJS.ProcessEnv => ({
  NODE_ENV: "test",
  PATH: process.env.PATH ?? "/usr/bin:/bin",
  HOME: base,
  GNUPGHOME: ambient,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  LC_ALL: "C",
})

function gpg(...args: string[]): string {
  return execFileSync("gpg", ["--batch", "--quiet", ...args], { encoding: "utf8", env: isolatedEnv(), stdio: "pipe" })
}

function newKey(name: string): string {
  gpg("--passphrase", "", "--quick-gen-key", `${name} <${name}@example.invalid>`, "ed25519", "sign", "never")
  const listing = gpg("--with-colons", "--list-keys", `${name}@example.invalid`)
  return /^fpr:+([0-9A-F]{40}):/m.exec(listing)![1]
}

function git(...args: string[]): string {
  return execFileSync(
    "git",
    ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "gpg.program=gpg", ...args],
    { cwd: repo, encoding: "utf8", env: isolatedEnv(), stdio: "pipe" },
  ).trim()
}

function ambientFingerprints(): string[] {
  return [...gpg("--with-colons", "--list-keys").matchAll(/^fpr:+([0-9A-F]{40}):/gm)].map((m) => m[1]).sort()
}

function verify(tag: string, env: Record<string, string> = {}) {
  const script = `lux_as_owner() { "$@"; }
. "$1"
lux_verify_signed_tag "$2"
rc=$?
printf 'commit=%s\\n' "$LUX_VERIFIED_COMMIT"
exit $rc`
  const res = spawnSync("bash", ["-c", script, "verify", VERIFIER, tag], {
    cwd: repo,
    encoding: "utf8",
    env: { ...isolatedEnv(), LUX_UPGRADE_TRUSTED_KEY: trustedKey, ...env },
  })
  const verified = /^commit=(.*)$/m.exec(res.stdout)?.[1] ?? ""
  return { status: res.status, verified, output: `${res.stdout}${res.stderr}` }
}

beforeAll(() => {
  base = mkdtempSync(path.join(tmpdir(), "lux-tag-pin-"))
  ambient = path.join(base, "gnupg")
  mkdirSync(ambient, { mode: 0o700 })
  repo = path.join(base, "repo")
  mkdirSync(repo)

  trustedFpr = newKey("trusted")
  otherFpr = newKey("other")
  trustedKey = path.join(base, "trusted.asc")
  writeFileSync(trustedKey, gpg("--armor", "--export", trustedFpr))

  git("init", "-q", "-b", "main")
  writeFileSync(path.join(repo, "VERSION"), "1\n")
  git("add", ".")
  git("commit", "-qm", "one")
  commit = git("rev-parse", "HEAD")
  git("-c", `user.signingkey=${trustedFpr}`, "tag", "-s", "-m", "good", "v1.0.0")
  git("-c", `user.signingkey=${otherFpr}`, "tag", "-s", "-m", "other", "v1.0.1")
})

afterAll(() => {
  if (ambient) spawnSync("gpgconf", ["--homedir", ambient, "--kill", "all"], { env: isolatedEnv() })
  if (base) rmSync(base, { recursive: true, force: true })
})

describe("signed upgrade tags", () => {
  it("accepts a tag signed by the trusted key and returns the commit inside it", () => {
    const res = verify("v1.0.0")
    expect(res.status, res.output).toBe(0)
    expect(res.verified).toBe(commit)

    const pinned = verify("v1.0.0", { LUX_UPGRADE_TRUSTED_FPR: trustedFpr })
    expect(pinned.status, pinned.output).toBe(0)
    expect(pinned.verified).toBe(commit)
  })

  it("rejects a tag signed by another key that the caller's keyring already trusts", () => {
    expect(ambientFingerprints()).toContain(otherFpr)
    git("verify-tag", "v1.0.1")

    const res = verify("v1.0.1")
    expect(res.status, res.output).toBe(1)
    expect(res.verified).toBe("")
    expect(res.output).toContain("failed signature verification")

    const pinned = verify("v1.0.1", { LUX_UPGRADE_TRUSTED_FPR: trustedFpr })
    expect(pinned.status, pinned.output).toBe(1)
    expect(pinned.verified).toBe("")
  })

  it("does not import the trusted key into the caller's keyring", () => {
    const empty = path.join(base, "empty-gnupg")
    mkdirSync(empty, { mode: 0o700 })
    try {
      const res = verify("v1.0.0", { GNUPGHOME: empty })
      expect(res.status, res.output).toBe(0)
      const listing = spawnSync("gpg", ["--batch", "--with-colons", "--list-keys"], {
        encoding: "utf8",
        env: { ...isolatedEnv(), GNUPGHOME: empty },
      })
      expect(listing.stdout).not.toMatch(/^fpr:/m)
    } finally {
      spawnSync("gpgconf", ["--homedir", empty, "--kill", "all"], { env: isolatedEnv() })
    }
  })
})
