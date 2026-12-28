/**
 * POST /api/settings/test-credentials
 *
 * Admin-only diagnostic: verifies host SSH (same path as admin tunnel / pvesh)
 * and Ludus admin API reachability with the **session** API key (GET /user/all).
 *
 * Optional JSON body fields override persisted settings for this request only
 * (use the Settings form draft without saving first).
 */

import path from "path"
import { NextRequest, NextResponse } from "next/server"
import { finishAdminResponse, requireAdmin } from "@/lib/session/require-admin"
import { getSettings, sshPasswordForUser, type RuntimeSettings } from "@/lib/settings/settings-store"
import { secretsMatch } from "@/lib/settings/settings-public"
import { sshExec } from "@/lib/ssh/proxmox-ssh"
import { resolveLudusAdminApiBase } from "@/lib/ludus/ludus-client"
import {
  CONTAINER_KEY_COPY_DIR,
  describePrivateKeyPermissionIssue,
  getResolvedPrivateKeyPath,
  probeSshKeyMount,
} from "@/lib/ssh/root-ssh-auth"
import { logLuxRouteAction } from "@/lib/lux/lux-api-audit"
import { ludusFetch } from "@/lib/ludus/ludus-fetch"
import { isCertificateError, ludusTlsCertificateHint } from "@/lib/settings/tls-insecure-env"
import { resolveLudusInstallPath } from "@/lib/core/runtime-paths"
import {
  buildRootSshProbeCommand,
  parseRootSshProbe,
  rootSshProbeProblem,
} from "@/lib/ssh/root-ssh-preflight"


type Body = Partial<{
  ludusUrl: string
  ludusAdminUrl: string
  sshHost: string
  sshPort: number
  proxmoxSshUser: string
  proxmoxSshPassword: string
  proxmoxSshKeyPath: string
  confirmPassword: string
}>

const ALLOWED_SSH_KEY_DIRS = ["/app/ssh", CONTAINER_KEY_COPY_DIR]

/**
 * Restrict caller-supplied SSH key paths to mounted SSH key directories (or exact
 * operator-configured env paths) so callers cannot probe arbitrary container files.
 */
function isAllowedSshKeyPath(rawPath: string): boolean {
  const trimmed = rawPath.trim()
  if (!trimmed || /[\0\r\n\\]/.test(trimmed)) return false
  if (!trimmed.startsWith("/")) return false
  if (trimmed.split("/").some((segment) => segment === "..")) return false
  const resolved = path.posix.resolve(trimmed)
  for (const dir of ALLOWED_SSH_KEY_DIRS) {
    const cleanDir = dir.replace(/\/+$/, "")
    if (resolved.startsWith(`${cleanDir}/`)) return true
  }
  const envPaths = [process.env.PROXMOX_SSH_KEY_PATH, process.env.GOAD_SSH_KEY_PATH]
    .map((p) => p?.trim())
    .filter((p): p is string => Boolean(p))
    .map((p) => path.posix.resolve(p))
  return envPaths.includes(resolved)
}

function mergeTestSettings(base: RuntimeSettings, body: Body): RuntimeSettings {
  const next = { ...base }
  if (body.ludusUrl !== undefined) next.ludusUrl = body.ludusUrl
  if (body.ludusAdminUrl !== undefined) next.ludusAdminUrl = body.ludusAdminUrl
  if (body.sshHost !== undefined) next.sshHost = body.sshHost
  if (body.sshPort !== undefined) {
    const n = typeof body.sshPort === "number" ? body.sshPort : parseInt(String(body.sshPort), 10)
    if (!Number.isNaN(n)) next.sshPort = n
  }
  if (body.proxmoxSshUser !== undefined && body.proxmoxSshUser !== base.proxmoxSshUser) {
    next.proxmoxSshUser = body.proxmoxSshUser
    next.proxmoxSshPassword = sshPasswordForUser(body.proxmoxSshUser)
  }
  if (body.proxmoxSshPassword !== undefined) next.proxmoxSshPassword = body.proxmoxSshPassword
  if (body.proxmoxSshKeyPath !== undefined) next.proxmoxSshKeyPath = body.proxmoxSshKeyPath.trim()
  return next
}

export async function POST(request: NextRequest) {
  const admin = await requireAdmin(request)
  if (!admin.ok) return admin.response
  const { session } = admin

  let body: Body = {}
  try {
    body = (await request.json()) as Body
  } catch {
    body = {}
  }

  const saved = getSettings()
  // The form always sends the saved path back, so an unchanged value is not a probe.
  if (body.proxmoxSshKeyPath !== undefined && body.proxmoxSshKeyPath !== saved.proxmoxSshKeyPath) {
    const rawKeyPath = typeof body.proxmoxSshKeyPath === "string" ? body.proxmoxSshKeyPath.trim() : ""
    if (rawKeyPath && !isAllowedSshKeyPath(rawKeyPath)) {
      return finishAdminResponse(
        NextResponse.json(
          { error: "SSH key path must be a file under /app/ssh (or the configured PROXMOX_SSH_KEY_PATH)." },
          { status: 400 },
        ),
        admin,
      )
    }
  }

  const effective = mergeTestSettings(saved, body)

  const confirmPassword = typeof body.confirmPassword === "string" ? body.confirmPassword : ""
  const confirmed = secretsMatch(confirmPassword, session.sshPassword ?? "")
  const explicitSshPassword =
    typeof body.proxmoxSshPassword === "string" && body.proxmoxSshPassword.trim().length > 0

  const sshEndpointOverridden =
    effective.sshHost.trim() !== saved.sshHost.trim() ||
    (effective.sshPort || 22) !== (saved.sshPort || 22)
  const ludusEndpointOverridden =
    effective.ludusUrl.trim() !== saved.ludusUrl.trim() ||
    effective.ludusAdminUrl.trim() !== saved.ludusAdminUrl.trim() ||
    resolveLudusAdminApiBase(effective) !== resolveLudusAdminApiBase(saved)

  if (!confirmed && ludusEndpointOverridden) {
    return finishAdminResponse(
      NextResponse.json(
        { error: "Re-enter your SSH password to test credentials against a different Ludus URL." },
        { status: 403 },
      ),
      admin,
    )
  }
  if (!confirmed && sshEndpointOverridden && !explicitSshPassword) {
    return finishAdminResponse(
      NextResponse.json(
        { error: "Re-enter your SSH password or supply explicit SSH credentials to test a different SSH host or port." },
        { status: 403 },
      ),
      admin,
    )
  }

  const apiKey = session.apiKey || ""

  const adminBase = resolveLudusAdminApiBase(effective)
  const keyProbe = probeSshKeyMount(effective)
  const keyPath = getResolvedPrivateKeyPath(effective)
  const pw = (effective.proxmoxSshPassword || "").trim()
  const authAttempted: "password" | "private_key" | "none" = pw
    ? "password"
    : keyPath
      ? "private_key"
      : "none"

  // ── Root SSH (admin tunnel uses the same auth at container boot) ─────────
  const packerDir = `${resolveLudusInstallPath().replace(/\/$/, "")}/packer`
  const rootSsh: {
    ok: boolean
    host: string
    port: number
    user: string
    authAttempted: typeof authAttempted
    privateKeyPath: string | null
    detail?: string
    uid?: number | null
    remoteUser?: string | null
    privileged?: boolean
    sudo?: boolean | null
    sudoAll?: boolean | null
    packerDir?: string
    packerWritable?: boolean | null
  } = {
    ok: false,
    host: effective.sshHost || "",
    port: effective.sshPort || 22,
    user: (effective.proxmoxSshUser || "root").trim() || "root",
    authAttempted,
    privateKeyPath: pw ? null : keyPath,
  }

  if (!effective.sshHost?.trim()) {
    rootSsh.detail = "SSH host is empty — set LUDUS_SSH_HOST / SSH Host in Settings."
  } else if (authAttempted === "none") {
    const permHint = describePrivateKeyPermissionIssue(effective)
    const probeHint =
      keyProbe.sshDirError ||
      (keyProbe.sshDirListing && keyProbe.sshDirListing.length
        ? `Files in /app/ssh: ${keyProbe.sshDirListing.join(", ")}`
        : null)
    rootSsh.detail =
      permHint ??
      [
        "No readable private key found. See keyProbe in this response: each path shows exists/readable/readError.",
        probeHint,
        `Env PROXMOX_SSH_KEY_PATH=${JSON.stringify(keyProbe.env.PROXMOX_SSH_KEY_PATH ?? "")}`,
        `SQLite settings key path=${JSON.stringify(keyProbe.settingsKeyPath)}`,
        keyProbe.effectiveKeyPath != null
          ? `Form override path=${JSON.stringify(keyProbe.effectiveKeyPath)}`
          : "",
      ]
        .filter(Boolean)
        .join(" ")
  } else {
    try {
      const out = await sshExec(
        effective.sshHost.trim(),
        effective.sshPort || 22,
        rootSsh.user,
        effective.proxmoxSshPassword || "",
        buildRootSshProbeCommand(packerDir),
        { elevate: false, keyPath: effective.proxmoxSshKeyPath || "" },
      )
      const probe = parseRootSshProbe(out)
      rootSsh.uid = probe.uid
      rootSsh.remoteUser = probe.username
      rootSsh.sudo = probe.sudo
      rootSsh.sudoAll = probe.sudoAll
      rootSsh.privileged = probe.uid === 0 || probe.sudo === true
      rootSsh.packerDir = packerDir
      rootSsh.packerWritable = probe.packerWritable
      const problem = rootSshProbeProblem(probe, packerDir)
      rootSsh.ok = probe.loginOk && !problem
      if (!probe.loginOk) {
        rootSsh.detail = `Unexpected SSH output: ${out.slice(0, 120)}`
      } else if (problem) {
        rootSsh.detail = problem
      } else if (probe.uid === 0) {
        rootSsh.detail = `uid 0 (${probe.username}).`
      } else {
        rootSsh.detail = `uid ${probe.uid} (${probe.username}) with passwordless sudo.`
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      rootSsh.detail = msg
      if (/All configured authentication methods failed/i.test(msg)) {
        rootSsh.detail +=
          " Common causes: wrong key file, wrong PROXMOX_SSH_USER, host/port unreachable from the container, or the matching public key is missing from that account's authorized_keys (/root/.ssh/authorized_keys when PROXMOX_SSH_USER is root, otherwise that user's home, for example /home/<user>/.ssh/authorized_keys; see docs/ssh-and-auth.md). CRLF in the key is normalized by LUX; container shows 777 on Windows mounts — entrypoint chmod 600s the key at startup."
      }
    }
  }

  // ── Admin API (same URL logic as ludus-client) ────────────────────────────
  const adminApi: {
    ok: boolean
    baseUrl: string
    detail?: string
    hint?: string
  } = { ok: false, baseUrl: adminBase || "(not configured)" }

  if (!adminBase) {
    adminApi.detail = "Ludus URL is empty — cannot derive admin API address."
  } else if (!apiKey) {
    adminApi.detail = "No API key in session — log out and back in."
  } else {
    // Port 8081 rejects many routes (e.g. GET /api/v2/) — use an admin-allowed call.
    const url = `${adminBase}/api/v2/user/all`
    try {
      const controller = new AbortController()
      const t = setTimeout(() => controller.abort(), 12_000)
      const res = await ludusFetch(url, {
        method: "GET",
        headers: {
          "Content-Type": "application/json",
          "X-API-KEY": apiKey,
        },
        cache: "no-store",
        signal: controller.signal,
      })
      clearTimeout(t)
      const text = await res.text().catch(() => "")
      if (res.ok) {
        adminApi.ok = true
        adminApi.detail = `HTTP ${res.status} — admin API reachable (GET /user/all).`
      } else {
        adminApi.detail = `HTTP ${res.status}: ${text.slice(0, 200)}`
        if (res.status === 401 || res.status === 403) {
          adminApi.hint = "API key rejected — confirm your Ludus user is an admin and the key is current."
        }
        // Ludus returns 500 for disallowed routes on 8081 — if we ever hit one, treat as reachable.
        if (
          res.status === 500 &&
          /:8081 endpoint can only be used/i.test(text) &&
          /Use the :8080 endpoint/i.test(text)
        ) {
          adminApi.ok = true
          adminApi.detail =
            "Admin API host responded (Ludus rejected this specific route on 8081 — that confirms TLS/TCP reachability). GET /user/all should be used for a definitive check."
        }
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      adminApi.detail =
        err instanceof Error && err.name === "AbortError" ? "Request timed out (12s)." : msg
      const isConn =
        /ECONNREFUSED|ECONNRESET|EHOSTUNREACH|ENETUNREACH|fetch failed|network|ENOTFOUND|ETIMEDOUT|aborted/i.test(msg) ||
        err instanceof Error && err.name === "AbortError"
      const causeMsg = err instanceof Error && err.cause instanceof Error ? err.cause.message : ""
      if (isCertificateError(`${msg} ${causeMsg}`)) {
        adminApi.hint = `Cannot verify the Ludus TLS certificate.${ludusTlsCertificateHint()}`
      } else if (isConn) {
        if (adminBase.includes("127.0.0.1") || adminBase.includes("localhost")) {
          adminApi.hint =
            "This URL points at the container itself. It only works when the admin SSH tunnel is up: host SSH must succeed at container start (see Test host SSH & admin API above). Restart the container after fixing SSH, or set LUDUS_ADMIN_URL to a URL the container can reach (e.g. https://<ludus-ip>:8081 if bound on all interfaces)."
        } else {
          adminApi.hint =
            `This container cannot reach ${adminBase}. A default Ludus install listens on 127.0.0.1:8081 only. LUX already forwards the server's 127.0.0.1:8081 over host SSH to https://127.0.0.1:18081. Set Admin API URL to https://127.0.0.1:18081, save, and run this test again. The host SSH test above must succeed first. To use port 8081 on the LAN instead, bind the Ludus admin API to all interfaces on the server and set this URL back to https://<ludus-host>:8081.`
        }
      }
    }
  }

  logLuxRouteAction(request, session, {
    detail: `rootSsh=${rootSsh.ok} adminApi=${adminApi.ok}`,
  })
  return finishAdminResponse(NextResponse.json({ rootSsh, adminApi, keyProbe }), admin)
}
