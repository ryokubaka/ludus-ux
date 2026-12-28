#!/usr/bin/env bash
# Assemble scripts/lux-host/lux-host from scripts/lux-host/src/*.sh.
#
# Usage:
#   bash scripts/lux-host/build.sh          # build scripts/lux-host/lux-host
#   bash scripts/lux-host/build.sh --check  # verify committed file matches src + static checks
set -euo pipefail

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SRC_DIR="$DIR/src"
OUT="$DIR/lux-host"

CHECK=0
case "${1:-}" in
  "") ;;
  --check) CHECK=1 ;;
  *)
    echo "Usage: $0 [--check]" >&2
    exit 2
    ;;
esac

shopt -s nullglob
parts=()
while IFS= read -r p; do
  parts+=("$p")
done < <(LC_ALL=C printf '%s\n' "$SRC_DIR"/*.sh | LC_ALL=C sort)

if [[ ${#parts[@]} -eq 0 ]]; then
  echo "lux-host build: no source parts found in $SRC_DIR" >&2
  exit 1
fi

tmp="$(mktemp)"
trap 'rm -f -- "$tmp"' EXIT

cat "${parts[@]}" > "$tmp"

# Reject CRLF line endings.
if grep -q $'\r' "$tmp"; then
  echo "lux-host build: CRLF line endings detected in source parts" >&2
  exit 1
fi

# Verify bash syntax before installing or checking.
bash -n "$tmp"

# Static checks: no duplicate dispatch case arms and no undefined helper calls in dispatch.
python3 - "$tmp" <<'LUX_BUILD_CHECK_PY'
import re
import sys

path = sys.argv[1]
text = open(path, "r", encoding="utf-8").read()
lines = text.splitlines()

if not lines or lines[0] != "#!/bin/bash":
    sys.stderr.write("lux-host build: missing #!/bin/bash shebang on line 1\n")
    sys.exit(1)

if not re.search(r"^LUX_HOST_VERSION=\d+$", text, re.M):
    sys.stderr.write("lux-host build: missing LUX_HOST_VERSION=<n>\n")
    sys.exit(1)

# Collect top-level function definitions outside heredocs.
defined_funcs = set()
heredoc_end = None
heredoc_re = re.compile(r"<<-?\s*['\"]?([A-Za-z0-9_]+)['\"]?")
func_def_re = re.compile(r"^\s*(?:function\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*\(\)\s*\{?")

dispatch_start = None
for idx, line in enumerate(lines):
    if heredoc_end is not None:
        if line.strip() == heredoc_end:
            heredoc_end = None
        continue
    m_def = func_def_re.match(line)
    if m_def:
        defined_funcs.add(m_def.group(1))
    if dispatch_start is None and line == 'case "$op" in':
        dispatch_start = idx
    m_hd = heredoc_re.search(line)
    if m_hd:
        heredoc_end = m_hd.group(1)

if dispatch_start is None:
    sys.stderr.write('lux-host build: main dispatch `case "$op" in` not found\n')
    sys.exit(1)

# Parse the main dispatch case block, tracking nested case/esac and heredocs.
seen_arms = {}
dup_arms = []
called_helpers = []

# Helper prefixes used across lux-host functions.
helper_token_re = re.compile(
    r"(?:^|[;&|(\s])((?:hc_|patch_|cmd_|is_|assert_|reject_|select_|verify_|"
    r"read_upgrade_|list_origin_|lux_safe_|lux_run_|lux_git_|lux_profile_|"
    r"lux_ssh_|lux_stage_|goad_|b64_|path_controllable_)[a-z0-9_]+|"
    r"home_of|realpath_under|die|pvesh_path_ok|ludus_service_unit|sync_ludus_drop_in)\b"
)

depth = 0
heredoc_end = None
for idx in range(dispatch_start, len(lines)):
    line = lines[idx]
    lineno = idx + 1
    if heredoc_end is not None:
        if line.strip() == heredoc_end:
            heredoc_end = None
        continue

    stripped = line.strip()
    if stripped.startswith("#"):
        continue

    # Enter main or nested case
    if re.match(r"^\s*case\s+", line):
        depth += 1
        continue
    if re.match(r"^\s*esac\b", line):
        depth -= 1
        if depth == 0:
            break
        continue

    # Top-level case arm pattern (depth == 1, 2-space indent)
    if depth == 1:
        m_arm = re.match(r'^  ([A-Za-z0-9_.*"|/-]+)\)\s*$', line)
        if m_arm:
            for pat in m_arm.group(1).split("|"):
                if pat in seen_arms:
                    dup_arms.append((pat, seen_arms[pat], lineno))
                else:
                    seen_arms[pat] = lineno
            continue

    # Ignore inline function definitions inside dispatch (e.g. cleanup() in ludus-upgrade heredoc)
    code_part = line.split("#", 1)[0]
    for m_tok in helper_token_re.finditer(code_part):
        name = m_tok.group(1)
        # Skip variable assignments like name=... or references like "$name"
        end_pos = m_tok.end(1)
        if end_pos < len(code_part) and code_part[end_pos] == "=":
            continue
        start_pos = m_tok.start(1)
        if start_pos > 0 and code_part[start_pos - 1] in "$/.:'\"":
            continue
        called_helpers.append((name, lineno))

    m_hd = heredoc_re.search(line)
    if m_hd:
        heredoc_end = m_hd.group(1)

errors = []
for pat, first_line, dup_line in dup_arms:
    errors.append(f"duplicate case arm '{pat}' at line {dup_line} (first defined at line {first_line})")

missing_seen = set()
for name, lineno in called_helpers:
    if name not in defined_funcs and name not in missing_seen:
        missing_seen.add(name)
        errors.append(f"undefined helper '{name}' called at line {lineno}")

if errors:
    for err in errors:
        sys.stderr.write(f"lux-host build: {err}\n")
    sys.exit(1)
LUX_BUILD_CHECK_PY

if [[ "$CHECK" -eq 1 ]]; then
  if [[ ! -f "$OUT" ]]; then
    echo "lux-host build: $OUT does not exist; run scripts/lux-host/build.sh" >&2
    exit 1
  fi
  if ! cmp -s "$tmp" "$OUT"; then
    echo "lux-host build: $OUT is out of date with $SRC_DIR; run bash scripts/lux-host/build.sh" >&2
    exit 1
  fi
  echo "lux-host build: ok (${#parts[@]} parts)"
  exit 0
fi

cp "$tmp" "$OUT"
chmod 755 "$OUT"
echo "lux-host build: wrote $OUT (${#parts[@]} parts)"
