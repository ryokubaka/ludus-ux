/**
 * Admin API SSH tunnel.
 *
 * The Ludus admin API (port 8081) typically binds only to 127.0.0.1 on the
 * Proxmox host. A Docker bridge-networked container cannot reach that loopback
 * address directly. A local TCP server on ADMIN_TUNNEL_PORT inside the
 * container forwards each connection through an SSH channel to the remote
 * host's 127.0.0.1:8081.
 *
 * When LUDUS_ADMIN_URL is blank, LUX uses the host's own :8081 if that port
 * accepts a connection, and the tunnel if it does not. A set URL is used as
 * written, except a loopback :8081, which inside the container can only mean
 * the tunnel. The result is the settings-store default.
 *
 * A new SSH connection is opened for each TCP connection. Admin operations are
 * infrequent, so that overhead is acceptable and there is no persistent
 * connection to keep alive.
 */
import net from "net"
import { Client as SSHClient } from "ssh2"
import { attachSshHostVerifier, explainSshHostKeyError } from "@/lib/ssh/ssh-host-key"
import { ADMIN_TUNNEL_PORT, getSettings } from "@/lib/settings/settings-store"
import { readPrivateKey, getSshKeyPassphrase } from "@/lib/ssh/root-ssh-auth"

/**
 * Pipe one local socket through one SSH connection. Whichever side ends first
 * takes the other with it, including while the SSH handshake is still running:
 * a caller that gave up must not leave a logged-in SSH session behind, and a
 * reset socket must not raise an unhandled error.
 */
export function bridgeAdminSocket(
  socket: net.Socket,
  conn: SSHClient,
  describeError: (message: string) => string = (message) => message,
): void {
  let closed = false
  const close = () => {
    if (closed) return
    closed = true
    socket.destroy()
    conn.end()
  }

  socket.on("error", close)
  socket.on("close", close)

  conn.on("ready", () => {
    if (closed) {
      conn.end()
      return
    }
    // Ask the remote SSH server to open a channel to its own localhost:8081
    conn.forwardOut("127.0.0.1", ADMIN_TUNNEL_PORT, "127.0.0.1", 8081, (err, stream) => {
      if (err) {
        // `closed` means the caller already hung up, which fails the channel too.
        if (!closed) console.error("[admin-tunnel] forwardOut error:", err.message)
        close()
        return
      }
      if (closed) {
        stream.destroy()
        return
      }
      stream.on("error", close)
      stream.on("close", close)
      socket.pipe(stream)
      stream.pipe(socket)
    })
  })

  conn.on("error", (err) => {
    if (!closed) console.error("[admin-tunnel] SSH error:", describeError(err.message))
    close()
  })
  conn.on("close", close)
}

/** True when `host:port` accepts a TCP connection within `timeoutMs`. Never throws. */
export function acceptsTcp(host: string, port: number, timeoutMs = 3_000): Promise<boolean> {
  return new Promise((resolve) => {
    let socket: net.Socket
    try {
      socket = net.connect({ host, port })
    } catch {
      // A port outside 0-65535 throws at once.
      resolve(false)
      return
    }
    const done = (ok: boolean) => {
      clearTimeout(timer)
      socket.destroy()
      resolve(ok)
    }
    // Covers the DNS lookup too, which a socket timeout does not.
    const timer = setTimeout(() => done(false), timeoutMs)
    socket.once("connect", () => done(true))
    socket.once("error", () => done(false))
  })
}

/**
 * The admin URL to use when the environment names none. An install that opened
 * 8081 keeps its direct address, and with it the name its certificate covers.
 */
export async function defaultAdminUrl(
  sshHost: string,
  reachable: (host: string, port: number) => Promise<boolean> = acceptsTcp,
): Promise<string> {
  return (await reachable(sshHost, 8081))
    ? `https://${sshHost}:8081`
    : TUNNEL_URL
}

const TUNNEL_URL = `https://127.0.0.1:${ADMIN_TUNNEL_PORT}`

/** `https://127.0.0.1:8081` and `https://localhost:8081` name the Ludus host's loopback, not the container's. */
export function meansTunnel(adminUrl: string): boolean {
  try {
    const { hostname, port } = new URL(adminUrl)
    return ["127.0.0.1", "localhost"].includes(hostname.toLowerCase()) && ["8081", String(ADMIN_TUNNEL_PORT)].includes(port)
  } catch {
    return true
  }
}

/**
 * The tunnel was chosen because 8081 did not answer at startup. The Ludus host may
 * have been down, or still starting: Ludus starts after sshd. Look again until the
 * host has been up for a few minutes, then settle on the tunnel.
 */
export function recheckAdminUrl(
  opts: { everyMs?: number; checksWhileUp?: number; reachable?: typeof acceptsTcp } = {},
): void {
  const { everyMs = 30_000, checksWhileUp = 10, reachable = acceptsTcp } = opts
  let left = checksWhileUp
  const check = async () => {
    if (process.env.LUDUS_ADMIN_URL?.trim() || process.env.LUX_AUTO_ADMIN_HOST !== "") return
    const { host, port } = adminTunnelTarget()
    if (!host) return
    const direct = await reachable(host, 8081)
    if (process.env.LUDUS_ADMIN_URL?.trim() || process.env.LUX_AUTO_ADMIN_HOST !== "") return
    const current = adminTunnelTarget()
    if (current.host === host) {
      if (direct) {
        process.env.LUX_AUTO_ADMIN_HOST = host
        console.log(`[admin-tunnel] ${host}:8081 answers now. Admin URL → https://${host}:8081`)
        return
      }
      if (current.port === port && await reachable(host, port)) {
        const latest = adminTunnelTarget()
        if (latest.host === host && latest.port === port) left--
      }
    }
    if (left > 0) setTimeout(() => void check(), everyMs).unref()
  }
  setTimeout(() => void check(), everyMs).unref()
}

/** Where the tunnel connects. A value saved in Settings wins over `.env`, as everywhere else. */
export function adminTunnelTarget(): { host: string; port: number; username: string; password: string } {
  const settings = getSettings()
  const clean = (value: string) => value.replace(/\r/g, "").trim()
  return {
    host: clean(settings.sshHost),
    port: settings.sshPort || 22,
    username: clean(settings.proxmoxSshUser) || "root",
    password: clean(settings.proxmoxSshPassword),
  }
}

/** Forward one local connection. Settings are read here, so a saved change needs no restart. */
export function openAdminTunnel(socket: net.Socket): void {
  const { password, ...target } = adminTunnelTarget()
  const conn = new SSHClient()
  bridgeAdminSocket(socket, conn, (message) => explainSshHostKeyError(message, target.host, target.port))
  try {
    const privateKey = password ? null : readPrivateKey()
    if (!password && !privateKey) throw new Error("SSH is not configured")
    const passphrase = getSshKeyPassphrase()
    conn.connect(attachSshHostVerifier({
      ...target,
      readyTimeout: 10_000,
      ...(privateKey ? { privateKey, ...(passphrase ? { passphrase } : {}) } : { password }),
    }))
  } catch (err) {
    // A malformed key or port throws here instead of raising an event.
    console.error("[admin-tunnel] Could not connect:", err instanceof Error ? err.message : err)
    socket.destroy()
  }
}

export async function startAdminTunnel(): Promise<void> {
  const { host: sshHost, password } = adminTunnelTarget()
  let adminUrlAtBoot = (process.env.LUDUS_ADMIN_URL || "").trim()

  if (!sshHost || (!password && !readPrivateKey())) {
    console.log("[admin-tunnel] SSH not configured (set the SSH account in Settings or .env, or mount a key in ./ssh, then restart LUX). Skipping the tunnel.")
    // Without SSH there is no tunnel to fall back to.
    if (!adminUrlAtBoot) process.env.LUX_AUTO_ADMIN_HOST = "*"
    return
  }

  if (!adminUrlAtBoot) {
    const probed = await defaultAdminUrl(sshHost)
    adminUrlAtBoot = process.env.LUDUS_ADMIN_URL?.trim() || ""
    if (!adminUrlAtBoot) {
      adminUrlAtBoot = adminTunnelTarget().host === sshHost ? probed : TUNNEL_URL
      process.env.LUX_AUTO_ADMIN_HOST = adminUrlAtBoot === TUNNEL_URL ? "" : sshHost
      if (adminUrlAtBoot === TUNNEL_URL) recheckAdminUrl()
    }
  }
  const shouldPointEnvAtTunnel = !!process.env.LUDUS_ADMIN_URL?.trim() && meansTunnel(adminUrlAtBoot)

  return new Promise<void>((resolve) => {
    const server = net.createServer(openAdminTunnel)

    server.on("error", (err) => {
      console.error("[admin-tunnel] Server error:", err.message)
      resolve() // Don't block startup; admin ops will fail with a clear error
    })

    server.listen(ADMIN_TUNNEL_PORT, "127.0.0.1", () => {
      if (shouldPointEnvAtTunnel && process.env.LUDUS_ADMIN_URL?.trim() === adminUrlAtBoot) {
        process.env.LUDUS_ADMIN_URL = TUNNEL_URL
        console.log(`[admin-tunnel] LUDUS_ADMIN_URL → ${TUNNEL_URL} (forward to ${sshHost}:8081)`)
      } else {
        console.log(
          `[admin-tunnel] Listening on 127.0.0.1:${ADMIN_TUNNEL_PORT} → ${sshHost}:8081; admin URL (${adminUrlAtBoot})`,
        )
      }
      resolve()
    })
  })
}
