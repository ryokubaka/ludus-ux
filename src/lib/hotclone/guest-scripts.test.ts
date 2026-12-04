import { spawnSync } from "node:child_process"
import { chmodSync, existsSync, mkdtempSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import {
  HOTCLONE_CLEANUP_OK,
  HOTCLONE_GUEST_SCRIPT_MAX_BYTES,
  HOTCLONE_READDRESS_OK,
  linuxReaddressScript,
  windowsReaddressScript,
  windowsStaleNetworkScript,
} from "@/lib/hotclone/guest-scripts"

type Render = (s: number, t: number) => string
const scripts: Array<[string, Render]> = [
  ["linuxReaddressScript", linuxReaddressScript],
  ["windowsReaddressScript", windowsReaddressScript],
  ["windowsStaleNetworkScript (member)", (s, t) => windowsStaleNetworkScript(s, t, { isDc: false })],
  ["windowsStaleNetworkScript (DC)", (s, t) => windowsStaleNetworkScript(s, t, { isDc: true })],
]

function lastNonEmptyLine(text: string): string {
  const lines = text.split("\n").filter((l) => l.trim())
  return lines[lines.length - 1]!.trim()
}

describe.each(scripts)("%s", (_name, render) => {
  it("stays under 12 KiB with the widest octets", () => {
    expect(Buffer.byteLength(render(255, 254), "utf8")).toBeLessThan(HOTCLONE_GUEST_SCRIPT_MAX_BYTES)
    expect(HOTCLONE_GUEST_SCRIPT_MAX_BYTES).toBe(12 * 1024)
  })

  it("interpolates only the two octets", () => {
    // Sentinels that the fixed template text never contains.
    const a = render(201, 202)
    const b = render(203, 204)
    expect(a).not.toMatch(/203|204/)
    expect(b).not.toMatch(/201|202/)
    const normalize = (text: string, s: string, t: string) => text.split(s).join("<S>").split(t).join("<T>")
    expect(normalize(a, "201", "202")).toBe(normalize(b, "203", "204"))
    expect(normalize(a, "201", "202")).toContain("10.<S>.")
    expect(normalize(a, "201", "202")).toContain("10.<T>.")
  })

  it("is plain ASCII", () => {
    expect(render(3, 7)).toMatch(/^[\x09\x0a\x20-\x7e]*$/)
  })

  it.each([
    [0, 7], [256, 7], [3, 0], [3, 256], [1.5, 7], [Number.NaN, 7], [7, 7],
  ])("rejects octets %s and %s", (s, t) => {
    expect(() => render(s, t)).toThrow(RangeError)
  })
})

describe("linuxReaddressScript", () => {
  const script = linuxReaddressScript(26, 28)

  it("adds the target address with a finite lifetime and ends with the OK marker", () => {
    expect(script).toContain(`OLD='10.26.'`)
    expect(script).toContain(`NEW='10.28.'`)
    expect(script).toMatch(/ip addr replace "\$new" dev "\$dev" valid_lft 7200 preferred_lft 7200/)
    expect(script).not.toMatch(/valid_lft forever|preferred_lft forever/)
    expect(script).toContain("ip route replace default via")
    expect(lastNonEmptyLine(script)).toBe(`echo ${HOTCLONE_READDRESS_OK}`)
  })

  it("swaps the prefix in /etc/hosts and resolved.conf and skips a symlinked resolv.conf", () => {
    expect(script).toContain("swap_file /etc/hosts")
    expect(script).toContain("swap_file /etc/systemd/resolved.conf")
    expect(script).toContain("swap_file /etc/resolv.conf")
    expect(script).toContain(`[ ! -L "$f" ]`)
    expect(script).toContain("systemctl restart systemd-resolved")
  })

  it("passes sh -n", () => {
    const res = spawnSync("sh", ["-n"], { input: script, encoding: "utf8" })
    if (res.error) return // No POSIX shell on this machine.
    expect(res.status, res.stderr).toBe(0)
  })
})

/**
 * Runs the Linux script under /bin/sh with a stub `ip` that keeps addresses and the default route in
 * files, and with the three /etc paths pointed at a temp directory.
 */
describe("linuxReaddressScript in a shell", () => {
  const haveSh = existsSync("/bin/sh") && spawnSync("sh", ["-c", "command -v sed && command -v grep"]).status === 0
  let dir = ""

  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true })
    dir = ""
  })

  const STUB_IP = `#!/bin/sh
S="$STUB_STATE"
echo "ip $*" >> "$S/calls"
case "$*" in
  "-4 route show default")
    [ -s "$S/route" ] && { read -r gw dev < "$S/route"; echo "default via $gw dev $dev proto static"; }
    ;;
  "-o -4 addr show scope global"|"-o -4 addr show")
    n=2
    while read -r dev cidr; do
      [ -n "$dev" ] || continue
      echo "$n: $dev    inet $cidr brd 0.0.0.0 scope global $dev\\       valid_lft forever preferred_lft forever"
      n=$((n+1))
    done < "$S/addrs"
    ;;
  "addr replace "*)
    [ -f "$S/fail_add" ] && exit 2
    grep -qx "$5 $3" "$S/addrs" || echo "$5 $3" >> "$S/addrs"
    echo "$*" >> "$S/lifetimes"
    ;;
  "addr del "*)
    [ -f "$S/fail_del" ] && exit 2
    grep -vx "$5 $3" "$S/addrs" > "$S/addrs.new"; mv "$S/addrs.new" "$S/addrs"
    ip=\${3%/*}
    if [ -s "$S/route" ]; then read -r gw dev < "$S/route"; [ "\${gw%.*}" = "\${ip%.*}" ] && : > "$S/route"; fi
    ;;
  "route replace default via "*)
    echo "$5 $7" > "$S/route"
    ;;
  *) echo "unexpected: ip $*" >&2; exit 9 ;;
esac
`

  function setup(opts: { addrs: string; route: string; failDel?: boolean }) {
    dir = mkdtempSync(path.join(os.tmpdir(), "lux-hc-guest-"))
    const bin = path.join(dir, "bin")
    const state = path.join(dir, "state")
    const etc = path.join(dir, "etc")
    for (const d of [bin, state, etc, path.join(etc, "systemd")]) spawnSync("mkdir", ["-p", d])
    writeFileSync(path.join(bin, "ip"), STUB_IP)
    chmodSync(path.join(bin, "ip"), 0o755)
    writeFileSync(path.join(state, "addrs"), opts.addrs)
    writeFileSync(path.join(state, "route"), opts.route)
    if (opts.failDel) writeFileSync(path.join(state, "fail_del"), "")
    writeFileSync(
      path.join(etc, "hosts"),
      "127.0.0.1 localhost\n10.26.10.50 elk.lab elk\n10.26.10.1 10.26.10.2 adjacent\n110.26.1.1 a\n10.260.1.1 b\n10.26.1 c\n",
    )
    writeFileSync(path.join(etc, "systemd", "resolved.conf"), "[Resolve]\nDNS=10.26.10.254\nDomains=~.\n")
    writeFileSync(path.join(dir, "real-resolv.conf"), "nameserver 10.26.10.254\n")
    symlinkSync(path.join(dir, "real-resolv.conf"), path.join(etc, "resolv.conf"))
    const text = linuxReaddressScript(26, 28)
      .replace("PATH=/usr/sbin:/usr/bin:/sbin:/bin", `PATH=${bin}:/usr/sbin:/usr/bin:/sbin:/bin`)
      .replace("swap_file /etc/hosts", `swap_file ${etc}/hosts`)
      .replace("swap_file /etc/systemd/resolved.conf", `swap_file ${etc}/systemd/resolved.conf`)
      .replace("swap_file /etc/resolv.conf", `swap_file ${etc}/resolv.conf`)
    const run = () => spawnSync("sh", ["-s"], { input: text, encoding: "utf8", env: { ...process.env, STUB_STATE: state } })
    return { run, state, etc }
  }

  it.runIf(haveSh)("moves the address, the default route, and the file prefixes, then prints OK", () => {
    const { run, state, etc } = setup({ addrs: "eth0 10.26.10.50/24\n", route: "10.26.10.254 eth0\n" })
    const res = run()
    expect(res.status, res.stderr).toBe(0)
    expect(lastNonEmptyLine(res.stdout)).toBe(HOTCLONE_READDRESS_OK)
    expect(readFileSync(path.join(state, "addrs"), "utf8").trim()).toBe("eth0 10.28.10.50/24")
    expect(readFileSync(path.join(state, "route"), "utf8").trim()).toBe("10.28.10.254 eth0")
    expect(readFileSync(path.join(state, "lifetimes"), "utf8")).toContain("valid_lft 7200 preferred_lft 7200")
    expect(readFileSync(path.join(etc, "hosts"), "utf8")).toBe(
      "127.0.0.1 localhost\n10.28.10.50 elk.lab elk\n10.28.10.1 10.28.10.2 adjacent\n110.26.1.1 a\n10.260.1.1 b\n10.26.1 c\n",
    )
    expect(readFileSync(path.join(etc, "systemd", "resolved.conf"), "utf8")).toBe("[Resolve]\nDNS=10.28.10.254\nDomains=~.\n")
    // A symlinked resolv.conf is left to the resolver that owns it.
    expect(readlinkSync(path.join(etc, "resolv.conf"))).toBe(path.join(dir, "real-resolv.conf"))
    expect(readFileSync(path.join(dir, "real-resolv.conf"), "utf8")).toBe("nameserver 10.26.10.254\n")

    // Idempotent: a second run changes nothing and still prints OK.
    const again = run()
    expect(again.status, again.stderr).toBe(0)
    expect(lastNonEmptyLine(again.stdout)).toBe(HOTCLONE_READDRESS_OK)
    expect(readFileSync(path.join(state, "addrs"), "utf8").trim()).toBe("eth0 10.28.10.50/24")
  })

  it.runIf(haveSh)("leaves other addresses alone and restores a missing default route", () => {
    const { run, state } = setup({ addrs: "ens18 10.28.20.5/24\nens19 192.168.1.5/24\n", route: "" })
    const res = run()
    expect(res.status, res.stderr).toBe(0)
    expect(readFileSync(path.join(state, "addrs"), "utf8")).toBe("ens18 10.28.20.5/24\nens19 192.168.1.5/24\n")
    expect(readFileSync(path.join(state, "route"), "utf8").trim()).toBe("10.28.20.254 ens18")
  })

  it.runIf(haveSh)("exits non-zero without the OK marker when an old address cannot be removed", () => {
    const { run } = setup({ addrs: "eth0 10.26.10.50/24\n", route: "10.26.10.254 eth0\n", failDel: true })
    const res = run()
    expect(res.status).not.toBe(0)
    expect(res.stdout).not.toContain(HOTCLONE_READDRESS_OK)
    expect(res.stderr).toContain("cannot remove 10.26.10.50/24")
  })
})

/** PowerShell on stdin ends a multi-line statement at a blank line, so blocks must not hold one. */
function blankLinesInsideBlocks(script: string): number[] {
  let depth = 0
  const bad: number[] = []
  script.split("\n").forEach((line, i) => {
    if (!line.trim() && depth > 0) bad.push(i + 1)
    for (const ch of line) {
      if (ch === "{") depth++
      else if (ch === "}") depth--
    }
  })
  expect(depth).toBe(0)
  return bad
}

describe("windowsReaddressScript", () => {
  const script = windowsReaddressScript(3, 7)

  it("swaps the address, the default gateway, and the DNS client servers", () => {
    expect(script).toContain("$old = '10.3.'")
    expect(script).toContain("$new = '10.7.'")
    expect(script).toContain("$ErrorActionPreference = 'Stop'")
    expect(script).toMatch(/New-NetIPAddress @params/)
    expect(script).toMatch(/PrefixLength = \$a\.PrefixLength/)
    expect(script).toMatch(/\$params\.DefaultGateway = \(Swap-Prefix \$gw\)/)
    expect(script).toMatch(/Remove-NetRoute -InterfaceIndex \$idx/)
    expect(script).toMatch(/Remove-NetIPAddress -InterfaceIndex \$idx -AddressFamily IPv4 -IPAddress \$ip/)
    expect(script).toContain("Set-DnsClientServerAddress -InterfaceIndex $d.InterfaceIndex -ServerAddresses $next")
    expect(script).toContain("ipconfig.exe /release")
  })

  it("adds the new address before it removes the old one", () => {
    expect(script.indexOf("New-NetIPAddress @params")).toBeLessThan(script.indexOf("Remove-NetIPAddress"))
  })

  it("registers nothing and changes no AD DNS data", () => {
    for (const forbidden of [/registerdns/i, /Register-DnsClient/i, /nltest/i, /DnsServer/, /Restart-Computer/i, /shutdown/i]) {
      expect(script).not.toMatch(forbidden)
    }
  })

  it("fails when an old address is left and prints OK last otherwise", () => {
    const check = script.indexOf("$left = Old-Addresses")
    const ok = script.indexOf(`Write-Output '${HOTCLONE_READDRESS_OK}'`)
    expect(check).toBeGreaterThan(0)
    expect(ok).toBeGreaterThan(check)
    expect(script.slice(check, ok)).toContain("exit 1")
    expect(script.match(new RegExp(HOTCLONE_READDRESS_OK, "g"))).toHaveLength(1)
  })

  it("has no blank line inside a block", () => {
    expect(blankLinesInsideBlocks(script)).toEqual([])
  })
})

describe("windowsStaleNetworkScript", () => {
  const member = windowsStaleNetworkScript(3, 7, { isDc: false })
  const dc = windowsStaleNetworkScript(3, 7, { isDc: true })
  const DC_MARKERS = [
    "Get-DnsServerForwarder",
    "Set-DnsServerConditionalForwarderZone",
    "Remove-DnsServerResourceRecord",
    "Add-DnsServerResourceRecordA",
    "-TimeToLive $r.TimeToLive",
    "nltest.exe /dsregdns",
    "Get-Service -Name DNS",
  ]

  it("includes the DC block only with isDc", () => {
    for (const marker of DC_MARKERS) {
      expect(dc).toContain(marker)
      expect(member).not.toContain(marker)
    }
  })

  it("aborts before any change unless a target-prefix address exists", () => {
    for (const script of [member, dc]) {
      const guard = script.indexOf("StartsWith($new)")
      expect(guard).toBeGreaterThan(0)
      expect(guard).toBeLessThan(script.indexOf("Remove-NetIPAddress"))
      expect(script.slice(guard, script.indexOf("Remove-NetIPAddress"))).toContain("exit 1")
    }
  })

  it("removes old addresses and routes, swaps DNS servers, registers DNS, and prints OK", () => {
    for (const script of [member, dc]) {
      expect(script).toContain("Remove-NetIPAddress")
      expect(script).toContain("Remove-NetRoute")
      expect(script).toContain("Set-DnsClientServerAddress")
      expect(script).toContain("ipconfig.exe /registerdns")
      expect(script.indexOf("ipconfig.exe /registerdns")).toBeLessThan(script.indexOf(`Write-Output '${HOTCLONE_CLEANUP_OK}'`))
      expect(script.match(new RegExp(HOTCLONE_CLEANUP_OK, "g"))).toHaveLength(1)
    }
    expect(dc.indexOf("nltest.exe /dsregdns")).toBeLessThan(dc.indexOf(`Write-Output '${HOTCLONE_CLEANUP_OK}'`))
  })

  it("has no blank line inside a block", () => {
    expect(blankLinesInsideBlocks(member)).toEqual([])
    expect(blankLinesInsideBlocks(dc)).toEqual([])
  })
})

describe("Slice B modules stay pure", () => {
  it("import no server-only, DB, or SSH code", () => {
    for (const file of ["plan", "range-config", "compat", "guest-scripts"]) {
      for (const suffix of [".ts", ".test.ts"]) {
        const text = readFileSync(path.join(process.cwd(), "src/lib/hotclone", file + suffix), "utf8")
        const imports = [...text.matchAll(/(?:\bfrom\s+|^import\s+)"([^"]+)"/gm)].map((m) => m[1])
        for (const spec of imports) {
          expect(spec).not.toBe("server-only")
          expect(spec).not.toMatch(/core\/db|\/ssh|goad-ssh|host-ops|settings|ludus-client/)
          expect(spec.endsWith("/store")).toBe(false)
        }
      }
    }
  })
})
