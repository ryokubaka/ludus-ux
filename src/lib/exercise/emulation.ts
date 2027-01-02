import "server-only"

import { listSlotEmulationUsers, type EmulationDirectory } from "@/lib/exercise/emulation-users"
import { resolveExerciseProxmoxCredentials } from "@/lib/exercise/service-auth"
import { listExerciseVms } from "@/lib/exercise/store"
import type { ExerciseSlot, ExerciseVm } from "@/lib/exercise/types"
import { proxmoxGuestExec } from "@/lib/proxmox/proxmox-guest-agent"

export const EMULATION_PROFILES = [
  "office_worker",
  "executive",
  "it_admin",
  "heavy_browser",
  "quiet",
] as const
export type EmulationProfileId = (typeof EMULATION_PROFILES)[number]

export function isEmulationProfileId(v: unknown): v is EmulationProfileId {
  return typeof v === "string" && (EMULATION_PROFILES as readonly string[]).includes(v)
}

export interface FakeInternetStatus {
  vmProxmoxId: number
  vmName: string
  ip: string | null
  reachable: boolean
  serviceActive: boolean
  siteCount: number | null
  customSiteCount: number | null
  caReady: boolean
  error?: string
}

export interface EmulationWorkstationStatus {
  vmProxmoxId: number
  vmName: string
  ip: string | null
  os: "windows" | "linux" | "unknown"
  reachable: boolean
  ghostsInstalled: boolean
  ghostsRunning: boolean
  activeUser: string | null
  /** The account Windows signs in with by itself, and its password. White cell and admins only. */
  autologon: { domain: string; username: string; password: string } | null
  profile: EmulationProfileId | null
  browseEnabled: boolean
  officeEnabled: boolean
  intervalMinutes: number | null
  error?: string
}

export interface SlotEmulationStatus {
  slotId: string
  slotName: string
  rangeId: string
  testingEnabled: boolean
  fakeInternet: FakeInternetStatus | null
  workstations: EmulationWorkstationStatus[]
  /** Accounts a workstation can be signed in as. Null when nobody asked for them. */
  directory: EmulationDirectory | null
  checkedAt: number
}

const DOMAIN_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/i

/** Curated Fake Internet URLs used when LUX pushes updated GHOSTS timelines. */
const PROFILE_URLS: Record<EmulationProfileId, string[]> = {
  office_worker: [
    "https://google.com/",
    "https://bbc.com/",
    "https://wikipedia.org/",
    "https://ironwater-municipal.gov/",
    "https://epa-water-alerts.gov/",
    "https://reuters.com/",
    "https://weather.com/",
    "https://office.com/",
    "https://linkedin.com/",
    "https://amazon.com/",
    "https://nytimes.com/",
    "https://regional-weather.org/",
  ],
  executive: [
    "https://wsj.com/",
    "https://bloomberg.com/",
    "https://reuters.com/",
    "https://ft.com/",
    "https://ironwater-municipal.gov/",
    "https://epa-water-alerts.gov/",
    "https://linkedin.com/",
    "https://forbes.com/",
    "https://cnbc.com/",
    "https://economist.com/",
  ],
  it_admin: [
    "https://github.com/",
    "https://stackoverflow.com/",
    "https://learn.microsoft.com/",
    "https://cve-feed.org/",
    "https://scada-vendor-updates.com/",
    "https://debian.org/",
    "https://ubuntu.com/",
    "https://aws.amazon.com/",
    "https://cloudflare.com/",
    "https://cisa.gov/",
    "https://nist.gov/",
    "https://reddit.com/",
  ],
  heavy_browser: [
    "https://google.com/",
    "https://youtube.com/",
    "https://reddit.com/",
    "https://cnn.com/",
    "https://bbc.com/",
    "https://espn.com/",
    "https://amazon.com/",
    "https://ebay.com/",
    "https://wikipedia.org/",
    "https://netflix.com/",
    "https://twitch.tv/",
    "https://yahoo.com/",
    "https://nytimes.com/",
    "https://theguardian.com/",
    "https://stackoverflow.com/",
    "https://github.com/",
  ],
  quiet: [
    "https://ironwater-municipal.gov/",
    "https://regional-weather.org/",
    "https://wikipedia.org/",
  ],
}

function isRedirectorVm(vm: ExerciseVm): boolean {
  return (
    vm.roleTag === "redirector" ||
    /(^|[-_])(cdn|redirector)\d*(?=$|[-_])/i.test(vm.name) ||
    /\bcdn-edge\b/i.test(vm.name)
  )
}

export function findFakeInternetVm(vms: ExerciseVm[]): ExerciseVm | null {
  return (
    vms.find((v) => v.roleTag === "inet" && !isRedirectorVm(v)) ??
    vms.find((v) => v.zone === "inet" && v.cell !== "red" && !isRedirectorVm(v) && !/ghosts/i.test(v.name)) ??
    vms.find((v) => /-(inet|hollownet|fakeinet)\b/i.test(v.name)) ??
    null
  )
}

export function findEmulationWorkstations(vms: ExerciseVm[]): ExerciseVm[] {
  return vms.filter(
    (v) =>
      v.cell === "blue" &&
      (v.roleTag === "workstation" ||
        (v.zone === "it" && v.os === "windows" && v.roleTag !== "dc" && v.roleTag !== "analyst")),
  )
}

export function buildGhostsTimelineJson(opts: {
  os: "windows" | "linux" | "unknown"
  profile: EmulationProfileId
  browseEnabled: boolean
  officeEnabled: boolean
  intervalMinutes: number
}): string {
  const delayMs = Math.max(1, Math.min(60, Math.round(opts.intervalMinutes))) * 60_000
  const urls = PROFILE_URLS[opts.profile] ?? PROFILE_URLS.office_worker
  const handlers: Record<string, unknown>[] = []

  if (opts.browseEnabled) {
    if (opts.os === "windows") {
      // GHOSTS 9.9.2's BrowserChrome handler relies on Selenium Manager fetching
      // chromedriver over the public Internet, which fails when Testing Mode
      // isolates the range. Invoke-BrowseActivity.ps1 launches real Chrome
      // directly against Hollownet Fake Internet URLs 100% offline.
      handlers.push({
        HandlerType: "Command",
        Initial: "",
        UtcTimeOn: "00:00:00",
        UtcTimeOff: "24:00:00",
        Loop: true,
        TimeLineEvents: [
          {
            Command: "random",
            CommandArgs: [
              `powershell.exe -NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File C:\\opt\\ghosts\\Invoke-BrowseActivity.ps1 -Profile ${opts.profile}`,
            ],
            DelayAfter: delayMs,
            DelayBefore: 5_000,
          },
        ],
      })
    } else {
      handlers.push({
        HandlerType: "BrowserFirefox",
        Initial: urls[0] ?? "https://ironwater-municipal.gov/",
        UtcTimeOn: "00:00:00",
        UtcTimeOff: "24:00:00",
        HandlerArgs: {
          "is-headless": true,
          "stickiness": 60,
          "stickiness-depth-min": 1,
          "stickiness-depth-max": 3,
        },
        Loop: true,
        TimeLineEvents: [
          {
            Command: "random",
            CommandArgs: urls,
            DelayAfter: delayMs,
            DelayBefore: 5_000,
          },
        ],
      })
    }
  }

  if (opts.officeEnabled && opts.os === "windows") {
    handlers.push({
      HandlerType: "Command",
      Initial: "",
      UtcTimeOn: "00:00:00",
      UtcTimeOff: "24:00:00",
      Loop: true,
      TimeLineEvents: [
        {
          Command: "random",
          CommandArgs: [
            `powershell.exe -NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File C:\\opt\\ghosts\\Invoke-OfficeActivity.ps1 -Profile ${opts.profile}`,
          ],
          DelayAfter: Math.max(delayMs, 180_000),
          DelayBefore: 15_000,
        },
      ],
    })
  }

  if (opts.os === "windows") {
    const cmds =
      opts.profile === "it_admin"
        ? ["whoami /all", "ipconfig /all", "nltest /dclist:", "net view", "systeminfo"]
        : ["whoami", "ipconfig", "dir %USERPROFILE%\\Documents"]
    handlers.push({
      HandlerType: "Command",
      Initial: "",
      UtcTimeOn: "00:00:00",
      UtcTimeOff: "24:00:00",
      Loop: true,
      TimeLineEvents: [
        {
          Command: "random",
          CommandArgs: cmds,
          DelayAfter: Math.max(delayMs * 2, 300_000),
          DelayBefore: 30_000,
        },
      ],
    })
  }

  // Omit Id: GHOSTS 9.9.2 deserializes Timeline.Id as System.Guid and rejects
  // non-GUID strings.
  return JSON.stringify(
    {
      Status: "Run",
      TimeLineHandlers: handlers,
    },
    null,
    2,
  )
}

export async function inspectFakeInternetVm(vm: ExerciseVm): Promise<FakeInternetStatus> {
  const base: FakeInternetStatus = {
    vmProxmoxId: vm.proxmoxId,
    vmName: vm.name,
    ip: vm.ip,
    reachable: false,
    serviceActive: false,
    siteCount: null,
    customSiteCount: null,
    caReady: false,
  }
  try {
    const creds = resolveExerciseProxmoxCredentials()
    const py = [
      "import json, pathlib, subprocess",
      "out = {'serviceActive': False, 'siteCount': None, 'customSiteCount': 0, 'caReady': False}",
      "r = subprocess.run(['systemctl', 'is-active', 'hollownet'], capture_output=True, text=True)",
      "out['serviceActive'] = (r.returncode == 0 and r.stdout.strip() == 'active')",
      "out['caReady'] = pathlib.Path('/var/lib/hollownet/state/pki/root/root.crt').exists()",
      "custom_dir = pathlib.Path('/var/lib/hollownet/custom')",
      "if custom_dir.exists():",
      "  out['customSiteCount'] = sum(1 for p in custom_dir.iterdir() if p.is_dir())",
      "for cand in list(pathlib.Path('/opt/hollownet').glob('**/hollownet/data/sites.json')):",
      "  try:",
      "    data = json.loads(cand.read_text('utf-8'))",
      "    sites = data.get('sites') if isinstance(data, dict) else data",
      "    if isinstance(sites, list):",
      "      out['siteCount'] = len(sites)",
      "      break",
      "  except Exception: pass",
      "print(json.dumps(out))",
    ].join("\n")
    const res = await proxmoxGuestExec(creds, vm.proxmoxId, ["/usr/bin/python3", "-c", py], {
      timeoutMs: 15_000,
    })
    if (!res.ok) {
      return { ...base, error: res.error || res.stderr || "Guest agent unreachable" }
    }
    const parsed = JSON.parse(res.stdout.trim() || "{}") as Partial<FakeInternetStatus>
    return {
      ...base,
      reachable: true,
      serviceActive: parsed.serviceActive === true,
      siteCount: typeof parsed.siteCount === "number" ? parsed.siteCount : null,
      customSiteCount: typeof parsed.customSiteCount === "number" ? parsed.customSiteCount : 0,
      caReady: parsed.caReady === true,
    }
  } catch (err) {
    return { ...base, error: err instanceof Error ? err.message : String(err) }
  }
}

function parseAutologon(raw: unknown): EmulationWorkstationStatus["autologon"] {
  const value = raw as { domain?: unknown; username?: unknown; password?: unknown } | null | undefined
  if (!value || typeof value.username !== "string" || !value.username) return null
  return {
    domain: typeof value.domain === "string" ? value.domain : "",
    username: value.username,
    password: typeof value.password === "string" ? value.password : "",
  }
}

export async function inspectWorkstationEmulation(vm: ExerciseVm): Promise<EmulationWorkstationStatus> {
  const base: EmulationWorkstationStatus = {
    vmProxmoxId: vm.proxmoxId,
    vmName: vm.name,
    ip: vm.ip,
    os: vm.os,
    reachable: false,
    ghostsInstalled: false,
    ghostsRunning: false,
    activeUser: null,
    autologon: null,
    profile: null,
    browseEnabled: true,
    officeEnabled: vm.os === "windows",
    intervalMinutes: 5,
  }
  try {
    const creds = resolveExerciseProxmoxCredentials()
    if (vm.os === "windows") {
      const ps = [
        "$out = [ordered]@{ ghostsInstalled=$false; ghostsRunning=$false; activeUser=$null; autologon=$null; profile=$null; browseEnabled=$true; officeEnabled=$true; intervalMinutes=5 }",
        "try { $al = Get-ItemProperty 'HKLM:\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\Winlogon'; if ($al.AutoAdminLogon -eq '1' -and $al.DefaultUserName) { $out.autologon = [ordered]@{ domain = [string]$al.DefaultDomainName; username = [string]$al.DefaultUserName; password = [string]$al.DefaultPassword } } } catch {}",
        "$out.ghostsInstalled = (Test-Path 'C:\\opt\\ghosts\\ghosts.exe') -or (Test-Path 'C:\\ludus\\ghosts-client\\ghosts.exe')",
        "$proc = Get-Process -Name 'ghosts' -ErrorAction SilentlyContinue | Select-Object -First 1",
        "$out.ghostsRunning = $null -ne $proc",
        "try { $cs = Get-CimInstance Win32_ComputerSystem -ErrorAction SilentlyContinue; if ($cs -and $cs.UserName) { $out.activeUser = $cs.UserName } } catch {}",
        "if (-not $out.activeUser) { try { $w = Get-ItemProperty 'HKLM:\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\Winlogon' -ErrorAction SilentlyContinue; if ($w.DefaultUserName) { $dom = if ($w.DefaultDomainName) { $w.DefaultDomainName + '\\' } else { '' }; $out.activeUser = $dom + $w.DefaultUserName } } catch {} }",
        "if (Test-Path 'C:\\opt\\ghosts\\lux-profile.json') { try { $p = Get-Content 'C:\\opt\\ghosts\\lux-profile.json' -Raw | ConvertFrom-Json; if ($p.profile) { $out.profile = $p.profile }; if ($null -ne $p.browseEnabled) { $out.browseEnabled = [bool]$p.browseEnabled }; if ($null -ne $p.officeEnabled) { $out.officeEnabled = [bool]$p.officeEnabled }; if ($p.intervalMinutes) { $out.intervalMinutes = [int]$p.intervalMinutes }; if (-not $out.activeUser -and $p.domainUser) { $out.activeUser = $p.domainUser } } catch {} }",
        "$out | ConvertTo-Json -Compress",
      ].join("; ")
      const encoded = Buffer.from(ps, "utf16le").toString("base64")
      const res = await proxmoxGuestExec(
        creds,
        vm.proxmoxId,
        ["powershell.exe", "-NoProfile", "-NonInteractive", "-EncodedCommand", encoded],
        { timeoutMs: 25_000 },
      )
      if (!res.ok) {
        return { ...base, error: res.error || res.stderr || "Guest agent unreachable" }
      }
      const parsed = JSON.parse(res.stdout.trim() || "{}") as Record<string, unknown>
      return {
        ...base,
        reachable: true,
        ghostsInstalled: parsed.ghostsInstalled === true,
        ghostsRunning: parsed.ghostsRunning === true,
        activeUser: typeof parsed.activeUser === "string" && parsed.activeUser.trim() ? parsed.activeUser.trim() : null,
        autologon: parseAutologon(parsed.autologon),
        profile: isEmulationProfileId(parsed.profile) ? parsed.profile : null,
        browseEnabled: parsed.browseEnabled !== false,
        officeEnabled: parsed.officeEnabled !== false,
        intervalMinutes: typeof parsed.intervalMinutes === "number" ? parsed.intervalMinutes : 5,
      }
    }

    const py = [
      "import json, pathlib, subprocess",
      "out = {'ghostsInstalled': pathlib.Path('/opt/ghosts').exists(), 'ghostsRunning': False, 'activeUser': None, 'profile': None, 'browseEnabled': True, 'officeEnabled': False, 'intervalMinutes': 5}",
      "r = subprocess.run(['systemctl', 'is-active', 'ghosts-client'], capture_output=True, text=True)",
      "out['ghostsRunning'] = (r.returncode == 0 and r.stdout.strip() == 'active')",
      "pf = pathlib.Path('/opt/ghosts/lux-profile.json')",
      "if pf.exists():",
      "  try:",
      "    p = json.loads(pf.read_text('utf-8'))",
      "    out.update({k: p[k] for k in ('profile', 'browseEnabled', 'officeEnabled', 'intervalMinutes') if k in p})",
      "    if p.get('domainUser'): out['activeUser'] = p['domainUser']",
      "  except Exception: pass",
      "print(json.dumps(out))",
    ].join("\n")
    const res = await proxmoxGuestExec(creds, vm.proxmoxId, ["/usr/bin/python3", "-c", py], {
      timeoutMs: 15_000,
    })
    if (!res.ok) {
      return { ...base, error: res.error || res.stderr || "Guest agent unreachable" }
    }
    const parsed = JSON.parse(res.stdout.trim() || "{}") as Record<string, unknown>
    return {
      ...base,
      reachable: true,
      ghostsInstalled: parsed.ghostsInstalled === true,
      ghostsRunning: parsed.ghostsRunning === true,
      activeUser: typeof parsed.activeUser === "string" ? parsed.activeUser : null,
      profile: isEmulationProfileId(parsed.profile) ? parsed.profile : null,
      browseEnabled: parsed.browseEnabled !== false,
      officeEnabled: parsed.officeEnabled === true,
      intervalMinutes: typeof parsed.intervalMinutes === "number" ? parsed.intervalMinutes : 5,
    }
  } catch (err) {
    return { ...base, error: err instanceof Error ? err.message : String(err) }
  }
}

export async function inspectSlotEmulation(
  slot: ExerciseSlot,
  options: { withDirectory?: boolean } = {},
): Promise<SlotEmulationStatus> {
  const vms = listExerciseVms(slot.exerciseId, slot.id)
  const inetVm = findFakeInternetVm(vms)
  const workstations = findEmulationWorkstations(vms)

  const [fakeInternet, wsStatuses, directory] = await Promise.all([
    inetVm ? inspectFakeInternetVm(inetVm) : Promise.resolve(null),
    Promise.all(workstations.map((vm) => inspectWorkstationEmulation(vm))),
    options.withDirectory && workstations.length > 0 ? listSlotEmulationUsers(slot) : Promise.resolve(null),
  ])

  return {
    slotId: slot.id,
    slotName: slot.name,
    rangeId: slot.rangeId,
    testingEnabled: slot.testingEnabled,
    fakeInternet,
    workstations: wsStatuses,
    directory,
    checkedAt: Date.now(),
  }
}

export async function restartSlotFakeInternet(slot: ExerciseSlot): Promise<{ ok: boolean; error?: string }> {
  const inetVm = findFakeInternetVm(listExerciseVms(slot.exerciseId, slot.id))
  if (!inetVm) return { ok: false, error: "No Fake Internet (Hollownet) VM is mapped in this slot." }
  const creds = resolveExerciseProxmoxCredentials()
  const res = await proxmoxGuestExec(creds, inetVm.proxmoxId, ["/usr/bin/systemctl", "restart", "hollownet"], {
    timeoutMs: 25_000,
  })
  if (!res.ok || res.exitCode !== 0) {
    return { ok: false, error: res.error || res.stderr || "Could not restart Hollownet service." }
  }
  return { ok: true }
}

function escapeHtmlText(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;")
}

export async function publishFakeInternetCustomSite(
  slot: ExerciseSlot,
  input: { domain: string; title: string; headline: string; body: string },
): Promise<{ ok: boolean; domain?: string; error?: string }> {
  const domain = input.domain.trim().toLowerCase().replace(/^https?:\/\//, "").replace(/\/.*$/, "")
  if (!DOMAIN_RE.test(domain)) {
    return { ok: false, error: "Enter a valid domain name (for example, water-news.org)." }
  }
  const inetVm = findFakeInternetVm(listExerciseVms(slot.exerciseId, slot.id))
  if (!inetVm) return { ok: false, error: "No Fake Internet (Hollownet) VM is mapped in this slot." }

  const title = (input.title || domain).trim().slice(0, 140)
  const headline = (input.headline || title).trim().slice(0, 220)
  const body = (input.body || "").trim().slice(0, 8000)
  const paragraphs = body
    .split(/\n{2,}/)
    .map((p) => p.trim())
    .filter(Boolean)
    .map((p) => `<p>${escapeHtmlText(p).replaceAll("\n", "<br/>")}</p>`)
    .join("\n")

  const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>${escapeHtmlText(title)}</title>
  <style>
    body { font-family: system-ui, -apple-system, sans-serif; max-width: 820px; margin: 40px auto; padding: 0 20px; color: #111827; line-height: 1.6; background: #f9fafb; }
    header { border-bottom: 2px solid #1e3a8a; padding-bottom: 12px; margin-bottom: 24px; }
    .domain { font-size: 12px; text-transform: uppercase; letter-spacing: 0.08em; color: #4b5563; }
    h1 { margin: 6px 0 0; font-size: 28px; color: #0f172a; }
    article { background: #ffffff; border: 1px solid #e5e7eb; border-radius: 8px; padding: 24px; }
    footer { margin-top: 24px; font-size: 12px; color: #6b7280; }
  </style>
</head>
<body>
  <header>
    <div class="domain">${escapeHtmlText(domain)}</div>
    <h1>${escapeHtmlText(headline)}</h1>
  </header>
  <article>
    ${paragraphs || "<p>Bulletin published.</p>"}
  </article>
  <footer>Published on ${escapeHtmlText(domain)} &middot; <a href="/">Home</a> &middot; <a href="https://ironwater-municipal.gov/">Municipal Portal</a></footer>
</body>
</html>
`

  const creds = resolveExerciseProxmoxCredentials()
  const htmlB64 = Buffer.from(html, "utf8").toString("base64")
  const py = [
    "import base64, os, pathlib, sys",
    "domain = sys.argv[1]",
    "html = base64.b64decode(sys.argv[2]).decode('utf-8')",
    "root = pathlib.Path('/var/lib/hollownet/custom') / domain",
    "root.mkdir(parents=True, exist_ok=True)",
    "os.chmod(root, 0o755)",
    "idx = root / 'index.html'",
    "idx.write_text(html, encoding='utf-8')",
    "os.chmod(idx, 0o644)",
    "print('OK')",
  ].join("\n")
  const res = await proxmoxGuestExec(creds, inetVm.proxmoxId, ["/usr/bin/python3", "-c", py, domain, htmlB64], {
    timeoutMs: 20_000,
  })
  if (!res.ok || res.exitCode !== 0) {
    return { ok: false, error: res.error || res.stderr || "Could not write custom overlay to Hollownet." }
  }
  return { ok: true, domain }
}

export async function controlWorkstationEmulation(
  slot: ExerciseSlot,
  input: {
    vmProxmoxId: number
    action: "start" | "stop" | "update_profile"
    profile?: EmulationProfileId
    browseEnabled?: boolean
    officeEnabled?: boolean
    intervalMinutes?: number
  },
): Promise<{ ok: boolean; error?: string }> {
  const vms = listExerciseVms(slot.exerciseId, slot.id)
  const vm = vms.find((v) => v.proxmoxId === input.vmProxmoxId)
  if (!vm) return { ok: false, error: "Workstation VM not found in this slot." }

  const creds = resolveExerciseProxmoxCredentials()

  if (vm.os === "windows") {
    const lines: string[] = ["$ErrorActionPreference = 'Stop'"]
    if (input.action === "stop" || input.action === "update_profile") {
      lines.push("Get-Process -Name 'ghosts' -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue")
    }
    if (input.action === "update_profile") {
      const profile: EmulationProfileId = input.profile ?? "office_worker"
      const browseEnabled = input.browseEnabled !== false
      const officeEnabled = input.officeEnabled !== false
      const intervalMinutes = Math.max(1, Math.min(60, Math.round(input.intervalMinutes ?? 5)))
      const timelineB64 = Buffer.from(
        buildGhostsTimelineJson({ os: "windows", profile, browseEnabled, officeEnabled, intervalMinutes }),
        "utf8",
      ).toString("base64")
      const metaB64 = Buffer.from(
        JSON.stringify({ profile, browseEnabled, officeEnabled, intervalMinutes }),
        "utf8",
      ).toString("base64")
      lines.push("New-Item -ItemType Directory -Force -Path 'C:\\opt\\ghosts\\config' | Out-Null")
      lines.push(`[IO.File]::WriteAllBytes('C:\\opt\\ghosts\\config\\timeline.json', [Convert]::FromBase64String('${timelineB64}'))`)
      lines.push(`[IO.File]::WriteAllBytes('C:\\opt\\ghosts\\lux-profile.json', [Convert]::FromBase64String('${metaB64}'))`)
    }
    if (input.action === "start" || input.action === "update_profile") {
      lines.push(
        "$hasTask = $null -ne (Get-ScheduledTask -TaskName 'LUX-GHOSTS-Emulation' -ErrorAction SilentlyContinue)",
      )
      lines.push("$hasExe = Test-Path 'C:\\opt\\ghosts\\ghosts.exe'")
      lines.push(
        "if (-not $hasTask -and -not $hasExe) { Write-Error 'GHOSTS client is not installed on this workstation (missing C:\\opt\\ghosts\\ghosts.exe and LUX-GHOSTS-Emulation task).'; exit 1 }",
      )
      lines.push(
        "if ($hasTask) { Start-ScheduledTask -TaskName 'LUX-GHOSTS-Emulation' } else { Start-Process -FilePath 'C:\\opt\\ghosts\\ghosts.exe' -WorkingDirectory 'C:\\opt\\ghosts' -WindowStyle Hidden }",
      )
      lines.push("Start-Sleep -Seconds 2")
      lines.push(
        "if (-not (Get-Process -Name 'ghosts' -ErrorAction SilentlyContinue)) { Write-Error 'GHOSTS client did not stay running after start. Verify .NET Desktop Runtime and C:\\opt\\ghosts\\logs.'; exit 1 }",
      )
    }
    const encoded = Buffer.from(lines.join("\n"), "utf16le").toString("base64")
    const res = await proxmoxGuestExec(
      creds,
      vm.proxmoxId,
      ["powershell.exe", "-NoProfile", "-NonInteractive", "-EncodedCommand", encoded],
      { timeoutMs: 25_000 },
    )
    if (!res.ok || res.exitCode !== 0) {
      return { ok: false, error: res.error || res.stderr || "GHOSTS command failed on Windows workstation." }
    }
    return { ok: true }
  }

  // Linux workstation
  const pyLines = ["import base64, pathlib, subprocess"]
  if (input.action === "update_profile") {
    const profile: EmulationProfileId = input.profile ?? "office_worker"
    const browseEnabled = input.browseEnabled !== false
    const officeEnabled = input.officeEnabled === true
    const intervalMinutes = Math.max(1, Math.min(60, Math.round(input.intervalMinutes ?? 5)))
    const timelineB64 = Buffer.from(
      buildGhostsTimelineJson({ os: "linux", profile, browseEnabled, officeEnabled, intervalMinutes }),
      "utf8",
    ).toString("base64")
    const metaB64 = Buffer.from(
      JSON.stringify({ profile, browseEnabled, officeEnabled, intervalMinutes }),
      "utf8",
    ).toString("base64")
    pyLines.push("pathlib.Path('/opt/ghosts/config').mkdir(parents=True, exist_ok=True)")
    pyLines.push(`pathlib.Path('/opt/ghosts/config/timeline.json').write_bytes(base64.b64decode('${timelineB64}'))`)
    pyLines.push(`pathlib.Path('/opt/ghosts/lux-profile.json').write_bytes(base64.b64decode('${metaB64}'))`)
  }
  const sysAction = input.action === "stop" ? "stop" : "restart"
  pyLines.push(`subprocess.run(['systemctl', '${sysAction}', 'ghosts-client'], check=True)`)
  const res = await proxmoxGuestExec(creds, vm.proxmoxId, ["/usr/bin/python3", "-c", pyLines.join("\n")], {
    timeoutMs: 25_000,
  })
  if (!res.ok || res.exitCode !== 0) {
    return { ok: false, error: res.error || res.stderr || "GHOSTS command failed on Linux workstation." }
  }
  return { ok: true }
}

/** What red cell may know: how much cover traffic there is, not which VMs make it. */
export interface EmulationSummary {
  fakeInternet: {
    running: boolean
    siteCount: number | null
    customSiteCount: number | null
  } | null
  workstations: number
  activeUsers: number
}

export function summarizeEmulation(status: SlotEmulationStatus): EmulationSummary {
  const inet = status.fakeInternet
  return {
    fakeInternet: inet
      ? {
          running: inet.reachable && inet.serviceActive,
          siteCount: inet.siteCount,
          customSiteCount: inet.customSiteCount,
        }
      : null,
    workstations: status.workstations.length,
    activeUsers: status.workstations.filter((ws) => ws.ghostsRunning).length,
  }
}

const SUMMARY_TTL_MS = 30_000
const summaries = new Map<string, { at: number; summary: Promise<EmulationSummary> }>()

/** Each read runs commands inside several VMs, so repeat requests share one. */
export function readSlotEmulationSummary(slot: ExerciseSlot, now = Date.now()): Promise<EmulationSummary> {
  const cached = summaries.get(slot.id)
  if (cached && now - cached.at < SUMMARY_TTL_MS) return cached.summary
  const summary = inspectSlotEmulation(slot).then(summarizeEmulation)
  summaries.set(slot.id, { at: now, summary })
  summary.catch(() => summaries.delete(slot.id))
  return summary
}
