import type { ExerciseCheckRunStatus, ExerciseCheckSpec } from "@/lib/exercise/types"

const SAFE_USER_RE = /^[A-Za-z0-9._-]{1,64}$/
const SAFE_SERVICE_RE = /^[A-Za-z0-9._@ -]{1,128}$/
const SAFE_TASK_RE = /^[A-Za-z0-9._\\ / -]{1,160}$/
const SAFE_WIN_FAST_PATH_RE = /^[A-Za-z]:\\[A-Za-z0-9._\\-]{1,240}$/
const SAFE_HOST_RE = /^[A-Za-z0-9.:_-]{1,128}$/

const PS_QUIET_PREFIX = "$ProgressPreference = 'SilentlyContinue'; "

function buildPowerShellArgv(script: string): string[] {
  return [
    "powershell.exe",
    "-NoProfile",
    "-NonInteractive",
    "-InputFormat",
    "None",
    "-OutputFormat",
    "Text",
    "-EncodedCommand",
    Buffer.from(PS_QUIET_PREFIX + script, "utf16le").toString("base64"),
  ]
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

/** Exit 0 while a published certificate template lets ordinary users request a login certificate for any name. */
const ADCS_ESC1_CHECK = `$ErrorActionPreference = 'Stop'
try {
  $cfg = ([ADSI]'LDAP://RootDSE').configurationNamingContext
  $pks = "CN=Public Key Services,CN=Services,$cfg"
  $cas = @(([ADSI]"LDAP://CN=Enrollment Services,$pks").Children)
  if ($cas.Count -eq 0) { Write-Output 'ERROR:no enterprise CA'; exit 2 }
  $authEku = '1.3.6.1.5.5.7.3.2', '1.3.6.1.4.1.311.20.2.2', '1.3.6.1.5.2.3.4', '2.5.29.37.0'
  $enroll = [guid]'0e10c968-78fb-11d2-90d4-00c04f79dc55'
  foreach ($name in @($cas | ForEach-Object { $_.Properties['certificateTemplates'] })) {
    $t = [ADSI]"LDAP://CN=$name,CN=Certificate Templates,$pks"
    if (-not ([int]$t.Properties['msPKI-Certificate-Name-Flag'].Value -band 1)) { continue }
    if ([int]$t.Properties['msPKI-Enrollment-Flag'].Value -band 2) { continue }
    if ([int]$t.Properties['msPKI-RA-Signature'].Value -gt 0) { continue }
    $ekus = @($t.Properties['pKIExtendedKeyUsage'])
    if ($ekus.Count -gt 0 -and -not ($ekus | Where-Object { $authEku -contains $_ })) { continue }
    foreach ($r in $t.ObjectSecurity.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])) {
      if ($r.AccessControlType -ne 'Allow') { continue }
      if ($r.IdentityReference.Value -notmatch '^(S-1-1-0|S-1-5-11|S-1-5-21-.+-(513|515))$') { continue }
      $all = $r.ActiveDirectoryRights.HasFlag([DirectoryServices.ActiveDirectoryRights]::GenericAll)
      $ext = $r.ActiveDirectoryRights.HasFlag([DirectoryServices.ActiveDirectoryRights]::ExtendedRight)
      if ($all -or ($ext -and ($r.ObjectType -eq $enroll -or $r.ObjectType -eq [guid]::Empty))) {
        Write-Output "VULNERABLE:$name"; exit 0
      }
    }
  }
  Write-Output 'REMEDIATED'; exit 1
} catch {
  Write-Output "ERROR:$($_.Exception.Message)"; exit 2
}
`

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
      const group = (spec.groupName || "").trim()
      if (group) {
        if (!SAFE_SERVICE_RE.test(group)) throw new Error("Invalid groupName for windows_local_user_exists check.")
        const ps =
          `$u = (& net.exe user ${psSingleQuote(user)} 2>&1 | Out-String); ` +
          `if ($LASTEXITCODE -ne 0 -or $u -notmatch 'Account active\\s+Yes') { Write-Output 'BLOCKED'; exit 1 }; ` +
          `$g = (& net.exe localgroup ${psSingleQuote(group)} 2>$null | Out-String); ` +
          `if ($LASTEXITCODE -ne 0) { $g = (& net.exe group ${psSingleQuote(group)} 2>$null | Out-String); ` +
          `if ($LASTEXITCODE -ne 0) { Write-Output 'ERROR:group not found'; exit 2 } }; ` +
          `$members = @($g -split '\\s+' | ForEach-Object { ($_ -split '\\\\')[-1] }); ` +
          `if ($members -contains ${psSingleQuote(user)}) { Write-Output 'ACTIVE:${user}'; exit 0 } else { Write-Output 'BLOCKED'; exit 1 }`
        return { argv: buildPowerShellArgv(ps), inEffectExitCode }
      }
      return {
        argv: [
          "cmd.exe",
          "/d",
          "/c",
          `net user ${user} 2>nul | findstr /R Account.active.*Yes >nul && (echo ACTIVE:${user}& exit /b 0) || (echo BLOCKED& exit /b 1)`,
        ],
        inEffectExitCode,
      }
    }

    case "windows_service_stopped": {
      const svc = (spec.serviceName || "").trim()
      if (!SAFE_SERVICE_RE.test(svc)) throw new Error("Invalid serviceName for windows_service_stopped check.")
      if (!/\s/.test(svc)) {
        return {
          argv: [
            "cmd.exe",
            "/d",
            "/c",
            `sc query ${svc} >nul 2>nul & if errorlevel 1060 (echo ERROR:service not found& exit /b 2) else (sc query ${svc} 2>nul | findstr /R STATE.*4.*RUNNING >nul && (echo RUNNING& exit /b 1) || (echo IMPAIRED& exit /b 0))`,
          ],
          inEffectExitCode,
        }
      }
      const ps = `$o = (& sc.exe query ${psSingleQuote(svc)} 2>&1 | Out-String); if ($LASTEXITCODE -eq 1060) { Write-Output 'ERROR:service not found'; exit 2 }; if ($LASTEXITCODE -eq 0 -and $o -match 'STATE\\s*:\\s*4\\s+RUNNING') { Write-Output 'RUNNING'; exit 1 } else { Write-Output 'IMPAIRED'; exit 0 }`
      return {
        argv: buildPowerShellArgv(ps),
        inEffectExitCode,
      }
    }

    case "windows_file_exists": {
      const filePath = assertNoControlChars(spec.filePath || "", "filePath")
      if (SAFE_WIN_FAST_PATH_RE.test(filePath)) {
        return {
          argv: [
            "cmd.exe",
            "/d",
            "/c",
            `if exist ${filePath} (echo PRESENT& exit /b 0) else (echo REMOVED& exit /b 1)`,
          ],
          inEffectExitCode,
        }
      }
      const ps = `if (Test-Path -LiteralPath ${psSingleQuote(filePath)}) { Write-Output "PRESENT"; exit 0 } else { Write-Output "REMOVED"; exit 1 }`
      return {
        argv: buildPowerShellArgv(ps),
        inEffectExitCode,
      }
    }

    case "windows_scheduled_task_exists": {
      const task = (spec.taskName || "").trim()
      if (!SAFE_TASK_RE.test(task)) throw new Error("Invalid taskName for windows_scheduled_task_exists check.")
      if (!/\s/.test(task)) {
        return {
          argv: [
            "cmd.exe",
            "/d",
            "/c",
            `schtasks /Query /TN ${task} /FO LIST 2>nul | findstr /B Status: | findstr /V Disabled >nul && (echo ACTIVE:${task}& exit /b 0) || (echo BLOCKED& exit /b 1)`,
          ],
          inEffectExitCode,
        }
      }
      const ps = `$o = (& schtasks.exe /Query /TN ${psSingleQuote(task)} /FO LIST 2>&1 | Out-String); if ($LASTEXITCODE -eq 0 -and $o -notmatch 'Status:\\s*Disabled') { Write-Output ${psSingleQuote(`ACTIVE:${task}`)}; exit 0 } else { Write-Output 'BLOCKED'; exit 1 }`
      return {
        argv: buildPowerShellArgv(ps),
        inEffectExitCode,
      }
    }

    case "linux_user_exists": {
      const user = (spec.username || "").trim()
      if (!SAFE_USER_RE.test(user)) throw new Error("Invalid username for linux_user_exists check.")
      const group = (spec.groupName || "").trim()
      if (group && !SAFE_USER_RE.test(group)) throw new Error("Invalid groupName for linux_user_exists check.")
      // A locked, expired, or no-login account is contained, like a disabled Windows account.
      const sh = [
        `u=${shSingleQuote(user)}`,
        `blocked() { echo "BLOCKED:$1"; exit 1; }`,
        `id -u "$u" >/dev/null 2>&1 || blocked removed`,
        `case "$(getent passwd "$u" | cut -d: -f7)" in */nologin|*/false) blocked nologin;; esac`,
        `s=$(getent shadow "$u" 2>/dev/null)`,
        `case "$(printf '%s' "$s" | cut -d: -f2)" in '!'?*) blocked locked;; esac`,
        `e=$(printf '%s' "$s" | cut -d: -f8)`,
        `if [ -n "$e" ] && [ "$e" -le $(( $(date +%s) / 86400 )) ]; then blocked expired; fi`,
        ...(group
          ? [
              `g=${shSingleQuote(group)}`,
              `getent group "$g" >/dev/null 2>&1 || { echo "ERROR:group not found"; exit 2; }`,
              `id -nG "$u" | tr ' ' '\\n' | grep -qxF "$g" || blocked left-group`,
            ]
          : []),
        `echo "ACTIVE:${user}"; exit 0`,
      ].join("\n")
      return { argv: ["/bin/sh", "-c", sh], inEffectExitCode }
    }

    case "linux_service_stopped": {
      const svc = (spec.serviceName || "").trim()
      if (!SAFE_SERVICE_RE.test(svc)) throw new Error("Invalid serviceName for linux_service_stopped check.")
      const q = shSingleQuote(svc)
      const sh = `if [ "$(systemctl show -p LoadState --value ${q} 2>/dev/null)" = "not-found" ]; then echo "ERROR:service not found"; exit 2; fi; if systemctl is-active --quiet ${q}; then echo "RUNNING"; exit 1; else echo "IMPAIRED"; exit 0; fi`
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

    case "windows_adcs_esc1":
      return { argv: buildPowerShellArgv(ADCS_ESC1_CHECK), inEffectExitCode }

    case "custom_powershell": {
      const cmd = (spec.command || "").trim()
      if (!cmd) throw new Error("custom_powershell check requires a command.")
      return {
        argv: buildPowerShellArgv(cmd),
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

export type GuestCheckResult = { ok: boolean; exitCode: number | null; stdout: string; stderr: string; error?: string }

const BATCH_MARK = "@@LUXCHECK"

/** Whether a built check can share one guest command with others. Custom scripts run alone. */
export function canBatchCheck(spec: ExerciseCheckSpec, argv: string[]): boolean {
  if (spec.kind === "custom_sh" || spec.kind === "custom_powershell") return false
  return spec.os === "windows" ? argv[0] === "cmd.exe" : argv[0] === "/bin/sh" || argv[0] === "/usr/bin/python3"
}

/** The same answer as the `cmd.exe` form, as a PowerShell expression of `code` and `text`. */
function windowsBatchStep(spec: ExerciseCheckSpec): string {
  const answer = (cond: string, yes: string, no: string) =>
    `if (${cond}) { $r = ${yes} } else { $r = ${no} }`
  switch (spec.kind) {
    case "windows_local_user_exists": {
      const user = spec.username!.trim()
      return `$o = (& net.exe user ${psSingleQuote(user)} 2>$null | Out-String); ` +
        answer("$o -match 'Account.active.*Yes'", `'0 ACTIVE:${user}'`, "'1 BLOCKED'")
    }
    case "windows_service_stopped": {
      const svc = psSingleQuote(spec.serviceName!.trim())
      return `$o = (& sc.exe query ${svc} 2>$null | Out-String); if ($LASTEXITCODE -eq 1060) { $r = '2 ERROR:service not found' } else { ` +
        answer("$o -match 'STATE.*4.*RUNNING'", "'1 RUNNING'", "'0 IMPAIRED'") + " }"
    }
    case "windows_file_exists":
      return answer(`Test-Path -LiteralPath ${psSingleQuote(spec.filePath!.trim())}`, "'0 PRESENT'", "'1 REMOVED'")
    default: {
      const task = spec.taskName!.trim()
      return `$o = @(& schtasks.exe /Query /TN ${psSingleQuote(task)} /FO LIST 2>$null | Where-Object { $_ -match '^Status:' -and $_ -notmatch 'Disabled' }); ` +
        answer("$o.Count -gt 0", `'0 ACTIVE:${task}'`, "'1 BLOCKED'")
    }
  }
}

/** Run several checks of one VM in a single guest command. Each prints `@@LUXCHECK <i> <code> <output>`. */
export function buildBatchedCheckCommand(
  os: "windows" | "linux",
  checks: Array<{ spec: ExerciseCheckSpec; argv: string[] }>,
): string[] {
  if (os === "windows") {
    const lines = checks.map((c, i) => `${windowsBatchStep(c.spec)}; Write-Output "${BATCH_MARK} ${i} $r"`)
    return buildPowerShellArgv(`${lines.join("; ")}; exit 0`)
  }
  const lines = checks.map(
    (c, i) =>
      `o=$(${c.argv.map(shSingleQuote).join(" ")} 2>&1); c=$?; printf '${BATCH_MARK} ${i} %s %s\\n' "$c" "$(printf '%s' "$o" | tr '\\n' ' ' | cut -c1-300)"`,
  )
  return ["/bin/sh", "-c", `${lines.join("\n")}\nexit 0`]
}

/** Split a batched answer. Null when it cannot be read, so the caller runs the checks one by one. */
export function parseBatchedCheckOutput(result: GuestCheckResult, count: number): GuestCheckResult[] | null {
  if (!result.ok) return null
  const out: GuestCheckResult[] = []
  for (const line of result.stdout.split(/\r?\n/)) {
    const m = /^@@LUXCHECK (\d+) (-?\d+) ?(.*)$/.exec(line.trim())
    if (!m) continue
    out[Number(m[1])] = { ok: true, exitCode: Number(m[2]), stdout: m[3]!.trim(), stderr: "" }
  }
  for (let i = 0; i < count; i++) if (!out[i]) return null
  return out
}
