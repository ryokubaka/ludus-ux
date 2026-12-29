import { readFileSync } from "node:fs"
import path from "node:path"
import { renderLuxHostSudoers } from "@/lib/lux/lux-host-install"

const LINUX_USER = /^[a-z_][a-z0-9_-]{0,31}$/
const PASTE_MARK = "LUX_HOST_PASTE"
const FILE_MARK = "LUX_HOST_FILE"
const SUDOERS_MARK = "LUX_HOST_SUDOERS"

function loadLuxHostSudoersTemplate(): string {
  return readFileSync(path.join(process.cwd(), "scripts", "lux-host", "sudoers.in"), "utf8")
}

/**
 * One paste for a root shell. The block contains the helper and the sudoers
 * rule rendered from `scripts/lux-host/sudoers.in`, so nothing else has to be
 * copied onto the Ludus host and the manual command cannot drift from the
 * automated installer.
 */
export function luxHostManualInstallCommand(
  user: string,
  helper: string,
  sudoersTemplate?: string,
): string {
  const name = user.trim()
  if (name === "root" || !LINUX_USER.test(name)) {
    throw new Error("SSH user must be a plain Linux username other than root")
  }
  const body = helper.replace(/\r\n/g, "\n").replace(/\n$/, "")
  if (!body.startsWith("#!")) {
    throw new Error("lux-host script is missing")
  }
  const template = sudoersTemplate ?? loadLuxHostSudoersTemplate()
  const sudoers = renderLuxHostSudoers(template, name).replace(/\n$/, "")
  for (const text of [body, sudoers]) {
    for (const line of text.split("\n")) {
      if (line === PASTE_MARK || line === FILE_MARK || line === SUDOERS_MARK) {
        throw new Error("lux-host script collides with the install command")
      }
    }
  }
  return [
    `bash << '${PASTE_MARK}'`,
    "set -euo pipefail",
    "mkdir -p /usr/local/sbin /etc/sudoers.d",
    "decoded=$(mktemp)",
    `cat > "$decoded" << '${FILE_MARK}'`,
    body,
    FILE_MARK,
    "tr -d '\\r' < \"$decoded\" > \"$decoded.lf\"",
    "mv \"$decoded.lf\" \"$decoded\"",
    "bash -n \"$decoded\"",
    "mv \"$decoded\" /usr/local/sbin/lux-host",
    "chown root:root /usr/local/sbin/lux-host",
    "chmod 755 /usr/local/sbin/lux-host",
    "tmp=$(mktemp)",
    `cat > "$tmp" << '${SUDOERS_MARK}'`,
    sudoers,
    SUDOERS_MARK,
    "visudo -cf \"$tmp\"",
    "install -o root -g root -m 440 \"$tmp\" /etc/sudoers.d/lux-host",
    "rm -f \"$tmp\"",
    PASTE_MARK,
  ].join("\n")
}
