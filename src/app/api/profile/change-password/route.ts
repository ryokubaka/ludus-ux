/**
 * POST /api/profile/change-password
 * Body: { currentPassword: string; newPassword: string }
 *
 * Self-service password change for any authenticated user.
 * Verifies the current password against the stored session credential (or SSH
 * password auth when the session has no stored SSH password), then uses host
 * SSH + chpasswd to apply the change and updates the session credential vault.
 */
import crypto from "crypto"
import { NextRequest, NextResponse } from "next/server"
import { Client as SSHClient } from "ssh2"
import { logAndSafeError } from "@/lib/ui/safe-client-error"
import { resolveSession } from "@/lib/session/session"
import { updateSessionCredentials } from "@/lib/session/session-credential-store"
import { getSettings } from "@/lib/settings/settings-store"
import { sshExec } from "@/lib/ssh/proxmox-ssh"
import { isRootProxmoxSshConfigured } from "@/lib/ssh/root-ssh-auth"
import { attachSshHostVerifier } from "@/lib/ssh/ssh-host-key"
import { ludusRequest } from "@/lib/ludus/ludus-client"
import { ludusCallerFromGetUser } from "@/lib/ludus/ludus-user-from-profile"
import { logLuxRouteAction } from "@/lib/lux/lux-api-audit"

function constantTimeSecretEqual(presented: string, expected: string): boolean {
  if (!presented || !expected) return false
  const a = crypto.createHash("sha256").update(presented, "utf8").digest()
  const b = crypto.createHash("sha256").update(expected, "utf8").digest()
  return crypto.timingSafeEqual(a, b)
}

function verifySshPassword(
  host: string,
  port: number,
  username: string,
  password: string,
): Promise<{ ok: true } | { ok: false; reason: "auth_failed" | "connection_failed" }> {
  return new Promise((resolve) => {
    const conn = new SSHClient()
    let settled = false
    const done = (result: { ok: true } | { ok: false; reason: "auth_failed" | "connection_failed" }) => {
      if (settled) return
      settled = true
      conn.end()
      resolve(result)
    }
    conn.on("ready", () => done({ ok: true }))
    conn.on("error", (err) => {
      const msg = (err.message || String(err)).toLowerCase()
      const isAuthFail =
        msg.includes("authentication") ||
        msg.includes("credentials") ||
        msg.includes("permission denied") ||
        msg.includes("auth")
      done({ ok: false, reason: isAuthFail ? "auth_failed" : "connection_failed" })
    })
    conn.connect(
      attachSshHostVerifier({
        host,
        port,
        username,
        password,
        readyTimeout: 10_000,
        authHandler: ["password"],
      }),
    )
  })
}

export async function POST(request: NextRequest) {
  const session = await resolveSession(request)
  if (!session) return NextResponse.json({ error: "Not authenticated" }, { status: 401 })

  const body = await request.json().catch(() => ({})) as {
    currentPassword?: string
    newPassword?: string
  }
  const { currentPassword, newPassword } = body

  if (typeof currentPassword !== "string" || !currentPassword.trim()) {
    return NextResponse.json({ error: "Current password is required" }, { status: 400 })
  }
  if (typeof newPassword !== "string" || !newPassword.trim()) {
    return NextResponse.json({ error: "New password is required" }, { status: 400 })
  }
  if (/[\r\n\0]/.test(newPassword)) {
    return NextResponse.json({ error: "New password cannot contain newlines or null bytes" }, { status: 400 })
  }
  if (newPassword.length < 8) {
    return NextResponse.json({ error: "New password must be at least 8 characters" }, { status: 400 })
  }

  const settings = getSettings()
  if (!settings.sshHost || !isRootProxmoxSshConfigured(settings)) {
    return NextResponse.json({ error: "SSH not configured — contact an administrator" }, { status: 503 })
  }

  // Resolve the caller's own Linux username via non-admin GET /user (works for all users).
  let linuxUser = session.username.toLowerCase()
  try {
    const userResult = await ludusRequest<unknown>("/user", {
      apiKey: session.apiKey,
    })
    if (!userResult.error && userResult.status === 200) {
      const caller = ludusCallerFromGetUser(userResult.data, session.username)
      const proxmoxUsername = caller?.user.proxmoxUsername?.trim()
      if (proxmoxUsername) linuxUser = proxmoxUsername.toLowerCase()
    }
  } catch { /* fallback to username */ }

  // Verify current password: constant-time check against session credential when
  // present, otherwise verify directly via SSH password auth (never skip verification).
  if (session.sshPassword) {
    if (!constantTimeSecretEqual(currentPassword, session.sshPassword)) {
      return NextResponse.json({ error: "Current password is incorrect" }, { status: 401 })
    }
  } else {
    const verified = await verifySshPassword(
      settings.sshHost,
      settings.sshPort || 22,
      linuxUser,
      currentPassword,
    )
    if (!verified.ok) {
      if (verified.reason === "auth_failed") {
        return NextResponse.json({ error: "Current password is incorrect" }, { status: 401 })
      }
      return NextResponse.json(
        { error: "Could not verify current password against SSH host" },
        { status: 503 },
      )
    }
  }

  // Change password via host SSH + chpasswd
  try {
    await sshExec(
      settings.sshHost, settings.sshPort,
      settings.proxmoxSshUser || "root", settings.proxmoxSshPassword || "",
      ["chpasswd", linuxUser],
      { stdin: `${newPassword}\n` },
    )
  } catch (err) {
    logLuxRouteAction(request, session, { outcome: "failure", detail: "Failed to change password" })
    return NextResponse.json({ error: logAndSafeError("change-password", err, "Failed to change password") }, { status: 500 })
  }

  if (session.sessionId) {
    updateSessionCredentials(session.sessionId, { sshPassword: newPassword })
  }

  logLuxRouteAction(request, session)
  return NextResponse.json({ success: true })
}
