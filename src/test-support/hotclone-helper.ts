import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { posixPath } from "./bash-path"

export function hotcloneHelper(root: string): string {
  const helper = path.join(root, "lux-host")
  const source = readFileSync(path.join(process.cwd(), "scripts/lux-host/lux-host"), "utf8")
  const base = posixPath(root)
  let moved = source
  for (const [from, to] of [
    ["HC_STATE=/var/lib/lux-hotclone", "state"],
    ["HC_LOCK=/run/lock/lux-hotclone.lock", "hc.lock"],
    ["HC_BIN=/usr/local/bin/hotclone", "bin/hotclone"],
    ["HC_PREFIX=/usr/local/lib/hotclone", "prefix"],
    ["HC_SHARE=/usr/local/share/lux-hotclone", "share"],
    ["HC_NODES_PM=/usr/share/perl5/PVE/API2/Nodes.pm", "Nodes.pm"],
    ["HC_PM=/usr/share/perl5/PVE/API2/HotClone.pm", "HotClone.pm"],
  ]) {
    if (!moved.includes(from + "\n")) throw new Error(`Missing helper assignment ${from}`)
    moved = moved.replaceAll(from, () => `${from.split("=")[0]}=${JSON.stringify("@FIXTURE@/" + to)}`)
  }
  for (const from of [
    "/etc/pve", "/etc/lux-host.update-key", "/etc/apt", "/etc/os-release", "/etc/systemd/",
    "/opt/", "/sys/class/net/", "/run/qemu-server/", "/run/lux-host-b64", "/run/desktop/",
    "/var/lib/hotclone/normalize", "/var/lock/qemu-server", "/var/log/", "/mnt/pve/",
    "/mnt/c/", "/proc/", "/tmp/", "/home/", "/usr/local",
  ]) {
    if (!moved.includes(from)) throw new Error(`Missing helper path ${from}`)
    moved = moved.replaceAll(from, () => "@FIXTURE@" + (from === "/etc/pve" ? "/pve" : from))
  }
  moved = moved.replace(/(?<![\w@/.-])\/(?:opt|tmp)\b/g, "@FIXTURE@$&")
  const unsafe = moved.match(/(?<![\w@/.-])\/(?:var|etc|opt|run|sys|proc|tmp|home|root|mnt|srv|usr(?!\/bin\/))\b[^\s"']*/)
  if (unsafe) throw new Error(`Unmapped host path: ${unsafe[0]}`)
  mkdirSync(path.join(root, "var/lock/qemu-server"), { recursive: true })
  mkdirSync(path.join(root, "proc"), { recursive: true })
  writeFileSync(path.join(root, "proc/meminfo"), "MemAvailable: 8388608 kB\n")
  writeFileSync(helper, moved.replaceAll("@FIXTURE@", () => base))
  return helper
}
