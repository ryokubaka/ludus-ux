/**
 * Proxmox VE HTTP API helpers for out-of-band QEMU guest-agent execution and
 * single-VM power control using LUX's server-side service credentials.
 *
 * Out-of-band guest-agent exec runs over the hypervisor virtio-serial channel
 * (`POST /api2/json/nodes/{node}/qemu/{vmid}/agent/exec`), so it works even if
 * blue team blocks VLAN 99 or kills the Caldera agent, and blue tools never
 * feed or tamper with grading results.
 */

import { createHash } from "node:crypto"
import { ludusFetch } from "@/lib/ludus/ludus-fetch"
import { proxmoxGetNodeForVmid, proxmoxLogin, type ProxmoxAuth } from "@/lib/proxmox/proxmox-http"
import type { ExerciseProxmoxCredentials } from "@/lib/exercise/service-auth"

export interface ProxmoxGuestExecResult {
  ok: boolean
  exitCode: number | null
  stdout: string
  stderr: string
  durationMs: number
  error?: string
}

/** Proxmox rejects a longer `input-data` on `agent/exec`. */
export const GUEST_EXEC_INPUT_MAX = 65_536

// A ticket is good for two hours. Every guest operation used to sign in and list the cluster again.
const AUTH_TTL_MS = 30 * 60_000
const NODE_TTL_MS = 5 * 60_000

const authCache = new Map<string, { at: number; auth: Promise<ProxmoxAuth> }>()
const nodeCache = new Map<string, { at: number; node: string }>()

export function resetProxmoxGuestExecCacheForTests(): void {
  authCache.clear()
  nodeCache.clear()
}

function authKey(creds: ExerciseProxmoxCredentials): string {
  const secret = createHash("sha256").update(creds.password).digest("hex")
  return `${creds.host}\n${creds.user}\n${secret}`
}

function cachedLogin(creds: ExerciseProxmoxCredentials): Promise<ProxmoxAuth> {
  const key = authKey(creds)
  const hit = authCache.get(key)
  if (hit && Date.now() - hit.at < AUTH_TTL_MS) return hit.auth
  const auth = proxmoxLogin(creds.host, creds.user, creds.password)
  authCache.set(key, { at: Date.now(), auth })
  auth.catch(() => {
    if (authCache.get(key)?.auth === auth) authCache.delete(key)
  })
  return auth
}

async function cachedNode(host: string, auth: ProxmoxAuth, vmid: number): Promise<{ node: string; cached: boolean }> {
  const key = `${host}\n${vmid}`
  const hit = nodeCache.get(key)
  if (hit && Date.now() - hit.at < NODE_TTL_MS) return { node: hit.node, cached: true }
  const node = await proxmoxGetNodeForVmid(host, auth, String(vmid))
  nodeCache.set(key, { at: Date.now(), node })
  return { node, cached: false }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function decodeMaybeBase64(raw: unknown): string {
  if (typeof raw !== "string") return ""
  return raw
}

/**
 * Execute a command inside a QEMU guest via Proxmox's `agent/exec` HTTP API
 * and poll `agent/exec-status` until completion or timeout.
 */
export async function proxmoxGuestExec(
  creds: ExerciseProxmoxCredentials,
  vmid: number,
  command: string[],
  options?: { inputData?: string; timeoutMs?: number; pollMs?: number; auth?: ProxmoxAuth; node?: string },
): Promise<ProxmoxGuestExecResult> {
  const started = Date.now()
  const timeoutMs = options?.timeoutMs ?? 20_000
  const pollMs = options?.pollMs ?? 350

  if (command.length === 0) {
    return {
      ok: false,
      exitCode: null,
      stdout: "",
      stderr: "",
      durationMs: 0,
      error: "Guest exec command is empty.",
    }
  }

  if (options?.inputData !== undefined && options.inputData.length > GUEST_EXEC_INPUT_MAX) {
    return {
      ok: false,
      exitCode: null,
      stdout: "",
      stderr: "",
      durationMs: 0,
      error: `That is too much data for the guest agent (${options.inputData.length} characters, limit ${GUEST_EXEC_INPUT_MAX}).`,
    }
  }

  try {
    const execBody: Record<string, unknown> = { command }
    if (options?.inputData !== undefined) {
      execBody["input-data"] = options.inputData
    }

    const launch = async () => {
      const auth = options?.auth ?? (await cachedLogin(creds))
      const found = options?.node ? { node: options.node, cached: false } : await cachedNode(creds.host, auth, vmid)
      const { node } = found
      if (!/^[a-zA-Z0-9._-]+$/.test(node)) {
        throw new Error("Invalid Proxmox node name returned for VM.")
      }
      const startRes = await ludusFetch(
        `https://${creds.host}:8006/api2/json/nodes/${encodeURIComponent(node)}/qemu/${vmid}/agent/exec`,
        {
          method: "POST",
          headers: {
            Cookie: `PVEAuthCookie=${auth.cookie}`,
            CSRFPreventionToken: auth.csrf,
            "Content-Type": "application/json",
          },
          body: JSON.stringify(execBody),
        },
      )
      return { auth, node, nodeWasCached: found.cached, startRes }
    }

    let attempt = await launch()
    if (!attempt.startRes.ok) {
      // Only cases where Proxmox cannot have started the command: a dead ticket, or a VM that moved.
      const expired = attempt.startRes.status === 401 && !options?.auth
      const moved =
        attempt.nodeWasCached && /does not exist/i.test(await attempt.startRes.clone().text().catch(() => ""))
      if (expired) authCache.delete(authKey(creds))
      if (moved) nodeCache.delete(`${creds.host}\n${vmid}`)
      if (expired || moved) attempt = await launch()
    }
    const { auth, node, startRes } = attempt

    if (!startRes.ok) {
      const text = await startRes.text().catch(() => "")
      return {
        ok: false,
        exitCode: null,
        stdout: "",
        stderr: "",
        durationMs: Date.now() - started,
        error: `Proxmox guest-agent exec failed (HTTP ${startRes.status}): ${text.slice(0, 220)}`,
      }
    }

    const startJson = (await startRes.json()) as { data?: { pid?: number } }
    const pid = startJson.data?.pid
    if (!Number.isInteger(pid)) {
      return {
        ok: false,
        exitCode: null,
        stdout: "",
        stderr: "",
        durationMs: Date.now() - started,
        error: "Proxmox guest-agent did not return a process ID.",
      }
    }

    const deadline = started + timeoutMs
    // Most commands finish quickly, so look early and then back off to `pollMs`.
    let wait = Math.min(100, pollMs)
    while (Date.now() < deadline) {
      await sleep(wait)
      wait = Math.min(pollMs, Math.ceil(wait * 1.6))
      const statusRes = await ludusFetch(
        `https://${creds.host}:8006/api2/json/nodes/${encodeURIComponent(node)}/qemu/${vmid}/agent/exec-status?pid=${pid}`,
        {
          headers: {
            Cookie: `PVEAuthCookie=${auth.cookie}`,
            CSRFPreventionToken: auth.csrf,
          },
        },
      )
      if (!statusRes.ok) {
        const text = await statusRes.text().catch(() => "")
        return {
          ok: false,
          exitCode: null,
          stdout: "",
          stderr: "",
          durationMs: Date.now() - started,
          error: `Proxmox guest-agent exec-status failed (HTTP ${statusRes.status}): ${text.slice(0, 220)}`,
        }
      }
      const statusJson = (await statusRes.json()) as {
        data?: {
          exited?: number | boolean
          exitcode?: number
          "out-data"?: string
          "err-data"?: string
        }
      }
      const data = statusJson.data
      if (data && (data.exited === 1 || data.exited === true)) {
        return {
          ok: true,
          exitCode: typeof data.exitcode === "number" ? data.exitcode : null,
          stdout: decodeMaybeBase64(data["out-data"]),
          stderr: decodeMaybeBase64(data["err-data"]),
          durationMs: Date.now() - started,
        }
      }
    }

    return {
      ok: false,
      exitCode: null,
      stdout: "",
      stderr: "",
      durationMs: Date.now() - started,
      error: `Guest-agent command timed out after ${Math.round(timeoutMs / 1000)} s.`,
    }
  } catch (err) {
    return {
      ok: false,
      exitCode: null,
      stdout: "",
      stderr: "",
      durationMs: Date.now() - started,
      error: err instanceof Error ? err.message : String(err),
    }
  }
}

/**
 * Brokered single-VM power operation via Proxmox HTTP API.
 * Used only after `decideExerciseVmAccess(..., action: "power")` allows the caller.
 */
export async function proxmoxVmPowerAction(
  creds: ExerciseProxmoxCredentials,
  vmid: number,
  action: "start" | "stop" | "shutdown" | "reset",
): Promise<{ ok: boolean; upid?: string; error?: string }> {
  try {
    const auth = await proxmoxLogin(creds.host, creds.user, creds.password)
    const node = await proxmoxGetNodeForVmid(creds.host, auth, String(vmid))
    if (!/^[a-zA-Z0-9._-]+$/.test(node)) {
      return { ok: false, error: "Invalid Proxmox node name." }
    }
    const res = await ludusFetch(
      `https://${creds.host}:8006/api2/json/nodes/${encodeURIComponent(node)}/qemu/${vmid}/status/${action}`,
      {
        method: "POST",
        headers: {
          Cookie: `PVEAuthCookie=${auth.cookie}`,
          CSRFPreventionToken: auth.csrf,
        },
      },
    )
    if (!res.ok) {
      const text = await res.text().catch(() => "")
      return { ok: false, error: `Proxmox VM ${action} failed (HTTP ${res.status}): ${text.slice(0, 220)}` }
    }
    const json = (await res.json().catch(() => ({}))) as { data?: string }
    return { ok: true, upid: json.data }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  }
}
