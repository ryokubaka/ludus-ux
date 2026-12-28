/**
 * Admin API SSH tunnel.
 *
 * The Ludus admin API (port 8081) typically binds only to 127.0.0.1 on the
 * Proxmox host. A Docker bridge-networked container cannot reach that loopback
 * address directly. A local TCP server on ADMIN_TUNNEL_PORT inside the
 * container forwards each connection through an SSH channel to the remote
 * host's 127.0.0.1:8081.
 *
 * When LUDUS_ADMIN_URL at boot already targets a non-localhost host (direct
 * :8081), it stays unchanged so docker-compose defaults like
 * https://ludus.example:8081 work. Otherwise LUDUS_ADMIN_URL points at the
 * local tunnel port for settings-store defaults.
 *
 * A new SSH connection is opened for each TCP connection. Admin operations are
 * infrequent, so that overhead is acceptable and there is no persistent
 * connection to keep alive.
 */
import net from "net"
import { Client as SSHClient } from "ssh2"
import { attachSshHostVerifier, explainSshHostKeyError } from "@/lib/ssh/ssh-host-key"
import { readPrivateKey, getSshKeyPassphrase } from "@/lib/ssh/root-ssh-auth"

export const ADMIN_TUNNEL_PORT = 18081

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

export function startAdminTunnel(): Promise<void> {
  const sshHost     = (process.env.LUDUS_SSH_HOST       || "").replace(/\r/g, "")
  const sshPort     = parseInt(process.env.LUDUS_SSH_PORT || "22", 10)
  const sshUser     = (process.env.PROXMOX_SSH_USER      || "root").replace(/\r/g, "")
  const sshPassword = (process.env.PROXMOX_SSH_PASSWORD  || "").replace(/\r/g, "").trim()
  const sshKey      = !sshPassword ? readPrivateKey() : null
  /** If LUDUS_ADMIN_URL already targets a non-loopback host (e.g. https://ludus.example:8081), keep it — do not replace with the tunnel. */
  const adminUrlAtBoot = (process.env.LUDUS_ADMIN_URL || "").trim()
  const shouldPointEnvAtTunnel = (() => {
    if (!adminUrlAtBoot) return true
    try {
      const { hostname } = new URL(adminUrlAtBoot)
      const h = hostname.toLowerCase()
      return h === "127.0.0.1" || h === "localhost"
    } catch {
      return true
    }
  })()

  if (!sshHost || (!sshPassword && !sshKey)) {
    console.log("[admin-tunnel] SSH not configured (set PROXMOX_SSH_PASSWORD or mount a key at PROXMOX_SSH_KEY_PATH / ./ssh) — skipping tunnel")
    return Promise.resolve()
  }

  return new Promise<void>((resolve) => {
    const server = net.createServer((socket) => {
      const conn = new SSHClient()
      bridgeAdminSocket(socket, conn, (message) => explainSshHostKeyError(message, sshHost, sshPort))

      const passphrase = getSshKeyPassphrase()
      conn.connect(attachSshHostVerifier({
        host: sshHost,
        port: sshPort,
        username: sshUser,
        readyTimeout: 10_000,
        ...(sshPassword
          ? { password: sshPassword }
          : {
              privateKey: sshKey!,
              ...(passphrase ? { passphrase } : {}),
            }),
      }))
    })

    server.on("error", (err) => {
      console.error("[admin-tunnel] Server error:", err.message)
      resolve() // Don't block startup; admin ops will fail with a clear error
    })

    server.listen(ADMIN_TUNNEL_PORT, "127.0.0.1", () => {
      if (shouldPointEnvAtTunnel) {
        process.env.LUDUS_ADMIN_URL = `https://127.0.0.1:${ADMIN_TUNNEL_PORT}`
        console.log(`[admin-tunnel] LUDUS_ADMIN_URL → https://127.0.0.1:${ADMIN_TUNNEL_PORT} (forward to ${sshHost}:8081)`)
      } else {
        console.log(
          `[admin-tunnel] Listening on 127.0.0.1:${ADMIN_TUNNEL_PORT} → ${sshHost}:8081; LUDUS_ADMIN_URL unchanged (${adminUrlAtBoot})`,
        )
      }
      resolve()
    })
  })
}
