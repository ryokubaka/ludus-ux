# ── LudusHound (clone, build) ────────────────────────────────────────────────
# Git and Go run as whoever can write the checkout, never as root in a tree
# another account controls. See lux_git_select_uid.
LUDUSHOUND_REPO_URL=https://github.com/bagelByt3s/LudusHound.git

# Print the checked, symlink-free path of the LudusHound checkout.
ludushound_root() {
  local root="${1%/}"
  is_goad_root "$root" || die "LudusHound path must be under /opt and outside /opt/ludus"
  root=$(realpath_under "$root" /opt) || exit $?
  is_goad_root "$root" || die "LudusHound path must be under /opt and outside /opt/ludus"
  printf '%s' "$root"
}

# Enter the checkout and pick the account that may work in it.
ludushound_enter() {
  cd -- "$1" || die "cannot open $1"
  [[ "$(pwd -P)" == "$1" ]] || die "$1 moved"
  lux_git_select_uid
}

ludushound_is_checkout() {
  [[ -d .git && ! -L .git && -f LudusHound.go && -d Collections ]]
}

# Every LUX user writes generated ranges here, so it is sticky like /tmp.
ludushound_workspaces() {
  [[ ! -L workspaces ]] || die "refusing symlink workspaces"
  if [[ ! -d workspaces ]]; then
    lux_run_as_git_uid mkdir -- workspaces || die "cannot create workspaces"
  fi
  if [[ "$(stat -c %a workspaces)" != "1777" ]]; then
    lux_run_as_git_uid chmod 1777 workspaces \
      || die "$(stat -c %U workspaces) owns $PWD/workspaces, so it cannot be opened to every user. Run as root: chmod 1777 $PWD/workspaces"
  fi
}

cmd_ludushound_repo() {
  local root action=pull
  root=$(ludushound_root "$1") || exit $?
  command -v git >/dev/null 2>&1 || die "git not found on the Ludus host"
  umask 022
  export GIT_TERMINAL_PROMPT=0
  if [[ ! -e "$root" ]]; then
    ludushound_enter "$(dirname -- "$root")"
    lux_run_as_git_uid mkdir -- "$(basename -- "$root")" || die "cannot create $root"
  fi
  ludushound_enter "$root"
  goad_add_safe_dir "$root"
  if ludushound_is_checkout; then
    lux_run_as_git_uid git pull --ff-only || die "git pull failed in $root"
  else
    [[ -z "$(ls -A .)" ]] || die "$root exists and is not a LudusHound clone. Move it, or set LUDUSHOUND_PATH."
    action=clone
    lux_run_as_git_uid git clone -- "$LUDUSHOUND_REPO_URL" . || die "git clone failed"
    ludushound_is_checkout || die "$root is not a LudusHound clone"
  fi
  ludushound_workspaces
  echo "CLONE_OK $action"
}

LUDUSHOUND_BUILD_DIR=""

# Build in a copy, so go.mod and go.sum never block a later pull.
cmd_ludushound_build() {
  local root go_bin
  root=$(ludushound_root "$1") || exit $?
  [[ -d "$root" ]] || die "$root not found"
  export PATH="/usr/local/go/bin:$PATH"
  go_bin=$(command -v go) || die "go not found on the Ludus host"
  umask 022
  ludushound_enter "$root"
  ludushound_is_checkout || die "$root is not a LudusHound clone"
  ludushound_workspaces
  LUDUSHOUND_BUILD_DIR=$(lux_run_as_git_uid mktemp -d /tmp/lux-ludushound-build.XXXXXXXX) || die "mktemp"
  trap 'rm -rf -- "$LUDUSHOUND_BUILD_DIR"' EXIT
  lux_run_as_git_uid mkdir -- "$LUDUSHOUND_BUILD_DIR/src" || die "build dir"
  lux_run_as_git_uid tar --exclude=./.git --exclude=./Collections --exclude=./Ansible --exclude=./Images \
    --exclude=./Tmp --exclude=./LudusRanges --exclude=./workspaces --exclude=./LudusHound -cf - . \
    | lux_run_as_git_uid tar -C "$LUDUSHOUND_BUILD_DIR/src" -xf - || die "copy source"
  # shellcheck disable=SC2016
  lux_run_as_git_uid env HOME="$LUDUSHOUND_BUILD_DIR" GOPATH="$LUDUSHOUND_BUILD_DIR/go" \
    GOCACHE="$LUDUSHOUND_BUILD_DIR/cache" GOENV=off GOFLAGS=-modcacherw CGO_ENABLED=0 \
    sh -c 'set -e
cd "$1/src"
[ -f go.mod ] || "$2" mod init LudusHound
"$2" mod tidy
"$2" build -buildvcs=false -o "$1/LudusHound" .' sh "$LUDUSHOUND_BUILD_DIR" "$go_bin" || die "go build failed"
  lux_run_as_git_uid install -m 755 -- "$LUDUSHOUND_BUILD_DIR/LudusHound" LudusHound || die "install LudusHound"
  echo BUILD_OK
}

