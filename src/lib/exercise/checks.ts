import type { ExerciseCheckRunStatus, ExerciseCheckSpec } from "@/lib/exercise/types"

const SAFE_USER_RE = /^[A-Za-z0-9._-]{1,64}$/
const SAFE_SERVICE_RE = /^[A-Za-z0-9._@ -]{1,128}$/
const SAFE_TASK_RE = /^[A-Za-z0-9._\\ / -]{1,160}$/
const SAFE_HOST_RE = /^[A-Za-z0-9.:_-]{1,128}$/

function encodePowerShellCommand(script: string): string {
  return Buffer.from(script, "utf16le").toString("base64")
}

function psSingleQuote(value: string): string {
  return `'${value.replace(/['\u2018\u2019\u201A\u201B]/g, "$&$&")}'`
}

function shSingleQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`
}

function assertNoControlChars(value: string, field: string): string {
  const trimmed = value.trim()
  if (!trimmed || /[\0\r\n]/.test(trimmed) || trimmed.length > 512) {
    throw new Error(`Invalid ${field} in check specification.`)
  }
  return trimmed
}

/**
 * Translate a typed `ExerciseCheckSpec` into an argv command array suitable for
 * Proxmox QEMU Guest Agent `agent/exec`.
 *
 * Convention:
 * - Exit code `inEffectExitCode` (default `0`) => red effect is STILL IN EFFECT.
 * - The opposite code (`1`, or `0` when `inEffectExitCode` is `1`) => BLOCKED / REMEDIATED.
 * - Any other exit code => the check itself failed and proves nothing.
 */
export function buildGuestAgentCheckCommand(spec: ExerciseCheckSpec): {
  argv: string[]
  inEffectExitCode: number
} {
  const inEffectExitCode = spec.inEffectExitCode ?? 0

  switch (spec.kind) {
    case "windows_local_user_exists": {
      const user = (spec.username || "").trim()
      if (!SAFE_USER_RE.test(user)) throw new Error("Invalid username for windows_local_user_exists check.")
      const ps = `$u = Get-LocalUser -Name ${psSingleQuote(user)} -ErrorAction SilentlyContinue; if ($u -and $u.Enabled) { Write-Output "ACTIVE:$($u.Name)"; exit 0 } else { Write-Output "BLOCKED"; exit 1 }`
      return {
        argv: ["powershell.exe", "-NoProfile", "-NonInteractive", "-EncodedCommand", encodePowerShellCommand(ps)],
        inEffectExitCode,
      }
    }

    case "windows_service_stopped": {
      const svc = (spec.serviceName || "").trim()
      if (!SAFE_SERVICE_RE.test(svc)) throw new Error("Invalid serviceName for windows_service_stopped check.")
      const ps = `$s = Get-Service -Name ${psSingleQuote(svc)} -ErrorAction SilentlyContinue; if (-not $s -or $s.Status -ne 'Running') { Write-Output "IMPAIRED:$($s.Status)"; exit 0 } else { Write-Output "RUNNING"; exit 1 }`
      return {
        argv: ["powershell.exe", "-NoProfile", "-NonInteractive", "-EncodedCommand", encodePowerShellCommand(ps)],
        inEffectExitCode,
      }
    }

    case "windows_file_exists": {
      const filePath = assertNoControlChars(spec.filePath || "", "filePath")
      const ps = `if (Test-Path -LiteralPath ${psSingleQuote(filePath)}) { Write-Output "PRESENT"; exit 0 } else { Write-Output "REMOVED"; exit 1 }`
      return {
        argv: ["powershell.exe", "-NoProfile", "-NonInteractive", "-EncodedCommand", encodePowerShellCommand(ps)],
        inEffectExitCode,
      }
    }

    case "windows_scheduled_task_exists": {
      const task = (spec.taskName || "").trim()
      if (!SAFE_TASK_RE.test(task)) throw new Error("Invalid taskName for windows_scheduled_task_exists check.")
      const ps = `$t = Get-ScheduledTask -TaskName ${psSingleQuote(task)} -ErrorAction SilentlyContinue; if ($t -and $t.State -ne 'Disabled') { Write-Output "ACTIVE:$($t.State)"; exit 0 } else { Write-Output "BLOCKED"; exit 1 }`
      return {
        argv: ["powershell.exe", "-NoProfile", "-NonInteractive", "-EncodedCommand", encodePowerShellCommand(ps)],
        inEffectExitCode,
      }
    }

    case "linux_user_exists": {
      const user = (spec.username || "").trim()
      if (!SAFE_USER_RE.test(user)) throw new Error("Invalid username for linux_user_exists check.")
      const sh = `if id -u ${shSingleQuote(user)} >/dev/null 2>&1; then echo "ACTIVE:${user}"; exit 0; else echo "BLOCKED"; exit 1; fi`
      return { argv: ["/bin/sh", "-c", sh], inEffectExitCode }
    }

    case "linux_service_stopped": {
      const svc = (spec.serviceName || "").trim()
      if (!SAFE_SERVICE_RE.test(svc)) throw new Error("Invalid serviceName for linux_service_stopped check.")
      const sh = `if systemctl is-active --quiet ${shSingleQuote(svc)}; then echo "RUNNING"; exit 1; else echo "IMPAIRED"; exit 0; fi`
      return { argv: ["/bin/sh", "-c", sh], inEffectExitCode }
    }

    case "linux_file_exists": {
      const filePath = assertNoControlChars(spec.filePath || "", "filePath")
      const sh = `if [ -e ${shSingleQuote(filePath)} ]; then echo "PRESENT"; exit 0; else echo "REMOVED"; exit 1; fi`
      return { argv: ["/bin/sh", "-c", sh], inEffectExitCode }
    }

    case "modbus_register_changed": {
      const host = (spec.modbusHost || "127.0.0.1").trim()
      if (!SAFE_HOST_RE.test(host)) throw new Error("Invalid modbusHost in check specification.")
      const port = Math.max(1, Math.min(65535, Math.round(spec.modbusPort ?? 502)))
      const reg = Math.max(0, Math.min(65535, Math.round(spec.modbusRegister ?? 2)))
      const expected = Math.round(spec.expectedBaselineValue ?? 50)
      // Lightweight raw Modbus TCP FC03 (Read Holding Registers) probe via Python stdlib (no extra packages needed).
      const py = [
        "import socket, struct, sys",
        "try:",
        `    s = socket.create_connection((${JSON.stringify(host)}, ${port}), timeout=5)`,
        `    s.sendall(struct.pack('>HHHBBHH', 1, 0, 6, 1, 3, ${reg}, 1))`,
        "    resp = s.recv(256)",
        "    s.close()",
        "    if len(resp) < 11 or resp[7] != 3:",
        "        raise ValueError('short or exception Modbus reply')",
        "    val = struct.unpack('>H', resp[9:11])[0]",
        "except Exception as e:",
        "    print(f'ERROR:{e}')",
        "    sys.exit(2)",
        `print(f'REG[${reg}]={val} EXPECTED=${expected}')`,
        `sys.exit(0 if val != ${expected} else 1)`,
      ].join("\n")
      return { argv: ["/usr/bin/python3", "-c", py], inEffectExitCode }
    }

    case "custom_powershell": {
      const cmd = (spec.command || "").trim()
      if (!cmd) throw new Error("custom_powershell check requires a command.")
      return {
        argv: ["powershell.exe", "-NoProfile", "-NonInteractive", "-EncodedCommand", encodePowerShellCommand(cmd)],
        inEffectExitCode,
      }
    }

    case "custom_sh": {
      const cmd = (spec.command || "").trim()
      if (!cmd) throw new Error("custom_sh check requires a command.")
      return { argv: ["/bin/sh", "-c", cmd], inEffectExitCode }
    }
  }
}

export function interpretGuestCheckResult(
  result: { ok: boolean; exitCode: number | null; stdout: string; stderr: string; error?: string },
  inEffectExitCode = 0,
): { status: ExerciseCheckRunStatus; snippet: string } {
  if (!result.ok || result.exitCode === null) {
    return {
      status: "error",
      snippet: (result.error || result.stderr || "Guest agent check failed").trim().slice(0, 500),
    }
  }
  const output = [result.stdout.trim(), result.stderr.trim()].filter(Boolean).join(" | ").slice(0, 500)
  if (result.exitCode === inEffectExitCode) {
    return { status: "in_effect", snippet: output || `exit ${result.exitCode} (in effect)` }
  }
  const blockedExitCode = inEffectExitCode === 1 ? 0 : 1
  if (result.exitCode === blockedExitCode) {
    return { status: "blocked", snippet: output || `exit ${result.exitCode} (blocked)` }
  }
  return { status: "error", snippet: output || `exit ${result.exitCode} (check failed)` }
}
