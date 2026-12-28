/** SSH connection settings and one-shot command execution for GOAD and host operations. */
import { Client as SSHClient, ConnectConfig } from "ssh2"
import { getSettings } from "@/lib/settings/settings-store"
import { readPrivateKey, getSshKeyPassphrase } from "@/lib/ssh/root-ssh-auth"
import { asPrivilegedShell, formatLuxHost, isPrivilegedRoot, wrapLuxHostStdin } from "@/lib/ssh/root-ssh-preflight"
import { attachSshHostVerifier, explainSshHostKeyError } from "@/lib/ssh/ssh-host-key"

/**
 * Upper bound for a one-shot command. Installs and collection builds take
 * minutes, so this only stops a command that never returns.
 */
export const SSH_EXEC_TIMEOUT_MS = 30 * 60_000
/** Bound for commands that only read files on the host. */
export const SSH_READ_TIMEOUT_MS = 60_000
/** Exit code when the channel closed without a status: a signal or a dropped connection. */
export const SSH_NO_EXIT_STATUS = 255

export interface SshExecOptions {
  stdin?: string
  /** Defaults to {@link SSH_EXEC_TIMEOUT_MS}. The connection is closed when it expires. */
  timeoutMs?: number
}

export interface SshExecResult {
  stdout: string
  stderr: string
  code: number
}

/** Per-user SSH credentials extracted from the encrypted session cookie. */
export interface SSHCreds {
  username: string
  password: string
}

export function pickFirstNonEmpty(...values: Array<string | undefined>): string {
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
export function buildConnectConfig(creds?: SSHCreds): ConnectConfig {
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

function runSshCommand(
  cfg: ConnectConfig,
  execCommand: string,
  opts?: SshExecOptions,
): Promise<SshExecResult> {
  const timeoutMs = opts?.timeoutMs ?? SSH_EXEC_TIMEOUT_MS
  return new Promise((resolve, reject) => {
    const conn = new SSHClient()
    let stdout = ""
    let stderr = ""
    let settled = false
    const settle = (finish: () => void) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      conn.end()
      finish()
    }
    const timer = setTimeout(() => {
      settle(() => reject(new Error(`SSH command did not finish within ${Math.round(timeoutMs / 1000)} s`)))
      conn.destroy()
    }, timeoutMs)

    conn.on("ready", () => {
      // codeql[js/command-line-injection] codeql[js/indirect-command-line-injection]
      conn.exec(execCommand, (err, stream) => {
        if (err) {
          settle(() => reject(err))
          return
        }
        stream.on("close", (code: number | null | undefined) => {
          settle(() => resolve({ stdout, stderr, code: code ?? SSH_NO_EXIT_STATUS }))
        })
        stream.on("data", (data: Buffer) => { stdout += data.toString() })
        stream.stderr.on("data", (data: Buffer) => { stderr += data.toString() })
        if (opts?.stdin != null) stream.end(opts.stdin)
      })
    })

    conn.on("error", (err) => {
      settle(() =>
        reject(new Error(`SSH connection error: ${explainSshHostKeyError(err.message, cfg.host, cfg.port)}`)),
      )
    })
    conn.on("close", () => {
      settle(() => reject(new Error("SSH connection closed before the command finished")))
    })

    conn.connect(attachSshHostVerifier(cfg))
  })
}

/**
 * Execute a command over SSH and return the full output.
 * Pass `creds` to run as the logged-in user; omit to run as root/admin.
 */
export async function sshExec(
  command: string | readonly string[],
  creds?: SSHCreds,
  opts?: SshExecOptions,
): Promise<SshExecResult> {
  const cfg = buildConnectConfig(creds)
  const root = isPrivilegedRoot(cfg.username)
  if (typeof command === "string") {
    // User creds stay as that user. The settings account elevates with sudo when it is not root.
    return runSshCommand(cfg, creds ? command : asPrivilegedShell(root, command), opts)
  }
  if (creds) throw new Error("A logged-in SSH session cannot take a lux-host argument list")
  const remote = formatLuxHost(root, command)
  return runSshCommand(cfg, opts?.stdin != null ? wrapLuxHostStdin(remote) : remote, opts)
}

/** Run a shell command as the privileged SSH account, without lux-host. */
export async function sshExecAccount(command: string, opts?: SshExecOptions): Promise<SshExecResult> {
  return runSshCommand(buildConnectConfig(), command, opts)
}

export function sshExecAccountOrUser(
  command: string,
  creds?: SSHCreds,
  opts?: SshExecOptions,
): Promise<SshExecResult> {
  return creds ? sshExec(command, creds, opts) : sshExecAccount(command, opts)
}
