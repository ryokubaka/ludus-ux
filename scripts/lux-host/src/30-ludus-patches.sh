# HTTPS archive. Bullseye LTS ended 2026-08-31: security.debian.org still
# publishes the package index, and the pool objects 404. The archive serves
# those objects on port 443. The task is replaced on every run so a newer
# LUX build can change the script. LUX_DEBIAN11_APT_PLAYBOOK is for tests;
# sudo env_reset drops it. Production always edits the Ludus playbook path.
debian11_archive_guest_script() {
  cat <<'LUX_DEBIAN11_EOF'
set -eu
root=${LUX_APT_ROOT:-}
osrel="${root}/etc/os-release"
if [ ! -r "$osrel" ]; then
  exit 0
fi
# shellcheck disable=SC1090
. "$osrel"
if [ "${ID:-}" != "debian" ] || [ "${VERSION_ID:-}" != "11" ]; then
  exit 0
fi
src="${root}/etc/apt"
mkdir -p "${src}/apt.conf.d"
printf '%s\n' 'Acquire::Check-Valid-Until "false";' > "${src}/apt.conf.d/99lux-debian11-archive"
files=$(mktemp)
find_apt_files() {
  if [ -f "${src}/sources.list" ] && [ ! -L "${src}/sources.list" ]; then
    printf '%s\n' "${src}/sources.list"
  fi
  if [ -d "${src}/sources.list.d" ]; then
    find "${src}/sources.list.d" -maxdepth 1 -type f \( -name '*.list' -o -name '*.sources' \) -print
  fi
}
find_apt_files > "$files"
restore_hold() {
  while IFS= read -r f; do
    [ -f "$f" ] || continue
    sed -i 's|^# lux-hold ||' "$f"
  done < "$files"
}
cleanup() {
  restore_hold
  rm -f "$files"
}
trap cleanup EXIT
need_ca=1
if dpkg-query -W -f='${Status}\n' ca-certificates 2>/dev/null | grep -q 'install ok installed'; then
  need_ca=0
fi
if [ "$need_ca" -eq 1 ]; then
  while IFS= read -r f; do
    [ -f "$f" ] || continue
    sed -i \
      -e '/^[[:space:]]*#/b' \
      -e 's|^\([[:space:]]*deb\(-src\)\{0,1\}[[:space:]].*security\.debian\.org.*\)|# lux-hold \1|' \
      -e 's|^\([[:space:]]*URIs:[[:space:]].*security\.debian\.org.*\)|# lux-hold \1|' \
      "$f"
  done < "$files"
  apt-get update
  DEBIAN_FRONTEND=noninteractive apt-get install -y \
    -o Dpkg::Options::=--force-confdef \
    -o Dpkg::Options::=--force-confold \
    -o DPkg::Lock::Timeout=60 \
    ca-certificates
fi
restore_hold
while IFS= read -r f; do
  [ -f "$f" ] || continue
  sed -i \
    -e 's|http://security.debian.org/debian-security|https://archive.debian.org/debian-security|g' \
    -e 's|https://security.debian.org/debian-security|https://archive.debian.org/debian-security|g' \
    -e 's|http://deb.debian.org/debian-security|https://archive.debian.org/debian-security|g' \
    -e 's|https://deb.debian.org/debian-security|https://archive.debian.org/debian-security|g' \
    -e 's|http://security.debian.org/ |https://archive.debian.org/debian-security |g' \
    -e 's|http://security.debian.org |https://archive.debian.org/debian-security |g' \
    -e 's|bullseye/updates|bullseye-security|g' \
    "$f"
done < "$files"
apt-get update
LUX_DEBIAN11_EOF
}

patch_debian11_security_archive() {
  local playbook indent line dbus_re
  if [[ -n "${LUX_DEBIAN11_APT_PLAYBOOK:-}" ]]; then
    playbook=$LUX_DEBIAN11_APT_PLAYBOOK
    is_abs_path "$playbook" || die "bad playbook path"
    [[ "$playbook" == /tmp/* ]] || die "bad playbook path"
    [[ "$(basename -- "$playbook")" == "configure-ip-and-hostname-linux.yml" ]] || die "bad playbook path"
  else
    playbook=/opt/ludus/ansible/range-management/tasks/proxmox/configure-ip-and-hostname-linux.yml
    if [[ -e "$playbook" || -L "$playbook" ]]; then
      realpath_under "$playbook" /opt/ludus/ansible >/dev/null
    fi
  fi
  if [[ ! -f "$playbook" ]]; then
    printf 'status=skipped\nreason=missing\n'
    return 0
  fi
  assert_not_symlink "$playbook"
  dbus_re='^[[:space:]]*- name:[[:space:]]*"?Install dbus for systemd hostname changes"?[[:space:]]*$'
  local stripped task out
  stripped=$(mktemp)
  task=$(mktemp)
  out=$(mktemp)
  # shellcheck disable=SC2064
  trap "rm -f $(printf '%q' "$stripped") $(printf '%q' "$task") $(printf '%q' "$out")" RETURN
  awk '
    /^[[:space:]]*# BEGIN LUX-DEBIAN11-SECURITY-ARCHIVE$/ { skip=1; next }
    /^[[:space:]]*# END LUX-DEBIAN11-SECURITY-ARCHIVE$/ { skip=0; next }
    skip { next }
    { print }
  ' "$playbook" > "$stripped"
  line=$(grep -E "$dbus_re" "$stripped" | head -n 1 || true)
  if [[ -z "$line" ]]; then
    printf 'status=skipped\nreason=task\n'
    return 0
  fi
  indent=${line%%-*}
  {
    printf '%s# BEGIN LUX-DEBIAN11-SECURITY-ARCHIVE\n' "$indent"
    printf '%s- name: Point Debian 11 security apt at the HTTPS archive\n' "$indent"
    printf '%s  raw: |\n' "$indent"
    debian11_archive_guest_script | sed "s/^/${indent}    /"
    printf '%s  changed_when: false\n' "$indent"
    printf '%s# END LUX-DEBIAN11-SECURITY-ARCHIVE\n' "$indent"
  } > "$task"
  if ! awk -v taskfile="$task" -v re="$dbus_re" '
    !inserted && $0 ~ re {
      while ((getline line < taskfile) > 0) print line
      close(taskfile)
      inserted=1
    }
    { print }
    END { if (!inserted) exit 2 }
  ' "$stripped" > "$out"; then
    printf 'status=skipped\nreason=task\n'
    return 0
  fi
  if cmp -s "$out" "$playbook"; then
    printf 'status=ok\nchanged=no\n'
    return 0
  fi
  cat "$out" > "$playbook"
  printf 'status=ok\nchanged=yes\n'
}

# Ludus starts `reboot` in the background, then waits only for port 22 to accept
# connections. The static address is already up, so that wait returns while
# sshd is still the pre-reboot process. The next task then fails creating
# ~/.ansible/tmp. Wait for the port to close first. LUX_LINUX_REBOOT_PLAYBOOK
# is for tests; sudo env_reset drops it.
patch_linux_reboot_wait() {
  local playbook indent line wait_re
  if [[ -n "${LUX_LINUX_REBOOT_PLAYBOOK:-}" ]]; then
    playbook=$LUX_LINUX_REBOOT_PLAYBOOK
    is_abs_path "$playbook" || die "bad playbook path"
    [[ "$playbook" == /tmp/* ]] || die "bad playbook path"
    [[ "$(basename -- "$playbook")" == "configure-ip-and-hostname-linux.yml" ]] || die "bad playbook path"
  else
    playbook=/opt/ludus/ansible/range-management/tasks/proxmox/configure-ip-and-hostname-linux.yml
    if [[ -e "$playbook" || -L "$playbook" ]]; then
      realpath_under "$playbook" /opt/ludus/ansible >/dev/null
    fi
  fi
  if [[ ! -f "$playbook" ]]; then
    printf 'status=skipped\nreason=missing\n'
    return 0
  fi
  assert_not_symlink "$playbook"
  # Dots stand in for the apostrophe and parentheses. Awk treats \( as a plain
  # parenthesis and then fails to match the task line.
  wait_re='^[[:space:]]*- name:.*Wait for the host.s control interface .SSH. to come up[[:space:]]*$'
  local stripped task out
  stripped=$(mktemp)
  task=$(mktemp)
  out=$(mktemp)
  # shellcheck disable=SC2064
  trap "rm -f $(printf '%q' "$stripped") $(printf '%q' "$task") $(printf '%q' "$out")" RETURN
  awk '
    /^[[:space:]]*# BEGIN LUX-LINUX-REBOOT-WAIT$/ { skip=1; next }
    /^[[:space:]]*# END LUX-LINUX-REBOOT-WAIT$/ { skip=0; next }
    skip { next }
    { print }
  ' "$playbook" > "$stripped"
  line=$(grep -E "$wait_re" "$stripped" | head -n 1 || true)
  if [[ -z "$line" ]]; then
    printf 'status=skipped\nreason=task\n'
    return 0
  fi
  indent=${line%%-*}
  {
    printf '%s# BEGIN LUX-LINUX-REBOOT-WAIT\n' "$indent"
    printf '%s- name: Wait for SSH to drop before treating the reboot as finished\n' "$indent"
    printf '%s  ansible.builtin.wait_for:\n' "$indent"
    printf '%s    host: "{{ static_ip }}"\n' "$indent"
    printf '%s    port: 22\n' "$indent"
    printf '%s    delay: 1\n' "$indent"
    printf '%s    state: stopped\n' "$indent"
    printf '%s    timeout: 180\n' "$indent"
    printf '%s  delegate_to: localhost\n' "$indent"
    printf '%s  become: false\n' "$indent"
    printf '%s  when: reboot is changed\n' "$indent"
    printf '%s# END LUX-LINUX-REBOOT-WAIT\n' "$indent"
  } > "$task"
  if ! awk -v taskfile="$task" -v re="$wait_re" '
    !inserted && $0 ~ re {
      while ((getline line < taskfile) > 0) print line
      close(taskfile)
      inserted=1
    }
    { print }
    END { if (!inserted) exit 2 }
  ' "$stripped" > "$out"; then
    printf 'status=skipped\nreason=task\n'
    return 0
  fi
  if cmp -s "$out" "$playbook"; then
    printf 'status=ok\nchanged=no\n'
    return 0
  fi
  cat "$out" > "$playbook"
  printf 'status=ok\nchanged=yes\n'
}

# After a new forest is promoted, WinRM accepts connections before Active
# Directory Web Services does. The next task creates OUs and fails with
# "Unable to find a default server with Active Directory Web Services running."
# Poll Get-ADDomain, the same lookup that task uses. LUX_ADWS_PLAYBOOK is for
# tests; sudo env_reset drops it.
patch_adws_wait() {
  local playbook indent line wait_re
  if [[ -n "${LUX_ADWS_PLAYBOOK:-}" ]]; then
    playbook=$LUX_ADWS_PLAYBOOK
    is_abs_path "$playbook" || die "bad playbook path"
    [[ "$playbook" == /tmp/* ]] || die "bad playbook path"
    [[ "$(basename -- "$playbook")" == "configure-dc.yml" ]] || die "bad playbook path"
  else
    playbook=/opt/ludus/ansible/range-management/tasks/windows/configure-dc.yml
    if [[ -e "$playbook" || -L "$playbook" ]]; then
      realpath_under "$playbook" /opt/ludus/ansible >/dev/null
    fi
  fi
  if [[ ! -f "$playbook" ]]; then
    printf 'status=skipped\nreason=missing\n'
    return 0
  fi
  assert_not_symlink "$playbook"
  wait_re='^[[:space:]]*- name:[[:space:]]*"?Configure default OUs"?[[:space:]]*$'
  local stripped task out
  stripped=$(mktemp)
  task=$(mktemp)
  out=$(mktemp)
  # shellcheck disable=SC2064
  trap "rm -f $(printf '%q' "$stripped") $(printf '%q' "$task") $(printf '%q' "$out")" RETURN
  awk '
    /^[[:space:]]*# BEGIN LUX-ADWS-WAIT$/ { skip=1; next }
    /^[[:space:]]*# END LUX-ADWS-WAIT$/ { skip=0; next }
    skip { next }
    { print }
  ' "$playbook" > "$stripped"
  line=$(grep -E "$wait_re" "$stripped" | head -n 1 || true)
  if [[ -z "$line" ]]; then
    printf 'status=skipped\nreason=task\n'
    return 0
  fi
  indent=${line%%-*}
  {
    printf '%s# BEGIN LUX-ADWS-WAIT\n' "$indent"
    printf '%s- name: Wait until Active Directory Web Services answers\n' "$indent"
    printf '%s  ansible.windows.win_shell: |\n' "$indent"
    printf '%s    $svc = Get-Service -Name ADWS -ErrorAction SilentlyContinue\n' "$indent"
    printf '%s    if ($null -ne $svc -and $svc.Status -ne '"'"'Running'"'"') { Start-Service -Name ADWS }\n' "$indent"
    printf '%s    Import-Module ActiveDirectory\n' "$indent"
    printf '%s    Get-ADDomain -ErrorAction Stop | Out-Null\n' "$indent"
    printf '%s  register: lux_adws_ready\n' "$indent"
    printf '%s  changed_when: false\n' "$indent"
    printf '%s  retries: 40\n' "$indent"
    printf '%s  delay: 15\n' "$indent"
    printf '%s  until: lux_adws_ready.rc == 0\n' "$indent"
    printf '%s# END LUX-ADWS-WAIT\n' "$indent"
  } > "$task"
  if ! awk -v taskfile="$task" -v re="$wait_re" '
    !inserted && $0 ~ re {
      while ((getline line < taskfile) > 0) print line
      close(taskfile)
      inserted=1
    }
    { print }
    END { if (!inserted) exit 2 }
  ' "$stripped" > "$out"; then
    printf 'status=skipped\nreason=task\n'
    return 0
  fi
  if cmp -s "$out" "$playbook"; then
    printf 'status=ok\nchanged=no\n'
    return 0
  fi
  cat "$out" > "$playbook"
  printf 'status=ok\nchanged=yes\n'
}

# Set-DnsServerCache runs in win_shell. That shell does not autoload DnsServer,
# so the cmdlet is missing even after Add-DnsServerForwarder succeeded in
# win_powershell. Run it the same way and import the module first.
patch_dns_cache() {
  local playbook
  if [[ -n "${LUX_DNS_CACHE_PLAYBOOK:-}" ]]; then
    playbook=$LUX_DNS_CACHE_PLAYBOOK
    is_abs_path "$playbook" || die "bad playbook path"
    [[ "$playbook" == /tmp/* ]] || die "bad playbook path"
    [[ "$(basename -- "$playbook")" == "configure-dc.yml" ]] || die "bad playbook path"
  else
    playbook=/opt/ludus/ansible/range-management/tasks/windows/configure-dc.yml
    if [[ -e "$playbook" || -L "$playbook" ]]; then
      realpath_under "$playbook" /opt/ludus/ansible >/dev/null
    fi
  fi
  if [[ ! -f "$playbook" ]]; then
    printf 'status=skipped\nreason=missing\n'
    return 0
  fi
  assert_not_symlink "$playbook"
  python3 - "$playbook" <<'LUX_DNS_PY'
import pathlib, sys
path = pathlib.Path(sys.argv[1])
text = path.read_text()
old = (
    "- name: Set the DNS Cache time to 2 seconds (helps DNS blocks at the router be more effective)\n"
    "  ansible.windows.win_shell: |\n"
    "    Set-DnsServerCache -MaxTTL 00:00:02\n"
)
new = (
    "- name: Set the DNS Cache time to 2 seconds (helps DNS blocks at the router be more effective)\n"
    "  ansible.windows.win_powershell:\n"
    "    script: |\n"
    "      Import-Module DnsServer\n"
    "      Set-DnsServerCache -MaxTTL 00:00:02\n"
)
if new in text:
    print("status=ok")
    print("changed=no")
    raise SystemExit(0)
if old not in text:
    print("status=skipped")
    print("reason=task")
    raise SystemExit(0)
path.write_text(text.replace(old, new, 1))
print("status=ok")
print("changed=yes")
LUX_DNS_PY
}

# Domain promotion with install_dns is skipped once the domain exists. A DC
# that was promoted without the DNS Server role never answers on port 53, and
# members fail to join with "the specified domain could not be contacted."
# Install the role and create the domain zone before the forwarder task.
patch_dns_server() {
  local playbook indent line wait_re
  if [[ -n "${LUX_DNS_SERVER_PLAYBOOK:-}" ]]; then
    playbook=$LUX_DNS_SERVER_PLAYBOOK
    is_abs_path "$playbook" || die "bad playbook path"
    [[ "$playbook" == /tmp/* ]] || die "bad playbook path"
    [[ "$(basename -- "$playbook")" == "configure-dc.yml" ]] || die "bad playbook path"
  else
    playbook=/opt/ludus/ansible/range-management/tasks/windows/configure-dc.yml
    if [[ -e "$playbook" || -L "$playbook" ]]; then
      realpath_under "$playbook" /opt/ludus/ansible >/dev/null
    fi
  fi
  if [[ ! -f "$playbook" ]]; then
    printf 'status=skipped\nreason=missing\n'
    return 0
  fi
  assert_not_symlink "$playbook"
  wait_re='^[[:space:]]*- name:[[:space:]]*"?Configure DNS forwarding"?[[:space:]]*$'
  local stripped task out
  stripped=$(mktemp)
  task=$(mktemp)
  out=$(mktemp)
  # shellcheck disable=SC2064
  trap "rm -f $(printf '%q' "$stripped") $(printf '%q' "$task") $(printf '%q' "$out")" RETURN
  awk '
    /^[[:space:]]*# BEGIN LUX-DNS-SERVER$/ { skip=1; next }
    /^[[:space:]]*# END LUX-DNS-SERVER$/ { skip=0; next }
    skip { next }
    { print }
  ' "$playbook" > "$stripped"
  line=$(grep -E "$wait_re" "$stripped" | head -n 1 || true)
  if [[ -z "$line" ]]; then
    printf 'status=skipped\nreason=task\n'
    return 0
  fi
  indent=${line%%-*}
  {
    printf '%s# BEGIN LUX-DNS-SERVER\n' "$indent"
    printf '%s- name: Install the DNS Server role\n' "$indent"
    printf '%s  ansible.windows.win_feature:\n' "$indent"
    printf '%s    name: DNS\n' "$indent"
    printf '%s    include_management_tools: true\n' "$indent"
    printf '%s    state: present\n' "$indent"
    printf '%s  register: lux_dns_role\n' "$indent"
    printf '%s- name: Reboot after installing the DNS Server role\n' "$indent"
    printf '%s  ansible.windows.win_reboot:\n' "$indent"
    printf '%s    reboot_timeout: 600\n' "$indent"
    printf '%s  when: lux_dns_role.reboot_required | default(false)\n' "$indent"
    printf '%s- name: Serve the domain zone\n' "$indent"
    printf '%s  ansible.windows.win_powershell:\n' "$indent"
    printf '%s    script: |\n' "$indent"
    printf '%s      Import-Module DnsServer\n' "$indent"
    printf '%s      $zone = "{{ netbios_name }}.{{ fqdn_tail }}"\n' "$indent"
    printf '%s      $changed = $false\n' "$indent"
    printf '%s      if (-not (Get-DnsServerZone -Name $zone -ErrorAction SilentlyContinue)) {\n' "$indent"
    printf '%s        Add-DnsServerPrimaryZone -Name $zone -ReplicationScope Domain -DynamicUpdate Secure\n' "$indent"
    printf '%s        $changed = $true\n' "$indent"
    printf '%s      }\n' "$indent"
    printf '%s      $msdcs = "_msdcs.$zone"\n' "$indent"
    printf '%s      if (-not (Get-DnsServerZone -Name $msdcs -ErrorAction SilentlyContinue)) {\n' "$indent"
    printf '%s        Add-DnsServerPrimaryZone -Name $msdcs -ReplicationScope Forest -DynamicUpdate Secure\n' "$indent"
    printf '%s        $changed = $true\n' "$indent"
    printf '%s      }\n' "$indent"
    printf '%s      if ($changed) {\n' "$indent"
    printf '%s        Restart-Service DNS\n' "$indent"
    printf '%s        Restart-Service Netlogon\n' "$indent"
    printf '%s        ipconfig /registerdns | Out-Null\n' "$indent"
    printf '%s      }\n' "$indent"
    printf '%s      $Ansible.Changed = $changed\n' "$indent"
    printf '%s# END LUX-DNS-SERVER\n' "$indent"
  } > "$task"
  if ! awk -v taskfile="$task" -v re="$wait_re" '
    !inserted && $0 ~ re {
      while ((getline line < taskfile) > 0) print line
      close(taskfile)
      inserted=1
    }
    { print }
    END { if (!inserted) exit 2 }
  ' "$stripped" > "$out"; then
    printf 'status=skipped\nreason=task\n'
    return 0
  fi
  if cmp -s "$out" "$playbook"; then
    printf 'status=ok\nchanged=no\n'
    return 0
  fi
  cat "$out" > "$playbook"
  printf 'status=ok\nchanged=yes\n'
}

# The Windows 8+ static-IP task starts async work and gives the named pipe 5
# seconds. The error text says WIN_ASYNC_STARTUP_TIMEOUT and the hostvar
# win_async_startup_timeout; Ansible reads ansible_win_async_startup_timeout
# (env ANSIBLE_WIN_ASYNC_STARTUP_TIMEOUT) into async_startup_timeout.
# Several Windows VMs at once lose that race, the task is ignored, and the
# netsh fallback runs only for legacy Windows, so the guest stays on DHCP.
# Give that task 120 seconds, and run the existing fallback when it failed.
# Other Windows async tasks, including Start Sysprep, take the same wait from
# the systemd drop-in `win-async-timeout` writes. This task var stays so the
# static-IP task still has 120 seconds if that service has not restarted yet.
# LUX_WINDOWS_STATIC_IP_PLAYBOOK is for tests; sudo env_reset drops it.
patch_windows_static_ip() {
  local playbook
  if [[ -n "${LUX_WINDOWS_STATIC_IP_PLAYBOOK:-}" ]]; then
    playbook=$LUX_WINDOWS_STATIC_IP_PLAYBOOK
    is_abs_path "$playbook" || die "bad playbook path"
    [[ "$playbook" == /tmp/* ]] || die "bad playbook path"
    [[ "$(basename -- "$playbook")" == "configure-ip-and-hostname-windows.yml" ]] || die "bad playbook path"
  else
    playbook=/opt/ludus/ansible/range-management/tasks/proxmox/configure-ip-and-hostname-windows.yml
    if [[ -e "$playbook" || -L "$playbook" ]]; then
      realpath_under "$playbook" /opt/ludus/ansible >/dev/null
    fi
  fi
  if [[ ! -f "$playbook" ]]; then
    printf 'status=skipped\nreason=missing\n'
    return 0
  fi
  assert_not_symlink "$playbook"
  local stripped out
  stripped=$(mktemp)
  out=$(mktemp)
  # shellcheck disable=SC2064
  trap "rm -f $(printf '%q' "$stripped") $(printf '%q' "$out")" RETURN
  awk '
    /^[[:space:]]*# BEGIN LUX-WIN-STATIC-IP$/ { skip=1; next }
    /^[[:space:]]*# END LUX-WIN-STATIC-IP$/ { skip=0; next }
    skip { next }
    { print }
  ' "$playbook" > "$stripped"
  if ! awk '
    function task_indent(s,    n) {
      if (match(s, /^[[:space:]]*/)) n = RLENGTH
      else n = 0
      return n
    }
    function is_task(s) {
      return s ~ /^[[:space:]]*- name:/
    }
    function next_task(start, limit,    i) {
      for (i = start; i <= n; i++) {
        if (is_task(line[i]) && task_indent(line[i]) <= limit) return i
      }
      return n + 1
    }
    {
      line[++n] = $0
    }
    END {
      modern = "Modern Method - Set up static IP address"
      fallback = "Is fallback needed?"
      modern_at = 0
      fallback_at = 0
      for (i = 1; i <= n; i++) {
        if (!is_task(line[i])) continue
        if (index(line[i], modern)) modern_at = i
        if (index(line[i], fallback)) fallback_at = i
      }
      if (!modern_at) exit 2
      mind = task_indent(line[modern_at])
      modern_end = next_task(modern_at + 1, mind) - 1
      reg = ""
      for (i = modern_at + 1; i <= modern_end; i++) {
        if (line[i] ~ /^[[:space:]]*register:[[:space:]]*[A-Za-z_][A-Za-z0-9_]*/) {
          reg = line[i]
          sub(/^[[:space:]]*register:[[:space:]]*/, "", reg)
          sub(/[^A-Za-z0-9_].*$/, "", reg)
          break
        }
      }
      fallback_end = 0
      if (fallback_at) fallback_end = next_task(fallback_at + 1, task_indent(line[fallback_at])) - 1
      when_list = 0
      when_expr = ""
      when_pad = ""
      for (i = 1; i <= n; i++) {
        if (i == modern_at) {
          print line[i]
          pad = substr(line[i], 1, mind)
          key = pad "  "
          deep = key "  "
          print key "# BEGIN LUX-WIN-STATIC-IP"
          print key "vars:"
          print deep "ansible_win_async_startup_timeout: 120"
          print key "# END LUX-WIN-STATIC-IP"
          continue
        }
        if (when_list) {
          if (task_indent(line[i]) > length(when_pad) && line[i] ~ /^[[:space:]]*-[[:space:]]/) {
            item = line[i]
            sub(/^[[:space:]]*-[[:space:]]*/, "", item)
            if (when_expr == "") when_expr = item
            else when_expr = when_expr " and " item
            continue
          }
          if (when_expr ~ /is failed/) print when_pad "when:"
          else print when_pad "when: (" when_expr ") or " reg " is failed"
          when_list = 0
        }
        if (reg != "" && fallback_at && i > fallback_at && i <= fallback_end && line[i] ~ /^[[:space:]]*when:/) {
          if (line[i] ~ /^[[:space:]]*when:[[:space:]]*$/) {
            when_list = 1
            when_expr = ""
            when_pad = substr(line[i], 1, task_indent(line[i]))
            continue
          }
          expr = line[i]
          sub(/^[[:space:]]*when:[[:space:]]*/, "", expr)
          if (expr ~ /is failed/ || expr ~ /^[|>]/) {
            print line[i]
          } else {
            print substr(line[i], 1, task_indent(line[i])) "when: (" expr ") or " reg " is failed"
          }
          continue
        }
        print line[i]
      }
      if (when_list) {
        if (when_expr ~ /is failed/) print when_pad "when:"
        else print when_pad "when: (" when_expr ") or " reg " is failed"
      }
    }
  ' "$stripped" > "$out"; then
    printf 'status=skipped\nreason=task\n'
    return 0
  fi
  if cmp -s "$out" "$playbook"; then
    printf 'status=ok\nchanged=no\n'
    return 0
  fi
  cat "$out" > "$playbook"
  printf 'status=ok\nchanged=yes\n'
}

# Win11 23H2 generalize fails while removing Microsoft.NET.Native.Framework.2.2
# (0x8007045b, shutdown already in progress). Ludus retries only the
# "installed for a user, but not provisioned" message, so this package survives
# and the success tag is never written. Remove that one package when it is
# present, then reboot that VM before Start Sysprep. A VM without it does not
# reboot. LUX_WINDOWS_SYSPREP_PLAYBOOK is for tests; sudo env_reset drops it.
patch_windows_sysprep_netnative() {
  local playbook
  if [[ -n "${LUX_WINDOWS_SYSPREP_PLAYBOOK:-}" ]]; then
    playbook=$LUX_WINDOWS_SYSPREP_PLAYBOOK
    is_abs_path "$playbook" || die "bad playbook path"
    [[ "$playbook" == /tmp/* ]] || die "bad playbook path"
    [[ "$(basename -- "$playbook")" == "sysprep.yml" ]] || die "bad playbook path"
  else
    playbook=/opt/ludus/ansible/range-management/tasks/windows/sysprep.yml
    if [[ -e "$playbook" || -L "$playbook" ]]; then
      realpath_under "$playbook" /opt/ludus/ansible >/dev/null
    fi
  fi
  if [[ ! -f "$playbook" ]]; then
    printf 'status=skipped\nreason=missing\n'
    return 0
  fi
  assert_not_symlink "$playbook"
  local stripped task out indent line start_re
  start_re='^[[:space:]]*- name: Start Sysprep[[:space:]]*$'
  stripped=$(mktemp)
  task=$(mktemp)
  out=$(mktemp)
  # shellcheck disable=SC2064
  trap "rm -f $(printf '%q' "$stripped") $(printf '%q' "$task") $(printf '%q' "$out")" RETURN
  awk '
    /^[[:space:]]*# BEGIN LUX-SYSPREP-NETNATIVE$/ { skip=1; next }
    /^[[:space:]]*# END LUX-SYSPREP-NETNATIVE$/ { skip=0; next }
    skip { next }
    { print }
  ' "$playbook" > "$stripped"
  line=$(grep -E "$start_re" "$stripped" | head -n 1 || true)
  if [[ -z "$line" ]]; then
    printf 'status=skipped\nreason=task\n'
    return 0
  fi
  indent=${line%%-*}
  {
    printf '%s# BEGIN LUX-SYSPREP-NETNATIVE\n' "$indent"
    printf '%s- name: Remove Microsoft.NET.Native.Framework.2.2 before Sysprep\n' "$indent"
    printf '%s  ansible.windows.win_powershell:\n' "$indent"
    printf '%s    script: |\n' "$indent"
    printf '%s      $ErrorActionPreference = '"'"'Continue'"'"'\n' "$indent"
    printf '%s      $name = '"'"'Microsoft.NET.Native.Framework.2.2'"'"'\n' "$indent"
    printf '%s      $installed = @()\n' "$indent"
    printf '%s      $provisioned = @()\n' "$indent"
    printf '%s      try { $installed = @(Get-AppxPackage -AllUsers -Name $name -ErrorAction SilentlyContinue) } catch {}\n' "$indent"
    printf '%s      try { $provisioned = @(Get-AppxProvisionedPackage -Online -ErrorAction SilentlyContinue | Where-Object { $_.DisplayName -eq $name }) } catch {}\n' "$indent"
    printf '%s      foreach ($package in $installed) {\n' "$indent"
    printf '%s        try { Remove-AppxPackage -Package $package.PackageFullName -AllUsers -ErrorAction SilentlyContinue | Out-Null } catch {}\n' "$indent"
    printf '%s      }\n' "$indent"
    printf '%s      foreach ($package in $provisioned) {\n' "$indent"
    printf '%s        try { Remove-AppxProvisionedPackage -Online -PackageName $package.PackageName -ErrorAction SilentlyContinue | Out-Null } catch {}\n' "$indent"
    printf '%s      }\n' "$indent"
    printf '%s      $present = (($installed.Count + $provisioned.Count) -gt 0)\n' "$indent"
    printf '%s      $Ansible.Changed = [bool]$present\n' "$indent"
    printf '%s      $Ansible.Result = @{ present = [bool]$present }\n' "$indent"
    printf '%s  register: lux_sysprep_netnative\n' "$indent"
    printf '%s  ignore_errors: true\n' "$indent"
    printf '%s- name: Reboot after removing Microsoft.NET.Native.Framework.2.2\n' "$indent"
    printf '%s  ansible.windows.win_reboot:\n' "$indent"
    printf '%s  when: (lux_sysprep_netnative.result.present | default(false) | bool) or (lux_sysprep_netnative.changed | default(false) | bool)\n' "$indent"
    printf '%s# END LUX-SYSPREP-NETNATIVE\n' "$indent"
  } > "$task"
  if ! awk -v taskfile="$task" -v re="$start_re" '
    !inserted && $0 ~ re {
      while ((getline line < taskfile) > 0) print line
      close(taskfile)
      inserted=1
    }
    { print }
    END { if (!inserted) exit 2 }
  ' "$stripped" > "$out"; then
    printf 'status=skipped\nreason=task\n'
    return 0
  fi
  if cmp -s "$out" "$playbook"; then
    printf 'status=ok\nchanged=no\n'
    return 0
  fi
  cat "$out" > "$playbook"
  printf 'status=ok\nchanged=yes\n'
}

# After Sysprep, WinRM can answer once and then reset. Verify Sysprep succeeded
# is a single win_stat with no retry, so that reset marks the VM unreachable.
# Retry while the host is unreachable, then fail if it never comes back.
# register stays whatever the play already uses (stock: sysprep_succeeded).
# LUX_WINDOWS_SYSPREP_PLAYBOOK is for tests; sudo env_reset drops it.
patch_windows_sysprep_verify() {
  local playbook
  if [[ -n "${LUX_WINDOWS_SYSPREP_PLAYBOOK:-}" ]]; then
    playbook=$LUX_WINDOWS_SYSPREP_PLAYBOOK
    is_abs_path "$playbook" || die "bad playbook path"
    [[ "$playbook" == /tmp/* ]] || die "bad playbook path"
    [[ "$(basename -- "$playbook")" == "sysprep.yml" ]] || die "bad playbook path"
  else
    playbook=/opt/ludus/ansible/range-management/tasks/windows/sysprep.yml
    if [[ -e "$playbook" || -L "$playbook" ]]; then
      realpath_under "$playbook" /opt/ludus/ansible >/dev/null
    fi
  fi
  if [[ ! -f "$playbook" ]]; then
    printf 'status=skipped\nreason=missing\n'
    return 0
  fi
  assert_not_symlink "$playbook"
  local stripped out
  stripped=$(mktemp)
  out=$(mktemp)
  # shellcheck disable=SC2064
  trap "rm -f $(printf '%q' "$stripped") $(printf '%q' "$out")" RETURN
  awk '
    /^[[:space:]]*# BEGIN LUX-SYSPREP-VERIFY$/ { skip=1; next }
    /^[[:space:]]*# END LUX-SYSPREP-VERIFY$/ { skip=0; next }
    skip { next }
    { print }
  ' "$playbook" > "$stripped"
  if ! awk '
    function task_indent(s,    n) {
      if (match(s, /^[[:space:]]*/)) n = RLENGTH
      else n = 0
      return n
    }
    function is_task(s) {
      return s ~ /^[[:space:]]*- name:/
    }
    function next_task(start, limit,    i) {
      for (i = start; i <= n; i++) {
        if (is_task(line[i]) && task_indent(line[i]) <= limit) return i
      }
      return n + 1
    }
    { line[++n] = $0 }
    END {
      at = 0
      for (i = 1; i <= n; i++) {
        if (is_task(line[i]) && index(line[i], "Verify Sysprep succeeded")) { at = i; break }
      }
      if (!at) exit 2
      ind = task_indent(line[at])
      end = next_task(at + 1, ind)
      reg = "sysprep_succeeded"
      for (i = at + 1; i < end; i++) {
        if (line[i] ~ /^[[:space:]]*register:[[:space:]]*[A-Za-z_][A-Za-z0-9_]*/) {
          reg = line[i]
          sub(/^[[:space:]]*register:[[:space:]]*/, "", reg)
          sub(/[^A-Za-z0-9_].*$/, "", reg)
          break
        }
      }
      pad = substr(line[at], 1, ind)
      key = pad "  "
      until = "not (" reg ".unreachable | default(false) | bool)"
      for (i = 1; i <= n; i++) {
        if (i == at) {
          print pad "# BEGIN LUX-SYSPREP-VERIFY"
          print pad "- name: Reset WinRM before verifying Sysprep"
          print key "ansible.builtin.meta: reset_connection"
          print pad "# END LUX-SYSPREP-VERIFY"
          print line[i]
          for (j = at + 1; j < end; j++) {
            if (line[j] ~ /^[[:space:]]*ignore_unreachable:/) continue
            if (line[j] ~ /^[[:space:]]*retries:/) continue
            if (line[j] ~ /^[[:space:]]*delay:/) continue
            if (line[j] ~ /^[[:space:]]*until:.*unreachable/) continue
            print line[j]
          }
          print key "ignore_unreachable: true"
          print key "retries: 8"
          print key "delay: 15"
          print key "until: " until
          print pad "# BEGIN LUX-SYSPREP-VERIFY"
          print pad "- name: Fail when Sysprep verification stayed unreachable"
          print key "ansible.builtin.fail:"
          print key "  msg: WinRM reset during Sysprep verification and did not recover."
          print key "when: " reg ".unreachable | default(false) | bool"
          print pad "# END LUX-SYSPREP-VERIFY"
          i = end - 1
          continue
        }
        print line[i]
      }
    }
  ' "$stripped" > "$out"; then
    printf 'status=skipped\nreason=task\n'
    return 0
  fi
  if cmp -s "$out" "$playbook"; then
    printf 'status=ok\nchanged=no\n'
    return 0
  fi
  cat "$out" > "$playbook"
  printf 'status=ok\nchanged=yes\n'
}

# Proxmox allows two VMs with the same name. A later network deploy clones
# another router, then the VLAN task's jq prints every VMID ("144\n211") and
# proxmox_nic rejects it. Skip the clone when one already exists, and keep a
# single VMID in the lookups. LUX_ROUTER_CLONE_ROOT is for tests.
patch_router_single_clone() {
  local root changed=0
  if [[ -n "${LUX_ROUTER_CLONE_ROOT:-}" ]]; then
    root=$LUX_ROUTER_CLONE_ROOT
    is_abs_path "$root" || die "bad playbook path"
    [[ "$root" == /tmp/* ]] || die "bad playbook path"
  else
    root=/opt/ludus/ansible/range-management
  fi
  if [[ ! -d "$root" ]]; then
    printf 'status=skipped\nreason=missing\n'
    return 0
  fi
  local vmid_old vmid_new node_old node_new
  vmid_old='.[] | .[] | select(.name=="{{ router.vm_name | default(default_router_vm_name) }}").vmid'
  vmid_new='[.[] | .[] | select(.name=="{{ router.vm_name | default(default_router_vm_name) }}") | .vmid] | first // empty'
  node_old='.[] | .[] | select(.name=="{{ router.vm_name | default(default_router_vm_name) }}").node'
  node_new='[.[] | .[] | select(.name=="{{ router.vm_name | default(default_router_vm_name) }}") | .node] | first // empty'
  local file body file_changed
  while IFS= read -r file; do
    [[ -f "$file" ]] || continue
    body=$(cat "$file")
    file_changed=0
    if [[ "$body" == *"$vmid_old"* ]]; then
      body=${body//"$vmid_old"/"$vmid_new"}
      file_changed=1
    fi
    if [[ "$body" == *"$node_old"* ]]; then
      body=${body//"$node_old"/"$node_new"}
      file_changed=1
    fi
    if [[ "$file_changed" -eq 1 ]]; then
      printf '%s' "$body" > "$file"
      changed=1
    fi
  done < <(find "$root" -type f -name '*.yml' ! -type l)
  local playbook="$root/tasks/proxmox/deploy-vm.yml"
  if [[ -f "$playbook" ]] && ! grep -q 'BEGIN LUX-ROUTER-CLONE-ONCE' "$playbook"; then
    assert_not_symlink "$playbook"
    local line indent stripped task out
    stripped=$(mktemp)
    task=$(mktemp)
    out=$(mktemp)
    # shellcheck disable=SC2064
    trap "rm -f $(printf '%q' "$stripped") $(printf '%q' "$task") $(printf '%q' "$out")" RETURN
    cp "$playbook" "$stripped"
    line=$(grep -E '^[[:space:]]*- name:[[:space:]]*"?Create a VM from a template"?[[:space:]]*$' "$stripped" | head -n 1 || true)
    if [[ -n "$line" ]]; then
      indent=${line%%-*}
      {
        printf '%s# BEGIN LUX-ROUTER-CLONE-ONCE\n' "$indent"
        printf '%s- name: LUX find an existing VM with this name\n' "$indent"
        printf '%s  ansible.builtin.shell: |\n' "$indent"
        printf '%s    curl -s -k -H "Authorization: PVEAPIToken={{ hostvars['"'"'localhost'"'"']['"'"'proxmox_full_token_id'"'"'] }}={{ hostvars['"'"'localhost'"'"']['"'"'proxmox_token_secret'"'"'] }}" "https://127.0.0.1:8006/api2/json/cluster/resources?type=vm" | jq -r '"'"'[.[] | .[] | select(.name=="{{ vm_name }}") | .vmid] | first // empty'"'"'\n' "$indent"
        printf '%s  register: lux_existing_vmid\n' "$indent"
        printf '%s  changed_when: false\n' "$indent"
        printf '%s  delegate_to: localhost\n' "$indent"
        printf '%s# END LUX-ROUTER-CLONE-ONCE\n' "$indent"
      } > "$task"
      awk -v taskfile="$task" -v taskindent="$indent" '
        BEGIN { inserted=0; armed=0; after=0 }
        !inserted && $0 ~ /^[[:space:]]*- name:[[:space:]]*"?Create a VM from a template"?[[:space:]]*$/ {
          while ((getline line < taskfile) > 0) print line
          close(taskfile)
          inserted=1
          armed=1
        }
        armed && $0 ~ /^[[:space:]]*register:[[:space:]]*clone_vm[[:space:]]*$/ {
          match($0, /^[[:space:]]*/)
          pad=substr($0, 1, RLENGTH)
          print pad "when: lux_existing_vmid.stdout | default(\"\") | trim | length == 0"
          print
          print taskindent "# BEGIN LUX-ROUTER-CLONE-ID"
          print taskindent "- name: LUX keep the existing VM instead of cloning another"
          print taskindent "  ansible.builtin.set_fact:"
          print taskindent "    clone_vm:"
          print taskindent "      changed: false"
          print taskindent "      failed: false"
          print taskindent "      vmid: \"{{ lux_existing_vmid.stdout | trim | int }}\""
          print taskindent "  when: lux_existing_vmid.stdout | default(\"\") | trim | length > 0"
          print taskindent "# END LUX-ROUTER-CLONE-ID"
          armed=0
          after=1
          next
        }
        { print }
        END { if (!inserted || !after) exit 2 }
      ' "$stripped" > "$out" && cat "$out" > "$playbook" && changed=1
    fi
  fi
  if [[ "$changed" -eq 1 ]]; then
    printf 'status=ok\nchanged=yes\n'
  else
    printf 'status=ok\nchanged=no\n'
  fi
}

# OpenSSH on Windows keeps the PATH from when sshd started. win_chocolatey
# installs Chocolatey, then looks up choco.exe in that stale PATH and fails.
# Install first, record the machine PATH, and reboot once so the next SSH
# session can see choco.exe. When no Nexus cache is reachable (choco_test.failed),
# pace Chocolatey bootstrap (throttle: 1, >=15s min interval -> <=4/min vs CCR's
# ~5/min chocolatey.nupkg limit) and package installs (throttle: 2 with 5s loop
# pause on multi-package tasks, throttle: 3 on single-package tasks -> safely
# under CCR's ~20/min package limit while overlapping slow vendor installs), and
# retry HTTP 429 (Too Many Requests) with backoff.
# LUX_CHOCOLATEY_PLAYBOOK and LUX_CHOCOLATEY_EXTRA_PLAYBOOK are for tests only.
patch_chocolatey_openssh() {
  local -a targets=()
  local playbook extra sibling
  if [[ -n "${LUX_CHOCOLATEY_PLAYBOOK:-}" ]]; then
    playbook=$LUX_CHOCOLATEY_PLAYBOOK
    is_abs_path "$playbook" || die "bad playbook path"
    [[ "$playbook" == /tmp/* ]] || die "bad playbook path"
    [[ "$(basename -- "$playbook")" == "add-additional-windows-tools.yml" ]] || die "bad playbook path"
    targets+=("$playbook")
    if [[ -n "${LUX_CHOCOLATEY_EXTRA_PLAYBOOK:-}" ]]; then
      extra=$LUX_CHOCOLATEY_EXTRA_PLAYBOOK
      is_abs_path "$extra" || die "bad playbook path"
      [[ "$extra" == /tmp/* ]] || die "bad playbook path"
      [[ "$(basename -- "$extra")" == "install-extra-choco-packages.yml" ]] || die "bad playbook path"
      targets+=("$extra")
    else
      sibling="$(dirname -- "$playbook")/install-extra-choco-packages.yml"
      if [[ -f "$sibling" || -L "$sibling" ]]; then
        targets+=("$sibling")
      fi
    fi
  elif [[ -n "${LUX_CHOCOLATEY_EXTRA_PLAYBOOK:-}" ]]; then
    extra=$LUX_CHOCOLATEY_EXTRA_PLAYBOOK
    is_abs_path "$extra" || die "bad playbook path"
    [[ "$extra" == /tmp/* ]] || die "bad playbook path"
    [[ "$(basename -- "$extra")" == "install-extra-choco-packages.yml" ]] || die "bad playbook path"
    targets+=("$extra")
  else
    playbook=/opt/ludus/ansible/range-management/tasks/windows/add-additional-windows-tools.yml
    extra=/opt/ludus/ansible/range-management/tasks/windows/install-extra-choco-packages.yml
    if [[ -e "$playbook" || -L "$playbook" ]]; then
      realpath_under "$playbook" /opt/ludus/ansible >/dev/null
    fi
    if [[ -e "$extra" || -L "$extra" ]]; then
      realpath_under "$extra" /opt/ludus/ansible >/dev/null
    fi
    targets+=("$playbook" "$extra")
  fi

  local -a existing=()
  local f
  for f in "${targets[@]}"; do
    if [[ -f "$f" || -L "$f" ]]; then
      assert_not_symlink "$f"
      existing+=("$f")
    fi
  done
  if [[ ${#existing[@]} -eq 0 ]]; then
    printf 'status=skipped\nreason=missing\n'
    return 0
  fi

  python3 - "${existing[@]}" <<'LUX_CHOCO_PATCH_PY'
import pathlib
import re
import sys

BEGIN_RE = re.compile(r'^[ \t]*# BEGIN LUX-CHOCOLATEY-(OPENSSH|CACHE|THROTTLE)[ \t]*$')
END_RE = re.compile(r'^[ \t]*# END LUX-CHOCOLATEY-(OPENSSH|CACHE|THROTTLE)[ \t]*$')
BOOTSTRAP_RE = re.compile(r'^([ \t]*)- name:[ \t]*"?Bootstrap chocolatey by hand"?[ \t]*$')
TASK_NAME_RE = re.compile(r'^([ \t]*)- name:[ \t]*"?(.+?)"?[ \t]*$')
SYSINTERNALS_RE = re.compile(r'^[ \t]*- name:[ \t]*"?Install sysinternals')

# (task prefix, register name, cache-less throttle, loop pause seconds)
# CCR rate limits (docs.chocolatey.org): ~5/min for chocolatey.nupkg, ~20/min
# for all other packages per IP (1-hour temporary ban on HTTP 429 / Error 1015).
TARGET_TASKS = (
    ("Install Additional Tools", "lux_choco_additional_tools", 2, 5),
    ("Install Google Chrome", "lux_choco_google_chrome", 3, 0),
    ("Install sysinternals", "lux_choco_sysinternals", 3, 0),
    ("Install custom chocolatey packages", "lux_choco_custom_packages", 2, 5),
)


def strip_lux_blocks(lines):
    out = []
    skip_kind = None
    for line in lines:
        if skip_kind is None:
            m = BEGIN_RE.match(line)
            if m:
                skip_kind = m.group(1)
                continue
            out.append(line)
        else:
            m = END_RE.match(line)
            if m and m.group(1) == skip_kind:
                skip_kind = None
    return out


def bootstrap_block_lines(indent):
    def ps_body(paced):
        lines = [
            "$ErrorActionPreference = 'Stop'",
            "$root = 'C:\\ProgramData\\chocolatey'",
            "$bin = Join-Path $root 'bin'",
            "$choco = Join-Path $bin 'choco.exe'",
            "$onPath = $null -ne (Get-Command choco.exe -ErrorAction SilentlyContinue)",
        ]
        if paced:
            lines.append("$downloadStart = $null")
        lines.extend([
            "if (-not (Test-Path -LiteralPath $choco)) {",
            "  [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12",
            "  Set-ExecutionPolicy Bypass -Scope Process -Force",
            "  $delays = @(30, 60, 120, 240)",
            "  $installed = $false",
            "  for ($attempt = 0; $attempt -le $delays.Length; $attempt++) {",
            "    try {",
        ])
        if paced:
            lines.append("      $downloadStart = Get-Date")
        lines.extend([
            "      Invoke-Expression ((New-Object Net.WebClient).DownloadString('https://community.chocolatey.org/install.ps1'))",
            "      $installed = $true",
            "      break",
            "    } catch {",
            "      $msg = ($_ | Out-String)",
            "      $isRateLimited = ($msg -match '(?i)\\b429\\b|too many requests')",
            "      if (-not $isRateLimited -or $attempt -ge $delays.Length) {",
            "        throw",
            "      }",
            "      Start-Sleep -Seconds $delays[$attempt]",
            "    }",
            "  }",
            "  if (-not $installed) {",
            "    Write-Error 'choco.exe was not installed'",
            "    exit 1",
            "  }",
            "}",
            "if (-not (Test-Path -LiteralPath $choco)) {",
            "  Write-Error 'choco.exe was not installed'",
            "  exit 1",
            "}",
            "$machinePath = [Environment]::GetEnvironmentVariable('Path', 'Machine')",
            "if ($machinePath -notlike ('*' + $bin + '*')) {",
            "  if ([string]::IsNullOrEmpty($machinePath)) {",
            "    $machinePath = $bin",
            "  } else {",
            "    $machinePath = $machinePath + ';' + $bin",
            "  }",
            "  [Environment]::SetEnvironmentVariable('Path', $machinePath, 'Machine')",
            "}",
            "[Environment]::SetEnvironmentVariable('ChocolateyInstall', $root, 'Machine')",
        ])
        if paced:
            lines.extend([
                "if ($null -ne $downloadStart) {",
                "  $rem = [int][Math]::Ceiling(15 - ((Get-Date) - $downloadStart).TotalSeconds)",
                "  if ($rem -gt 0) { Start-Sleep -Seconds $rem }",
                "}",
            ])
        lines.extend([
            "if ($onPath) { exit 0 }",
            "exit 10",
        ])
        return lines

    block = ["# BEGIN LUX-CHOCOLATEY-OPENSSH"]
    block.append("- name: LUX install Chocolatey from cache before the module bootstrap")
    block.append("  win_shell: |")
    for pl in ps_body(paced=False):
        block.append("    " + pl)
    block.append("  when: not (choco_test.failed | default(true) | bool)")
    block.append("  register: lux_choco_bootstrap_cached")
    block.append("  changed_when: lux_choco_bootstrap_cached.rc | default(0) | int == 10")
    block.append("  failed_when: lux_choco_bootstrap_cached.rc | default(0) | int not in [0, 10]")
    block.append("- name: LUX install Chocolatey before the module bootstrap")
    block.append("  win_shell: |")
    for pl in ps_body(paced=True):
        block.append("    " + pl)
    block.append("  when: choco_test.failed | default(true) | bool")
    block.append("  throttle: 1")
    block.append("  register: lux_choco_bootstrap")
    block.append("  changed_when: lux_choco_bootstrap.rc | default(0) | int == 10")
    block.append("  failed_when: lux_choco_bootstrap.rc | default(0) | int not in [0, 10]")
    block.append("- name: LUX reboot so OpenSSH sessions see Chocolatey on PATH")
    block.append("  win_reboot:")
    block.append("    reboot_timeout: 900")
    block.append("  when: (lux_choco_bootstrap_cached.rc | default(0) | int == 10) or (lux_choco_bootstrap.rc | default(0) | int == 10)")
    block.append("# END LUX-CHOCOLATEY-OPENSSH")
    return [indent + ln for ln in block]


def patch_sysinternals_checksum(lines):
    out = []
    hit = False
    for line in lines:
        if SYSINTERNALS_RE.match(line):
            hit = True
        if hit and re.match(r'^[ \t]*ignore_checksums:', line):
            if re.match(r'^[ \t]*ignore_checksums:[ \t]*true[ \t]*$', line):
                hit = False
                out.append(line)
                continue
            pad = re.match(r'^([ \t]*)', line).group(1)
            out.append(pad + "# SysinternalsSuite.zip is not versioned, so the package checksum is the previous zip.")
            out.append(pad + "ignore_checksums: true")
            hit = False
            continue
        out.append(line)
    return out


def line_indent(line):
    return len(line) - len(line.lstrip(" \t"))


def match_target_task(name):
    for prefix, reg, throttle, pause_secs in TARGET_TASKS:
        if name == prefix or (prefix == "Install sysinternals" and name.startswith(prefix)):
            return reg, throttle, pause_secs
    return None, 0, 0


def patch_package_tasks(lines):
    out = []
    n = len(lines)
    i = 0
    while i < n:
        m = TASK_NAME_RE.match(lines[i])
        if not m:
            out.append(lines[i])
            i += 1
            continue
        indent = m.group(1)
        ind = len(indent)
        task_name = m.group(2).strip()
        reg, throttle, pause_secs = match_target_task(task_name)
        allow_pause = pause_secs > 0
        if reg is None:
            out.append(lines[i])
            i += 1
            continue

        # Find end of this task (next list item at indentation <= ind).
        j = i + 1
        while j < n:
            s = lines[j].lstrip(" \t")
            if s.startswith("- ") and line_indent(lines[j]) <= ind:
                break
            j += 1

        # Separate trailing blank/comment lines belonging before the next task.
        body_end = j
        while body_end > i + 1:
            s = lines[body_end - 1].strip()
            if s == "" or s.startswith("#"):
                body_end -= 1
            else:
                break

        task_lines = lines[i:body_end]
        trailing = lines[body_end:j]
        key_pad = indent + "  "

        has_when = any(
            re.match(r'^' + re.escape(key_pad) + r'when:', ln)
            for ln in task_lines[1:]
        )

        # Emit cached fast-path task.
        out.extend(task_lines)
        if not has_when:
            out.append(key_pad + "# BEGIN LUX-CHOCOLATEY-THROTTLE")
            out.append(key_pad + "when: not (choco_test.failed | default(true) | bool)")
            out.append(key_pad + "# END LUX-CHOCOLATEY-THROTTLE")

        # Build throttled / paced / 429-retried twin task for cache-less hosts.
        twin = [indent + "# BEGIN LUX-CHOCOLATEY-THROTTLE"]
        twin.append(f'{indent}- name: {task_name} (throttled without cache)')

        extracted_items = []
        has_loop = False
        has_loop_control = False
        k = 1
        while k < len(task_lines):
            ln = task_lines[k]
            if re.match(r'^' + re.escape(key_pad) + r'when:', ln):
                k += 1
                continue
            wm = re.match(r'^(' + re.escape(key_pad) + r')with_items:(.*)$', ln)
            if wm:
                twin.append(wm.group(1) + "loop:" + wm.group(2))
                has_loop = True
                k += 1
                continue
            if re.match(r'^' + re.escape(key_pad) + r'loop:', ln):
                has_loop = True
                twin.append(ln)
                k += 1
                continue
            if re.match(r'^' + re.escape(key_pad) + r'loop_control:', ln):
                has_loop_control = True
                twin.append(ln)
                k += 1
                continue

            # Detect multi-item `name:` list inside win_chocolatey so we can loop with pacing.
            nm = re.match(r'^([ \t]+)name:[ \t]*(#.*)?$', ln)
            if nm and allow_pause and not extracted_items:
                name_pad = nm.group(1)
                name_ind = len(name_pad)
                scan = k + 1
                items = []
                while scan < len(task_lines):
                    cur = task_lines[scan]
                    stripped = cur.strip()
                    if stripped == "" or stripped.startswith("#"):
                        scan += 1
                        continue
                    cur_ind = line_indent(cur)
                    if cur_ind > name_ind or (cur_ind == name_ind and stripped.startswith("- ")):
                        im = re.match(r'^[ \t]*-[ \t]+(.+?)[ \t]*$', cur)
                        if im:
                            items.append(im.group(1))
                        scan += 1
                        continue
                    break
                if len(items) >= 2:
                    extracted_items = items
                    twin.append(name_pad + 'name: "{{ item }}"')
                    k = scan
                    continue

            twin.append(ln)
            k += 1

        if extracted_items:
            twin.append(key_pad + "loop:")
            for item in extracted_items:
                twin.append(key_pad + "  - " + item)
            has_loop = True

        if has_loop and allow_pause and not has_loop_control:
            twin.append(key_pad + "loop_control:")
            twin.append(key_pad + f"  pause: {pause_secs}")

        expr = (
            f"((({reg}.stdout | default('')) ~ ' ' ~ "
            f"({reg}.stderr | default('')) ~ ' ' ~ "
            f"({reg}.msg | default(''))) | lower)"
        )
        twin.extend([
            key_pad + f"throttle: {throttle}",
            key_pad + "when: choco_test.failed | default(true) | bool",
            key_pad + f"register: {reg}",
            key_pad + "retries: 6",
            key_pad + "delay: 90",
            key_pad + "until: >-",
            key_pad + f"  not ({reg}.failed | default(false) | bool)",
            key_pad + "  or (",
            key_pad + f"    '429' not in {expr}",
            key_pad + f"    and 'too many requests' not in {expr}",
            key_pad + "  )",
            indent + "# END LUX-CHOCOLATEY-THROTTLE",
        ])

        out.extend(twin)
        out.extend(trailing)
        i = j
    return out


def patch_file(path):
    orig = path.read_text()
    has_trailing_nl = orig.endswith("\n")
    lines = orig.splitlines()
    stripped = strip_lux_blocks(lines)

    boot_idx = None
    boot_indent = ""
    for idx, line in enumerate(stripped):
        m = BOOTSTRAP_RE.match(line)
        if m:
            boot_idx = idx
            boot_indent = m.group(1)
            break
    if boot_idx is None:
        return "skipped", False

    inserted = stripped[:boot_idx] + bootstrap_block_lines(boot_indent) + stripped[boot_idx:]
    with_sys = patch_sysinternals_checksum(inserted)
    final_lines = patch_package_tasks(with_sys)
    new_text = "\n".join(final_lines) + ("\n" if has_trailing_nl or final_lines else "")
    if new_text == orig:
        return "ok", False
    path.write_text(new_text)
    return "ok", True


any_ok = False
any_changed = False
for arg in sys.argv[1:]:
    status, changed = patch_file(pathlib.Path(arg))
    if status == "ok":
        any_ok = True
        if changed:
            any_changed = True

if not any_ok:
    print("status=skipped")
    print("reason=task")
else:
    print("status=ok")
    print("changed=" + ("yes" if any_changed else "no"))
LUX_CHOCO_PATCH_PY
}

ludus_service_unit() {
  local u
  for u in ludus ludus-server; do
    if systemctl cat "$u" >/dev/null 2>&1; then
      printf '%s' "$u"
      return 0
    fi
  done
  return 1
}

# Writes or removes one systemd drop-in and restarts Ludus only when no range
# deploy is running. A deploy in flight keeps the old process environment.
sync_ludus_drop_in() {
  local unit="$1" dir="$2" name="$3" mode="$4" body="$5"
  local drop="$dir/$name"
  local pending="$dir/${name}.pending"
  local changed=no
  if [[ "$mode" == "off" ]]; then
    if [[ -f "$drop" ]]; then rm -f "$drop"; changed=yes; fi
  else
    mkdir -p "$dir"
    local desired
    desired=$(mktemp)
    printf '%s' "$body" >"$desired"
    if [[ ! -f "$drop" ]] || ! cmp -s "$desired" "$drop"; then
      cat "$desired" >"$drop"
      chmod 644 "$drop"
      changed=yes
    fi
    rm -f "$desired"
  fi
  systemctl daemon-reload 2>/dev/null || true
  printf 'unit=%s\n' "$unit"
  printf 'drop_in=%s\n' "$drop"
  printf 'changed=%s\n' "$changed"
  if pgrep -f 'ansible-playbook.*/ranges/' >/dev/null 2>&1; then
    if [[ "$changed" == yes ]]; then : >"$pending"; fi
    printf 'restart=deferred\n'
  elif [[ "$changed" == yes || -f "$pending" ]]; then
    if systemctl try-restart "$unit" >/dev/null 2>&1; then
      rm -f "$pending"
      printf 'restart=done\n'
    else
      : >"$pending"
      printf 'restart=failed\n'
    fi
  else
    printf 'restart=unchanged\n'
  fi
}

# Additional-tools installs read ignore_chocolatey_checksums. Write it where
# Ansible loads group_vars for every range deploy, including the Ludus CLI.
# `on` sets the variable true. `off` removes only the LUX block. Sysinternals
# stays ignore_checksums: true in the playbook either way.
# LUX_CHOCOLATEY_VARS_ROOT is for tests and must stay under /tmp.
cmd_chocolatey_checksums() {
  local mode="$1"
  [[ "$mode" == "on" || "$mode" == "off" ]] || die "mode"
  local root="/opt/ludus/ansible/range-management"
  local prefix="/opt/ludus"
  if [[ -n "${LUX_CHOCOLATEY_VARS_ROOT:-}" ]]; then
    root=$LUX_CHOCOLATEY_VARS_ROOT
    prefix="/tmp"
    is_abs_path "$root" || die "bad vars root"
    [[ "$root" == /tmp/* ]] || die "bad vars root"
    mkdir -p "$root"
  elif [[ ! -d "$root" ]]; then
    printf 'status=skipped\nreason=missing\n'
    return 0
  fi
  realpath_under "$root" "$prefix" >/dev/null
  local gvars="$root/group_vars"
  if [[ -L "$gvars" ]]; then die "symlink"; fi
  mkdir -p "$gvars"
  if [[ -d "$gvars/all" ]]; then
    if [[ -L "$gvars/all" ]]; then die "symlink"; fi
    local fragment="$gvars/all/zz-lux-chocolatey-checksums.yml"
    if [[ -L "$fragment" ]]; then die "symlink"; fi
    if [[ "$mode" == "off" ]]; then
      if [[ -f "$fragment" ]]; then
        rm -f "$fragment"
        printf 'status=ok\nchanged=yes\nmode=off\n'
      else
        printf 'status=ok\nchanged=no\nmode=off\n'
      fi
      return 0
    fi
    local desired
    desired=$(mktemp)
    printf '%s\n' '---' 'ignore_chocolatey_checksums: true' > "$desired"
    if [[ -f "$fragment" ]] && cmp -s "$desired" "$fragment"; then
      rm -f "$desired"
      printf 'status=ok\nchanged=no\nmode=on\n'
      return 0
    fi
    cat "$desired" > "$fragment"
    chmod 644 "$fragment"
    rm -f "$desired"
    printf 'status=ok\nchanged=yes\nmode=on\n'
    return 0
  fi
  local all="$gvars/all.yml"
  if [[ -e "$all" || -L "$all" ]]; then
    assert_not_symlink "$all"
  fi
  python3 - "$all" "$mode" <<'LUX_CHKSUM_PY'
import pathlib, sys
path, mode = sys.argv[1], sys.argv[2]
file = pathlib.Path(path)
old = file.read_text() if file.exists() else ""
begin = "# BEGIN LUX-CHOCOLATEY-CHECKSUMS"
end = "# END LUX-CHOCOLATEY-CHECKSUMS"
out = []
skip = False
for line in old.splitlines():
    if line == begin:
        skip = True
        continue
    if line == end:
        skip = False
        continue
    if not skip:
        out.append(line)
while out and out[-1] == "":
    out.pop()
if mode == "on":
    if out:
        out.append("")
    out.extend([begin, "ignore_chocolatey_checksums: true", end])
new = ("\n".join(out) + "\n") if out else ""
if new == old:
    sys.stdout.write("changed=no\n")
else:
    if new:
        file.write_text(new)
        file.chmod(0o644)
    elif file.exists():
        file.unlink()
    sys.stdout.write("changed=yes\n")
LUX_CHKSUM_PY
  [[ $? -eq 0 ]] || die "checksums"
  printf 'status=ok\nmode=%s\n' "$mode"
}

# Ansible connection speedups for Ludus range deploys. Writes a systemd drop-in
# on the Ludus server unit so the server-side ansible-playbook runs with SSH
# pipelining and a higher fork count. Env only — no Ludus playbook is edited.
# The service restarts to pick up the env only when no range deploy is running;
# otherwise the change applies on the next restart. `off` removes the drop-in.
cmd_ansible_speedups() {
  local mode="$1"
  [[ "$mode" == "on" || "$mode" == "off" ]] || die "mode"
  local unit
  unit=$(ludus_service_unit) || {
    printf 'status=skipped\nreason=no_ludus_unit\n'
    return 0
  }
  local dir="/etc/systemd/system/${unit}.service.d"
  if [[ -n "${LUX_ANSIBLE_SPEEDUPS_DROP_DIR:-}" ]]; then
    dir=$LUX_ANSIBLE_SPEEDUPS_DROP_DIR
    is_abs_path "$dir" || die "bad drop dir"
    [[ "$dir" == /tmp/* ]] || die "bad drop dir"
  fi
  local body
  body=$'[Service]\nEnvironment=ANSIBLE_PIPELINING=True\nEnvironment=ANSIBLE_FORKS=20\n'
  sync_ludus_drop_in "$unit" "$dir" "10-lux-ansible-speedups.conf" "$mode" "$body"
  printf 'status=ok\nmode=%s\n' "$mode"
}

# Every Windows async task on a Ludus range deploy, including Start Sysprep.
# The static-IP task also sets this on itself. A dead guest waits 120 seconds
# before that startup fails. LUX_WIN_ASYNC_DROP_DIR is for tests.
cmd_win_async_timeout() {
  local unit
  unit=$(ludus_service_unit) || {
    printf 'status=skipped\nreason=no_ludus_unit\n'
    return 0
  }
  local dir="/etc/systemd/system/${unit}.service.d"
  if [[ -n "${LUX_WIN_ASYNC_DROP_DIR:-}" ]]; then
    dir=$LUX_WIN_ASYNC_DROP_DIR
    is_abs_path "$dir" || die "bad drop dir"
    [[ "$dir" == /tmp/* ]] || die "bad drop dir"
  fi
  local body
  body=$'[Service]\nEnvironment=ANSIBLE_WIN_ASYNC_STARTUP_TIMEOUT=120\n'
  sync_ludus_drop_in "$unit" "$dir" "20-lux-win-async-timeout.conf" "on" "$body"
  printf 'status=ok\n'
}

# Range VMs ask AdGuard on the router. The stock template forwards to public
# resolvers. Point both lists at the Ludus host (192.0.2.254), which is where
# the operator's internal forwarder lives. LUX_ADGUARD_TEMPLATE is for tests.
patch_adguard_host_dns() {
  local template
  if [[ -n "${LUX_ADGUARD_TEMPLATE:-}" ]]; then
    template=$LUX_ADGUARD_TEMPLATE
    is_abs_path "$template" || die "bad template path"
    [[ "$template" == /tmp/* ]] || die "bad template path"
    [[ "$(basename -- "$template")" == "AdGuardHome.yaml.j2" ]] || die "bad template path"
  else
    template=/opt/ludus/ansible/range-management/templates/AdGuardHome.yaml.j2
    if [[ -e "$template" || -L "$template" ]]; then
      realpath_under "$template" /opt/ludus/ansible >/dev/null
    fi
  fi
  if [[ ! -f "$template" ]]; then
    printf 'status=skipped\nreason=missing\n'
    return 0
  fi
  assert_not_symlink "$template"
  local out
  out=$(mktemp)
  # shellcheck disable=SC2064
  trap "rm -f $(printf '%q' "$out")" RETURN
  if ! awk '
    function keyname(s,   t) {
      t = s
      sub(/^[[:space:]]*/, "", t)
      if (t ~ /^[A-Za-z_][A-Za-z0-9_]*:[[:space:]]*$/) {
        sub(/:.*/, "", t)
        return t
      }
      return ""
    }
    {
      k = keyname($0)
      if (k == "upstream_dns" || k == "bootstrap_dns") {
        match($0, /^[[:space:]]*/)
        print $0
        printf "%s- 192.0.2.254\n", substr($0, 1, RLENGTH) "  "
        if (k == "upstream_dns") saw_up = 1
        else saw_boot = 1
        skip = 1
        next
      }
      if (skip) {
        if ($0 ~ /^[[:space:]]*$/ || $0 ~ /^[[:space:]]*#/ || $0 ~ /^[[:space:]]*-/) next
        skip = 0
      }
      print
    }
    END { if (!saw_up || !saw_boot) exit 3 }
  ' "$template" > "$out"; then
    printf 'status=skipped\nreason=task\n'
    return 0
  fi
  if cmp -s "$out" "$template"; then
    printf 'status=ok\nchanged=no\n'
    return 0
  fi
  cat "$out" > "$template"
  printf 'status=ok\nchanged=yes\n'
}

# Ansible gives Windows 10 seconds per group of facts. A clone that has just
# booted can take longer, and the play then goes on without that group: the
# first task fails because ansible_system is undefined. Allow 60 seconds in the
# plays that gather facts from freshly booted Windows VMs. A play that already
# sets gather_timeout keeps its own value. LUX_FACT_TIMEOUT_PLAYBOOK is for
# tests; sudo env_reset drops it.
patch_windows_fact_timeout() {
  local playbook
  if [[ -n "${LUX_FACT_TIMEOUT_PLAYBOOK:-}" ]]; then
    playbook=$LUX_FACT_TIMEOUT_PLAYBOOK
    is_abs_path "$playbook" || die "bad playbook path"
    [[ "$playbook" == /tmp/* ]] || die "bad playbook path"
    [[ "$(basename -- "$playbook")" == "ludus.yml" ]] || die "bad playbook path"
  else
    playbook=/opt/ludus/ansible/range-management/ludus.yml
    if [[ -e "$playbook" || -L "$playbook" ]]; then
      realpath_under "$playbook" /opt/ludus/ansible >/dev/null
    fi
  fi
  if [[ ! -f "$playbook" ]]; then
    printf 'status=skipped\nreason=missing\n'
    return 0
  fi
  assert_not_symlink "$playbook"
  local out
  out=$(mktemp)
  # shellcheck disable=SC2064
  trap "rm -f $(printf '%q' "$out")" RETURN
  if ! awk '
    function flush_play(   i) {
      for (i = 1; i <= n; i++) {
        print play[i]
        if (i == 1 && wanted && !has_timeout) {
          print "  # BEGIN LUX-FACT-TIMEOUT"
          print "  gather_timeout: 60"
          print "  # END LUX-FACT-TIMEOUT"
        }
      }
      n = 0; wanted = 0; has_timeout = 0
    }
    /^[[:space:]]*# BEGIN LUX-FACT-TIMEOUT$/ { skip=1; next }
    /^[[:space:]]*# END LUX-FACT-TIMEOUT$/ { skip=0; next }
    skip { next }
    /^- / { flush_play() }
    /^- name:[[:space:]]*"?(Configure IP and Hostname for all VMs|Sysprep Windows VMs|Configure primary DC|Configure additional DCs|Configure Windows VMs)"?[[:space:]]*$/ {
      wanted = 1
      found = 1
    }
    /^  gather_timeout:/ { has_timeout = 1 }
    { play[++n] = $0 }
    END { flush_play(); if (!found) exit 3 }
  ' "$playbook" > "$out"; then
    printf 'status=skipped\nreason=task\n'
    return 0
  fi
  if cmp -s "$out" "$playbook"; then
    printf 'status=ok\nchanged=no\n'
    return 0
  fi
  cat "$out" > "$playbook"
  printf 'status=ok\nchanged=yes\n'
}

