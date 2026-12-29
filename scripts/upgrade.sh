#!/usr/bin/env bash
# Ludus UX (LUX) — checkout a remote branch or release tag and rebuild the Docker stack.
# Uses whatever git remote you cloned from (GitHub, GitLab, etc.).
#
# Lists only refs that still exist on the remote (via ls-remote), plus release tags.
#
# Usage:
#   bash scripts/upgrade.sh              # interactive: pick branch or tag
#   bash scripts/upgrade.sh main          # non-interactive
#   bash scripts/upgrade.sh v0.9.8        # checkout tag (detached HEAD)
#
# LUX_UPGRADE_YES=1 skips the dirty-tree confirmation (used by the in-app switch).
#
# Run from the repository root:
#   bash scripts/upgrade.sh

set -e

# Resolved before the cd below, so `cd scripts && bash upgrade.sh` still works.
_lux_script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
if [[ "${LUX_UPGRADE_YES:-}" == "1" && -n "${REPO:-}" && -d "${REPO}" ]]; then
  ROOT="$(cd "$REPO" && pwd)"
else
  ROOT="$(cd "$_lux_script_dir/.." && pwd)"
fi
cd "$ROOT"

if [[ ! -f docker-compose.yml ]]; then
  echo "Error: docker-compose.yml not found. Run this script from the ludus-ux repo root." >&2
  exit 1
fi

if ! command -v git &>/dev/null; then
  echo "Error: git is required." >&2
  exit 1
fi

# The in-app switch runs one temporary copy of these scripts joined
# together, so both helpers are defined already. Look for that first: the copy
# sits in a shared directory, and a file next to it is not ours.
for _lux_helper in lux-git-identity.sh:lux_as_owner lux-verify-tag.sh:lux_verify_signed_tag; do
  declare -F "${_lux_helper#*:}" >/dev/null 2>&1 && continue
  if [[ "$_lux_script_dir" == "$ROOT/scripts" && -f "$_lux_script_dir/${_lux_helper%%:*}" ]]; then
    # shellcheck source=/dev/null
    . "$_lux_script_dir/${_lux_helper%%:*}"
  else
    echo "Error: missing scripts/${_lux_helper%%:*}." >&2
    exit 1
  fi
done
unset _lux_script_dir _lux_helper

# Every git command goes through repo_git or lux_git, so root never runs git in
# a checkout another account can write.
repo_git() { lux_as_owner git "$@"; }
lux_require_owner || exit 1

SAFE_ROOT="$(cd "$ROOT" && pwd -P)"
lux_git_n=${GIT_CONFIG_COUNT:-0}
case "$lux_git_n" in
  ''|*[!0-9]*) lux_git_n=0 ;;
esac
for lux_git_pair in \
  "safe.directory=$SAFE_ROOT" \
  core.fsmonitor=false \
  core.hooksPath=/dev/null \
  protocol.ext.allow=never; do
  printf -v "GIT_CONFIG_KEY_${lux_git_n}" '%s' "${lux_git_pair%%=*}"
  printf -v "GIT_CONFIG_VALUE_${lux_git_n}" '%s' "${lux_git_pair#*=}"
  export "GIT_CONFIG_KEY_${lux_git_n}"
  export "GIT_CONFIG_VALUE_${lux_git_n}"
  lux_git_n=$((lux_git_n + 1))
done
GIT_CONFIG_COUNT=$lux_git_n
export GIT_CONFIG_COUNT
# refs/replace could otherwise swap the content of a verified commit.
export GIT_NO_REPLACE_OBJECTS=1
lux_restore_checkout_owner

git_err=""
if ! git_err="$(repo_git rev-parse --is-inside-work-tree 2>&1)"; then
  if [[ "$git_err" == *"dubious ownership"* ]]; then
    echo "Error: git refused this repository because another user owns it. Not switching versions." >&2
  else
    echo "Error: not a git repository." >&2
  fi
  exit 1
fi
unset git_err

lux_compose() {
  if docker compose version &>/dev/null 2>&1; then
    docker compose "$@"
  elif command -v docker-compose &>/dev/null && docker-compose version &>/dev/null 2>&1; then
    docker-compose "$@"
  else
    echo "Error: Docker Compose not found (tried 'docker compose' and 'docker-compose')." >&2
    exit 1
  fi
}

if ! command -v docker &>/dev/null; then
  echo "Error: docker was not found in PATH." >&2
  exit 1
fi

if ! lux_compose version &>/dev/null; then
  echo "Error: Docker Compose is not available." >&2
  exit 1
fi

# Prefer origin when present (matches most clones); otherwise first remote.
pick_remote() {
  if repo_git remote | grep -qx origin; then
    echo origin
  else
    r="$(repo_git remote | head -n1)"
    if [[ -z "$r" ]]; then
      echo "Error: no git remote configured. Add one with: git remote add origin <url>" >&2
      exit 1
    fi
    echo "$r"
  fi
}

REMOTE="$(pick_remote)"
REMOTE_URL="$(repo_git remote get-url "$REMOTE" 2>/dev/null || echo "?")"

echo "=== Ludus UX (LUX) upgrade ==="
echo ""
echo "Using remote: $REMOTE ($REMOTE_URL)"
echo ""

# In-app switches have no terminal. A passphrase prompt or a stuck SSH
# connection would sit forever and look like a freeze.
lux_git() {
  if [[ "${LUX_UPGRADE_YES:-}" != "1" ]]; then
    lux_as_owner "$@"
    return
  fi
  if command -v timeout >/dev/null 2>&1; then
    lux_run_git "$REMOTE_URL" -- timeout 180 "$@"
    return
  fi
  lux_run_git "$REMOTE_URL" -- "$@"
}

echo "Fetching from $REMOTE ..."
# `if ! cmd; then code=$?` reads the status of `!`, which is always 0 there.
code=0
lux_git git fetch "$REMOTE" --prune --tags || code=$?
if [[ "$code" -ne 0 ]]; then
  if [[ "$code" -eq 124 ]]; then
    echo "Error: git fetch from $REMOTE timed out." >&2
  else
    echo "Error: git fetch from $REMOTE failed. An in-app switch needs a Git remote that works without a password prompt." >&2
    if [ "$(id -u)" -eq 0 ] && [ "$(lux_repo_owner_uid)" != "0" ]; then
      echo "Git runs as the owner of this checkout (uid $(lux_repo_owner_uid)), not as root. For an SSH remote, that account needs its own key in ~/.ssh with access to the repository." >&2
    fi
  fi
  exit 1
fi

# Only refs that exist on the server right now (not stale local remote-tracking branches).
list_remote_heads() {
  lux_git git ls-remote --heads "$REMOTE" 2>/dev/null \
    | awk '{print $2}' \
    | sed 's|^refs/heads/||' \
    | grep -vxF '' \
    | { sort -V 2>/dev/null || sort; } || true
}

list_remote_tags() {
  lux_git git ls-remote --tags "$REMOTE" 2>/dev/null \
    | awk '{print $2}' \
    | sed 's|^refs/tags/||' \
    | grep -v '\^{}' \
    | grep -vxF '' \
    | { sort -V 2>/dev/null || sort; } || true
}

BRANCHES=()
while IFS= read -r line; do
  [[ -n "$line" ]] && BRANCHES+=("$line")
done < <(list_remote_heads)

TAGS=()
ALL_TAGS=()
while IFS= read -r line; do
  [[ -z "$line" ]] && continue
  ALL_TAGS+=("$line")
  dup=0
  for b in "${BRANCHES[@]}"; do
    if [[ "$b" == "$line" ]]; then dup=1; break; fi
  done
  [[ $dup -eq 0 ]] && TAGS+=("$line")
done < <(list_remote_tags)

# A pinned key vouches for tags only. A branch has no signature, and one with
# the same name must not hide the tag.
if [[ -n "${LUX_UPGRADE_TRUSTED_KEY:-}" ]]; then
  if [[ $# -ge 1 && " ${BRANCHES[*]} " == *" $1 "* && " ${ALL_TAGS[*]} " != *" $1 "* ]]; then
    echo "Error: '$1' is a branch. LUX_UPGRADE_TRUSTED_KEY allows signed release tags only." >&2
    exit 1
  fi
  BRANCHES=()
  TAGS=("${ALL_TAGS[@]}")
fi

if [[ ${#BRANCHES[@]} -eq 0 && ${#TAGS[@]} -eq 0 ]]; then
  echo "Error: no branches or tags found on $REMOTE (ls-remote returned empty)." >&2
  exit 1
fi

# Parallel arrays for interactive menu: same index = one selectable ref.
NAMES=()
KINDS=() # branch | tag
OPTIONS=()

i=0
for b in "${BRANCHES[@]}"; do
  NAMES[$i]="$b"
  KINDS[$i]="branch"
  OPTIONS[$i]="${b} [branch]"
  i=$((i + 1))
done
for t in "${TAGS[@]}"; do
  NAMES[$i]="$t"
  KINDS[$i]="tag"
  OPTIONS[$i]="${t} [tag]"
  i=$((i + 1))
done

CURRENT="$(repo_git describe --tags --exact-match 2>/dev/null || repo_git rev-parse --abbrev-ref HEAD 2>/dev/null || echo "?")"
echo "Current checkout: $CURRENT"
echo ""

TARGET=""
KIND=""
if [[ $# -ge 1 ]]; then
  TARGET="$1"
  found=0
  j=0
  while [[ $j -lt $i ]]; do
    if [[ "${NAMES[$j]}" == "$TARGET" ]]; then
      KIND="${KINDS[$j]}"
      found=1
      break
    fi
    j=$((j + 1))
  done
  if [[ "$found" -ne 1 ]]; then
    echo "Error: '$TARGET' is not a branch or tag on $REMOTE." >&2
    echo "Available branches:" >&2
    printf '  %s\n' "${BRANCHES[@]}" >&2
    echo "Available tags:" >&2
    printf '  %s\n' "${TAGS[@]}" >&2
    exit 1
  fi
else
  PS3="Enter number (or Ctrl+C to cancel): "
  select choice in "${OPTIONS[@]}"; do
    if [[ -z "$choice" ]]; then
      echo "Invalid selection."
      continue
    fi
    j=0
    found_sel=0
    while [[ $j -lt $i ]]; do
      if [[ "${OPTIONS[$j]}" == "$choice" ]]; then
        TARGET="${NAMES[$j]}"
        KIND="${KINDS[$j]}"
        found_sel=1
        break
      fi
      j=$((j + 1))
    done
    if [[ "$found_sel" -eq 1 ]]; then
      break
    fi
    echo "Invalid selection."
  done
fi

if [[ -z "$TARGET" || -z "$KIND" ]]; then
  echo "Nothing selected."
  exit 1
fi

DIRTY="$(repo_git status --porcelain 2>/dev/null || true)"
if [[ -n "$DIRTY" ]]; then
  echo "Warning: working tree has uncommitted changes."
  echo "          Checkout discards tracked edits and removes untracked files."
  echo "          Ignored files (.env, data, ssh) stay."
  echo ""
  if [[ "${LUX_UPGRADE_YES:-}" == "1" ]]; then
    echo "LUX_UPGRADE_YES=1: continuing without prompt."
  else
    read -r -p "Continue? [y/N] " cont
    if [[ ! "$cont" =~ ^[Yy] ]]; then
      echo "Aborted."
      exit 0
    fi
  fi
fi

echo ""

if [[ "$KIND" == "branch" ]]; then
  REMOTE_REF="${REMOTE}/${TARGET}"
  if ! repo_git rev-parse --verify "$REMOTE_REF" >/dev/null 2>&1; then
    lux_git git fetch "$REMOTE" || true
  fi
  if ! repo_git rev-parse --verify "$REMOTE_REF" >/dev/null 2>&1; then
    echo "Error: missing ref $REMOTE_REF after fetch." >&2
    exit 1
  fi
  echo "Checking out branch $TARGET (tracking $REMOTE_REF) ..."
  if repo_git show-ref --verify --quiet "refs/heads/$TARGET"; then
    lux_git git checkout -f "$TARGET"
  else
    lux_git git checkout -B "$TARGET" "$REMOTE_REF"
  fi
  lux_git git reset --hard "$REMOTE_REF"
else
  echo "Checking out tag $TARGET (detached HEAD) ..."
  lux_git git fetch "$REMOTE" "refs/tags/$TARGET:refs/tags/$TARGET" || true
  if ! COMMIT="$(repo_git rev-parse --verify --quiet "refs/tags/$TARGET^{commit}")"; then
    echo "Error: tag '$TARGET' not found after fetch." >&2
    exit 1
  fi
  if ! lux_verify_signed_tag "$TARGET"; then
    exit 1
  fi
  # With a pinned key, only the commit inside the signed text counts.
  COMMIT="${LUX_VERIFIED_COMMIT:-$COMMIT}"
  lux_git git checkout -f --detach "$COMMIT"
  if [[ "$(repo_git rev-parse HEAD)" != "$COMMIT" ]]; then
    echo "Error: the checkout does not match tag '$TARGET'." >&2
    exit 1
  fi
fi

echo ""
echo "Removing untracked files so this build matches $TARGET ..."
if ! repo_git clean -fd; then
  echo "Error: some untracked files could not be removed, so nothing was rebuilt. If they belong to root, delete them with sudo and run this again." >&2
  exit 1
fi

echo ""
echo "Rebuilding and restarting stack ..."
lux_compose up -d --build

echo ""
echo "Done. Running:"
repo_git log -1 --oneline
echo ""
echo "Tip: confirm UI version under Settings → About."
