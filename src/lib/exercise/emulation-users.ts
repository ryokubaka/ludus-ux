/**
 * Which domain account a workstation signs in as. The accounts come from the range's own
 * Active Directory: the OU that `ryokubaka.ludus_ad_badblood` fills with users for emulation.
 */
import "server-only"

import yaml from "js-yaml"
import { resolveExerciseLudusApiKey, resolveExerciseProxmoxCredentials } from "@/lib/exercise/service-auth"
import { listExerciseVms } from "@/lib/exercise/store"
import type { ExerciseSlot, ExerciseVm } from "@/lib/exercise/types"
import { ludusRequest } from "@/lib/ludus/ludus-client"
import { proxmoxGuestExec } from "@/lib/proxmox/proxmox-guest-agent"

export interface EmulationUser {
  username: string
  name: string
  title: string | null
  department: string | null
}

export interface EmulationDirectory {
  /** NetBIOS domain name, such as MEOW. */
  domain: string | null
  users: EmulationUser[]
  error: string | null
}

const DEFAULT_USER_OU = "EmulatedUsers"
const SAFE_USERNAME = /^[A-Za-z0-9._-]{1,64}$/
const SAFE_OU = /^[A-Za-z0-9 ._-]{1,64}$/

/** The `ludus_badblood_npc_*` role vars of the range, when it sets them. */
export function parseNpcSettings(rangeConfigYaml: string): { ou: string; password: string | null } {
  let ou = DEFAULT_USER_OU
  let password: string | null = null
  try {
    const parsed = yaml.load(rangeConfigYaml, { schema: yaml.JSON_SCHEMA }) as { ludus?: unknown } | null
    for (const vm of Array.isArray(parsed?.ludus) ? parsed.ludus : []) {
      const vars = (vm as { role_vars?: Record<string, unknown> } | null)?.role_vars
      if (typeof vars?.ludus_badblood_npc_ou === "string" && SAFE_OU.test(vars.ludus_badblood_npc_ou)) {
        ou = vars.ludus_badblood_npc_ou
      }
      if (typeof vars?.ludus_badblood_npc_password === "string" && vars.ludus_badblood_npc_password) {
        password = vars.ludus_badblood_npc_password
      }
    }
  } catch {
    // An unreadable config leaves the role's defaults.
  }
  return { ou, password }
}

async function readNpcSettings(rangeId: string): Promise<{ ou: string; password: string | null }> {
  const apiKey = resolveExerciseLudusApiKey()
  if (!apiKey) return parseNpcSettings("")
  const res = await ludusRequest<{ result?: string } | string>(
    `/range/config?rangeID=${encodeURIComponent(rangeId)}`,
    { apiKey, timeout: 20_000 },
  )
  const text = typeof res.data === "string" ? res.data : (res.data?.result ?? "")
  return parseNpcSettings(text)
}

/**
 * Run PowerShell in a Windows guest with JSON on stdin and one JSON object on stdout.
 * Passwords go over stdin: a command line would end up in the blue team's process logs.
 */
async function runPowerShellJson(
  vm: ExerciseVm,
  script: string,
  input: unknown,
  timeoutMs = 30_000,
): Promise<Record<string, unknown>> {
  const full = [
    "$ErrorActionPreference = 'Stop'",
    "$ProgressPreference = 'SilentlyContinue'",
    // Uncaught, PowerShell writes errors as CLIXML, which nobody can read.
    "trap { [Console]::Error.Write($_.Exception.GetBaseException().Message); exit 1 }",
    "$cfg = [Console]::In.ReadToEnd() | ConvertFrom-Json",
    script,
  ].join("\n")
  const res = await proxmoxGuestExec(
    resolveExerciseProxmoxCredentials(),
    vm.proxmoxId,
    ["powershell.exe", "-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(full, "utf16le").toString("base64")],
    { inputData: JSON.stringify(input ?? {}), timeoutMs },
  )
  if (!res.ok || res.exitCode !== 0) {
    throw new Error(res.error || res.stderr.trim().slice(-300) || `The guest agent on ${vm.name} did not answer.`)
  }
  return JSON.parse(res.stdout.trim() || "{}") as Record<string, unknown>
}

const LIST_USERS_SCRIPT = `
Import-Module ActiveDirectory
$domain = Get-ADDomain
$ou = Get-ADOrganizationalUnit -LDAPFilter "(ou=$($cfg.ou))" | Select-Object -First 1
$users = @()
if ($ou) {
  $users = @(Get-ADUser -Filter 'Enabled -eq $true' -SearchBase $ou.DistinguishedName -Properties DisplayName, Title, Department |
    Sort-Object SamAccountName |
    ForEach-Object { [ordered]@{ username = $_.SamAccountName; name = $_.DisplayName; title = $_.Title; department = $_.Department } })
}
[ordered]@{ domain = $domain.NetBIOSName; ouFound = [bool]$ou; users = $users } | ConvertTo-Json -Depth 4 -Compress
`

const FIND_PASSWORD_SCRIPT = `
Add-Type -AssemblyName System.DirectoryServices.AccountManagement
$context = New-Object System.DirectoryServices.AccountManagement.PrincipalContext('Domain')
$found = -1
$index = 0
foreach ($password in @($cfg.passwords)) {
  # The default options fail on a domain controller that requires LDAP signing.
  if ($context.ValidateCredentials($cfg.username, $password, 'Negotiate, Signing, Sealing')) { $found = $index; break }
  $index++
}
[ordered]@{ found = $found } | ConvertTo-Json -Compress
`

const READ_AUTOLOGON_SCRIPT = `
$winlogon = Get-ItemProperty 'HKLM:\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\Winlogon'
[ordered]@{ password = $winlogon.DefaultPassword } | ConvertTo-Json -Compress
`

const SWITCH_USER_SCRIPT = `
$account = "$($cfg.domain)\\$($cfg.username)"
$winlogon = 'HKLM:\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\Winlogon'
Set-ItemProperty -Path $winlogon -Name 'AutoAdminLogon' -Value '1' -Type String
Set-ItemProperty -Path $winlogon -Name 'DefaultDomainName' -Value $cfg.domain -Type String
Set-ItemProperty -Path $winlogon -Name 'DefaultUserName' -Value $cfg.username -Type String
Set-ItemProperty -Path $winlogon -Name 'DefaultPassword' -Value $cfg.password -Type String
Remove-ItemProperty -Path $winlogon -Name 'AutoLogonCount' -ErrorAction SilentlyContinue
if (Get-ScheduledTask -TaskName 'LUX-GHOSTS-Emulation' -ErrorAction SilentlyContinue) {
  $principal = New-ScheduledTaskPrincipal -UserId $account -LogonType Interactive -RunLevel Limited
  Set-ScheduledTask -TaskName 'LUX-GHOSTS-Emulation' -Principal $principal | Out-Null
}
$metaPath = 'C:\\opt\\ghosts\\lux-profile.json'
if (Test-Path $metaPath) {
  $meta = Get-Content $metaPath -Raw | ConvertFrom-Json
  $meta | Add-Member -NotePropertyName domainUser -NotePropertyValue $account -Force
  [IO.File]::WriteAllText($metaPath, ($meta | ConvertTo-Json -Compress))
}
shutdown.exe /r /t 5 /c "LUX is signing this workstation in as $account" | Out-Null
[ordered]@{ account = $account } | ConvertTo-Json -Compress
`

function findDomainController(vms: ExerciseVm[]): ExerciseVm | null {
  return vms.find((vm) => vm.cell === "blue" && vm.roleTag === "dc" && vm.os === "windows") ?? null
}

const text = (value: unknown): string | null => (typeof value === "string" && value.trim() ? value.trim() : null)

export async function listSlotEmulationUsers(slot: ExerciseSlot, ou?: string): Promise<EmulationDirectory> {
  const dc = findDomainController(listExerciseVms(slot.exerciseId, slot.id))
  if (!dc) return { domain: null, users: [], error: "This range has no domain controller to list users from." }
  try {
    const userOu = ou ?? (await readNpcSettings(slot.rangeId)).ou
    const out = await runPowerShellJson(dc, LIST_USERS_SCRIPT, { ou: userOu })
    const users = (Array.isArray(out.users) ? out.users : []).flatMap((raw) => {
      const user = raw as Record<string, unknown>
      const username = text(user.username)
      if (!username || !SAFE_USERNAME.test(username)) return []
      return [{ username, name: text(user.name) ?? username, title: text(user.title), department: text(user.department) }]
    })
    return {
      domain: text(out.domain),
      users,
      error: users.length === 0 ? `${dc.name} has no enabled accounts in the ${userOu} OU.` : null,
    }
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err)
    return { domain: null, users: [], error: `Could not list users on ${dc.name}: ${reason}` }
  }
}

/** Sign a workstation in as another account from the directory. It restarts to do so. */
export async function setWorkstationUser(
  slot: ExerciseSlot,
  input: { vmProxmoxId: number; username: string },
): Promise<{ ok: true; account: string } | { ok: false; error: string }> {
  const vms = listExerciseVms(slot.exerciseId, slot.id)
  const workstation = vms.find((vm) => vm.proxmoxId === input.vmProxmoxId && vm.cell === "blue" && vm.os === "windows")
  if (!workstation) return { ok: false, error: "Windows workstation not found in this slot." }
  const dc = findDomainController(vms)
  if (!dc) return { ok: false, error: "This range has no domain controller." }

  const settings = await readNpcSettings(slot.rangeId)
  const directory = await listSlotEmulationUsers(slot, settings.ou)
  const user = directory.users.find((u) => u.username.toLowerCase() === input.username.trim().toLowerCase())
  if (!user || !directory.domain) {
    return { ok: false, error: directory.error ?? `${input.username} is not one of this range's emulated users.` }
  }
  try {
    // The range config's password first, then the one the workstation signs in with now.
    const current = text((await runPowerShellJson(workstation, READ_AUTOLOGON_SCRIPT, {})).password)
    const candidates = [...new Set([settings.password, current].filter((p): p is string => Boolean(p)))]
    const check = await runPowerShellJson(dc, FIND_PASSWORD_SCRIPT, { username: user.username, passwords: candidates })
    const password = candidates[typeof check.found === "number" ? check.found : -1]
    if (!password) {
      return {
        ok: false,
        error: `LUX does not know ${user.username}'s password. Set ludus_badblood_npc_password in the range config to it.`,
      }
    }
    await runPowerShellJson(workstation, SWITCH_USER_SCRIPT, {
      domain: directory.domain,
      username: user.username,
      password,
    })
    return { ok: true, account: `${directory.domain}\\${user.username}` }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  }
}
