/**
 * GOAD SSH integration - runs server-side only.
 * Connects to the Ludus server via SSH and runs goad commands.
 *
 * All public GOAD functions accept an optional SSHCreds parameter.
 * When provided (user-facing operations), the logged-in user's own
 * SSH credentials are used so that GOAD runs in their personal context.
 * When omitted (e.g. admin/root operations like change-password), the
 * root credentials from the settings store are used as fallback.
 */

import type { NextRequest } from "next/server"
import { randomUUID } from "crypto"
import { Client as SSHClient, ConnectConfig, type ClientChannel } from "ssh2"
import type { GoadInstance, GoadCatalog } from "@/lib/core/types"
import {
  isSafeGoadName,
  type GoadInventoryGroup,
  type GoadInventoryHost,
  type GoadJoinHint,
  type GoadPlannedVm,
  type GoadPlay,
  type GoadRawDomain,
  type GoadRawHost,
} from "@/lib/goad/goad-domain-map"
import { resolveAdminImpersonationFromRequest } from "@/lib/admin/admin-impersonation-request"
import { liveSessionIsAdmin } from "@/lib/session/session-admin-check"
import type { SessionData } from "@/lib/session/session"
import { getSettings } from "@/lib/settings/settings-store"
import { TtlCache } from "@/lib/core/server-cache"
import { readPrivateKey, getSshKeyPassphrase, isRootProxmoxSshConfigured } from "@/lib/ssh/root-ssh-auth"
import { asPrivilegedShell, effectivePrivilegedSshUser, formatLuxHost, isPrivilegedRoot, wrapLuxHostStdin } from "@/lib/ssh/root-ssh-preflight"
import { filterLudusDeployTags } from "@/lib/ludus/ludus-deploy-tags"
import { ensureUserDefinedRolesTag } from "@/lib/ludus/ludus-deploy-only-roles"
import { stripAnsi } from "@/lib/logs/strip-ansi"
import { buildEnsureGoadVenvShell, buildGoadGitSafeDirectoryShell } from "@/lib/goad/goad-ansible-env"
import {
  buildAnsibleCpPreamble,
  resolveGoadLinuxUser,
} from "@/lib/ludus/ludus-ansible-preflight"
import { ensureAnsibleHomeLayoutAsRoot } from "@/lib/ansible/ansible-home-repair"
import { resolveGoadPath, resolveLudusInstallPath } from "@/lib/core/runtime-paths"
import { stripLuxGoadArgsMeta } from "@/lib/lux/lux-goad-args-meta"
import { goadLogShowsFailure, goadLogShowsInterrupt } from "@/lib/goad/goad-task-outcome"
import { attachSshHostVerifier, explainSshHostKeyError } from "@/lib/ssh/ssh-host-key"
import { extractGoadInstanceIdFromOutput } from "@/lib/goad/goad-wizard-args"

// ── ludus CLI wrapper script (decoded on the remote host) ─────────────────
//
// REAL_LUDUS_PATH is replaced by sed at deploy time with the actual binary path.
// Two responsibilities:
//  1. Inject --range $LUDUS_RANGE_ID into every ludus call (range scoping).
//  2. For `range config set -f <file>`: combine network rules before Ludus
//     stores the config that `range deploy` applies. A wizard review file
//     already contains that combination and is copied over as-is. Otherwise
//     the sidecar keeps the range's existing rules in their storage order and
//     places rules that exist only on the rendered file so iptables -I
//     evaluates them after those rules. ludus_extensions still come from
//     their sidecar.
export const LUDUS_WRAPPER_SH = [
  '#!/bin/sh',
  '_R="REAL_LUDUS_PATH"',
  '',
  '# Do not scope `ludus user …` — GOAD checks global users (lab-user IDs vs',
  '# `user list all`).  With --range, the catalog can omit entries and GOAD',
  '# wrongly runs `ludus user add` for the synthetic lab user.',
  'if [ "$1" = "user" ]; then',
  '  exec "$_R" "$@"',
  'fi',
  '',
  '# Firewall + ludus_extensions preservation: detect `range config set`',
  '# anywhere in argv (GOAD prepends `--user <id>` when impersonating —',
  '# see goad/command/linux.py).',
  '_has_rcs=0',
  '_p2=""',
  '_p1=""',
  'for _a in "$@"; do',
  '  if [ "$_p2" = "range" ] && [ "$_p1" = "config" ] && [ "$_a" = "set" ]; then',
  '    _has_rcs=1',
  '    break',
  '  fi',
  '  _p2="$_p1"',
  '  _p1="$_a"',
  'done',
  '',
  'if [ "$_has_rcs" -eq 1 ]; then',
  '  _CF=""',
  '  _P=""',
  '  for _a in "$@"; do',
  '    case "$_P" in -f|-c) _CF="$_a"; break;; esac',
  '    _P="$_a"',
  '  done',
  '  if [ -n "$_CF" ]; then',
  '    _WIZ=0',
  '    if [ -n "${LUX_WIZARD_CONFIG_YML:-}" ] && [ -f "$LUX_WIZARD_CONFIG_YML" ]; then',
  '      cp "$LUX_WIZARD_CONFIG_YML" "$_CF" 2>/dev/null || true',
  '      _WIZ=1',
  '    fi',
  '    _SD="$(dirname "$_CF")/.lux-network-snapshot.json"',
  '    _SE="$(dirname "$_CF")/.lux-extensions-snapshot.json"',
  '    if [ -f "$_SD" ] || [ -f "$_SE" ]; then',
  "      _LUX_ERR=$(mktemp 2>/dev/null || echo /tmp/lux-net-err.$$)",
  // python3 -c: double-quoted strings only inside single-quoted -c body.
  // argv: config.yml, network sidecar, extensions sidecar, wizard-yaml flag
  "      if ! python3 -c '",
  'import json,yaml,sys,os',
  'cfg,ns,es=sys.argv[1],sys.argv[2],sys.argv[3]',
  'wiz=len(sys.argv)>4 and sys.argv[4]=="1"',
  'with open(cfg) as f: d=yaml.safe_load(f) or {}',
  'if isinstance(d,dict):',
  ' changed=False',
  ' if (not wiz) and ns and os.path.isfile(ns):',
  '  with open(ns) as f: snap=json.load(f)',
  '  if snap is None:',
  '   if "network" in d:',
  '    del d["network"]; changed=True',
  '  elif isinstance(snap, dict):',
  '   cur=d.get("network") if isinstance(d.get("network"), dict) else {}',
  '   cur_rules=cur.get("rules") if isinstance(cur.get("rules"), list) else []',
  '   snap_rules=snap.get("rules") if isinstance(snap.get("rules"), list) else []',
  '   seen=set(); snap_kept=[]',
  '   for r in snap_rules:',
  '    if not isinstance(r, dict):',
  '     continue',
  '    snap_kept.append(r)',
  '    name=r.get("name")',
  '    if name: seen.add(name)',
  '   added=[]',
  '   for r in cur_rules:',
  '    if not isinstance(r, dict):',
  '     continue',
  '    name=r.get("name")',
  '    if name and name in seen:',
  '     continue',
  '    added.append(r)',
  '    if name: seen.add(name)',
  '   kept=added+snap_kept',
  '   merged=dict(cur)',
  '   for k,v in snap.items():',
  '    if k!="rules": merged[k]=v',
  '   merged["rules"]=kept',
  '   if d.get("network")!=merged:',
  '    d["network"]=merged; changed=True',
  ' if es and os.path.isfile(es):',
  '  with open(es) as f: ext=json.load(f)',
  '  if d.get("ludus_extensions")!=ext:',
  '   d["ludus_extensions"]=ext; changed=True',
  ' if changed:',
  '  with open(cfg,"w") as f: yaml.safe_dump(d,f,default_flow_style=False,sort_keys=False)',
  "' \"$_CF\" \"${_SD:-}\" \"${_SE:-}\" \"$_WIZ\" 2>\"$_LUX_ERR\"; then",
  '        echo "[LUX] range-config snapshot merge failed (network / ludus_extensions sidecars). First lines of stderr:" >&2',
  '        head -n 8 "$_LUX_ERR" >&2',
  '      fi',
  '      rm -f "$_LUX_ERR" 2>/dev/null',
  '    fi',
  '  fi',
  'fi',
  '',
  '# Optional: limit `ludus range deploy` (LUX GOAD / Range wizards — GOAD_LUDUS_DEPLOY_TAGS comma list).',
  '_has_rd=0',
  '_p1=""',
  'for _a in "$@"; do',
  '  if [ "$_p1" = "range" ] && [ "$_a" = "deploy" ]; then',
  '    _has_rd=1',
  '    break',
  '  fi',
  '  _p1="$_a"',
  'done',
  'if [ "$_has_rd" -eq 1 ] && [ -n "${GOAD_LUDUS_DEPLOY_TAGS:-}" ]; then',
  '  _has_t=0',
  '  for _a in "$@"; do',
  '    case "$_a" in --tags|-t) _has_t=1;; esac',
  '  done',
  '  if [ "$_has_t" -eq 0 ]; then',
  '    set -- "$@" --tags "$GOAD_LUDUS_DEPLOY_TAGS"',
  '  fi',
  'fi',
  '',
  '# Optional: limit `ludus range deploy` roles (GOAD_LUDUS_ONLY_ROLES comma list).',
  'if [ "$_has_rd" -eq 1 ] && [ -n "${GOAD_LUDUS_ONLY_ROLES:-}" ]; then',
  '  _has_or=0',
  '  for _a in "$@"; do',
  '    case "$_a" in --only-roles) _has_or=1;; esac',
  '  done',
  '  if [ "$_has_or" -eq 0 ]; then',
  '    set -- "$@" --only-roles "$GOAD_LUDUS_ONLY_ROLES"',
  '  fi',
  'fi',
  '',
  '# Optional: Ludus Ansible verbosity (GOAD_LUDUS_VERBOSE_ANSIBLE=1).',
  'if [ "$_has_rd" -eq 1 ] && [ "${GOAD_LUDUS_VERBOSE_ANSIBLE:-}" = "1" ]; then',
  '  _has_v=0',
  '  for _a in "$@"; do',
  '    case "$_a" in --verbose-ansible|-v) _has_v=1;; esac',
  '  done',
  '  if [ "$_has_v" -eq 0 ]; then',
  '    set -- "$@" --verbose-ansible',
  '  fi',
  'fi',
  '',
  '# Range scoping: inject --range unless already supplied.',
  'for _a in "$@"; do case "$_a" in --range|-r) exec "$_R" "$@";; esac; done',
  'exec "$_R" --range "$LUDUS_RANGE_ID" "$@"',
].join('\n')
const LUDUS_WRAPPER_B64 = Buffer.from(LUDUS_WRAPPER_SH).toString("base64")

/**
 * When ~/.goad/goad.ini is missing, write the same template GOAD's Config.create_config_file()
 * would produce (goad/config.py) with [ludus] use_impersonation=no. GOAD only creates the file
 * if absent — it does not overwrite an existing path — so this pre-seed is not clobbered at startup.
 */
const GOAD_FIRST_RUN_INI_SEED_B64 = Buffer.from(
  [
    "import configparser, os, sys",
    'ini = os.path.expanduser("~/.goad/goad.ini")',
    "if os.path.isfile(ini):",
    "    sys.exit(0)",
    'cdir = os.path.expanduser("~/.goad")',
    "os.makedirs(cdir, mode=0o750, exist_ok=True)",
    "cfg = configparser.ConfigParser(allow_no_value=True)",
    "cfg.add_section('default')",
    "cfg.set('default', '; lab: GOAD / GOAD-Light / MINILAB / NHA / SCCM')",
    "cfg.set('default', 'lab', 'GOAD')",
    "cfg.set('default', '; provider : virtualbox / vmware / vmware_esxi / aws / azure / proxmox')",
    "cfg.set('default', 'provider', 'vmware')",
    "cfg.set('default', '; provisioner method : local / remote')",
    "cfg.set('default', 'provisioner', 'local')",
    "cfg.set('default', '; ip_range (3 first ip digits)')",
    "cfg.set('default', 'ip_range', '192.168.56')",
    "cfg.add_section('aws')",
    "cfg.set('aws', 'aws_region', 'eu-west-3')",
    "cfg.set('aws', 'aws_zone', 'eu-west-3c')",
    "cfg.add_section('azure')",
    "cfg.set('azure', 'az_location', 'westeurope')",
    "cfg.add_section('proxmox')",
    "cfg.set('proxmox', 'pm_api_url', 'https://192.168.1.1:8006/api2/json')",
    "cfg.set('proxmox', 'pm_user', 'infra_as_code@pve')",
    "cfg.set('proxmox', 'pm_node', 'GOAD')",
    "cfg.set('proxmox', 'pm_pool', 'GOAD')",
    "cfg.set('proxmox', 'pm_full_clone', 'false')",
    "cfg.set('proxmox', 'pm_storage', 'local')",
    "cfg.set('proxmox', 'pm_vlan', '10')",
    "cfg.set('proxmox', 'pm_network_bridge', 'vmbr3')",
    "cfg.set('proxmox', 'pm_network_model', 'e1000')",
    "cfg.add_section('proxmox_templates_id')",
    "cfg.set('proxmox_templates_id', 'WinServer2019_x64', '201900')",
    "cfg.set('proxmox_templates_id', 'WinServer2016_x64', '201600')",
    "cfg.set('proxmox_templates_id', 'WinServer2022_x64', '202201')",
    "cfg.set('proxmox_templates_id', 'WinServer2025_x64', '202501')",
    "cfg.set('proxmox_templates_id', 'WinServer2019_x64_utd', '201901')",
    "cfg.set('proxmox_templates_id', 'Windows10_22h2_x64', '102221')",
    "cfg.set('proxmox_templates_id', 'Windows11_23h2_x64', '112321')",
    "cfg.set('proxmox_templates_id', 'Windows11_24h2_x64', '112421')",
    "cfg.set('proxmox_templates_id', 'Windows11_25h2_x64', '112521')",
    "cfg.set('proxmox_templates_id', 'Ubuntu_2204_x64', '922040')",
    "cfg.set('proxmox_templates_id', 'Ubuntu_2404_x64', '924040')",
    "cfg.add_section('ludus')",
    "cfg.set('ludus', '; api key must not have % if you have a % in it, change it by a %%')",
    "cfg.set('ludus', 'ludus_api_key', 'change_me')",
    "cfg.set('ludus', 'use_impersonation', 'no')",
    "cfg.add_section('vmware_esxi')",
    "cfg.set('vmware_esxi', 'esxi_hostname', '10.10.10.10')",
    "cfg.set('vmware_esxi', 'esxi_username', 'root')",
    "cfg.set('vmware_esxi', 'esxi_password', 'password')",
    "cfg.set('vmware_esxi', 'esxi_net_nat', 'VM Network')",
    "cfg.set('vmware_esxi', 'esxi_net_domain', 'GOAD-LAN')",
    "cfg.set('vmware_esxi', 'esxi_datastore', 'datastore1')",
    "with open(ini, 'w') as f:",
    "    cfg.write(f)",
  ].join("\n")
).toString("base64")

const goadIniSeedCmd = `echo '${GOAD_FIRST_RUN_INI_SEED_B64}' | base64 -d | python3`

/** Patch ~/.goad/goad.ini — when file already exists (or after goad.sh) set use_impersonation=no. */
const GOAD_INI_DISABLE_IMPERSONATION_B64 = Buffer.from(
  [
    "import configparser, os",
    'p = os.path.expanduser("~/.goad/goad.ini")',
    "if os.path.isfile(p):",
    "    cfg = configparser.ConfigParser()",
    "    cfg.read(p)",
    '    if not cfg.has_section("ludus"):',
    '        cfg.add_section("ludus")',
    '    cfg.set("ludus", "use_impersonation", "no")',
    '    with open(p, "w") as f:',
    "        cfg.write(f)",
  ].join("\n")
).toString("base64")

/** Per-user SSH credentials extracted from the encrypted session cookie. */
export interface SSHCreds {
  username: string
  password: string
}

function pickFirstNonEmpty(...values: Array<string | undefined>): string {
  for (const v of values) {
    if (typeof v === "string" && v.trim()) return v.trim()
  }
  return ""
}

export function isGoadConfigured(): boolean {
  // Runtime overrides can accidentally contain empty strings and mask env defaults.
  // Treat GOAD as configured when any known host source has a non-empty value.
  return !!pickFirstNonEmpty(
    getSettings().sshHost,
    process.env.LUDUS_SSH_HOST,
    process.env.GOAD_SSH_HOST
  )
}

/**
 * Build an SSH ConnectConfig.
 * If `creds` is provided (user SSH credentials from the session), those are used.
 * Otherwise falls back to the root/admin credentials in the settings store.
 */
function buildConnectConfig(creds?: SSHCreds): ConnectConfig {
  const settings = getSettings();
  const resolvedHost = pickFirstNonEmpty(
    settings.sshHost,
    process.env.LUDUS_SSH_HOST,
    process.env.GOAD_SSH_HOST
  );

  const base: ConnectConfig = {
    host: resolvedHost,
    port: settings.sshPort || 22,
    readyTimeout: 15000,
    keepaliveInterval: 10000,
  };

  if (creds?.username && creds?.password) {
    // Use the logged-in user's own credentials
    return {
      ...base,
      username: creds.username,
      password: creds.password,
      authHandler: ["password"],
    };
  }

  // Fall back to root/admin credentials for admin-level operations
  const username = process.env.GOAD_SSH_USER || settings.proxmoxSshUser || "root"
  const password = (process.env.GOAD_SSH_PASSWORD || settings.proxmoxSshPassword || "").trim()

  const config: ConnectConfig = { ...base, username }

  if (password) {
    config.password = password
  } else {
    const key = readPrivateKey()
    if (key) {
      config.privateKey = key
      const ph = getSshKeyPassphrase()
      if (ph) config.passphrase = ph
    }
  }

  return config
}

/**
 * Execute a command over SSH and return the full output.
 * Pass `creds` to run as the logged-in user; omit to run as root/admin.
 */
export async function sshExec(
  command: string | readonly string[],
  creds?: SSHCreds,
  opts?: { stdin?: string },
): Promise<{ stdout: string; stderr: string; code: number }> {
  return new Promise((resolve, reject) => {
    const conn = new SSHClient();
    let stdout = "";
    let stderr = "";
    const cfg = buildConnectConfig(creds)
    // User creds stay as that user. The settings account elevates with sudo when it is not root.
    const remote = creds
      ? (typeof command === "string"
          ? command
          : (() => {
              throw new Error("A logged-in SSH session cannot take a lux-host argument list")
            })())
      : Array.isArray(command)
        ? formatLuxHost(isPrivilegedRoot(cfg.username), command)
        : asPrivilegedShell(isPrivilegedRoot(cfg.username), command as string)
    const execCommand = Array.isArray(command) && opts?.stdin != null ? wrapLuxHostStdin(remote) : remote

    conn.on("ready", () => {
      // codeql[js/command-line-injection] codeql[js/indirect-command-line-injection]
      conn.exec(execCommand, (err, stream) => {
        if (err) {
          conn.end();
          return reject(err);
        }

        stream.on("close", (code: number) => {
          conn.end();
          resolve({ stdout, stderr, code: code ?? 0 });
        });

        stream.on("data", (data: Buffer) => { stdout += data.toString(); });
        stream.stderr.on("data", (data: Buffer) => { stderr += data.toString(); });
        if (opts?.stdin != null) stream.end(opts.stdin)
      });
    });

    conn.on("error", (err) => {
      reject(new Error(`SSH connection error: ${explainSshHostKeyError(err.message, cfg.host, cfg.port)}`));
    });

    conn.connect(attachSshHostVerifier(cfg));
  });
}

/** Run a shell command as the privileged SSH account, without lux-host. */
export async function sshExecAccount(
  command: string,
  opts?: { stdin?: string },
): Promise<{ stdout: string; stderr: string; code: number }> {
  return new Promise((resolve, reject) => {
    const conn = new SSHClient()
    let stdout = ""
    let stderr = ""
    const cfg = buildConnectConfig()
    conn.on("ready", () => {
      // codeql[js/command-line-injection] codeql[js/indirect-command-line-injection]
      conn.exec(command, (err, stream) => {
        if (err) {
          conn.end()
          return reject(err)
        }
        stream.on("close", (code: number) => {
          conn.end()
          resolve({ stdout, stderr, code: code ?? 0 })
        })
        stream.on("data", (data: Buffer) => { stdout += data.toString() })
        stream.stderr.on("data", (data: Buffer) => { stderr += data.toString() })
        if (opts?.stdin != null) stream.end(opts.stdin)
      })
    })
    conn.on("error", (err) => {
      reject(new Error(`SSH connection error: ${explainSshHostKeyError(err.message, cfg.host, cfg.port)}`))
    })
    conn.connect(attachSshHostVerifier(cfg))
  })
}

function sshExecAccountOrUser(
  command: string,
  creds?: SSHCreds,
): Promise<{ stdout: string; stderr: string; code: number }> {
  if (creds) return sshExec(command, creds)
  return sshExecAccount(command)
}

export type WorkspaceSshPlan =
  | { ok: true; command: string | readonly string[]; creds: SSHCreds | undefined; stdin?: string }
  | { ok: false; status: number; error: string }

const RUN_AS_USER_NAME = /^[a-z_][a-z0-9_-]{0,31}$/

/**
 * Impersonated GOAD command for the host SSH account.
 * Root keeps `sudo -H -u`. Any other account uses lux-host `run-as-user`
 * with the script on stdin. The script is not a command argument.
 */
export function wrapImpersonatedGoadCommand(inner: string, username: string, hostUser: string): string {
  const user = username.trim()
  const host = hostUser.trim() || "root"
  if (host === "root") {
    if (!RUN_AS_USER_NAME.test(user)) {
      return `echo "Invalid Linux username for GOAD impersonation." >&2; exit 1`
    }
    return `sudo -H -u '${user}' bash -c '${inner.replace(/'/g, "'\\''")}'`
  }
  if (!RUN_AS_USER_NAME.test(user) || user === "root") {
    return `echo "Linux user cannot be switched to through lux-host." >&2; exit 1`
  }
  const delim = `LUX_RUN_AS_${randomUUID().replace(/-/g, "")}`
  const remote = formatLuxHost(isPrivilegedRoot(host), ["run-as-user", user])
  return `${remote} <<'${delim}'\n${inner}\n${delim}`
}

export const GOAD_ENV_FILE_PATTERN = /^\/tmp\/lux-goad-env\.[A-Za-z0-9]+$/

/**
 * Write `export ...` lines to a fresh 0600 file owned by the user GOAD runs as,
 * and print its path. The lines travel on stdin: a command string is the argv
 * of the remote shell, which any user on the Ludus host can read with ps.
 */
export function buildGoadEnvFileStep(opts: {
  exportLines: readonly string[]
  impersonateAs?: string
  hostUser: string
}): { command: string; stdin: string } {
  const delim = `LUX_ENV_${randomUUID().replace(/-/g, "")}`
  const stdin = [
    "umask 077",
    "f=$(mktemp /tmp/lux-goad-env.XXXXXXXX) || exit 1",
    `cat > "$f" <<'${delim}'`,
    ...opts.exportLines,
    delim,
    `printf '%s\\n' "$f"`,
    "",
  ].join("\n")
  const user = opts.impersonateAs?.trim()
  if (!user) return { command: "bash -s", stdin }
  const host = opts.hostUser.trim() || "root"
  if (host === "root") {
    if (!RUN_AS_USER_NAME.test(user)) {
      throw new Error("Invalid Linux username for GOAD impersonation.")
    }
    return { command: `sudo -H -u '${user}' bash -s`, stdin }
  }
  if (!RUN_AS_USER_NAME.test(user) || user === "root") {
    throw new Error("Linux user cannot be switched to through lux-host.")
  }
  return { command: wrapLuxHostStdin(formatLuxHost(isPrivilegedRoot(host), ["run-as-user", user])), stdin }
}

/** Load the env file written by {@link buildGoadEnvFileStep} and remove it. */
export function sourceGoadEnvFile(file: string): string {
  if (!GOAD_ENV_FILE_PATTERN.test(file)) throw new Error("Unexpected GOAD env file path")
  return `. '${file}'; rm -f '${file}'`
}

/**
 * Linux account that owns `workspace/<instance>/`. Impersonation wins.
 * The host SSH account (PROXMOX_SSH_USER) is not this user after the move off root.
 */
export async function workspaceOwnerLinuxUser(
  session: Pick<
    SessionData,
    "sessionId" | "isAdmin" | "username" | "impersonationUserId" | "impersonationLudusUserId" | "impersonationSshLogin"
  > & { apiKey?: string; impersonationApiKey?: string },
  request: NextRequest,
): Promise<string | null> {
  const imp = await resolveAdminImpersonationFromRequest(session, request)
  if (imp.apiKey) {
    const asUser = (imp.sshLogin || imp.ludusPrincipal || "").trim()
    if (asUser) return asUser
  }
  const self = session.username?.trim()
  return self || null
}

/**
 * Run a workspace mutation as `owner`.
 * Their own SSH login runs the command directly. A LUX admin may switch to
 * that user: root uses `sudo -H -u`, and any other host account uses lux-host
 * `run-as-user` with the script on stdin. A non-admin never switches.
 */
export function buildWorkspaceSshExecPlan(opts: {
  owner: string
  innerCommand: string
  ownerSshCreds?: SSHCreds
  privilegedSshConfigured: boolean
  callerIsAdmin: boolean
  hostSshUser: string
  /** When set, refuse before the mutation if this user cannot write instance.json. */
  workspaceDir?: string
}): WorkspaceSshPlan {
  const owner = opts.owner.trim()
  if (!owner || /[^a-zA-Z0-9._-]/.test(owner)) {
    return {
      ok: false,
      status: 400,
      error: "No Linux user for this GOAD workspace. Log in as that user, or impersonate them.",
    }
  }

  const credUser = opts.ownerSshCreds?.username?.trim() ?? ""
  const direct =
    !!opts.ownerSshCreds?.password && credUser.toLowerCase() === owner.toLowerCase()

  const safeUser = owner.replace(/'/g, "")
  // One statement. Joining a line that ends in `then` with `; ` is a bash syntax error (`then;`).
  const guard = opts.workspaceDir
    ? `f='${opts.workspaceDir.replace(/'/g, "")}/instance.json'; if [ -e "$f" ] && [ ! -w "$f" ]; then echo "GOAD workspace is not writable by $(id -un). $f is owned by $(stat -c '%U:%G' "$f" 2>/dev/null || echo unknown). Impersonate that user if you are an admin." >&2; exit 13; fi; `
    : ""
  const inner = `${guard}${opts.innerCommand}`

  if (direct) {
    return { ok: true, command: inner, creds: opts.ownerSshCreds }
  }

  if (!opts.callerIsAdmin) {
    return {
      ok: false,
      status: 403,
      error: `GOAD workspace commands run as Linux user ${owner}. Log in with that user's SSH credentials.`,
    }
  }

  if (!opts.privilegedSshConfigured) {
    return {
      ok: false,
      status: 503,
      error:
        `GOAD workspace files are owned by Linux user ${owner}. Log in with that user's SSH password, or set PROXMOX_SSH_USER to root or an account that can run sudo -n /usr/local/sbin/lux-host so LUX can switch to ${owner}.`,
    }
  }

  const host = opts.hostSshUser.trim() || "root"
  if (host !== "root") {
    if (!RUN_AS_USER_NAME.test(owner) || owner === "root") {
      return {
        ok: false,
        status: 400,
        error: `Linux user ${owner} cannot be switched to through lux-host.`,
      }
    }
    const script = [
      `if ! id -u '${owner}' >/dev/null 2>&1; then`,
      `echo "Linux user '${owner}' does not exist on the GOAD host." >&2`,
      `exit 1`,
      `fi`,
      inner,
    ].join("\n")
    return { ok: true, command: ["run-as-user", owner], creds: undefined, stdin: script }
  }

  const safeInner = inner.replace(/'/g, "'\\''")
  const command = [
    `if ! id -u '${safeUser}' >/dev/null 2>&1; then`,
    `echo "Linux user '${safeUser}' does not exist on the GOAD host." >&2; exit 1; fi;`,
    `sudo -H -u '${safeUser}' bash -c '${safeInner}'`,
  ].join(" ")
  return { ok: true, command, creds: undefined }
}

/**
 * Plan a one-shot `sshExec` for workspace mutations (`workspace/<instanceId>/…`).
 *
 * Files there are owned by the current Ludus user, or the impersonated user.
 * Do not run the script as PROXMOX_SSH_USER.
 */
export async function workspaceSshExecPlan(
  request: NextRequest,
  session: Pick<
    SessionData,
    "sessionId" | "isAdmin" | "username" | "impersonationUserId" | "impersonationLudusUserId" | "impersonationSshLogin"
  > & {
    apiKey?: string
    sshPassword?: string
    impersonationApiKey?: string
  },
  innerCommand: string,
  userCreds: SSHCreds | undefined,
  workspaceDir?: string,
  ownerOverride?: string,
): Promise<WorkspaceSshPlan> {
  const owner = ownerOverride?.trim() || (await workspaceOwnerLinuxUser(session, request))
  if (!owner) {
    return {
      ok: false,
      status: 400,
      error: "No Linux user for this GOAD workspace. Log in as that user, or impersonate them.",
    }
  }
  const settings = getSettings()
  const ownerSshCreds =
    userCreds?.username &&
    userCreds.username.toLowerCase() === owner.toLowerCase()
      ? userCreds
      : undefined
  return buildWorkspaceSshExecPlan({
    owner,
    innerCommand,
    ownerSshCreds,
    privilegedSshConfigured: isRootProxmoxSshConfigured(settings),
    callerIsAdmin: await liveSessionIsAdmin(session),
    hostSshUser: effectivePrivilegedSshUser(settings.proxmoxSshUser),
    workspaceDir,
  })
}

export async function runWorkspaceSshPlan(
  plan: Extract<WorkspaceSshPlan, { ok: true }>,
): Promise<{ stdout: string; stderr: string; code: number }> {
  return sshExec(plan.command, plan.creds, plan.stdin !== undefined ? { stdin: plan.stdin } : undefined)
}

/** Run one remote command as the workspace owner. */
export async function sshExecAsWorkspaceUser(
  request: NextRequest,
  session: Parameters<typeof workspaceSshExecPlan>[1],
  command: string,
  userCreds: SSHCreds | undefined,
  workspaceDir?: string,
  ownerOverride?: string,
): Promise<{ stdout: string; stderr: string; code: number }> {
  const plan = await workspaceSshExecPlan(request, session, command, userCreds, workspaceDir, ownerOverride)
  if (!plan.ok) {
    throw new Error(plan.error)
  }
  return runWorkspaceSshPlan(plan)
}

type ReplExtensionSplit = {
  phase1Parts: string[]
  extensionLines: string[]
  allParts: string[]
}

/**
 * When a piped REPL runs `provision_lab` then `provision_extension …`, ansible-playbook
 * may read the same stdin pipe as goad.py and consume remaining REPL lines (so only
 * lab playbooks run). Split: phase1 through `provision_lab`, then a fresh goad.sh
 * with `unload`, `use <id>`, then extension lines (each phase gets its own stdin pipe).
 */
function trySplitReplAfterProvisionLab(rawCmds: string): ReplExtensionSplit | null {
  const allParts = rawCmds
    .split(";")
    .map((s) => s.trim())
    .filter(Boolean)
  let labIdx = -1
  for (let i = 0; i < allParts.length; i++) {
    const p = allParts[i] ?? ""
    if (p === "provision_lab" || p.startsWith("provision_lab ")) {
      labIdx = i
      break
    }
  }
  if (labIdx < 0) return null
  const afterLab = allParts.slice(labIdx + 1)
  const extensionLines = afterLab.filter((p) => p.startsWith("provision_extension "))
  if (extensionLines.length === 0) return null
  return { phase1Parts: allParts.slice(0, labIdx + 1), extensionLines, allParts }
}

/**
 * Install Extension: `…;provide;provision_extension X`. GOAD keeps reading stdin after
 * a failed provide, so we split and only run the extension phase when provide exits 0
 * (same SSH session — one LUX task / history row).
 */
function trySplitReplAfterProvide(rawCmds: string): ReplExtensionSplit | null {
  const allParts = rawCmds
    .split(";")
    .map((s) => s.trim())
    .filter(Boolean)
  let provideIdx = -1
  for (let i = 0; i < allParts.length; i++) {
    const p = allParts[i] ?? ""
    if (p === "provide" || p.startsWith("provide ")) {
      provideIdx = i
      break
    }
  }
  if (provideIdx < 0) return null
  const after = allParts.slice(provideIdx + 1)
  const extensionLines = after.filter((p) => p.startsWith("provision_extension "))
  if (extensionLines.length === 0) return null
  // Refuse if non-extension cmds remain after provide (unexpected chain).
  if (after.some((p) => !p.startsWith("provision_extension "))) return null
  return { phase1Parts: allParts.slice(0, provideIdx + 1), extensionLines, allParts }
}

/** Prefer lab→extension split; else provide→extension (Install Extension). */
function trySplitReplForExtensionProvision(rawCmds: string): ReplExtensionSplit | null {
  return trySplitReplAfterProvisionLab(rawCmds) ?? trySplitReplAfterProvide(rawCmds)
}

function extractUseInstanceIdFromReplParts(parts: string[]): string | null {
  for (const p of parts) {
    const m = p.trim().match(/^use\s+(\S+)$/i)
    if (m) return m[1]
  }
  return null
}

/**
 * Stream a goad command over SSH, yielding lines as they appear.
 * @param apiKey  - the user's Ludus API key (injected as LUDUS_API_KEY env var)
 * @param creds   - the user's SSH credentials from the session (run goad as them)
 */
export async function streamGoadCommand(
  goadArgs: string,
  apiKey: string | null | undefined,
  onData: (line: string) => void,
  onClose: (code: number) => void,
  onError: (err: Error) => void,
  creds?: SSHCreds,
  /** When set, a LUX admin runs as this user. Root uses `sudo -H -u`. Any other
   *  host account uses lux-host `run-as-user`. The SSH connection uses the host
   *  account (creds is ignored). */
  impersonateAs?: { username: string; apiKey: string },
  /** Ludus session username for ~/.ansible ownership repair when SSH is root-only. */
  ludusLinuxUser?: string,
  /** Dedicated Ludus rangeID for this GOAD instance. When set, LUDUS_RANGE_ID
   *  is injected into the GOAD environment so Ludus operations target only
   *  this range — leaving other ranges completely untouched. */
  rangeId?: string,
  /** When non-empty, Ludus wrapper appends `--tags` to every `ludus range deploy`
   *  in this session (comma-joined allowlist from {@link filterLudusDeployTags}). */
  ludusDeployTags?: string[],
  /** When set, Ludus wrapper replaces workspace config.yml before `range config set`. */
  workspaceConfigYaml?: string,
  /** When non-empty, Ludus wrapper appends `--only-roles` to every `ludus range deploy`
   *  in this session (comma-joined list). */
  ludusOnlyRoles?: string[],
  /** Required when `impersonateAs` is set. A non-admin never switches users. */
  callerIsAdmin = false,
): Promise<() => void> {
  // Keep full args (incl. --lux-install-extension=…) on the task row for history
  // titles; never pass LUX meta flags into goad.sh.
  goadArgs = stripLuxGoadArgsMeta(goadArgs)
  if (impersonateAs && !callerIsAdmin) {
    onError(new Error("Admin session required to run GOAD as another Linux user."))
    return () => {}
  }
  const conn = new SSHClient();
  // Impersonation: use the target user's API key; connect as root (creds ignored).
  const effectiveCreds = impersonateAs ? undefined : creds;
  const ludusApiKey = impersonateAs?.apiKey || apiKey || process.env.LUDUS_API_KEY || "";
  const goadPath = resolveGoadPath();
  const ansibleLinuxUser = resolveGoadLinuxUser({
    impersonateAs,
    creds: effectiveCreds,
    sessionUsername: ludusLinuxUser,
  })

  if (ludusApiKey.trim()) {
    try {
      const { ensureLudusPlatformAnsibleRequirements } = await import(
        "@/lib/ludus/ludus-platform-ansible-requirements"
      )
      const platformResult = await ensureLudusPlatformAnsibleRequirements(
        ludusApiKey,
        effectiveCreds,
        onData,
        undefined,
        ansibleLinuxUser ?? undefined,
      )
      if (!platformResult.ok) {
        onError(new Error(platformResult.error ?? "Ludus platform Ansible dependency install failed"))
        return () => {}
      }

      const { ensureGoadAnsibleRequirements } = await import("@/lib/goad/goad-ansible-requirements")
      const depResult = await ensureGoadAnsibleRequirements(
        ludusApiKey,
        effectiveCreds,
        onData,
        goadPath,
        ansibleLinuxUser ?? undefined,
      )
      if (!depResult.ok) {
        onError(new Error(depResult.error ?? "GOAD Ansible dependency install failed"))
        return () => {}
      }
    } catch (err) {
      onError(err instanceof Error ? err : new Error(String(err)))
      return () => {}
    }
  }

  const linuxUser = ansibleLinuxUser
  if (linuxUser) {
    await ensureAnsibleHomeLayoutAsRoot(linuxUser, { verify: true })
  }

  // --repl "cmd1;cmd2" → pipe semicolon-separated commands to goad.py via stdin
  // PYTHONUNBUFFERED=1 prevents Python from block-buffering stdout when stdin is a pipe,
  // ensuring ansible output is flushed to the SSH stream line-by-line in real time.
  // LUDUS_RANGE_ID is passed as an env var so the ludus wrapper (see below) can
  // inject --range into every ludus CLI call made by GOAD subprocesses.
  //
  // LUDUS_API_KEY is only injected when we actually have a key.  Passing an
  // empty string causes the ludus CLI to reject it with "Malformed API Key"
  // instead of falling back to reading the key from ~/.config/ludus/config.yml
  // (which is set up correctly during `goad -t install`).
  const safeRangeId = rangeId ? rangeId.replace(/'/g, "") : ""
  const safeOnlyRoles = (ludusOnlyRoles ?? []).map((r) => r.trim()).filter(Boolean)
  const safeDeployTags = filterLudusDeployTags(
    ensureUserDefinedRolesTag(ludusDeployTags ?? [], safeOnlyRoles.length > 0 ? safeOnlyRoles : undefined) ?? [],
  )
  const deployTagsJoined = safeDeployTags.join(",")
  const onlyRolesJoined = safeOnlyRoles.join(",")

  let luxWizardConfigPath = ""
  const trimmedWizardYaml = workspaceConfigYaml?.trim()
  if (trimmedWizardYaml) {
    const wizardId = randomUUID()
    luxWizardConfigPath = `/tmp/lux-wizard-config-${wizardId}.yml`
    try {
      await sshExec(["wizard-reap"])
      await sshExec(["wizard-yaml", wizardId], undefined, { stdin: trimmedWizardYaml })
    } catch {
      luxWizardConfigPath = ""
    }
  }

  // GOAD provision does not get the PROXMOX_* vars Ludus injects for range
  // deploy. Load those creds from the Ludus host when host SSH works.
  let proxmoxEnvExports: string[] = []
  try {
    const { readLudusProxmoxDeployEnv, proxmoxDeployEnvExports } = await import(
      "@/lib/ludus/ludus-proxmox-deploy-env"
    )
    const pve = await readLudusProxmoxDeployEnv()
    if (pve) {
      proxmoxEnvExports = proxmoxDeployEnvExports(pve)
      onData(
        "[+] Injecting Proxmox API env for GOAD ansible (PROXMOX_URL / TOKEN)…\n",
      )
    }
  } catch {
    // non-fatal — roles that need Proxmox will fail with a clear message
  }

  const pyEnvParts = [
    "PYTHONUNBUFFERED=1",
    "LUDUS_VERSION=2",
    ...(ludusApiKey ? [`LUDUS_API_KEY='${ludusApiKey.replace(/'/g, "'\\''")}'`] : []),
    ...(safeRangeId ? [`LUDUS_RANGE_ID='${safeRangeId}'`] : []),
    ...(deployTagsJoined
      ? [`GOAD_LUDUS_DEPLOY_TAGS='${deployTagsJoined.replace(/'/g, "'\\''")}'`]
      : []),
    ...(onlyRolesJoined
      ? [`GOAD_LUDUS_ONLY_ROLES='${onlyRolesJoined.replace(/'/g, "'\\''")}'`]
      : []),
    ...(getSettings().ludusAnsibleVerbose ? ["GOAD_LUDUS_VERBOSE_ANSIBLE=1"] : []),
    ...(luxWizardConfigPath
      ? [`LUX_WIZARD_CONFIG_YML='${luxWizardConfigPath.replace(/'/g, "")}'`]
      : []),
    ...proxmoxEnvExports,
  ]

  // ── Pre-flight: ensure workspace is writable (as root, separate SSH) ────────
  //
  // The GOAD workspace directory is typically owned by root after installation.
  // Non-root SSH users cannot create instance sub-directories in it, which
  // causes goad.py to crash with "Instance dir creation error".
  //
  // We open a separate SSH connection as PROXMOX_SSH_USER and create+chmod the
  // directory before the user's command starts. Root runs it directly; any other
  // account runs it with passwordless sudo.
  //
  // The await adds ~1-2 s of setup latency, which is negligible for a GOAD deployment.
  // GOAD deployment.  Failure is silenced here; the preamble below still checks
  // writability and prints a clear actionable error if it isn't writable.
  const GOAD_WORKSPACE = `${goadPath}/workspace`;
  try {
    await sshExec(["mkdir-goad-workspace", goadPath]);
  } catch {
    // Root SSH may not be configured; writability check in preamble below handles it
  }

  // Checkout extension submodules as root, then give the GOAD user the
  // submodule gitdir and worktrees. Otherwise provision_extension's
  // `git submodule update` cannot lock .git/modules/.../config (Permission
  // denied) and LUX records that failure as a user abort.
  const prepareGoadSubmodules = async (): Promise<void> => {
    if (
      !ansibleLinuxUser ||
      ansibleLinuxUser === "root" ||
      !/^[a-z_][a-z0-9_-]{0,31}$/.test(ansibleLinuxUser)
    ) {
      return
    }
    try {
      await import("@/lib/lux/lux-host-sync").then((m) => m.ensureLuxHostCurrent())
      const prep = await sshExec(["prepare-goad-submodule", goadPath, ansibleLinuxUser])
      if (prep.code !== 0) {
        const detail = (prep.stderr || prep.stdout || "").trim()
        onData(`[!] LUX: could not prepare GOAD submodules (${detail || "exit " + prep.code})\n`)
      }
    } catch {
      // Privileged SSH missing; GOAD will report a missing role if it cannot update.
    }
  }
  await prepareGoadSubmodules()

  // range-deploy-host-patches imports sshExec from this module, so the import
  // stays inside the function. `provide` / `install` call `ludus range deploy`
  // on the host; the playbook edit has to be on disk before that session starts.
  // Other GOAD commands do not run that play.
  if (/(?:^|[;\s"])(provide|install|install_extension)\b/.test(goadArgs)) {
    const { ensureRangeDeployHostPatches } = await import("@/lib/range/range-deploy-host-patches")
    const patches = await ensureRangeDeployHostPatches(undefined, {
      configText: trimmedWizardYaml || null,
    })
    if (!patches.ok) {
      onData(`[~] LUX: ${patches.error} Deploy is continuing.\n`)
    } else if (patches.warning) {
      onData(`[~] LUX: ${patches.warning}\n`)
    }
    if (patches.ok && patches.changed) {
      onData("[+] LUX: deploy playbooks were updated for this Ludus host\n")
    }
  }

  // ── ludus CLI wrapper ────────────────────────────────────────────────────────
  //
  // The Ludus CLI's --range flag is NOT readable from any environment variable
  // (confirmed from ludus-client/cmd/root.go: viper.BindPFlag is never called for
  // the "range" flag).  Without the wrapper, every `ludus range rm / deploy /
  // status` call inside GOAD targets the user's DEFAULT Ludus range regardless of
  // what LUDUS_RANGE_ID is set to — causing destructive cross-range contamination.
  //
  // Solution: when a rangeId is known, create a tiny sh wrapper script at a
  // temporary path and prepend that path to $PATH.  GOAD's Python code does
  // `env = os.environ.copy()` before every subprocess.run(), so the modified PATH
  // (and LUDUS_RANGE_ID) propagate into every `ludus` call inside GOAD.
  //
  // The wrapper does two things:
  //
  // 1. **Range scoping** — rewrites `ludus …` to `ludus --range $LUDUS_RANGE_ID …`
  //    unless --range/-r was already supplied.
  //
  // 2. **Firewall + ludus_extensions preservation** — when GOAD calls
  //    `ludus range config set -f <file>`, which is the first Ludus command of
  //    provide and the config `range deploy` then applies:
  //    - Wizard review YAML is copied over the file. That YAML already has the
  //      existing range rules plus extension rules, so the network sidecar is
  //      not applied on top of it.
  //    - Otherwise `.lux-network-snapshot.json` (written by sync-network before
  //      the session) keeps the range's rules in their storage order and places
  //      rules that exist only on the rendered file so they evaluate after
  //      those rules. `.lux-extensions-snapshot.json` is still written through.
  //
  // The wrapper is base64-encoded and decoded on the remote to avoid shell
  // quoting nightmares (nested single/double quotes, Python inside sh, etc.).
  const ludusWrapSetup = safeRangeId
    ? `_LUDUS_REAL=$(command -v ludus 2>/dev/null || true);` +
      ` if [ -n "$_LUDUS_REAL" ]; then` +
      ` _LUDUS_WRAP=$(mktemp -d 2>/dev/null || true);` +
      ` if [ -n "$_LUDUS_WRAP" ]; then` +
      ` echo '${LUDUS_WRAPPER_B64}' | base64 -d | sed "s#REAL_LUDUS_PATH#$_LUDUS_REAL#" > "$_LUDUS_WRAP/ludus" 2>/dev/null &&` +
      ` chmod +x "$_LUDUS_WRAP/ludus" 2>/dev/null &&` +
      ` export PATH="$_LUDUS_WRAP:$PATH";` +
      ` fi; fi`
    : "";

  // Dedicated-range deploys: force [ludus] use_impersonation=no (see GOAD_LUDUS_* comment above).
  const goadIniPatchCmd = safeRangeId
    ? `echo '${GOAD_INI_DISABLE_IMPERSONATION_B64}' | base64 -d | python3`
    : ""
  // Run again after goad.sh — catches configs written without seed or with use_impersonation=yes.
  const goadIniPatchPostfix = goadIniPatchCmd ? `; ${goadIniPatchCmd}` : ""

  // ── Per-command preamble (runs in the user's SSH context) ────────────────────
  //
  // 1. Idempotent bashrc check — ensures LUDUS_VERSION=2 is set for interactive
  //    and UI-triggered commands alike.
  // 2. Writability gate — emits a clear, actionable message if root SSH above
  //    didn't succeed (e.g. root creds not configured).
  // 3. Ludus Ansible env — collections/roles live under Ludus user tree (installed
  //    via Ludus API before SSH — see ensureGoadAnsibleRequirements).
  // 4. venv activation — activates $HOME/.goad/.venv for PATH (python3, ansible-playbook).
  // 5. First-run ~/.goad/goad.ini — if missing, seed full GOAD-compatible template
  //    with use_impersonation=no before goad.py starts (GOAD skips create_config_file
  //    when the file exists and does not overwrite it).
  // 6. When LUX passes a dedicated rangeId — patch existing goad.ini to enforce
  //    use_impersonation=no; runs again after goad.sh for edge cases.
  // 7. ludus wrapper — prepends a range-scoping shim to $PATH (only when
  //    a dedicated rangeId is known for this operation).
  const ensureGoadVenv = buildEnsureGoadVenvShell(
    goadPath,
    resolveLudusInstallPath(),
    ansibleLinuxUser ?? undefined,
    { speedups: getSettings().ludusAnsibleSpeedups },
  )
  const pythonEnvSetup =
    `if [ ! -f "$HOME/.goad/.venv/bin/activate" ]; then echo "[-] GOAD venv missing ($HOME/.goad/.venv/bin/activate)."; exit 1; fi; . "$HOME/.goad/.venv/bin/activate"`

  const goadGitSafeDir = buildGoadGitSafeDirectoryShell(goadPath)
  const safeGoadPath = goadPath.replace(/'/g, "'\\''")

  const setupPreamble = [
    `grep -qxF 'export LUDUS_VERSION=2' ~/.bashrc 2>/dev/null || echo 'export LUDUS_VERSION=2' >> ~/.bashrc 2>/dev/null || true`,
    `if [ ! -d '${GOAD_WORKSPACE}' ] || [ ! -w '${GOAD_WORKSPACE}' ]; then echo "[-] GOAD workspace '${GOAD_WORKSPACE}' is not writable by $(whoami). Set PROXMOX_SSH_PASSWORD or mount a private key for PROXMOX_SSH_USER (./ssh) for workspace setup."; exit 1; fi`,
    ...(goadGitSafeDir ? [goadGitSafeDir] : []),
    ensureGoadVenv,
    buildAnsibleCpPreamble(),
    pythonEnvSetup,
    goadIniSeedCmd,
    ...(goadIniPatchCmd ? [goadIniPatchCmd] : []),
    ...(ludusWrapSetup ? [ludusWrapSetup] : []),
  ].join("; ");

  // ── pyEnv as an exported env file ────────────────────────────────────────────
  //
  // The pyEnv vars are needed by goad.sh, python3 goad.py, and all subprocesses
  // (including the ludus CLI called by GOAD's provide command). They are
  // exported before the pipeline, because `VAR=value printf ... | bash goad.sh`
  // would set them only for printf.
  //
  // LUDUS_API_KEY and the Proxmox token must not appear in the pty command:
  // that string is the remote shell's argv, readable with ps for the whole
  // deploy. A non-pty exec first writes them to a 0600 file from stdin, and
  // the pty command sources and removes that file.
  let envFileStep: { command: string; stdin: string }
  try {
    envFileStep = buildGoadEnvFileStep({
      exportLines: pyEnvParts.map((kv) => `export ${kv}`),
      impersonateAs: impersonateAs?.username,
      hostUser: effectivePrivilegedSshUser(getSettings().proxmoxSshUser),
    })
  } catch (err) {
    onError(err instanceof Error ? err : new Error(String(err)))
    return () => {}
  }

  // Preserve goad.sh exit status — cleanup/`|| true` must not wipe failures (EXIT 0 bug).
  const wizardCleanupCmd = luxWizardConfigPath
    ? `rm -f '${luxWizardConfigPath.replace(/'/g, "")}' 2>/dev/null || true`
    : ""
  const afterGoad = (goadCmd: string, opts?: { cleanup?: boolean }) => {
    const parts = [goadCmd, "_LUX_GOAD_EC=$?"]
    if (goadIniPatchCmd) parts.push(goadIniPatchCmd)
    if (opts?.cleanup !== false && wizardCleanupCmd) parts.push(wizardCleanupCmd)
    parts.push("exit $_LUX_GOAD_EC")
    return parts.join("; ")
  }

  const wrapInnerForSudo = (inner: string) =>
    impersonateAs
      ? wrapImpersonatedGoadCommand(
          inner,
          impersonateAs.username,
          effectivePrivilegedSshUser(getSettings().proxmoxSshUser),
        )
      : inner

  // Build the inner goad command.
  //
  // Both paths go through goad.sh rather than invoking python3 goad.py directly.
  // This is critical: goad.sh creates $HOME/.goad/.venv on first run and activates
  // it on every run (source $venv/bin/activate).  The venv contains the correct
  // versions of ansible-playbook and all Python deps.  If we bypass goad.sh and
  // call python3 directly, the system ansible at /usr/local/bin/ansible-playbook
  // (which may have a broken/incompatible installation) is used instead.
  //
  // For REPL mode we pipe the GOAD REPL commands to goad.sh via stdin.  bash
  // propagates stdin to child processes, so goad.sh → python3 goad.py all see
  // the piped input.  goad.py reads from stdin when no args are given, entering
  // interactive REPL mode where our commands are executed.
  //
  // When the REPL runs `provision_lab`/`provide` followed by `provision_extension`
  // lines, split into two piped goad.sh invocations on one SSH connection.
  // Phase 2 runs only when phase 1 exits 0 (gates Install Extension Ansible on
  // successful provide without a second LUX task).
  let replSplitTail: { extensionLines: string[]; allParts: string[] } | null = null
  let buildInnerCommand: (envFile: string) => string
  if (goadArgs.startsWith("--repl ")) {
    const rawCmds = goadArgs.slice(7).replace(/^"|"$/g, "")
    const split = trySplitReplForExtensionProvision(rawCmds)
    if (split) {
      const esc1 = [...split.phase1Parts, "exit"].join("\n").replace(/'/g, "'\\''")
      buildInnerCommand = (envFile) => [
        setupPreamble,
        sourceGoadEnvFile(envFile),
        `cd '${safeGoadPath}'`,
        afterGoad(`printf '${esc1}\n' | bash '${safeGoadPath}/goad.sh'`, { cleanup: false }),
      ].join("; ")
      replSplitTail = { extensionLines: split.extensionLines, allParts: split.allParts }
    } else {
      const stdinCmds = rawCmds.split(";").join("\n")
      const escaped = stdinCmds.replace(/'/g, "'\\''")
      buildInnerCommand = (envFile) => [
        setupPreamble,
        sourceGoadEnvFile(envFile),
        `cd '${safeGoadPath}'`,
        afterGoad(`printf '${escaped}\nexit\n' | bash '${safeGoadPath}/goad.sh'`),
      ].join("; ")
    }
  } else {
    buildInnerCommand = (envFile) => [
      setupPreamble,
      sourceGoadEnvFile(envFile),
      `cd '${safeGoadPath}'`,
      afterGoad(`bash '${safeGoadPath}/goad.sh' ${goadArgs}`),
    ].join("; ")
  }

  // Captured once the exec channel is open; used to send Ctrl+C on abort.
  let channelStream: ClientChannel | null = null

  conn.on("ready", () => {
    const ptyOpts = { term: "xterm-256color" as const, rows: 50, cols: 220, width: 0, height: 0 }

    const runPtySession = (
      cmdStr: string,
      opts: { captureStrippedLines?: string[] },
      onSessionEnd: (exitCode: number) => void,
    ) => {
      conn.exec(cmdStr, { pty: ptyOpts }, (err, stream) => {
        if (err) {
          conn.end()
          onError(err)
          return
        }
        channelStream = stream

        let lineBuffer = ""

        function flushBuffer(raw: string) {
          const trimmed = raw.trim()
          if (/\([yY]\/[nN]\)[:\s]*$/.test(trimmed) || /\bDo you want to continue\?\s*$/i.test(trimmed)) {
            try {
              stream.write("y\n")
            } catch {
              /* ignore */
            }
          }
          const text = stripAnsi(lineBuffer + raw)
          const parts = text.split(/\r?\n/)
          lineBuffer = parts.pop() ?? ""
          for (const line of parts) {
            opts.captureStrippedLines?.push(line)
            onData(line)
          }
        }

        stream.on("close", (code: number) => {
          if (lineBuffer.trim()) {
            opts.captureStrippedLines?.push(stripAnsi(lineBuffer))
            onData(lineBuffer)
          }
          lineBuffer = ""
          onSessionEnd(code ?? 0)
        })

        stream.on("data", (data: Buffer) => {
          flushBuffer(data.toString())
        })

        stream.stderr.on("data", (data: Buffer) => {
          flushBuffer(data.toString())
        })
      })
    }

    const writeEnvFile = (onReady: (envFile: string) => void) => {
      conn.exec(envFileStep.command, (err, stream) => {
        if (err) {
          conn.end()
          onError(err)
          return
        }
        let out = ""
        let errOut = ""
        stream.on("data", (data: Buffer) => { out += data.toString() })
        stream.stderr.on("data", (data: Buffer) => { errOut += data.toString() })
        stream.on("close", (code: number) => {
          const envFile = out.trim().split("\n").pop()?.trim() ?? ""
          if (code !== 0 || !GOAD_ENV_FILE_PATTERN.test(envFile)) {
            conn.end()
            onError(new Error(`Could not prepare the GOAD environment on the Ludus host: ${errOut.trim() || `exit ${code}`}`))
            return
          }
          onReady(envFile)
        })
        stream.end(envFileStep.stdin)
      })
    }

    if (replSplitTail) {
      const captured: string[] = []
      writeEnvFile((envFile) => runPtySession(wrapInnerForSudo(buildInnerCommand(envFile)), { captureStrippedLines: captured }, (code1) => {
        const phase1Text = captured.join("\n")
        // A PTY close often reports exit 0 after Ctrl+C. Do not start the
        // extension phase on a killed or failed provide.
        if (code1 !== 0 || goadLogShowsInterrupt(phase1Text) || goadLogShowsFailure(phase1Text)) {
          conn.end()
          onClose(code1 > 0 ? code1 : 1)
          return
        }
        const id =
          extractUseInstanceIdFromReplParts(replSplitTail.allParts) ??
          extractGoadInstanceIdFromOutput(captured.join("\n"))
        if (!id) {
          onData(
            "[ERROR] LUX: could not resolve GOAD instance id after provide/provision_lab; extension phase skipped.",
          )
          conn.end()
          onClose(1)
          return
        }
        const esc2 = ["unload", "use " + id, ...replSplitTail.extensionLines, "exit"]
          .join("\n")
          .replace(/'/g, "'\\''")
        const captured2: string[] = []
        // Re-ensure submodule ownership right before Phase 2 in case another
        // user ran GOAD during a long Phase 1 lab deploy.
        void prepareGoadSubmodules().then(() => {
          writeEnvFile((envFile2) => {
            const inner2 = [
              setupPreamble,
              sourceGoadEnvFile(envFile2),
              `cd '${safeGoadPath}'`,
              afterGoad(`printf '${esc2}\n' | bash '${safeGoadPath}/goad.sh'`),
            ].join("; ")
            runPtySession(wrapInnerForSudo(inner2), { captureStrippedLines: captured2 }, (code2) => {
              const failed = goadLogShowsFailure(captured2.join("\n"))
              conn.end()
              onClose(failed && code2 === 0 ? 1 : code2)
            })
          })
        })
      }))
    } else {
      writeEnvFile((envFile) => runPtySession(wrapInnerForSudo(buildInnerCommand(envFile)), {}, (code) => {
        conn.end()
        onClose(code)
      }))
    }
  })

  const connectConfig = buildConnectConfig(effectiveCreds)
  conn.on("error", (err) => {
    onError(new Error(`SSH connection error: ${explainSshHostKeyError(err.message, connectConfig.host, connectConfig.port)}`));
  });

  // When impersonating, connect as root (effectiveCreds = undefined → root fallback).
  conn.connect(attachSshHostVerifier(connectConfig));

  // ansible-playbook explicitly ignores SIGHUP (which is what conn.end() triggers via
  // the SSH daemon). We must send Ctrl+C (\x03) to the PTY instead — this delivers
  // SIGINT to the entire foreground process group and ansible handles it correctly.
  return (): void => {
    if (channelStream) {
      try { channelStream.write("\x03\x03"); } catch {}
    }
    // Give ansible ~600 ms to react to SIGINT before tearing down the connection.
    setTimeout(() => { try { conn.end(); } catch {} }, 600);
  };
}

// ── Per-instance Ludus range tracking ────────────────────────────────────────
//
// Each GOAD instance should have its own dedicated Ludus range so that
// destroying it only removes that instance's VMs — not the operator's
// other ranges.
//
// The range ID is stored in <goadPath>/workspace/<instanceId>/.goad_range_id
// as a plain string. GOAD is invoked with LUDUS_RANGE_ID=<rangeId> so it
// targets the correct range for all Ludus API calls.

/** Write the dedicated Ludus rangeID for a GOAD instance workspace as its owner. */
export async function writeGoadRangeId(
  instanceId: string,
  rangeId: string,
  exec: (command: string) => Promise<{ stdout: string; stderr: string; code: number }>,
): Promise<void> {
  const goadPath = resolveGoadPath()
  const safeId = instanceId.replace(/[^a-zA-Z0-9_-]/g, "")
  const dir = `${goadPath}/workspace/${safeId}`
  const filePath = `${dir}/.goad_range_id`
  const safeRangeId = rangeId.replace(/'/g, "")
  const { code, stderr } = await exec(
    `mkdir -p '${dir}' && printf '%s' '${safeRangeId}' > '${filePath}'`,
  )
  if (code !== 0) {
    throw new Error(stderr.trim() || `Failed to write .goad_range_id (exit ${code})`)
  }
  invalidateGoadInstanceCache()
}

/** Read the dedicated Ludus rangeID for a GOAD instance. Returns null if not set. */
export async function readGoadRangeId(
  instanceId: string,
  creds?: SSHCreds,
  exec?: (command: string) => Promise<{ stdout: string; stderr: string; code: number }>,
): Promise<string | null> {
  try {
    const goadPath = resolveGoadPath()
    const safeId = instanceId.replace(/[^a-zA-Z0-9_-]/g, "")
    const filePath = `${goadPath}/workspace/${safeId}/.goad_range_id`
    const run = exec ?? ((command: string) => sshExecAccountOrUser(command, creds))
    const { stdout, code } = await run(`cat '${filePath}' 2>/dev/null`)
    if (code !== 0 || !stdout.trim()) return null
    return stdout.trim()
  } catch {
    return null
  }
}

// Python script that reads the entire workspace in one SSH call.
// Encoded as base64 and piped through the existing SSH connection to avoid
// shell-quoting issues.  Returns a JSON array of instance objects, each with
// a synthetic "__owner__" field containing the Linux username from stat(2).
const LIST_INSTANCES_PY = `
import os, json, pwd, sys, stat as statmod

if len(sys.argv) < 2:
    sys.exit(1)
goad_path = sys.argv[1]
workspace  = os.path.join(goad_path, 'workspace')

results = []
try:
    entries = sorted(os.listdir(workspace)) if os.path.isdir(workspace) else []
except Exception:
    entries = []

for d in entries:
    dp = os.path.join(workspace, d)
    if not os.path.isdir(dp):
        continue
    fp = os.path.join(dp, 'instance.json')
    if not os.path.isfile(fp):
        continue

    # Get Linux file owner of the instance directory
    owner = ''
    try:
        st = os.stat(dp)
        owner = pwd.getpwuid(st.st_uid).pw_name
    except Exception:
        try:
            owner = str(st.st_uid)
        except Exception:
            pass

    # Read dedicated Ludus rangeID from our tracking file (.goad_range_id)
    goad_range_id = ''
    range_id_path = os.path.join(dp, '.goad_range_id')
    if os.path.isfile(range_id_path):
        try:
            with open(range_id_path) as rf:
                goad_range_id = rf.read().strip()
        except Exception:
            pass

    try:
        with open(fp) as f:
            data = json.load(f)
        data['__owner__']         = owner
        data['__dir__']           = d
        data['__goad_range_id__'] = goad_range_id
        results.append(data)
    except Exception:
        pass

print(json.dumps(results))
`

/**
 * Read all GOAD workspace instances over a SINGLE SSH connection.
 *
 * Previous approach opened one SSH connection per instance.json which caused
 * sshd rate-limits / connection-count exhaustion → random "no instances" errors.
 *
 * Now a small Python script is base64-encoded, piped to Python on the remote
 * host (just like discoverGoadCatalog), and returns all instances + ownership
 * data in one round-trip.
 */
/**
 * Result of listing GOAD workspaces.
 *
 * A transport or remote-command failure is distinct from an empty workspace
 * list. Callers that need to tell "no instances" apart from "could not list"
 * must use this result instead of the array-shaped wrapper below.
 */
export type GoadInstanceListResult =
  | { ok: true; instances: GoadInstance[] }
  | { ok: false; error: string }

/**
 * GOAD workspace listings are a single SSH+Python round trip but every page,
 * access check, and deploy-link poll used to pay it. Cache a successful listing
 * for a few seconds; failures are not cached so a retry can recover.
 *
 * Keyed by host/port/SSH user and goadPath. The listing itself is host-wide;
 * per-user visibility is applied by `fetchGoadInstancesForRequest`.
 */
const GOAD_INSTANCE_LIST_TTL_MS = 7000
const goadInstanceListCache = new TtlCache<GoadInstanceListResult>(GOAD_INSTANCE_LIST_TTL_MS, 32)

function goadInstanceListCacheKey(creds?: SSHCreds): string {
  const settings = getSettings()
  const host = pickFirstNonEmpty(
    settings.sshHost,
    process.env.LUDUS_SSH_HOST,
    process.env.GOAD_SSH_HOST,
  )
  const user = creds?.username || settings.proxmoxSshUser || "root"
  return `${host}:${settings.sshPort || 22}:${user}:${resolveGoadPath()}`
}

/** Drop the cached listing after a GOAD workspace mutation. */
export function invalidateGoadInstanceCache(): void {
  goadInstanceListCache.invalidate()
}

export async function listGoadInstancesResult(creds?: SSHCreds): Promise<GoadInstanceListResult> {
  return goadInstanceListCache.resolve(
    goadInstanceListCacheKey(creds),
    () => listGoadInstancesUncached(creds),
    { cacheable: (result) => result.ok },
  )
}

async function listGoadInstancesUncached(creds?: SSHCreds): Promise<GoadInstanceListResult> {
  try {
    const goadPath = resolveGoadPath();
    const encoded = Buffer.from(LIST_INSTANCES_PY).toString("base64");
    const cmd = `echo '${encoded}' | base64 -d | python3 - '${goadPath}'`;

    const { stdout, code } = await sshExecAccountOrUser(cmd, creds);

    if (code !== 0) {
      return {
        ok: false,
        error: `GOAD workspace listing failed (exit ${code}): ${stdout.trim().slice(0, 200) || "no output"}`,
      };
    }

    if (!stdout.trim()) {
      return { ok: false, error: "GOAD workspace listing returned no output" };
    }

    let parsed: Array<Record<string, unknown>>;
    try {
      parsed = JSON.parse(stdout.trim());
    } catch {
      console.error("listGoadInstances: failed to parse Python output:", stdout.slice(0, 200));
      return { ok: false, error: "GOAD workspace listing returned invalid JSON" };
    }

    if (!Array.isArray(parsed)) {
      return { ok: false, error: "GOAD workspace listing returned an unexpected payload" };
    }

    const instances: GoadInstance[] = []
    for (const data of parsed) {
      const instanceId = (data.id as string) || (data.__dir__ as string) || ""
      if (!instanceId) continue
      // ludusRangeId: prefer our .goad_range_id file (explicit tracking),
      // fall back to range_id/ludus_range_id that GOAD itself may write to instance.json.
      const ludusRangeId =
        (data.__goad_range_id__ as string) ||
        (data.range_id         as string) ||
        (data.ludus_range_id   as string) ||
        ""

      instances.push({
        instanceId,
        lab:          ((data.lab         as string) || "") as import("@/lib/core/types").GoadLabType,
        provider:     (data.provider    as string) || "",
        provisioner:  (data.provisioner as string) || "",
        ipRange:      (data.ip_range    as string) || "",
        status:       ((data.status      as string) || "CREATED") as import("@/lib/core/types").GoadInstanceStatus,
        isDefault:    Boolean(data.is_default),
        extensions:   ((data.extensions as string[]) || []) as import("@/lib/core/types").GoadExtension[],
        ownerUserId:  (data.__owner__   as string) || "",
        ludusRangeId: ludusRangeId || undefined,
      })
    }

    instances.sort((a, b) => a.instanceId.localeCompare(b.instanceId));
    return { ok: true, instances };
  } catch (err) {
    console.error("Error listing GOAD instances:", err);
    return { ok: false, error: `GOAD workspace listing failed: ${(err as Error).message}` };
  }
}

/**
 * Array-shaped wrapper kept for callers whose behavior on failure is "treat as
 * no instances". New callers that need to surface a failure should use
 * `listGoadInstancesResult`.
 */
export async function listGoadInstances(creds?: SSHCreds): Promise<GoadInstance[]> {
  const result = await listGoadInstancesResult(creds);
  return result.ok ? result.instances : [];
}

// ── Catalog discovery ─────────────────────────────────────────────────────────

// Python script that discovers labs and extensions from the GOAD directory.
// Passed to the server via base64 to avoid any shell-quoting issues.
const DISCOVER_PY = `
import json, os, sys, re

def clean_description(text):
    """Return first substantive plain-text line from README content."""
    skip = re.compile(r'^(<|!\\[|\\[|#|\\|)', re.I)
    for line in text.splitlines():
        line = line.strip().lstrip('- ').strip()
        if len(line) < 10:
            continue
        if skip.match(line):
            continue
        # Strip markdown bold/italic
        line = re.sub(r'[*_]+', '', line).strip()
        if len(line) >= 10:
            return line
    return ""

def read_readme_description(lab_dir):
    for fname in ("README.md", "readme.md"):
        readme = os.path.join(lab_dir, fname)
        if os.path.isfile(readme):
            try:
                with open(readme) as f:
                    return clean_description(f.read())
            except Exception:
                pass
    return ""

def extract_templates_from_yaml_file(path):
    """Scan any YAML file for template/packer_template field values.
    Uses a line-regex approach — no PyYAML dependency required.
    Handles any indentation depth and both 'template:' and 'packer_template:' keys."""
    templates = set()
    if not os.path.isfile(path):
        return templates
    try:
        with open(path) as f:
            for line in f:
                # Match:  template: some-value  OR  packer_template: some-value
                # at any indentation level.  Template names in GOAD Ludus configs
                # are always bare identifiers (win2019-server-x64, etc.) so we
                # match word chars, dots, slashes, and dashes — no quote handling
                # needed, which also avoids JS-template-literal escape issues.
                m = re.match(r'^\\s+(?:packer_)?template:\\s+([\\w][\\w./-]*)', line)
                if m:
                    templates.add(m.group(1).strip())
    except Exception:
        pass
    return templates

def extract_templates_from_json(path):
    """Scan data/config.json host entries for template / packer_template fields."""
    templates = set()
    if not os.path.isfile(path):
        return templates
    try:
        with open(path) as f:
            data = json.load(f)
        hosts = data.get("lab", {}).get("hosts", {})
        for h in hosts.values():
            for key in ("template", "packer_template", "ludus_template"):
                val = h.get(key, "")
                if val and isinstance(val, str):
                    templates.add(val.strip())
    except Exception:
        pass
    return templates

def extract_roles_from_yaml_file(path):
    """Scan Ludus provider YAML for role references (roles: list entries).
    Prefers PyYAML when available (handles inline lists and dict role refs);
    falls back to a line-regex scan so no PyYAML dependency is required."""
    roles = set()
    if not os.path.isfile(path):
        return roles
    # Fast path: proper YAML parse when PyYAML is present on the host.
    try:
        import yaml as _yaml
        def _add_ref(item):
            if isinstance(item, str):
                if item.strip():
                    roles.add(item.strip())
            elif isinstance(item, dict):
                ref = item.get("role") or item.get("name") or item.get("src")
                if isinstance(ref, str) and ref.strip():
                    roles.add(ref.strip())
        def _walk(node):
            if isinstance(node, dict):
                for k, v in node.items():
                    if k == "roles" and isinstance(v, list):
                        for item in v:
                            _add_ref(item)
                    else:
                        _walk(v)
            elif isinstance(node, list):
                for item in node:
                    _walk(item)
        with open(path) as f:
            for doc in _yaml.safe_load_all(f):
                _walk(doc)
        if roles:
            return roles
    except Exception:
        pass
    # Fallback: regex line scan (no PyYAML dependency required).
    try:
        in_roles = False
        with open(path) as f:
            for line in f:
                # Inline list form:  roles: [a, b, c]
                m_inline = re.match(r'^\\s*roles:\\s*\\[(.+)\\]\\s*$', line)
                if m_inline:
                    for part in m_inline.group(1).split(','):
                        val = part.strip().strip('"').strip("'")
                        if val:
                            roles.add(val)
                    in_roles = False
                    continue
                if re.match(r'^\\s*roles:\\s*$', line):
                    in_roles = True
                    continue
                if in_roles:
                    # Dict entry:  - role: x  /  - name: x  /  - src: x
                    m_dict = re.match(r'^\\s+-\\s+(?:role|name|src):\\s*(\\S+)', line)
                    if m_dict:
                        val = m_dict.group(1).strip().strip('"').strip("'")
                        if val:
                            roles.add(val)
                        continue
                    # Plain scalar entry:  - rolename
                    m = re.match(r'^\\s+-\\s+(\\S+)', line)
                    if m:
                        val = m.group(1).strip().strip('"').strip("'")
                        if val and not val.endswith(':'):
                            roles.add(val)
                        continue
                    if re.match(r'^\\s+\\w', line) and not re.match(r'^\\s+-\\s', line):
                        in_roles = False
    except Exception:
        pass
    return roles

def get_required_roles(base_dir):
    """Collect Ansible role refs from providers/ludus/*.yml."""
    roles = set()
    ludus_dir = os.path.join(base_dir, "providers", "ludus")
    if os.path.isdir(ludus_dir):
        for fname in os.listdir(ludus_dir):
            if fname.endswith((".yml", ".yaml")):
                roles |= extract_roles_from_yaml_file(
                    os.path.join(ludus_dir, fname)
                )
    return sorted(roles)

def get_required_templates(base_dir):
    """Collect required Ludus packer template names for a lab or extension.

    Priority order:
      1. Any *.yml / *.yaml under providers/ludus/   (direct Ludus config)
      2. data/config.json host entries                (fallback for labs without a
                                                       dedicated Ludus provider dir)
    """
    templates = set()

    # 1. Scan every YAML file under providers/ludus/
    ludus_dir = os.path.join(base_dir, "providers", "ludus")
    if os.path.isdir(ludus_dir):
        for fname in os.listdir(ludus_dir):
            if fname.endswith((".yml", ".yaml")):
                templates |= extract_templates_from_yaml_file(
                    os.path.join(ludus_dir, fname)
                )

    # 2. Fall back to data/config.json when no Ludus provider dir exists
    if not templates:
        templates |= extract_templates_from_json(
            os.path.join(base_dir, "data", "config.json")
        )

    return sorted(templates)

def load_playbooks_yml(goad_path):
    """Parse playbooks.yml → {lab_name: [playbook.yml, ...]} (comments stripped)."""
    path = os.path.join(goad_path, "playbooks.yml")
    out = {}
    if not os.path.isfile(path):
        return out
    try:
        import yaml as _yaml
        with open(path) as f:
            data = _yaml.safe_load(f) or {}
        if isinstance(data, dict):
            for lab, items in data.items():
                if not isinstance(lab, str) or not isinstance(items, list):
                    continue
                books = []
                for item in items:
                    if isinstance(item, str) and item.strip():
                        books.append(item.strip())
                out[lab] = books
            return out
    except Exception:
        pass
    # Fallback: line scan (no PyYAML) — skip # comments; lab keys end with ':'
    try:
        current = None
        with open(path) as f:
            for raw in f:
                line = raw.split("#", 1)[0].rstrip()
                if not line.strip():
                    continue
                m_lab = re.match(r'^([A-Za-z0-9_.-]+):\\s*$', line)
                if m_lab:
                    current = m_lab.group(1)
                    out.setdefault(current, [])
                    continue
                if current is None:
                    continue
                m_item = re.match(r'^\\s+-\\s+(\\S+)', line)
                if m_item:
                    out[current].append(m_item.group(1).strip().strip('"').strip("'"))
    except Exception:
        pass
    return out

def discover(goad_path):
    result = {"labs": [], "extensions": []}
    playbooks_by_lab = load_playbooks_yml(goad_path)

    ad_path = os.path.join(goad_path, "ad")
    if os.path.isdir(ad_path):
        for lab_name in sorted(os.listdir(ad_path)):
            if lab_name in ("TEMPLATE",):
                continue
            lab_dir = os.path.join(ad_path, lab_name)
            if not os.path.isdir(lab_dir):
                continue
            config_file = os.path.join(lab_dir, "data", "config.json")
            vm_count = 0
            domain_count = 0
            if os.path.isfile(config_file):
                try:
                    with open(config_file) as f:
                        config = json.load(f)
                    hosts = config.get("lab", {}).get("hosts", {})
                    vm_count = len(hosts)
                    domains = set()
                    for h in hosts.values():
                        if h.get("domain"):
                            domains.add(h["domain"])
                    domain_count = len(domains)
                except Exception:
                    pass
            description = read_readme_description(lab_dir)
            required_templates = get_required_templates(lab_dir)
            ludus_dir = os.path.join(lab_dir, "providers", "ludus")
            ludus_supported = os.path.isdir(ludus_dir)
            result["labs"].append({
                "name": lab_name,
                "description": description,
                "vmCount": vm_count,
                "domains": domain_count,
                "requiredTemplates": required_templates,
                "ludusSupported": ludus_supported,
                "playbooks": playbooks_by_lab.get(lab_name) or playbooks_by_lab.get("default") or [],
            })

    ext_path = os.path.join(goad_path, "extensions")
    if os.path.isdir(ext_path):
        for ext_name in sorted(os.listdir(ext_path)):
            ext_dir = os.path.join(ext_path, ext_name)
            if not os.path.isdir(ext_dir):
                continue
            cfg_file = None
            for fname in ("extension.json", "config.json"):
                candidate = os.path.join(ext_dir, fname)
                if os.path.isfile(candidate):
                    cfg_file = candidate
                    break
            if cfg_file:
                try:
                    with open(cfg_file) as f:
                        cfg = json.load(f)
                    required_templates = get_required_templates(ext_dir)
                    required_roles = get_required_roles(ext_dir)
                    machines = cfg.get("machines") or []
                    if not machines and isinstance(cfg.get("lab"), dict):
                        hosts = cfg["lab"].get("hosts") or {}
                        if isinstance(hosts, dict):
                            machines = list(hosts.keys())
                    result["extensions"].append({
                        "name": ext_name,
                        "description": cfg.get("description", ""),
                        "machines": machines,
                        "compatibility": cfg.get("compatibility", ["*"]),
                        "impact": cfg.get("impact", ""),
                        "requiredTemplates": required_templates,
                        "requiredRoles": required_roles,
                    })
                except Exception:
                    pass

    result["capabilities"] = {
        "provisionOnlyExtensions": probe_provision_only_extensions(goad_path),
    }

    print(json.dumps(result))

def probe_provision_only_extensions(goad_path):
    """True when GOAD install_extension skips ludus deploy for machines=[] extensions."""
    goad_py = os.path.join(goad_path, "goad.py")
    ext_py = os.path.join(goad_path, "goad", "extension.py")
    if not os.path.isfile(goad_py) or not os.path.isfile(ext_py):
        return False
    try:
        with open(goad_py, encoding="utf-8", errors="ignore") as f:
            goad_src = f.read()
        with open(ext_py, encoding="utf-8", errors="ignore") as f:
            ext_src = f.read()
    except Exception:
        return False
    install_skip = (
        "extension.machines" in goad_src
        and (
            "adds no provider VMs" in goad_src
            or "skipping install()" in goad_src.lower()
        )
    )
    machines_field = "self.machines" in ext_src and "machines" in ext_src
    return install_skip and machines_field

discover(sys.argv[1])
`

// The catalog (lab/extension definitions) is shared across all users and read-only,
// so we cache it globally. The cache key includes goadPath to handle path changes.
interface CacheEntry { data: GoadCatalog; expiry: number; goadPath: string }
let catalogCache: CacheEntry | null = null
const CATALOG_TTL_MS = 5 * 60 * 1000 // 5 minutes

export async function discoverGoadCatalog(creds?: SSHCreds): Promise<GoadCatalog> {
  const goadPath = resolveGoadPath();

  if (catalogCache && Date.now() < catalogCache.expiry && catalogCache.goadPath === goadPath) {
    return catalogCache.data;
  }

  const encoded = Buffer.from(DISCOVER_PY).toString("base64");
  const cmd = `echo '${encoded}' | base64 -d | python3 - '${goadPath}'`;

  const { stdout, code } = await sshExecAccountOrUser(cmd, creds);
  if (code !== 0 || !stdout.trim()) {
    return { configured: true, goadPath, labs: [], extensions: [] };
  }

  try {
    const parsed = JSON.parse(stdout.trim());
    const catalog: GoadCatalog = {
      configured: true,
      goadPath,
      labs: parsed.labs || [],
      extensions: parsed.extensions || [],
      capabilities: {
        provisionOnlyExtensions: parsed.capabilities?.provisionOnlyExtensions === true,
      },
    };
    catalogCache = { data: catalog, expiry: Date.now() + CATALOG_TTL_MS, goadPath };
    return catalog;
  } catch {
    return { configured: true, goadPath, labs: [], extensions: [] };
  }
}

/** Invalidate the catalog cache (call after GOAD path setting changes). */
export function invalidateCatalogCache(): void {
  catalogCache = null;
  domainCatalogCache = null;
}

/**
 * Read the lab config.json from the GOAD directory.
 */
export async function getGoadLabConfig(
  labName: string,
  creds?: SSHCreds
): Promise<Record<string, unknown> | null> {
  try {
    const goadPath = resolveGoadPath();
    const configPath = `${goadPath}/ad/${labName}/data/config.json`;
    const { stdout, code } = await sshExecAccountOrUser(`cat "${configPath}" 2>/dev/null`, creds);
    if (code !== 0 || !stdout.trim()) return null;
    return JSON.parse(stdout);
  } catch {
    return null;
  }
}

/** Single inventory file in the workspace (base or extension). */
export interface InstanceInventoryFile {
  name: string
  path: string
  content: string
}

// Python script: list *inventory* files in workspace/<instance_id>/ and return name, path, content as JSON.
const LIST_INVENTORIES_PY = `
import os, json, sys

goad_path = sys.argv[1]
instance_id = sys.argv[2]
workspace_dir = os.path.join(goad_path, "workspace", instance_id)

results = []
if not os.path.isdir(workspace_dir):
    print(json.dumps(results))
    sys.exit(0)

for f in sorted(os.listdir(workspace_dir)):
    if "inventory" not in f.lower():
        continue
    fp = os.path.join(workspace_dir, f)
    if not os.path.isfile(fp):
        continue
    try:
        with open(fp, "r", encoding="utf-8", errors="replace") as fh:
            content = fh.read()
        results.append({"name": f, "path": fp, "content": content})
    except Exception:
        results.append({"name": f, "path": fp, "content": "(read error)"})

print(json.dumps(results))
`

const READ_DOMAIN_SOURCES_PY = `
import os, json, re, sys

goad_path = sys.argv[1]
lab = sys.argv[2]
extensions = [name for name in sys.argv[3].split(",") if name] if len(sys.argv) > 3 else []

def section_hosts(blob):
    if not isinstance(blob, dict):
        return []
    hosts = blob.get("hosts")
    if not isinstance(hosts, dict):
        return []
    rows = []
    for key, host in hosts.items():
        if not isinstance(host, dict):
            continue
        rows.append({
            "key": str(key),
            "hostname": str(host.get("hostname") or ""),
            "type": str(host.get("type") or ""),
            "domain": str(host.get("domain") or ""),
        })
    return rows

def hosts_from(cfg):
    if not isinstance(cfg, dict):
        return []
    return section_hosts(cfg.get("lab")) + section_hosts(cfg.get("lab_extension"))

def section_domains(blob):
    if not isinstance(blob, dict):
        return []
    domains = blob.get("domains")
    if not isinstance(domains, dict):
        return []
    rows = []
    for fqdn, info in domains.items():
        if not isinstance(info, dict):
            info = {}
        rows.append({
            "fqdn": str(fqdn),
            "dc": str(info.get("dc") or ""),
            "trust": str(info.get("trust") or ""),
        })
    return rows

def domains_from(cfg):
    if not isinstance(cfg, dict):
        return []
    return section_domains(cfg.get("lab")) + section_domains(cfg.get("lab_extension"))

def load(path):
    try:
        with open(path, encoding="utf-8") as fh:
            return json.load(fh)
    except Exception:
        return None

def unquote(value):
    value = value.strip()
    if len(value) >= 2 and value[0] == value[-1] and value[0] in ("'", '"'):
        return value[1:-1]
    return value

def play_joins(path):
    try:
        with open(path, encoding="utf-8") as fh:
            text = fh.read()
    except Exception:
        return []
    joins = []
    play_hosts = ""
    play_domain = ""
    play_role = ""
    def flush():
        nonlocal play_hosts, play_domain, play_role
        if play_role and play_hosts:
            joins.append({"hosts": play_hosts, "memberDomain": play_domain, "role": play_role})
        play_domain = ""
        play_role = ""
    for raw in text.splitlines():
        line = raw.split("#", 1)[0].strip()
        if not line:
            continue
        if line.startswith("- name:") or line.startswith("- hosts:"):
            flush()
            play_hosts = ""
            if line.startswith("- hosts:"):
                play_hosts = unquote(line.split(":", 1)[1])
            continue
        if line.startswith("hosts:"):
            play_hosts = unquote(line.split(":", 1)[1])
            continue
        role = re.search(r"role:\\s*['\\"]?(commonwkstn|member_server)", line, re.I)
        if role:
            play_role = role.group(1).lower()
            continue
        if line.startswith("member_domain:"):
            play_domain = unquote(line.split(":", 1)[1])
    flush()
    return joins

def ludus_vms(path, extension):
    try:
        with open(path, encoding="utf-8") as fh:
            text = fh.read()
    except Exception:
        return []
    vms = []
    current = None
    item_indent = None
    def assign(item, key, value):
        value = unquote(value)
        if key in ("vm_name", "hostname", "template"):
            item[key] = value
        elif key in ("vlan", "ip_last_octet", "ram_gb", "cpus"):
            try:
                item[key] = int(float(value))
            except Exception:
                pass
    for raw in text.splitlines():
        line = raw.split("#", 1)[0].rstrip()
        if not line.strip():
            continue
        stripped = line.lstrip()
        indent = len(line) - len(stripped)
        # Extension configs indent the list under two spaces. Nested keys such
        # as windows.sysprep stay on the same item and are ignored below.
        if stripped.startswith("-") and (item_indent is None or indent <= item_indent):
            if current:
                vms.append(current)
            current = {}
            item_indent = indent
            inline = re.match(r"^-\\s*(\\w+)\\s*:\\s*(.*)$", stripped)
            if inline:
                assign(current, inline.group(1), inline.group(2) or "")
            continue
        if current is None or item_indent is None or indent <= item_indent:
            continue
        field = re.match(r"^(\\w+)\\s*:\\s*(.*)$", stripped)
        if field:
            assign(current, field.group(1), field.group(2))
    if current:
        vms.append(current)
    out = []
    for vm in vms:
        if not vm.get("vm_name") and not vm.get("hostname"):
            continue
        out.append({
            "extension": extension,
            "vmName": vm.get("vm_name") or "",
            "hostname": vm.get("hostname") or "",
            "template": vm.get("template") or "",
            "vlan": vm.get("vlan") or 0,
            "ipLastOctet": vm.get("ip_last_octet") or 0,
            "ramGb": vm.get("ram_gb") or 0,
            "cpus": vm.get("cpus") or 0,
        })
    return out

def blank_play(extension):
    return {
        "extension": extension,
        "hosts": [],
        "roles": [],
        "memberDomain": "",
        "domain": "",
        "parentDomain": "",
        "domainName": "",
    }

def add_host_token(play, value):
    value = unquote(value.strip().strip(","))
    if not value or value.startswith("{%") or value.startswith("{{"):
        return
    if value.startswith("[") and value.endswith("]"):
        value = value[1:-1]
    for part in re.split(r"[\\s,]+", value):
        part = unquote(part.strip())
        if part and part not in play["hosts"]:
            play["hosts"].append(part)

def playbook_records(path, extension):
    try:
        with open(path, encoding="utf-8") as fh:
            text = fh.read()
    except Exception:
        return []
    records = []
    cur = None
    mode = ""
    mode_indent = -1
    def flush():
        nonlocal cur, mode
        if cur and cur["hosts"] and cur["roles"]:
            records.append(cur)
        cur = None
        mode = ""
    for raw in text.splitlines():
        line = raw.split("#", 1)[0].rstrip()
        if not line.strip():
            continue
        stripped = line.lstrip()
        indent = len(line) - len(stripped)
        if stripped.startswith("- import_playbook") or stripped.startswith("import_playbook"):
            flush()
            continue
        if indent == 0 and (stripped.startswith("- name:") or stripped.startswith("- hosts:")):
            flush()
            cur = blank_play(extension)
            if stripped.startswith("- hosts:"):
                add_host_token(cur, stripped.split(":", 1)[1])
            continue
        if cur is None:
            continue
        if mode == "hosts" and indent <= mode_indent and not stripped.startswith("-"):
            mode = ""
        if stripped.startswith("hosts:"):
            mode = "hosts"
            mode_indent = indent
            rest = stripped.split(":", 1)[1].strip()
            if rest:
                add_host_token(cur, rest)
                mode = ""
            continue
        if mode == "hosts" and stripped.startswith("-"):
            add_host_token(cur, stripped[1:])
            continue
        role = re.search(r"role:\\s*['\\"]?([A-Za-z0-9_./-]+)", stripped, re.I)
        if role:
            name = role.group(1).lower()
            if name not in cur["roles"]:
                cur["roles"].append(name)
            continue
        for key, field in (
            ("member_domain", "memberDomain"),
            ("parent_domain", "parentDomain"),
            ("domain_name", "domainName"),
            ("domain", "domain"),
        ):
            if re.match(r"^%s\\s*:" % key, stripped):
                cur[field] = unquote(stripped.split(":", 1)[1])
                break
    flush()
    return records

def inventory_records(path, extension):
    try:
        with open(path, encoding="utf-8") as fh:
            text = fh.read()
    except Exception:
        return [], []
    groups = {}
    children = {}
    octets = {}
    current = None
    child_mode = False
    for raw in text.splitlines():
        line = raw.split(";", 1)[0].strip()
        if not line or line.startswith("#") or line.startswith("{%") or line.startswith("{{"):
            continue
        header = re.match(r"^\\[([^\\]:]+)(?::([^\\]]+))?\\]$", line)
        if header:
            current = header.group(1).strip().lower()
            kind = (header.group(2) or "").strip().lower()
            child_mode = kind == "children"
            groups.setdefault(current, [])
            children.setdefault(current, [])
            continue
        if current is None or line.startswith("{"):
            continue
        token = unquote(line.split()[0]).strip().lower()
        if not token or token.startswith("{%"):
            continue
        if child_mode:
            if token not in children[current]:
                children[current].append(token)
            continue
        if token not in groups[current]:
            groups[current].append(token)
        found = re.search(r"ansible_host=\\{\\{[^}]+\\}\\}\\.(\\d+)", line)
        if not found:
            found = re.search(r"ansible_host=(?:\\d+\\.){3}(\\d+)", line)
        if found and token not in octets:
            octets[token] = int(found.group(1))
    group_rows = []
    for name, members in groups.items():
        group_rows.append({
            "extension": extension,
            "name": name,
            "hosts": members,
            "children": children.get(name) or [],
        })
    host_rows = []
    for host, octet in octets.items():
        owned = [gname for gname, members in groups.items() if host in members]
        host_rows.append({"extension": extension, "host": host, "octet": octet, "groups": owned})
    return group_rows, host_rows

hosts = []
domains = []
seen_hosts = set()
seen_domains = set()

def absorb(cfg):
    if not isinstance(cfg, dict):
        return
    for row in hosts_from(cfg):
        key = row["key"].lower()
        if not key or key in seen_hosts:
            continue
        seen_hosts.add(key)
        hosts.append(row)
    for row in domains_from(cfg):
        key = row["fqdn"].lower()
        if not key or key in seen_domains:
            continue
        seen_domains.add(key)
        domains.append(row)

joins = []
vms = []
plays = []
groups = []
addresses = []
absorb(load(os.path.join(goad_path, "ad", lab, "data", "config.json")))
joins.extend(play_joins(os.path.join(goad_path, "ansible", "ad-members.yml")))
for rel in ("ansible/ad-members.yml", "ansible/ad-parent_domain.yml", "ansible/ad-child_domain.yml"):
    plays.extend(playbook_records(os.path.join(goad_path, rel), ""))
inv_groups, inv_hosts = inventory_records(os.path.join(goad_path, "ad", lab, "providers", "ludus", "inventory"), "")
if not inv_hosts:
    inv_groups, inv_hosts = inventory_records(os.path.join(goad_path, "ad", lab, "data", "inventory"), "")
groups.extend(inv_groups)
addresses.extend(inv_hosts)
ext_root = os.path.join(goad_path, "extensions")
ext_names = []
if os.path.isdir(ext_root):
    for name in sorted(os.listdir(ext_root)):
        if name in ("TEMPLATE",) or name.startswith("."):
            continue
        if os.path.isdir(os.path.join(ext_root, name)):
            ext_names.append(name)
for name in ext_names:
    ext_dir = os.path.join(ext_root, name)
    for rel in ("config.json", "extension.json", os.path.join("data", "config.json")):
        absorb(load(os.path.join(ext_dir, rel)))
    joins.extend(play_joins(os.path.join(ext_dir, "ansible", "install.yml")))
    plays.extend(playbook_records(os.path.join(ext_dir, "ansible", "install.yml"), name))
    inv_groups, inv_hosts = inventory_records(os.path.join(ext_dir, "inventory"), name)
    groups.extend(inv_groups)
    addresses.extend(inv_hosts)
    # Every extension, not only the ones this instance lists. A deployed VM can
    # still use an older name, such as WS01 for the workstation now called w11-23h2.
    for rel in ("providers/ludus/config.yml", "providers/ludus/config.yaml"):
        found = ludus_vms(os.path.join(ext_dir, rel), name)
        if found:
            vms.extend(found)
            break

print(json.dumps({"hosts": hosts, "domains": domains, "joins": joins, "vms": vms, "plays": plays, "inventory": addresses, "groups": groups}))
`

function parseLastJsonObject(stdout: string): {
  hosts?: unknown
  domains?: unknown
  joins?: unknown
  vms?: unknown
  plays?: unknown
  inventory?: unknown
  groups?: unknown
} | null {
  const lines = stdout.trim().split(/\r?\n/).map((line) => line.trim()).filter(Boolean)
  for (let i = lines.length - 1; i >= 0; i--) {
    try {
      const parsed = JSON.parse(lines[i]) as {
        hosts?: unknown
        domains?: unknown
        joins?: unknown
        vms?: unknown
        plays?: unknown
        inventory?: unknown
        groups?: unknown
      }
      if (parsed && typeof parsed === "object") return parsed
    } catch {
      // Banner lines can precede the JSON object.
    }
  }
  return null
}

function asRawHosts(value: unknown): GoadRawHost[] {
  if (!Array.isArray(value)) return []
  const hosts: GoadRawHost[] = []
  for (const row of value) {
    if (!row || typeof row !== "object") continue
    const record = row as Record<string, unknown>
    const octet = Number(record.ipLastOctet) || 0
    hosts.push({
      key: String(record.key ?? ""),
      hostname: String(record.hostname ?? ""),
      type: String(record.type ?? ""),
      domain: String(record.domain ?? ""),
      ipLastOctet: octet || undefined,
    })
  }
  return hosts
}

function asStringList(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return value.map((item) => String(item ?? "").trim()).filter(Boolean)
}

function asPlays(value: unknown): GoadPlay[] {
  if (!Array.isArray(value)) return []
  const plays: GoadPlay[] = []
  for (const row of value) {
    if (!row || typeof row !== "object") continue
    const record = row as Record<string, unknown>
    plays.push({
      extension: String(record.extension ?? ""),
      hosts: asStringList(record.hosts),
      roles: asStringList(record.roles),
      memberDomain: String(record.memberDomain ?? ""),
      domain: String(record.domain ?? ""),
      parentDomain: String(record.parentDomain ?? ""),
      domainName: String(record.domainName ?? ""),
    })
  }
  return plays
}

function asInventory(value: unknown): GoadInventoryHost[] {
  if (!Array.isArray(value)) return []
  const rows: GoadInventoryHost[] = []
  for (const row of value) {
    if (!row || typeof row !== "object") continue
    const record = row as Record<string, unknown>
    rows.push({
      extension: String(record.extension ?? ""),
      host: String(record.host ?? ""),
      octet: Number(record.octet) || 0,
      groups: asStringList(record.groups),
    })
  }
  return rows
}

function asGroups(value: unknown): GoadInventoryGroup[] {
  if (!Array.isArray(value)) return []
  const rows: GoadInventoryGroup[] = []
  for (const row of value) {
    if (!row || typeof row !== "object") continue
    const record = row as Record<string, unknown>
    rows.push({
      extension: String(record.extension ?? ""),
      name: String(record.name ?? ""),
      hosts: asStringList(record.hosts),
      children: asStringList(record.children),
    })
  }
  return rows
}

function asJoins(value: unknown): GoadJoinHint[] {
  if (!Array.isArray(value)) return []
  const joins: GoadJoinHint[] = []
  for (const row of value) {
    if (!row || typeof row !== "object") continue
    const record = row as Record<string, unknown>
    joins.push({
      hosts: String(record.hosts ?? ""),
      memberDomain: String(record.memberDomain ?? ""),
      role: String(record.role ?? ""),
    })
  }
  return joins
}

function asPlannedVms(value: unknown): GoadPlannedVm[] {
  if (!Array.isArray(value)) return []
  const vms: GoadPlannedVm[] = []
  for (const row of value) {
    if (!row || typeof row !== "object") continue
    const record = row as Record<string, unknown>
    vms.push({
      extension: String(record.extension ?? ""),
      vmName: String(record.vmName ?? ""),
      hostname: String(record.hostname ?? ""),
      template: String(record.template ?? ""),
      vlan: Number(record.vlan) || 0,
      ipLastOctet: Number(record.ipLastOctet) || 0,
      ramGb: Number(record.ramGb) || 0,
      cpus: Number(record.cpus) || 0,
    })
  }
  return vms
}

function asRawDomains(value: unknown): GoadRawDomain[] {
  if (!Array.isArray(value)) return []
  const domains: GoadRawDomain[] = []
  for (const row of value) {
    if (!row || typeof row !== "object") continue
    const record = row as Record<string, unknown>
    domains.push({
      fqdn: String(record.fqdn ?? ""),
      dc: String(record.dc ?? ""),
      trust: String(record.trust ?? ""),
    })
  }
  return domains
}

/**
 * Read domain membership from a GOAD lab and its extensions.
 * Returns host keys, hostnames, types, and domain names only. Passwords stay on the host.
 */
export async function readGoadDomainSources(
  labName: string,
  extensions: readonly string[],
  creds?: SSHCreds,
): Promise<{
  hosts: GoadRawHost[]
  domains: GoadRawDomain[]
  joins: GoadJoinHint[]
  vms: GoadPlannedVm[]
  plays: GoadPlay[]
  inventory: GoadInventoryHost[]
  groups: GoadInventoryGroup[]
}> {
  const empty = {
    hosts: [] as GoadRawHost[],
    domains: [] as GoadRawDomain[],
    joins: [] as GoadJoinHint[],
    vms: [] as GoadPlannedVm[],
    plays: [] as GoadPlay[],
    inventory: [] as GoadInventoryHost[],
    groups: [] as GoadInventoryGroup[],
  }
  if (!isSafeGoadName(labName) || extensions.some((name) => !isSafeGoadName(name))) return empty
  try {
    const goadPath = resolveGoadPath()
    const encoded = Buffer.from(READ_DOMAIN_SOURCES_PY).toString("base64")
    const extArg = extensions.join(",")
    const cmd = `echo '${encoded}' | base64 -d | python3 - '${goadPath.replace(/'/g, "'\\''")}' '${labName}' '${extArg}'`
    const { stdout, code } = await sshExecAccountOrUser(cmd, creds)
    if (code !== 0 || !stdout.trim()) return empty
    const parsed = parseLastJsonObject(stdout)
    if (!parsed) return empty
    return {
      hosts: asRawHosts(parsed.hosts),
      domains: asRawDomains(parsed.domains),
      joins: asJoins(parsed.joins),
      vms: asPlannedVms(parsed.vms),
      plays: asPlays(parsed.plays),
      inventory: asInventory(parsed.inventory),
      groups: asGroups(parsed.groups),
    }
  } catch {
    return empty
  }
}

const READ_DOMAIN_CATALOG_PY = `
import os, json, sys

goad_path = sys.argv[1]

def section_hosts(blob):
    if not isinstance(blob, dict):
        return []
    hosts = blob.get("hosts")
    if not isinstance(hosts, dict):
        return []
    rows = []
    for key, host in hosts.items():
        if not isinstance(host, dict):
            continue
        rows.append({
            "key": str(key),
            "hostname": str(host.get("hostname") or ""),
            "type": str(host.get("type") or ""),
            "domain": str(host.get("domain") or ""),
        })
    return rows

def hosts_from(cfg):
    if not isinstance(cfg, dict):
        return []
    return section_hosts(cfg.get("lab")) + section_hosts(cfg.get("lab_extension"))

def section_domains(blob):
    if not isinstance(blob, dict):
        return []
    domains = blob.get("domains")
    if not isinstance(domains, dict):
        return []
    rows = []
    for fqdn, info in domains.items():
        if not isinstance(info, dict):
            info = {}
        rows.append({
            "fqdn": str(fqdn),
            "dc": str(info.get("dc") or ""),
            "trust": str(info.get("trust") or ""),
        })
    return rows

def domains_from(cfg):
    if not isinstance(cfg, dict):
        return []
    return section_domains(cfg.get("lab")) + section_domains(cfg.get("lab_extension"))

def load(path):
    try:
        with open(path, encoding="utf-8") as fh:
            return json.load(fh)
    except Exception:
        return None

def collect(root, names):
    found = []
    if not os.path.isdir(root):
        return found
    for name in names:
        if name in ("TEMPLATE",):
            continue
        directory = os.path.join(root, name)
        if not os.path.isdir(directory):
            continue
        hosts = []
        domains = []
        seen_hosts = set()
        seen_domains = set()
        paths = [
            os.path.join(directory, "data", "config.json"),
            os.path.join(directory, "config.json"),
            os.path.join(directory, "extension.json"),
        ]
        for path in paths:
            cfg = load(path)
            if not isinstance(cfg, dict):
                continue
            for row in hosts_from(cfg):
                key = row["key"].lower()
                if not key or key in seen_hosts:
                    continue
                seen_hosts.add(key)
                hosts.append(row)
            for row in domains_from(cfg):
                key = row["fqdn"].lower()
                if not key or key in seen_domains:
                    continue
                seen_domains.add(key)
                domains.append(row)
        if hosts or domains:
            found.append({"name": name, "hosts": hosts, "domains": domains})
    return found

ad_path = os.path.join(goad_path, "ad")
ext_path = os.path.join(goad_path, "extensions")
labs = collect(ad_path, sorted(os.listdir(ad_path)) if os.path.isdir(ad_path) else [])
extensions = collect(ext_path, sorted(os.listdir(ext_path)) if os.path.isdir(ext_path) else [])
print(json.dumps({"labs": labs, "extensions": extensions}))
`

let domainCatalogCache: {
  data: { labs: { name: string; hosts: GoadRawHost[]; domains: GoadRawDomain[] }[]; extensions: { name: string; hosts: GoadRawHost[]; domains: GoadRawDomain[] }[] }
  expiry: number
  goadPath: string
} | null = null

/**
 * Read every GOAD lab and extension domain map. Passwords stay on the host.
 * Used when a range was deployed from a lab but is not linked to an instance.
 */
export async function readGoadDomainCatalog(
  creds?: SSHCreds,
): Promise<{
  labs: { name: string; hosts: GoadRawHost[]; domains: GoadRawDomain[] }[]
  extensions: { name: string; hosts: GoadRawHost[]; domains: GoadRawDomain[] }[]
}> {
  const empty = { labs: [], extensions: [] }
  try {
    const goadPath = resolveGoadPath()
    if (domainCatalogCache && domainCatalogCache.goadPath === goadPath && domainCatalogCache.expiry > Date.now()) {
      return domainCatalogCache.data
    }
    const encoded = Buffer.from(READ_DOMAIN_CATALOG_PY).toString("base64")
    const cmd = `echo '${encoded}' | base64 -d | python3 - '${goadPath.replace(/'/g, "'\\''")}'`
    const { stdout, code } = await sshExecAccountOrUser(cmd, creds)
    if (code !== 0 || !stdout.trim()) return empty
    const parsed = parseLastJsonObject(stdout) as { labs?: unknown; extensions?: unknown } | null
    if (!parsed) return empty
    const asGroups = (value: unknown) => {
      if (!Array.isArray(value)) return []
      const groups: { name: string; hosts: GoadRawHost[]; domains: GoadRawDomain[] }[] = []
      for (const row of value) {
        if (!row || typeof row !== "object") continue
        const record = row as Record<string, unknown>
        const name = String(record.name ?? "")
        if (!isSafeGoadName(name)) continue
        groups.push({ name, hosts: asRawHosts(record.hosts), domains: asRawDomains(record.domains) })
      }
      return groups
    }
    const data = { labs: asGroups(parsed.labs), extensions: asGroups(parsed.extensions) }
    domainCatalogCache = { data, expiry: Date.now() + 5 * 60 * 1000, goadPath }
    return data
  } catch {
    return empty
  }
}

/**
 * Return all compiled inventory files for a GOAD instance (base + extension inventories).
 * Path on server: <goadPath>/workspace/<instanceId>/inventory, .../adfs_inventory, etc.
 */
export async function getInstanceInventories(
  instanceId: string,
  creds?: SSHCreds
): Promise<InstanceInventoryFile[]> {
  try {
    const goadPath = resolveGoadPath();
    const encoded = Buffer.from(LIST_INVENTORIES_PY).toString("base64");
    const cmd = `echo '${encoded}' | base64 -d | python3 - '${goadPath}' '${instanceId.replace(/'/g, "'\\''")}'`;
    const { stdout, code } = await sshExecAccountOrUser(cmd, creds);
    if (code !== 0 || !stdout.trim()) return [];
    const parsed = JSON.parse(stdout.trim());
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

/**
 * Change the OS-level owner of a GOAD instance workspace directory.
 * Runs `chown -R <targetUser>:<targetUser> <workspace>/<instanceId>` as root.
 * Used when re-assigning a GOAD instance from one Ludus user to another.
 */
export async function chownGoadInstance(
  instanceId: string,
  targetUser: string,
  _creds?: SSHCreds,
): Promise<void> {
  const goadPath = resolveGoadPath();
  const { code, stderr } = await sshExec(["chown-goad", targetUser, goadPath, instanceId])
  if (code !== 0) {
    throw new Error(`chown failed (exit ${code}): ${stderr.trim() || "unknown error"}`)
  }
  invalidateGoadInstanceCache()
}
