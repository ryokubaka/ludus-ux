/**
 * SSH helper for running pvesh / curl commands on the Proxmox host.
 *
 * When `password` is empty, authenticates with a private key (same resolution
 * as GOAD / admin tunnel: PROXMOX_SSH_KEY_PATH, GOAD_SSH_KEY_PATH, /app/ssh/*).
 */
import type { ConnectConfig } from "ssh2"
import { notifyInvalidation } from "@/lib/core/process-invalidation"
import { shellSingleQuote } from "@/lib/templates/template-packer-paths"
import { readPrivateKey, getSshKeyPassphrase } from "@/lib/ssh/root-ssh-auth"
import { asPrivilegedShell, formatLuxHost, isPrivilegedRoot } from "@/lib/ssh/root-ssh-preflight"
import { runPooledSshCommand } from "@/lib/ssh/ssh-pool"

export function sshLoginCommand(remote: string): string {
  return `bash -l -c ${shellSingleQuote(remote)}`
}

function buildSshConnectConfig(
  host: string,
  port: number,
  username: string,
  password: string,
  keyPath?: string,
): ConnectConfig {
  const pw = password?.trim()
  const base: ConnectConfig = { host, port, username, readyTimeout: 10000 }
  if (pw) {
    return { ...base, password: pw }
  }
  const key = keyPath === undefined ? readPrivateKey() : readPrivateKey({ proxmoxSshKeyPath: keyPath })
  if (!key) {
    throw new Error(
      "SSH authentication failed: no password and no readable private key (mount ./ssh or set PROXMOX_SSH_KEY_PATH).",
    )
  }
  const ph = getSshKeyPassphrase()
  return { ...base, privateKey: key, ...(ph ? { passphrase: ph } : {}) }
}

function isLuxHostArgv(command: string | readonly string[]): command is readonly string[] {
  return Array.isArray(command)
}

export async function sshExec(
  host: string,
  port: number,
  username: string,
  password: string,
  command: string | readonly string[],
  options?: {
    elevate?: boolean
    stdin?: string
    /** Use this key setting instead of the saved one, e.g. to test a draft. */
    keyPath?: string
    /** Sign in on a private connection. Use for credential checks and one-off passwords. */
    fresh?: boolean
    /** The command only reads, so it may run again after a dropped connection. */
    idempotent?: boolean
    /** Keep leading and trailing whitespace, for byte-offset reads. */
    raw?: boolean
  },
): Promise<string> {
  const cfg = buildSshConnectConfig(host, port, username, password, options?.keyPath)
  // Use bash -l (login shell) so /etc/profile is sourced and Proxmox tools
  // like pvesh are on PATH regardless of their exact install location.
  let remote: string
  const root = isPrivilegedRoot(username)
  if (isLuxHostArgv(command)) {
    remote = formatLuxHost(root, command)
  } else if (options?.elevate === false) {
    remote = command
  } else {
    remote = asPrivilegedShell(root, command)
  }
  try {
    const { stdout, stderr, code } = await runPooledSshCommand(cfg, sshLoginCommand(remote), {
      stdin: options?.stdin,
      idempotent: options?.idempotent,
      fresh: options?.fresh || options?.keyPath !== undefined,
    })
    if (code !== 0) throw new Error(stderr.trim() || `Exit code ${code}`)
    return options?.raw ? stdout : stdout.trim()
  } finally {
    if (isLuxHostArgv(command) && command[0] === "chpasswd") notifyInvalidation("ssh-credentials")
  }
}
