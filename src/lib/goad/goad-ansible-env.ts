/**
 * Shell snippets for GOAD SSH sessions on the Ludus host.
 *
 * - {@link buildLudusAnsibleEnvShell} — Ansible env vars matching Ludus range deploy
 *   (collections/roles under the Ludus user tree) plus GOAD's shared `ansible/roles`
 *   (extensions' ansible.cfg `roles_path` is overridden by `ANSIBLE_ROLES_PATH`).
 * - {@link buildEnsureGoadVenvShell} — bootstrap ~/.goad/.venv + pip deps (recreate if broken).
 *
 * Galaxy roles/collections are installed via Ludus API (POST /ansible/collection,
 * POST /ansible/role) in {@link ensureGoadAnsibleRequirements} — not ansible-galaxy
 * over SSH — so installs are Ludus-tracked and visible in LUX.
 *
 * Paths must come from {@link resolveGoadPath} / {@link resolveLudusInstallPath}.
 */
export function buildLudusAnsibleEnvShell(
  ludusInstallPath: string,
  goadPath?: string,
  /** Ludus username. Collections live in /opt/ludus/users/<name>/.ansible, not $HOME. */
  ansibleUser?: string,
  /** When true, also export SSH pipelining + a higher fork count for this session. */
  opts?: { speedups?: boolean },
): string {
  const root = ludusInstallPath.replace(/'/g, "")
  const goadRoot = goadPath?.replace(/'/g, "")
  const named = ansibleUser?.trim().toLowerCase()
  const userLine =
    named && /^[a-z_][a-z0-9_-]{0,31}$/.test(named)
      ? `_LUX_ANSIBLE_USER='${named}'`
      : `_LUX_ANSIBLE_USER="$(whoami)"`
  // ANSIBLE_ROLES_PATH replaces ansible.cfg roles_path — must include GOAD shared
  // roles (common, commonwkstn, …) that extensions resolve via ../../../ansible/roles.
  const rolesPath = goadRoot
    ? `$_LUX_GOAD_ROOT/ansible/roles:$_LUX_LUDUS_ROOT/users/$_LUX_ANSIBLE_USER/.ansible/roles:$_LUX_LUDUS_ROOT/resources/global-roles`
    : `$_LUX_LUDUS_ROOT/users/$_LUX_ANSIBLE_USER/.ansible/roles:$_LUX_LUDUS_ROOT/resources/global-roles`
  return [
    `_LUX_LUDUS_ROOT='${root}'`,
    ...(goadRoot ? [`_LUX_GOAD_ROOT='${goadRoot}'`] : []),
    userLine,
    `_LUX_LUDUS_COLLECTIONS="$_LUX_LUDUS_ROOT/users/$_LUX_ANSIBLE_USER/.ansible/collections"`,
    `export ANSIBLE_HOME="$_LUX_LUDUS_ROOT/users/$_LUX_ANSIBLE_USER/.ansible"`,
    `export ANSIBLE_COLLECTIONS_PATH="$_LUX_LUDUS_COLLECTIONS:/usr/share/ansible/collections"`,
    `export ANSIBLE_ROLES_PATH="${rolesPath}"`,
    // Controller temp must not be ANSIBLE_HOME/tmp: that dir is often mode 700
    // and owned by the ludus service account.
    `export ANSIBLE_SSH_CONTROL_PATH_DIR="$HOME/.goad/ansible-cp"`,
    `export ANSIBLE_LOCAL_TEMP="$HOME/.goad/ansible-local"`,
    // Connection speedups (env outranks any ansible.cfg). Pipelining removes an
    // SSH round trip per task on Linux guests; WinRM ignores it. Forks lift the
    // default 5 so larger ranges stop serializing. No playbook is edited.
    ...(opts?.speedups
      ? [`export ANSIBLE_PIPELINING=True`, `export ANSIBLE_FORKS=20`]
      : []),
    `mkdir -p "$ANSIBLE_HOME/collections" "$ANSIBLE_HOME/roles" "$ANSIBLE_SSH_CONTROL_PATH_DIR" "$ANSIBLE_LOCAL_TEMP" "$HOME/.goad/ansible-remote" "$HOME/.goad/py" 2>/dev/null || true`,
    `chmod 700 "$HOME/.goad/ansible-remote" 2>/dev/null || true`,
    `chmod 700 "$ANSIBLE_LOCAL_TEMP" 2>/dev/null || true`,
    // Ansible 2.18 sizes banners with ioctl(TIOCGWINSZ), not COLUMNS. The GOAD
    // PTY is 220 columns, so task lines fill with *. Report 80 columns only
    // inside ansible processes; GOAD's own tables stay full width.
    `printf '%s\\n' 'import os, sys, fcntl, struct, termios' 'argv0 = os.path.basename(sys.argv[0] if sys.argv else "")' 'if "ansible" in argv0:' '    _real = fcntl.ioctl' '    def _ioctl(fd, op, arg=0, mutate_flag=True):' '        if op == termios.TIOCGWINSZ:' '            return struct.pack("HHHH", 24, 80, 0, 0)' '        return _real(fd, op, arg, mutate_flag)' '    fcntl.ioctl = _ioctl' > "$HOME/.goad/py/sitecustomize.py"`,
    `export PYTHONPATH="$HOME/.goad/py\${PYTHONPATH:+:\$PYTHONPATH}"`,
  ].join("; ")
}

/**
 * Export per-process `GIT_CONFIG_*` `safe.directory` entries for the GOAD repo
 * root (canonical realpath plus symlink path when different) and any git
 * submodules declared in `.gitmodules` (recursively) plus their `.git/modules`
 * gitdirs.
 *
 * GOAD-mod runs `git submodule update --init --recursive` inside `goadPath`
 * before every extension provision. When a different Linux user (such as
 * `hotclone` or a non-root Ludus user) runs GOAD against a shared root-owned
 * checkout like `/opt/goad-mod`, Git 2.35.2+ aborts with "detected dubious
 * ownership". Exporting `GIT_CONFIG_COUNT` / `GIT_CONFIG_KEY_*` /
 * `GIT_CONFIG_VALUE_*` fixes fresh and already-installed hosts at runtime
 * without touching `~/.gitconfig` or using a wildcard `*`.
 *
 * Must remain POSIX `sh`-compatible (`dash` and `bash`) because direct user
 * SSH sessions run in the user's login shell.
 */
export function buildGoadGitSafeDirectoryShell(goadPath: string): string {
  const trimmed = goadPath.trim().replace(/\/+$/, "")
  if (!trimmed || !trimmed.startsWith("/") || trimmed === "/" || trimmed === "*") {
    return ""
  }
  const quotedRoot = trimmed.replace(/'/g, "'\\''")
  return [
    `_LUX_GIT_NL="$(printf '\\nx')"; _LUX_GIT_NL="\${_LUX_GIT_NL%x}"`,
    `_LUX_GIT_N=\${GIT_CONFIG_COUNT:-0}; case "$_LUX_GIT_N" in ''|*[!0-9]*) _LUX_GIT_N=0 ;; esac`,
    `_LUX_GIT_SEEN=""`,
    `_lux_add_safe_dir() { [ -n "$1" ] || return 0; case "$1" in /*) ;; *) return 0 ;; esac; [ "$1" != "/" ] && [ "$1" != "*" ] || return 0; case "\${_LUX_GIT_NL}\${_LUX_GIT_SEEN}\${_LUX_GIT_NL}" in *"\${_LUX_GIT_NL}$1\${_LUX_GIT_NL}"*) return 0 ;; esac; _LUX_GIT_SEEN="\${_LUX_GIT_SEEN}\${_LUX_GIT_SEEN:+\${_LUX_GIT_NL}}$1"; export "GIT_CONFIG_KEY_\${_LUX_GIT_N}=safe.directory"; export "GIT_CONFIG_VALUE_\${_LUX_GIT_N}=$1"; _LUX_GIT_N=$((_LUX_GIT_N + 1)); export "GIT_CONFIG_COUNT=\${_LUX_GIT_N}"; }`,
    `_LUX_GOAD_GIT_DIR='${quotedRoot}'`,
    `_LUX_GOAD_SAFE_ROOT="$(cd "$_LUX_GOAD_GIT_DIR" 2>/dev/null && pwd -P || printf '%s' "$_LUX_GOAD_GIT_DIR")"`,
    `_lux_add_safe_dir "$_LUX_GOAD_SAFE_ROOT"`,
    `if [ "$_LUX_GOAD_GIT_DIR" != "$_LUX_GOAD_SAFE_ROOT" ]; then _lux_add_safe_dir "$_LUX_GOAD_GIT_DIR"; fi`,
    `_LUX_GIT_Q="$_LUX_GOAD_SAFE_ROOT"; _LUX_GIT_DEPTH=0`,
    `while [ -n "$_LUX_GIT_Q" ] && [ "$_LUX_GIT_DEPTH" -lt 8 ]; do _LUX_GIT_NEXT=""; _LUX_GIT_QF=$(mktemp 2>/dev/null || true); [ -n "$_LUX_GIT_QF" ] || break; printf '%s\\n' "$_LUX_GIT_Q" > "$_LUX_GIT_QF"; while IFS= read -r _LUX_GIT_DIR; do [ -n "$_LUX_GIT_DIR" ] || continue; _LUX_GIT_GM="$_LUX_GIT_DIR/.gitmodules"; [ -f "$_LUX_GIT_GM" ] || continue; _LUX_GIT_SF=$(mktemp 2>/dev/null || true); [ -n "$_LUX_GIT_SF" ] || continue; git config --file "$_LUX_GIT_GM" --null --get-regexp '^submodule\\..*\\.path$' 2>/dev/null | tr '\\0' '\\n' > "$_LUX_GIT_SF" || true; while IFS= read -r _LUX_GIT_K && IFS= read -r _LUX_GIT_REL; do case "$_LUX_GIT_REL" in ''|/*) continue ;; esac; case "/$_LUX_GIT_REL/" in */../*) continue ;; esac; _LUX_GIT_SUB="$_LUX_GIT_DIR/$_LUX_GIT_REL"; _LUX_GIT_SUB_REAL="$(cd "$_LUX_GIT_SUB" 2>/dev/null && pwd -P || printf '%s' "$_LUX_GIT_SUB")"; case "$_LUX_GIT_SUB_REAL" in "$_LUX_GOAD_SAFE_ROOT"/*) _lux_add_safe_dir "$_LUX_GIT_SUB_REAL"; _LUX_GIT_NEXT="\${_LUX_GIT_NEXT}\${_LUX_GIT_NEXT:+\${_LUX_GIT_NL}}\${_LUX_GIT_SUB_REAL}" ;; esac; if [ "$_LUX_GIT_SUB" != "$_LUX_GIT_SUB_REAL" ]; then case "$_LUX_GIT_SUB" in "$_LUX_GOAD_SAFE_ROOT"/*) _lux_add_safe_dir "$_LUX_GIT_SUB" ;; esac; fi; if [ -f "$_LUX_GIT_SUB/.git" ]; then _LUX_GIT_GD=$(sed -n 's/^gitdir:[[:space:]]*//p' "$_LUX_GIT_SUB/.git" 2>/dev/null | head -n 1); if [ -n "$_LUX_GIT_GD" ]; then _LUX_GIT_GD_REAL="$(cd "$_LUX_GIT_SUB" 2>/dev/null && cd "$_LUX_GIT_GD" 2>/dev/null && pwd -P || true)"; case "$_LUX_GIT_GD_REAL" in "$_LUX_GOAD_SAFE_ROOT/.git/modules"/*) _lux_add_safe_dir "$_LUX_GIT_GD_REAL" ;; esac; fi; fi; done < "$_LUX_GIT_SF"; rm -f "$_LUX_GIT_SF" 2>/dev/null || true; done < "$_LUX_GIT_QF"; rm -f "$_LUX_GIT_QF" 2>/dev/null || true; _LUX_GIT_Q="$_LUX_GIT_NEXT"; _LUX_GIT_DEPTH=$((_LUX_GIT_DEPTH + 1)); done`,
  ].join("; ")
}

/**
 * Ensure GOAD's ~/.goad/.venv exists and has activate + python + pip deps (incl. rich).
 * Recreates a broken/partial venv (dir present but no activate) — common goad.sh failure mode.
 */
export function buildEnsureGoadVenvShell(
  goadPath: string,
  ludusInstallPath: string,
  ansibleUser?: string,
  opts?: { speedups?: boolean },
): string {
  const root = goadPath.replace(/'/g, "")
  // Keep each `if …; then …; fi` as ONE array element so `.join("; ")` never yields `then;`.
  return [
    buildLudusAnsibleEnvShell(ludusInstallPath, root, ansibleUser, opts),
    `mkdir -p "$HOME/.goad"`,
    `_LUX_VENV="$HOME/.goad/.venv"`,
    `_LUX_PIP="$_LUX_VENV/bin/pip"`,
    `_LUX_PY="$_LUX_VENV/bin/python3"`,
    `_LUX_ACT="$_LUX_VENV/bin/activate"`,
    `_LUX_NEW_VENV=0`,
    // Broken leftover: directory exists but activate/python missing → goad.sh skips create and fails.
    `if [ ! -f "$_LUX_ACT" ] || [ ! -x "$_LUX_PY" ]; then rm -rf "$_LUX_VENV"; python3 -m venv "$_LUX_VENV" || { echo "[-] Failed to create GOAD venv at $_LUX_VENV (install python3-venv / python3.*-venv on the Ludus host)."; exit 1; }; _LUX_NEW_VENV=1; fi`,
    `if [ ! -f "$_LUX_ACT" ] || [ ! -x "$_LUX_PY" ]; then echo "[-] GOAD venv incomplete after create ($_LUX_ACT)."; exit 1; fi`,
    `_LUX_PIP="$_LUX_VENV/bin/pip"`,
    `_LUX_PY="$_LUX_VENV/bin/python3"`,
    // Install GOAD requirements on first create OR when rich (goad.py dep) is missing.
    `if [ -x "$_LUX_PY" ]; then _LUX_VER=$("$_LUX_PY" -c 'import sys; print(f"{sys.version_info[0]}{sys.version_info[1]:02d}{sys.version_info[2]:02d}")' 2>/dev/null || echo 0); if [ "$_LUX_VER" -ge 31100 ] 2>/dev/null; then _LUX_REQ=requirements_311.yml; else _LUX_REQ=requirements.yml; fi; _LUX_NEED_PIP=0; if [ "$_LUX_NEW_VENV" = 1 ]; then _LUX_NEED_PIP=1; fi; if ! "$_LUX_PY" -c "import rich" 2>/dev/null; then _LUX_NEED_PIP=1; fi; if [ "$_LUX_NEED_PIP" = 1 ] && [ -x "$_LUX_PIP" ]; then if [ -f "$_LUX_GOAD_ROOT/$_LUX_REQ" ]; then "$_LUX_PIP" install -r "$_LUX_GOAD_ROOT/$_LUX_REQ" || { echo "[-] pip install -r $_LUX_GOAD_ROOT/$_LUX_REQ failed"; exit 1; }; else "$_LUX_PIP" install rich || { echo "[-] pip install rich failed"; exit 1; }; fi; fi; fi`,
  ].join("; ")
}

/** @deprecated Use {@link buildEnsureGoadVenvShell}. */
export const buildEnsureGoadAnsibleEnvShell = buildEnsureGoadVenvShell

/**
 * Present in every installed Galaxy collection.
 * galaxy.yml is source metadata and is excluded from the built artifact.
 */
export const GOAD_COLLECTION_FALLBACK_CANARY = "MANIFEST.json"

/**
 * Relative path under ansible_collections/&lt;ns&gt;/&lt;name&gt;/ proving a collection is usable.
 * community.mysql 5.x removed plugins/modules/mysql_user.py and redirects to ansible.mysql.
 */
export const GOAD_COLLECTION_CANARY_FILES: Record<string, string> = {
  "ansible.windows": "plugins/modules/win_dns_client.ps1",
  "community.windows": "plugins/modules/win_http_proxy.ps1",
  "ansible.mysql": "plugins/modules/mysql_user.py",
}

/** Canary relative path for a namespace.name collection, or null when the name is not a FQCN. */
export function goadCollectionCanaryRel(name: string): string | null {
  const parts = name.split(".")
  if (parts.length !== 2 || !parts[0] || !parts[1]) return null
  if (!/^[A-Za-z0-9_]+$/.test(parts[0]) || !/^[A-Za-z0-9_]+$/.test(parts[1])) return null
  return GOAD_COLLECTION_CANARY_FILES[name] ?? GOAD_COLLECTION_FALLBACK_CANARY
}

/** SSH check that required collection plugin files exist under the Ludus user tree. */
export function buildVerifyGoadCollectionsShell(
  ludusInstallPath: string,
  collectionNames: string[],
  ansibleUser?: string,
): string {
  const checks = collectionNames
    .map((name) => {
      const rel = goadCollectionCanaryRel(name)
      if (!rel) return ""
      const [ns, col] = name.split(".")
      if (!ns || !col) return ""
      const file = `$_LUX_LUDUS_COLLECTIONS/ansible_collections/${ns}/${col}/${rel}`
      return `[ -f "${file}" ] || echo "FAIL:${name}"`
    })
    .filter(Boolean)

  if (checks.length === 0) {
    return `${buildLudusAnsibleEnvShell(ludusInstallPath, undefined, ansibleUser)}; echo LUX_ANSIBLE_VERIFY_DONE`
  }

  return [
    buildLudusAnsibleEnvShell(ludusInstallPath, undefined, ansibleUser),
    ...checks,
    `echo LUX_ANSIBLE_VERIFY_DONE`,
  ].join("; ")
}
