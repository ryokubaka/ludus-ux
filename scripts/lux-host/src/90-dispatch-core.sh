op="${1:-}"
shift || true

case "$op" in
  version)
    echo "$LUX_HOST_VERSION"
    ;;
  revision)
    [[ $# -eq 0 ]] || die "revision"
    sha256sum "$0" | awk '{print $1}'
    ;;
  self-update)
    # The SSH account that may run lux-host is the host admin LUX uses.
    # Later LUX releases push a new helper here so operators are not asked
    # to reinstall it by hand. Marker strings are not enough: the body must
    # carry an HMAC-SHA256 made with /etc/lux-host.update-key.
    [[ $# -eq 0 ]] || die "self-update"
    [[ -f /etc/lux-host.update-key ]] || die "update key"
    assert_not_symlink /etc/lux-host.update-key
    tmp="$(mktemp)"
    body="$(mktemp)"
    trap 'rm -f "$tmp" "$body"' EXIT
    head -c 524354 > "$tmp"
    [[ -s "$tmp" ]] || die "empty"
    [[ "$(wc -c < "$tmp")" -le 524353 ]] || die "too large"
    verify_update_hmac "$tmp" "$body"
    # A CR on a heredoc closer does not match, so the closer swallows the
    # command case and the next ;; is a syntax error.
    tr -d '\r' < "$body" > "$body.lf"
    mv "$body.lf" "$body"
    head -n 1 "$body" | grep -qx '#!/bin/bash' || die "shebang"
    grep -q 'lux-host: must run as root via sudo' "$body" || die "marker"
    grep -q 'self-update)' "$body" || die "marker"
    bash -n "$body" || die "syntax"
    install -o root -g root -m 755 "$body" /usr/local/sbin/lux-host
    ;;
  run-as-user)
    [[ $# -eq 1 ]] || die "run-as-user"
    reject_privileged_account "$1"
    tmp="$(mktemp)"
    trap 'rm -f "$tmp"' EXIT
    head -c 524289 > "$tmp"
    [[ -s "$tmp" ]] || die "empty"
    [[ "$(wc -c < "$tmp")" -le 524288 ]] || die "too large"
    sudo -H -u "$1" bash -s < "$tmp"
    ;;
  true)
    exit 0
    ;;
  id)
    id -u
    ;;
  find-packer)
    [[ $# -eq 0 ]] || die "find-packer"
    find /opt/ludus/packer -maxdepth 3 -name '*.pkr.hcl' ! -path '*/sources/*' 2>/dev/null | head -1
    ;;
  dir-exists)
    [[ $# -eq 1 ]] || die "path"
    is_abs_path "$1" || die "bad path"
    [[ "$1" == /opt/ludus || "$1" == /opt/ludus/* ]] || die "path"
    if [[ -d "$1" ]]; then echo ok; else exit 1; fi
    ;;
  writable-dir)
    [[ $# -eq 1 ]] || die "writable-dir needs one path"
    is_abs_path "$1" || die "bad path"
    [[ "$1" == /opt/ludus/* || "$1" == /opt/ludus ]] || die "path"
    if [[ -d "$1" && -w "$1" ]]; then
      echo yes
    else
      echo no
      exit 1
    fi
    ;;
  date-epoch)
    date +%s
    ;;
  getent-home)
    [[ $# -eq 1 ]] || die "user"
    home_of "$1"
    echo
    ;;
  bashrc-apikey-get)
    [[ $# -eq 1 ]] || die "user"
    home=$(home_of "$1") || exit $?
    # The account controls these paths, so read them as that account.
    runuser -u "$1" -- grep -hE '^(export[[:space:]]+)?LUDUS_API_KEY=' "$home/.bashrc" "$home/.profile" 2>/dev/null | tail -1 || true
    ;;
  bashrc-apikey-set)
    [[ $# -eq 1 ]] || die "user"
    home=$(home_of "$1") || exit $?
    IFS= read -r key || true
    [[ -n "$key" ]] || die "empty key"
    [[ "$key" != *$'\n'* ]] || die "key"
    [[ "$key" =~ ^[A-Za-z0-9._~+/=:@!-]{8,512}$ ]] || die "key charset"
    umask 077
    tmp=$(mktemp)
    trap 'rm -f "$tmp" "$tmp.2"' EXIT
    # Read and write as the account. It controls the path, and as root a symlink
    # swapped in after a check would expose or replace another file. A .bashrc that
    # is a symlink into a dotfiles directory keeps working.
    if ! runuser -u "$1" -- cat -- "$home/.bashrc" 2>/dev/null >"$tmp.2"; then
      ! runuser -u "$1" -- test -e "$home/.bashrc" || die "read .bashrc"
      : >"$tmp.2"
    fi
    grep -Ev '^(export[[:space:]]+)?LUDUS_(API_KEY|VERSION)=' "$tmp.2" >"$tmp" || true
    printf 'export LUDUS_API_KEY=%s\nexport LUDUS_VERSION=2\n' "$key" >>"$tmp"
    # shellcheck disable=SC2016
    runuser -u "$1" -- sh -c 'umask 077; cat > "$1" && chmod 600 "$1"' sh "$home/.bashrc" <"$tmp" || die "write .bashrc"
    rm -f "$tmp" "$tmp.2"
    ;;
  chpasswd)
    [[ $# -eq 1 ]] || die "user"
    reject_privileged_account "$1"
    IFS= read -r pw || true
    [[ -n "$pw" && "$pw" != *$'\n'* ]] || die "password"
    printf '%s:%s\n' "$1" "$pw" | chpasswd
    ;;
  pvesh)
    cmd_pvesh "$@"
    ;;
  qm-config)
    [[ $# -eq 1 ]] || die "vmid"
    is_vmid "$1" || die "vmid"
    qm config "$1"
    ;;
  qm-shutdown)
    [[ $# -eq 1 ]] || die "vmid"
    cmd_qm_shutdown "$1"
    ;;
  qm-start)
    [[ $# -eq 1 ]] || die "vmid"
    is_vmid "$1" || die "vmid"
    exec qm start "$1"
    ;;
  qm-template)
    # Ludus clones only Proxmox templates. A Packer VM that finished without
    # `qm template` still has the template name and is not built.
    [[ $# -eq 2 ]] || die "qm-template"
    is_vmid "$1" || die "vmid"
    [[ "$2" =~ ^[A-Za-z0-9][A-Za-z0-9._+-]{0,127}$ ]] || die "name"
    cfg=$(qm config "$1") || die "config"
    cfg_name=$(printf '%s\n' "$cfg" | awk -F': ' '$1 == "name" { print $2; exit }')
    [[ "$cfg_name" == "$2" ]] || die "name"
    if printf '%s\n' "$cfg" | grep -q '^template: 1$'; then
      printf 'already=yes\n'
      exit 0
    fi
    state=$(qm status "$1" | awk '{ print $2 }')
    if [[ "$state" == "running" ]]; then
      qm shutdown "$1" --timeout 90 || qm stop "$1" || die "stop"
    fi
    qm template "$1" || die "template"
    printf 'already=no\n'
    ;;
  qm-rollback)
    [[ $# -eq 2 ]] || die "rollback"
    is_vmid "$1" || die "vmid"
    is_snap "$2" || die "snap"
    exec qm rollback "$1" "$2"
    ;;
  qm-enroll-efi)
    [[ $# -eq 1 ]] || die "vmid"
    is_vmid "$1" || die "vmid"
    exec qm enroll-efi-keys "$1"
    ;;
  testing-rollback)
    [[ $# -eq 3 ]] || die "testing-rollback"
    is_vmid "$1" || die "vmid"
    is_node "$2" || die "node"
    is_snap "$3" || die "snap"
    echo "[lux-testing-stop] rollback prep vmid=$1 node=$2 snap=$3"
    cmd_qm_shutdown "$1" || pvesh create "/nodes/$2/qemu/$1/status/stop" --skiplock 1 || true
    if qm listsnapshot "$1" 2>/dev/null | grep -qF "$3"; then
      echo "[lux-testing-stop] qm rollback $1 $3"
      qm rollback "$1" "$3"
    else
      echo "[lux-testing-stop] snapshot $3 missing on $1"
    fi
    echo "[lux-testing-stop] rollback prep done $1"
    ;;
  testing-enroll)
    [[ $# -eq 3 ]] || die "testing-enroll"
    is_vmid "$1" || die "vmid"
    is_node "$2" || die "node"
    [[ "$3" == "0" || "$3" == "1" ]] || die "restart"
    echo "[lux-testing-efi] enroll vmid=$1 node=$2 restart=$3"
    cmd_qm_shutdown "$1" || pvesh create "/nodes/$2/qemu/$1/status/stop" --skiplock 1 || true
    echo "[lux-testing-efi] enroll-efi-keys $1"
    qm enroll-efi-keys "$1"
    if qm config "$1" 2>/dev/null | grep -qF 'ms-cert=2023k'; then
      echo "[lux-testing-efi] ms-cert=2023k ok $1"
    else
      echo "[lux-testing-efi] ms-cert=2023k MISSING $1"
    fi
    if [[ "$3" == "1" ]]; then
      qm start "$1" || pvesh create "/nodes/$2/qemu/$1/status/start" || true
      echo "[lux-testing-start] restarted $1"
    fi
    echo "[lux-testing-efi] enroll done $1"
    ;;
  range-log)
    if [[ "$1" == "active" ]]; then
      [[ $# -eq 2 && "$2" =~ ^[0-9]+$ ]] || die "range-log"
      [[ "$2" -ge 1 && "$2" -le 86400 ]] || die "range-log age"
      now=$(date +%s)
      shopt -s nullglob
      for log in /opt/ludus/ranges/*/ansible.log; do
        [[ -f "$log" && ! -L "$log" ]] || continue
        id=$(basename "$(dirname "$log")")
        is_range_id "$id" || continue
        mt=$(stat -c %Y "$log" 2>/dev/null || echo 0)
        age=$((now - mt))
        [[ "$age" -le "$2" ]] || continue
        bytes=$(stat -c %s "$log" 2>/dev/null || echo 0)
        printf '%s\t%s\t%s\n' "$id" "$bytes" "$mt"
      done
      exit 0
    fi
    [[ "$1" == "suffix" && $# -eq 4 || "$1" != "suffix" && $# -eq 2 ]] || die "range-log"
    [[ "$1" == "read" || "$1" == "mtime" || "$1" == "bytes" || "$1" == "suffix" ]] || die "range-log op"
    is_range_id "$2" || die "range id"
    log="/opt/ludus/ranges/$2/ansible.log"
    assert_not_symlink "$log" 2>/dev/null || true
    case "$1" in
      read) cat "$log" 2>/dev/null || true ;;
      mtime) stat -c %Y "$log" 2>/dev/null || echo 0 ;;
      bytes) stat -c %s "$log" 2>/dev/null || echo 0 ;;
      suffix)
        [[ "${3:-}" =~ ^[0-9]+$ && "${4:-}" =~ ^[0-9]+$ ]] || die "suffix"
        tail -c "+$3" "$log" 2>/dev/null | head -c "$4" || true
        ;;
    esac
    ;;
  mkdir)
    [[ $# -ge 1 ]] || die "mkdir"
    for p in "$@"; do
      assert_packer_path "$p"
      mkdir -p -- "$p"
    done
    ;;
  chown-ludus)
    [[ $# -eq 1 ]] || die "path"
    assert_packer_path "$1"
    assert_not_symlink "$1"
    chown -R ludus:ludus -- "$1"
    chmod -R 755 -- "$1"
    ;;
  chmod-tree)
    [[ $# -eq 2 ]] || die "chmod"
    [[ "$1" == "755" || "$1" == "644" ]] || die "mode"
    assert_packer_path "$2"
    assert_not_symlink "$2"
    chmod -R "$1" -- "$2"
    ;;
  rm-tree)
    [[ $# -eq 1 ]] || die "path"
    assert_packer_path "$1"
    assert_not_symlink "$1"
    real=$(realpath_under "$1" /opt/ludus/packer)
    rm -rf -- "$real"
    ;;
  b64-init)
    [[ $# -eq 1 ]] || die "id"
    is_uuid "$1" || die "id"
    b64_ensure_dir
    assert_not_symlink "$B64_DIR/$1"
    umask 077
    : >"$B64_DIR/$1"
    chmod 600 "$B64_DIR/$1"
    ;;
  b64-append)
    [[ $# -eq 2 ]] || die "append"
    is_uuid "$1" || die "id"
    [[ "$2" =~ ^[A-Za-z0-9+/=]+$ ]] || die "chunk"
    [[ -d "$B64_DIR" && ! -L "$B64_DIR" ]] || die "missing upload"
    assert_not_symlink "$B64_DIR/$1"
    [[ -f "$B64_DIR/$1" ]] || die "missing upload"
    printf '%s' "$2" >>"$B64_DIR/$1"
    ;;
  b64-finish)
    [[ $# -eq 2 ]] || die "finish"
    is_uuid "$1" || die "id"
    assert_packer_path "$2"
    assert_not_symlink "$2"
    [[ -d "$B64_DIR" && ! -L "$B64_DIR" ]] || die "missing upload"
    assert_not_symlink "$B64_DIR/$1"
    [[ -f "$B64_DIR/$1" ]] || die "missing upload"
    mkdir -p -- "$(dirname -- "$2")"
    base64 -d "$B64_DIR/$1" >"$2"
    rm -f -- "$B64_DIR/$1"
    ;;
  b64-abort)
    [[ $# -eq 1 ]] || die "id"
    is_uuid "$1" || die "id"
    if [[ -d "$B64_DIR" && ! -L "$B64_DIR" ]]; then
      assert_not_symlink "$B64_DIR/$1"
      rm -f -- "$B64_DIR/$1"
    fi
    ;;
  guest-ansible)
    # Run one Ansible module against one inventory host in a range the API key
    # can read. The command is the body of one playbook task, not an ad-hoc
    # @file argument and not a shell string. The key is a curl header file.
    [[ $# -eq 3 ]] || die "guest-ansible"
    is_range_id "$1" || die "range"
    [[ "$2" =~ ^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$ ]] || die "host"
    case "$3" in
      ansible.builtin.shell|ansible.windows.win_shell) ;;
      *) die "module" ;;
    esac
    IFS= read -r key || die "api key"
    key="${key//$'\r'/}"
    [[ "$key" =~ ^[A-Za-z0-9._~+/=:@!-]{8,512}$ ]] || die "api key"
    range_id="$1"
    limit="$2"
    module="$3"
    cmdf="$(mktemp)"
    hdr="$(mktemp)"
    raw="$(mktemp)"
    inv="$(mktemp)"
    play="$(mktemp)"
    trap 'rm -f "$cmdf" "$hdr" "$raw" "$inv" "$play" "${inv}.which" "${inv}.limit" "${inv}.ini" "${inv}.yml"' EXIT
    head -c 16385 > "$cmdf" || true
    [[ -s "$cmdf" ]] || die "empty command"
    [[ "$(wc -c < "$cmdf")" -le 16384 ]] || die "command too large"
    printf 'X-API-KEY: %s\n' "$key" > "$hdr"
    chmod 600 "$hdr" "$cmdf" "$play"
    code="$(curl -skS --max-time 30 -o "$raw" -w '%{http_code}' --header @"$hdr" \
      "https://127.0.0.1:8080/api/v2/range/ansibleinventory?rangeID=${range_id}")" || die "inventory"
    code="${code//$'\r'/}"
    code="${code//$'\n'/}"
    [[ "$code" == "200" ]] || die "inventory http"
    python3 - "$raw" "$inv" "$cmdf" "$play" "$limit" "$module" <<'PY'
import json, os, re, shlex, sys
raw_path, inv_base, cmd_path, play_path, limit, module = sys.argv[1:7]
raw = open(raw_path, encoding="utf-8", errors="replace").read()
try:
    data = json.loads(raw)
except json.JSONDecodeError:
    sys.exit(2)
if isinstance(data, dict):
    text = data.get("result", data.get("inventory", ""))
else:
    text = data
if not isinstance(text, str) or not text.strip():
    sys.exit(2)
def strip_ansible_noise(body):
    kept = []
    for line in body.splitlines():
        if re.match(r"^\[(WARNING|ERROR|DEPRECATION)\]:", line.strip()):
            continue
        kept.append(line)
    return "\n".join(kept).strip() + "\n"

text = strip_ansible_noise(text)
host_re = re.compile(r"(^|[^A-Za-z0-9_.\-\[\]])" + re.escape(limit) + r"([^A-Za-z0-9_.\-\[\]]|$)")
if not host_re.search(text):
    sys.exit(3)
local_re = re.compile(r"ansible_connection\s*[:=]\s*['\"]?local\b", re.I)
for line in text.splitlines():
    if host_re.search(line) and local_re.search(line):
        sys.exit(4)
cmd = open(cmd_path, encoding="utf-8", errors="replace").read()
if "\x00" in cmd or not cmd.strip():
    sys.exit(2)

def yaml_scalar(value):
    text = str(value)
    if text == "" or re.search(r"[:#\[\]\{\}&*!|>'\"%@`,\n]", text) or text.strip() != text:
        return json.dumps(text)
    if text.lower() in ("true", "false", "null", "yes", "no"):
        return json.dumps(text)
    return text

def yaml_key(key):
    if re.match(r"^[A-Za-z0-9][A-Za-z0-9_.-]*$", key):
        return key
    return json.dumps(key)

def safe_host(name):
    # Ansible expands [begin:end] in host names for both INI and YAML inventories.
    if "[" not in name and "]" not in name:
        return name
    return name.replace("[", "_").replace("]", "_")

def looks_like_yaml(body):
    meaningful = []
    for line in body.splitlines():
        stripped = line.strip()
        if not stripped or stripped[0] in "#;":
            continue
        meaningful.append(stripped)
    if not meaningful:
        return False
    if meaningful[0] in ("---", "...") or meaningful[0].endswith(":") or ": " in meaningful[0]:
        sections = sum(1 for line in meaningful if line.startswith("[") and line.endswith("]"))
        mappings = sum(1 for line in meaningful if line.endswith(":") or ": " in line)
        return mappings > sections
    return False

def parse_scalar(value):
    text = value.strip()
    if len(text) >= 2 and text[0] == text[-1] and text[0] in ("'", '"'):
        text = text[1:-1]
    return text

def ini_to_yaml(body):
    children = {}
    loose = {}
    group = None
    mode = "hosts"

    def ensure(name):
        children.setdefault(name, {"hosts": {}, "vars": {}, "children": []})
        return children[name]

    for raw_line in body.splitlines():
        line = raw_line.strip()
        if not line or line[0] in "#;":
            continue
        if line.startswith("[") and line.endswith("]"):
            title = line[1:-1].strip()
            if ":" in title:
                name, kind = title.split(":", 1)
                group = name.strip() or "ungrouped"
                mode = kind.strip() or "hosts"
            else:
                group = title or "ungrouped"
                mode = "hosts"
            ensure(group)
            continue
        target = ensure(group or "ungrouped")
        if mode == "vars":
            if "=" in line:
                key, value = line.split("=", 1)
                target["vars"][key.strip()] = parse_scalar(value)
            continue
        if mode == "children":
            target["children"].append(line)
            ensure(line)
            continue
        try:
            tokens = shlex.split(line, comments=True, posix=True)
        except ValueError:
            tokens = line.split()
        if not tokens:
            continue
        host = safe_host(tokens[0])
        variables = {}
        for token in tokens[1:]:
            if "=" not in token:
                continue
            key, value = token.split("=", 1)
            variables[key] = parse_scalar(value)
        if group is None:
            loose[host] = variables
        else:
            target["hosts"][host] = variables

    lines = ["all:"]
    if loose:
        lines.append("  hosts:")
        for host, variables in loose.items():
            lines.append("    %s:" % yaml_key(host))
            if variables:
                for key, value in variables.items():
                    lines.append("      %s: %s" % (yaml_key(key), yaml_scalar(value)))
            else:
                lines.append("      {}")
    if children:
        lines.append("  children:")
        for name, spec in children.items():
            lines.append("    %s:" % yaml_key(name))
            if spec["vars"]:
                lines.append("      vars:")
                for key, value in spec["vars"].items():
                    lines.append("        %s: %s" % (yaml_key(key), yaml_scalar(value)))
            if spec["hosts"]:
                lines.append("      hosts:")
                for host, variables in spec["hosts"].items():
                    lines.append("        %s:" % yaml_key(host))
                    if variables:
                        for key, value in variables.items():
                            lines.append("          %s: %s" % (yaml_key(key), yaml_scalar(value)))
                    else:
                        lines.append("          {}")
            if spec["children"]:
                lines.append("      children:")
                for child in spec["children"]:
                    lines.append("        %s: {}" % yaml_key(child))
    if len(lines) == 1:
        sys.exit(2)
    return "\n".join(lines) + "\n"

def neutralize_yaml_hosts(body):
    lines = []
    for line in body.splitlines():
        match = re.match(r"^(\s*)([\"']?)(.+?)\2:\s*$", line)
        if match and "[" in match.group(3):
            lines.append("%s%s:" % (match.group(1), yaml_key(safe_host(match.group(3)))))
        else:
            lines.append(line)
    return "\n".join(lines) + "\n"

inventory = neutralize_yaml_hosts(text) if looks_like_yaml(text) else ini_to_yaml(text)
inv_path = inv_base + ".yml"

def write_private(path, body):
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    try:
        os.chmod(path, 0o600)
        if os.stat(path).st_mode & 0o077:
            sys.exit(2)
        os.write(fd, body.encode("utf-8"))
    finally:
        os.close(fd)

conn = "winrm" if module == "ansible.windows.win_shell" else "ssh"
if module not in ("ansible.windows.win_shell", "ansible.builtin.shell"):
    sys.exit(2)

def yaml_block(value, indent):
    text = value.replace("\r\n", "\n").replace("\r", "\n")
    if text.endswith("\n"):
        text = text[:-1]
    pad = " " * indent
    return "\n".join(pad + line for line in text.split("\n"))

host = safe_host(limit)
playbook = "\n".join([
    "- hosts: %s" % yaml_key(host),
    "  gather_facts: false",
    "  vars:",
    "    ansible_connection: %s" % conn,
    "  tasks:",
    "    - name: luxai guest command",
    "      %s: |" % module,
    yaml_block(cmd, 8),
    "      register: luxai_guest",
    "      changed_when: false",
    "      failed_when: luxai_guest.rc | default(0) | int != 0",
    "    - name: luxai guest output",
    "      ansible.builtin.debug:",
    "      args:",
    "        msg: \"{{ (luxai_guest.stdout | default('')) ~ (luxai_guest.stderr | default('')) }}\"",
]) + "\n"
write_private(play_path, playbook)
write_private(inv_path, inventory if inventory.endswith("\n") else inventory + "\n")
write_private(inv_base + ".which", inv_path)
write_private(inv_base + ".limit", host)
PY
    py=$?
    if [[ "$py" -eq 3 ]]; then die "host not in inventory"; fi
    if [[ "$py" -eq 4 ]]; then die "local connection"; fi
    [[ "$py" -eq 0 ]] || die "inventory"
    inv_file=""
    limit_safe=""
    # read returns 1 when the file has no trailing newline, after it has stored the line.
    IFS= read -r inv_file < "${inv}.which" || true
    IFS= read -r limit_safe < "${inv}.limit" || true
    [[ -n "$inv_file" ]] || die "inventory"
    [[ -n "$limit_safe" ]] || die "host"
    [[ "$inv_file" == "${inv}.yml" ]] || die "inventory"
    [[ "$limit_safe" =~ ^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$ ]] || die "host"
    [[ -s "$play" ]] || die "playbook"
    command -v ansible-playbook >/dev/null 2>&1 || die "ansible-playbook"
    # The task body is the script. An @file argument was executed as PowerShell.
    if command -v timeout >/dev/null 2>&1; then
      timeout 180 ansible-playbook -i "$inv_file" "$play"
    else
      ansible-playbook -i "$inv_file" "$play"
    fi
    ;;
  ludus-template-add)
    [[ $# -eq 1 ]] || die "template-add"
    assert_packer_path "$1"
    IFS= read -r key || die "api key"
    key="${key//$'\r'/}"
    [[ "$key" =~ ^[A-Za-z0-9._~+/=:@!-]{8,512}$ ]] || die "api key"
    LUDUS_VERSION=2 LUDUS_API_KEY="$key" ludus templates add -d "$1"
    ;;
  ludus-template-rm)
    [[ $# -eq 1 ]] || die "template-rm"
    [[ "$1" =~ ^[A-Za-z0-9._+-]{1,128}$ ]] || die "name"
    IFS= read -r key || die "api key"
    key="${key//$'\r'/}"
    [[ "$key" =~ ^[A-Za-z0-9._~+/=:@!-]{8,512}$ ]] || die "api key"
    LUDUS_VERSION=2 LUDUS_API_KEY="$key" ludus templates rm -n "$1" || true
    ;;
  template-purge)
    [[ $# -ge 1 && $# -le 8 ]] || die "name"
    names=()
    for arg in "$@"; do
      [[ "$arg" =~ ^[A-Za-z0-9._+-]{1,128}$ ]] || die "name"
      names+=("$arg")
    done
    list_name="${names[0]}"
    root=/opt/ludus
    purge_named_dirs() {
      local name d
      for name in "${names[@]}"; do
        rm -rf -- "$root/packer/$name" "$root/packer/templates/$name"
        for d in "$root"/users/*/packer; do
          [[ -d "$d" ]] && rm -rf -- "$d/$name"
        done
        for d in "$root"/sources/*/templates; do
          [[ -d "$d/$name" ]] && rm -rf -- "$d/$name"
        done
      done
    }
    vm_name_is() {
      awk -v name="$2" '
        BEGIN { found = 0; in_var = 0 }
        {
          if ($0 ~ /variable[[:space:]]+"vm_name"/) in_var = 1
          if (in_var && $0 ~ /default[[:space:]]*=[[:space:]]*"/) {
            line = $0
            sub(/.*default[[:space:]]*=[[:space:]]*"/, "", line)
            sub(/".*/, "", line)
            if (line == name) found = 1
            in_var = 0
          }
          if (in_var && $0 ~ /^[[:space:]]*}/) in_var = 0
          if ($0 ~ /vm_name[[:space:]]*=[[:space:]]*"/) {
            line = $0
            sub(/.*vm_name[[:space:]]*=[[:space:]]*"/, "", line)
            sub(/".*/, "", line)
            if (line == name) found = 1
          }
          if ($0 ~ /"vm_name"[[:space:]]*:[[:space:]]*"/) {
            line = $0
            sub(/.*"vm_name"[[:space:]]*:[[:space:]]*"/, "", line)
            sub(/".*/, "", line)
            if (line == name) found = 1
          }
        }
        END { exit found ? 0 : 1 }
      ' "$1"
    }
    install_bases() {
      local d
      local -a bases=()
      [[ -d "$root/packer" ]] && bases+=("$root/packer")
      [[ -d "$root/packer/templates" ]] && bases+=("$root/packer/templates")
      for d in "$root"/users/*/packer; do
        [[ -d "$d" ]] && bases+=("$d")
      done
      if [[ ${#bases[@]} -gt 0 ]]; then
        printf "%s\n" "${bases[@]}"
      fi
    }
    matching_vm_dirs() {
      local base="$1" want="$2" f dir real
      [[ -d "$base" ]] || return 0
      while IFS= read -r -d "" f; do
        vm_name_is "$f" "$want" || continue
        dir=$(dirname -- "$f")
        [[ "$dir" == "$base" || "$dir" != "$base"/* || "$dir" == *..* ]] && continue
        [[ -L "$dir" ]] && continue
        real=$(realpath -m -- "$dir" 2>/dev/null) || continue
        [[ "$real" == "$base" || "$real" == "$base"/* ]] || continue
        printf "%s\n" "$dir"
      done < <(find "$base" -mindepth 1 -maxdepth 4 -type f \( -name "*.pkr.hcl" -o -name "*.pkr.json" \) -print0 2>/dev/null)
    }
    list_vm_dirs() {
      local base
      while IFS= read -r base; do
        [[ -n "$base" ]] || continue
        matching_vm_dirs "$base" "$list_name"
      done < <(install_bases)
    }
    purge_named_dirs
    while IFS= read -r dir; do
      [[ -n "$dir" ]] || continue
      rm -rf -- "$dir"
    done <<< "$(list_vm_dirs)"
    still=0
    for name in "${names[@]}"; do
      for path in "$root/packer/$name" "$root/packer/templates/$name"; do
        if [[ -d "$path" ]]; then
          echo "still present: $path" >&2
          still=1
        fi
      done
      for d in "$root"/users/*/packer; do
        if [[ -d "$d/$name" ]]; then
          echo "still present: $d/$name" >&2
          still=1
        fi
      done
    done
    if [[ -n "$(list_vm_dirs)" ]]; then
      echo "still present: packer vm_name" >&2
      still=1
    fi
    [[ "$still" -eq 0 ]] || exit 1
    echo ok
    ;;
  sources-repair)
    id="${1:-}"
    if [[ -n "$id" ]]; then
      [[ "$id" =~ ^[A-Za-z0-9_-]{1,64}$ ]] || die "id"
      target="/opt/ludus/sources/$id"
    else
      target="/opt/ludus/sources"
    fi
    [[ -d "$target" ]] || { echo "[LUX] ludus sources path missing: $target"; exit 0; }
    assert_not_symlink "$target"
    chown -R ludus:ludus -- "$target"
    find "$target" -type d -exec chmod u+rwx {} +
    echo "[LUX] repaired ludus ownership under $target"
    ;;
  ansible-home)
    [[ $# -eq 1 ]] || die "user"
    is_login "$1" || die "user"
    [[ "$1" != "root" ]] || die "user"
    user="$1"
    base="/opt/ludus/users/$user/.ansible"
    mkdir -p "$base/cp" "$base/tmp"
    chown ludus:ludus "$base/cp" "$base/tmp"
    chmod 700 "$base/cp" "$base/tmp"
    for d in "$base/collections" "$base/roles" "$base/galaxy_cache"; do
      if [[ -e "$d" ]]; then
        chown -R "$user:ludus" -- "$d"
        chmod -R u=rwX,g=rwX,o= -- "$d"
      fi
    done
    if [[ -f "$base/galaxy_token" ]]; then
      chown "$user:ludus" "$base/galaxy_token"
      chmod 660 "$base/galaxy_token"
    fi
    chmod 770 "$base" 2>/dev/null || true
    ;;
  ansible-collection-file)
    [[ $# -eq 4 ]] || die "ansible-collection-file"
    is_login "$1" || die "user"
    [[ "$2" =~ ^[A-Za-z0-9_]+$ ]] || die "namespace"
    [[ "$3" =~ ^[A-Za-z0-9_]+$ ]] || die "name"
    [[ "$4" =~ ^[A-Za-z0-9._/-]+$ && "$4" != /* && "$4" != *..* ]] || die "path"
    file="/opt/ludus/users/$1/.ansible/collections/ansible_collections/$2/$3/$4"
    # Root can see mode 000 files. GOAD runs as the range user, so the file
    # has to be readable by that user or the check is a false pass.
    if [[ -f "$file" && ! -L "$file" ]] && su -s /bin/sh "$1" -c "test -r '$file'"; then
      echo "OK:$2.$3"
    else
      echo "FAIL:$2.$3"
    fi
    ;;
  ansible-collection-repair)
    # A Ludus API "force" install can report success while leaving the collection
    # directory root-owned or half-written. Clear that one directory, install it
    # with ansible-galaxy, then give it back to the range user.
    [[ $# -eq 4 ]] || die "ansible-collection-repair"
    is_login "$1" || die "user"
    [[ "$1" != "root" ]] || die "user"
    [[ "$2" =~ ^[A-Za-z0-9_]+$ ]] || die "namespace"
    [[ "$3" =~ ^[A-Za-z0-9_]+$ ]] || die "name"
    [[ "$4" =~ ^[A-Za-z0-9._/-]+$ && "$4" != /* && "$4" != *..* ]] || die "path"
    user="$1"
    ns="$2"
    name="$3"
    rel="$4"
    id -u "$user" >/dev/null 2>&1 || die "user"
    coll="/opt/ludus/users/$user/.ansible/collections"
    ac="$coll/ansible_collections"
    dest="$ac/$ns/$name"
    file="$dest/$rel"
    fix_collection_owner() {
      [[ -e "$coll" ]] || return 0
      assert_not_symlink "$coll"
      chown -R "$user:ludus" -- "$coll"
      chmod -R u=rwX,g=rwX,o= -- "$coll"
    }
    collection_readable() {
      [[ -f "$file" && ! -L "$file" ]] && su -s /bin/sh "$user" -c "test -r '$file'"
    }
    mkdir -p -- "$ac/$ns"
    assert_not_symlink "$coll"
    assert_not_symlink "$ac"
    fix_collection_owner
    if ! collection_readable; then
      if [[ -e "$dest" || -L "$dest" ]]; then
        assert_not_symlink "$dest"
        real=$(realpath_under "$dest" "$ac/$ns")
        rm -rf -- "$real"
      fi
      shopt -s nullglob
      for info in "$ac/$ns.$name-"*.info; do
        [[ -f "$info" && ! -L "$info" ]] || continue
        bn=$(basename -- "$info")
        [[ "$bn" =~ ^[A-Za-z0-9_]+\.[A-Za-z0-9_]+-[A-Za-z0-9.+_-]+\.info$ ]] || continue
        rm -f -- "$info"
      done
      shopt -u nullglob
      galaxy=$(command -v ansible-galaxy || true)
      if [[ -z "$galaxy" ]]; then
        echo "FAIL:$ns.$name" >&1
        echo "ansible-galaxy not found" >&2
        exit 0
      fi
      log=$(mktemp)
      if ! "$galaxy" collection install "$ns.$name" --force -p "$coll" >"$log" 2>&1; then
        reason=$(tail -n 1 "$log" 2>/dev/null || true)
        rm -f -- "$log"
        fix_collection_owner
        echo "FAIL:$ns.$name" >&1
        echo "ansible-galaxy: ${reason:-install failed}" >&2
        exit 0
      fi
      rm -f -- "$log"
      fix_collection_owner
    fi
    if collection_readable; then
      echo "OK:$ns.$name"
    else
      echo "FAIL:$ns.$name"
    fi
    ;;
  mkdir-goad-workspace)
    [[ $# -eq 1 ]] || die "path"
    is_abs_path "$1" || die "path"
    [[ "$1" == /opt/* && "$1" != /opt/ludus && "$1" != /opt/ludus/* ]] || die "goad path"
    dest="$1/workspace"
    mkdir -p -- "$dest"
    chmod 1777 -- "$dest"
    ;;
  prepare-goad-submodule)
    # GOAD provision runs as the Ludus Linux user. The repo under /opt is
    # root-owned, so `git submodule update` cannot lock
    # .git/modules/.../config and the extension phase dies with
    # "Permission denied" while Ludus itself is fine.
    [[ $# -eq 2 ]] || die "args"
    is_abs_path "$1" || die "path"
    [[ "$1" == /opt/* && "$1" != /opt/ludus && "$1" != /opt/ludus/* ]] || die "goad path"
    is_login "$2" || die "user"
    [[ "$2" != "root" ]] || die "user"
    id -u "$2" >/dev/null 2>&1 || die "user"
    root="${1%/}"
    [[ -d "$root/.git" && -f "$root/.gitmodules" ]] || exit 0
    safe_root="$(cd "$root" && pwd -P)" || die "goad path"
    [[ "$safe_root" != "/" && "$safe_root" != "/opt/ludus" && "$safe_root" != /opt/ludus/* ]] || die "goad path"
    # Trust this GOAD checkout and its submodules even when owned by a non-root
    # user or previously chowned to a different GOAD Linux user.
    goad_export_safe_dirs "$root" "$safe_root"
    # The extension roles are a submodule pin. Fast-forward a clean main
    # checkout, or a detached checkout of an older main commit, so a new pin
    # is used without a manual git pull.
    branch="$(git -C "$safe_root" rev-parse --abbrev-ref HEAD)"
    if git -C "$safe_root" diff --quiet && git -C "$safe_root" diff --cached --quiet; then
      # Provide moves a clean checkout to origin/main so published role updates are used. A dirty checkout is not moved.
      GIT_TERMINAL_PROMPT=0 git -C "$safe_root" fetch origin main || true
      if git -C "$safe_root" merge-base --is-ancestor HEAD origin/main 2>/dev/null; then
        if [[ "$branch" == "main" ]]; then
          GIT_TERMINAL_PROMPT=0 git -C "$safe_root" merge --ff-only origin/main || true
        elif [[ "$branch" == "HEAD" ]]; then
          git -C "$safe_root" checkout --detach origin/main || true
        fi
      fi
    fi
    # Re-scan .gitmodules in case fast-forward added or moved a submodule.
    goad_export_safe_dirs "$root" "$safe_root"
    git -C "$safe_root" submodule update --init --recursive || exit $?
    if [[ -d "$safe_root/.git/modules" && ! -L "$safe_root/.git/modules" ]]; then
      chown -R "$2:$2" -- "$safe_root/.git/modules"
    fi
    while IFS= read -r -d '' entry; do
      [[ "$entry" == *$'\n'* ]] || continue
      rel="${entry#*$'\n'}"
      [[ -n "$rel" && "$rel" != /* && "/$rel/" != */../* ]] || continue
      sub="$safe_root/$rel"
      if [[ -d "$sub" && ! -L "$sub" ]]; then
        realpath_under "$sub" "$safe_root" >/dev/null
        chown -R "$2:$2" -- "$sub"
      fi
    done < <(git config --file "$safe_root/.gitmodules" --null --get-regexp '^submodule\..*\.path$' 2>/dev/null || true)
    vendor="$safe_root/extensions/securityonion/vendor/ludus-source-meow"
    if [[ -d "$vendor" && ! -L "$vendor" ]]; then
      chown -R "$2:$2" -- "$vendor"
    fi
    ;;
  chown-goad)
    [[ $# -eq 3 ]] || die "chown-goad"
    is_login "$1" || die "user"
    [[ "$1" != "root" ]] || die "user"
    is_abs_path "$2" || die "path"
    [[ "$2" == /opt/* && "$2" != /opt/ludus && "$2" != /opt/ludus/* ]] || die "goad path"
    is_range_id "$3" || die "instance"
    dest="$2/workspace/$3"
    [[ -d "$dest" ]] || die "missing $dest"
    assert_not_symlink "$dest"
    realpath_under "$dest" "$2/workspace" >/dev/null
    chown -R "$1:$1" -- "$dest"
    ;;
  wizard-reap)
    [[ $# -eq 0 ]] || die "wizard-reap"
    find /tmp -maxdepth 1 -type f -name 'lux-wizard-config-*.yml' -mmin +720 -delete
    ;;
  wizard-yaml)
    [[ $# -eq 1 ]] || die "uuid"
    is_uuid "$1" || die "uuid"
    dest="/tmp/lux-wizard-config-$1.yml"
    cat >"$dest"
    chmod 644 "$dest"
    ;;
  proxmox-token)
    python3 - <<'LUX_TOKEN_PY'
import sys
url = node = host = secret = ""
try:
    import yaml
    cfg = yaml.safe_load(open("/opt/ludus/config.yml"))
    url = str(cfg.get("proxmox_url") or "").rstrip("/")
    node = str(cfg.get("proxmox_node") or cfg.get("proxmox_hostname") or "").strip()
    host = str(cfg.get("proxmox_hostname") or node or "127.0.0.1").strip()
except Exception as e:
    print("ERR read config.yml: " + str(e), file=sys.stderr)
    sys.exit(2)
token_id = "root@pam!ludus-token"
try:
    with open("/etc/pve/priv/token.cfg") as fh:
        for line in fh:
            line = line.strip()
            if not line or line.startswith("#"):
                continue
            parts = line.split()
            if len(parts) >= 2 and parts[0] == token_id:
                secret = parts[1]
                break
except Exception as e:
    print("ERR read token.cfg: " + str(e), file=sys.stderr)
    sys.exit(2)
if not url or not secret:
    print("ERR missing proxmox_url or token secret", file=sys.stderr)
    sys.exit(3)
print("|".join([url, "root@pam", token_id, secret, node, host]))
LUX_TOKEN_PY
    ;;
  read-ludus-requirements)
    [[ $# -eq 0 ]] || die "read-ludus-requirements"
    cat /opt/ludus/ansible/requirements.yml
    ;;
  ludushound-repo)
    [[ $# -eq 1 ]] || die "ludushound-repo"
    cmd_ludushound_repo "$1"
    ;;
  ludushound-build)
    [[ $# -eq 1 ]] || die "ludushound-build"
    cmd_ludushound_build "$1"
    ;;
  install-go)
    [[ $# -eq 1 ]] || die "version"
    [[ "$1" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || die "version"
    export PATH="/usr/local/go/bin:$PATH"
    if command -v go >/dev/null 2>&1; then
      echo "GO_OK already $(go version)"
      exit 0
    fi
    arch=$(uname -m)
    case "$arch" in
      x86_64|amd64) goarch=amd64 ;;
      aarch64|arm64) goarch=arm64 ;;
      *) die "unsupported arch" ;;
    esac
    url="https://go.dev/dl/go${1}.linux-${goarch}.tar.gz"
    tmp=$(mktemp /tmp/lux-host-go-XXXXXX.tar.gz)
    if command -v curl >/dev/null 2>&1; then
      curl -fsSL "$url" -o "$tmp"
    elif command -v wget >/dev/null 2>&1; then
      wget -qO "$tmp" "$url"
    else
      rm -f "$tmp"
      die "curl or wget required"
    fi
    rm -rf /usr/local/go
    tar -C /usr/local -xzf "$tmp"
    rm -f "$tmp"
    ln -sfn /usr/local/go/bin/go /usr/local/bin/go
    ln -sfn /usr/local/go/bin/gofmt /usr/local/bin/gofmt
    echo "GO_OK installed $(/usr/local/go/bin/go version)"
    ;;
