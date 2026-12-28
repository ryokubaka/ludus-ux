import { readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { posixPath } from "./bash-path"

export function redirectPve(source: string, pve: string): string {
  if (!source.includes("/etc/pve/nodes/")) throw new Error("Missing Proxmox config path")
  return source.replaceAll("/etc/pve", () => posixPath(pve))
}

export function hotcloneHelper(root: string): string {
  const helper = path.join(root, "lux-host")
  const source = readFileSync(path.join(process.cwd(), "scripts/lux-host/lux-host"), "utf8")
  let moved = redirectPve(source, path.join(root, "pve"))
  for (const [from, to] of [
    ["HC_STATE=/var/lib/lux-hotclone", "state"],
    ["HC_LOCK=/run/lock/lux-hotclone.lock", "hc.lock"],
    ["HC_BIN=/usr/local/bin/hotclone", "bin/hotclone"],
    ["HC_PREFIX=/usr/local/lib/hotclone", "prefix"],
    ["HC_SHARE=/usr/local/share/lux-hotclone", "share"],
    ["HC_PM=/usr/share/perl5/PVE/API2/HotClone.pm", "HotClone.pm"],
  ]) {
    if (!moved.includes(from + "\n")) throw new Error(`Missing helper assignment ${from}`)
    moved = moved.replaceAll(from, () => `${from.split("=")[0]}=${JSON.stringify(posixPath(path.join(root, to)))}`)
  }
  for (const from of ["/opt/", "/sys/class/net/", "/run/qemu-server/", "/var/lib/hotclone/normalize"]) {
    if (!moved.includes(from)) throw new Error(`Missing helper path ${from}`)
    moved = moved.replaceAll(from, () => posixPath(root) + from)
  }
  writeFileSync(helper, moved)
  return helper
}
