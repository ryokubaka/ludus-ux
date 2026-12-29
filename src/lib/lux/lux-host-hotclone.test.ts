import { hotcloneHelper } from "../../test-support/hotclone-helper"
import { spawnSync } from "node:child_process"
import { createHmac } from "node:crypto"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { afterAll, describe, expect, it } from "vitest"
import { bashPath, posixPath } from "../../test-support/bash-path"
import { lacks } from "../../test-support/host-capabilities"
import { parseHostFacts } from "@/lib/hotclone/host-parse"

const fixture = mkdtempSync(path.join(tmpdir(), "lux-hc-helper-"))
const helper = hotcloneHelper(fixture)
const opt = posixPath(fixture) + "/opt"
mkdirSync(path.join(fixture, "opt"))
const JOB = "0f8e2b9c-1d2a-4b3c-8d4e-5f6a7b8c9d0e"
const OTHER_JOB = "11111111-2222-4333-8444-555555555555"
const REAL_PYTHON = "#!/bin/sh\nexec /usr/bin/python3 \"$@\"\n"
const LOGGING = (name: string) => `#!/bin/sh\necho "${name} $*" >> "\${LUX_HOST_STUB_LOG}"\nexit 0\n`

function fakeRootBin(stubs: Record<string, string> = {}): string {
  const dir = mkdtempSync(path.join(tmpdir(), "lux-host-hc-"))
  cleanup.push(dir)
  const stub = (name: string, body: string) => writeFileSync(path.join(dir, name), body, { mode: 0o755 })
  stub(
    "id",
    `#!/bin/sh
if [ "$1" = "-u" ] && [ -n "$2" ]; then echo "\${LUX_FAKE_UID:-0}"; exit 0; fi
if [ "$1" = "-u" ]; then echo 0; exit 0; fi
if [ "$1" = "-un" ]; then echo root; exit 0; fi
echo 0
`,
  )
  stub("hostname", "#!/bin/sh\necho ludus\n")
  for (const name of ["systemctl", "pgrep", "lvs"]) stub(name, "#!/bin/sh\nexit 1\n")
  const names = ["pvesh", "qm", "chown", "chmod", "mkdir", "rm", "find", "cat", "date", "python3", "curl", "git", "systemd-run", "install", "sudo", "perl", "qemu-img"]
  for (const name of names) stub(name, "#!/bin/sh\necho \"$0 $*\" >> \"${LUX_HOST_STUB_LOG}\"\nexit 0\n")
  for (const [name, body] of Object.entries(stubs)) stub(name, body)
  return dir
}

type RunResult = { status: number; stdout: string; stderr: string; log: string }

function run(args: string[], stdin = "", stubs: Record<string, string> = {}, env: Record<string, string> = {}): RunResult {
  const bin = fakeRootBin(stubs)
  const log = path.join(bin, "stub.log")
  writeFileSync(log, "")
  const result = spawnSync("bash", [helper, ...args], {
    input: stdin,
    encoding: "utf8",
    env: { ...process.env, TMPDIR: bin, PATH: bashPath(bin), LUX_HOST_STUB_LOG: posixPath(log), ...env },
  })
  return {
    status: result.status ?? 1,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
    log: readFileSync(log, "utf8"),
  }
}

function denied(args: string[], stdin = "", stderr?: RegExp) {
  const out = run(args, stdin)
  expect(out.status, `${args.join(" ")} stderr=${out.stderr}`).toBe(2)
  expect(out.stderr).toMatch(/lux-host:/)
  if (stderr) expect(out.stderr).toMatch(stderr)
  expect(out.log, args.join(" ")).toBe("")
}

/** pvesh that answers from a path → JSON table and logs every call. */
function pveshStub(table: Record<string, unknown>): string {
  const cases = Object.entries(table)
    .map(([p, body]) => `  "${p}") printf '%s' '${JSON.stringify(body)}' ;;`)
    .join("\n")
  return `#!/bin/sh
echo "pvesh $*" >> "$LUX_HOST_STUB_LOG"
case "$2" in
${cases}
  *) exit 1 ;;
esac
`
}

const storageRoot = posixPath(path.join(fixture, "vz"))
mkdirSync(path.join(fixture, "vz", "images"), { recursive: true })

const HOST = {
  "/storage": [{ storage: "local", type: "dir", path: storageRoot, content: "images,iso" }],
  "/pools/SRC1": { poolid: "SRC1", members: [{ id: "qemu/212", type: "qemu", vmid: 212 }] },
  "/pools/TGT1": { poolid: "TGT1", members: [{ id: "qemu/800002", type: "qemu", vmid: 800002 }] },
  "/nodes/ludus/qemu/212/config": { name: "SRC1-elk" },
  "/nodes/ludus/qemu/212/status/current": { status: "running", qmpstatus: "running" },
}

const hostStubs = (extra: Record<string, string> = {}) => ({
  python3: REAL_PYTHON,
  hostname: "#!/bin/sh\necho ludus\n",
  pvesh: pveshStub(HOST),
  ...extra,
})

function draft(overrides: { target?: Record<string, unknown>; nic?: Record<string, unknown>; top?: Record<string, unknown> } = {}) {
  const nic = { model: "virtio", bridge: "vmbr1005", tag: 10, mac: "BC:24:11:3A:9F:02", ...overrides.nic }
  const target = {
    source_vmid: 212,
    name: "TGT1-elk",
    description: '{ "groups": ["TGT1", "TGT1_linux"], }',
    net: [nic],
    ...overrides.target,
  }
  return JSON.stringify({ version: 1, node: "ludus", storage: "local", targets: [target], ...overrides.top })
}

const cleanup: string[] = [fixture]
afterAll(() => {
  for (const dir of cleanup) rmSync(dir, { recursive: true, force: true })
})

describe("lux-host Hot Clone operations", () => {
  it("is version 20 and reports a host without the plugin", () => {
    expect(run(["version"]).stdout.trim()).toBe("20")
    const out = run(["hotclone-status"])
    expect(out.status, out.stderr).toBe(0)
    expect(out.stdout).toMatch(/^installed=no$/m)
    expect(out.stdout).toMatch(/^cli=missing$/m)
    expect(out.stdout).toMatch(/^api=skipped$/m)
    expect(out.stdout).toMatch(/^needs_repair=no$/m)
    expect(out.stdout).toMatch(/^lux_host_version=20$/m)
    expect(out.stdout).toMatch(/^check_json=$/m)
    expect(out.stdout).toMatch(/^registered=no$/m)
    const registry = path.join(fixture, "Nodes.pm")
    writeFileSync(registry, 'use PVE::API2::HotClone;\nsubclass => "PVE::API2::HotClone"\n')
    try {
      expect(run(["hotclone-status"]).stdout).toMatch(/^registered=yes$/m)
    } finally {
      rmSync(registry)
    }
  })

  it("every new operation rejects a bad argument before it runs a host tool", () => {
    denied(["hotclone-status", "extra"])
    denied(["hotclone-install"])
    denied(["hotclone-install", "pinned"])
    denied(["hotclone-install", "latest", "v0.2.0"])
    denied(["hotclone-install", "pinned", "0.2.0"])
    denied(["hotclone-install", "pinned", "v0.2.0;id"])
    denied(["hotclone-install", "pinned", "v0.2.0"])
    denied(["hotclone-install", "signed", "v0.2.0", "extra"])
    denied(["hotclone-tags", "extra"])
    denied(["hotclone-tags", "tag"])
    denied(["hotclone-tags", "tag", "v0.1.0"], "", /tag/)
    denied(["hotclone-tags", "tag", "v0.3.0"], "", /tag/)
    denied(["hotclone-tags", "signed", "extra"])
    denied(["hotclone-repair", "extra"])
    denied(["hotclone-uninstall", "--force"])
    denied(["hotclone-facts"])
    denied(["hotclone-facts", "../etc"])
    denied(["hotclone-facts", "a b"])
    denied(["hotclone-target-probe", "TGT1"])
    denied(["hotclone-target-probe", "TGT1", "0"])
    denied(["hotclone-target-probe", "TGT1", "12345"])
    denied(["hotclone-target-probe", "TGT;1", "7"])
    denied(["hotclone-clone-start", "not-a-uuid", "SRC1", "TGT1"], draft())
    denied(["hotclone-clone-start", JOB, "SRC1", "SRC1"], draft())
    denied(["hotclone-clone-start", JOB, "SRC1", "TGT;1"], draft())
    denied(["hotclone-clone-start", JOB, "SRC1", "TGT1"], "", /empty plan/)
    denied(["hotclone-clone-start", JOB, "SRC1", "TGT1"], "x".repeat(262145), /too large/)
    denied(["hotclone-clone-status", "bad", "0"])
    denied(["hotclone-clone-status", JOB, "-1"])
    denied(["hotclone-clone-status", JOB, "1e3"])
    denied(["hotclone-cleanup", "TGT1", "150"], "", /outside/)
    denied(["hotclone-cleanup", "TGT1", "800000,150"], "", /outside/)
    denied(["hotclone-cleanup", "TGT1", "900000"], "", /outside/)
    denied(["hotclone-cleanup", "TGT1", "800000,"])
    denied(["hotclone-cleanup", "TGT;1", "800000"])
    denied(["hotclone-guest-reboot", "TGT1", "150", "60"])
    denied(["hotclone-guest-reboot", "TGT1", "800001", "10"])
    denied(["hotclone-guest-reboot", "TGT1", "800001", "601"])
    denied(["hotclone-guest-reboot", "TGT1", "800001", "6a"])
    denied(["hotclone-guest-exec", "TGT1", "150", "sh", "60"], "echo hi\n")
    denied(["hotclone-guest-exec", "TGT1", "800001", "bash", "60"], "echo hi\n", /shell/)
    denied(["hotclone-guest-exec", "TGT1", "800001", "cmd.exe", "60"], "echo hi\n", /shell/)
    denied(["hotclone-guest-exec", "TGT1", "800001", "sh", "60", "-c"], "echo hi\n")
    denied(["hotclone-guest-exec", "TGT1", "800001", "sh", "5"], "echo hi\n")
    denied(["hotclone-guest-exec", "TGT1", "800001", "sh", "60"], "", /empty/)
    denied(["hotclone-guest-exec", "TGT1", "800001", "sh", "60"], "a".repeat(16385), /too large/)
    denied(["hotclone-guest-exec", "TGT1", "800001", "sh", "60"], "echo a\0b\n", /NUL/)
    denied(["hotclone-guest-addrs", "TGT1", "150"])
    // Source conversion ops: target must be HC[0-9A-Z]{6}, VMIDs must be non-band (100..799999), UUID required.
    denied(["hotclone-source-clone-start", "not-a-uuid", "SRC1", "HCBP1234"], draft())
    denied(["hotclone-source-clone-start", JOB, "SRC1", "TGT1"], draft(), /target source range/)
    denied(["hotclone-source-clone-start", JOB, "HCBP1234", "HCBP1234"], draft(), /differ/)
    denied(["hotclone-source-clone-start", JOB, "SRC;1", "HCBP1234"], draft())
    denied(["hotclone-source-clone-start", JOB, "SRC1", "HCBP1234"], "", /empty plan/)
    denied(["hotclone-source-clone-start", JOB, "SRC1", "HCBP1234"], "x".repeat(262145), /too large/)
    denied(["hotclone-source-cleanup", "bad", "HCBP1234", "150"])
    denied(["hotclone-source-cleanup", JOB, "LAB7", "150"], "", /target source range/)
    denied(["hotclone-source-cleanup", JOB, "HCBP1234", "800000"], "", /100-799999/)
    denied(["hotclone-source-cleanup", JOB, "HCBP1234", "99"], "", /100-799999/)
    denied(["hotclone-source-guest-exec", "bad", "HCBP1234", "150", "sh", "60"], "echo hi\n")
    denied(["hotclone-source-guest-exec", JOB, "LAB7", "150", "sh", "60"], "echo hi\n", /target source range/)
    denied(["hotclone-source-guest-exec", JOB, "HCBP1234", "800001", "sh", "60"], "echo hi\n", /100-799999/)
    denied(["hotclone-source-guest-exec", JOB, "HCBP1234", "150", "bash", "60"], "echo hi\n", /shell/)
    denied(["hotclone-source-guest-exec", JOB, "HCBP1234", "150", "sh", "5"], "echo hi\n", /timeout/)
    denied(["hotclone-source-guest-exec", JOB, "HCBP1234", "150", "sh", "60"], "", /empty/)
    denied(["hotclone-source-guest-exec", JOB, "HCBP1234", "150", "sh", "60"], "a".repeat(16385), /too large/)
    denied(["hotclone-source-guest-exec", JOB, "HCBP1234", "150", "sh", "60"], "echo a\0b\n", /NUL/)
    denied(["hotclone-source-guest-addrs", "bad", "HCBP1234", "150"])
    denied(["hotclone-source-guest-addrs", JOB, "LAB7", "150"], "", /target source range/)
    denied(["hotclone-source-guest-addrs", JOB, "HCBP1234", "800001"], "", /100-799999/)
    denied(["hotclone-source-finalize", "bad", "HCBP1234"])
    denied(["hotclone-source-finalize", JOB, "LAB7"], "", /target source range/)
    denied(["hotclone-guest-addrs", "TGT1", "800001,150"])
    denied(["hotclone-dependents", "0"])
    denied(["hotclone-dependents", "212;id"])
    denied(["hotclone-dependents", "212,,213"])
    denied(["hotclone-source-heal"])
    denied(["hotclone-source-heal", "../SRC1"])
    denied(["hotclone-source-gc"])
    denied(["hotclone-source-gc", "x"])
    const ws = [`${opt}/goad`, "src-inst", "dst-inst", "alice", "SRC1", "TGT1", "26", "28", JOB]
    denied(["goad-clone-workspace", ...ws.slice(0, 8)])
    denied(["goad-clone-workspace", `${opt}/ludus/goad`, ...ws.slice(1)])
    denied(["goad-clone-workspace", "/etc/goad", ...ws.slice(1)])
    denied(["goad-clone-workspace", `${opt}/goad/../etc`, ...ws.slice(1)])
    denied(["goad-clone-workspace", `${opt}/goad`, "same", "same", ...ws.slice(3)])
    denied(["goad-clone-workspace", ...ws.slice(0, 6), "256", "28", JOB])
    denied(["goad-clone-workspace", ...ws.slice(0, 7), "0", JOB])
    denied(["goad-clone-workspace", ...ws.slice(0, 8), "bad"])
    denied(["goad-clone-workspace", ws[0], ws[1], ws[2], "root", ...ws.slice(4)], "", /refusing/)
    denied(["goad-remove-workspace", `${opt}/ludus/goad`, "inst", JOB])
    denied(["goad-remove-workspace", `${opt}/goad`, "../inst", JOB])
    denied(["goad-remove-workspace", `${opt}/goad`, "inst", "bad"])
    denied(["goad-remove-workspace", `${opt}/lux-hc-no-such-root`, "inst", JOB], "", /missing/)
  })

  it("resolves a 0.2.x tag on the host and refuses a commit the caller names", () => {
    const published = "bc1e397c9780dad88c3e432032227602e8df4e18"
    const prerelease = "8ea01f44e1133e1fa50b674296500efd5243c199"
    const git = `#!/bin/sh
echo "git $*" >> "$LUX_HOST_STUB_LOG"
for a in "$@"; do last="$a"; done
case " $* " in
  *" ls-remote "*)
    printf '%s\\trefs/tags/v0.1.0\\n' '${"d".repeat(40)}'
    printf '%s\\trefs/tags/v0.2.0\\n' "$LUX_FAKE_REMOTE"
    printf '%s\\trefs/tags/v0.2.1\\n' '${"e".repeat(40)}'
    printf '%s\\trefs/tags/v0.2.1^{}\\n' '${"f".repeat(40)}'
    printf '%s\\trefs/tags/v0.3.0\\n' '${"1".repeat(40)}'
    exit 0 ;;
  *" clone "*) /bin/mkdir -p "$last"; exit 0 ;;
  *" rev-parse "*) echo "$LUX_FAKE_HEAD"; exit 0 ;;
esac
exit 0
`
    denied(["hotclone-install", "pinned", "v0.1.0", published], "", /tag/)
    denied(["hotclone-install", "pinned", "v0.3.0", published], "", /tag/)
    denied(["hotclone-install", "pinned", "v9.9.9", published], "", /tag/)
    const moved = run(
      ["hotclone-install", "pinned", "v0.2.0", prerelease],
      "",
      { git, pgrep: "#!/bin/sh\nexit 1\n" },
      { LUX_FAKE_REMOTE: published, LUX_FAKE_HEAD: published },
    )
    expect(moved.status, moved.stderr).toBe(2)
    expect(moved.stderr).toMatch(/tag moved/)
    expect(moved.log).toContain("ls-remote --tags")
    expect(moved.log).toContain("-c protocol.file.allow=never")
    expect(moved.log).not.toContain(" clone ")
    const offline = run(
      ["hotclone-install", "pinned", "v0.2.0", published],
      "",
      { git: "#!/bin/sh\necho \"git $*\" >> \"$LUX_HOST_STUB_LOG\"\nexit 1\n", pgrep: "#!/bin/sh\nexit 1\n" },
    )
    expect(offline.status, offline.stderr).toBe(2)
    expect(offline.stderr).toMatch(/could not read tags/)
    expect(offline.log).not.toContain(" clone ")
    const listed = run(["hotclone-tags"], "", { git })
    expect(listed.status, listed.stderr).toBe(0)
    expect(listed.stdout).toMatch(/^ok=yes$/m)
    expect(listed.stdout).toMatch(/^tag=v0\.2\.1$/m)
    expect(listed.stdout).toMatch(new RegExp(`^commit=${"f".repeat(40)}$`, "m"))
    expect(listed.stdout).not.toContain("v0.1.0")
    expect(listed.stdout).not.toContain("v0.3.0")
    const down = run(["hotclone-tags"], "", { git: "#!/bin/sh\nexit 1\n" })
    expect(down.status, down.stderr).toBe(0)
    expect(down.stdout).toMatch(/^ok=no$/m)
    expect(down.stdout).toMatch(/^reason=offline$/m)
    const mismatch = run(
      ["hotclone-install", "pinned", "v0.2.0", published],
      "",
      { git, pgrep: "#!/bin/sh\nexit 1\n" },
      { LUX_FAKE_REMOTE: published, LUX_FAKE_HEAD: "0".repeat(40) },
    )
    expect(mismatch.status, mismatch.stderr).toBe(2)
    expect(mismatch.log).toContain(
      "clone --quiet --depth 1 --branch v0.2.0 -- https://github.com/ryokubaka/pve-hotclone",
    )
    expect(mismatch.log).not.toContain("cursor/release-0.2.0-8a24")
    expect(mismatch.log).not.toContain("install.sh")
  })

  it("refuses a signed install whose HMAC does not verify", () => {
    const body = "repo=https://example.com/me/pve-hotclone\ncommit=" + "a".repeat(40) + "\ntag=v0.2.0\n"
    const mac = createHmac("sha256", "cd".repeat(32)).update(body).digest("hex")
    const out = run(["hotclone-install", "signed", "v0.2.0"], `${mac}\n${body}`, { python3: REAL_PYTHON })
    expect(out.status, out.stderr).toBe(2)
    expect(out.stderr).toMatch(/update key|hmac/)
    expect(out.log).not.toContain("git")
  })

  it.skipIf(lacks("userns"))("checks the signed install body against /etc/lux-host.update-key", () => {
    const key = "ab".repeat(32)
    const repo = "https://example.com/me/pve-hotclone"
    const commit = "a".repeat(40)
    const sign = (text: string, k: string) => `${createHmac("sha256", k).update(text).digest("hex")}\n${text}`
    const body = (tag: string) => `repo=${repo}\ncommit=${commit}\ntag=${tag}\n`

    const wrongKey = runWithUpdateKey(["hotclone-install", "signed", "v0.2.0"], sign(body("v0.2.0"), "cd".repeat(32)), key)
    expect(wrongKey.status).toBe(2)
    expect(wrongKey.stderr).toMatch(/hmac/)
    expect(wrongKey.log).not.toContain("git")

    const wrongTag = runWithUpdateKey(["hotclone-install", "signed", "v0.2.0"], sign(body("v0.3.0"), key), key)
    expect(wrongTag.status).toBe(2)
    expect(wrongTag.stderr).toMatch(/tag/)
    expect(wrongTag.log).not.toContain("git")

    const extra = runWithUpdateKey(["hotclone-install", "signed", "v0.2.0"], sign(`${body("v0.2.0")}extra=1\n`, key), key)
    expect(extra.status).toBe(2)
    expect(extra.log).not.toContain("git")

    const ok = runWithUpdateKey(["hotclone-install", "signed", "v0.2.0"], sign(body("v0.2.0"), key), key)
    expect(ok.log, ok.stderr).toContain(`clone --quiet --depth 1 --branch v0.2.0 -- ${repo}`)

    const moved = runWithUpdateKey(
      ["hotclone-install", "signed", "v0.2.0"],
      sign(body("v0.2.0"), key),
      key,
      "b".repeat(40),
    )
    expect(moved.status, moved.stderr).toBe(2)
    expect(moved.stderr).toMatch(/tag moved/)
    expect(moved.log).toContain("ls-remote")
    expect(moved.log).not.toContain(" clone ")

    const low = runWithUpdateKey(["hotclone-install", "signed", "v0.1.0"], sign(body("v0.1.0"), key), key)
    expect(low.status, low.stderr).toBe(2)
    expect(low.stderr).toMatch(/tag/)
    expect(low.log).not.toContain("git")
  })

  it("validates the clone plan draft before it touches the host", () => {
    const start = (stdin: string) => run(["hotclone-clone-start", JOB, "SRC1", "TGT1"], stdin, hostStubs())
    const cases: Array<[string, RegExp]> = [
      [draft({ target: { pool: "TGT1" } }), /keys must be/],
      [draft({ top: { mode: "baseline" } }), /plan keys/],
      [draft({ nic: { bridge: "vmbr0" } }), /bridge must be/],
      [draft({ nic: { bridge: "vmbr1005;id" } }), /bridge must be/],
      [draft({ nic: { mac: "52:54:00:12:34:56" } }), /mac must be/],
      [draft({ nic: { mac: "bc:24:11:3a:9f:02" } }), /mac must be/],
      [draft({ target: { name: "OTHER-elk" } }), /name must start with TGT1-/],
      [draft({ target: { name: "TGT1elk" } }), /name must start with TGT1-/],
      [draft({ nic: { model: "ne2k_pci" } }), /model/],
      [draft({ nic: { tag: 4095 } }), /tag/],
      [draft({ top: { node: "other" } }), /node/],
      [draft({ top: { version: 2 } }), /version/],
      ["not json", /not valid JSON/],
    ]
    for (const [stdin, message] of cases) {
      const out = start(stdin)
      expect(out.status, `${stdin} → ${out.stderr}`).toBe(2)
      expect(out.stderr, stdin).toMatch(message)
      expect(out.log).not.toContain("systemd-run")
      expect(out.log).not.toContain("pvesh")
    }
    const good = start(draft())
    expect(good.status).toBe(2)
    expect(good.stderr).toMatch(/bridge vmbr1005 does not exist/)
    expect(good.log).not.toContain("systemd-run")
  })

  it("validates the source-conversion draft and refuses unverified source-conversion handles", () => {
    const start = (stdin: string) => run(["hotclone-source-clone-start", JOB, "SRC1", "HCBP1234"], stdin, hostStubs())
    const badDraft = draft({ target: { name: "TGT1-elk" } })
    const badName = start(badDraft)
    expect(badName.status).toBe(2)
    expect(badName.stderr).toMatch(/targets\[0\] name must start with HCBP1234-/)
    expect(badName.log).not.toContain("systemd-run")

    const okDraft = draft({ target: { name: "HCBP1234-elk" } })
    const reachesHost = start(okDraft)
    expect(reachesHost.status).toBe(2)
    expect(reachesHost.stderr).toMatch(/bridge vmbr1005 does not exist/)
    expect(reachesHost.log).not.toContain("systemd-run")

    // Invalid hostname is rejected by is_node before validation runs.
    const badHost = run(
      ["hotclone-source-clone-start", JOB, "SRC1", "HCBP1234"],
      okDraft,
      hostStubs({ hostname: "#!/bin/sh\necho 'bad;host'\n" }),
    )
    expect(badHost.status).toBe(3)
    expect(badHost.stderr).toMatch(/hostname/)
    expect(badHost.log).not.toContain("systemd-run")

    // Without a matching conversion plan.json, non-band guest/cleanup/finalize ops are refused.
    const unverifiedExec = run(["hotclone-source-guest-exec", JOB, "HCBP1234", "150", "sh", "60"], "echo hi\n", hostStubs())
    expect(unverifiedExec.status).toBe(2)
    expect(unverifiedExec.stderr).toMatch(/source conversion job not found/)

    const unverifiedCleanup = run(["hotclone-source-cleanup", JOB, "HCBP1234", "150"], "", hostStubs())
    expect(unverifiedCleanup.status).toBe(2)
    expect(unverifiedCleanup.stderr).toMatch(/source conversion job not found/)

    const unverifiedAddrs = run(["hotclone-source-guest-addrs", JOB, "HCBP1234", "150"], "", hostStubs())
    expect(unverifiedAddrs.status).toBe(2)
    expect(unverifiedAddrs.stderr).toMatch(/source conversion job not found/)

    const unverifiedFinalize = run(["hotclone-source-finalize", JOB, "HCBP1234"], "", hostStubs())
    expect(unverifiedFinalize.status).toBe(0)
    expect(unverifiedFinalize.stdout.trim()).toBe("finalized=yes")
  })

  it.skipIf(lacks("userns"))("hotclone-source-clone-start initializes state via hc_state_init and starts systemd-run", () => {
    const bin = fakeRootBin({
      python3: REAL_PYTHON,
      hostname: "#!/bin/sh\necho ludus\n",
      pvesh: pveshStub({
        ...HOST,
        "/pools/HCBP1234": { poolid: "HCBP1234", members: [] },
        "/cluster/resources": [{ type: "qemu", vmid: 212 }],
        "/nodes/ludus/storage": [{ storage: "local", type: "dir", active: 1, content: "images,iso" }],
        "/nodes/ludus/qemu/212/config": {
          name: "SRC1-elk",
          ostype: "l26",
          agent: "1",
          scsi0: "local:212/vm-212-disk-0.qcow2,size=32G",
        },
        "/nodes/ludus/qemu/212/snapshot": [],
      }),
      install: "#!/bin/sh\nexec /usr/bin/install \"$@\"\n",
      mkdir: "#!/bin/sh\nexec /bin/mkdir \"$@\"\n",
      chmod: "#!/bin/sh\nexec /bin/chmod \"$@\"\n",
      find: "#!/bin/sh\nexec /usr/bin/find \"$@\"\n",
      rm: "#!/bin/sh\nexec /bin/rm \"$@\"\n",
      cat: "#!/bin/sh\nexec /bin/cat \"$@\"\n",
      flock: "#!/bin/sh\nexit 0\n",
      "systemd-run": LOGGING("systemd-run"),
    })
    const log = path.join(bin, "stub.log")
    writeFileSync(log, "")
    const cloneHelper = hotcloneHelper(bin)
    mkdirSync(path.join(bin, "sys/class/net/vmbr1005/bridge"), { recursive: true })
    const result = spawnSync(
      "unshare",
      ["--user", "--map-root-user", "bash", cloneHelper, "hotclone-source-clone-start", JOB, "SRC1", "HCBP1234"],
      {
        input: draft({ target: { name: "HCBP1234-elk" } }),
        encoding: "utf8",
        env: { ...process.env, TMPDIR: bin, PATH: bashPath(bin), LUX_HOST_STUB_LOG: posixPath(log) },
      },
    )
    const stubLog = readFileSync(log, "utf8")
    expect(result.status, `${result.stderr}\n${result.stdout}\n${stubLog}`).toBe(0)
    expect(result.stderr).not.toContain("command not found")
    expect(result.stdout).toMatch(/^started$/m)
    expect(result.stdout).toMatch(/^vmids=\d+$/m)
    expect(stubLog).toContain(`systemd-run --quiet --unit=lux-hotclone-${JOB} --collect /bin/bash ${bin}/state/jobs/${JOB}/run.sh`)
  })

  it("lets source conversion ignore snapshots and still refuses EFI conversion when snapshots exist", () => {
    const bin = fakeRootBin(hostStubs({
      pvesh: pveshStub({
        ...HOST,
        "/pools/HCBP1234": { poolid: "HCBP1234", members: [] },
        "/pools/HCGLFSTL": { poolid: "HCGLFSTL", members: [{ type: "qemu", vmid: 212 }] },
        "/cluster/resources": [{ type: "qemu", vmid: 212 }],
        "/nodes/ludus/storage": [{ storage: "local", active: 1 }],
        "/nodes/ludus/qemu/212/config": { agent: "1", efidisk0: "local:212/vm-212-disk-1.raw,efitype=4m" },
        "/nodes/ludus/qemu/212/snapshot": [{ name: "clean" }, { name: "current" }],
      }),
    }))
    mkdirSync(path.join(bin, "sys/class/net/vmbr1005/bridge"), { recursive: true })
    const plan = path.join(bin, "draft.json")
    writeFileSync(plan, draft({ target: { name: "HCBP1234-elk" } }))
    const log = path.join(bin, "calls")
    const program = readFileSync(hotcloneHelper(bin), "utf8").split("<<'LUX_HC_PY' || true\n")[1]!.split("\nLUX_HC_PY\n")[0]!
    const invoke = (...args: string[]) => spawnSync("python3", ["-c", program, ...args], {
      encoding: "utf8",
      env: { ...process.env, TMPDIR: bin, PATH: bashPath(bin), LUX_HOST_STUB_LOG: log },
    })
    const source = invoke("validate-source-draft", plan, "SRC1", "HCBP1234", "ludus")
    expect(source.status, source.stderr).toBe(0)
    const efi = invoke("convert-efi", "HCGLFSTL", "212", "local")
    expect(efi.status, efi.stderr).toBe(2)
    expect(efi.stderr).toContain("VM 212 has snapshots")
    expect(readFileSync(log, "utf8")).not.toContain("move-disk")
  })

  it("waits up to 15 minutes for a slow conversion guest agent and still fails if it never answers", { timeout: 20_000 }, () => {
    const helperText = readFileSync(helper, "utf8")
    const pyStart = helperText.indexOf("cat >\"$dir/source-clone.py\" <<'LUX_SC_PY'\n")
    const pyEnd = helperText.indexOf("\nLUX_SC_PY\n", pyStart)
    expect(pyStart).toBeGreaterThan(-1)
    expect(pyEnd).toBeGreaterThan(pyStart)
    const production = helperText.slice(pyStart, pyEnd)
    expect(production).toContain("agent_wait_s = 900")
    expect(production).not.toContain("did not respond within 360s")

    const dir = mkdtempSync(path.join(tmpdir(), "lux-sc-agent-"))
    cleanup.push(dir)
    const shortened = production
      .slice(production.indexOf("\n") + 1)
      .replace("agent_wait_s = 900", "agent_wait_s = 3")
      .replace("agent_poll_s = 3", "agent_poll_s = 1")
      .replace("min_boot_s = 240", "min_boot_s = 0")
      .replace("started_wait >= 360", "started_wait >= 2")
    const script = path.join(dir, "source-clone.py")
    writeFileSync(script, shortened)
    const plan = path.join(dir, "plan.json")
    writeFileSync(
      plan,
      JSON.stringify({
        kind: "source_convert",
        target_range: "HCGLCAIR",
        storage_type: "cifs",
        targets: [
          {
            source_vmid: 800004,
            target_vmid: 124,
            name: "HCGLCAIR-GOAD-W11-25H2",
            pool: "HCGLCAIR",
            storage: "ludus",
            description: "",
            net: [{ model: "virtio", mac: "BC:24:11:08:FB:44", bridge: "vmbr1002", tag: 10 }],
          },
        ],
      }),
    )

    const runClone = (qmBody: string) => {
      const bin = mkdtempSync(path.join(tmpdir(), "lux-sc-qm-"))
      cleanup.push(bin)
      writeFileSync(path.join(bin, "qm"), qmBody, { mode: 0o755 })
      return spawnSync("python3", [script, plan], {
        encoding: "utf8",
        env: { ...process.env, PATH: `${bin}:${process.env.PATH ?? ""}` },
      })
    }

    const late = runClone(`#!/bin/sh
echo "qm $*" >> "${posixPath(path.join(dir, "late.log"))}"
case "$1" in
  config) exit 0 ;;
  status) echo "status: running"; exit 0 ;;
  guest)
    nfile="${posixPath(path.join(dir, "late.pings"))}"
    n=0
    [ -f "$nfile" ] && n=$(cat "$nfile")
    n=$((n + 1))
    echo "$n" > "$nfile"
    [ "$n" -ge 4 ] && exit 0
    exit 1
    ;;
esac
exit 0
`)
    expect(late.status, late.stdout + late.stderr).toBe(0)
    expect(late.stdout).toMatch(/Guest agent ready on VM 124/)
    expect(late.stdout).not.toMatch(/Timed out waiting for guest agent/)

    const silent = runClone(`#!/bin/sh
case "$1" in
  status) echo "status: running"; exit 0 ;;
  guest) exit 1 ;;
esac
exit 0
`)
    expect(silent.status).toBe(1)
    expect(silent.stdout).toMatch(/Timed out waiting for guest agent on VM 124/)
    expect(silent.stdout).toMatch(/"error": "QEMU guest agent did not respond within 3s"/)

    const stopped = runClone(`#!/bin/sh
case "$1" in
  status) echo "status: stopped"; exit 0 ;;
  guest) exit 1 ;;
esac
exit 0
`)
    expect(stopped.status).toBe(1)
    expect(stopped.stdout).toMatch(/VM 124 \(HCGLCAIR-GOAD-W11-25H2\) stopped before the guest agent responded/)

    const rebootScript = path.join(dir, "source-clone-reboot.py")
    writeFileSync(rebootScript, shortened.replace("reset_grace_s = 240", "reset_grace_s = 1"))
    const statDir = path.join(dir, "stats")
    const runReboot = (qmBody: string, stat = "0.95 120 0") => {
      const bin = mkdtempSync(path.join(tmpdir(), "lux-sc-qm-"))
      cleanup.push(bin)
      writeFileSync(path.join(bin, "qm"), qmBody, { mode: 0o755 })
      mkdirSync(statDir, { recursive: true })
      writeFileSync(path.join(statDir, "124"), stat)
      return spawnSync("python3", [rebootScript, plan], {
        encoding: "utf8",
        env: { ...process.env, PATH: `${bin}:${process.env.PATH ?? ""}`, LUX_SC_STAT_DIR: statDir },
      })
    }
    const portOff = 'printf "%s\\n" \'name = "org.qemu.guest_agent.0"\' "port 1, guest off, host off"\n'
    const portOn = 'printf "%s\\n" \'name = "org.qemu.guest_agent.0"\' "port 1, guest on, host off"\n'
    const recovered = runReboot(`#!/bin/sh
case "$1" in
  status) echo "status: running"; exit 0 ;;
  monitor)
    if [ -f "${posixPath(path.join(dir, "reset.done"))}" ]; then
      ${portOn}    else
      ${portOff}    fi
    exit 0
    ;;
  reset) echo 1 > "${posixPath(path.join(dir, "reset.done"))}"; exit 0 ;;
  guest) exit 0 ;;
esac
exit 0
`)
    expect(recovered.status, recovered.stdout + recovered.stderr).toBe(0)
    expect(recovered.stdout).toMatch(/Resetting VM 124 \(HCGLCAIR-GOAD-W11-25H2\) once/)
    expect(recovered.stdout).toMatch(/first boot finished/)
    expect(recovered.stdout).toMatch(/Guest agent ready on VM 124/)
    expect(recovered.stdout.match(/Resetting VM 124/g)).toHaveLength(1)

    const closed = runReboot(`#!/bin/sh
echo "$1" >> "${posixPath(path.join(dir, "closed.cmds"))}"
case "$1" in
  status) echo "status: running"; exit 0 ;;
  monitor)
    ${portOff}    exit 0
    ;;
  reset) exit 0 ;;
  guest) exit 1 ;;
esac
exit 0
`)
    expect(closed.status).toBe(1)
    expect(closed.stdout).toMatch(/Resetting VM 124 \(HCGLCAIR-GOAD-W11-25H2\) once/)
    expect(closed.stdout).toMatch(/Timed out waiting for guest agent on VM 124/)
    expect(closed.stdout.match(/Resetting VM 124/g)).toHaveLength(1)

    const busy = runReboot(`#!/bin/sh
case "$1" in
  status) echo "status: running"; exit 0 ;;
  monitor)
    ${portOff}    exit 0
    ;;
  reset) echo reset >> "${posixPath(path.join(dir, "busy.resets"))}"; exit 0 ;;
  guest) exit 1 ;;
esac
exit 0
`, "0.95 0 50000000")
    expect(busy.status).toBe(1)
    expect(busy.stdout).toMatch(/Timed out waiting for guest agent on VM 124/)
    expect(busy.stdout).not.toMatch(/Resetting VM 124/)
  })

  it("collects facts with decoded descriptions in the shape parseHostFacts reads", () => {
    const description = '{ "groups": ["SRC1", "SRC1_linux_endpoints", ] }'
    const pvesh = pveshStub({
      ...HOST,
      "/nodes/ludus/storage": [{ storage: "local", type: "dir", active: 1, content: "images,iso" }],
      "/nodes/ludus/qemu/212/config": {
        name: "SRC1-elk",
        ostype: "l26",
        agent: "enabled=1,fstrim_cloned_disks=1",
        memory: "4096",
        description,
        net0: "virtio=BC:24:11:8B:D2:A4,bridge=vmbr1026,firewall=1,tag=10",
        scsi0: "local:212/vm-212-disk-0.qcow2,iothread=1,size=32G",
        efidisk0: "local:212/vm-212-disk-1.qcow2,efitype=4m,size=528K",
        ide2: "none,media=cdrom",
      },
      "/nodes/ludus/qemu/212/snapshot": [{ name: "clean" }, { name: "current" }],
    })
    const qemuImg = `#!/bin/sh
printf '%s' '[{"filename":"${storageRoot}/images/212/vm-212-disk-0.qcow2","virtual-size":34359738368},{"filename":"${storageRoot}/images/212/b1.qcow2"},{"filename":"${storageRoot}/images/212/b0.qcow2"}]'
`
    const out = run(["hotclone-facts", "SRC1"], "", hostStubs({ pvesh, "qemu-img": qemuImg }))
    expect(out.status, out.stderr).toBe(0)
    const facts = parseHostFacts(out.stdout)
    expect(facts).toMatchObject({ node: "ludus", rangeId: "SRC1", pool: "SRC1" })
    expect(facts.storage).toEqual([{ name: "local", type: "dir", path: storageRoot, active: true, snapshotCapable: true, supported: true }])
    const vm = facts.vms[0]
    expect(vm).toMatchObject({ vmid: 212, name: "SRC1-elk", status: "running", template: false, lock: null, ostype: "l26", agentEnabled: true, memoryMb: 4096, description, snapshots: ["clean"] })
    expect(vm.nics).toEqual([{ index: 0, model: "virtio", bridge: "vmbr1026", tag: 10, mac: "BC:24:11:8B:D2:A4", extraOptions: ["firewall"] }])
    expect(vm.disks).toEqual([
      { key: "efidisk0", volume: "local:212/vm-212-disk-1.qcow2", storage: "local", format: "qcow2", cdrom: false, sizeBytes: 34359738368, backingDepth: 2 },
      { key: "ide2", volume: null, storage: null, format: "unknown", cdrom: true, sizeBytes: null, backingDepth: 0 },
      { key: "scsi0", volume: "local:212/vm-212-disk-0.qcow2", storage: "local", format: "qcow2", cdrom: false, sizeBytes: 34359738368, backingDepth: 2 },
    ])

    const missing = run(["hotclone-facts", "NOPE"], "", hostStubs())
    expect(missing.status).toBe(2)
    expect(missing.stderr).toMatch(/pool NOPE not found/)
  })

  it("reports a missing host job", () => {
    const out = run(["hotclone-clone-status", JOB, "0"])
    expect(out.status).toBe(0)
    expect(out.stdout).toBe("startup=tracked\nstate=missing\nrc=-\nbytes=0\n---\n")
  })

  it("runs guest commands only inside the target pool", () => {
    const qm = `#!/bin/sh
echo "qm $*" >> "$LUX_HOST_STUB_LOG"
case "$1 $2" in
  "status 800002") echo "status: running" ;;
  "guest exec")
    printf 'STDIN:' >> "$LUX_HOST_STUB_LOG"
    /bin/cat >> "$LUX_HOST_STUB_LOG"
    printf '%s' '{"exitcode":3,"exited":1,"out-data":"hi\\n","err-data":"oops\\n"}'
    ;;
  "guest cmd")
    printf '%s' '[{"name":"lo","hardware-address":"00:00:00:00:00:00","ip-addresses":[{"ip-address-type":"ipv4","ip-address":"127.0.0.1"}]},{"name":"eth0","hardware-address":"BC:24:11:5A:00:01","ip-addresses":[{"ip-address-type":"ipv4","ip-address":"10.7.10.11"},{"ip-address-type":"ipv4","ip-address":"169.254.3.4"},{"ip-address-type":"ipv6","ip-address":"fe80::1"}]}]'
    ;;
esac
`
    const outsidePool = run(["hotclone-guest-exec", "TGT1", "800001", "sh", "60"], "echo hi\n", hostStubs({ qm }))
    expect(outsidePool.status).toBe(2)
    expect(outsidePool.stderr).toMatch(/not in pool TGT1/)
    expect(outsidePool.log).not.toMatch(/^qm /m)

    const addrsOutside = run(["hotclone-guest-addrs", "TGT1", "800002,800001"], "", hostStubs({ qm }))
    expect(addrsOutside.status).toBe(2)
    expect(addrsOutside.log).not.toMatch(/^qm /m)

    const script = "set -e\necho $(id) 'quoted'\n"
    const sh = run(["hotclone-guest-exec", "TGT1", "800002", "sh", "60"], script, hostStubs({ qm }))
    expect(sh.status, sh.stderr).toBe(0)
    expect(sh.stdout).toBe("exit=3\n---\nhi\noops\n")
    expect(sh.log).toContain("qm guest exec 800002 --timeout 60 --pass-stdin 1 -- sh -s")
    expect(sh.log).toContain(`STDIN:${script}`)
    expect(sh.log).not.toMatch(/^qm guest exec.*quoted/m)

    const ps = run(["hotclone-guest-exec", "TGT1", "800002", "powershell", "120"], "Get-Date\n", hostStubs({ qm }))
    expect(ps.status, ps.stderr).toBe(0)
    expect(ps.log).toContain("qm guest exec 800002 --timeout 120 --pass-stdin 1 -- powershell.exe -NoProfile -NonInteractive")

    const addrs = run(["hotclone-guest-addrs", "TGT1", "800002"], "", hostStubs({ qm }))
    expect(addrs.status, addrs.stderr).toBe(0)
    expect(addrs.stdout).toBe("vmid=800002 agent=ok ips=10.7.10.11\n")
  })

  it("reads a Proxmox linked-clone volume at images/<vmid>/vm-<vmid>-disk-N.qcow2", () => {
    const src = readFileSync(helper, "utf8")
    const start = src.indexOf("LINKED_CLONE_VOL = re.compile(")
    const end = src.indexOf("\ndef backing_chain(", start)
    expect(start).toBeGreaterThan(0)
    expect(end).toBeGreaterThan(start)
    const root = mkdtempSync(path.join(tmpdir(), "lux-hc-vol-"))
    try {
      const real = path.join(root, "images", "110", "vm-110-disk-0.qcow2")
      mkdirSync(path.dirname(real), { recursive: true })
      writeFileSync(real, "")
      const link = path.join(root, "images", "111", "vm-111-disk-0.qcow2")
      mkdirSync(path.dirname(link), { recursive: true })
      symlinkSync(real, link)
      const script = `import json, os, re
${src.slice(start, end)}
cases = [
  ("153/base-153-disk-0.qcow2/110/vm-110-disk-0.qcow2", ${JSON.stringify(real)}),
  ("107/base-107-disk-0.raw/110/vm-110-disk-0.qcow2", ${JSON.stringify(real)}),
  ("110/vm-110-disk-0.qcow2", ${JSON.stringify(real)}),
  ("153/base-153-disk-0.qcow2/111/vm-111-disk-0.qcow2", ${JSON.stringify(path.join(root, "images", "153/base-153-disk-0.qcow2/111/vm-111-disk-0.qcow2"))}),
  ("../110/vm-110-disk-0.qcow2", None),
  ("/110/vm-110-disk-0.qcow2", None),
]
print(json.dumps([qcow_chain_path(${JSON.stringify(root)}, rel) for rel, _ in cases]))
`
      const out = spawnSync("python3", ["-c", script], { encoding: "utf8" })
      expect(out.status, out.stderr).toBe(0)
      const got = JSON.parse(out.stdout) as Array<string | null>
      expect(got[0]).toBe(real)
      expect(got[1]).toBe(real)
      expect(got[2]).toBe(real)
      expect(got[3]).toBe(path.join(root, "images", "153/base-153-disk-0.qcow2/111/vm-111-disk-0.qcow2"))
      expect(got[4]).toBeNull()
      expect(got[5]).toBeNull()
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it("removes a deleted source VM's own qcow2 and leaves other files", () => {
    const root = mkdtempSync(path.join(tmpdir(), "lux-hc-gc-"))
    const dir = path.join(root, "images", "215")
    mkdirSync(dir, { recursive: true })
    writeFileSync(path.join(dir, "vm-215-disk-0.qcow2"), "disk")
    writeFileSync(path.join(dir, "vm-215-disk-1.hotclone-3-abcdef12.qcow2"), "layer")
    writeFileSync(path.join(dir, "keep.txt"), "keep")
    const storage = HOST["/storage"].map((row) => ({ ...row, path: root }))
    try {
      const out = run(["hotclone-source-gc", "215"], "", hostStubs({ pvesh: pveshStub({ ...HOST, "/storage": storage }) }))
      expect(out.status, out.stderr).toBe(0)
      expect(out.stdout).toContain("removed=2")
      expect(out.stdout).toContain("freed_bytes=9")
      expect(out.stdout).toContain("skipped=")
      expect(readFileSync(path.join(dir, "keep.txt"), "utf8")).toBe("keep")
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it("reads dependents and refuses cleanup outside the band", () => {
    denied(["hotclone-cleanup", "TGT1", "150"], "", /outside/)
    const out = run(["hotclone-dependents", "212"], "", hostStubs())
    expect(out.status, out.stderr).toBe(0)
    expect(JSON.parse(out.stdout)).toEqual({ dependents: [], layer_bytes: 0 })
  })

  it("removes a GOAD workspace only when the marker holds this job", () => {
    const root = mkdtempSync(path.join(fixture, "opt", "lux-hc-test-"))
    const dest = path.join(root, "workspace", "inst1")
    mkdirSync(dest, { recursive: true })
    const remove = (job: string) => run(["goad-remove-workspace", root, "inst1", job])

    const missing = remove(JOB)
    expect(missing.status).toBe(2)
    expect(missing.stderr).toMatch(/marker/)
    expect(missing.log).toBe("")

    writeFileSync(path.join(dest, ".lux-hotclone"), OTHER_JOB)
    const other = remove(JOB)
    expect(other.status).toBe(2)
    expect(other.stderr).toMatch(/another job/)
    expect(other.log).toBe("")

    writeFileSync(path.join(dest, ".lux-hotclone"), JOB)
    const ok = remove(JOB)
    expect(ok.status, ok.stderr).toBe(0)
    expect(ok.stdout.trim()).toBe("removed=yes")
    expect(ok.log).toContain(`rm -rf -- ${dest}`)
  })

  it("copies a GOAD workspace and rewrites the range, instance, and addresses", () => {
    const root = mkdtempSync(path.join(fixture, "opt", "lux-hc-test-"))
    const src = path.join(root, "workspace", "85ba0a-goad-mini-ludus")
    mkdirSync(path.join(src, "provider"), { recursive: true })
    writeFileSync(
      path.join(src, "instance.json"),
      JSON.stringify({ id: "85ba0a-goad-mini-ludus", lab: "GOAD-Mini", provider: "ludus", provisioner: "local", ip_range: "10.26.10", extensions: [], status: "ready", is_default: true }),
    )
    writeFileSync(path.join(src, "inventory"), "dc01 ansible_host=10.26.10.10\nfar 10.260.1.1 110.26.1.1\n")
    writeFileSync(path.join(src, ".goad_range_id"), "HC1A2B3C")
    writeFileSync(path.join(src, "provider", "config.yml"), "range: HC1A2B3C\nother: XHC1A2B3C HC1A2B3CX\n")
    const out = run(
      ["goad-clone-workspace", root, "85ba0a-goad-mini-ludus", "c0ffee-goad-mini-ludus", "alice", "HC1A2B3C", "alice-LAB7", "26", "7", JOB],
      "",
      { python3: REAL_PYTHON },
      { LUX_FAKE_UID: "1001" },
    )
    expect(out.status, out.stderr).toBe(0)
    expect(out.stdout).toMatch(/^instance=c0ffee-goad-mini-ludus$/m)
    expect(out.log).toContain("chown -R alice:alice --")
    const dst = path.join(root, "workspace", "c0ffee-goad-mini-ludus")
    const inst = JSON.parse(readFileSync(path.join(dst, "instance.json"), "utf8"))
    expect(inst).toMatchObject({ id: "c0ffee-goad-mini-ludus", ip_range: "10.7.10", is_default: false, lab: "GOAD-Mini" })
    expect(readFileSync(path.join(dst, "inventory"), "utf8")).toBe("dc01 ansible_host=10.7.10.10\nfar 10.260.1.1 110.26.1.1\n")
    expect(readFileSync(path.join(dst, ".goad_range_id"), "utf8")).toBe("alice-LAB7")
    expect(readFileSync(path.join(dst, ".lux-hotclone"), "utf8")).toBe(JOB)
    expect(readFileSync(path.join(dst, "provider", "config.yml"), "utf8")).toBe("range: alice-LAB7\nother: XHC1A2B3C HC1A2B3CX\n")
    // The source is untouched.
    expect(readFileSync(path.join(src, ".goad_range_id"), "utf8")).toBe("HC1A2B3C")

    const again = run(
      ["goad-clone-workspace", root, "85ba0a-goad-mini-ludus", "c0ffee-goad-mini-ludus", "alice", "HC1A2B3C", "alice-LAB7", "26", "7", JOB],
      "",
      { python3: REAL_PYTHON },
      { LUX_FAKE_UID: "1001" },
    )
    expect(again.status).toBe(2)
    expect(again.stderr).toMatch(/exists/)
  })

  it("hotclone-ensure-storage-acl rejects non-hotclone users or bad storage ids and grants PVEDatastoreUser when Datastore.AllocateSpace is missing", () => {
    denied(["hotclone-ensure-storage-acl"])
    denied(["hotclone-ensure-storage-acl", "root"])
    denied(["hotclone-ensure-storage-acl", "alice"])
    denied(["hotclone-ensure-storage-acl", "hotclone", "../ludus"])
    denied(["hotclone-ensure-storage-acl", "hotclone", "ludus;id"])
    denied(["hotclone-ensure-storage-acl", "hotclone", "ludus", "extra"])

    const pveumStub = `#!/bin/sh
printf 'pveum %s\\n' "$*" >> "$LUX_HOST_STUB_LOG"
case "$*" in
  "user list --output-format json")
    printf '[{"userid":"hotclone@pam","groups":"ludus_users"}]'
    ;;
  "group list --output-format json")
    printf '[{"groupid":"ludus_users"}]'
    ;;
  "user token list hotclone@pam --output-format json")
    printf '[{"tokenid":"ludus","privsep":1}]'
    ;;
  "user permissions hotclone@pam --path /storage/ludus --output-format json")
    printf '{"/storage/ludus":{"Datastore.Audit":1}}'
    ;;
  "user permissions hotclone@pam!ludus --path /storage/ludus --output-format json")
    printf '{"/storage/ludus":{}}'
    ;;
  "user permissions hotclone@pam --path /storage/local-lvm --output-format json")
    printf '{"/storage/local-lvm":{"Datastore.AllocateSpace":1}}'
    ;;
  "user permissions hotclone@pam!ludus --path /storage/local-lvm --output-format json")
    printf '{"/storage/local-lvm":{"Datastore.AllocateSpace":1}}'
    ;;
  "acl modify "*)
    exit 0
    ;;
  *)
    exit 0
    ;;
esac
`
    const pvesmStub = `#!/bin/sh
printf 'Name Type Status Total Used Available %%\\n'
printf 'local-lvm lvmthin active 100 10 90 10.00%%\\n'
printf 'ludus dir active 100 10 90 10.00%%\\n'
`
    const out = run(
      ["hotclone-ensure-storage-acl", "hotclone", "ludus"],
      "",
      { python3: REAL_PYTHON, pveum: pveumStub, pvesm: pvesmStub },
    )
    expect(out.status, out.stderr).toBe(0)
    expect(out.stdout).toMatch(/^status=ok$/m)
    expect(out.stdout).toMatch(/^checked=ludus,local-lvm$/m)
    expect(out.stdout).toMatch(/^granted=ludus$/m)
    expect(out.log).toContain("pveum acl modify /storage/ludus --users hotclone@pam --roles PVEDatastoreUser")
    expect(out.log).toContain("pveum acl modify /storage/ludus --tokens hotclone@pam!ludus --roles PVEDatastoreUser")
    expect(out.log).not.toContain("/storage/local-lvm --users")
  })

  it("hotclone-facts infers raw format for block-storage disks without format= or extension", () => {
    const pveshStub = `#!/bin/sh
case "$2" in
  /nodes)
    printf '[{"node":"pve"}]'
    ;;
  /pools/HCBP10V4)
    printf '{"members":[{"type":"qemu","vmid":110}]}'
    ;;
  /storage)
    printf '[{"storage":"local-lvm","type":"lvmthin","vgname":"pve","thinpool":"data","content":"images,rootdir"}]'
    ;;
  /nodes/*/storage)
    printf '[{"storage":"local-lvm","active":1,"status":"active"}]'
    ;;
  /nodes/*/qemu/110/config)
    printf '{"name":"HCBP10V4-win2019-srv","ostype":"win10","memory":8192,"agent":"1","virtio0":"local-lvm:vm-110-disk-0,iothread=1,size=64G","ide2":"none,media=cdrom","net0":"virtio=BC:24:11:AA:BB:CC,bridge=vmbr1004,tag=10"}'
    ;;
  /nodes/*/qemu/110/status/current)
    printf '{"status":"running","qmpstatus":"running"}'
    ;;
  /nodes/*/qemu/110/snapshot)
    printf '[]'
    ;;
  *)
    printf '[]'
    ;;
esac
`
    const out = run(["hotclone-facts", "HCBP10V4"], "", { python3: REAL_PYTHON, pvesh: pveshStub })
    expect(out.status, out.stderr).toBe(0)
    const parsed = JSON.parse(out.stdout) as {
      vms: Array<{ name: string; disks: Array<{ key: string; format: string; storage: string | null }> }>
    }
    const vm = parsed.vms.find((v) => v.name === "HCBP10V4-win2019-srv")
    expect(vm).toBeDefined()
    expect(vm?.disks.find((d) => d.key === "virtio0")).toMatchObject({ storage: "local-lvm", format: "raw" })
    expect(vm?.disks.find((d) => d.key === "ide2")).toMatchObject({ format: "unknown" })
  })

  it("scan_dependents skips Proxmox template VMs and unrelated file scans when source has no file-storage dir", () => {
    const src = readFileSync(helper, "utf8")
    const pyStart = src.indexOf("import fcntl, glob, json, os, re, subprocess, sys, time")
    const pyEnd = src.indexOf("\nLUX_HC_PY\n", pyStart)
    expect(pyStart).toBeGreaterThan(0)
    expect(pyEnd).toBeGreaterThan(pyStart)
    const root = mkdtempSync(path.join(tmpdir(), "lux-hc-deps-"))
    try {
      const confDir = path.join(root, "qemu-server")
      const storeRoot = path.join(root, "ludus")
      mkdirSync(confDir, { recursive: true })
      mkdirSync(path.join(storeRoot, "images", "212"), { recursive: true })
      // Template VM 101 points to a missing base-101-disk-0.qcow2 on the same file storage.
      writeFileSync(
        path.join(confDir, "101.conf"),
        "name: win2019-template\ntemplate: 1\nvirtio0: ludus:101/base-101-disk-0.qcow2,size=64G\n",
      )
      const moduleCode = src.slice(pyStart, pyEnd).split("\nCOMMANDS = {")[0]
      const probe = `${moduleCode}
storage_rows = lambda: [{"storage": "ludus", "type": "cifs", "path": ${JSON.stringify(storeRoot)}, "content": "images,iso", "content-dirs": {"images": "vms", "iso": "iso"}}]
assert images_subdir({"content-dirs": {"images": "vms"}}) == "vms"
assert images_subdir({"content-dirs": "iso=iso,images=vms"}) == "vms"
assert images_subdir({}) == "images"
assert file_storages() == {"ludus": os.path.join(${JSON.stringify(storeRoot)}, "vms")}
os.makedirs(os.path.join(${JSON.stringify(storeRoot)}, "vms", "212"), exist_ok=True)
vm_resources = lambda: {}
conf_files = lambda kind="qemu-server": {101: ${JSON.stringify(path.join(confDir, "101.conf"))}}
hits_tpl, _ = scan_dependents([212])
# Non-template VM with unreadable disk is also skipped when source 300 has no dir on any file storage.
open(${JSON.stringify(path.join(confDir, "102.conf"))}, "w").write("name: other-vm\\nvirtio0: ludus:102/vm-102-disk-0.qcow2,size=16G\\n")
conf_files = lambda kind="qemu-server": {102: ${JSON.stringify(path.join(confDir, "102.conf"))}}
hits_lvm, _ = scan_dependents([300])
print(json.dumps({"tpl": hits_tpl, "lvm": hits_lvm}))
`
      const out = spawnSync("python3", ["-c", probe], { encoding: "utf8" })
      expect(out.status, out.stderr).toBe(0)
      expect(JSON.parse(out.stdout)).toEqual({ tpl: { "212": [] }, lvm: { "300": [] } })
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it("hotclone-convert-efi validates arguments and rejects band VMIDs or non-source ranges", () => {
    denied(["hotclone-convert-efi", "BADRANGE", "118", "local"])
    denied(["hotclone-convert-efi", "HCGLFSTL", "800001", "local"])
    denied(["hotclone-convert-efi", "HCGLFSTL", "99", "local"])
    denied(["hotclone-convert-efi", "HCGLFSTL", "118", "../etc"])
  })

  it("cmd_convert_efi converts raw efidisk0 to qcow2, avoids disk-index collisions, and restarts a running VM", () => {
    const src = readFileSync(helper, "utf8")
    const pyStart = src.indexOf("import fcntl, glob, json, os, re, subprocess, sys, time")
    const pyEnd = src.indexOf("\nLUX_HC_PY\n", pyStart)
    const root = mkdtempSync(path.join(tmpdir(), "lux-hc-efi-"))
    try {
      const confDir = path.join(root, "qemu-server")
      const storeRoot = path.join(root, "local")
      const vmDir = path.join(storeRoot, "images", "118")
      mkdirSync(confDir, { recursive: true })
      mkdirSync(vmDir, { recursive: true })
      const confPath = path.join(confDir, "118.conf")
      writeFileSync(
        confPath,
        "name: HCGLFSTL-GOAD-W11-25H2\nefidisk0: local-lvm:vm-118-disk-1,efitype=4m,pre-enrolled-keys=1,size=4M\nvirtio0: local-lvm:vm-118-disk-0,size=64G\n",
      )
      const moduleCode = src.slice(pyStart, pyEnd).split("\nCOMMANDS = {")[0]
      const probe = `${moduleCode}
state = {"running": True, "calls": [], "moved": False, "conf": ${JSON.stringify(confPath)}, "vm_dir": ${JSON.stringify(vmDir)}}
pvesh_json = lambda p: (
    {"members": [{"type": "qemu", "vmid": 118}]} if p == "/pools/HCGLFSTL" else
    [{"storage": "local", "active": 1, "status": "active"}] if p == "/nodes/ludus/storage" else
    {"status": "running" if state["running"] else "stopped"} if p.endswith("/status/current") else
    ([] if p.endswith("/snapshot") else
     ({"agent": "1", "efidisk0": "local:118/vm-118-disk-0.qcow2,efitype=4m,pre-enrolled-keys=1,size=4M", "virtio0": "local-lvm:vm-118-disk-0,size=64G"}
      if state["moved"] else
      {"agent": "1", "efidisk0": "local-lvm:vm-118-disk-1,efitype=4m,pre-enrolled-keys=1,size=4M", "virtio0": "local-lvm:vm-118-disk-0,size=64G"}))
)
storage_rows = lambda: [
    {"storage": "local", "type": "dir", "path": ${JSON.stringify(storeRoot)}, "content": "images,iso"},
    {"storage": "local-lvm", "type": "lvmthin", "content": "images"},
]
scan_dependents = lambda vmids: ({v: [] for v in vmids}, {"local": os.path.join(${JSON.stringify(storeRoot)}, "images")})
node_name = lambda: "ludus"
conf_files = lambda kind="qemu-server": {118: state["conf"]}
def fake_run(cmd, timeout=180):
    state["calls"].append(cmd)
    if cmd[:2] == ["qm", "shutdown"]:
        state["running"] = False
        return (0, "", "")
    if cmd[:2] == ["qm", "move-disk"]:
        # Simulate Proxmox allocating colliding vm-118-disk-0.qcow2 on empty file storage
        open(os.path.join(state["vm_dir"], "vm-118-disk-0.qcow2"), "w").write("qcow2")
        open(state["conf"], "w").write(
            "name: HCGLFSTL-GOAD-W11-25H2\\nefidisk0: local:118/vm-118-disk-0.qcow2,efitype=4m,pre-enrolled-keys=1,size=4M\\nvirtio0: local-lvm:vm-118-disk-0,size=64G\\n"
        )
        state["moved"] = True
        return (0, "", "")
    if cmd[:2] == ["qm", "start"]:
        state["running"] = True
        return (0, "", "")
    if cmd[:2] == ["qm", "guest"]:
        return (0, "", "")
    return (0, "", "")
run = fake_run
import io, contextlib
buf = io.StringIO()
with contextlib.redirect_stdout(buf):
    cmd_convert_efi("HCGLFSTL", "118", "local")
kv = dict(line.split("=", 1) for line in buf.getvalue().strip().splitlines() if "=" in line)
print(json.dumps({
    "out": kv,
    "conf": open(state["conf"]).read(),
    "files": sorted(os.listdir(state["vm_dir"])),
    "calls": state["calls"],
}))
`
      const out = spawnSync("python3", ["-c", probe], { encoding: "utf8" })
      expect(out.status, out.stderr).toBe(0)
      const res = JSON.parse(out.stdout) as {
        out: Record<string, string>
        conf: string
        files: string[]
        calls: string[][]
      }
      expect(res.out).toEqual({ converted: "1", vmid: "118", restarted: "yes", agent_ready: "yes" })
      // Renamed from colliding vm-118-disk-0.qcow2 to vm-118-disk-1.qcow2!
      expect(res.files).toEqual(["vm-118-disk-1.qcow2"])
      expect(readFileSync(path.join(fixture, "var/lock/qemu-server/lock-118.conf"), "utf8")).toBe("")
      expect(res.conf).toContain("efidisk0: local:118/vm-118-disk-1.qcow2,efitype=4m,pre-enrolled-keys=1,size=4M")
      expect(res.calls.some((c) => c[0] === "qm" && c[1] === "move-disk" && c.includes("--format") && c.includes("qcow2"))).toBe(true)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it("cmd_convert_efi is a no-op when efidisk0 is already qcow2 and restarts VM if move-disk fails", () => {
    const src = readFileSync(helper, "utf8")
    const pyStart = src.indexOf("import fcntl, glob, json, os, re, subprocess, sys, time")
    const pyEnd = src.indexOf("\nLUX_HC_PY\n", pyStart)
    const moduleCode = src.slice(pyStart, pyEnd).split("\nCOMMANDS = {")[0]
    const probe = `${moduleCode}
import io, contextlib
storage_rows = lambda: [
    {"storage": "local", "type": "dir", "path": ${JSON.stringify(storageRoot)}, "content": "images,iso"},
    {"storage": "local-lvm", "type": "lvmthin", "content": "images"},
]
scan_dependents = lambda vmids: ({v: [] for v in vmids}, {"local": ${JSON.stringify(storageRoot + "/images")}})
node_name = lambda: "ludus"

# Case 1: already qcow2 -> no-op
calls1 = []
run = lambda cmd, timeout=180: (calls1.append(cmd), (0, "", ""))[1]
pvesh_json = lambda p: (
    {"members": [{"type": "qemu", "vmid": 118}]} if p == "/pools/HCGLFSTL" else
    [{"storage": "local", "active": 1, "status": "active"}] if p == "/nodes/ludus/storage" else
    {"status": "running"} if p.endswith("/status/current") else
    ([] if p.endswith("/snapshot") else {"efidisk0": "local:118/vm-118-disk-1.qcow2,efitype=4m"})
)
buf1 = io.StringIO()
with contextlib.redirect_stdout(buf1):
    cmd_convert_efi("HCGLFSTL", "118", "local")
kv1 = dict(line.split("=", 1) for line in buf1.getvalue().strip().splitlines() if "=" in line)

# Case 2: move-disk fails -> restarts VM and exits non-zero
calls2 = []
running2 = {"on": True}
def run2(cmd, timeout=180):
    calls2.append(cmd)
    if cmd[:2] == ["qm", "shutdown"]:
        running2["on"] = False
        return (0, "", "")
    if cmd[:2] == ["qm", "move-disk"]:
        return (1, "", "no space left on device")
    if cmd[:2] == ["qm", "start"]:
        running2["on"] = True
        return (0, "", "")
    return (0, "", "")
run = run2
pvesh_json = lambda p: (
    {"members": [{"type": "qemu", "vmid": 118}]} if p == "/pools/HCGLFSTL" else
    [{"storage": "local", "active": 1, "status": "active"}] if p == "/nodes/ludus/storage" else
    {"status": "running" if running2["on"] else "stopped"} if p.endswith("/status/current") else
    ([] if p.endswith("/snapshot") else {"efidisk0": "local-lvm:vm-118-disk-1,efitype=4m"})
)
err2 = io.StringIO()
rc2 = 0
try:
    with contextlib.redirect_stderr(err2):
        cmd_convert_efi("HCGLFSTL", "118", "local")
except SystemExit as e:
    rc2 = int(e.code or 0)

print(json.dumps({"out1": kv1, "calls1": calls1, "rc2": rc2, "calls2": calls2, "err2": err2.getvalue()}))
`
    const out = spawnSync("python3", ["-c", probe], { encoding: "utf8" })
    expect(out.status, out.stderr).toBe(0)
    const res = JSON.parse(out.stdout) as {
      out1: Record<string, string>
      calls1: string[][]
      rc2: number
      calls2: string[][]
      err2: string
    }
    expect(res.out1).toEqual({ converted: "0", vmid: "118", restarted: "no", agent_ready: "no" })
    expect(res.calls1.some((c) => c[0] === "qm")).toBe(false)
    expect(res.rc2).toBe(3)
    expect(res.calls2.some((c) => c[0] === "qm" && c[1] === "start" && c[2] === "118")).toBe(true)
    expect(res.err2).toContain("no space left on device")
  })
})

function runWithUpdateKey(args: string[], stdin: string, updateKey: string, remote = "a".repeat(40)): RunResult {
  const bin = fakeRootBin({
    python3: REAL_PYTHON,
    pgrep: "#!/bin/sh\nexit 1\n",
    git: `#!/bin/sh
echo "git $*" >> "$LUX_HOST_STUB_LOG"
case " $* " in
  *" ls-remote "*) printf '%s\\trefs/tags/v0.2.0\\n' "$LUX_FAKE_REMOTE"; exit 0 ;;
  *" clone "*) exit 0 ;;
  *" rev-parse "*) printf '%s\\n' "$LUX_FAKE_REMOTE"; exit 0 ;;
esac
exit 1
`,
  })
  const log = path.join(bin, "stub.log")
  writeFileSync(log, "")
  mkdirSync(path.join(bin, "etc"))
  writeFileSync(path.join(bin, "etc/lux-host.update-key"), updateKey)
  const result = spawnSync("unshare", ["--user", "--map-root-user", "bash", hotcloneHelper(bin), ...args], {
    input: stdin,
    encoding: "utf8",
    env: {
      ...process.env,
      PATH: bashPath(bin),
      LUX_HOST_STUB_LOG: posixPath(log),
      TMPDIR: bin,
      LUX_FAKE_REMOTE: remote,
    },
  })
  return { status: result.status ?? 1, stdout: result.stdout ?? "", stderr: result.stderr ?? "", log: readFileSync(log, "utf8") }
}
