/** Which Linux account a GOAD command runs as, and how LUX switches to it. */
import type { NextRequest } from "next/server"
import { randomUUID } from "crypto"
import { resolveAdminImpersonationFromRequest } from "@/lib/admin/admin-impersonation-request"
import { liveSessionIsAdmin } from "@/lib/session/session-admin-check"
import type { SessionData } from "@/lib/session/session"
import { getSettings } from "@/lib/settings/settings-store"
import { isRootProxmoxSshConfigured } from "@/lib/ssh/root-ssh-auth"
import { effectivePrivilegedSshUser, formatLuxHost, isPrivilegedRoot, wrapLuxHostStdin } from "@/lib/ssh/root-ssh-preflight"
import { sshExec, type SSHCreds } from "@/lib/goad/goad-ssh-transport"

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
