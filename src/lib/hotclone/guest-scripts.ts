/**
 * Guest scripts. Pure (spec §0.5 H9, §3.4, §5.5).
 *
 * Every script runs through the QEMU guest agent (`hostOps.guestExec`), never over SSH or WinRM.
 * The only values interpolated are the two range octets, each an integer 1 to 255.
 *
 * The PowerShell scripts may arrive on stdin (`powershell.exe -Command -`), which runs a statement as
 * soon as it is complete and ends a multi-line statement at a blank line. So no block holds a blank line,
 * and a blank line follows every top-level statement that spans lines.
 */

/** Printed as the last line by a re-address script that left no `10.<srcOctet>.` address on the guest. */
export const HOTCLONE_READDRESS_OK = "LUX_HOTCLONE_READDRESS_OK"
/** Printed as the last line by the Windows cleanup script. */
export const HOTCLONE_CLEANUP_OK = "LUX_HOTCLONE_CLEANUP_OK"

/** `hotclone-guest-exec` takes 16 384 bytes. The scripts stay well under it. */
export const HOTCLONE_GUEST_SCRIPT_MAX_BYTES = 12 * 1024

/** Lifetime of the moved Linux address. Finite, so `ip address show` marks it `dynamic` (§0.5). */
const LINUX_ADDR_LIFETIME_SECONDS = 7200

function octets(srcOctet: number, tgtOctet: number): { s: string; t: string } {
  for (const [name, v] of [["srcOctet", srcOctet], ["tgtOctet", tgtOctet]] as const) {
    if (!Number.isInteger(v) || v < 1 || v > 255) {
      throw new RangeError(`${name} must be an integer from 1 to 255 (got ${String(v)}).`)
    }
  }
  if (srcOctet === tgtOctet) throw new RangeError("Source and target octets are the same. Nothing to re-address.")
  return { s: String(srcOctet), t: String(tgtOctet) }
}

/**
 * POSIX sh for a cloned Linux guest, run before Ludus touches the range.
 * Replaces each live `10.<srcOctet>.` address with its `10.<tgtOctet>.` twin, with a finite
 * lifetime so Ludus sees a DHCP-style address and writes its own static config.
 */
export function linuxReaddressScript(srcOctet: number, tgtOctet: number): string {
  const { s, t } = octets(srcOctet, tgtOctet)
  const life = String(LINUX_ADDR_LIFETIME_SECONDS)
  return `#!/bin/sh
# LUX Hot Clone: move this clone off the source range addresses before Ludus runs.
PATH=/usr/sbin:/usr/bin:/sbin:/bin
export PATH
OLD='10.${s}.'
NEW='10.${t}.'
# IPv4 boundary rule: no digit or dot before, two whole octets after.
PAT='(^|[^0-9.])10\\.${s}\\.([0-9]{1,3}\\.[0-9]{1,3})([^0-9]|$)'
fail() { echo "lux-hotclone: $*" >&2; exit 1; }
command -v ip >/dev/null 2>&1 || fail "the ip command is missing"
command -v sed >/dev/null 2>&1 || fail "the sed command is missing"

defline=$(ip -4 route show default 2>/dev/null | sed -n '1p')
defgw=$(printf '%s\\n' "$defline" | sed -n 's/.* via \\([0-9.]*\\).*/\\1/p')
defdev=$(printf '%s\\n' "$defline" | sed -n 's/.* dev \\([^ ]*\\).*/\\1/p')
addrs=$(ip -o -4 addr show scope global) || fail "cannot list addresses"

while read -r _ dev _ cidr _; do
  dev=\${dev%%@*}
  case "$cidr" in
    "$OLD"*)
      new="$NEW\${cidr#"$OLD"}"
      ip addr replace "$new" dev "$dev" valid_lft ${life} preferred_lft ${life} || fail "cannot add $new on $dev"
      ip addr del "$cidr" dev "$dev" || fail "cannot remove $cidr from $dev"
      echo "moved $cidr to $new on $dev"
      ;;
  esac
done <<EOF
$addrs
EOF

case "$defgw" in
  "$OLD"*)
    newgw="$NEW\${defgw#"$OLD"}"
    ip route replace default via "$newgw" dev "$defdev" || fail "cannot set the default route via $newgw"
    echo "default route via $newgw on $defdev"
    ;;
esac
if [ -z "$(ip -4 route show default 2>/dev/null)" ]; then
  line=$(ip -o -4 addr show scope global | grep -F " inet $NEW" | sed -n '1p')
  if [ -n "$line" ]; then
    set -- $line
    gwdev=\${2%%@*}
    gwaddr=\${4%/*}
    gw="\${gwaddr%.*}.254"
    ip route replace default via "$gw" dev "$gwdev" || fail "cannot set the default route via $gw"
    echo "default route via $gw on $gwdev"
  fi
fi

swap_file() {
  f=$1
  [ -f "$f" ] && [ ! -L "$f" ] || return 0
  grep -Eq "$PAT" "$f" 2>/dev/null || return 0
  tmp="$f.lux-hotclone.$$"
  sed -E -e ':a' -e "s/$PAT/\\\\1$NEW\\\\2\\\\3/g" -e 'ta' "$f" > "$tmp" || { rm -f "$tmp"; fail "cannot rewrite $f"; }
  cat "$tmp" > "$f" || { rm -f "$tmp"; fail "cannot write $f"; }
  rm -f "$tmp"
  echo "rewrote $f"
}
swap_file /etc/hosts
swap_file /etc/systemd/resolved.conf
swap_file /etc/resolv.conf
if command -v systemctl >/dev/null 2>&1 && systemctl is-active --quiet systemd-resolved 2>/dev/null; then
  systemctl restart systemd-resolved || echo "lux-hotclone: systemd-resolved did not restart" >&2
fi

if ip -o -4 addr show | grep -Fq " inet $OLD"; then
  fail "an address starting with $OLD is still on this guest"
fi
echo ${HOTCLONE_READDRESS_OK}
`
}

/** Shared PowerShell prelude: strict errors, the two prefixes, and the swap helper. One statement per line. */
function psPrelude(s: string, t: string): string {
  return `$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$old = '10.${s}.'
$new = '10.${t}.'
function Swap-Prefix([string]$a) { if ($a -and $a.StartsWith($old)) { return $new + $a.Substring($old.Length) }; return $a }
function Old-Addresses { @(Get-NetIPAddress -AddressFamily IPv4 -ErrorAction SilentlyContinue | Where-Object { $_.IPAddress.StartsWith($old) }) }
`
}

/** Swaps the prefix of DNS client servers on every interface that lists an old one. No blank line inside. */
const PS_DNS_CLIENT_SWAP = `foreach ($d in @(Get-DnsClientServerAddress -AddressFamily IPv4)) {
  $servers = @($d.ServerAddresses)
  if (@($servers | Where-Object { $_.StartsWith($old) }).Count -gt 0) {
    $next = @($servers | ForEach-Object { Swap-Prefix $_ })
    Set-DnsClientServerAddress -InterfaceIndex $d.InterfaceIndex -ServerAddresses $next
    Write-Output ("dns servers on ifIndex {0}: {1}" -f $d.InterfaceIndex, ($next -join ','))
  }
}`

/**
 * PowerShell for a cloned Windows guest, run before Ludus touches the range.
 * Moves each `10.<srcOctet>.` address, its default gateway, and the DNS client servers to `10.<tgtOctet>.`.
 */
export function windowsReaddressScript(srcOctet: number, tgtOctet: number): string {
  const { s, t } = octets(srcOctet, tgtOctet)
  return `# LUX Hot Clone: move this clone off the source range addresses before Ludus runs.
${psPrelude(s, t)}
try {
  foreach ($a in (Old-Addresses)) {
    $idx = $a.InterfaceIndex
    $ip = $a.IPAddress
    $iface = Get-NetIPInterface -InterfaceIndex $idx -AddressFamily IPv4
    if ($iface.Dhcp -eq 'Enabled' -or $a.PrefixOrigin -eq 'Dhcp') {
      & ipconfig.exe /release $iface.InterfaceAlias | Out-Null
      Write-Output "released the DHCP lease on $($iface.InterfaceAlias)"
      continue
    }
    $gw = @(Get-NetRoute -AddressFamily IPv4 -InterfaceIndex $idx -DestinationPrefix '0.0.0.0/0' -ErrorAction SilentlyContinue | ForEach-Object { $_.NextHop } | Where-Object { $_ -and $_ -ne '0.0.0.0' }) | Select-Object -First 1
    foreach ($r in @(Get-NetRoute -AddressFamily IPv4 -InterfaceIndex $idx -ErrorAction SilentlyContinue | Where-Object { $_.NextHop.StartsWith($old) })) {
      Remove-NetRoute -InterfaceIndex $idx -DestinationPrefix $r.DestinationPrefix -NextHop $r.NextHop -Confirm:$false -ErrorAction SilentlyContinue
    }
    $newIp = Swap-Prefix $ip
    $exists = @(Get-NetIPAddress -AddressFamily IPv4 -InterfaceIndex $idx -ErrorAction SilentlyContinue | Where-Object { $_.IPAddress -eq $newIp })
    if ($exists.Count -eq 0) {
      $params = @{ InterfaceIndex = $idx; AddressFamily = 'IPv4'; IPAddress = $newIp; PrefixLength = $a.PrefixLength }
      if ($gw -and $gw.StartsWith($old)) { $params.DefaultGateway = (Swap-Prefix $gw) }
      New-NetIPAddress @params | Out-Null
    } elseif ($gw -and $gw.StartsWith($old)) {
      New-NetRoute -InterfaceIndex $idx -AddressFamily IPv4 -DestinationPrefix '0.0.0.0/0' -NextHop (Swap-Prefix $gw) -ErrorAction SilentlyContinue | Out-Null
    }
    Remove-NetIPAddress -InterfaceIndex $idx -AddressFamily IPv4 -IPAddress $ip -Confirm:$false
    Write-Output "moved $ip to $newIp on ifIndex $idx"
  }
  ${PS_DNS_CLIENT_SWAP.replace(/\n/g, "\n  ")}
  $left = Old-Addresses
  if ($left.Count -gt 0) {
    [Console]::Error.WriteLine("lux-hotclone: an address starting with $old is still on this guest: " + (($left | ForEach-Object { $_.IPAddress }) -join ','))
    exit 1
  }
  Write-Output '${HOTCLONE_READDRESS_OK}'
} catch {
  [Console]::Error.WriteLine("lux-hotclone: " + $_.Exception.Message)
  exit 1
}

`
}

/** DC only: AD DNS server data that still points at the source range, then DC record registration. */
const PS_DC_BLOCK = `  if (Get-Service -Name DNS -ErrorAction SilentlyContinue) {
    Import-Module DnsServer
    $fw = @((Get-DnsServerForwarder).IPAddress | Where-Object { $_ } | ForEach-Object { $_.IPAddressToString })
    if (@($fw | Where-Object { $_.StartsWith($old) }).Count -gt 0) {
      Set-DnsServerForwarder -IPAddress @($fw | ForEach-Object { Swap-Prefix $_ })
      Write-Output "rewrote the DNS forwarders"
    }
    $zones = @(Get-DnsServerZone)
    foreach ($z in @($zones | Where-Object { $_.ZoneType -eq 'Forwarder' })) {
      $masters = @($z.MasterServers | Where-Object { $_ } | ForEach-Object { $_.IPAddressToString })
      if (@($masters | Where-Object { $_.StartsWith($old) }).Count -gt 0) {
        Set-DnsServerConditionalForwarderZone -Name $z.ZoneName -MasterServers @($masters | ForEach-Object { Swap-Prefix $_ })
        Write-Output "rewrote the conditional forwarder $($z.ZoneName)"
      }
    }
    foreach ($z in @($zones | Where-Object { $_.ZoneType -eq 'Primary' -and -not $_.IsReverseLookupZone })) {
      foreach ($r in @(Get-DnsServerResourceRecord -ZoneName $z.ZoneName -RRType A -ErrorAction SilentlyContinue)) {
        $ip = $r.RecordData.IPv4Address.IPAddressToString
        if (-not $ip.StartsWith($old)) { continue }
        $newIp = Swap-Prefix $ip
        Remove-DnsServerResourceRecord -ZoneName $z.ZoneName -InputObject $r -Force
        $have = @(Get-DnsServerResourceRecord -ZoneName $z.ZoneName -Name $r.HostName -RRType A -ErrorAction SilentlyContinue | Where-Object { $_.RecordData.IPv4Address.IPAddressToString -eq $newIp })
        if ($have.Count -eq 0) { Add-DnsServerResourceRecordA -ZoneName $z.ZoneName -Name $r.HostName -IPv4Address $newIp -TimeToLive $r.TimeToLive }
        Write-Output "A $($r.HostName).$($z.ZoneName): $ip -> $newIp"
      }
    }
    & nltest.exe /dsregdns | Out-Null
    Write-Output "registered the DC DNS records"
  }
`

/**
 * PowerShell for a cloned Windows guest, run after the Ludus network deploy.
 * Removes anything still pointing at `10.<srcOctet>.`, registers DNS, and on a DC rewrites DNS server data.
 */
export function windowsStaleNetworkScript(srcOctet: number, tgtOctet: number, opts: { isDc: boolean }): string {
  const { s, t } = octets(srcOctet, tgtOctet)
  return `# LUX Hot Clone: clear what still points at the source range after the Ludus network deploy.
${psPrelude(s, t)}
try {
  $have = @(Get-NetIPAddress -AddressFamily IPv4 -ErrorAction SilentlyContinue | Where-Object { $_.IPAddress.StartsWith($new) })
  if ($have.Count -eq 0) {
    [Console]::Error.WriteLine("lux-hotclone: no address starting with $new on this guest. Nothing was changed.")
    exit 1
  }
  foreach ($a in (Old-Addresses)) {
    Remove-NetIPAddress -InterfaceIndex $a.InterfaceIndex -AddressFamily IPv4 -IPAddress $a.IPAddress -Confirm:$false
    Write-Output "removed $($a.IPAddress)"
  }
  foreach ($r in @(Get-NetRoute -AddressFamily IPv4 -ErrorAction SilentlyContinue | Where-Object { $_.NextHop.StartsWith($old) })) {
    Remove-NetRoute -InterfaceIndex $r.InterfaceIndex -DestinationPrefix $r.DestinationPrefix -NextHop $r.NextHop -Confirm:$false -ErrorAction SilentlyContinue
    Write-Output "removed the route $($r.DestinationPrefix) via $($r.NextHop)"
  }
  ${PS_DNS_CLIENT_SWAP.replace(/\n/g, "\n  ")}
  & ipconfig.exe /registerdns | Out-Null
${opts.isDc ? PS_DC_BLOCK : ""}  Write-Output '${HOTCLONE_CLEANUP_OK}'
} catch {
  [Console]::Error.WriteLine("lux-hotclone: " + $_.Exception.Message)
  exit 1
}

`
}
