import "server-only"

import yaml from "js-yaml"
import { execGuestPythonJson } from "@/lib/exercise/guest-exec-json"
import {
  isValidArtifactId,
  normalizeArtifactManifest,
  slotArtifactDirName,
  type PayloadArtifactManifest,
} from "@/lib/exercise/red-infra-schema"
import type { ExerciseVm } from "@/lib/exercise/types"

export const ADAPTIX_PROFILE_PATH = "/opt/adaptix/profile.yaml"
const ARTIFACT_ROOT = "/opt/lux-reflectra-artifacts"
const REFLECTRA_WRAPPER = "/usr/local/bin/lux-reflectra"

export interface AdaptixConnectionProfile {
  port: number
  endpoint: string
  password: string
  /** HTTPS endpoint local to kali01, e.g. https://127.0.0.1:4321/endpoint */
  baseUrl: string
}

export interface AdaptixListenerSummary {
  name: string
  regName: string
  protocol: string
  type: string
  bindHost: string
  bindPort: number | string | null
  status: string
  createTime: number
  ssl: boolean
  httpMethod: string | null
  allowedPaths: string[]
  callbackAddresses: string[]
  hostHeader: string[]
  /** The listener's full config (including encrypt_key) is intentionally never returned. */
  configRedacted: true
}

export interface AdaptixAgentSummary {
  id: string
  name: string
  listener: string
  computer: string
  username: string
  process: string
  arch: string
  externalIp: string
  internalIp: string
  osDesc: string
  lastTick: number
  elevated: boolean
  sleep: number
  jitter: number
}

export interface AdaptixSnapshot {
  reachable: boolean
  /** False when the VM has no Adaptix profile; null when LUX could not look. */
  installed: boolean | null
  /** Whether the Reflectra wrapper that builds payloads is on the VM; null when LUX could not look. */
  payloadBuilder: boolean | null
  error: string | null
  listeners: AdaptixListenerSummary[]
  agents: AdaptixAgentSummary[]
}

export interface AdaptixOperationResult {
  ok: boolean
  error?: string
}

export interface AdaptixPayloadResult {
  ok: boolean
  artifact?: PayloadArtifactManifest
  error?: string
}

/** Pick the Adaptix teamserver host for a slot, preferring kali01. */
export function findAdaptixKaliVm(vms: ExerciseVm[]): ExerciseVm | null {
  const candidates = vms.filter(
    (vm) => vm.roleTag !== "redirector" && vm.cell !== "control" && !/(^|[-_])(cdn|redirector)\d*(?=$|[-_])/i.test(vm.name),
  )
  return (
    candidates.find((vm) => vm.roleTag === "kali" && /kali0?1\b/i.test(vm.name)) ??
    candidates.find((vm) => vm.roleTag === "kali") ??
    candidates.find((vm) => /(^|[-_])kali\d*(?=$|[-_])/i.test(vm.name)) ??
    null
  )
}

export function parseAdaptixProfileYaml(raw: string): AdaptixConnectionProfile {
  let parsed: unknown
  try {
    parsed = yaml.load(raw)
  } catch (err) {
    throw new Error(`Adaptix profile is not valid YAML: ${err instanceof Error ? err.message : String(err)}`)
  }
  if (!parsed || typeof parsed !== "object") {
    throw new Error("Adaptix profile is empty or malformed.")
  }
  const root = parsed as Record<string, unknown>
  const teamserver = root.Teamserver ?? root.teamserver
  if (!teamserver || typeof teamserver !== "object") {
    throw new Error("Adaptix profile has no Teamserver section.")
  }
  const server = teamserver as Record<string, unknown>
  const port = Number(server.port)
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("Adaptix profile Teamserver.port is missing or invalid.")
  }
  const rawEndpoint = typeof server.endpoint === "string" ? server.endpoint.trim() : "/endpoint"
  if (!/^\/?[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*\/?$/.test(rawEndpoint)) {
    throw new Error("Adaptix profile Teamserver.endpoint is invalid.")
  }
  const endpoint = `/${rawEndpoint.replace(/^\/+/, "").replace(/\/+$/, "")}`
  const password = typeof server.password === "string" ? server.password : ""
  if (!password) {
    throw new Error("Adaptix profile Teamserver.password is missing.")
  }
  return {
    port,
    endpoint,
    password,
    baseUrl: `https://127.0.0.1:${port}${endpoint}`,
  }
}

const PROFILE_READ_SCRIPT = [
  "import json, os, pathlib, sys",
  `p = pathlib.Path(${JSON.stringify(ADAPTIX_PROFILE_PATH)})`,
  `builder = os.path.exists(${JSON.stringify(REFLECTRA_WRAPPER)})`,
  "try:",
  "  raw = p.read_text('utf-8', 'replace')",
  "except FileNotFoundError:",
  "  raw = None",
  "except OSError as e:",
  `  print(json.dumps({'ok': False, 'error': ${JSON.stringify(`Could not read ${ADAPTIX_PROFILE_PATH}: `)} + str(e)}))`,
  "  sys.exit(0)",
  "print(json.dumps({'ok': True, 'raw': raw, 'builder': builder}))",
].join("\n")

type ProfileRead =
  | { ok: true; profile: AdaptixConnectionProfile; payloadBuilder: boolean | null }
  | { ok: false; error: string; installed: boolean | null; payloadBuilder: boolean | null }

const PROFILE_TTL_MS = 60_000
const profileCache = new Map<number, { at: number; profile: AdaptixConnectionProfile; payloadBuilder: boolean | null }>()

export function resetAdaptixProfileCacheForTests(): void {
  profileCache.clear()
}

export async function readAdaptixProfile(vm: ExerciseVm): Promise<ProfileRead> {
  const hit = profileCache.get(vm.proxmoxId)
  if (hit && Date.now() - hit.at < PROFILE_TTL_MS) {
    return { ok: true, profile: hit.profile, payloadBuilder: hit.payloadBuilder }
  }
  const res = await execGuestPythonJson<{ raw?: unknown; builder?: unknown }>(
    vm.proxmoxId,
    PROFILE_READ_SCRIPT,
    undefined,
    { timeoutMs: 15_000 },
  )
  if (!res.ok) {
    const error = res.error || `Could not read the Adaptix profile from ${vm.name}.`
    return { ok: false, error, installed: null, payloadBuilder: null }
  }
  const payloadBuilder = typeof res.data?.builder === "boolean" ? res.data.builder : null
  if (res.data?.raw === null) {
    return {
      ok: false,
      error: `Adaptix is not installed on ${vm.name} (no ${ADAPTIX_PROFILE_PATH}). The range deploy installs it.`,
      installed: false,
      payloadBuilder,
    }
  }
  const raw = typeof res.data?.raw === "string" ? res.data.raw : ""
  try {
    const profile = parseAdaptixProfileYaml(raw)
    profileCache.set(vm.proxmoxId, { at: Date.now(), profile, payloadBuilder })
    return { ok: true, profile, payloadBuilder }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err), installed: true, payloadBuilder }
  }
}

const AX_RELAY_PREAMBLE = [
  "import json, ssl, sys, urllib.request, urllib.error",
  "cfg = json.loads(sys.stdin.read())",
  "ctx = ssl._create_unverified_context()",
  "base = cfg['base']",
  "def call(method, path, body=None, token=None):",
  "  headers = {'Accept': 'application/json'}",
  "  if body is not None:",
  "    headers['Content-Type'] = 'application/json'",
  "  if token:",
  "    headers['Authorization'] = 'Bearer ' + token",
  "  data = json.dumps(body).encode('utf-8') if body is not None else None",
  "  req = urllib.request.Request(base + path, data=data, headers=headers, method=method)",
  "  try:",
  "    with urllib.request.urlopen(req, timeout=int(cfg.get('timeout') or 25), context=ctx) as resp:",
  "      txt = resp.read().decode('utf-8', 'replace')",
  "      try:",
  "        return resp.status, (json.loads(txt) if txt else None), None",
  "      except Exception:",
  "        return resp.status, txt, None",
  "  except urllib.error.HTTPError as e:",
  "    try:",
  "      body = json.loads(e.read().decode('utf-8', 'replace') or 'null')",
  "    except Exception:",
  "      body = None",
  "    msg = body.get('message') if isinstance(body, dict) else None",
  "    return e.code, body, str(msg or ('HTTP ' + str(e.code)))[:400]",
  "  except Exception as e:",
  "    return 0, None, str(e)[:400]",
  "def emit(obj):",
  "  print(json.dumps(obj))",
  "  sys.exit(0)",
  "def login():",
  "  st, data, err = call('POST', '/login', {'username': 'lux', 'password': cfg['password'], 'version': 'v1.2'})",
  "  token = data.get('access_token') if isinstance(data, dict) else None",
  "  if not token:",
  "    msg = (data.get('message') if isinstance(data, dict) else None) or err or ('HTTP ' + str(st))",
  "    emit({'ok': False, 'error': 'Adaptix login failed: ' + str(msg)})",
  "  return token",
]

const AX_INSPECT_SCRIPT_LINES = [
  "token = login()",
  "st, raw_listeners, err = call('GET', '/listener/list', token=token)",
  // Adaptix answers 200 with null when it has no listeners yet.
  "if st == 200 and raw_listeners is None:",
  "  raw_listeners = []",
  "if st != 200 or not isinstance(raw_listeners, list):",
  "  msg = raw_listeners.get('message') if isinstance(raw_listeners, dict) else None",
  "  emit({'ok': False, 'error': 'Could not list Adaptix listeners: ' + str(msg or err or ('HTTP ' + str(st)))})",
  "st_a, raw_agents, err_a = call('GET', '/agent/list', token=token)",
  "agents_src = raw_agents if isinstance(raw_agents, list) else []",
  "def parse_data(raw):",
  "  if not isinstance(raw, str) or not raw:",
  "    return {}",
  "  try:",
  "    data = json.loads(raw)",
  "    return data if isinstance(data, dict) else {}",
  "  except Exception:",
  "    return {}",
  "listeners = []",
  "for item in raw_listeners:",
  "  if not isinstance(item, dict):",
  "    continue",
  "  data = parse_data(item.get('l_data'))",
  "  uris = data.get('uri') if isinstance(data.get('uri'), list) else []",
  "  callbacks = data.get('callback_addresses') if isinstance(data.get('callback_addresses'), list) else []",
  "  hosts = data.get('host_header') if isinstance(data.get('host_header'), list) else []",
  "  listeners.append({",
  "    'name': item.get('l_name') or '',",
  "    'regName': item.get('l_reg_name') or '',",
  "    'protocol': item.get('l_protocol') or '',",
  "    'type': item.get('l_type') or '',",
  "    'bindHost': item.get('l_bind_host') or '',",
  "    'bindPort': item.get('l_bind_port') if item.get('l_bind_port') is not None else data.get('port_bind'),",
  "    'status': item.get('l_status') or '',",
  "    'createTime': int(item.get('a_create_time') or 0),",
  "    'ssl': bool(data.get('ssl')),",
  "    'httpMethod': data.get('http_method') if isinstance(data.get('http_method'), str) else None,",
  "    'allowedPaths': [str(x) for x in uris if isinstance(x, str)],",
  "    'callbackAddresses': [str(x) for x in callbacks if isinstance(x, str)],",
  "    'hostHeader': [str(x) for x in hosts if isinstance(x, str)],",
  "  })",
  "agents = []",
  "for a in agents_src:",
  "  if not isinstance(a, dict):",
  "    continue",
  "  agents.append({",
  "    'id': str(a.get('a_id') if a.get('a_id') is not None else ''),",
  "    'name': a.get('a_name') or '',",
  "    'listener': a.get('a_listener') or '',",
  "    'computer': a.get('a_computer') or '',",
  "    'username': a.get('a_username') or '',",
  "    'process': a.get('a_process') or '',",
  "    'arch': a.get('a_arch') or '',",
  "    'externalIp': a.get('a_external_ip') or '',",
  "    'internalIp': a.get('a_internal_ip') or '',",
  "    'osDesc': a.get('a_os_desc') or '',",
  "    'lastTick': int(a.get('a_last_tick') or 0),",
  "    'elevated': bool(a.get('a_elevated')),",
  "    'sleep': int(a.get('a_sleep') or 0),",
  "    'jitter': int(a.get('a_jitter') or 0),",
  "  })",
  "emit({'ok': True, 'listeners': listeners, 'agents': agents})",
]

const AX_INSPECT_SCRIPT = [...AX_RELAY_PREAMBLE, ...AX_INSPECT_SCRIPT_LINES].join("\n")

function asString(value: unknown): string {
  return typeof value === "string" ? value : value === null || value === undefined ? "" : String(value)
}

function asStringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.map((item) => asString(item)).filter(Boolean) : []
}

function normalizeListenerSummaries(raw: unknown): AdaptixListenerSummary[] {
  if (!Array.isArray(raw)) return []
  return raw
    .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === "object"))
    .map((item) => {
      const bindPortRaw = item.bindPort
      const bindPort =
        typeof bindPortRaw === "number" || typeof bindPortRaw === "string" ? bindPortRaw : null
      return {
        name: asString(item.name),
        regName: asString(item.regName),
        protocol: asString(item.protocol),
        type: asString(item.type),
        bindHost: asString(item.bindHost),
        bindPort,
        status: asString(item.status),
        createTime: Number.isFinite(Number(item.createTime)) ? Number(item.createTime) : 0,
        ssl: item.ssl === true,
        httpMethod: typeof item.httpMethod === "string" ? item.httpMethod : null,
        allowedPaths: asStringArray(item.allowedPaths),
        callbackAddresses: asStringArray(item.callbackAddresses),
        hostHeader: asStringArray(item.hostHeader),
        configRedacted: true as const,
      }
    })
    .filter((item) => item.name.length > 0)
}

function normalizeAgentSummaries(raw: unknown): AdaptixAgentSummary[] {
  if (!Array.isArray(raw)) return []
  return raw
    .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === "object"))
    .map((item) => ({
      id: asString(item.id),
      name: asString(item.name),
      listener: asString(item.listener),
      computer: asString(item.computer),
      username: asString(item.username),
      process: asString(item.process),
      arch: asString(item.arch),
      externalIp: asString(item.externalIp),
      internalIp: asString(item.internalIp),
      osDesc: asString(item.osDesc),
      lastTick: Number.isFinite(Number(item.lastTick)) ? Number(item.lastTick) : 0,
      elevated: item.elevated === true,
      sleep: Number.isFinite(Number(item.sleep)) ? Number(item.sleep) : 0,
      jitter: Number.isFinite(Number(item.jitter)) ? Number(item.jitter) : 0,
    }))
}

export async function adaptixInspect(vm: ExerciseVm): Promise<AdaptixSnapshot> {
  const empty = { reachable: false, listeners: [], agents: [] }
  const profileRes = await readAdaptixProfile(vm)
  if (!profileRes.ok) {
    const { error, installed, payloadBuilder } = profileRes
    return { ...empty, error, installed, payloadBuilder }
  }
  const { profile, payloadBuilder } = profileRes
  const res = await execGuestPythonJson<{ listeners?: unknown; agents?: unknown }>(
    vm.proxmoxId,
    AX_INSPECT_SCRIPT,
    { base: profile.baseUrl, password: profile.password },
    { timeoutMs: 30_000 },
  )
  if (!res.ok) {
    return { ...empty, error: res.error || "Adaptix guest-agent relay failed.", installed: true, payloadBuilder }
  }
  return {
    installed: true,
    payloadBuilder,
    reachable: true,
    error: null,
    listeners: normalizeListenerSummaries(res.data?.listeners),
    agents: normalizeAgentSummaries(res.data?.agents),
  }
}

const AX_CREATE_LISTENER_LINES = [
  "token = login()",
  "st, data, err = call('POST', '/listener/create', {'name': cfg['name'], 'type': cfg.get('type') or 'BeaconHTTP', 'config': json.dumps(cfg['config'])}, token=token)",
  "if isinstance(data, dict) and data.get('ok') is True:",
  "  emit({'ok': True, 'message': data.get('message') or 'Listener started'})",
  "msg = (data.get('message') if isinstance(data, dict) else None) or err or ('HTTP ' + str(st))",
  "emit({'ok': False, 'error': 'Adaptix listener create failed: ' + str(msg)})",
]

const AX_STOP_LISTENER_LINES = [
  "token = login()",
  "st, data, err = call('POST', '/listener/stop', {'name': cfg['name'], 'type': cfg.get('type') or 'BeaconHTTP'}, token=token)",
  "if isinstance(data, dict) and data.get('ok') is True:",
  "  emit({'ok': True})",
  "msg = (data.get('message') if isinstance(data, dict) else None) or err or ('HTTP ' + str(st))",
  "emit({'ok': False, 'error': 'Adaptix listener stop failed: ' + str(msg)})",
]

export async function adaptixCreateListener(
  vm: ExerciseVm,
  input: { name: string; type?: string; config: Record<string, unknown> },
): Promise<AdaptixOperationResult> {
  const profileRes = await readAdaptixProfile(vm)
  if (!profileRes.ok) return { ok: false, error: profileRes.error }
  const script = [...AX_RELAY_PREAMBLE, ...AX_CREATE_LISTENER_LINES].join("\n")
  const res = await execGuestPythonJson(
    vm.proxmoxId,
    script,
    {
      base: profileRes.profile.baseUrl,
      password: profileRes.profile.password,
      name: input.name,
      type: input.type ?? "BeaconHTTP",
      config: input.config,
    },
    { timeoutMs: 30_000 },
  )
  if (!res.ok) return { ok: false, error: res.error || "Adaptix listener create failed." }
  return { ok: true }
}

export async function adaptixStopListener(
  vm: ExerciseVm,
  input: { name: string; type?: string },
): Promise<AdaptixOperationResult> {
  const profileRes = await readAdaptixProfile(vm)
  if (!profileRes.ok) return { ok: false, error: profileRes.error }
  const script = [...AX_RELAY_PREAMBLE, ...AX_STOP_LISTENER_LINES].join("\n")
  const res = await execGuestPythonJson(
    vm.proxmoxId,
    script,
    {
      base: profileRes.profile.baseUrl,
      password: profileRes.profile.password,
      name: input.name,
      type: input.type ?? "BeaconHTTP",
    },
    { timeoutMs: 20_000 },
  )
  if (!res.ok) return { ok: false, error: res.error || "Adaptix listener stop failed." }
  return { ok: true }
}

const AX_GENERATE_REFLECTRA_LINES = [
  "token = login()",
  "st, data, err = call('POST', '/agent/generate', {'listener_name': [cfg['listenerName']], 'agent': 'beacon', 'config': json.dumps(cfg['agentConfig'])}, token=token)",
  "if not isinstance(data, dict) or data.get('ok') is not True:",
  "  msg = (data.get('message') if isinstance(data, dict) else None) or err or ('HTTP ' + str(st))",
  "  emit({'ok': False, 'error': 'Adaptix payload generation failed: ' + str(msg)})",
  "message = data.get('message') or ''",
  "if ':' not in str(message):",
  "  emit({'ok': False, 'error': 'Adaptix returned an unexpected payload response.'})",
  "try:",
  "  import base64",
  "  fname_b64, content_b64 = str(message).split(':', 1)",
  "  filename = base64.b64decode(fname_b64).decode('utf-8', 'replace')",
  "  raw = base64.b64decode(content_b64)",
  "except Exception as e:",
  "  emit({'ok': False, 'error': 'Could not decode Adaptix payload: ' + str(e)})",
  "if not raw:",
  "  emit({'ok': False, 'error': 'Adaptix returned an empty payload.'})",
  "import hashlib, os, pathlib, subprocess, time",
  "def safe_part(v):",
  "  return bool(v) and all(c.isalnum() or c in '-_.' for c in v) and '..' not in v",
  "if not safe_part(cfg['slotDir']) or not safe_part(cfg['artifactId']):",
  "  emit({'ok': False, 'error': 'Invalid artifact path.'})",
  "root = pathlib.Path(cfg.get('artifactRoot') or '/opt/lux-reflectra-artifacts') / cfg['slotDir'] / cfg['artifactId']",
  "try:",
  "  (root / 'manifest.json').unlink(missing_ok=True)",
  "except OSError:",
  "  pass",
  "root.mkdir(parents=True, exist_ok=True)",
  "dll_path = root / 'payload.dll'",
  "dll_path.write_bytes(raw)",
  "os.chmod(dll_path, 0o644)",
  "wrapper = pathlib.Path(cfg.get('reflectraWrapper') or '/usr/local/bin/lux-reflectra')",
  "if not wrapper.is_file():",
  "  emit({'ok': False, 'error': 'Reflectra loader is not installed on this host (/usr/local/bin/lux-reflectra missing). Deploy the ludus_reflectra_loader role on kali01.'})",
  "started = time.time()",
  "try:",
  "  proc = subprocess.run([str(wrapper), str(dll_path), str(root)], capture_output=True, text=True, timeout=int(cfg.get('buildTimeoutSec') or 360))",
  "  rc = proc.returncode",
  "  output = ((proc.stderr or '') + '\\n' + (proc.stdout or '')).strip()",
  "except subprocess.TimeoutExpired:",
  "  rc = -1",
  "  output = 'Reflectra build timed out'",
  "duration_ms = int((time.time() - started) * 1000)",
  "if rc != 0:",
  "  emit({'ok': False, 'error': 'Reflectra build failed (exit ' + str(rc) + '): ' + (output[-800:] or 'no output')})",
  "def file_entry(p):",
  "  h = hashlib.sha256()",
  "  with p.open('rb') as f:",
  "    for chunk in iter(lambda: f.read(1024 * 1024), b''):",
  "      h.update(chunk)",
  "  return {'name': p.name, 'size': p.stat().st_size, 'sha256': h.hexdigest()}",
  "files = []",
  "for name in ('stub.exe', 'out.x64.bin', 'rules.yar'):",
  "  p = root / name",
  "  if p.is_file():",
  "    files.append(file_entry(p))",
  "if not any(f['name'] == 'stub.exe' for f in files):",
  "  emit({'ok': False, 'error': 'Reflectra finished but stub.exe was not produced.'})",
  "source_entry = {'name': 'payload.dll', 'size': len(raw), 'sha256': hashlib.sha256(raw).hexdigest()}",
  "manifest = {",
  "  'id': cfg['artifactId'],",
  "  'slotId': cfg['slotId'],",
  "  'createdAt': int(time.time() * 1000),",
  "  'listenerName': cfg['listenerName'],",
  "  'domain': cfg.get('domain') or None,",
  "  'adaptixFileName': filename,",
  "  'source': source_entry,",
  "  'files': files,",
  "  'reflectra': {'durationMs': duration_ms},",
  "}",
  "try:",
  "  (root / 'manifest.json').write_text(json.dumps(manifest, indent=2), encoding='utf-8')",
  "except OSError as e:",
  "  emit({'ok': False, 'error': 'Could not write artifact manifest: ' + str(e)})",
  "emit({'ok': True, 'artifact': manifest})",
]

const AX_GENERATE_REFLECTRA_SCRIPT = [...AX_RELAY_PREAMBLE, ...AX_GENERATE_REFLECTRA_LINES].join("\n")

export interface GenerateReflectraPayloadInput {
  slotId: string
  artifactId: string
  listenerName: string
  domain?: string | null
  agentConfig: Record<string, unknown>
}

/**
 * Ask Adaptix to build a Windows x64 DLL beacon, then run it through the
 * Reflectra UDRL wrapper on kali01. Large binaries never cross the guest-agent
 * stdout channel: the manifest and hashes come back, files stay on kali01.
 */
export async function adaptixGenerateReflectraPayload(
  vm: ExerciseVm,
  input: GenerateReflectraPayloadInput,
): Promise<AdaptixPayloadResult> {
  if (!isValidArtifactId(input.artifactId)) {
    return { ok: false, error: "Invalid payload artifact id." }
  }
  const profileRes = await readAdaptixProfile(vm)
  if (!profileRes.ok) return { ok: false, error: profileRes.error }
  const res = await execGuestPythonJson<{ artifact?: unknown }>(
    vm.proxmoxId,
    AX_GENERATE_REFLECTRA_SCRIPT,
    {
      base: profileRes.profile.baseUrl,
      password: profileRes.profile.password,
      slotId: input.slotId,
      slotDir: slotArtifactDirName(input.slotId),
      artifactId: input.artifactId,
      listenerName: input.listenerName,
      domain: input.domain ?? null,
      agentConfig: input.agentConfig,
      artifactRoot: ARTIFACT_ROOT,
      reflectraWrapper: REFLECTRA_WRAPPER,
      buildTimeoutSec: 360,
      timeout: 30,
    },
    { timeoutMs: 400_000 },
  )
  if (!res.ok) return { ok: false, error: res.error || "Adaptix payload generation failed." }
  const artifact = normalizeArtifactManifest(res.data?.artifact, {
    slotId: input.slotId,
    artifactId: input.artifactId,
  })
  if (!artifact) {
    return { ok: false, error: "Reflectra finished but its artifact manifest was invalid." }
  }
  if (!artifact.files.some((file) => file.name === "stub.exe")) {
    return { ok: false, error: "Reflectra did not produce stub.exe." }
  }
  return { ok: true, artifact }
}
