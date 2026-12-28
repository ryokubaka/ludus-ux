# ── Hot Clone (pve-hotclone) ─────────────────────────────────────────────────
# Keep LUX_HOST_VERSION equal to what `version` prints.
LUX_HOST_VERSION=20
HC_BIN=/usr/local/bin/hotclone
HC_PREFIX=/usr/local/lib/hotclone
HC_SHARE=/usr/local/share/lux-hotclone
HC_CHECKOUT="$HC_SHARE/checkout"
HC_SOURCE_FILE="$HC_SHARE/SOURCE"
HC_STATE=/var/lib/lux-hotclone
HC_LOCK=/run/lock/lux-hotclone.lock
HC_PM=/usr/share/perl5/PVE/API2/HotClone.pm
HC_NODES_PM=/usr/share/perl5/PVE/API2/Nodes.pm
HC_VMID_MIN=800000
HC_VMID_MAX=899999
HC_DEFAULT_REPO=https://github.com/ryokubaka/pve-hotclone
# Inclusive floor and exclusive ceiling. The helper resolves vX.Y.Z itself.
# A 0.3 or 1.x tag needs a newer LUX build before it can be installed.
HC_TAG_MIN=v0.2.0
HC_TAG_MAX=v0.3.0

is_hc_tag() { [[ "$1" =~ ^v[0-9]{1,4}\.[0-9]{1,4}\.[0-9]{1,4}$ ]]; }
is_hc_commit() { [[ "$1" =~ ^[0-9a-f]{40}$ ]]; }
is_hc_repo() { [[ "$1" =~ ^https://[A-Za-z0-9.-]{1,253}/[A-Za-z0-9._/-]{1,200}$ && "$1" != *..* ]]; }

# 10# so 08 is eight, not an octal error. Components stay inside is_hc_tag's four digits.
hc_ver_num() {
  local v="${1#v}" a b c
  IFS=. read -r a b c <<< "$v"
  printf '%d\n' $((10#$a * 100000000 + 10#$b * 10000 + 10#$c))
}

hc_tag_allowed() {
  local n min max
  is_hc_tag "$1" || return 1
  n=$(hc_ver_num "$1")
  min=$(hc_ver_num "$HC_TAG_MIN")
  max=$(hc_ver_num "$HC_TAG_MAX")
  (( n >= min && n < max ))
}
is_vmid_csv() { [[ "$1" =~ ^[1-9][0-9]{0,8}(,[1-9][0-9]{0,8}){0,63}$ ]]; }
is_hc_band() { is_vmid "$1" && [[ "$1" -ge $HC_VMID_MIN && "$1" -le $HC_VMID_MAX ]]; }
is_hc_source_range_id() { [[ "$1" =~ ^HC[0-9A-Z]{6}$ ]]; }
is_non_band_vmid() { is_vmid "$1" && [[ "$1" -ge 100 && "$1" -lt $HC_VMID_MIN ]]; }
is_octet() { [[ "$1" =~ ^([1-9][0-9]?|1[0-9]{2}|2[0-4][0-9]|25[0-5])$ ]]; }
is_range_number() { [[ "$1" =~ ^[1-9][0-9]{0,3}$ ]]; }
is_goad_instance() { [[ "$1" =~ ^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$ ]]; }
is_goad_root() { is_abs_path "$1" && [[ "$1" == /opt/* && "$1" != /opt/ludus && "$1" != /opt/ludus/* ]]; }

goad_add_safe_dir() {
  local dir="$1" n i k v
  [[ -n "$dir" && "$dir" == /* && "$dir" != "/" && "$dir" != "*" ]] || return 0
  n=${GIT_CONFIG_COUNT:-0}
  [[ "$n" =~ ^[0-9]+$ ]] || n=0
  for ((i = 0; i < n; i++)); do
    k="GIT_CONFIG_KEY_${i}"
    v="GIT_CONFIG_VALUE_${i}"
    if [[ "${!k:-}" == "safe.directory" && "${!v:-}" == "$dir" ]]; then
      return 0
    fi
  done
  printf -v "GIT_CONFIG_KEY_${n}" '%s' safe.directory
  printf -v "GIT_CONFIG_VALUE_${n}" '%s' "$dir"
  export "GIT_CONFIG_KEY_${n}" "GIT_CONFIG_VALUE_${n}"
  GIT_CONFIG_COUNT=$((n + 1))
  export GIT_CONFIG_COUNT
}

# Export per-process safe.directory entries for a GOAD repo root and every
# submodule (recursively) plus its .git/modules gitdir, without using '*'.
goad_export_safe_dirs() {
  local root="$1" safe_root="$2"
  goad_add_safe_dir "$safe_root"
  if [[ "$root" != "$safe_root" ]]; then
    goad_add_safe_dir "$root"
  fi
  local queue=("$safe_root") qidx=0 dir gm entry rel sub sub_real gd gd_real
  while (( qidx < ${#queue[@]} && qidx < 64 )); do
    dir="${queue[qidx]}"
    qidx=$((qidx + 1))
    gm="$dir/.gitmodules"
    [[ -f "$gm" ]] || continue
    while IFS= read -r -d '' entry; do
      [[ "$entry" == *$'\n'* ]] || continue
      rel="${entry#*$'\n'}"
      [[ -n "$rel" && "$rel" != /* && "/$rel/" != */../* ]] || continue
      sub="$dir/$rel"
      sub_real="$(cd "$sub" 2>/dev/null && pwd -P || printf '%s' "$sub")"
      if [[ "$sub_real" == "$safe_root"/* ]]; then
        goad_add_safe_dir "$sub_real"
        queue+=("$sub_real")
      fi
      if [[ "$sub" != "$sub_real" && "$sub" == "$safe_root"/* ]]; then
        goad_add_safe_dir "$sub"
      fi
      if [[ -f "$sub/.git" ]]; then
        gd="$(sed -n 's/^gitdir:[[:space:]]*//p' "$sub/.git" 2>/dev/null | head -n 1)"
        if [[ -n "$gd" ]]; then
          gd_real="$(cd "$sub" 2>/dev/null && cd "$gd" 2>/dev/null && pwd -P || true)"
          if [[ "$gd_real" == "$safe_root/.git/modules"/* ]]; then
            goad_add_safe_dir "$gd_real"
          fi
        fi
      fi
    done < <(git config --file "$gm" --null --get-regexp '^submodule\..*\.path$' 2>/dev/null || true)
  done
}
hc_busy() { systemctl list-units --type=service --state=active,activating --no-legend 'lux-hotclone-*' 2>/dev/null | grep -q .; }
# For an operation that destroys VMs: true only when systemd answered and lists no unit.
hc_idle() {
  local units
  units=$(systemctl list-units --type=service --state=active,activating,reloading,deactivating \
    --no-legend 'lux-hotclone-*' 2>/dev/null) || return 1
  [[ -z "${units//[[:space:]]/}" ]]
}

# A clone start holds this lock from before it reads the host until it exits, so a job
# without a unit is known to be starting or known to have never started.
hc_start_lock() {
  exec 7>"$HC_LOCK.start-$1" || hc_fail "start lock"
  flock -n 7 || die "job exists"
}
hc_start_held() {
  [[ -e "$HC_LOCK.start-$1" ]] || return 1
  ! flock -n "$HC_LOCK.start-$1" true
}

# Sets HC_JOB_STATE and HC_JOB_RC for one clone job. `done` and `missing` are the only
# answers that mean nothing runs and nothing will start. The lock is read first: what is
# read after a free lock cannot change under a start.
hc_job_state() {
  local dir="$HC_STATE/jobs/$1" held=no unit
  HC_JOB_STATE=unknown
  HC_JOB_RC=-
  if hc_start_held "$1"; then held=yes; fi
  unit=$(systemctl show -p ActiveState --value "lux-hotclone-$1.service" 2>/dev/null) || unit=""
  if [[ -f "$dir/exit" ]]; then
    HC_JOB_STATE=done
    HC_JOB_RC=$(head -c 16 "$dir/exit" | tr -cd '0-9')
    [[ -n "$HC_JOB_RC" ]] || HC_JOB_RC=1
  elif [[ "$unit" == active || "$unit" == activating || "$unit" == reloading || "$unit" == deactivating ]]; then
    HC_JOB_STATE=running
    if [[ ! -s "$dir/clone.out" || "$(head -c 64 "$dir/clone.out")" == "waiting for the host clone lock" ]]; then
      HC_JOB_STATE=waiting
    fi
  elif [[ "$held" == yes ]]; then
    HC_JOB_STATE=starting
  elif [[ ! -d "$dir" || -L "$dir" ]]; then
    HC_JOB_STATE=missing
  elif [[ ( "$unit" == inactive || "$unit" == failed ) && -f "$dir/start" ]]; then
    # The start ended and no unit is left. It was killed before it wrote an exit code.
    HC_JOB_STATE=done
    HC_JOB_RC=137
  fi
}

# Install and repair restart pvedaemon and pveproxy. A Ludus deploy in flight would fail.
hc_heavy_busy() { pgrep -x ansible-playbook >/dev/null 2>&1 || pgrep -x packer >/dev/null 2>&1; }

# True when tag $1 is newer than tag $2. Both are already vX.Y.Z.
hc_tag_newer() {
  local a b
  a=$(hc_ver_num "$1")
  b=$(hc_ver_num "$2")
  (( a > b ))
}

# stdin: `git ls-remote --tags` lines. stdout: one `commit<TAB>tag` line.
# `want` is a tag, or `-` for the newest tag inside the floor and ceiling.
# An annotated tag's peeled commit (`^{}`) wins over the tag object.
hc_pick_tag() {
  local want="$1" sha ref name best="" bestsha=""
  local -A tagsha=() have_peeled=() names=()
  while IFS=$'\t' read -r sha ref; do
    case "$ref" in
      refs/tags/*^{})
        name=${ref#refs/tags/}
        name=${name%'^{}'}
        hc_tag_allowed "$name" || continue
        names["$name"]=1
        have_peeled["$name"]=$sha
        ;;
      refs/tags/*)
        name=${ref#refs/tags/}
        hc_tag_allowed "$name" || continue
        names["$name"]=1
        [[ -n ${tagsha[$name]+x} ]] || tagsha["$name"]=$sha
        ;;
    esac
  done
  for name in "${!names[@]}"; do
    if [[ "$want" != "-" && "$name" != "$want" ]]; then continue; fi
    if [[ -n ${have_peeled[$name]+x} ]]; then sha=${have_peeled[$name]}; else sha=${tagsha[$name]}; fi
    is_hc_commit "$sha" || continue
    if [[ "$want" != "-" ]]; then
      printf '%s\t%s\n' "$sha" "$name"
      return 0
    fi
    if [[ -z "$best" ]] || hc_tag_newer "$name" "$best"; then
      best=$name
      bestsha=$sha
    fi
  done
  if [[ -n "$best" ]]; then
    printf '%s\t%s\n' "$bestsha" "$best"
  fi
}

# Print `commit<TAB>tag`, or return 1 when git cannot be read. Args are already checked.
hc_read_tags() {
  local repo="$1" want="$2" raw
  command -v git >/dev/null 2>&1 || return 1
  local -a cmd
  cmd=(git -c protocol.file.allow=never -c core.hooksPath=/dev/null ls-remote --tags -- "$repo")
  if command -v timeout >/dev/null 2>&1; then
    raw=$(GIT_TERMINAL_PROMPT=0 timeout 15 "${cmd[@]}" 2>/dev/null) || return 1
  else
    raw=$(GIT_TERMINAL_PROMPT=0 "${cmd[@]}" 2>/dev/null) || return 1
  fi
  printf '%s\n' "$raw" | hc_pick_tag "$want"
}

# ok=yes and the tag, or ok=no when the host cannot reach the repository.
hc_tags_report() {
  local repo="$1" want="$2" line rc commit tag
  line=$(hc_read_tags "$repo" "$want")
  rc=$?
  if [[ $rc -ne 0 ]]; then
    printf 'ok=no\nreason=offline\nrepo=%s\n' "$repo"
    return 0
  fi
  if [[ -z "$line" ]]; then
    printf 'ok=no\nreason=no_tag\nrepo=%s\n' "$repo"
    return 0
  fi
  commit=${line%%$'\t'*}
  tag=${line#*$'\t'}
  if ! is_hc_commit "$commit" || ! is_hc_tag "$tag"; then
    printf 'ok=no\nreason=no_tag\nrepo=%s\n' "$repo"
    return 0
  fi
  printf 'ok=yes\nrepo=%s\ntag=%s\ncommit=%s\n' "$repo" "$tag" "$commit"
}

hc_version() {
  [[ -f "$HC_PREFIX/VERSION" ]] || return 0
  head -c 64 "$HC_PREFIX/VERSION" | tr -cd 'A-Za-z0-9._+-'
}

hc_source_field() {
  [[ -f "$HC_SOURCE_FILE" && ! -L "$HC_SOURCE_FILE" ]] || return 0
  sed -n "s/^$1=//p" "$HC_SOURCE_FILE" | head -n 1
}

hc_conf_path() {
  local f
  for f in /etc/pve/nodes/*/qemu-server/"$1".conf; do
    if [[ -f "$f" ]]; then
      printf '%s' "$f"
      return 0
    fi
  done
  return 1
}

# Temp files are removed with unlink, not rm: the allowlist test stubs rm.
HC_TMP_FILES=()
HC_TMP_DIRS=()
hc_cleanup_tmp() {
  local f
  for f in "${HC_TMP_FILES[@]}"; do
    [[ -n "$f" ]] && unlink "$f" 2>/dev/null
  done
  for f in "${HC_TMP_DIRS[@]}"; do
    [[ -n "$f" && -d "$f" ]] && rm -rf -- "$f"
  done
  return 0
}
hc_tmpfile() {
  local f
  f=$(mktemp) || die "mktemp"
  HC_TMP_FILES+=("$f")
  trap hc_cleanup_tmp EXIT
  printf -v "$1" '%s' "$f"
}
hc_tmpdir() {
  local d
  d=$(mktemp -d) || die "mktemp"
  HC_TMP_DIRS+=("$d")
  trap hc_cleanup_tmp EXIT
  printf -v "$1" '%s' "$d"
}

hc_state_init() {
  umask 077
  install -d -o root -g root -m 700 "$HC_STATE" "$HC_STATE/jobs" || hc_fail "install -d"
  assert_not_symlink "$HC_STATE"
  assert_not_symlink "$HC_STATE/jobs"
  find "$HC_STATE/jobs" -mindepth 1 -maxdepth 1 -type d -mtime +14 -exec rm -rf -- {} + 2>/dev/null || true
  find "${HC_LOCK%/*}" -mindepth 1 -maxdepth 1 -type f -name "${HC_LOCK##*/}.start-*" -mtime +1 -delete 2>/dev/null || true
}

hc_fail() {
  echo "lux-host: $*" >&2
  exit 3
}

hc_in_pool() {
  local members
  members=$(hc_py pool-vmids "$1") || return 1
  grep -qx -- "$2" <<< "$members"
}

# Resolve the tag again and refuse when it is not the commit the caller was shown.
hc_install_resolved() {
  local repo="$1" tag="$2" expect="$3" line got
  is_hc_repo "$repo" || die "repo"
  is_hc_tag "$tag" || die "tag"
  hc_tag_allowed "$tag" || die "tag"
  is_hc_commit "$expect" || die "commit"
  line=$(hc_read_tags "$repo" "$tag") || die "could not read tags"
  [[ -n "$line" ]] || die "no compatible tag"
  got=${line%%$'\t'*}
  [[ "$got" == "$expect" ]] || die "tag moved"
  hc_install "$repo" "$got" "$tag"
}

# Shared by both install forms. `commit` is the commit `hc_read_tags` just returned.
# The clone checks out the tag, then refuses to run install.sh unless HEAD is that commit.
hc_install() {
  local repo="$1" commit="$2" tag="$3" tmp f rc head
  is_hc_tag "$tag" || die "tag"
  is_hc_commit "$commit" || die "commit"
  hc_busy && die "busy"
  hc_heavy_busy && die "busy"
  command -v git >/dev/null 2>&1 || die "git is required"
  command -v python3 >/dev/null 2>&1 || die "python3 is required"
  command -v perl >/dev/null 2>&1 || die "perl is required"
  hc_tmpdir tmp
  GIT_TERMINAL_PROMPT=0 git -c protocol.file.allow=never -c core.hooksPath=/dev/null \
    clone --quiet --depth 1 --branch "$tag" -- "$repo" "$tmp/src" || hc_fail "git clone failed"
  head=$(git -C "$tmp/src" rev-parse HEAD) || hc_fail "git rev-parse failed"
  [[ "$head" == "$commit" ]] || die "commit: $tag is $head, expected $commit"
  for f in install.sh repair.sh uninstall.sh src/hotclone/__init__.py scripts/patch-nodes.py \
    scripts/hotclone-start-incoming.pl perl/PVE/API2/HotClone.pm; do
    [[ -f "$tmp/src/$f" && ! -L "$tmp/src/$f" ]] || die "checkout is missing $f"
  done
  chown -R root:root -- "$tmp/src" || hc_fail "chown"
  chmod -R go-w -- "$tmp/src" || hc_fail "chmod"
  install -d -o root -g root -m 700 "$HC_SHARE" || hc_fail "install -d"
  assert_not_symlink "$HC_SHARE"
  rm -rf -- "$HC_CHECKOUT.old"
  if [[ -e "$HC_CHECKOUT" || -L "$HC_CHECKOUT" ]]; then
    mv -- "$HC_CHECKOUT" "$HC_CHECKOUT.old" || hc_fail "mv"
  fi
  mv -- "$tmp/src" "$HC_CHECKOUT" || hc_fail "mv"
  rm -rf -- "$HC_CHECKOUT.old"
  (
    umask 077
    printf 'repo=%s\ntag=%s\ncommit=%s\ninstalled_at=%s\n' "$repo" "$tag" "$commit" "$(date +%s)" > "$HC_SOURCE_FILE"
  ) || hc_fail "write $HC_SOURCE_FILE"
  sh "$HC_CHECKOUT/install.sh"
  rc=$?
  [[ $rc -eq 0 ]] || exit "$rc"
  install -d -o root -g root -m 700 "$HC_STATE" "$HC_STATE/jobs" || hc_fail "install -d"
  echo "installed=yes"
  echo "version=$(hc_version)"
}

