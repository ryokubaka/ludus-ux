import "server-only"

import { resolveExerciseProxmoxCredentials } from "@/lib/exercise/service-auth"
import { proxmoxGuestExec } from "@/lib/proxmox/proxmox-guest-agent"

export interface GuestJsonResult<T = Record<string, unknown>> {
  ok: boolean
  data?: T
  error?: string
  stdout?: string
  stderr?: string
}

/**
 * Run a Python snippet inside a QEMU guest with JSON on stdin and a single JSON
 * object on stdout. Guest scripts print `{ok:false,error}` for handled
 * failures so LUX can surface a useful message instead of a Proxmox timeout.
 */
export async function execGuestPythonJson<T = Record<string, unknown>>(
  vmProxmoxId: number,
  script: string,
  input?: unknown,
  opts?: { timeoutMs?: number; python?: string },
): Promise<GuestJsonResult<T>> {
  try {
    const creds = resolveExerciseProxmoxCredentials()
    const res = await proxmoxGuestExec(creds, vmProxmoxId, [opts?.python ?? "/usr/bin/python3", "-c", script], {
      inputData: input !== undefined ? JSON.stringify(input) : undefined,
      timeoutMs: opts?.timeoutMs ?? 25_000,
    })
    if (!res.ok) {
      return { ok: false, error: res.error || res.stderr || "Guest-agent execution failed." }
    }
    const lines = res.stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
    const last = lines[lines.length - 1] ?? ""
    let parsed: unknown = null
    if (last) {
      try {
        parsed = JSON.parse(last)
      } catch {
        parsed = null
      }
    }
    if (parsed && typeof parsed === "object" && "ok" in parsed) {
      const obj = parsed as { ok?: unknown; error?: unknown }
      if (obj.ok === false) {
        return {
          ok: false,
          error: typeof obj.error === "string" && obj.error.trim() ? obj.error.trim() : "Guest operation failed.",
          stdout: res.stdout,
          stderr: res.stderr,
        }
      }
      return { ok: true, data: parsed as T, stdout: res.stdout, stderr: res.stderr }
    }
    if (res.exitCode !== 0) {
      const detail = (res.stderr || res.stdout || "").trim().slice(-400)
      return {
        ok: false,
        error: detail || `Guest command exited with status ${res.exitCode ?? "unknown"}.`,
        stdout: res.stdout,
        stderr: res.stderr,
      }
    }
    if (!parsed || typeof parsed !== "object") {
      return {
        ok: false,
        error: `Unreadable guest response: ${(res.stdout || res.stderr || "").trim().slice(0, 200)}`,
        stdout: res.stdout,
        stderr: res.stderr,
      }
    }
    return { ok: true, data: parsed as T, stdout: res.stdout, stderr: res.stderr }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  }
}
