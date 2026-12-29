# Shared by scripts/upgrade.sh and the About release lookup.
# shellcheck shell=sh
# POSIX sh. Source it; do not execute it.
#
# Docker Desktop bind mounts are owned by root and mode 777, so OpenSSH
# ignores the key that `git pull` uses for the person who started the
# container. Copy that profile's .ssh into a private directory, use it for
# one command, then delete it. A checkout owned by a real Unix user still
# runs as that user. Public remotes need no key.

# Quote for inclusion in GIT_SSH_COMMAND, which git passes to a shell.
lux_git_shell_quote() {
  _q=$(printf '%s' "$1" | sed "s/'/'\\\\''/g")
  printf "'%s'" "$_q"
}

lux_git_ssh_host() {
  _url=$1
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
  _dir=$1/.ssh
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
  _file=$1
  _needle=$2
  [ -f "$_file" ] || return 1
  grep -F -q -- "$_needle" "$_file"
}

# Print the home directory whose SSH config should authenticate _host.
# LUX_SSH_PROFILE_BASE overrides the Docker Desktop user-profile mount (tests).
lux_ssh_profile_for_host() {
  _host=$1
  [ -n "$_host" ] || return 1
  if [ -n "${LUX_SSH_PROFILE_BASE:-}" ]; then
    _bases=$LUX_SSH_PROFILE_BASE
  else
    _bases="/run/desktop/mnt/host/c/Users
/run/desktop/mnt/host/C/Users
/mnt/c/Users
/host_mnt/c/Users"
  fi
  _only=""
  _count=0
  _from_config=""
  _config_count=0
  _from_known=""
  _known_count=0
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

# Copy .ssh to a 0700 directory. Prints the new HOME. Caller deletes it.
lux_stage_ssh_home() {
  _src=$1/.ssh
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

# Uid that must run git in the current directory. A repository's config and
# attributes can name programs to run, so root never runs git in a checkout
# that belongs to someone else. Prints "unknown" when the owner cannot be read.
lux_repo_owner_uid() {
  for _p in . .git .git/config; do
    [ -e "$_p" ] || continue
    _u=$(stat -c %u "$_p" 2>/dev/null || stat -f %u "$_p" 2>/dev/null) || _u=unknown
    if [ "$_u" != "0" ]; then
      printf '%s' "$_u"
      return 0
    fi
  done
  printf 0
}

# lux_is_docker_desktop_path <physical path> [mounts file]
# Docker Desktop shares the computer's files with its VM. The owner shown there
# is made up, and whoever uses that computer already controls the VM. The VM
# keeps the shares in two directories only root can create, and on Windows also
# at /mnt/<drive>, where the filesystem type tells it from an ordinary disk.
lux_is_docker_desktop_path() {
  case "$1" in
    /run/desktop/mnt/host/?*|/host_mnt/?*) return 0 ;;
    /mnt/[A-Za-z]/?*) ;;
    *) return 1 ;;
  esac
  _drive=${1#/mnt/}
  awk -v m="/mnt/${_drive%%/*}" \
    '$2 == m { t = $3 } END { exit !(t == "9p" || t == "drvfs") }' \
    "${2:-/proc/mounts}" 2>/dev/null
}

# How this shell may run a command for the owner of the current directory:
# direct, runuser, setpriv, desktop, or none.
lux_owner_mode() {
  if [ "$(id -u)" -ne 0 ]; then
    printf direct
    return 0
  fi
  _uid=$(lux_repo_owner_uid)
  case "$_uid" in
    0) printf direct; return 0 ;;
    ''|*[!0-9]*) printf none; return 0 ;;
  esac
  if [ -n "$(getent passwd "$_uid" 2>/dev/null || true)" ] && command -v runuser >/dev/null 2>&1; then
    printf runuser
  elif setpriv --reuid="$_uid" --regid="$_uid" --clear-groups true 2>/dev/null; then
    printf setpriv
  elif lux_is_docker_desktop_path "$(pwd -P)"; then
    printf desktop
  else
    printf none
  fi
}

# Fails with the reason when root has no way to act as the checkout owner.
lux_require_owner() {
  [ "$(lux_owner_mode)" = "none" ] || return 0
  echo "Error: this checkout belongs to uid $(lux_repo_owner_uid), and root cannot run git as that account here. Install util-linux (runuser or setpriv) on the Docker host, or run scripts/upgrade.sh as that account." >&2
  return 1
}

# Run a command as the checkout owner when this shell is root and the checkout
# is not. Anyone else runs it directly. Never falls back to root.
lux_as_owner() {
  _mode=$(lux_owner_mode)
  case "$_mode" in
    direct|desktop)
      "$@"
      return $?
      ;;
  esac
  lux_require_owner || return 126
  _uid=$(lux_repo_owner_uid)
  if [ "$_mode" = "runuser" ]; then
    _entry=$(getent passwd "$_uid")
    _home=$(printf '%s' "$_entry" | cut -d: -f6)
    runuser -u "${_entry%%:*}" -- env HOME="${_home:-/nonexistent}" "$@"
    return $?
  fi
  setpriv --reuid="$_uid" --regid="$_uid" --clear-groups env HOME=/nonexistent "$@"
}

# Older releases ran git as root here and left files the owner cannot replace.
# Hand back what git owns: the contents of .git, and the files and directories
# in the current commit. An untracked file is never touched. The commit is
# data from the owner, so runtime directories and files only root can read stay
# out even when it lists them. chown runs inside each file's own directory, so
# a path component swapped for a link cannot redirect it.
lux_restore_checkout_owner() {
  case "$(lux_owner_mode)" in
    runuser|setpriv) ;;
    *) return 0 ;;
  esac
  _uid=$(lux_repo_owner_uid)
  find .git -xdev -user 0 \( -type d -o -links 1 \) -execdir chown -h "$_uid" '{}' + 2>/dev/null || true
  _tracked=$(mktemp) || return 0
  # One path per line. A name with a line break in it is left alone.
  lux_as_owner git ls-tree -rtz --full-tree --name-only HEAD 2>/dev/null | tr '\n\000' '\001\n' > "$_tracked" || true
  if [ -s "$_tracked" ]; then
    _top=$(pwd -P)
    [ "$(stat -c %u .)" != "0" ] || chown -h "$_uid" . || true
    # shellcheck disable=SC2016
    find . -xdev -mindepth 1 \
      \( -path ./.git -o -path ./data -o -path ./ssh -o -path ./node_modules -o -path ./.next \
         -o -path ./docker/nginx/certificates -o -path './.env' -o -path './.env.local' \) -prune \
      -o -user 0 \( -type d -o -type l -o -links 1 -perm -004 \) -execdir sh -c '
        top=$1 tracked=$2 uid=$3
        shift 3
        here=$(pwd -P)
        case "$here" in
          "$top") rel="" ;;
          "$top"/*) rel="${here#"$top"/}/" ;;
          *) exit 0 ;;
        esac
        for name in "$@"; do
          name=${name#./}
          if grep -qxF -e "$rel$name" "$tracked"; then chown -h "$uid" "./$name"; fi
        done' sh "$_top" "$_tracked" "$_uid" '{}' + 2>/dev/null || true
  fi
  rm -f "$_tracked"
}

# lux_run_git <remote-url> -- <command...>
# For commands that contact the remote. Runs as the checkout owner and finds an
# SSH key for them. Restores nothing global: HOME and GIT_SSH_COMMAND are set
# only for the command.
lux_run_git() {
  _url=$1
  shift
  [ "${1:-}" = "--" ] && shift
  _host=$(lux_git_ssh_host "$_url")
  _owner=0
  [ "$(id -u)" -eq 0 ] && _owner=$(lux_repo_owner_uid)
  _entry=""
  [ "$_owner" = "0" ] || _entry=$(getent passwd "$_owner" 2>/dev/null || true)
  if [ -n "$_entry" ]; then
    _home=$(printf '%s' "$_entry" | cut -d: -f6)
    if [ -n "$_home" ] && lux_profile_has_key "$_home"; then
      _ssh="ssh -o BatchMode=yes -o ConnectTimeout=20 -o StrictHostKeyChecking=accept-new"
      if [ -f "$_home/.ssh/config" ]; then
        _ssh="$_ssh -F $(lux_git_shell_quote "$_home/.ssh/config")"
      fi
      lux_as_owner env GIT_TERMINAL_PROMPT=0 GIT_SSH_COMMAND="$_ssh" "$@"
      return $?
    fi
  fi
  _profile=""
  if [ -n "$_host" ]; then
    _profile=$(lux_ssh_profile_for_host "$_host" || true)
  fi
  _stage=""
  if [ -n "$_profile" ]; then
    _stage=$(lux_stage_ssh_home "$_profile") || _stage=""
  fi
  if [ -z "$_stage" ]; then
    lux_as_owner env GIT_TERMINAL_PROMPT=0 "$@"
    return $?
  fi
  _ssh="ssh -o BatchMode=yes -o ConnectTimeout=20 -o StrictHostKeyChecking=accept-new"
  if [ -f "$_stage/.ssh/config" ]; then
    _ssh="$_ssh -F $(lux_git_shell_quote "$_stage/.ssh/config")"
  fi
  [ "$_owner" = "0" ] || chown -R "$_owner" "$_stage" 2>/dev/null || true
  if lux_as_owner env HOME="$_stage" GIT_TERMINAL_PROMPT=0 GIT_SSH_COMMAND="$_ssh" "$@"; then
    _rc=0
  else
    _rc=$?
  fi
  rm -rf "$_stage"
  return $_rc
}
