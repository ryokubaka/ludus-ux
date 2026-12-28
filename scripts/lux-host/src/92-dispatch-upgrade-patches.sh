  upgrade-probe)
    [[ $# -le 1 ]] || die "repo"
    if [[ $# -eq 1 ]]; then
      is_abs_path "$1" || die "repo"
      repo="$1"
    else
      repo=$(docker inspect -f '{{index .Config.Labels "com.docker.compose.project.working_dir"}}' ludus-ux 2>/dev/null || true)
    fi
    printf 'repo=%s\n' "$repo"
    if [[ -z "$repo" || ! -d "$repo" ]]; then printf 'ok=no\nreason=not_found\n'; exit 0; fi
    [[ -f "$repo/docker-compose.yml" ]] && printf 'compose=yes\n' || printf 'compose=no\n'
    [[ -f "$repo/scripts/upgrade.sh" ]] && printf 'script=yes\n' || printf 'script=no\n'
    [[ -d "$repo/.git" ]] && printf 'git=yes\n' || printf 'git=no\n'
    select_upgrade_script "$repo"
    if [[ "$UPGRADE_SCRIPT_IS_TEMP" -eq 1 ]]; then
      rm -f "$UPGRADE_SCRIPT"
    fi
    if ! cd "$repo"; then printf 'ok=no\nreason=not_found\n'; exit 0; fi
    git_root=$(pwd -P)
    lux_git_select_uid
    export GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=safe.directory GIT_CONFIG_VALUE_0="$git_root"
    if ! lux_safe_git rev-parse --is-inside-work-tree >/dev/null 2>&1; then
      printf 'git_ok=no\nok=no\nreason=git_failed\n'
      exit 0
    fi
    if [[ -n "$(lux_safe_git status --porcelain 2>/dev/null)" ]]; then printf 'dirty=yes\n'; else printf 'dirty=no\n'; fi
    printf 'checkout=%s\n' "$(lux_safe_git describe --tags --exact-match 2>/dev/null || lux_safe_git rev-parse --abbrev-ref HEAD 2>/dev/null || echo unknown)"
    printf 'ok=yes\n'
    ;;
  patch-debian11-apt)
    [[ $# -eq 0 ]] || die "patch-debian11-apt"
    patch_debian11_security_archive
    ;;
  patch-chocolatey-openssh)
    [[ $# -eq 0 ]] || die "patch-chocolatey-openssh"
    patch_chocolatey_openssh
    ;;
  patch-adguard-host-dns)
    [[ $# -eq 0 ]] || die "patch-adguard-host-dns"
    patch_adguard_host_dns
    ;;
  patch-linux-reboot-wait)
    [[ $# -eq 0 ]] || die "patch-linux-reboot-wait"
    patch_linux_reboot_wait
    ;;
  patch-adws-wait)
    [[ $# -eq 0 ]] || die "patch-adws-wait"
    patch_adws_wait
    ;;
  patch-dns-cache)
    [[ $# -eq 0 ]] || die "patch-dns-cache"
    patch_dns_cache
    ;;
  patch-dns-server)
    [[ $# -eq 0 ]] || die "patch-dns-server"
    patch_dns_server
    ;;
  patch-windows-static-ip)
    [[ $# -eq 0 ]] || die "patch-windows-static-ip"
    patch_windows_static_ip
    ;;
  patch-windows-sysprep-netnative)
    [[ $# -eq 0 ]] || die "patch-windows-sysprep-netnative"
    patch_windows_sysprep_netnative
    ;;
  patch-windows-sysprep-verify)
    [[ $# -eq 0 ]] || die "patch-windows-sysprep-verify"
    patch_windows_sysprep_verify
    ;;
  patch-windows-fact-timeout)
    [[ $# -eq 0 ]] || die "patch-windows-fact-timeout"
    patch_windows_fact_timeout
    ;;
  patch-router-single-clone)
    [[ $# -eq 0 ]] || die "patch-router-single-clone"
    patch_router_single_clone
    ;;
  chocolatey-checksums)
    [[ $# -eq 1 ]] || die "chocolatey-checksums"
    cmd_chocolatey_checksums "$1"
    ;;
  ansible-speedups)
    [[ $# -eq 1 ]] || die "ansible-speedups"
    cmd_ansible_speedups "$1"
    ;;
  win-async-timeout)
    [[ $# -eq 0 ]] || die "win-async-timeout"
    cmd_win_async_timeout
    ;;
  bridge-ageing)
    # Security Onion sniff NICs need the range bridge in hub mode
    # (ageing_time 0) or unicast between other VMs never reaches the
    # sensor. SDN vnets (rN) cannot take that through the network API
    # without dropping live taps, so write sysfs here instead.
    [[ $# -eq 1 ]] || die "bridge"
    [[ "$1" =~ ^(vmbr[0-9]+|r[0-9]+)$ ]] || die "bridge"
    f="/sys/class/net/$1/bridge/ageing_time"
    [[ -e "$f" ]] || die "missing bridge $1"
    before=$(cat "$f") || die "read"
    printf '0\n' > "$f" || die "write"
    after=$(cat "$f") || die "verify"
    [[ "$after" == "0" ]] || die "ageing still $after"
    printf 'bridge=%s ageing_before=%s ageing=0\n' "$1" "$before"
    ;;
  release-refs)
    [[ $# -eq 1 ]] || die "repo"
    is_abs_path "$1" || die "repo"
    list_origin_release_refs "$1"
    ;;
  upgrade-start)
    [[ $# -eq 2 || $# -eq 3 || $# -eq 4 ]] || die "upgrade-start"
    is_abs_path "$1" || die "repo"
    [[ "$2" =~ ^v[0-9]+\.[0-9]+\.[0-9]+([.-][A-Za-z0-9.]+)?$ ]] || die "tag"
    [[ -f "$1/scripts/upgrade.sh" && -f "$1/docker-compose.yml" ]] || die "not a lux checkout"
    trusted_key=""
    trusted_fpr=""
    if [[ $# -ge 3 ]]; then
      trusted_key="$3"
      [[ "$trusted_key" =~ ^/[A-Za-z0-9._/-]+$ && "$trusted_key" != *..* ]] || die "trusted key"
    fi
    if [[ $# -eq 4 ]]; then
      trusted_fpr="$4"
      [[ "$trusted_fpr" =~ ^[A-Fa-f0-9]{40}([A-Fa-f0-9]{24})?$ ]] || die "fingerprint"
    fi
    trusted_env=""
    [[ -n "$trusted_key" ]] && trusted_env="$trusted_env --setenv=LUX_UPGRADE_TRUSTED_KEY=$trusted_key"
    [[ -n "$trusted_fpr" ]] && trusted_env="$trusted_env --setenv=LUX_UPGRADE_TRUSTED_FPR=$trusted_fpr"
    select_upgrade_script "$1"
    if [[ "$UPGRADE_SCRIPT_IS_TEMP" -eq 1 ]]; then
      trap 'rm -f -- "$UPGRADE_SCRIPT"' EXIT
      assert_upgrade_checkout "$1"
      trap - EXIT
    fi
    repo="$1"
    tag="$2"
    data=$(docker inspect -f '{{range .Mounts}}{{if eq .Destination "/app/data"}}{{.Source}}{{end}}{{end}}' ludus-ux 2>/dev/null || true)
    [[ -n "$data" ]] || data="$repo/data"
    mkdir -p "$data"
    log="$data/lux-upgrade.log"
    assert_not_symlink "$log"
    printf '%s\n' "=== LUX switch to $tag started $(date -u +%Y-%m-%dT%H:%M:%SZ) ===" >"$log"
    command -v systemd-run >/dev/null 2>&1 || die "systemd-run not found"
    if [[ "$UPGRADE_SCRIPT_IS_TEMP" -eq 1 ]]; then
      # shellcheck disable=SC2086
      systemd-run --collect --setenv=REPO="$repo" --setenv=TAG="$tag" --setenv=LOG="$log" --setenv=LUX_UPGRADE_YES=1 --setenv=LUX_UPGRADE_SCRIPT="$UPGRADE_SCRIPT" $trusted_env \
        /bin/bash -c "bash \"\$LUX_UPGRADE_SCRIPT\" \"\$TAG\" >> \"\$LOG\" 2>&1; ec=\$?; rm -f \"\$LUX_UPGRADE_SCRIPT\"; echo \"LUX_UPGRADE_EXIT:\$ec\" >> \"\$LOG\""
    else
      # shellcheck disable=SC2086
      systemd-run --collect --setenv=REPO="$repo" --setenv=TAG="$tag" --setenv=LOG="$log" --setenv=LUX_UPGRADE_YES=1 $trusted_env \
        /bin/bash -c "bash \"\$REPO/scripts/upgrade.sh\" \"\$TAG\" >> \"\$LOG\" 2>&1; echo \"LUX_UPGRADE_EXIT:\$?\" >> \"\$LOG\""
    fi
    echo started
    ;;
  ludus-upgrade)
    # One version argument. The package URL is built here from that version.
    # The binary must be a temp copy: --update refuses the installed path.
    [[ $# -eq 1 ]] || die "ludus-upgrade"
    ver="$1"
    [[ "$ver" =~ ^[0-9]+\.[0-9]+\.[0-9]+(-rc[0-9]+)?$ ]] || die "version"
    # Tests point this at a stand-in unit file. The host default is the real unit.
    unit="${LUX_LUDUS_UNIT:-/etc/systemd/system/ludus.service}"
    [[ -f "$unit" ]] || die "not installed"
    if systemctl is-active --quiet ludus-install.service 2>/dev/null; then
      die "installing"
    fi
    if pgrep -x ansible-playbook >/dev/null 2>&1 || pgrep -x packer >/dev/null 2>&1; then
      die "busy"
    fi
    if systemctl is-active --quiet lux-ludus-upgrade.service 2>/dev/null; then
      die "running"
    fi
    command -v systemd-run >/dev/null 2>&1 || die "systemd-run"
    command -v curl >/dev/null 2>&1 || die "curl"
    log="${LUX_LUDUS_UPGRADE_LOG:-/var/log/lux-ludus-upgrade.log}"
    : >"$log" || die "log"
    # systemd expands ${var} in ExecStart before bash runs. A script file keeps
    # the package URL in bash, where $ver is the version argument.
    body=$(mktemp) || die "script"
    cat >"$body" <<'LUX_UPGRADE_EOF'
set -euo pipefail
ver="${1:-}"
log="${2:-/var/log/lux-ludus-upgrade.log}"
exec >>"$log" 2>&1
tmp=""
cleanup() {
  code=$?
  if [[ -n "$tmp" ]]; then rm -rf "$tmp"; fi
  rm -f -- "$0"
  echo "LUDUS_UPGRADE_EXIT:${code}"
}
trap cleanup EXIT
echo "=== Ludus upgrade to ${ver} started $(date -u +%Y-%m-%dT%H:%M:%SZ) ==="
[[ "$ver" =~ ^[0-9]+\.[0-9]+\.[0-9]+(-rc[0-9]+)?$ ]] || exit 2
if pgrep -x ansible-playbook >/dev/null 2>&1 || pgrep -x packer >/dev/null 2>&1; then
  echo "Ansible or Packer is running"
  exit 3
fi
base="https://gitlab.com/api/v4/projects/54052321/packages/generic/ludus/${ver}"
tmp=$(mktemp -d)
# The package URL includes the version. The checksum file names that file ludus-server.
curl -fsSL "${base}/ludus-server-${ver}" -o "${tmp}/ludus-server"
curl -fsSL "${base}/ludus_${ver}_checksums.txt" -o "${tmp}/ludus_${ver}_checksums.txt"
(
  cd "$tmp"
  grep -E '^[[:xdigit:]]{64}[[:space:]]+\*?ludus-server$' "ludus_${ver}_checksums.txt" > check.txt || {
    echo "checksum file has no ludus-server entry"
    exit 1
  }
  sha256sum -c check.txt
)
sig=$(od -An -t x1 -N 4 "${tmp}/ludus-server" | tr -d " \n")
[[ "$sig" == "7f454c46" ]] || { echo "download is not a Ludus server binary"; exit 4; }
chmod 0755 "${tmp}/ludus-server"
"${tmp}/ludus-server" --update
LUX_UPGRADE_EOF
    chmod 0700 "$body" || { rm -f -- "$body"; die "script"; }
    systemctl reset-failed lux-ludus-upgrade.service >/dev/null 2>&1 || true
    if ! systemd-run --unit=lux-ludus-upgrade --collect /bin/bash "$body" "$ver" "$log"; then
      rm -f -- "$body"
      die "systemd-run"
    fi
    echo started
    ;;
  ludus-upgrade-log)
    [[ $# -eq 0 ]] || die "ludus-upgrade-log"
    if systemctl is-active --quiet lux-ludus-upgrade.service 2>/dev/null; then
      echo "active=yes"
    else
      echo "active=no"
    fi
    if [[ -f /var/log/lux-ludus-upgrade.log ]]; then
      tail -n 80 /var/log/lux-ludus-upgrade.log
    fi
    ;;
