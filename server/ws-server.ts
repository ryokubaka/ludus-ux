/**
 * Custom Next.js entry-point with WebSocket proxy support.
 *
 * Key discovery: Node.js does NOT fire 'request' for WebSocket upgrade requests
 * when there is an 'upgrade' listener. Only 'upgrade' fires.
 * Next.js's startServer() calls http.createServer(requestListener) AND THEN
 * calls server.on('upgrade', nextJsUpgradeHandler). When our 'upgrade' handler
 * takes over the socket, Next.js's upgrade handler ALSO runs and writes
 * "Internal Server Error" onto the socket, corrupting the WebSocket stream.
 *
 * Fix: intercept server.on() calls to wrap Next.js's upgrade listener so it
 * skips /api/vnc-ws requests. All other paths pass through normally.
 */

// Must be imported first — monkey-patches console to add ISO timestamps.
import "./logger"

import { applyNodeTlsFromLudusEnv } from "@/lib/settings/tls-insecure-env"
import { getProductionAppSecretFailureMessage } from "@/lib/settings/app-secret-policy"

applyNodeTlsFromLudusEnv()
const _secretFail = getProductionAppSecretFailureMessage()
if (_secretFail) {
  console.error("[ludus-ux]", _secretFail)
  process.exit(1)
}

import http from "http"
import https from "https"
import fs from "fs"
import { startAdminTunnel } from "./admin-tunnel"
import { attachVncUpgrade, VNC_WS_PATH } from "./vnc-proxy"

// ── TLS configuration ────────────────────────────────────────────────────────
const tlsCertPath = process.env.TLS_CERT_PATH || "/app/certificates/cert.pem"
const tlsKeyPath  = process.env.TLS_KEY_PATH  || "/app/certificates/key.pem"

let tlsOptions: https.ServerOptions | null = null
if (process.env.DISABLE_HTTPS !== "true" && fs.existsSync(tlsCertPath) && fs.existsSync(tlsKeyPath)) {
  try {
    tlsOptions = {
      cert: fs.readFileSync(tlsCertPath),
      key:  fs.readFileSync(tlsKeyPath),
    }
    console.log(`[tls] HTTPS enabled — cert: ${tlsCertPath}, key: ${tlsKeyPath}`)
  } catch (err) {
    console.error(`[tls] Failed to read TLS files, falling back to HTTP:`, (err as Error).message)
  }
} else {
  console.log("[tls] No TLS certificate found, running HTTP only")
}

// ── Monkey-patch http.createServer ────────────────────────────────────────────
// When TLS certs are available, transparently swap in https.createServer so
// the Next.js standalone server serves HTTPS without any code changes.
const _origCreate = http.createServer.bind(http)

// @ts-ignore
http.createServer = function patchedCreateServer(
  optsOrListener?: http.ServerOptions | http.RequestListener,
  listener?: http.RequestListener,
) {
  let server: http.Server

  if (tlsOptions) {
    if (typeof optsOrListener === "function") {
      server = https.createServer(tlsOptions, optsOrListener) as unknown as http.Server
    } else {
      server = https.createServer(
        { ...tlsOptions, ...(optsOrListener as object) },
        listener!,
      ) as unknown as http.Server
    }
  } else {
    server = (typeof optsOrListener === "function")
      ? _origCreate(optsOrListener)
      : _origCreate(optsOrListener as http.ServerOptions, listener!)
  }

  // Our VNC upgrade handler is registered first, before server.on is wrapped below.
  attachVncUpgrade(server)

  // ── Wrap future server.on('upgrade', ...) calls ───────────────────────────
  // Next.js's startServer() calls server.on('upgrade', nextJsHandler) AFTER
  // we've returned the server. Wrap those calls to skip /api/vnc-ws so
  // Next.js's handler doesn't write onto a socket we've already upgraded.
  const _origOn = server.on.bind(server)
  const _origAddListener = server.addListener.bind(server)

  function wrapUpgradeListener(
    fn: (req: http.IncomingMessage, socket: import("net").Socket, head: Buffer) => void,
  ) {
    return function wrappedUpgrade(
      req: http.IncomingMessage,
      socket: import("net").Socket,
      head: Buffer,
    ) {
      if ((req.url || "").split("?")[0] === VNC_WS_PATH) {
        return // already handled by our VNC handler above
      }
      return fn(req, socket, head)
    }
  }

  // @ts-ignore
  server.on = function on(event: string, listener: (...args: unknown[]) => void) {
    if (event === "upgrade") {
      return _origOn(event, wrapUpgradeListener(listener as Parameters<typeof wrapUpgradeListener>[0]))
    }
    return _origOn(event, listener)
  }
  // @ts-ignore
  server.addListener = server.on

  return server
}

// ── Boot Next.js standalone server ───────────────────────────────────────────
;(async () => {
  await startAdminTunnel()
  require("./server")
})()
