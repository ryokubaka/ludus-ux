#!/usr/bin/env bash
# LUX interactive setup — writes .env, SSH keys menu, Docker. From repo root:
#   bash scripts/quickstart.sh
#   bash scripts/quickstart.sh --full    # wizard only (no top prompt)
#   bash scripts/quickstart.sh --menu    # submenu only (needs .env)

set -e

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

if [[ ! -f docker-compose.yml ]]; then
  echo "Error: docker-compose.yml not found. Run this script from the ludus-ux repo root." >&2
  exit 1
fi

if [[ ! -f .env.example ]]; then
  echo "Error: .env.example not found in $ROOT" >&2
  exit 1
fi

if ! command -v python3 &>/dev/null; then
  echo "Error: python3 is required (used to write .env safely)." >&2
  exit 1
fi

# Compose: Docker Compose V2 plugin (docker compose) or legacy standalone (docker-compose).
lux_compose() {
  if docker compose version &>/dev/null 2>&1; then
    docker compose "$@"
  elif command -v docker-compose &>/dev/null && docker-compose version &>/dev/null 2>&1; then
    docker-compose "$@"
  else
    return 127
  fi
}

# Needed for full wizard and for the "Docker compose up" action only (individual actions skip this until selected).
lux_require_compose_tools() {
  # Docker CLI (Linux Engine or Windows/macOS Docker Desktop). Git Bash on Windows needs a new shell after install so PATH includes Docker.
  if ! command -v docker &>/dev/null; then
    echo "Error: docker was not found in PATH." >&2
    echo "" >&2
    echo "  Linux: install Docker Engine — https://docs.docker.com/engine/install/" >&2
    echo "         Add your user to the docker group if the daemon is permission-denied (then re-login)." >&2
    echo "" >&2
    echo "  Windows: install Docker Desktop — https://docs.docker.com/desktop/setup/install/windows-install/" >&2
    echo "           Start Docker Desktop, then open a new Git Bash or terminal so docker.exe is on PATH." >&2
    return 1
  fi

  if ! lux_compose version &>/dev/null; then
    echo "Error: Docker Compose is not available (tried 'docker compose' and 'docker-compose')." >&2
    echo "" >&2
    echo "  Linux: use the Compose V2 plugin with Docker Engine (often docker-compose-plugin package)," >&2
    echo "         or install standalone docker-compose and ensure it is on PATH." >&2
    echo "" >&2
    echo "  Windows: in Docker Desktop → Settings → General, enable \"Use Docker Compose V2\"." >&2
    echo "            Restart Docker Desktop; use a new shell and run: docker compose version" >&2
    return 1
  fi

  return 0
}

lux_usage() {
  cat <<USAGE
Usage: bash scripts/quickstart.sh [OPTIONS]

  (no options) Prompt: full setup vs individual actions
  --full, -f   Full interactive wizard (creates/overwrites .env, keys, GOAD, optional compose up)
  --menu, -m   Individual actions submenu (needs an existing .env)
  --help, -h   This help

Examples:
  bash scripts/quickstart.sh
  bash scripts/quickstart.sh --menu
USAGE
}

lux_print_banner() {
  echo "=== Ludus UX (LUX) quick start ==="
  echo ""
}

# Set KEY=VALUE in .env. Replaces the active line, or the first commented one.
set_kv() {
  export _LUX_K="$1" _LUX_V="$2"
  python3 - <<'PY'
import os, re
from pathlib import Path
key, val = os.environ["_LUX_K"], os.environ["_LUX_V"]
path = Path(".env")
lines = path.read_text(encoding="utf-8").splitlines(keepends=True)
out = []
seen = False
active = re.compile(r"^\s*(?:export\s+)?" + re.escape(key) + r"\s*=")
commented = re.compile(r"^\s*#\s*" + re.escape(key) + r"=")
pat = active if any(active.match(line) for line in lines) else commented
for line in lines:
    if pat.match(line) and not (seen and pat is commented):
        out.append(f"{key}={val}\n")
        seen = True
    else:
        out.append(line)
if not seen:
    if out and not out[-1].endswith("\n"):
        out[-1] = out[-1] + "\n"
    out.append(f"{key}={val}\n")
path.write_text("".join(out), encoding="utf-8")
PY
  unset _LUX_K _LUX_V
}

# Read KEY from .env in cwd. A commented "# KEY=value" line is not a setting.
lux_read_env_kv() {
  python3 - "$1" <<'PY'
import re, sys
from pathlib import Path
name = sys.argv[1]
path = Path(".env")
if not path.is_file():
    sys.exit(0)
pat = re.compile(r"^\s*(?:export\s+)?" + re.escape(name) + r"\s*=(.*)")
value = ""
for line in path.read_text(encoding="utf-8").splitlines():
    match = pat.match(line)
    if not match:
        continue
    # Same reading as Compose: a commented line is not set, the last one wins,
    # and " #" starts a comment outside quotes.
    raw = match.group(1)
    value = raw.strip()
    end = value.find(value[0], 1) if value[:1] in ("\"", "'") else -1
    value = value[1:end] if end > 0 else re.sub(r"\s+#.*$", "", raw).strip()
print(value)
PY
}

lux_require_env_for_actions() {
  if [[ ! -f .env ]]; then
    echo "Error: .env not found. Run full setup first:" >&2
    echo "  bash scripts/quickstart.sh --full" >&2
    return 1
  fi
}

lux_resolve_ssh_key_dir_from_env() {
  local skp
  skp="$(lux_read_env_kv SSH_KEY_PATH)"
  skp="${skp:-./ssh}"
  if [[ "$skp" == "ssh" ]]; then
    skp="./ssh"
  fi
  if [[ "$skp" == /* ]]; then
    KEY_DIR="$skp"
  else
    KEY_DIR="$ROOT/${skp#./}"
  fi
}

# Sets LUDUS_SSH_HOST, LUDUS_SSH_PORT (default 22), KEY_DIR from .env — use before remote SSH helpers.
lux_load_ludus_ssh_from_env() {
  lux_require_env_for_actions || return 1
  LUDUS_SSH_HOST="$(lux_read_env_kv LUDUS_SSH_HOST)"
  LUDUS_SSH_HOST="${LUDUS_SSH_HOST//[[:space:]]/}"
  LUDUS_SSH_PORT="$(lux_read_env_kv LUDUS_SSH_PORT)"
  LUDUS_SSH_PORT="${LUDUS_SSH_PORT:-22}"
  lux_resolve_ssh_key_dir_from_env
  if [[ -z "$LUDUS_SSH_HOST" ]]; then
    echo "Error: LUDUS_SSH_HOST is empty or missing in .env." >&2
    return 1
  fi
}

# Ensure sshpass exists locally (interactive install). LUX_QS_SSHPASS_STRICT=1: exit script if still missing after decline/install failure.
lux_ensure_sshpass_local_available() {
  local strict="${LUX_QS_SSHPASS_STRICT:-0}"
  if command -v sshpass &>/dev/null; then
    return 0
  fi
  echo "" >&2
  echo "sshpass is not installed. It is needed for scripted SSH using a password (non-interactively)." >&2
  read -r -p "Install sshpass now (uses apt/dnf/yum/brew/pacman if found)? [Y/n] " _ins_sshpass
  _ins_sshpass="${_ins_sshpass:-y}"
  local _lc
  _lc=$(printf '%s' "$_ins_sshpass" | tr '[:upper:]' '[:lower:]')
  if [[ "$_lc" != y* ]]; then
    echo "Skipped sshpass install." >&2
    if [[ "$strict" == "1" ]]; then
      echo "Cannot continue this step without sshpass. Use option 1 as root, option 2 (local key), or install sshpass and re-run." >&2
      exit 1
    fi
    return 1
  fi
  echo "Attempting to install sshpass…"
  set +e
  if command -v apt-get &>/dev/null; then
    sudo apt-get update -qq && sudo apt-get install -y sshpass
  elif command -v apt &>/dev/null; then
    sudo apt update -qq && sudo apt install -y sshpass
  elif command -v dnf &>/dev/null; then
    sudo dnf install -y sshpass
  elif command -v yum &>/dev/null; then
    sudo yum install -y sshpass
  elif command -v brew &>/dev/null; then
    brew install sshpass
  elif command -v pacman &>/dev/null; then
    sudo pacman -S --noconfirm sshpass 2>/dev/null || pacman -S --noconfirm sshpass
  else
    echo "No supported package manager found in PATH." >&2
  fi
  set -e

  if command -v sshpass &>/dev/null; then
    echo "sshpass is available."
    return 0
  fi

  echo "" >&2
  echo "sshpass is still missing. Install it manually, then re-run this script:" >&2
  echo "  Debian/Ubuntu: sudo apt install sshpass" >&2
  echo "  Fedora/RHEL:   sudo dnf install sshpass" >&2
  echo "  macOS:         brew install sshpass" >&2
  echo "  Windows:       WSL: sudo apt install sshpass — or MSYS2: pacman -S sshpass" >&2
  echo "Or use quickstart option 1 as root, option 2 with a local key file." >&2
  if [[ "$strict" == "1" ]]; then
    exit 1
  fi
  return 1
}

# Reuse across menu actions: .env PROXMOX_SSH_PASSWORD if set, else prompt once (not written to .env).
lux_acquire_session_ludus_ssh_password() {
  lux_require_env_for_actions || return 1
  if [[ -n "${LUX_SESSION_LUDUS_SSH_PW:-}" ]]; then
    return 0
  fi
  local pw ux hx
  pw="$(lux_read_env_kv PROXMOX_SSH_PASSWORD)"
  if [[ -n "$pw" ]]; then
    LUX_SESSION_LUDUS_SSH_PW="$pw"
    return 0
  fi
  ux="$(lux_read_env_kv PROXMOX_SSH_USER)"
  ux="${ux:-root}"
  hx="$(lux_read_env_kv LUDUS_SSH_HOST)"
  hx="${hx//[[:space:]]/}"
  echo "No PROXMOX_SSH_PASSWORD in .env — enter SSH password once (kept in memory for this script run only)." >&2
  if [[ -r /dev/tty ]]; then
    read -r -s -p "SSH password for ${ux}@${hx}: " pw </dev/tty
    echo >/dev/tty || true
  else
    read -r -s -p "SSH password for ${ux}@${hx}: " pw
    echo >&2
  fi
  if [[ -z "$pw" ]]; then
    echo "Error: empty password." >&2
    return 1
  fi
  LUX_SESSION_LUDUS_SSH_PW="$pw"
}

# Feed bash -s on stdin to user@host on Ludus (password via sshpass only; no key probe).
lux_ludus_ssh_remote_bash_sshpass() {
  local uh="$1"
  lux_load_ludus_ssh_from_env || return 1
  lux_ensure_sshpass_local_available || return 1
  lux_acquire_session_ludus_ssh_password || return 1
  local script
  script="$(cat)"
  local -a BASE=( -o StrictHostKeyChecking=accept-new -p "$LUDUS_SSH_PORT" )
  printf '%s\n' "$script" | SSHPASS="$LUX_SESSION_LUDUS_SSH_PW" sshpass -e ssh "${BASE[@]}" -o PreferredAuthentications=password -o PubkeyAuthentication=no "$uh" 'bash -s'
}

lux_ensure_remote_sudo_for_goad() {
  local uh

  lux_load_ludus_ssh_from_env || return 1

  uh="$(lux_read_env_kv PROXMOX_SSH_USER)"
  uh="${uh:-root}"
  uh="${uh}@${LUDUS_SSH_HOST}"

  echo "Checking ${uh} for 'sudo' (GOAD runs commands with sudo)…"
  local check_script install_script
  check_script="$(cat <<'EOS'
set -euo pipefail
command -v sudo >/dev/null 2>&1
EOS
)"

  install_script="$(cat <<'EOS'
set -euo pipefail
if command -v sudo >/dev/null 2>&1; then
  exit 0
fi
if [[ "$(id -u)" -ne 0 ]]; then
  echo "[quickstart] Remote SSH user is non-root — install sudo on the Ludus host yourself if GOAD fails." >&2
  exit 0
fi
export DEBIAN_FRONTEND=noninteractive
if command -v apt-get >/dev/null 2>&1; then
  apt-get update -qq && apt-get install -y sudo
elif command -v apt >/dev/null 2>&1; then
  apt update -qq && apt install -y sudo
elif command -v dnf >/dev/null 2>&1; then
  dnf install -y sudo
elif command -v yum >/dev/null 2>&1; then
  yum install -y sudo
else
  echo "[quickstart] No apt/apt-get/dnf/yum on remote — install sudo manually if you use GOAD." >&2
  exit 1
fi
EOS
)"

  printf '%s\n' "$check_script" | lux_ludus_ssh_remote_bash_sshpass "$uh" && {
    echo "sudo is available on Ludus SSH host."
    return 0
  }

  echo "Installing sudo on Ludus SSH host…"
  if printf '%s\n' "$install_script" | lux_ludus_ssh_remote_bash_sshpass "$uh"; then
    printf '%s\n' "$check_script" | lux_ludus_ssh_remote_bash_sshpass "$uh" && echo "sudo installed and verified." && return 0
    echo "[quickstart] sudo install ran but verification failed — check SSH and APT on the Ludus host." >&2
    return 1
  fi
  echo "[quickstart] Password SSH failed (wrong password, host down, or sshd policy). Fix PROXMOX_SSH_PASSWORD / network and retry." >&2
  return 1
}

# One-line base64 pubkey for lux_ssh_remote_authorized_keys_body. stderr on failure.
# Unreadable keys (wrong owner after scp, mode 600) → try ssh-keygen, then sudo ssh-keygen.
lux_openssh_pubkey_b64_from_private() {
  local key_file="$1"
  local pub_tmp b64

  if ! command -v ssh-keygen &>/dev/null; then
    echo "ssh-keygen not found; cannot derive public key." >&2
    return 1
  fi

  pub_tmp=$(mktemp)
  if ssh-keygen -y -f "$key_file" >"$pub_tmp" 2>/dev/null; then
    :
  else
    rm -f "$pub_tmp"
    pub_tmp=$(mktemp)
    if command -v sudo &>/dev/null && sudo ssh-keygen -y -f "$key_file" >"$pub_tmp" 2>/dev/null; then
      if [[ ! -r "$key_file" ]]; then
        echo "[quickstart] Used sudo ssh-keygen (your user couldn't read $key_file). Persist for Docker:" >&2
        echo "  sudo chown $(id -un):$(id -gn) -- \"$key_file\" && chmod 600 -- \"$key_file\"" >&2
      fi
    else
      rm -f "$pub_tmp"
      echo "Could not derive pubkey from $key_file." >&2
      if [[ ! -r "$key_file" ]]; then
        echo "Other-uid + mode 600 is common after copying from Ludus." >&2
        echo "  sudo chown $(id -un):$(id -gn) -- \"$key_file\" && chmod 600 -- \"$key_file\"" >&2
      else
        echo "If passphrase-protected, set PROXMOX_SSH_KEY_PASSPHRASE (.env.example / docs/environment.md)." >&2
      fi
      return 1
    fi
  fi

  export _LUX_PUB_TMP="$pub_tmp"
  b64=$(python3 -c "import base64, os; print(base64.b64encode(open(os.environ['_LUX_PUB_TMP'], 'rb').read()).decode())")
  unset _LUX_PUB_TMP
  rm -f "$pub_tmp"
  printf '%s\n' "$b64"
}

# The container user owns ./ssh/id_rsa after a previous run (mode 600). scp opens
# that path for writing and fails. The directory is ours, so unlink it first.
lux_clear_local_private_key() {
  local dest="$KEY_DIR/id_rsa"
  [[ -e "$dest" ]] || return 0
  if rm -f -- "$dest"; then
    return 0
  fi
  echo "[quickstart] Could not replace $dest. Remove it, then run this step again:" >&2
  echo "  rm -f -- \"$dest\"" >&2
  return 1
}

# ./ssh is mounted read-only. The image user comes from .env LUX_UID/LUX_GID
# (compose build args). The entrypoint does not chown keys. After pubkey setup,
# make id_rsa readable by that pair when the uid is not already a host account.
lux_prepare_container_ssh_key() {
  local key_file lux_uid lux_gid owner
  lux_resolve_ssh_key_dir_from_env 2>/dev/null || true
  if [[ -z "${KEY_DIR:-}" ]]; then
    return 0
  fi
  key_file="$KEY_DIR/id_rsa"
  [[ -f "$key_file" ]] || return 0
  lux_uid="${LUX_UID:-}"
  lux_gid="${LUX_GID:-}"
  if [[ -z "$lux_uid" ]]; then
    lux_uid="$(lux_read_env_kv LUX_UID)"
  fi
  if [[ -z "$lux_gid" ]]; then
    lux_gid="$(lux_read_env_kv LUX_GID)"
  fi
  lux_uid="${lux_uid:-64532}"
  lux_gid="${lux_gid:-64532}"
  if [[ ! "$lux_uid" =~ ^[0-9]+$ || ! "$lux_gid" =~ ^[0-9]+$ ]]; then
    echo "[quickstart] LUX_UID and LUX_GID must be numeric. Leaving $key_file unchanged." >&2
    return 0
  fi
  if [[ "$(uname -s)" == "Darwin" ]]; then
    # Docker Desktop maps bind-mounted files to the container user. Giving the
    # key away here would only lock the person running this out of it.
    return 0
  fi
  if getent passwd "$lux_uid" >/dev/null 2>&1; then
    echo "[quickstart] uid $lux_uid is already an account on this host. Leaving $key_file unchanged." >&2
    echo "[quickstart] Set an unused LUX_UID and LUX_GID in .env, then rebuild: docker compose up -d --build" >&2
    return 0
  fi
  owner="$(stat -c '%u' "$key_file" 2>/dev/null || echo "")"
  if [[ "$owner" == "$lux_uid" ]]; then
    return 0
  fi
  echo "Making $key_file readable by the LUX container user (uid $lux_uid, gid $lux_gid)."
  if sudo chown "$lux_uid:$lux_gid" -- "$key_file" && sudo chmod 600 -- "$key_file"; then
    echo "Key owner is uid $lux_uid, gid $lux_gid."
    return 0
  fi
  echo "[quickstart] Could not change key ownership. Host key auth will fail until you run:" >&2
  echo "  sudo chown $lux_uid:$lux_gid -- \"$key_file\" && sudo chmod 600 -- \"$key_file\"" >&2
  return 0
}

# Ensure sshd will accept this private key: append the derived pubkey to that account's authorized_keys.
# Tries BatchMode + -i key first; if that fails, optional one-shot SSH password + sshpass.
lux_ssh_remote_authorized_keys_body() {
  local b64="$1"
  cat <<REMOTE
set -euo pipefail
PUB=\$(printf '%s' '$b64' | base64 -d | tr -d '\r')
mkdir -p "\$HOME/.ssh"
chmod 700 "\$HOME/.ssh"
touch "\$HOME/.ssh/authorized_keys"
chmod 600 "\$HOME/.ssh/authorized_keys"
grep -qxF "\$PUB" "\$HOME/.ssh/authorized_keys" || printf '%s\n' "\$PUB" >> "\$HOME/.ssh/authorized_keys"
REMOTE
}

lux_ssh_append_pubkey_remote() {
  local b64="$1"
  shift
  lux_ssh_remote_authorized_keys_body "$b64" | ssh "$@" 'bash -s'
}

lux_install_pubkey_for_root_ssh() {
  local key_file="$1" host="$2" port="$3" remote_user="${4:-root}"
  local -a BASE=( -o StrictHostKeyChecking=accept-new -p "$port" )

  if [[ ! "$remote_user" =~ ^[a-z_][a-z0-9_-]*$ ]]; then
    echo "Skipping authorized_keys auto-setup (username must be a plain Linux account). See docs/ssh-and-auth.md."
    return 0
  fi

  local b64
  if ! b64="$(lux_openssh_pubkey_b64_from_private "$key_file")"; then
    return 0
  fi

  echo "Ensuring ${remote_user}@${host} accepts this key (authorized_keys)…"

  if lux_ssh_append_pubkey_remote "$b64" "${BASE[@]}" -o BatchMode=yes -i "$key_file" "${remote_user}@${host}"; then
    echo "authorized_keys OK — key login should work for LUX."
    return 0
  fi

  echo "Pubkey not authorized yet (or passphrase required). One-shot SSH password can append the pubkey."

  local LUX_AK_PW=""
  read -r -s -p "SSH password for ${remote_user}@${host} (Enter to skip manual step): " LUX_AK_PW
  echo
  if [[ -z "$LUX_AK_PW" ]]; then
    echo "Skipped. Append pubkey manually — docs/ssh-and-auth.md."
    unset LUX_AK_PW
    return 0
  fi

  if ! lux_ensure_sshpass_local_available; then
    unset LUX_AK_PW
    return 0
  fi
  if lux_ssh_remote_authorized_keys_body "$b64" | SSHPASS="$LUX_AK_PW" sshpass -e ssh "${BASE[@]}" -o PreferredAuthentications=password -o PubkeyAuthentication=no "${remote_user}@${host}" 'bash -s'; then
    unset LUX_AK_PW
    if lux_ssh_append_pubkey_remote "$b64" "${BASE[@]}" -o BatchMode=yes -i "$key_file" "${remote_user}@${host}"; then
      echo "authorized_keys updated — verified key login."
    else
      echo "Pubkey appended but key login still fails (passphrase, PermitRootLogin, or wrong key); check docs/ssh-and-auth.md."
    fi
    return 0
  fi

  unset LUX_AK_PW
  echo "Password SSH failed; authorized_keys unchanged. See docs/ssh-and-auth.md." >&2
  return 0
}

lux_action_docker_up_build() {
  if ! lux_require_compose_tools; then
    return 1
  fi
  lux_require_env_for_actions || return 1
  local profiles cfile
  profiles="$(lux_read_env_kv COMPOSE_PROFILES)"
  cfile="$(lux_read_env_kv COMPOSE_FILE)"
  if [[ -n "$profiles" ]]; then
    echo "Using COMPOSE_PROFILES=${profiles} from .env"
  fi
  if [[ -n "$cfile" ]]; then
    echo "Using COMPOSE_FILE=${cfile} from .env"
  fi
  lux_prepare_container_ssh_key
  lux_compose up -d --build
  lux_store_pending_update_key
  echo ""
  echo "Compose stack updated."
}

lux_action_print_ssh_env_hints() {
  lux_require_env_for_actions || return 1
  lux_resolve_ssh_key_dir_from_env
  local pw ip
  echo ""
  echo "Useful entries from .env:"
  printf '  %-26s %s\n' LUDUS_SSH_HOST "$(lux_read_env_kv LUDUS_SSH_HOST)"
  printf '  %-26s %s\n' LUDUS_SSH_PORT "$(lux_read_env_kv LUDUS_SSH_PORT)"
  ip="$(lux_read_env_kv LUDUS_SERVER_IP)"
  [[ -n "$ip" ]] && printf '  %-26s %s\n' LUDUS_SERVER_IP "$ip"
  printf '  %-26s %s\n' SSH_KEY_PATH "$(lux_read_env_kv SSH_KEY_PATH)"
  printf '  %-26s %s\n' "resolved KEY_DIR" "$KEY_DIR"
  if [[ -f "$KEY_DIR/id_rsa" ]]; then
    printf '  %-26s %s\n' "SSH private key" "${KEY_DIR}/id_rsa (present)"
  else
    printf '  %-26s %s\n' "SSH private key" "${KEY_DIR}/id_rsa (missing)"
  fi
  printf '  %-26s %s\n' PROXMOX_SSH_USER "$(lux_read_env_kv PROXMOX_SSH_USER)"
  pw="$(lux_read_env_kv PROXMOX_SSH_PASSWORD)"
  if [[ -n "$pw" ]]; then
    printf '  %-26s %s\n' PROXMOX_SSH_PASSWORD "(set, hidden)"
  else
    printf '  %-26s %s\n' PROXMOX_SSH_PASSWORD "(empty)"
  fi
  printf '  %-26s %s\n' GOAD_PATH "$(lux_read_env_kv GOAD_PATH)"
  printf '  %-26s %s\n' ENABLE_GOAD "$(lux_read_env_kv ENABLE_GOAD)"
  echo ""
}


# Key written to the host but not yet to the LUX database.
LUX_PENDING_UPDATE_KEY=""

lux_host_data_dir() {
  local dir="${DATA_DIR:-}"
  if [[ -z "$dir" ]]; then
    dir="$(lux_read_env_kv DATA_DIR)"
  fi
  dir="${dir:-./data}"
  if [[ "$dir" != /* ]]; then
    dir="$ROOT/${dir#./}"
  fi
  printf '%s' "$dir"
}

# The running LUX container owns the database and has the Node version for it.
lux_record_key_in_container() {
  local key="$1" cid
  cid="$(lux_compose ps -q ludus-ux 2>/dev/null)" || return 1
  [[ -n "$cid" ]] || return 1
  printf '%s' "$key" | docker exec -i -u nextjs "$cid" \
    node scripts/lux-host/record-update-key.mjs >/dev/null 2>&1
}

lux_container_has_secret() {
  local want="$1" cid
  cid="$(lux_compose ps -q ludus-ux 2>/dev/null)" || return 1
  [[ -n "$cid" ]] || return 1
  [[ "$(docker exec "$cid" printenv APP_SECRET 2>/dev/null)" == "$want" ]]
}

# Store the update key the way Settings does: AES-GCM in the SQLite settings table.
# The key is stdin, never argv. APP_SECRET matches the container (`.env`, else the compose default).
# Host Node works when it has node:sqlite (22.5+) and may write the database,
# which belongs to the container user after the first start.
lux_record_host_update_key() {
  local key="$1"
  local secret
  secret="$(lux_read_env_kv APP_SECRET)"
  if [[ -z "$secret" ]]; then
    secret="change-me-in-production"
  fi
  if command -v node >/dev/null 2>&1 &&
    printf '%s' "$key" | APP_SECRET="$secret" DATA_DIR="$(lux_host_data_dir)" \
      node "$ROOT/scripts/lux-host/record-update-key.mjs" 2>/dev/null; then
    return 0
  fi
  # A container that is about to be recreated still has the old APP_SECRET. What
  # it stores now, the new one cannot read. Leave the key pending instead.
  lux_container_has_secret "$secret" || return 1
  lux_record_key_in_container "$key"
}

# Call after `compose up`. The container needs a moment before exec works.
lux_store_pending_update_key() {
  [[ -n "$LUX_PENDING_UPDATE_KEY" ]] || return 0
  local tries="${LUX_QS_KEY_TRIES:-30}" i
  for ((i = 0; i < tries; i++)); do
    if lux_record_key_in_container "$LUX_PENDING_UPDATE_KEY"; then
      LUX_PENDING_UPDATE_KEY=""
      echo "Stored the lux-host update key in LUX."
      return 0
    fi
    sleep 2
  done
  echo "The lux-host update key was not stored. The one-time Settings lux-host install is required for the SSH fallback." >&2
  return 0
}

# Offer a sudoers drop-in for a non-root PROXMOX_SSH_USER.
# Grants passwordless sudo for /usr/local/sbin/lux-host only — not ALL.
lux_offer_scoped_host_sudo() {
  local target_user="$1"
  target_user="${target_user:-}"
  if [[ -z "$target_user" || "$target_user" == "root" ]]; then
    echo "PROXMOX_SSH_USER is root. Host writes do not use sudo."
    return 0
  fi
  if [[ ! "$target_user" =~ ^[a-z_][a-z0-9_-]*$ ]]; then
    echo "Not installing sudoers: PROXMOX_SSH_USER must be a plain Linux username." >&2
    return 1
  fi

  local helper_src="$ROOT/scripts/lux-host/lux-host"
  local sudoers_src="$ROOT/scripts/lux-host/sudoers.in"
  if [[ ! -f "$helper_src" || ! -f "$sudoers_src" ]]; then
    echo "Missing $helper_src or $sudoers_src." >&2
    return 1
  fi

  echo ""
  echo "PROXMOX_SSH_USER is ${target_user}, not root."
  echo "LUX runs host writes with: sudo -n /usr/local/sbin/lux-host"
  echo "That helper covers template directories, chown, pvesh, qm, and chpasswd."
  echo "The sudoers rule allows only that helper. It does not grant every sudo command."
  read -r -p "Install this sudoers rule for ${target_user}? [Y/n] " install_sudo
  install_sudo="${install_sudo:-y}"
  if [[ ! "$install_sudo" =~ ^[Yy] ]]; then
    echo "Skipped. Add the rule yourself — docs/ssh-and-auth.md."
    return 0
  fi

  lux_load_ludus_ssh_from_env || return 1
  local helper_b64 sudoers_b64
  helper_b64="$(python3 -c 'import base64,sys; print(base64.b64encode(open(sys.argv[1],"rb").read().replace(b"\r\n", b"\n").replace(b"\r", b"\n")).decode())' "$helper_src")"
  sudoers_b64="$(python3 -c 'import base64,sys; data=open(sys.argv[1],encoding="utf-8").read().replace("\r\n","\n").replace("\r","\n"); data=data.replace("__LUX_SSH_USER__", sys.argv[2]); print(base64.b64encode(data.encode()).decode())' "$sudoers_src" "$target_user")"

  local -a SSH_BASE=( -o StrictHostKeyChecking=accept-new -p "$LUDUS_SSH_PORT" )
  local remote="${target_user}@${LUDUS_SSH_HOST}"
  local update_key install_body install_cmd wrote_key=0
  update_key="$(python3 -c 'import secrets; print(secrets.token_hex(32))')"
  # helper base64, sudoers base64, then the update key. None of these go on the command line.
  install_body="$(cat <<'EOS'
set -euo pipefail
umask 077
IFS= read -r helper_b64
IFS= read -r sudoers_b64
printf '%s' "$helper_b64" | base64 -d > /usr/local/sbin/lux-host
chown root:root /usr/local/sbin/lux-host
chmod 755 /usr/local/sbin/lux-host
tmp="$(mktemp)"
printf '%s' "$sudoers_b64" | base64 -d > "$tmp"
visudo -cf "$tmp"
install -o root -g root -m 440 "$tmp" /etc/sudoers.d/lux-host
rm -f "$tmp"
key=$(cat)
key="${key//$'\r'/}"
key="${key//$'\n'/}"
[[ "$key" =~ ^[0-9a-f]{64}$ ]]
printf '%s' "$key" > /etc/lux-host.update-key
chown root:root /etc/lux-host.update-key
chmod 600 /etc/lux-host.update-key
EOS
)"
  install_cmd="bash -c $(printf '%q' "$install_body")"
  lux_send_install() {
    printf '%s\n%s\n%s' "$helper_b64" "$sudoers_b64" "$update_key"
  }

  local ssh_mode="none"
  if [[ -s "$KEY_DIR/id_rsa" ]] && ssh "${SSH_BASE[@]}" -o BatchMode=yes -i "$KEY_DIR/id_rsa" "$remote" true; then
    ssh_mode="key"
  else
    local ssh_pw
    ssh_pw="$(lux_read_env_kv PROXMOX_SSH_PASSWORD)"
    if [[ -n "$ssh_pw" ]] && lux_ensure_sshpass_local_available; then
      if SSHPASS="$ssh_pw" sshpass -e ssh "${SSH_BASE[@]}" -o PreferredAuthentications=password -o PubkeyAuthentication=no "$remote" true; then
        ssh_mode="password"
      fi
    fi
    unset ssh_pw
  fi
  if [[ "$ssh_mode" == "none" ]]; then
    echo "Cannot SSH as ${remote}. Install the rule by hand — docs/ssh-and-auth.md." >&2
    return 1
  fi

  lux_ssh_as_target() {
    if [[ "$ssh_mode" == "key" ]]; then
      ssh "${SSH_BASE[@]}" -o BatchMode=yes -i "$KEY_DIR/id_rsa" "$remote" "$@"
      return
    fi
    local pw
    pw="$(lux_read_env_kv PROXMOX_SSH_PASSWORD)"
    SSHPASS="$pw" sshpass -e ssh "${SSH_BASE[@]}" -o PreferredAuthentications=password -o PubkeyAuthentication=no "$remote" "$@"
  }

  echo "Installing /usr/local/sbin/lux-host and /etc/sudoers.d/lux-host on ${remote}…"
  # Version 2 and later take a self-update only when it is signed with the key
  # that LUX stores, which this script does not have.
  local installed_version needs_signature=0
  installed_version="$(lux_ssh_as_target "sudo -n /usr/local/sbin/lux-host version" 2>/dev/null || true)"
  if [[ "$installed_version" =~ ^[0-9]+$ && "$installed_version" -ge 2 ]]; then
    needs_signature=1
  fi
  if lux_ssh_as_target "test \"\$(id -u)\" -eq 0"; then
    if ! lux_send_install | lux_ssh_as_target "$install_cmd"; then
      echo "sudoers install failed. See docs/ssh-and-auth.md." >&2
      return 1
    fi
    wrote_key=1
  elif [[ "$needs_signature" -eq 1 ]] && ! lux_ssh_as_target "sudo -n true"; then
    echo "lux-host is already installed. LUX keeps it up to date by itself."
    echo "To replace it and its key now, enter a sudo password. Press Enter to keep it."
    local sudo_pw=""
    read -r -s -p "sudo password for ${target_user} on ${LUDUS_SSH_HOST} (used once to write the rule): " sudo_pw
    echo
    if [[ -z "$sudo_pw" ]]; then
      echo "Kept the installed helper."
      return 0
    fi
    if ! { printf '%s\n' "$sudo_pw"; lux_send_install; } | lux_ssh_as_target "sudo -S -p '' $install_cmd"; then
      unset sudo_pw
      echo "sudoers install failed. See docs/ssh-and-auth.md." >&2
      return 1
    fi
    unset sudo_pw
    wrote_key=1
  elif [[ "$needs_signature" -eq 0 ]] && lux_ssh_as_target "sudo -n /usr/local/sbin/lux-host true"; then
    if ! lux_send_install | lux_ssh_as_target "sudo -n /usr/local/sbin/lux-host self-update"; then
      echo "sudoers install failed. See docs/ssh-and-auth.md." >&2
      return 1
    fi
  elif lux_ssh_as_target "sudo -n true"; then
    echo "This account already has passwordless sudo for all commands. Installing the helper anyway."
    if ! lux_send_install | lux_ssh_as_target "sudo -n $install_cmd"; then
      echo "sudoers install failed. See docs/ssh-and-auth.md." >&2
      return 1
    fi
    wrote_key=1
  else
    local sudo_pw=""
    read -r -s -p "sudo password for ${target_user} on ${LUDUS_SSH_HOST} (used once to write the rule): " sudo_pw
    echo
    if [[ -z "$sudo_pw" ]]; then
      echo "Skipped. No sudo password, so the rule was not installed." >&2
      return 0
    fi
    if ! { printf '%s\n' "$sudo_pw"; lux_send_install; } | lux_ssh_as_target "sudo -S -p '' $install_cmd"; then
      unset sudo_pw
      echo "sudoers install failed. See docs/ssh-and-auth.md." >&2
      return 1
    fi
    unset sudo_pw
    wrote_key=1
  fi

  if lux_ssh_as_target "sudo -n /usr/local/sbin/lux-host id" | grep -qx 0; then
    if [[ "$wrote_key" -eq 1 ]]; then
      LUX_PENDING_UPDATE_KEY=""
      if ! lux_record_host_update_key "$update_key"; then
        LUX_PENDING_UPDATE_KEY="$update_key"
        echo "The update key is stored in LUX once its container runs (docker compose up in this script)."
      fi
    fi
    echo "Installed. ${target_user} can run sudo -n /usr/local/sbin/lux-host. Other sudo commands still need a password."
    return 0
  fi
  echo "Helper installed but 'sudo -n /usr/local/sbin/lux-host id' did not return 0. Check /etc/sudoers.d/lux-host." >&2
  return 1
}

lux_valid_host_ssh_user() {
  [[ "$1" =~ ^[a-z_][a-z0-9_-]{0,31}$ ]]
}

# Root key setup, or a non-root account plus lux-host. Sets LUX_HOST_SSH_USER.
lux_choose_host_ssh_account() {
  echo ""
  echo "Ludus host SSH for LUX (pvesh, templates, admin tunnel):"
  echo "  1) Root — copy root's private key and authorize it"
  echo "  2) Non-root user — copy that user's key, authorize it, and install lux-host"
  local choice name
  read -r -p "Choose [1/2] [1]: " choice
  choice="${choice:-1}"
  case "$choice" in
    1)
      LUX_HOST_SSH_USER="root"
      ;;
    2)
      read -r -p "Linux username on the Ludus host: " name
      name="${name//[[:space:]]/}"
      if [[ "$name" == "root" || ! "$name" =~ ^[a-z_][a-z0-9_-]{0,31}$ ]]; then
        echo "Need a plain Linux username other than root." >&2
        return 1
      fi
      LUX_HOST_SSH_USER="$name"
      ;;
    *)
      echo "Invalid choice." >&2
      return 1
      ;;
  esac
}

# Needs LUDUS_SSH_HOST, LUDUS_SSH_PORT, KEY_DIR, and LUX_HOST_SSH_USER.
# Writes PROXMOX_SSH_USER, the key or password, and authorized_keys.
# A non-root account is then offered lux-host.
lux_configure_host_ssh() {
  local target="${LUX_HOST_SSH_USER:-}"
  if ! lux_valid_host_ssh_user "$target"; then
    echo "Host SSH user must be a plain Linux username." >&2
    return 1
  fi
  local default_remote_key="/root/.ssh/id_rsa"
  if [[ "$target" != "root" ]]; then
    default_remote_key="/home/${target}/.ssh/id_rsa"
  fi
  local root_ssh_key_auth=0
  local auth_choice _existing_key=0

  echo ""
  if [[ "$target" == "root" ]]; then
    echo "Root SSH key for ${LUDUS_SSH_HOST}:"
    echo "  1) Fetch the private key from the Ludus host (scp as root; another user can read /root/ with sudo)"
  else
    echo "SSH key for ${target}@${LUDUS_SSH_HOST}. lux-host is installed after the key is in place."
    echo "  1) Fetch ${target}'s private key from the Ludus host"
  fi
  echo "  2) Copy from a file already on this machine"
  echo "  3) Use password only (PROXMOX_SSH_PASSWORD)"
  if [[ -s "$KEY_DIR/id_rsa" ]] && grep -qE 'BEGIN.*PRIVATE KEY' "$KEY_DIR/id_rsa" 2>/dev/null; then
    _existing_key=1
    echo "  4) Keep existing private key at $KEY_DIR/id_rsa"
    read -r -p "Choose [1/2/3/4] [4]: " auth_choice
    auth_choice="${auth_choice:-4}"
  else
    read -r -p "Choose [1/2/3] [1]: " auth_choice
    auth_choice="${auth_choice:-1}"
  fi

  case "$auth_choice" in
    4)
      if [[ "$_existing_key" != "1" ]]; then
        echo "Error: no usable private key at $KEY_DIR/id_rsa — pick 1, 2, or 3." >&2
        return 1
      fi
      echo "Keeping existing key: $KEY_DIR/id_rsa"
      chmod 600 "$KEY_DIR/id_rsa" 2>/dev/null || true
      lux_install_pubkey_for_root_ssh "$KEY_DIR/id_rsa" "$LUDUS_SSH_HOST" "$LUDUS_SSH_PORT" "$target"
      set_kv "PROXMOX_SSH_USER" "$target"
      set_kv "PROXMOX_SSH_KEY_PATH" "/app/ssh/id_rsa"
      root_ssh_key_auth=1
      ;;
    1)
      local scp_user remote_key remote_q
      read -r -p "SSH user on the Ludus host to connect as [${target}]: " scp_user
      scp_user="${scp_user:-$target}"
      read -r -p "Remote private key path [${default_remote_key}]: " remote_key
      remote_key="${remote_key:-$default_remote_key}"
      local -a SSH_BASE=( -o StrictHostKeyChecking=accept-new -p "$LUDUS_SSH_PORT" )
      remote_q=$(printf '%q' "$remote_key")
      lux_clear_local_private_key || return 1
      if [[ "$scp_user" == "root" ]]; then
        echo "Running: scp -P $LUDUS_SSH_PORT ${scp_user}@${LUDUS_SSH_HOST}:${remote_key} -> $KEY_DIR/id_rsa"
        if ! scp -o StrictHostKeyChecking=accept-new -P "$LUDUS_SSH_PORT" \
            "${scp_user}@${LUDUS_SSH_HOST}:${remote_key}" "$KEY_DIR/id_rsa"; then
          echo "scp failed. Place id_rsa manually under $KEY_DIR and run: docker compose up -d --build (or docker-compose)" >&2
          return 1
        fi
      elif [[ "$remote_key" == /root/* ]]; then
        local -a SSH_BATCH=( "${SSH_BASE[@]}" -o BatchMode=yes )
        local -a SSH_PASS_ONLY=( "${SSH_BASE[@]}" -o PreferredAuthentications=password -o PubkeyAuthentication=no )
        key_ok() { [[ -s "$KEY_DIR/id_rsa" ]] && grep -qE 'BEGIN.*PRIVATE KEY' "$KEY_DIR/id_rsa"; }

        rm -f "$KEY_DIR/id_rsa"
        echo "Non-root cannot scp under /root/. Trying automated fetch…"
        local fetched=""

        if ssh "${SSH_BATCH[@]}" "${scp_user}@${LUDUS_SSH_HOST}" "sudo -n cat -- $remote_q" >"$KEY_DIR/id_rsa" 2>/dev/null && key_ok; then
          echo "OK — SSH key auth + passwordless sudo (NOPASSWD)."
          fetched=1
        else
          rm -f "$KEY_DIR/id_rsa"
          LUX_QS_SSHPASS_STRICT=1 lux_ensure_sshpass_local_available

          local LUX_SSH_PW LUX_SUDO_PW errf
          read -r -s -p "SSH password for ${scp_user}@${LUDUS_SSH_HOST}: " LUX_SSH_PW
          echo
          if [[ -z "$LUX_SSH_PW" ]]; then
            echo "Error: empty SSH password." >&2
            return 1
          fi

          errf=$(mktemp)
          if printf '\n' | SSHPASS="$LUX_SSH_PW" sshpass -e ssh "${SSH_PASS_ONLY[@]}" "${scp_user}@${LUDUS_SSH_HOST}" \
              "sudo -n cat -- $remote_q" >"$KEY_DIR/id_rsa" 2>"$errf" && key_ok; then
            echo "OK — password SSH + passwordless sudo (NOPASSWD)."
            fetched=1
          else
            rm -f "$KEY_DIR/id_rsa"
            read -r -s -p "sudo password on server [Enter if same as SSH]: " LUX_SUDO_PW
            echo
            LUX_SUDO_PW="${LUX_SUDO_PW:-$LUX_SSH_PW}"
            if printf '%s\n' "$LUX_SUDO_PW" | SSHPASS="$LUX_SSH_PW" sshpass -e ssh "${SSH_PASS_ONLY[@]}" "${scp_user}@${LUDUS_SSH_HOST}" \
                "sudo -S cat -- $remote_q" >"$KEY_DIR/id_rsa" 2>"$errf" && key_ok; then
              echo "OK — password SSH + sudo -S (non-interactive)."
              fetched=1
            else
              echo "Automated fetch failed. Remote said:" >&2
              cat "$errf" >&2
              rm -f "$errf"
              unset LUX_SSH_PW LUX_SUDO_PW
              echo "Check SSH/sudo passwords and that $remote_key exists. Or use option 1 as root / option 2." >&2
              return 1
            fi
          fi
          rm -f "$errf"
          unset LUX_SSH_PW LUX_SUDO_PW
        fi

        if [[ -z "$fetched" ]]; then
          echo "Internal error: fetch flag not set." >&2
          return 1
        fi
      else
        echo "Running: scp -P $LUDUS_SSH_PORT ${scp_user}@${LUDUS_SSH_HOST}:${remote_key} -> $KEY_DIR/id_rsa"
        if ! scp -o StrictHostKeyChecking=accept-new -P "$LUDUS_SSH_PORT" \
            "${scp_user}@${LUDUS_SSH_HOST}:${remote_key}" "$KEY_DIR/id_rsa"; then
          echo "scp failed. Place id_rsa manually under $KEY_DIR and run: docker compose up -d --build (or docker-compose)" >&2
          return 1
        fi
      fi
      chmod 600 "$KEY_DIR/id_rsa"
      lux_install_pubkey_for_root_ssh "$KEY_DIR/id_rsa" "$LUDUS_SSH_HOST" "$LUDUS_SSH_PORT" "$target"
      set_kv "PROXMOX_SSH_USER" "$target"
      set_kv "PROXMOX_SSH_PASSWORD" ""
      set_kv "PROXMOX_SSH_KEY_PATH" "/app/ssh/id_rsa"
      root_ssh_key_auth=1
      ;;
    2)
      local key_path
      read -r -p "Path to existing private key file: " key_path
      key_path="${key_path/#\~/$HOME}"
      if [[ ! -f "$key_path" ]]; then
        echo "Error: file not found: $key_path" >&2
        return 1
      fi
      lux_clear_local_private_key || return 1
      cp "$key_path" "$KEY_DIR/id_rsa"
      chmod 600 "$KEY_DIR/id_rsa"
      lux_install_pubkey_for_root_ssh "$KEY_DIR/id_rsa" "$LUDUS_SSH_HOST" "$LUDUS_SSH_PORT" "$target"
      set_kv "PROXMOX_SSH_USER" "$target"
      set_kv "PROXMOX_SSH_PASSWORD" ""
      set_kv "PROXMOX_SSH_KEY_PATH" "/app/ssh/id_rsa"
      root_ssh_key_auth=1
      ;;
    3)
      local px_pw
      read -r -s -p "PROXMOX_SSH_PASSWORD for ${target}: " px_pw
      echo
      set_kv "PROXMOX_SSH_USER" "$target"
      set_kv "PROXMOX_SSH_PASSWORD" "$px_pw"
      ;;
    *)
      echo "Invalid choice." >&2
      return 1
      ;;
  esac

  if [[ "$target" != "root" ]]; then
    lux_offer_scoped_host_sudo "$target" || true
  fi

  if [[ "$root_ssh_key_auth" == "1" ]]; then
    echo ""
    echo "Optional: PROXMOX_SSH_PASSWORD for host SSH only."
    echo "In-browser noVNC uses the LUX user's login password with their Proxmox PAM user; the host SSH key is not used for that HTTP ticket."
    local optional_pw
    read -r -s -p "PROXMOX_SSH_PASSWORD [Enter to keep key-only host SSH]: " optional_pw
    echo
    if [[ -n "$optional_pw" ]]; then
      set_kv "PROXMOX_SSH_PASSWORD" "$optional_pw"
    fi
  fi
  lux_prepare_container_ssh_key
}

lux_run_action_menu() {
  while true; do
    echo ""
    echo "Individual actions (reuse ./.env in this repo):"
    echo "  1) Ensure 'sudo' on Ludus SSH host (required for GOAD automation)"
    echo "  2) Set up Ludus host SSH (root key, or a non-root user plus lux-host)"
    echo "  3) docker compose up -d --build (needs Docker available here)"
    echo "  4) Print Ludus / SSH / GOAD fields from .env (mask secrets)"
    echo "  0) Exit menu"
    read -r -p "Choose [0-4] [0]: " _ac
    _ac="${_ac:-0}"
    case "$_ac" in
      1)
        lux_ensure_remote_sudo_for_goad || true
        ;;
      2)
        if lux_load_ludus_ssh_from_env && lux_choose_host_ssh_account; then
          lux_configure_host_ssh || true
        fi
        ;;
      3)
        lux_action_docker_up_build || true
        ;;
      4)
        lux_action_print_ssh_env_hints || true
        ;;
      0)
        echo "Bye."
        return 0
        ;;
      *)
        echo "Invalid choice." >&2
        ;;
    esac
  done
}

lux_run_full_wizard() {

if ! lux_require_compose_tools; then exit 1; fi

echo "=== Full interactive setup ==="
echo ""

if [[ -f .env ]]; then
  read -r -p ".env already exists. Overwrite? [y/N] " ow
  if [[ ! "$ow" =~ ^[Yy] ]]; then
    echo "Aborted."
    exit 0
  fi
fi

cp .env.example .env
echo "Created .env from .env.example"

read -r -p "Ludus server hostname or IP (LUDUS_SSH_HOST) [required]: " LUDUS_SSH_HOST
LUDUS_SSH_HOST="${LUDUS_SSH_HOST//[[:space:]]/}"
if [[ -z "$LUDUS_SSH_HOST" ]]; then
  echo "Error: LUDUS_SSH_HOST is required." >&2
  exit 1
fi
set_kv "LUDUS_SSH_HOST" "$LUDUS_SSH_HOST"

read -r -p "SSH port [22]: " LUDUS_SSH_PORT
LUDUS_SSH_PORT="${LUDUS_SSH_PORT:-22}"
set_kv "LUDUS_SSH_PORT" "$LUDUS_SSH_PORT"

read -r -p "LUDUS_SERVER_IP (if Docker cannot resolve the hostname; optional, Enter to skip): " LUDUS_SERVER_IP
LUDUS_SERVER_IP="${LUDUS_SERVER_IP//[[:space:]]/}"
if [[ -n "$LUDUS_SERVER_IP" ]]; then
  set_kv "LUDUS_SERVER_IP" "$LUDUS_SERVER_IP"
fi

read -r -p "Generate APP_SECRET with openssl? [Y/n] " gen_sec
gen_sec="${gen_sec:-y}"
if [[ "$gen_sec" =~ ^[Yy] ]]; then
  if ! command -v openssl &>/dev/null; then
    echo "openssl not found; enter APP_SECRET manually."
    read -r -s -p "APP_SECRET: " APP_SECRET
    echo
  else
    APP_SECRET="$(openssl rand -hex 32)"
    echo "Generated APP_SECRET ($((${#APP_SECRET} / 2)) bytes hex)."
  fi
else
  read -r -s -p "APP_SECRET: " APP_SECRET
  echo
fi
if [[ -z "$APP_SECRET" ]]; then
  echo "Error: APP_SECRET is required." >&2
  exit 1
fi
set_kv "APP_SECRET" "$APP_SECRET"

read -r -p "Ludus uses a self-signed certificate (LUDUS_TLS_INSECURE=true)? [Y/n] " tls_in
tls_in="${tls_in:-y}"
if [[ "$tls_in" =~ ^[Nn] ]]; then
  set_kv "LUDUS_TLS_INSECURE" "false"
  echo "Certificate checks stay on. Mount the Ludus CA with NODE_EXTRA_CA_CERTS if it is not public."
else
  set_kv "LUDUS_TLS_INSECURE" "true"
  echo "Only Ludus, PocketBase, and Proxmox skip certificate checks. GitHub stays verified."
fi

read -r -p "LUDUS_ROOT_API_KEY (from /opt/ludus/install/root-api-key; Enter to skip — admin features need it): " LUDUS_ROOT_API_KEY
set_kv "LUDUS_ROOT_API_KEY" "${LUDUS_ROOT_API_KEY:-}"

read -r -p "Host directory for the PROXMOX_SSH_USER private key (SSH_KEY_PATH) [./ssh]: " skp_in
skp_in="${skp_in:-./ssh}"
if [[ "$skp_in" == "ssh" ]]; then
  skp_in="./ssh"
fi
set_kv "SSH_KEY_PATH" "$skp_in"

# Resolve directory on host (relative to repo root)
if [[ "$skp_in" == /* ]]; then
  KEY_DIR="$skp_in"
else
  KEY_DIR="$ROOT/${skp_in#./}"
fi
mkdir -p "$KEY_DIR"
chmod 755 "$KEY_DIR" 2>/dev/null || true

if ! lux_choose_host_ssh_account; then
  exit 1
fi
if ! lux_configure_host_ssh; then
  exit 1
fi
lux_prepare_container_ssh_key

read -r -p "GOAD path on Ludus server [/opt/GOAD]: " goad_path
goad_path="${goad_path:-/opt/GOAD}"
set_kv "GOAD_PATH" "$goad_path"

read -r -p "Show GOAD in the UI (ENABLE_GOAD)? [Y/n] " eg
eg="${eg:-y}"
if [[ "$eg" =~ ^[Nn] ]]; then
  set_kv "ENABLE_GOAD" "false"
else
  set_kv "ENABLE_GOAD" "true"
fi

if [[ ! "$eg" =~ ^[Nn] ]]; then
  echo ""
  lux_ensure_remote_sudo_for_goad || true
fi


echo ""
read -r -p "Run 'docker compose up -d --build' now? [Y/n] " do_up
do_up="${do_up:-y}"
if [[ "$do_up" =~ ^[Yy] ]]; then
  lux_compose up -d --build
  lux_store_pending_update_key
  echo ""
  echo "Stack started."
else
  echo "Skipped. When ready: docker compose up -d --build (or: docker-compose up -d --build)"
  if [[ -n "$LUX_PENDING_UPDATE_KEY" ]]; then
    echo "Then run the one-time Settings lux-host install, so LUX can update lux-host by itself."
  fi
fi

echo ""
echo "=== Next steps ==="
echo "  • HTTPS UI: https://localhost (port 443 via bundled nginx) — self-signed warning unless you add docker/nginx/certificates/cert.pem + key.pem before first start"
echo "  • Optional: docker compose -f docker-compose.yml -f docker-compose.debug.yml up -d exposes http://127.0.0.1:3000 to the app directly (bypass nginx)"
echo "  • Log in with a Ludus (non-root) SSH/PAM user. In-browser noVNC uses that session password for the user's Proxmox ticket."
echo "  • On the Ludus server: put LUDUS_API_KEY in ~/.bashrc for that user (and root) if needed — see docs/getting-started.md."
echo "  • In LUX: Settings → Test host SSH & admin API"
echo ""
echo "Done."
}


lux_main() {
  lux_print_banner
  local mode=""
  case "${1:-}" in
    --full | -f)
      mode="full"
      ;;
    --menu | -m)
      mode="menu"
      ;;
    --help | -h)
      lux_usage
      exit 0
      ;;
  esac

  if [[ -z "$mode" ]]; then
    echo "Pick a mode:"
    echo "  1) Full interactive setup (needs Docker locally — writes .env)"
    echo "  2) Individual actions only (reuse .env; Docker only if you run compose)"
    read -r -p "Choose [1/2] [1]: " _top
    _top="${_top:-1}"
    case "$_top" in
      1)
        mode="full"
        ;;
      2)
        mode="menu"
        ;;
      *)
        echo "Invalid choice." >&2
        exit 1
        ;;
    esac
  fi

  if [[ "$mode" == "menu" ]]; then
    lux_run_action_menu
  else
    lux_run_full_wizard
  fi
}

if [[ "${BASH_SOURCE[0]}" == "$0" ]]; then
  lux_main "$@"
fi