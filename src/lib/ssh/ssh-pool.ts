/**
 * Small pool of persistent SSH connections for one-shot host commands.
 *
 * A connection is reused only for the same host, port, account, and credential.
 * A command is sent again only when the server provably never received it, or
 * when the caller marked it idempotent.
 */

import type { Socket } from "net"
import { StringDecoder } from "string_decoder"
import { Client as SSHClient, type ClientChannel, type ConnectConfig } from "ssh2"
import { onInvalidation } from "@/lib/core/process-invalidation"
import { attachSshHostVerifier, explainSshHostKeyError } from "@/lib/ssh/ssh-host-key"

/** OpenSSH allows 10 sessions per connection by default. */
const MAX_CHANNELS = 6
const MAX_CONNECTIONS_PER_ACCOUNT = 3
const MAX_CONNECTIONS = 12

/** Mutable so tests can shorten the waits. */
export const sshPoolTiming = {
  idleMs: 60_000,
  /** Bounds how long a revoked credential or changed group membership survives. */
  maxAgeMs: 10 * 60_000,
  /** A connection quiet for longer than this is pinged before reuse. */
  probeAfterMs: 1_000,
  probeTimeoutMs: 3_000,
  keepaliveMs: 10_000,
}

export interface SshCommandResult {
  stdout: string
  stderr: string
  code: number | null | undefined
}

export interface SshPoolOptions {
  stdin?: string
  /** Allow one retry when the connection drops after the command may have run. */
  idempotent?: boolean
  /** Use a private connection and close it afterwards. */
  fresh?: boolean
}

type PendingOpen = ((err: Error | undefined, chan?: ClientChannel) => void) & { type?: string }

type SshInternals = SSHClient & {
  _chanMgr?: { _channels?: Record<string, unknown> }
  _sock?: Socket
  _callbacks?: Array<(failed: boolean) => void>
  _protocol?: { ping?: () => void }
}

interface PooledConnection {
  identity: string
  client: SshInternals
  ready: Promise<void>
  connected: boolean
  dead: boolean
  retired: boolean
  pooled: boolean
  active: number
  running: number
  used: boolean
  openedAt: number
  lastSeenAt: number
  idleTimer?: ReturnType<typeof setTimeout>
  keepalive?: ReturnType<typeof setInterval>
  probe?: Promise<boolean>
  onDead: Set<(err: Error) => void>
  error?: Error
}

const g = globalThis as typeof globalThis & { __luxSshPool?: Set<PooledConnection> }
const pool = (g.__luxSshPool ??= new Set<PooledConnection>())

class CommandFailure extends Error {
  constructor(readonly original: Error, readonly notSent: boolean) {
    super(original.message)
  }
}

function identityOf(cfg: ConnectConfig): string {
  // Held in memory only. Comparing the credential itself avoids hashing a password.
  return JSON.stringify([
    cfg.host ?? "",
    cfg.port ?? 22,
    cfg.username ?? "",
    cfg.password ?? "",
    cfg.privateKey?.toString() ?? "",
    cfg.passphrase?.toString() ?? "",
  ])
}

function clearIdle(conn: PooledConnection): void {
  if (conn.idleTimer) clearTimeout(conn.idleTimer)
  conn.idleTimer = undefined
}

function markDead(conn: PooledConnection, err: Error): void {
  conn.error ??= err
  if (conn.dead) return
  conn.dead = true
  clearIdle(conn)
  if (conn.keepalive) clearInterval(conn.keepalive)
  pool.delete(conn)
  for (const notify of [...conn.onDead]) notify(conn.error)
}

function destroy(conn: PooledConnection, err = new Error("SSH connection closed")): void {
  markDead(conn, err)
  try {
    conn.client.destroy()
  } catch {
    /* already gone */
  }
}

function close(conn: PooledConnection): void {
  markDead(conn, new Error("SSH connection closed"))
  try {
    conn.client.end()
  } catch {
    /* already gone */
  }
  const timer = setTimeout(() => conn.client.destroy(), 2_000)
  timer.unref?.()
}

/** Stop handing out this connection. Running commands finish first. */
function retire(conn: PooledConnection): void {
  conn.retired = true
  pool.delete(conn)
  if (conn.active === 0) close(conn)
}

/** Drop every pooled connection, e.g. after SSH settings or a host key changed. */
export function closeSshPool(): void {
  for (const conn of [...pool]) retire(conn)
}

onInvalidation("ssh-credentials", closeSshPool)

/** ssh2 exposes no ping. This is the same global request its own keepalive sends. */
function ping(client: SshInternals, onReply: () => void): boolean {
  const callbacks = client._callbacks
  const protocol = client._protocol
  if (!callbacks || typeof protocol?.ping !== "function") return false
  callbacks.push(() => onReply())
  protocol.ping()
  return true
}

/** Own timer, unreferenced, so an idle pooled connection never holds the process open. */
function startKeepalive(conn: PooledConnection): void {
  let missed = 0
  conn.keepalive = setInterval(() => {
    if (missed >= 3) {
      destroy(conn, new Error("SSH keepalive timeout"))
      return
    }
    if (Date.now() - conn.lastSeenAt < sshPoolTiming.keepaliveMs) {
      missed = 0
      return
    }
    try {
      const sent = ping(conn.client, () => {
        missed = 0
        conn.lastSeenAt = Date.now()
      })
      if (sent) missed++
    } catch {
      destroy(conn)
    }
  }, sshPoolTiming.keepaliveMs)
  conn.keepalive.unref?.()
}

function open(cfg: ConnectConfig, identity: string, pooled: boolean): PooledConnection {
  const client: SshInternals = new SSHClient()
  const conn: PooledConnection = {
    identity,
    client,
    ready: Promise.resolve(),
    connected: false,
    dead: false,
    retired: false,
    pooled,
    active: 0,
    running: 0,
    used: false,
    openedAt: Date.now(),
    lastSeenAt: Date.now(),
    onDead: new Set(),
  }
  conn.ready = new Promise<void>((resolve, reject) => {
    client.on("ready", () => {
      conn.connected = true
      // Each command is several small packets; Nagle would add a delayed ACK to every one.
      client.setNoDelay(true)
      conn.openedAt = conn.lastSeenAt = Date.now()
      startKeepalive(conn)
      resolve()
    })
    conn.onDead.add(reject)
  })
  // Waiters attach their own handler; this one covers a connection nobody awaits.
  conn.ready.catch(() => {})
  client.on("error", (err: Error) => {
    destroy(conn, new Error(explainSshHostKeyError(err.message, cfg.host, cfg.port)))
  })
  client.on("end", () => markDead(conn, new Error("SSH connection closed")))
  client.on("close", () => markDead(conn, new Error("SSH connection closed")))
  if (pooled) pool.add(conn)
  try {
    client.connect(attachSshHostVerifier(cfg))
  } catch (err) {
    destroy(conn, err instanceof Error ? err : new Error(String(err)))
  }
  return conn
}

function acquire(cfg: ConnectConfig, identity: string, fresh: boolean): PooledConnection {
  if (fresh) return open(cfg, identity, false)
  const now = Date.now()
  let best: PooledConnection | undefined
  let count = 0
  for (const conn of [...pool]) {
    if (conn.identity !== identity) continue
    if (conn.connected && now - conn.openedAt >= sshPoolTiming.maxAgeMs) {
      retire(conn)
      continue
    }
    count++
    if (conn.active < MAX_CHANNELS && (!best || conn.active < best.active)) best = conn
  }
  if (best) return best
  if (count >= MAX_CONNECTIONS_PER_ACCOUNT || pool.size >= MAX_CONNECTIONS) {
    // Never queue: a long command may be waiting on the one that would queue behind it.
    return open(cfg, identity, false)
  }
  return open(cfg, identity, true)
}

function release(conn: PooledConnection): void {
  conn.active--
  if (conn.dead || conn.active > 0) return
  if (!conn.pooled || conn.retired || Date.now() - conn.openedAt >= sshPoolTiming.maxAgeMs) {
    close(conn)
    return
  }
  clearIdle(conn)
  conn.client._sock?.unref?.()
  conn.idleTimer = setTimeout(() => close(conn), sshPoolTiming.idleMs)
  conn.idleTimer.unref?.()
}

/** Ask the server for a keepalive reply. Any reply proves the connection is alive. */
function probe(conn: PooledConnection): Promise<boolean> {
  if (conn.probe) return conn.probe
  const { client } = conn
  if (!client._callbacks || typeof client._protocol?.ping !== "function") return Promise.resolve(true)
  conn.probe = new Promise<boolean>((resolve) => {
    const done = (alive: boolean) => {
      clearTimeout(timer)
      conn.onDead.delete(onDead)
      if (alive) conn.lastSeenAt = Date.now()
      resolve(alive)
    }
    const onDead = () => done(false)
    const timer = setTimeout(() => {
      // With commands still running, a slow reply may be a busy link. Leave them be.
      if (conn.running > 0) retire(conn)
      else destroy(conn, new Error("SSH connection stopped responding"))
      done(false)
    }, sshPoolTiming.probeTimeoutMs)
    conn.onDead.add(onDead)
    try {
      ping(client, () => done(!conn.dead))
    } catch {
      destroy(conn)
    }
  })
  const current = conn.probe
  void current.then(() => {
    if (conn.probe === current) conn.probe = undefined
  })
  return current
}

/**
 * ssh2 reports these only before the exec request leaves the client. Its other
 * errors ("Unable to exec", "No response from server") can also follow a
 * disconnect after the request was sent.
 */
function commandNotSent(err: Error): boolean {
  return err.message.startsWith("(SSH) Channel open failure") || err.message === "Channel is not open"
}

function channelIds(client: SshInternals): Set<string> {
  return new Set(Object.keys(client._chanMgr?._channels ?? {}))
}

/**
 * ssh2 sends the exec request only after the server confirms the channel, and
 * reports a disconnect on either side of that with the same error. Watch the
 * confirmation so a disconnect before it is known to be safe to retry.
 * Returns whether the channel is still unconfirmed.
 */
function watchChannelOpen(client: SshInternals, before: Set<string>, abandoned: () => boolean): () => boolean {
  const channels = client._chanMgr?._channels
  const added = channels ? Object.keys(channels).filter((id) => !before.has(id)) : []
  const pending = added.length === 1 ? (channels![added[0]] as PendingOpen) : undefined
  if (typeof pending !== "function") return () => false
  let unconfirmed = true
  const watched: PendingOpen = (err, chan) => {
    if (!err) {
      if (abandoned()) {
        chan?.close()
        return
      }
      unconfirmed = false
    }
    pending(err, chan)
  }
  watched.type = pending.type
  channels![added[0]] = watched
  return () => unconfirmed
}

function run(conn: PooledConnection, command: string, stdin: string | undefined): Promise<SshCommandResult> {
  return new Promise((resolve, reject) => {
    let settled = false
    let unconfirmed = () => false
    const finish = (settle: () => void) => {
      if (settled) return
      settled = true
      conn.onDead.delete(onDead)
      settle()
    }
    const onDead = (err: Error) => {
      // Let a channel that already received its exit status report it.
      setImmediate(() => finish(() => reject(new CommandFailure(err, unconfirmed()))))
    }
    conn.onDead.add(onDead)
    try {
      const before = channelIds(conn.client)
      // codeql[js/command-line-injection] codeql[js/indirect-command-line-injection]
      conn.client.exec(command, (err: Error | undefined, stream: ClientChannel) => {
        if (err) {
          if (!conn.dead) retire(conn)
          finish(() => reject(new CommandFailure(conn.error ?? err, unconfirmed() || commandNotSent(err))))
          return
        }
        if (settled) {
          stream.close()
          return
        }
        conn.lastSeenAt = Date.now()
        let stdout = ""
        let stderr = ""
        // Keeps a multibyte character split across chunks intact.
        const outDecoder = new StringDecoder("utf8")
        const errDecoder = new StringDecoder("utf8")
        stream.on("data", (d: Buffer) => {
          stdout += outDecoder.write(d)
          conn.lastSeenAt = Date.now()
        })
        stream.stderr.on("data", (d: Buffer) => {
          stderr += errDecoder.write(d)
          conn.lastSeenAt = Date.now()
        })
        stream.on("error", (streamErr: Error) => finish(() => reject(new CommandFailure(streamErr, false))))
        stream.on("close", (code: number | null | undefined) => {
          conn.lastSeenAt = Date.now()
          if (code == null && (conn.dead || conn.client._sock?.destroyed)) {
            finish(() => reject(new CommandFailure(conn.error ?? new Error("SSH connection closed"), false)))
            return
          }
          stdout += outDecoder.end()
          stderr += errDecoder.end()
          finish(() => resolve({ stdout, stderr, code }))
        })
        if (stdin != null) stream.end(stdin)
      })
      unconfirmed = watchChannelOpen(conn.client, before, () => settled)
    } catch (err) {
      const error = err instanceof Error ? err : new Error(String(err))
      retire(conn)
      finish(() => reject(new CommandFailure(error, error.message === "Not connected")))
    }
  })
}

async function lease(cfg: ConnectConfig, identity: string, fresh: boolean): Promise<PooledConnection> {
  let useFresh = fresh
  for (;;) {
    const conn = acquire(cfg, identity, useFresh)
    conn.active++
    clearIdle(conn)
    conn.client._sock?.ref?.()
    try {
      await conn.ready
    } catch (err) {
      release(conn)
      throw err
    }
    conn.client._sock?.ref?.()
    if (conn.used && !conn.dead && Date.now() - conn.lastSeenAt >= sshPoolTiming.probeAfterMs) {
      if (!(await probe(conn))) {
        release(conn)
        useFresh = true
        continue
      }
    }
    if (conn.dead) {
      release(conn)
      if (!conn.used) throw conn.error ?? new Error("SSH connection closed")
      useFresh = true
      continue
    }
    return conn
  }
}

export async function runPooledSshCommand(
  cfg: ConnectConfig,
  command: string,
  options: SshPoolOptions = {},
): Promise<SshCommandResult> {
  const identity = identityOf(cfg)
  let fresh = options.fresh === true
  for (let attempt = 0; ; attempt++) {
    const conn = await lease(cfg, identity, fresh)
    const reused = conn.used
    conn.used = true
    conn.running++
    try {
      return await run(conn, command, options.stdin)
    } catch (err) {
      if (!(err instanceof CommandFailure)) throw err
      const retry = attempt === 0 && !options.fresh && ((err.notSent && reused) || options.idempotent === true)
      if (!retry) throw err.original
      fresh = true
    } finally {
      conn.running--
      release(conn)
    }
  }
}
