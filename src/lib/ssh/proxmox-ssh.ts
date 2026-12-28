/**
 * SSH helper for running pvesh / curl commands on the Proxmox host.
 *
 * When `password` is empty, authenticates with a private key (same resolution
 * as GOAD / admin tunnel: PROXMOX_SSH_KEY_PATH, GOAD_SSH_KEY_PATH, /app/ssh/*).
 */
import { Client as SSHClient, type ConnectConfig } from "ssh2"
import { shellSingleQuote } from "@/lib/templates/template-packer-paths"
import { readPrivateKey, getSshKeyPassphrase } from "@/lib/ssh/root-ssh-auth"
import { asPrivilegedShell, formatLuxHost, isPrivilegedRoot } from "@/lib/ssh/root-ssh-preflight"
import { attachSshHostVerifier, explainSshHostKeyError } from "@/lib/ssh/ssh-host-key"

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

export function sshExec(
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
  },
): Promise<string> {
  return new Promise((resolve, reject) => {
    let cfg: ConnectConfig
    try {
      cfg = buildSshConnectConfig(host, port, username, password, options?.keyPath)
    } catch (e) {
      return reject(e)
    }
    const conn = new SSHClient()
    conn.on("ready", () => {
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
      // codeql[js/command-line-injection] codeql[js/indirect-command-line-injection]
      conn.exec(sshLoginCommand(remote), (err, stream) => {
        if (err) { conn.end(); return reject(err) }
        let out = "", errOut = ""
        stream.on("data", (d: Buffer) => { out += d.toString() })
        stream.stderr.on("data", (d: Buffer) => { errOut += d.toString() })
        if (options?.stdin != null) stream.end(options.stdin)
        stream.on("close", (code: number) => {
          conn.end()
          if (code !== 0) reject(new Error(errOut.trim() || `Exit code ${code}`))
          else resolve(out.trim())
        })
      })
    })
    conn.on("error", (err) => reject(new Error(explainSshHostKeyError(err.message, cfg.host, cfg.port))))
    conn.connect(attachSshHostVerifier(cfg))
  })
}
