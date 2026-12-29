die() {
  echo "lux-host: $*" >&2
  exit 2
}

is_login() {
  [[ "$1" =~ ^[a-z_][a-z0-9_-]{0,31}$ ]]
}

is_vmid() {
  [[ "$1" =~ ^[1-9][0-9]{0,8}$ ]]
}

is_node() {
  [[ "$1" =~ ^[A-Za-z0-9._-]{1,64}$ ]]
}

is_snap() {
  [[ "$1" =~ ^[A-Za-z0-9._-]{1,64}$ ]]
}

is_range_id() {
  [[ "$1" =~ ^[A-Za-z0-9_-]{1,64}$ ]]
}

is_uuid() {
  [[ "$1" =~ ^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$ ]]
}

# Absolute path, no newlines, no "..", no shell metacharacters.
is_abs_path() {
  local p="$1"
  [[ "$p" == /* ]] || return 1
  [[ "$p" != *$'\n'* && "$p" != *$'\r'* ]] || return 1
  [[ "$p" != *..* ]] || return 1
  [[ "$p" =~ ^/[A-Za-z0-9._/@+-]+$ ]] || return 1
  return 0
}

# Refuse paths that leave an allowed prefix through a symlink.
realpath_under() {
  local path="$1"
  local prefix="$2"
  local real
  if [[ -e "$path" || -L "$path" ]]; then
    real=$(realpath -m -- "$path") || die "cannot resolve $path"
  else
    local parent
    parent=$(dirname -- "$path")
    [[ -d "$parent" ]] || die "parent missing: $parent"
    real="$(realpath -m -- "$parent")/$(basename -- "$path")"
  fi
  [[ "$real" == "$prefix" || "$real" == "$prefix"/* ]] || die "path escapes $prefix"
  printf '%s' "$real"
}

assert_packer_path() {
  is_abs_path "$1" || die "bad path"
  [[ "$1" == /opt/ludus/packer/* ]] || die "path must be under /opt/ludus/packer"
  [[ "$1" != "/opt/ludus/packer" ]] || die "refusing packer root"
  realpath_under "$1" /opt/ludus/packer >/dev/null
}

assert_not_symlink() {
  if [[ -L "$1" ]]; then
    die "refusing symlink $1"
  fi
}

home_of() {
  local user="$1" home
  is_login "$user" || die "bad user"
  [[ "$user" != "root" ]] || die "refusing root"
  home=$(getent passwd "$user" | cut -d: -f6)
  [[ "$home" == "/home/$user" ]] || die "home for $user is not /home/$user"
  printf '%s' "$home"
}

reject_system_account() {
  local user="$1" uid
  is_login "$user" || die "bad user"
  case "$user" in
    root|daemon|bin|sys|sync|games|man|lp|mail|news|uucp|proxy|www-data|backup|list|irc|gnats|nobody|ludus)
      die "refusing account $user"
      ;;
  esac
  uid=$(id -u "$user" 2>/dev/null || true)
  [[ -n "$uid" ]] || die "no such user $user"
  [[ "$uid" -ge 1000 ]] || die "refusing uid $uid"
}

# For operations that hand the caller control of the account: a new password or
# a command. Membership in any of these groups is a route to root.
reject_privileged_account() {
  local user="$1" groups group
  reject_system_account "$user"
  groups=$(id -nG "$user" 2>/dev/null || true)
  for group in $groups; do
    case "$group" in
      sudo|wheel|docker|adm|root|disk|shadow|lxd|incus|incus-admin|libvirt) die "refusing privileged group $group" ;;
    esac
  done
}

B64_DIR=/run/lux-host-b64

b64_ensure_dir() {
  assert_not_symlink "$B64_DIR"
  if [[ -e "$B64_DIR" && ! -d "$B64_DIR" ]]; then
    die "b64 staging path is not a directory"
  fi
  install -d -m 0700 -o root -g root "$B64_DIR" || die "b64 staging dir"
  assert_not_symlink "$B64_DIR"
  local uid
  uid=$(stat -c %u -- "$B64_DIR" 2>/dev/null || true)
  [[ "$uid" == "0" ]] || die "b64 staging dir ownership"
  chmod 0700 "$B64_DIR" || die "b64 staging dir perms"
}

pvesh_path_ok() {
  local method="$1" path="$2"
  [[ "$path" != *..* ]] || return 1
  case "$method:$path" in
    get:/nodes|get:/pools/ADMIN|get:/version|get:/cluster/resources) return 0 ;;
  esac
  if [[ "$method" == "get" && "$path" =~ ^/nodes/[A-Za-z0-9._-]+/status$ ]]; then
    return 0
  fi
  if [[ "$path" =~ ^/nodes/[A-Za-z0-9._-]+/qemu/[1-9][0-9]{0,8}(/status/(current|start|stop|shutdown|reset)|/agent/network-get-interfaces|/spiceproxy|/vncproxy)?$ ]]; then
    case "$method" in
      get)
        [[ "$path" == */status/current || "$path" == */agent/network-get-interfaces || "$path" =~ ^/nodes/[^/]+/qemu/[0-9]+$ ]]
        return
        ;;
      create)
        [[ "$path" == */status/start || "$path" == */status/stop || "$path" == */status/shutdown || "$path" == */status/reset || "$path" == */spiceproxy || "$path" == */vncproxy ]]
        return
        ;;
      delete)
        [[ "$path" =~ ^/nodes/[^/]+/qemu/[0-9]+$ ]]
        return
        ;;
    esac
  fi
  return 1
}

cmd_pvesh() {
  local method="$1" path="$2"
  shift 2 || die "pvesh needs a method and path"
  [[ "$method" == "get" || "$method" == "create" || "$method" == "delete" ]] || die "pvesh method"
  pvesh_path_ok "$method" "$path" || die "pvesh path not allowed"
  local -a extra=()
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --output-format)
        [[ "${2:-}" == "json" ]] || die "output format"
        extra+=(--output-format json)
        shift 2
        ;;
      --skiplock)
        [[ "${2:-}" == "1" ]] || die "skiplock"
        extra+=(--skiplock 1)
        shift 2
        ;;
      --type)
        [[ "${2:-}" == "vm" || "${2:-}" == "node" ]] || die "type"
        extra+=(--type "$2")
        shift 2
        ;;
      --proxy)
        [[ "${2:-}" =~ ^http://[A-Za-z0-9._-]+:[0-9]{1,5}$ ]] || die "proxy"
        extra+=(--proxy "$2")
        shift 2
        ;;
      *)
        die "pvesh flag not allowed"
        ;;
    esac
  done
  exec pvesh "$method" "$path" "${extra[@]}"
}

cmd_qm_shutdown() {
  local id="$1"
  is_vmid "$id" || die "vmid"
  qm shutdown "$id" --timeout 90 --forceStop 1
}

