# Refuse any path controlled by a non-root sudo caller: non-root owner (even if
# chmod 444), symlink anywhere along the chain, world-writable or non-root
# group-writable component, or ACL write access for SUDO_USER.
path_controllable_by_sudo_user() {
  local target="$1" cur uid gid mode_oct mode
  [[ -n "${SUDO_USER:-}" && "${SUDO_USER}" != "root" ]] || return 1
  while [[ "$target" != "/" && "$target" == */ ]]; do
    target="${target%/}"
  done
  [[ -e "$target" && ! -L "$target" ]] || return 0
  cur="$target"
  while true; do
    [[ ! -L "$cur" ]] || return 0
    read -r uid gid mode_oct < <(stat -c '%u %g %a' -- "$cur" 2>/dev/null) || return 0
    [[ "$uid" =~ ^[0-9]+$ && "$gid" =~ ^[0-9]+$ && "$mode_oct" =~ ^[0-7]+$ ]] || return 0
    mode=$((8#$mode_oct))
    if (( uid != 0 )); then
      return 0
    fi
    if (( (mode & 0002) != 0 )); then
      return 0
    fi
    if (( gid != 0 && (mode & 0020) != 0 )); then
      return 0
    fi
    if sudo -u "$SUDO_USER" test -w "$cur" 2>/dev/null; then
      return 0
    fi
    [[ "$cur" == "/" ]] && break
    cur=$(dirname -- "$cur")
  done
  return 1
}

# HMAC-SHA256 of the body, hex on the first line, using /etc/lux-host.update-key.
# Same check self-update uses. Marker strings are not authorization.
verify_update_hmac() {
  local raw="$1" dest="$2"
  [[ -f /etc/lux-host.update-key ]] || die "update key"
  assert_not_symlink /etc/lux-host.update-key
  python3 - "$raw" "$dest" <<'LUX_HMAC_PY' || die "hmac"
import hmac, hashlib, sys
raw = open(sys.argv[1], "rb").read()
nl = raw.find(b"\n")
if nl != 64:
    sys.exit(2)
mac = raw[:nl].decode("ascii")
body = raw[nl + 1:]
if len(body) == 0 or len(body) > 524288:
    sys.exit(2)
if any(c not in "0123456789abcdef" for c in mac):
    sys.exit(2)
key = open("/etc/lux-host.update-key", "rb").read().strip()
if not key:
    sys.exit(2)
got = hmac.new(key, body, hashlib.sha256).hexdigest()
if not hmac.compare_digest(got, mac):
    sys.exit(3)
open(sys.argv[2], "wb").write(body)
LUX_HMAC_PY
}

read_upgrade_script_body() {
  UPGRADE_SCRIPT_BODY=""
  local raw body
  raw="$(mktemp)"
  body="$(mktemp)"
  trap "rm -f $(printf '%q' "$raw") $(printf '%q' "$body")" EXIT
  chmod 700 "$raw" "$body" || die "chmod"
  chown root:root "$raw" "$body" || die "chown"
  head -c 524354 > "$raw" || die "read"
  if [[ ! -s "$raw" ]]; then
    rm -f "$raw" "$body"
    trap - EXIT
    return 0
  fi
  if [[ "$(wc -c < "$raw")" -gt 524353 ]]; then
    die "too large"
  fi
  verify_update_hmac "$raw" "$body"
  rm -f "$raw"
  head -n 1 "$body" | grep -Eq '^#!/(usr/bin/env bash|bin/bash)\r?$' || die "shebang"
  bash -n "$body" || die "syntax"
  trap - EXIT
  UPGRADE_SCRIPT_BODY="$body"
}

select_upgrade_script() {
  local repo="$1"
  read_upgrade_script_body
  if [[ -n "$UPGRADE_SCRIPT_BODY" ]]; then
    UPGRADE_SCRIPT="$UPGRADE_SCRIPT_BODY"
    UPGRADE_SCRIPT_IS_TEMP=1
    return 0
  fi
  if path_controllable_by_sudo_user "$repo/scripts/upgrade.sh" \
    || path_controllable_by_sudo_user "$repo/docker-compose.yml" \
    || { [[ -e "$repo/scripts/lux-git-identity.sh" || -L "$repo/scripts/lux-git-identity.sh" ]] && path_controllable_by_sudo_user "$repo/scripts/lux-git-identity.sh"; } \
    || { [[ -e "$repo/.git/config" || -L "$repo/.git/config" ]] && path_controllable_by_sudo_user "$repo/.git/config"; }; then
    die "upgrade script is writable by the caller"
  fi
  UPGRADE_SCRIPT="$repo/scripts/upgrade.sh"
  UPGRADE_SCRIPT_IS_TEMP=0
}

# The checkout the running ludus-ux container was started from: the parent of its
# /app/data bind mount, or its Compose working directory.
is_running_lux_checkout() {
  local want got
  want=$(realpath -e -- "$1" 2>/dev/null) || return 1
  got=$(docker inspect -f '{{range .Mounts}}{{if eq .Destination "/app/data"}}{{.Source}}{{end}}{{end}}' ludus-ux 2>/dev/null || true)
  if [[ "$got" == /*/data ]]; then
    got=$(realpath -e -- "${got%/data}" 2>/dev/null || true)
    [[ "$got" == "$want" ]] && return 0
  fi
  got=$(docker inspect -f '{{index .Config.Labels "com.docker.compose.project.working_dir"}}' ludus-ux 2>/dev/null || true)
  [[ "$got" == /* ]] || return 1
  got=$(realpath -e -- "$got" 2>/dev/null || true)
  [[ "$got" == "$want" ]]
}

# The signature covers the script body, not the directory it runs in. Without this
# a caller could replay a captured body against a directory of their own, and the
# script would build that directory's Compose file as root.
assert_upgrade_checkout() {
  path_controllable_by_sudo_user "$1/docker-compose.yml" || return 0
  is_running_lux_checkout "$1" || die "$1 is not the checkout the ludus-ux container runs from"
}

# Pick the uid that may run git in the current directory. A repository's config and
# attributes can name programs to run (filter.*.clean, core.fsmonitor, ...), and
# command-line overrides cannot list every one. Whoever can write the repository
# therefore runs git in it, never root. Call it after cd: the open directory cannot
# be swapped, and only root can give a file away.
LUX_GIT_UID=0
lux_git_select_uid() {
  local p uid caller=""
  LUX_GIT_UID=0
  if [[ -n "${SUDO_USER:-}" && "$SUDO_USER" != "root" ]]; then
    caller=$(id -u "$SUDO_USER" 2>/dev/null) || die "no such user $SUDO_USER"
    [[ "$caller" =~ ^[0-9]+$ ]] || die "uid"
  fi
  for p in . .git .git/config; do
    [[ -e "$p" || -L "$p" ]] || continue
    if [[ -n "$caller" ]] && sudo -u "$SUDO_USER" test -w "$p" 2>/dev/null; then
      LUX_GIT_UID="$caller"
      return 0
    fi
    uid=$(stat -c %u -- "$p") || die "stat"
    if [[ "$uid" != "0" ]]; then
      LUX_GIT_UID="$uid"
      return 0
    fi
  done
  if [[ -n "$caller" ]] && path_controllable_by_sudo_user "$(pwd -P)"; then
    LUX_GIT_UID="$caller"
  fi
}

lux_run_as_git_uid() {
  local entry user home gid
  if [[ "$LUX_GIT_UID" == "$EUID" ]]; then
    "$@"
    return $?
  fi
  entry=$(getent passwd "$LUX_GIT_UID" || true)
  user=${entry%%:*}
  if [[ -n "$user" ]]; then
    home=$(printf '%s' "$entry" | cut -d: -f6)
    runuser -u "$user" -- env HOME="${home:-/nonexistent}" "$@"
    return $?
  fi
  gid=$(stat -c %g .) || return 1
  [[ "$gid" != "0" ]] || gid="$LUX_GIT_UID"
  setpriv --reuid="$LUX_GIT_UID" --regid="$gid" --clear-groups env HOME=/nonexistent "$@"
}

# Run local read-only git commands without trusting repo .git/config hooks,
# fsmonitor, sshCommand, external diff, pager, credential helpers, or ext/file protocols.
lux_safe_git() {
  lux_run_as_git_uid git \
    -c core.fsmonitor=false \
    -c core.hooksPath=/dev/null \
    -c core.sshCommand=/bin/false \
    -c core.pager=cat \
    -c core.autocrlf=false \
    -c core.askPass=/bin/false \
    -c credential.helper= \
    -c protocol.ext.allow=never \
    -c protocol.file.allow=never \
    -c diff.external= \
    "$@"
}

# Trusted inline copy of scripts/lux-git-identity.sh so release-refs never
# sources a caller-controlled file from $repo as root.
lux_git_shell_quote() {
  local _q
  _q=$(printf '%s' "$1" | sed "s/'/'\\\\''/g")
  printf "'%s'" "$_q"
}

lux_git_ssh_host() {
  local _url="$1" _host=""
  case "$_url" in
    git@*:*)
      _host=${_url#git@}
      _host=${_host%%:*}
      ;;
    ssh://*@*/*)
      _host=${_url#ssh://}
      _host=${_host#*@}
      _host=${_host%%/*}
      _host=${_host%%:*}
      ;;
    ssh://*/*)
      _host=${_url#ssh://}
      _host=${_host%%/*}
      _host=${_host%%:*}
      ;;
    *)
      _host=""
      ;;
  esac
  case "$_host" in
    ""|*[!A-Za-z0-9.-]*) printf '' ;;
    *) printf '%s' "$_host" ;;
  esac
}

lux_profile_has_key() {
  local _dir="$1/.ssh" _k
  [ -d "$_dir" ] || return 1
  for _k in "$_dir"/id_*; do
    [ -f "$_k" ] || continue
    [ -L "$_k" ] && continue
    case "$_k" in
      *.pub) continue ;;
    esac
    return 0
  done
  return 1
}

lux_profile_mentions_host() {
  local _file="$1" _needle="$2"
  [ -f "$_file" ] || return 1
  grep -F -q -- "$_needle" "$_file"
}

lux_ssh_profile_for_host() {
  local _host="$1" _bases _only="" _count=0 _from_config="" _config_count=0 _from_known="" _known_count=0 _oldifs _base _home _name
  [ -n "$_host" ] || return 1
  if [ -n "${LUX_SSH_PROFILE_BASE:-}" ]; then
    _bases=$LUX_SSH_PROFILE_BASE
  else
    _bases="/run/desktop/mnt/host/c/Users
/run/desktop/mnt/host/C/Users
/mnt/c/Users
/host_mnt/c/Users"
  fi
  _oldifs=$IFS
  IFS='
'
  for _base in $_bases; do
    [ -d "$_base" ] || continue
    for _home in "$_base"/*; do
      [ -d "$_home" ] || continue
      _name=${_home##*/}
      case "$_name" in
        Public|Default|Default\ User|All\ Users|WsiAccount|defaultuser0|.*) continue ;;
      esac
      lux_profile_has_key "$_home" || continue
      _count=$((_count + 1))
      _only=$_home
      if lux_profile_mentions_host "$_home/.ssh/config" "$_host"; then
        _from_config=$_home
        _config_count=$((_config_count + 1))
      elif lux_profile_mentions_host "$_home/.ssh/known_hosts" "$_host"; then
        _from_known=$_home
        _known_count=$((_known_count + 1))
      fi
    done
  done
  IFS=$_oldifs
  if [ "$_config_count" -eq 1 ]; then
    printf '%s' "$_from_config"
    return 0
  fi
  if [ "$_config_count" -eq 0 ] && [ "$_known_count" -eq 1 ]; then
    printf '%s' "$_from_known"
    return 0
  fi
  if [ "$_count" -eq 1 ]; then
    printf '%s' "$_only"
    return 0
  fi
  return 1
}

lux_stage_ssh_home() {
  local _src="$1/.ssh" _stage _f _bn _rewritten _line _key _path _base
  _stage=$(mktemp -d) || return 1
  chmod 700 "$_stage" || { rm -rf "$_stage"; return 1; }
  mkdir -m 700 "$_stage/.ssh" || { rm -rf "$_stage"; return 1; }
  for _f in "$_src"/*; do
    [ -f "$_f" ] || continue
    [ -L "$_f" ] && continue
    _bn=${_f##*/}
    case "$_bn" in
      *[!A-Za-z0-9._-]*) continue ;;
      config|known_hosts|known_hosts.old|id_*|*.pub) ;;
      *) continue ;;
    esac
    if [ "$_bn" = "config" ] || [ "$_bn" = "known_hosts" ] || [ "$_bn" = "known_hosts.old" ]; then
      tr -d '\015' < "$_f" > "$_stage/.ssh/$_bn"
    else
      cp "$_f" "$_stage/.ssh/$_bn" || { rm -rf "$_stage"; return 1; }
    fi
    chmod 600 "$_stage/.ssh/$_bn" || { rm -rf "$_stage"; return 1; }
  done
  if [ -f "$_stage/.ssh/config" ]; then
    _rewritten=$(mktemp) || { rm -rf "$_stage"; return 1; }
    while IFS= read -r _line || [ -n "$_line" ]; do
      _key=$(printf '%s' "$_line" | awk '{print tolower($1)}')
      if [ "$_key" = "identityfile" ]; then
        _path=$(printf '%s' "$_line" | awk '{print $2}' | tr -d '"' | tr -d "'")
        _base=${_path##*/}
        _base=${_base##*\\}
        case "$_base" in
          *[!A-Za-z0-9._-]*) printf '%s\n' "$_line" ;;
          *)
            if [ -f "$_stage/.ssh/$_base" ]; then
              printf 'IdentityFile %s\n' "$_stage/.ssh/$_base"
            else
              printf '%s\n' "$_line"
            fi
            ;;
        esac
      else
        printf '%s\n' "$_line"
      fi
    done < "$_stage/.ssh/config" > "$_rewritten"
    mv "$_rewritten" "$_stage/.ssh/config"
    chmod 600 "$_stage/.ssh/config"
  fi
  printf '%s' "$_stage"
}

lux_run_git() {
  local _url="$1" _host _repo_uid _home _user _ssh _profile="" _stage _rc
  shift
  [ "${1:-}" = "--" ] && shift
  _host=$(lux_git_ssh_host "$_url")
  _repo_uid=$(stat -c %u . 2>/dev/null || echo 0)
  if [ "$(id -u)" -eq 0 ] && [ "$_repo_uid" != "0" ] && command -v runuser >/dev/null 2>&1; then
    _home=$(getent passwd "$_repo_uid" | awk -F: '{print $6}')
    _user=$(getent passwd "$_repo_uid" | awk -F: '{print $1}')
    if [ -n "$_home" ] && [ -n "$_user" ] && lux_profile_has_key "$_home"; then
      _ssh="ssh -o BatchMode=yes -o ConnectTimeout=20 -o StrictHostKeyChecking=accept-new"
      if [ -f "$_home/.ssh/config" ]; then
        _ssh="$_ssh -F $(lux_git_shell_quote "$_home/.ssh/config")"
      fi
      if runuser -u "$_user" -- env HOME="$_home" GIT_TERMINAL_PROMPT=0 GIT_SSH_COMMAND="$_ssh" "$@"; then
        return 0
      else
        return $?
      fi
    fi
  fi
  if [ -n "$_host" ]; then
    _profile=$(lux_ssh_profile_for_host "$_host" || true)
  fi
  if [ -z "$_profile" ]; then
    if GIT_TERMINAL_PROMPT=0 "$@"; then
      return 0
    else
      return $?
    fi
  fi
  _stage=$(lux_stage_ssh_home "$_profile") || {
    if GIT_TERMINAL_PROMPT=0 "$@"; then
      return 0
    else
      return $?
    fi
  }
  _ssh="ssh -o BatchMode=yes -o ConnectTimeout=20 -o StrictHostKeyChecking=accept-new"
  if [ -f "$_stage/.ssh/config" ]; then
    _ssh="$_ssh -F $(lux_git_shell_quote "$_stage/.ssh/config")"
  fi
  if env HOME="$_stage" GIT_TERMINAL_PROMPT=0 GIT_SSH_COMMAND="$_ssh" "$@"; then
    _rc=0
  else
    _rc=$?
  fi
  rm -rf "$_stage"
  return $_rc
}

# Same listing as buildHostReleaseRefsCmd. vX.Y.Z only, from this clone's remote.
list_origin_release_refs() {
  local repo="$1" remote url refs git_root
  local -a git_ls_args
  if [[ ! -f "$repo/docker-compose.yml" || ! -f "$repo/scripts/upgrade.sh" || ! -d "$repo/.git" ]]; then
    printf 'ok=no\nreason=not_found\n'
    return 0
  fi
  cd "$repo" || { printf 'ok=no\nreason=not_found\n'; return 0; }
  git_root=$(pwd -P)
  lux_git_select_uid
  export GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=safe.directory GIT_CONFIG_VALUE_0="$git_root"
  if lux_safe_git remote | grep -qx origin; then
    remote=origin
  else
    remote=$(lux_safe_git remote | head -n 1)
  fi
  case "$remote" in
    "") printf 'ok=no\nreason=no_remote\n'; return 0 ;;
    *[!A-Za-z0-9._-]*) printf 'ok=no\nreason=remote\n'; return 0 ;;
  esac
  url=$(lux_safe_git remote get-url "$remote" 2>/dev/null || true)
  url=$(printf '%s' "$url" | head -n 1 | tr -d '\015')
  printf 'url=%s\n' "$url"
  case "$url" in
    https://*/*|http://*/*|ssh://*/*|git@*:*) ;;
    *) printf 'ok=no\nreason=remote\n'; return 0 ;;
  esac
  [[ "$url" != *[[:space:]]* && "$url" != -* ]] || { printf 'ok=no\nreason=remote\n'; return 0; }
  # Contact the URL from /, so the repository's own config is not read here. This
  # step may run as root to use root's SSH key.
  git_ls_args=(
    -C /
    -c core.hooksPath=/dev/null
    -c core.pager=cat
    -c core.askPass=/bin/false
    -c protocol.ext.allow=never
    -c protocol.file.allow=never
  )
  lux_ls() {
    if command -v timeout >/dev/null 2>&1; then
      lux_run_git "$url" -- timeout 40 git "${git_ls_args[@]}" ls-remote --heads --tags -- "$url"
      return $?
    fi
    lux_run_git "$url" -- git "${git_ls_args[@]}" ls-remote --heads --tags -- "$url"
  }
  refs=$(lux_ls) || { printf 'ok=no\nreason=ls_remote\n'; return 0; }
  printf '%s\n' "$refs" | while IFS=$'\t' read -r _sha ref; do
    name=""
    kind=""
    case "$ref" in
      refs/heads/*)
        name=${ref#refs/heads/}
        kind=head
        ;;
      refs/tags/*)
        name=${ref#refs/tags/}
        name=${name%"^{}"}
        kind=tag
        ;;
      *) continue ;;
    esac
    printf '%s' "$name" | grep -Eq '^v[0-9]+\.[0-9]+\.[0-9]+$' || continue
    printf '%s=%s\n' "$kind" "$name"
  done
  printf 'ok=yes\n'
}

