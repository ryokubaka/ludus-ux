import fs from "node:fs"
import path from "node:path"
import { shellSingleQuote } from "@/lib/templates/template-packer-paths"
import { isLuxReleaseTag } from "@/lib/lux/lux-version"

const DATA_DIR = process.env.DATA_DIR || path.join(process.cwd(), "data")

export const LUX_UPGRADE_LOG_NAME = "lux-upgrade.log"

export type LuxHostCapability = {
  canSwitch: boolean
  repoPath: string | null
  dirty: boolean
  checkout: string | null
  reason: string | null
}

export function luxUpgradeLogPath(): string {
  return path.join(DATA_DIR, LUX_UPGRADE_LOG_NAME)
}

/** Bind mount target for SQLite/task data in the ludus-ux service (see docker-compose.yml). */
export const LUX_DATA_MOUNT_DEST = "/app/data"

export type LuxHostProbeOptions = {
  /** Running ludus-ux container name or id (from Docker API, not hardcoded on the host). */
  containerRef: string
  /** POSIX paths safe to test directly on the host shell (Linux paths, LUX_REPO_PATH, etc.). */
  candidates: string[]
  /** Raw paths from the Docker API (often client paths like E:/…); translated on the host when needed. */
  clientPaths?: string[]
}

/** Normalize paths from Docker inspect (CRLF, backslashes); no host-specific rewriting. */
export function normalizeLuxHostRepoPath(raw: string): string {
  return raw.trim().replace(/\r/g, "").replace(/\\/g, "/").replace(/\/+$/, "")
}

export function isSafeDockerContainerRef(ref: string): boolean {
  const r = ref.trim()
  if (!r || r.length > 128) return false
  return /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(r)
}

export function isSafeLuxRepoPath(raw: string): boolean {
  const p = normalizeLuxHostRepoPath(raw)
  if (!p || p.includes("\0") || p.includes("\n") || p.includes("..")) return false
  if (/[;&|$`<>()]/.test(p)) return false
  if (p.startsWith("/")) return /^\/[A-Za-z0-9._/-]+$/.test(p)
  if (/^[A-Za-z]:\/[A-Za-z0-9._/ -]+$/.test(p)) return true
  return false
}

export function resolveConfiguredLuxRepoPath(): string | null {
  const raw = (process.env.LUX_REPO_PATH ?? "").trim()
  if (!raw) return null
  const norm = normalizeLuxHostRepoPath(raw)
  return isSafeLuxRepoPath(norm) ? norm : null
}

/** Repo root directory from a /app/data bind-mount Source (handles \\ and mixed separators). */
export function bindMountRepoRoot(source: string): string | null {
  const norm = normalizeLuxHostRepoPath(source.trim())
  if (!norm || norm === "." || norm === "/") return null
  const slash = norm.lastIndexOf("/")
  if (slash <= 0) return null
  const root = norm.slice(0, slash)
  return isSafeLuxRepoPath(root) ? root : null
}

/** Paths with a drive letter are not usable inside the POSIX host shell nsenter uses. */
export function filterHostShellRepoCandidates(paths: readonly string[]): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  for (const raw of paths) {
    const norm = normalizeLuxHostRepoPath(raw)
    if (!isSafeLuxRepoPath(norm) || seen.has(norm)) continue
    if (/^[A-Za-z]:\//.test(norm)) continue
    seen.add(norm)
    out.push(norm)
  }
  return out
}

const HOST_DOCKER_SOCKET = (process.env.DOCKER_HOST ?? "unix:///var/run/docker.sock").replace(/'/g, "'\\''")

/**
 * scripts/lux-git-identity.sh from this build. The host shell is root, so it
 * must not source the copy in a checkout that another account can write.
 */
function gitIdentityShell(): string {
  return fs.readFileSync(path.join(process.cwd(), "scripts", "lux-git-identity.sh"), "utf8")
}

/** Shared shell prefix for nsenter host scripts (cwd, PATH, docker CLI). */
export function hostShellScriptPreambleLines(): string[] {
  return [
    `cd / 2>/dev/null || cd /tmp`,
    `export PWD=/ HOME=/root`,
    `export PATH="/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:$PATH"`,
    `export DOCKER_HOST='${HOST_DOCKER_SOCKET}'`,
    `_LUX_DOCKER=""`,
    `_lux_docker() { if [ -n "$_LUX_DOCKER" ]; then "$_LUX_DOCKER" "$@"; return $?; fi; for _c in docker /usr/bin/docker /usr/local/bin/docker; do if command -v "$_c" >/dev/null 2>&1; then _LUX_DOCKER="$_c"; "$_LUX_DOCKER" "$@"; return $?; fi; done; return 127; }`,
  ]
}

export function hostShellScriptPreamble(): string {
  return hostShellScriptPreambleLines().join("; ")
}

/** Linux refuses to start a program with a single argument this long (MAX_ARG_STRLEN). */
export const LINUX_MAX_ARG_BYTES = 131_072

/** Avoid nested sh -c quoting bugs by piping a base64-encoded script to /bin/sh on the host. */
export function wrapEncodedHostShellScript(innerLines: string[]): string {
  const inner = innerLines.join("\n")
  const b64 = Buffer.from(inner, "utf8").toString("base64")
  if (!/^[A-Za-z0-9+/=]+$/.test(b64)) {
    throw new Error("Host shell script produced unexpected base64")
  }
  const command = `cd / 2>/dev/null || cd /tmp; printf '%s' '${b64}' | base64 -d | /bin/sh`
  // The host shell receives this as one argument.
  if (command.length >= LINUX_MAX_ARG_BYTES) {
    throw new Error("Host shell script exceeds the size limit of one command argument")
  }
  return command
}

/**
 * The host script puts system directories ahead of $PATH so nsenter finds
 * docker and git. Tests prepend a stub directory; this puts that $PATH first.
 */
export function hostScriptCallerPathFirst(command: string): string {
  const match = /printf '%s' '([A-Za-z0-9+/=]+)' \| base64 -d \| \/bin\/sh$/.exec(command)
  if (!match) throw new Error("unexpected host script wrapper")
  const inner = Buffer.from(match[1], "base64").toString("utf8")
  const systemPath = 'export PATH="/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:$PATH"'
  if (!inner.includes(systemPath)) throw new Error("host script no longer sets the system PATH this way")
  const rewritten = inner.replace(
    systemPath,
    'export PATH="$PATH:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"',
  )
  return command.replace(match[1], Buffer.from(rewritten, "utf8").toString("base64"))
}

/** Shell helpers: map Docker API client paths to paths the POSIX host shell can stat (e.g. bind-mount mirrors). */
export function hostClientPathResolverLines(): string[] {
  return [
    `_lux_norm_path() { printf '%s' "$1"; }`,
    `_lux_path_tail() { _lux_norm_path "$1" | sed 's|^[A-Za-z]:||'; }`,
    `_lux_try_host_roots() { _T="$1"; _T="\${_T#/}"; if [ -d /run/desktop/mnt/host ]; then for _H in /run/desktop/mnt/host/*/; do _lux_try_repo "\${_H%/}/$_T"; [ -n "$REPO" ] && return 0; done; fi; if [ -d /mnt ]; then for _H in /mnt/*/; do _lux_try_repo "\${_H%/}/$_T"; [ -n "$REPO" ] && return 0; done; fi; return 1; }`,
    `_lux_try_client_path() { _P="$(_lux_norm_path "$1")"; _lux_try_repo "$_P"; [ -n "$REPO" ] && return 0; _lux_try_repo "$(dirname "$_P")"; [ -n "$REPO" ] && return 0; _T="$(_lux_path_tail "$_P")"; _lux_try_repo "$_T"; [ -n "$REPO" ] && return 0; _lux_try_host_roots "$(dirname "$_T")"; [ -n "$REPO" ] && return 0; _lux_try_host_roots "$_T"; return 1; }`,
  ]
}

export function hostClientPathResolverShell(): string {
  return hostClientPathResolverLines().join("; ")
}

export function buildHostProbeCmd(opts: LuxHostProbeOptions): string {
  const containerRef = isSafeDockerContainerRef(opts.containerRef)
    ? opts.containerRef.trim()
    : "ludus-ux"
  const quotedContainer = shellSingleQuote(containerRef)
  const candidates = [
    ...new Set(
      opts.candidates.map((c) => normalizeLuxHostRepoPath(c)).filter((c) => isSafeLuxRepoPath(c)),
    ),
  ]
  const inspectWd = `_lux_docker inspect -f '{{index .Config.Labels "com.docker.compose.project.working_dir"}}' ${quotedContainer}`
  const inspectData = `_lux_docker inspect -f '{{range .Mounts}}{{if eq .Destination "${LUX_DATA_MOUNT_DEST}"}}{{.Source}}{{end}}{{end}}' ${quotedContainer}`
  const tryCandidates =
    candidates.length > 0
      ? candidates.map((c) => `_lux_try_repo ${shellSingleQuote(c)}`).join("; ")
      : ""
  const clientPaths = [
    ...new Set(
      (opts.clientPaths ?? [])
        .map((p) => normalizeLuxHostRepoPath(p))
        .filter((p) => p.length > 0 && p.length <= 512 && isSafeLuxRepoPath(p)),
    ),
  ]
  const inner: string[] = [
    ...hostShellScriptPreambleLines(),
    `REPO=""`,
    `_lux_try_repo() { if [ -n "$1" ] && [ "$1" != "." ] && [ -f "$1/docker-compose.yml" ]; then REPO="$1"; fi }`,
    ...hostClientPathResolverLines(),
    ...clientPaths.map((c) => `_lux_try_client_path ${shellSingleQuote(c)}`),
    `DATA_SRC=$(${inspectData} 2>/dev/null || true); _lux_try_client_path "$DATA_SRC"`,
    `if [ -z "$REPO" ]; then _WD=$(${inspectWd} 2>/dev/null || true); _lux_try_client_path "$_WD"; fi`,
  ]
  if (tryCandidates) {
    inner.push(`if [ -z "$REPO" ]; then ${tryCandidates}; fi`)
  }
  inner.push(
    `printf 'repo=%s\\n' "$REPO"`,
    `if [ -z "$REPO" ]; then printf 'ok=no\\nreason=not_found\\n'; exit 0; fi`,
    `if [ ! -f "$REPO/docker-compose.yml" ]; then printf 'compose=no\\n'; else printf 'compose=yes\\n'; fi`,
    `if [ ! -f "$REPO/scripts/upgrade.sh" ]; then printf 'script=no\\n'; else printf 'script=yes\\n'; fi`,
    `if [ ! -d "$REPO/.git" ]; then printf 'git=no\\n'; else printf 'git=yes\\n'; fi`,
    `if ! cd "$REPO"; then printf 'ok=no\\nreason=not_found\\n'; exit 0; fi`,
    gitIdentityShell(),
    `GIT_ROOT=$(pwd -P)`,
    `GIT_CONFIG_COUNT=9`,
    `GIT_CONFIG_KEY_0=safe.directory`,
    `GIT_CONFIG_VALUE_0="$GIT_ROOT"`,
    `GIT_CONFIG_KEY_1=core.fsmonitor`,
    `GIT_CONFIG_VALUE_1=false`,
    `GIT_CONFIG_KEY_2=core.hooksPath`,
    `GIT_CONFIG_VALUE_2=/dev/null`,
    `GIT_CONFIG_KEY_3=core.sshCommand`,
    `GIT_CONFIG_VALUE_3=/bin/false`,
    `GIT_CONFIG_KEY_4=core.pager`,
    `GIT_CONFIG_VALUE_4=cat`,
    `GIT_CONFIG_KEY_5=core.autocrlf`,
    `GIT_CONFIG_VALUE_5=false`,
    `GIT_CONFIG_KEY_6=protocol.ext.allow`,
    `GIT_CONFIG_VALUE_6=never`,
    `GIT_CONFIG_KEY_7=protocol.file.allow`,
    `GIT_CONFIG_VALUE_7=never`,
    `GIT_CONFIG_KEY_8=diff.external`,
    `GIT_CONFIG_VALUE_8=""`,
    `export GIT_CONFIG_COUNT GIT_CONFIG_KEY_0 GIT_CONFIG_VALUE_0 GIT_CONFIG_KEY_1 GIT_CONFIG_VALUE_1 GIT_CONFIG_KEY_2 GIT_CONFIG_VALUE_2 GIT_CONFIG_KEY_3 GIT_CONFIG_VALUE_3 GIT_CONFIG_KEY_4 GIT_CONFIG_VALUE_4 GIT_CONFIG_KEY_5 GIT_CONFIG_VALUE_5 GIT_CONFIG_KEY_6 GIT_CONFIG_VALUE_6 GIT_CONFIG_KEY_7 GIT_CONFIG_VALUE_7 GIT_CONFIG_KEY_8 GIT_CONFIG_VALUE_8`,
    `if ! lux_require_owner 2>/dev/null; then printf 'ok=no\\nreason=owner\\n'; exit 0; fi`,
    `if ! lux_as_owner git rev-parse --is-inside-work-tree >/dev/null 2>&1; then printf 'git_ok=no\\n'; printf 'ok=no\\nreason=git_failed\\n'; exit 0; fi`,
    `DIRTY=$(lux_as_owner git status --porcelain 2>/dev/null) || { printf 'git_ok=no\\n'; printf 'ok=no\\nreason=git_failed\\n'; exit 0; }`,
    `if [ -n "$DIRTY" ]; then printf 'dirty=yes\\n'; else printf 'dirty=no\\n'; fi`,
    `printf 'checkout=%s\\n' "$(lux_as_owner git describe --tags --exact-match 2>/dev/null || lux_as_owner git rev-parse --abbrev-ref HEAD 2>/dev/null || echo unknown)"`,
    `printf 'ok=yes\\n'`,
  )
  return wrapEncodedHostShellScript(inner)
}

const OWNER_SWITCH_REASON =
  "This clone belongs to an account the Docker host cannot run git as. Install util-linux (runuser or setpriv) on that host, or run scripts/upgrade.sh there as the owner."

export function parseHostProbe(output: string): LuxHostCapability {
  const text = output.replace(/\r\n/g, "\n").replace(/\r/g, "\n")
  const repoRaw = /^repo=(.*)$/m.exec(text)?.[1]?.trim() ?? ""
  const repoNorm = normalizeLuxHostRepoPath(repoRaw)
  const repoPath = isSafeLuxRepoPath(repoNorm) ? repoNorm : null
  const compose = /^compose=yes$/m.test(text)
  const script = /^script=yes$/m.test(text)
  const git = /^git=yes$/m.test(text)
  const dirty = /^dirty=yes$/m.test(text)
  const checkout = /^checkout=(.*)$/m.exec(text)?.[1]?.trim() || null

  if (!repoPath) {
    return {
      canSwitch: false,
      repoPath: null,
      dirty: false,
      checkout: null,
      reason:
        "Could not find the LUX git clone on the Docker host. Run Compose from the ludus-ux checkout (with ./data mounted at /app/data), or set LUX_REPO_PATH as an override.",
    }
  }
  if (/^reason=owner$/m.test(text)) {
    return { canSwitch: false, repoPath, dirty: false, checkout: null, reason: OWNER_SWITCH_REASON }
  }
  if (/^git_ok=no$/m.test(text) || /^reason=git_failed$/m.test(text)) {
    return {
      canSwitch: false,
      repoPath,
      dirty: false,
      checkout,
      reason:
        "Git could not read this clone, so upgrade and downgrade stay off until git can inspect the working tree.",
    }
  }
  if (!compose || !script || !git) {
    return {
      canSwitch: false,
      repoPath,
      dirty,
      checkout,
      reason:
        "The resolved directory is missing docker-compose.yml, scripts/upgrade.sh, or a git checkout. Start Compose from the ludus-ux repo root, or set LUX_REPO_PATH to that directory.",
    }
  }
  return { canSwitch: true, repoPath, dirty, checkout, reason: null }
}

export type LuxOriginRefs = {
  url: string
  heads: string[]
  tags: string[]
  error?: string
}

/**
 * List vX.Y.Z heads and tags from the clone's own remote.
 * The remote name comes from `git remote` and is checked before it is used.
 * Git runs as the checkout owner. On Docker Desktop the SSH key comes from the
 * Windows profile that started the container.
 */
export function buildHostReleaseRefsCmd(repoPath: string): string {
  if (!isSafeLuxRepoPath(repoPath)) throw new Error("Unsafe repository path")
  const repo = shellSingleQuote(normalizeLuxHostRepoPath(repoPath))
  const script = `
REPO=${repo}
if [ ! -f "$REPO/docker-compose.yml" ] || [ ! -f "$REPO/scripts/upgrade.sh" ] || [ ! -d "$REPO/.git" ]; then
  printf 'ok=no\\nreason=not_found\\n'
  exit 0
fi
cd "$REPO" || { printf 'ok=no\\nreason=not_found\\n'; exit 0; }
${gitIdentityShell()}
lux_require_owner 2>/dev/null || { printf 'ok=no\\nreason=owner\\n'; exit 0; }
GIT_ROOT=$(pwd -P)
export GIT_CONFIG_COUNT=8
export GIT_CONFIG_KEY_0=safe.directory
export GIT_CONFIG_VALUE_0="$GIT_ROOT"
export GIT_CONFIG_KEY_1=core.fsmonitor
export GIT_CONFIG_VALUE_1=false
export GIT_CONFIG_KEY_2=core.hooksPath
export GIT_CONFIG_VALUE_2=/dev/null
export GIT_CONFIG_KEY_3=core.pager
export GIT_CONFIG_VALUE_3=cat
export GIT_CONFIG_KEY_4=core.autocrlf
export GIT_CONFIG_VALUE_4=false
export GIT_CONFIG_KEY_5=protocol.ext.allow
export GIT_CONFIG_VALUE_5=never
export GIT_CONFIG_KEY_6=protocol.file.allow
export GIT_CONFIG_VALUE_6=never
export GIT_CONFIG_KEY_7=diff.external
export GIT_CONFIG_VALUE_7=""
REMOTE=""
if lux_as_owner git remote | grep -qx origin; then
  REMOTE=origin
else
  REMOTE=$(lux_as_owner git remote | head -n 1)
fi
case "$REMOTE" in
  "") printf 'ok=no\\nreason=no_remote\\n'; exit 0 ;;
  *[!A-Za-z0-9._-]*) printf 'ok=no\\nreason=remote\\n'; exit 0 ;;
esac
URL=$(lux_as_owner git remote get-url "$REMOTE" 2>/dev/null || true)
URL=$(printf '%s' "$URL" | head -n 1 | tr -d '\\015')
printf 'url=%s\\n' "$URL"
lux_ls() {
  if command -v timeout >/dev/null 2>&1; then
    lux_run_git "$URL" -- timeout 40 git ls-remote --heads --tags "$REMOTE"
    return $?
  fi
  lux_run_git "$URL" -- git ls-remote --heads --tags "$REMOTE"
}
refs=$(lux_ls) || { printf 'ok=no\\nreason=ls_remote\\n'; exit 0; }
printf '%s\\n' "$refs" | while IFS=$(printf '\\011') read -r _sha ref; do
  name=""
  kind=""
  case "$ref" in
    refs/heads/*)
      name=\${ref#refs/heads/}
      kind=head
      ;;
    refs/tags/*)
      name=\${ref#refs/tags/}
      name=\${name%"^{}"}
      kind=tag
      ;;
    *) continue ;;
  esac
  printf '%s' "$name" | grep -Eq '^v[0-9]+\\.[0-9]+\\.[0-9]+$' || continue
  printf '%s=%s\\n' "$kind" "$name"
done
printf 'ok=yes\\n'
`
  return wrapEncodedHostShellScript(script.replace(/^\n/, "").split("\n"))
}

export function parseHostReleaseRefs(output: string): LuxOriginRefs {
  const text = output.replace(/\r\n/g, "\n").replace(/\r/g, "\n")
  const urlLine = /^url=(.*)$/m.exec(text)?.[1]?.trim() ?? ""
  const url = urlLine.length > 500 || /[\r\n\0]/.test(urlLine) ? "" : urlLine
  const heads = new Set<string>()
  const tags = new Set<string>()
  for (const match of text.matchAll(/^(head|tag)=(\S+)$/gm)) {
    const name = match[2] ?? ""
    if (!isLuxReleaseTag(name)) continue
    if (match[1] === "head") heads.add(name)
    else tags.add(name)
  }
  if (!/^ok=yes$/m.test(text)) {
    const reason = /^reason=(not_found|no_remote|remote|owner|ls_remote)$/m.exec(text)?.[1] ?? "ls_remote"
    const error =
      reason === "not_found"
        ? "Could not find the LUX git clone on this host."
        : reason === "no_remote" || reason === "remote"
          ? "This LUX clone has no usable git remote."
          : reason === "owner"
            ? OWNER_SWITCH_REASON
          : "Could not list branches and tags from this install's git remote."
    return { url, heads: [...heads], tags: [...tags], error }
  }
  if (!url) {
    return { url: "", heads: [], tags: [], error: "This LUX clone has no usable git remote." }
  }
  return { url, heads: [...heads], tags: [...tags] }
}

const TRUSTED_KEY_PATH = /^\/[A-Za-z0-9._/-]+$/
const TRUSTED_FPR = /^[A-Fa-f0-9]{40}(?:[A-Fa-f0-9]{24})?$/

/** Host path and optional fingerprint for an in-app signed checkout. */
export function luxUpgradeTrustedSwitchEnv(
  env: NodeJS.ProcessEnv = process.env,
): { key: string | null; fpr: string | null } {
  const key = (env.LUX_UPGRADE_TRUSTED_KEY ?? "").trim()
  const fpr = (env.LUX_UPGRADE_TRUSTED_FPR ?? "").trim()
  if (!key && !fpr) return { key: null, fpr: null }
  if (!key || !TRUSTED_KEY_PATH.test(key) || key.includes("..")) {
    throw new Error("LUX_UPGRADE_TRUSTED_KEY must be an absolute host path without spaces")
  }
  if (fpr && !TRUSTED_FPR.test(fpr)) {
    throw new Error("LUX_UPGRADE_TRUSTED_FPR must be a hex fingerprint")
  }
  return { key, fpr: fpr || null }
}

export function upgradeStartArgs(repoPath: string, tag: string): string[] {
  const args = ["upgrade-start", repoPath, tag]
  const trusted = luxUpgradeTrustedSwitchEnv()
  if (trusted.key) args.push(trusted.key)
  if (trusted.fpr) args.push(trusted.fpr)
  return args
}

/**
 * `script` is this build's joined upgrade script. The host runs it from a
 * private temporary file, because root must not execute the copy in a checkout
 * another account can write.
 */
export function buildStartUpgradeCmd(
  repoPath: string,
  tag: string,
  script: string,
  containerRef?: string,
): string {
  if (!isSafeLuxRepoPath(repoPath)) {
    throw new Error("Unsafe repository path")
  }
  if (!isLuxReleaseTag(tag)) {
    throw new Error("Invalid release tag")
  }
  const ref = isSafeDockerContainerRef(containerRef ?? "")
    ? containerRef!.trim()
    : "ludus-ux"
  const dataInspect = `_lux_docker inspect -f '{{range .Mounts}}{{if eq .Destination "${LUX_DATA_MOUNT_DEST}"}}{{.Source}}{{end}}{{end}}' ${shellSingleQuote(ref)}`
  const service = [
    `bash "$LUX_UPGRADE_SCRIPT" "$TAG" >> "$LOG" 2>&1`,
    `ec=$?`,
    `rm -f "$LUX_UPGRADE_SCRIPT"`,
    `echo "LUX_UPGRADE_EXIT:$ec" >> "$LOG"`,
  ].join("; ")
  const trusted = luxUpgradeTrustedSwitchEnv()
  const trustedSetenv = [
    trusted.key ? `--setenv=LUX_UPGRADE_TRUSTED_KEY=${trusted.key}` : "",
    trusted.fpr ? `--setenv=LUX_UPGRADE_TRUSTED_FPR=${trusted.fpr}` : "",
  ].filter(Boolean).join(" ")
  return wrapEncodedHostShellScript([
    ...hostShellScriptPreambleLines(),
    `REPO=${shellSingleQuote(repoPath)}`,
    `TAG=${shellSingleQuote(tag)}`,
    `DATA=$(${dataInspect} 2>/dev/null || true)`,
    `if [ -z "$DATA" ]; then DATA="$REPO/data"; fi`,
    `mkdir -p "$DATA"`,
    `LOG="$DATA/lux-upgrade.log"`,
    `printf '%s\\n' "=== LUX switch to $TAG started $(date -u +%Y-%m-%dT%H:%M:%SZ) ===" > "$LOG"`,
    `command -v systemd-run >/dev/null 2>&1 || { echo "Error: systemd-run not found"; exit 1; }`,
    `SCRIPT=$(mktemp) || { echo "Error: could not create a temporary file"; exit 1; }`,
    `if ! printf '%s' '${Buffer.from(script, "utf8").toString("base64")}' | base64 -d > "$SCRIPT" || ! bash -n "$SCRIPT"; then rm -f "$SCRIPT"; echo "Error: could not write the upgrade script"; exit 1; fi`,
    `if systemd-run --collect --setenv=REPO="$REPO" --setenv=TAG="$TAG" --setenv=LOG="$LOG" --setenv=LUX_UPGRADE_YES=1 --setenv=LUX_UPGRADE_SCRIPT="$SCRIPT" ${trustedSetenv} /bin/bash -c ${shellSingleQuote(service)}; then echo started; else rm -f "$SCRIPT"; exit 1; fi`,
  ])
}

const SWITCH_START_LINE = /^=== LUX switch to \S+ started[^\n]*\n?/gm

function lastSwitchStartLine(raw: string): { start: number; end: number } | null {
  let found: { start: number; end: number } | null = null
  for (const match of raw.matchAll(SWITCH_START_LINE)) {
    const start = match.index
    if (start === undefined) continue
    found = { start, end: start + match[0].length }
  }
  return found
}

function joinLogParts(left: string, right: string): string {
  if (!left) return right
  if (!right) return left
  if (left.endsWith("\n") || right.startsWith("\n")) return left + right
  return `${left}\n${right}`
}

export function windowLuxUpgradeLog(raw: string, maxChars = 8000): string {
  if (maxChars <= 0) return ""
  if (raw.length <= maxChars) return raw

  const marker = lastSwitchStartLine(raw)
  if (!marker) return raw.slice(-maxChars)

  const fromMarker = raw.slice(marker.start)
  if (fromMarker.length <= maxChars) return fromMarker

  const markerText = raw.slice(marker.start, marker.end)
  const half = Math.floor(maxChars / 2)
  let headEnd = Math.min(raw.length, marker.start + Math.max(half, markerText.length))
  if (headEnd < marker.end) headEnd = marker.end
  if (headEnd < raw.length && raw[headEnd - 1] !== "\n") {
    const back = raw.lastIndexOf("\n", headEnd - 1)
    if (back + 1 >= marker.end) headEnd = back + 1
  }
  if (headEnd < marker.end) headEnd = marker.end
  const head = raw.slice(marker.start, headEnd)

  const exitPos = raw.lastIndexOf("LUX_UPGRADE_EXIT:")
  let exitLine = ""
  if (exitPos >= marker.start) {
    const exitEnd = raw.indexOf("\n", exitPos)
    exitLine = raw.slice(exitPos, exitEnd === -1 ? raw.length : exitEnd + 1)
  }

  const room = Math.max(0, maxChars - head.length)
  let tail = ""
  if (room > 0 && headEnd < raw.length) {
    let tailStart = Math.max(headEnd, raw.length - room)
    if (tailStart > headEnd && raw[tailStart - 1] !== "\n") {
      const nl = raw.indexOf("\n", tailStart)
      if (nl >= 0 && nl + 1 < raw.length) tailStart = nl + 1
    }
    tail = raw.slice(tailStart)
  }

  let combined = joinLogParts(head, tail)
  if (exitLine && !combined.includes(exitLine)) combined = joinLogParts(combined, exitLine)
  return combined
}

export function readLuxUpgradeLogTail(maxChars = 8000, logFile = luxUpgradeLogPath()): string {
  try {
    if (!fs.existsSync(logFile)) return ""
    const raw = fs.readFileSync(logFile, "utf8")
    return windowLuxUpgradeLog(raw, maxChars)
  } catch {
    return ""
  }
}
