import { spawnSync } from "node:child_process"
import Database from "better-sqlite3"
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"
import { decryptSettingsValueAtRest } from "@/lib/settings/settings-value-at-rest"
import { bashPathInherit, posixPath } from "../../test-support/bash-path"
import { lacks } from "../../test-support/host-capabilities"

const quickstart = path.join(path.dirname(fileURLToPath(import.meta.url)), "../../../scripts/quickstart.sh")

function offerInstall(
  fakeRoot: boolean,
  fakeHelper = false,
  apply = false,
  { version = "", input = "\n", brokenNode = false } = {},
): { status: number; output: string; calls: string; dir: string; keyFile: string } {
  const dir = mkdtempSync(path.join(tmpdir(), "lux-qs-"))
  const keys = path.join(dir, "keys")
  const bin = path.join(dir, "bin")
  const callLog = path.join(dir, "ssh-calls")
  const keyFile = path.join(dir, "update-key")
  mkdirSync(keys)
  mkdirSync(bin)
  writeFileSync(path.join(keys, "id_rsa"), "not-a-real-key\n")
  writeFileSync(
    path.join(dir, ".env"),
    [
      "LUDUS_SSH_HOST=127.0.0.1",
      "LUDUS_SSH_PORT=22",
      "PROXMOX_SSH_USER=testuser",
      `SSH_KEY_PATH=${keys}`,
      "APP_SECRET=unit-test-app-secret-32-characters",
      "",
    ].join("\n"),
  )
  writeFileSync(
    path.join(bin, "ssh"),
    `#!/bin/bash
cmd="\${@: -1}"
printf '%s\\n' "$cmd" >> ${JSON.stringify(posixPath(callLog))}
if [[ "$cmd" == "true" || ( "$cmd" == "sudo -n true" && -z "\${FAKE_VERSION}" ) ]]; then
  exit 0
fi
if [[ "$cmd" == "sudo -n true" && -n "\${FAKE_VERSION}" ]]; then exit 1; fi
case "$cmd" in
  "sudo -n /usr/local/sbin/lux-host version")
    if [[ -n "\${FAKE_VERSION}" ]]; then echo "\${FAKE_VERSION}"; exit 0; fi
    ;;&
  "sudo -n /usr/local/sbin/lux-host true")
    if [[ "\${FAKE_HELPER}" == "1" ]]; then exit 0; fi
    exit 1
    ;;
  "sudo -n /usr/local/sbin/lux-host "*)
    if [[ "\${FAKE_HELPER}" == "1" ]]; then
      if [[ "$cmd" == *"'id -u'"* || "$cmd" == *"lux-host id" ]]; then echo 0; fi
      exit 0
    fi
    ;;
esac
if [[ "\${FAKE_APPLY}" == "1" && "$cmd" == "bash -c "* ]]; then
  unshare --user --map-root-user --mount bash -c '
    set -euo pipefail
    # Ubuntu 26.04 points visudo through /etc/alternatives. The tmpfs below
    # hides that link. Copy the real binary first. Prefer GNU visudo
    # (visudo.ws): the sudoers file is for the Ludus host, which uses it.
    visudo_bin=""
    if [[ -x /usr/bin/visudo.ws ]]; then
      visudo_bin=/usr/bin/visudo.ws
    elif command -v visudo >/dev/null 2>&1; then
      visudo_bin="$(command -v visudo)"
    elif [[ -x /usr/sbin/visudo ]]; then
      visudo_bin=/usr/sbin/visudo
    fi
    if [[ -n "$visudo_bin" ]]; then
      visudo_bin="$(readlink -f "$visudo_bin")"
    fi
    mount -t tmpfs tmpfs /etc
    mkdir -p /etc/sudoers.d
    printf "%s\n" "root:x:0:0:root:/root:/bin/bash" > /etc/passwd
    printf "%s\n" "root:x:0:" > /etc/group
    mount -t tmpfs tmpfs /usr/local
    mkdir -p /usr/local/sbin
    if [[ -n "$visudo_bin" ]]; then
      cp "$visudo_bin" /usr/local/sbin/visudo
      chmod 755 /usr/local/sbin/visudo
    fi
    export PATH="/usr/local/sbin:/usr/sbin:/usr/bin:/bin"
    eval "$1"
    cat /etc/lux-host.update-key
  ' bash "$cmd" > ${JSON.stringify(posixPath(keyFile))}
  exit $?
fi
if [[ "$cmd" == *"visudo"* || "$cmd" == *"bash -c"* ]]; then
  exit 1
fi
if [[ "$cmd" == *"lux-host"* ]]; then
  echo 0
  exit 0
fi
if [[ "$cmd" == *"id -u"* ]]; then
  if [[ "\${FAKE_ROOT}" == "1" ]]; then exit 0; fi
  exit 1
fi
exit 1
`,
    { mode: 0o755 },
  )
  if (brokenNode) writeFileSync(path.join(bin, "node"), "#!/bin/sh\nexit 1\n", { mode: 0o755 })
  const result = spawnSync(
    "bash",
    [
      "-c",
      `
set +e
source ${JSON.stringify(posixPath(quickstart))}
set +e
cd ${JSON.stringify(posixPath(dir))}
set -e
status=0
lux_offer_scoped_host_sudo testuser || status=$?
printf '%s' "$status"
`,
    ],
    {
      encoding: "utf8",
      input,
      env: {
        ...process.env,
        PATH: bashPathInherit(bin),
        FAKE_ROOT: fakeRoot ? "1" : "0",
        FAKE_HELPER: fakeHelper ? "1" : "0",
        FAKE_APPLY: apply ? "1" : "0",
        FAKE_VERSION: version,
        DATA_DIR: dir,
      },
    },
  )
  const calls = readFileSync(callLog, "utf8")
  const text = `${result.stdout ?? ""}\n${result.stderr ?? ""}`
  const statusText = (result.stdout ?? "").trim().split("\n").pop() ?? ""
  return { status: Number(statusText), output: text, calls, dir, keyFile }
}

describe("lux_offer_scoped_host_sudo", () => {
  it("does not report success when the root install fails", () => {
    const result = offerInstall(true)
    expect(result.status).toBe(1)
    expect(result.output).not.toContain("Installed.")
    expect(result.output).toContain("sudoers install failed")
    expect(result.calls).not.toContain("lux-host 'id -u'")
  })

  it("does not report success when the passwordless sudo install fails", () => {
    const result = offerInstall(false)
    expect(result.status).toBe(1)
    expect(result.output).not.toContain("Installed.")
    expect(result.output).toContain("sudoers install failed")
    expect(result.calls).not.toContain("lux-host 'id -u'")
  })

  it.skipIf(lacks("userns"))("writes the update key and stores it for Settings when the root install runs", () => {
    const result = offerInstall(true, false, true)
    expect(result.status, result.output).toBe(0)
    expect(result.output).toContain("Installed.")
    const secret = "unit-test-app-secret-32-characters"
    const key = readFileSync(result.keyFile, "utf8").trim().split("\n").pop() ?? ""
    expect(key).toMatch(/^[0-9a-f]{64}$/)
    expect(result.output).not.toContain(key)
    const db = new Database(path.join(result.dir, "ludus-ux.db"))
    const row = db.prepare("SELECT value FROM settings WHERE key = ?").get("luxHostUpdateKey") as { value: string }
    db.close()
    expect(decryptSettingsValueAtRest(row.value, secret)).toBe(key)
  })

  it("refreshes the helper through lux-host when sudo -n true is denied", () => {
    const result = offerInstall(false, true)
    expect(result.status).toBe(0)
    expect(result.output).toContain("Installed.")
    expect(result.calls).toContain("sudo -n /usr/local/sbin/lux-host ")
    expect(result.calls).not.toContain("sudo -n bash")
    expect(result.calls).not.toContain("sudo -n true")
  })

  it("keeps a current helper instead of sending it an unsigned self-update", () => {
    for (const version of ["2", "3", "19"]) {
      const result = offerInstall(false, true, false, { version, input: "\n\n" })
      expect(result.status, result.output).toBe(0)
      expect(result.output).toContain("Kept the installed helper.")
      expect(result.calls).not.toContain("self-update")
    }
  })

  it.skipIf(lacks("userns"))("keeps the update key for the container when host Node cannot store it", () => {
    const result = offerInstall(true, false, true, { brokenNode: true })
    expect(result.status, result.output).toBe(0)
    expect(result.output).toContain("Installed.")
    expect(result.output).toContain("once its container runs")
  })
})

function runSourced(script: string, input: string, cwd?: string): { status: number; output: string } {
  const result = spawnSync(
    "bash",
    [
      "-c",
      `
set +e
source ${JSON.stringify(quickstart)}
set +e
${cwd ? `cd ${JSON.stringify(cwd)}` : ""}
set +e
${script}
`,
    ],
    { encoding: "utf8", input },
  )
  return { status: result.status ?? 1, output: `${result.stdout ?? ""}\n${result.stderr ?? ""}` }
}

describe("host SSH account choice", () => {
  it("selects root or a non-root user", () => {
    const root = runSourced("lux_choose_host_ssh_account; printf '%s' \"$LUX_HOST_SSH_USER\"", "1\n")
    expect(root.status).toBe(0)
    expect(root.output.trim().endsWith("root")).toBe(true)

    const user = runSourced("lux_choose_host_ssh_account; printf '%s' \"$LUX_HOST_SSH_USER\"", "2\nludus\n")
    expect(user.status).toBe(0)
    expect(user.output.trim().endsWith("ludus")).toBe(true)
    expect(user.output).toContain("install lux-host")

    const rejected = runSourced("lux_choose_host_ssh_account", "2\nroot\n")
    expect(rejected.status).not.toBe(0)
    expect(rejected.output).toContain("other than root")
  })

  it("stores a root password without offering lux-host", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "lux-qs-root-"))
    const keys = path.join(dir, "keys")
    mkdirSync(keys)
    writeFileSync(path.join(dir, ".env"), "PROXMOX_SSH_USER=\nPROXMOX_SSH_PASSWORD=\nPROXMOX_SSH_KEY_PATH=\n")
    const result = runSourced(
      `
LUDUS_SSH_HOST=127.0.0.1
LUDUS_SSH_PORT=22
KEY_DIR=${JSON.stringify(keys)}
LUX_HOST_SSH_USER=root
lux_configure_host_ssh
printf 'USER=%s\\n' "$(lux_read_env_kv PROXMOX_SSH_USER)"
printf 'PW=%s\\n' "$(lux_read_env_kv PROXMOX_SSH_PASSWORD)"
`,
      "3\nsecret\n",
      dir,
    )
    expect(result.status).toBe(0)
    expect(result.output).toContain("USER=root")
    expect(result.output).toContain("PW=secret")
    expect(result.output).not.toContain("Install this sudoers rule")
    expect(result.output).toContain("Root SSH key")
  })

  it("offers lux-host after a non-root password setup", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "lux-qs-user-"))
    const keys = path.join(dir, "keys")
    mkdirSync(keys)
    writeFileSync(
      path.join(dir, ".env"),
      [
        "LUDUS_SSH_HOST=127.0.0.1",
        "LUDUS_SSH_PORT=22",
        "PROXMOX_SSH_USER=",
        "PROXMOX_SSH_PASSWORD=",
        `SSH_KEY_PATH=${keys}`,
        "",
      ].join("\n"),
    )
    const result = runSourced(
      `
LUDUS_SSH_HOST=127.0.0.1
LUDUS_SSH_PORT=22
KEY_DIR=${JSON.stringify(keys)}
LUX_HOST_SSH_USER=ludus
lux_configure_host_ssh
printf 'USER=%s\\n' "$(lux_read_env_kv PROXMOX_SSH_USER)"
`,
      "3\nsecret\nn\n",
      dir,
    )
    expect(result.status).toBe(0)
    expect(result.output).toContain("USER=ludus")
    expect(result.output).toContain("sudo -n /usr/local/sbin/lux-host")
    expect(result.output).toContain("Skipped.")
  })
})

describe(".env reading and writing", () => {
  it("does not take a commented example for a setting", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "lux-qs-env-"))
    writeFileSync(
      path.join(dir, ".env"),
      [
        "# LUDUS_SERVER_IP=192.168.1.100",
        "# LUDUS_ADMIN_URL=https://127.0.0.1:18081",
        "# LUDUS_ADMIN_URL=https://example.invalid:8081",
        "GOAD_PATH=/opt/first",
        "GOAD_PATH=\"/opt/last\"  # comment",
        "",
      ].join("\n"),
    )
    const result = runSourced(
      `
printf 'IP=[%s]\\n' "$(lux_read_env_kv LUDUS_SERVER_IP)"
printf 'GOAD=[%s]\\n' "$(lux_read_env_kv GOAD_PATH)"
set_kv LUDUS_ADMIN_URL https://10.0.0.5:8081
printf 'URL=[%s]\\n' "$(lux_read_env_kv LUDUS_ADMIN_URL)"
grep -c 'LUDUS_ADMIN_URL' .env
`,
      "",
      dir,
    )
    expect(result.output).toContain("IP=[]")
    expect(result.output).toContain("GOAD=[/opt/last]")
    expect(result.output).toContain("URL=[https://10.0.0.5:8081]")
    expect(result.output).toContain("\n2\n")
  })
})
