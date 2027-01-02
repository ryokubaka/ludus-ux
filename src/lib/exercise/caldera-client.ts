import "server-only"

import http from "http"
import https from "https"
import { Client as SSHClient, type ConnectConfig } from "ssh2"
import { ludusFetch } from "@/lib/ludus/ludus-fetch"
import { proxmoxGuestExec } from "@/lib/proxmox/proxmox-guest-agent"
import { resolveExerciseProxmoxCredentials } from "@/lib/exercise/service-auth"
import {
  getExerciseControlCalderaApiKey,
  getExerciseRecord,
  getExerciseSlotCalderaApiKey,
} from "@/lib/exercise/store"
import type { ExerciseCalderaTransport, ExerciseEffect, ExerciseSlot } from "@/lib/exercise/types"
import { getSettings } from "@/lib/settings/settings-store"
import { getSshKeyPassphrase, readPrivateKey } from "@/lib/ssh/root-ssh-auth"
import { attachSshHostVerifier } from "@/lib/ssh/ssh-host-key"
import { isLudusTlsInsecure } from "@/lib/settings/tls-insecure-env"

export interface CalderaAgent {
  paw: string
  host: string
  username?: string
  platform?: string
  group?: string
  trusted?: boolean
  last_seen?: string
  executors?: string[]
  host_ip_addrs?: string[]
}

export interface CalderaAdversary {
  adversary_id: string
  name: string
  description?: string
  atomic_ordering?: string[]
}

export interface CalderaAbility {
  ability_id: string
  name: string
  tactic?: string
  technique_id?: string
  technique_name?: string
  description?: string
  platforms?: string[]
  executors?: Array<{ platform?: string; name?: string }>
}

export interface CalderaLink {
  id: string
  paw: string
  status: number
  ability?: { ability_id?: string; name?: string; tactic?: string; technique_id?: string }
  command?: string
  decide?: string
  finish?: string
  host?: string
}

export interface CalderaOperation {
  id: string
  name: string
  state: string
  autonomous?: number
  group?: string
  adversary?: { adversary_id?: string; name?: string }
  chain?: CalderaLink[]
  start?: string
}

export interface CalderaResponse<T = unknown> {
  ok: boolean
  status: number
  data?: T
  error?: string
}

export interface CalderaSlotSnapshot {
  reachable: boolean
  error: string | null
  agents: CalderaAgent[]
  adversaries: CalderaAdversary[]
  abilities: CalderaAbility[]
  operations: CalderaOperation[]
}

export interface ResolvedCalderaTarget {
  source: "slot" | "control_range"
  cacheKey: string
  url: string
  apiKey: string
  transport: ExerciseCalderaTransport
  vmProxmoxId: number | null
}

/**
 * Resolve Caldera connection credentials for a blue-team slot:
 * 1. Per-slot Caldera if the slot has its own URL and API key.
 * 2. Otherwise the exercise's shared out-of-scope Control Range Caldera.
 * Manual Red exercises never resolve a target, even when credentials remain saved.
 */
export function resolveCalderaTargetForSlot(slot: ExerciseSlot): ResolvedCalderaTarget | null {
  const ex = getExerciseRecord(slot.exerciseId)
  if (ex?.redOpsMode === "manual") return null
  if (slot.calderaUrl && slot.calderaHasApiKey) {
    const apiKey = getExerciseSlotCalderaApiKey(slot.id)
    if (apiKey) {
      return {
        source: "slot",
        cacheKey: `slot:${slot.id}::${slot.calderaTransport}::${slot.calderaUrl}::${slot.calderaVmProxmoxId ?? ""}`,
        url: slot.calderaUrl,
        apiKey,
        transport: slot.calderaTransport,
        vmProxmoxId: slot.calderaVmProxmoxId,
      }
    }
  }
  if (ex?.controlCalderaUrl && ex.controlCalderaHasApiKey) {
    const apiKey = getExerciseControlCalderaApiKey(ex.id)
    if (apiKey) {
      return {
        source: "control_range",
        cacheKey: `ctrl:${ex.id}::${ex.controlCalderaTransport}::${ex.controlCalderaUrl}::${ex.controlCalderaVmProxmoxId ?? ""}`,
        url: ex.controlCalderaUrl,
        apiKey,
        transport: ex.controlCalderaTransport,
        vmProxmoxId: ex.controlCalderaVmProxmoxId,
      }
    }
  }
  return null
}

export function calderaSlotAgentGroup(slot: Pick<ExerciseSlot, "rangeId">): string {
  return `${slot.rangeId.toLowerCase()}-blue`
}

function inAgentGroup(item: { group?: string }, group: string): boolean {
  return (item.group || "").toLowerCase() === group
}

/** Agent group a slot is confined to on a shared Control Range Caldera; null when the slot has its own server. */
function sharedCalderaGroupForSlot(slot: ExerciseSlot): string | null {
  return resolveCalderaTargetForSlot(slot)?.source === "control_range" ? calderaSlotAgentGroup(slot) : null
}

function scopeSnapshotToSlot(slot: ExerciseSlot, snapshot: CalderaSlotSnapshot): CalderaSlotSnapshot {
  const group = sharedCalderaGroupForSlot(slot)
  if (!group) return snapshot
  return {
    ...snapshot,
    agents: snapshot.agents.filter((agent) => inAgentGroup(agent, group)),
    operations: snapshot.operations.filter((op) => inAgentGroup(op, group)),
  }
}

export interface CalderaLinkOutput {
  ok: boolean
  stdout: string
  stderr: string
  exitCode: number | null
  raw: string
  error?: string
}

const CALDERA_SNAPSHOT_CACHE_TTL_MS = 5_000
const calderaSnapshotCache = new Map<string, { at: number; snapshot: CalderaSlotSnapshot }>()

/** One fetch per server at a time. Several open pages ask at once. */
const calderaSnapshotInflight = new Map<string, Promise<CalderaSlotSnapshot>>()
/** Moves on every invalidation, so a fetch that started before it is not cached. */
let calderaSnapshotGeneration = 0

export function invalidateCalderaSlotSnapshotCache(slotOrExerciseId?: string): void {
  calderaSnapshotGeneration++
  calderaSnapshotInflight.clear()
  if (!slotOrExerciseId) {
    calderaSnapshotCache.clear()
    return
  }
  for (const key of calderaSnapshotCache.keys()) {
    if (
      key.startsWith(`slot:${slotOrExerciseId}::`) ||
      key.startsWith(`ctrl:${slotOrExerciseId}::`) ||
      key.startsWith(`${slotOrExerciseId}::`)
    ) {
      calderaSnapshotCache.delete(key)
    }
  }
}

const CALDERA_SNAPSHOT_MAX_OPERATIONS = 25

function normalizeAbilities(raw: unknown): CalderaAbility[] {
  if (!Array.isArray(raw)) return []
  return raw
    .filter((a): a is CalderaAbility => Boolean(a && typeof a === "object"))
    .map((a) => {
      const platforms = Array.isArray(a.platforms)
        ? a.platforms
        : Array.isArray(a.executors)
          ? Array.from(
              new Set(
                a.executors
                  .map((e) => (typeof e?.platform === "string" ? e.platform.trim() : ""))
                  .filter(Boolean),
              ),
            )
          : undefined
      return {
        ability_id: a.ability_id,
        name: a.name,
        tactic: a.tactic,
        technique_id: a.technique_id,
        technique_name: a.technique_name,
        description: typeof a.description === "string" ? a.description.slice(0, 160) : undefined,
        ...(platforms && platforms.length > 0 ? { platforms } : {}),
      }
    })
}

function validateCalderaUrl(rawUrl: string | null): URL {
  const trimmed = (rawUrl || "").trim().replace(/\/+$/, "")
  if (!trimmed) throw new Error("Caldera URL is not configured for this slot.")
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    throw new Error("Slot Caldera URL is not a valid URL.")
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("Slot Caldera URL must use http:// or https://.")
  }
  return parsed
}

async function calderaRequestDirect<T>(
  baseUrl: URL,
  apiKey: string,
  method: string,
  path: string,
  body?: unknown,
  timeoutMs = 15_000,
): Promise<CalderaResponse<T>> {
  const cleanPath = path.startsWith("/") ? path : `/${path}`
  const url = `${baseUrl.origin}${baseUrl.pathname.replace(/\/$/, "")}${cleanPath}`
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const res = await ludusFetch(url, {
      method,
      headers: {
        KEY: apiKey,
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      cache: "no-store",
      signal: controller.signal,
    })
    clearTimeout(timer)
    const text = await res.text()
    let parsed: unknown = null
    try {
      parsed = text ? JSON.parse(text) : null
    } catch {
      parsed = text
    }
    if (!res.ok) {
      return {
        ok: false,
        status: res.status,
        error: typeof parsed === "string" ? parsed.slice(0, 300) : JSON.stringify(parsed).slice(0, 300),
      }
    }
    return { ok: true, status: res.status, data: parsed as T }
  } catch (err) {
    clearTimeout(timer)
    return {
      ok: false,
      status: 0,
      error: err instanceof Error ? err.message : String(err),
    }
  }
}

async function calderaRequestViaSshTunnel<T>(
  baseUrl: URL,
  apiKey: string,
  method: string,
  path: string,
  body?: unknown,
  timeoutMs = 15_000,
): Promise<CalderaResponse<T>> {
  const settings = getSettings()
  const sshHost = settings.sshHost.trim()
  if (!sshHost) {
    return { ok: false, status: 0, error: "SSH host is not configured for ssh_tunnel Caldera transport." }
  }
  const password = settings.proxmoxSshPassword.trim()
  const cfg: ConnectConfig = {
    host: sshHost,
    port: settings.sshPort || 22,
    username: settings.proxmoxSshUser || "root",
    readyTimeout: 10_000,
  }
  if (password) {
    cfg.password = password
  } else {
    const key = readPrivateKey()
    if (!key) return { ok: false, status: 0, error: "No SSH password or private key for Caldera SSH tunnel." }
    cfg.privateKey = key
    const ph = getSshKeyPassphrase()
    if (ph) cfg.passphrase = ph
  }

  const targetHost = baseUrl.hostname
  const targetPort = baseUrl.port ? Number(baseUrl.port) : baseUrl.protocol === "https:" ? 443 : 80
  const cleanPath = `${baseUrl.pathname.replace(/\/$/, "")}${path.startsWith("/") ? path : `/${path}`}`
  const payload = body !== undefined ? JSON.stringify(body) : undefined

  return new Promise<CalderaResponse<T>>((resolve) => {
    const conn = new SSHClient()
    let settled = false
    const done = (res: CalderaResponse<T>) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      try {
        conn.end()
      } catch {
        // ignore
      }
      resolve(res)
    }
    const timer = setTimeout(() => done({ ok: false, status: 0, error: "Caldera SSH tunnel timed out." }), timeoutMs)

    conn.on("ready", () => {
      conn.forwardOut("127.0.0.1", 0, targetHost, targetPort, (err, stream) => {
        if (err) {
          done({ ok: false, status: 0, error: `SSH forward to ${targetHost}:${targetPort} failed: ${err.message}` })
          return
        }
        const transport = baseUrl.protocol === "https:" ? https : http
        const req = transport.request(
          {
            hostname: targetHost,
            port: targetPort,
            path: cleanPath,
            method,
            headers: {
              Host: baseUrl.host,
              KEY: apiKey,
              "Content-Type": "application/json",
              Accept: "application/json",
              ...(payload ? { "Content-Length": Buffer.byteLength(payload, "utf8") } : {}),
            },
            createConnection: () => stream as unknown as import("net").Socket,
            ...(baseUrl.protocol === "https:" ? { rejectUnauthorized: !isLudusTlsInsecure() } : {}),
          },
          (res) => {
            const chunks: Buffer[] = []
            res.on("data", (c: Buffer) => chunks.push(c))
            res.on("end", () => {
              const text = Buffer.concat(chunks).toString("utf8")
              let parsed: unknown = null
              try {
                parsed = text ? JSON.parse(text) : null
              } catch {
                parsed = text
              }
              const status = res.statusCode ?? 0
              if (status >= 200 && status < 300) {
                done({ ok: true, status, data: parsed as T })
              } else {
                done({
                  ok: false,
                  status,
                  error: typeof parsed === "string" ? parsed.slice(0, 300) : JSON.stringify(parsed).slice(0, 300),
                })
              }
            })
          },
        )
        req.on("error", (reqErr) => done({ ok: false, status: 0, error: reqErr.message }))
        if (payload) req.write(payload)
        req.end()
      })
    })
    conn.on("error", (err) => done({ ok: false, status: 0, error: `Caldera SSH tunnel error: ${err.message}` }))
    conn.connect(attachSshHostVerifier(cfg))
  })
}

async function calderaRequestViaGuestAgent<T>(
  vmProxmoxId: number | null,
  baseUrl: URL,
  apiKey: string,
  method: string,
  path: string,
  body?: unknown,
): Promise<CalderaResponse<T>> {
  if (!vmProxmoxId) {
    return {
      ok: false,
      status: 0,
      error: "Caldera VM Proxmox ID is required for guest_agent Caldera transport.",
    }
  }
  const creds = resolveExerciseProxmoxCredentials()
  const port = baseUrl.port ? Number(baseUrl.port) : baseUrl.protocol === "https:" ? 443 : 80
  const localUrl = `${baseUrl.protocol}//127.0.0.1:${port}${baseUrl.pathname.replace(/\/$/, "")}${path.startsWith("/") ? path : `/${path}`}`

  // Pass method, URL, API key, and JSON body via stdin so secrets never appear in argv.
  // For `/api/v2/abilities`, project only summary fields inside the guest so large
  // Atomic Red Team executor payloads do not exceed Proxmox guest-agent's 1 MiB stdout cap.
  const relayScript = [
    "import json, ssl, sys, urllib.request, urllib.error",
    "req_data = json.loads(sys.stdin.read())",
    "body_bytes = json.dumps(req_data['body']).encode('utf-8') if req_data.get('body') is not None else None",
    "headers = {'KEY': req_data['key'], 'Content-Type': 'application/json', 'Accept': 'application/json'}",
    "req = urllib.request.Request(req_data['url'], data=body_bytes, headers=headers, method=req_data['method'])",
    "ctx = ssl._create_unverified_context() if req_data['url'].startswith('https://') else None",
    "def trim_body(text):",
    "  if req_data.get('project') == 'abilities':",
    "    try:",
    "      items = json.loads(text)",
    "      if isinstance(items, list):",
    "        slim = [{'ability_id': a.get('ability_id'), 'name': a.get('name'), 'tactic': a.get('tactic'), 'technique_id': a.get('technique_id'), 'technique_name': a.get('technique_name'), 'description': (a.get('description') or '')[:160]} for a in items if isinstance(a, dict)]",
    "        return json.dumps(slim)",
    "    except Exception:",
    "      pass",
    "  return text",
    "try:",
    "  with urllib.request.urlopen(req, timeout=15, context=ctx) as resp:",
    "    print(json.dumps({'status': resp.status, 'body': trim_body(resp.read().decode('utf-8', 'replace'))}))",
    "except urllib.error.HTTPError as e:",
    "  print(json.dumps({'status': e.code, 'body': e.read().decode('utf-8', 'replace')}))",
  ].join("\n")

  const cleanPath = path.startsWith("/") ? path : `/${path}`
  const inputData = JSON.stringify({
    url: localUrl,
    method,
    key: apiKey,
    body: body ?? null,
    ...(cleanPath === "/api/v2/abilities" && method === "GET" ? { project: "abilities" } : {}),
  })

  const execRes = await proxmoxGuestExec(creds, vmProxmoxId, ["/usr/bin/python3", "-c", relayScript], {
    inputData,
    timeoutMs: 25_000,
  })
  if (!execRes.ok) {
    return { ok: false, status: 0, error: execRes.error || "Caldera guest-agent relay failed." }
  }
  try {
    const outer = JSON.parse(execRes.stdout.trim()) as { status: number; body: string }
    let parsed: unknown = null
    try {
      parsed = outer.body ? JSON.parse(outer.body) : null
    } catch {
      parsed = outer.body
    }
    if (outer.status >= 200 && outer.status < 300) {
      return { ok: true, status: outer.status, data: parsed as T }
    }
    return {
      ok: false,
      status: outer.status,
      error: typeof parsed === "string" ? parsed.slice(0, 300) : JSON.stringify(parsed).slice(0, 300),
    }
  } catch {
    return { ok: false, status: 0, error: `Unreadable Caldera relay response: ${execRes.stdout.slice(0, 200)}` }
  }
}

export async function calderaRequest<T = unknown>(
  slot: ExerciseSlot,
  method: string,
  path: string,
  body?: unknown,
): Promise<CalderaResponse<T>> {
  const target = resolveCalderaTargetForSlot(slot)
  if (!target) {
    return { ok: false, status: 0, error: "Caldera URL and API key are not configured for this slot or control range." }
  }
  let baseUrl: URL
  try {
    baseUrl = validateCalderaUrl(target.url)
  } catch (err) {
    return { ok: false, status: 0, error: err instanceof Error ? err.message : String(err) }
  }

  switch (target.transport) {
    case "ssh_tunnel":
      return calderaRequestViaSshTunnel<T>(baseUrl, target.apiKey, method, path, body)
    case "guest_agent":
      return calderaRequestViaGuestAgent<T>(target.vmProxmoxId, baseUrl, target.apiKey, method, path, body)
    default:
      return calderaRequestDirect<T>(baseUrl, target.apiKey, method, path, body)
  }
}

export async function calderaListAgents(slot: ExerciseSlot): Promise<CalderaResponse<CalderaAgent[]>> {
  return calderaRequest<CalderaAgent[]>(slot, "GET", "/api/v2/agents")
}

export async function calderaListAdversaries(slot: ExerciseSlot): Promise<CalderaResponse<CalderaAdversary[]>> {
  return calderaRequest<CalderaAdversary[]>(slot, "GET", "/api/v2/adversaries")
}

export async function calderaListAbilities(slot: ExerciseSlot): Promise<CalderaResponse<CalderaAbility[]>> {
  return calderaRequest<CalderaAbility[]>(slot, "GET", "/api/v2/abilities")
}

export async function calderaListOperations(slot: ExerciseSlot): Promise<CalderaResponse<CalderaOperation[]>> {
  const res = await calderaRequest<CalderaOperation[]>(slot, "GET", "/api/v2/operations")
  const group = sharedCalderaGroupForSlot(slot)
  if (!group || !res.ok || !Array.isArray(res.data)) return res
  return { ...res, data: res.data.filter((op) => inAgentGroup(op, group)) }
}

async function calderaOperationOutsideSlot(slot: ExerciseSlot, operationId: string): Promise<string | null> {
  const group = sharedCalderaGroupForSlot(slot)
  if (!group) return null
  const op = await calderaGetOperation(slot, operationId)
  if (!op.ok) return op.error || "Could not read Caldera operation."
  return op.data && inAgentGroup(op.data, group) ? null : "That Caldera operation belongs to another team."
}

async function calderaFetchSlotSnapshotViaGuestAgent(
  vmProxmoxId: number | null,
  baseUrl: URL,
  apiKey: string,
): Promise<CalderaSlotSnapshot> {
  if (!vmProxmoxId) {
    return {
      reachable: false,
      error: "Caldera VM Proxmox ID is required for guest_agent Caldera transport.",
      agents: [],
      adversaries: [],
      abilities: [],
      operations: [],
    }
  }
  const creds = resolveExerciseProxmoxCredentials()
  const port = baseUrl.port ? Number(baseUrl.port) : baseUrl.protocol === "https:" ? 443 : 80
  const base = `${baseUrl.protocol}//127.0.0.1:${port}${baseUrl.pathname.replace(/\/$/, "")}`

  // Fetch all 4 Caldera endpoints in ONE guest-agent invocation so loading the Red Effects
  // tab requires 1 Proxmox round-trip (~1s) instead of 4 parallel guest-agent sessions.
  const batchScript = [
    "import base64, json, ssl, sys, urllib.request, urllib.error",
    "cfg = json.loads(sys.stdin.read())",
    "base = cfg['base']",
    "headers = {'KEY': cfg['key'], 'Accept': 'application/json'}",
    "ctx = ssl._create_unverified_context() if base.startswith('https://') else None",
    "def fetch(path):",
    "  req = urllib.request.Request(base + path, headers=headers, method='GET')",
    "  try:",
    "    with urllib.request.urlopen(req, timeout=12, context=ctx) as resp:",
    "      return resp.status, json.loads(resp.read().decode('utf-8', 'replace') or 'null'), None",
    "  except urllib.error.HTTPError as e:",
    "    return e.code, None, e.read().decode('utf-8', 'replace')[:240]",
    "  except Exception as e:",
    "    return 0, None, str(e)[:240]",
    "def decode_cmd(raw):",
    "  if not isinstance(raw, str) or not raw:",
    "    return ''",
    "  try:",
    "    dec = base64.b64decode(raw, validate=True).decode('utf-8')",
    "    if all(ch.isprintable() or ch in '\\r\\n\\t' for ch in dec):",
    "      return dec[:240]",
    "  except Exception:",
    "    pass",
    "  return raw[:240]",
    "s_ag, agents, e_ag = fetch('/api/v2/agents')",
    "if s_ag < 200 or s_ag >= 300:",
    "  print(json.dumps({'reachable': False, 'error': e_ag or f'HTTP {s_ag}', 'agents': [], 'adversaries': [], 'abilities': [], 'operations': []}))",
    "  sys.exit(0)",
    "s_adv, advs, e_adv = fetch('/api/v2/adversaries')",
    "s_ab, abs_raw, e_ab = fetch('/api/v2/abilities')",
    "s_op, ops_raw, e_op = fetch('/api/v2/operations')",
    "slim_abs = []",
    "if isinstance(abs_raw, list):",
    "  for a in abs_raw:",
    "    if not isinstance(a, dict): continue",
    "    plats = sorted({e.get('platform') for e in (a.get('executors') or []) if isinstance(e, dict) and e.get('platform')})",
    "    slim_abs.append({'ability_id': a.get('ability_id'), 'name': a.get('name'), 'tactic': a.get('tactic'), 'technique_id': a.get('technique_id'), 'technique_name': a.get('technique_name'), 'description': (a.get('description') or '')[:160], 'platforms': plats})",
    "slim_ops = []",
    "if isinstance(ops_raw, list):",
    `  for o in ops_raw[-${CALDERA_SNAPSHOT_MAX_OPERATIONS}:]:`,
    "    if not isinstance(o, dict): continue",
    "    chain = []",
    "    for lk in (o.get('chain') or [])[-40:]:",
    "      if not isinstance(lk, dict): continue",
    "      ab = lk.get('ability') if isinstance(lk.get('ability'), dict) else {}",
    "      chain.append({'id': lk.get('id'), 'paw': lk.get('paw'), 'status': lk.get('status'), 'decide': lk.get('decide'), 'finish': lk.get('finish'), 'host': lk.get('host'), 'command': decode_cmd(lk.get('command')), 'ability': {'ability_id': ab.get('ability_id'), 'name': ab.get('name'), 'tactic': ab.get('tactic'), 'technique_id': ab.get('technique_id')}})",
    "    adv = o.get('adversary') if isinstance(o.get('adversary'), dict) else {}",
    "    slim_ops.append({'id': o.get('id'), 'name': o.get('name'), 'state': o.get('state'), 'autonomous': o.get('autonomous'), 'group': o.get('group'), 'start': o.get('start'), 'adversary': {'adversary_id': adv.get('adversary_id'), 'name': adv.get('name')}, 'chain': chain})",
    "slim_advs = [{'adversary_id': x.get('adversary_id'), 'name': x.get('name'), 'description': (x.get('description') or '')[:160]} for x in (advs or []) if isinstance(x, dict)] if isinstance(advs, list) else []",
    "err = e_op or e_adv or e_ab or None",
    "print(json.dumps({'reachable': True, 'error': err, 'agents': agents if isinstance(agents, list) else [], 'adversaries': slim_advs, 'abilities': slim_abs, 'operations': slim_ops}))",
  ].join("\n")

  const execRes = await proxmoxGuestExec(creds, vmProxmoxId, ["/usr/bin/python3", "-c", batchScript], {
    inputData: JSON.stringify({ base, key: apiKey }),
    timeoutMs: 25_000,
  })
  if (!execRes.ok) {
    return {
      reachable: false,
      error: execRes.error || "Caldera guest-agent snapshot failed.",
      agents: [],
      adversaries: [],
      abilities: [],
      operations: [],
    }
  }
  try {
    const parsed = JSON.parse(execRes.stdout.trim()) as Partial<CalderaSlotSnapshot>
    return {
      reachable: Boolean(parsed.reachable),
      error: typeof parsed.error === "string" && parsed.error ? parsed.error : null,
      agents: Array.isArray(parsed.agents) ? parsed.agents : [],
      adversaries: Array.isArray(parsed.adversaries) ? parsed.adversaries : [],
      abilities: normalizeAbilities(parsed.abilities),
      operations: Array.isArray(parsed.operations) ? parsed.operations : [],
    }
  } catch {
    return {
      reachable: false,
      error: `Unreadable Caldera snapshot: ${execRes.stdout.slice(0, 200)}`,
      agents: [],
      adversaries: [],
      abilities: [],
      operations: [],
    }
  }
}

export async function calderaFetchSlotSnapshot(
  slot: ExerciseSlot,
  opts?: { bypassCache?: boolean },
): Promise<CalderaSlotSnapshot> {
  const target = resolveCalderaTargetForSlot(slot)
  if (!target) {
    return {
      reachable: false,
      error: "Caldera URL and API key are not configured for this slot or control range.",
      agents: [],
      adversaries: [],
      abilities: [],
      operations: [],
    }
  }
  const cacheKey = target.cacheKey
  if (!opts?.bypassCache) {
    const cached = calderaSnapshotCache.get(cacheKey)
    if (cached && Date.now() - cached.at < CALDERA_SNAPSHOT_CACHE_TTL_MS) {
      return scopeSnapshotToSlot(slot, cached.snapshot)
    }
    const running = calderaSnapshotInflight.get(cacheKey)
    if (running) return scopeSnapshotToSlot(slot, await running)
  }

  let baseUrl: URL
  try {
    baseUrl = validateCalderaUrl(target.url)
  } catch (err) {
    return {
      reachable: false,
      error: err instanceof Error ? err.message : String(err),
      agents: [],
      adversaries: [],
      abilities: [],
      operations: [],
    }
  }

  const generation = calderaSnapshotGeneration
  const work = readCalderaSnapshot(slot, target, baseUrl).then((snapshot) => {
    if (snapshot.reachable && generation === calderaSnapshotGeneration) {
      calderaSnapshotCache.set(cacheKey, { at: Date.now(), snapshot })
    }
    return snapshot
  })
  calderaSnapshotInflight.set(cacheKey, work)
  try {
    return scopeSnapshotToSlot(slot, await work)
  } finally {
    if (calderaSnapshotInflight.get(cacheKey) === work) calderaSnapshotInflight.delete(cacheKey)
  }
}

async function readCalderaSnapshot(
  slot: ExerciseSlot,
  target: NonNullable<ReturnType<typeof resolveCalderaTargetForSlot>>,
  baseUrl: URL,
): Promise<CalderaSlotSnapshot> {
  let snapshot: CalderaSlotSnapshot
  if (target.transport === "guest_agent") {
    snapshot = await calderaFetchSlotSnapshotViaGuestAgent(target.vmProxmoxId, baseUrl, target.apiKey)
  } else {
    const [agentsRes, advRes, abRes, opsRes] = await Promise.all([
      calderaListAgents(slot),
      calderaListAdversaries(slot),
      calderaListAbilities(slot),
      calderaRequest<CalderaOperation[]>(slot, "GET", "/api/v2/operations"),
    ])
    const firstErr =
      (!agentsRes.ok && agentsRes.error) ||
      (!opsRes.ok && opsRes.error) ||
      (!advRes.ok && advRes.error) ||
      null
    snapshot = {
      reachable: agentsRes.ok,
      error: firstErr || null,
      agents: agentsRes.ok && Array.isArray(agentsRes.data) ? agentsRes.data : [],
      adversaries: advRes.ok && Array.isArray(advRes.data) ? advRes.data : [],
      abilities: abRes.ok ? normalizeAbilities(abRes.data) : [],
      operations: opsRes.ok && Array.isArray(opsRes.data) ? opsRes.data.slice(-CALDERA_SNAPSHOT_MAX_OPERATIONS) : [],
    }
  }

  return snapshot
}

/**
 * Fetch and decode execution output (`stdout`, `stderr`, `exit_code`) for an
 * executed Caldera operation link (`GET /api/v2/operations/{op}/links/{link}/result`).
 */
export async function calderaGetLinkResult(
  slot: ExerciseSlot,
  operationId: string,
  linkId: string,
): Promise<CalderaLinkOutput> {
  const outside = await calderaOperationOutsideSlot(slot, operationId)
  if (outside) {
    return { ok: false, stdout: "", stderr: "", exitCode: null, raw: "", error: outside }
  }
  const res = await calderaRequest<{
    link?: { status?: number; output?: string }
    result?: string
  }>(
    slot,
    "GET",
    `/api/v2/operations/${encodeURIComponent(operationId)}/links/${encodeURIComponent(linkId)}/result`,
  )
  if (!res.ok) {
    return {
      ok: false,
      stdout: "",
      stderr: "",
      exitCode: null,
      raw: "",
      error: res.error || "Could not fetch Caldera link result.",
    }
  }
  const encoded = typeof res.data?.result === "string" ? res.data.result : ""
  if (!encoded) {
    return {
      ok: true,
      stdout: "",
      stderr: "",
      exitCode: typeof res.data?.link?.status === "number" ? res.data.link.status : null,
      raw: "",
    }
  }
  let decoded = encoded
  try {
    decoded = Buffer.from(encoded, "base64").toString("utf8")
  } catch {
    // keep raw string
  }
  const MAX_LEN = 65_536
  try {
    const parsed = JSON.parse(decoded) as { stdout?: unknown; stderr?: unknown; exit_code?: unknown }
    if (parsed && typeof parsed === "object" && ("stdout" in parsed || "stderr" in parsed || "exit_code" in parsed)) {
      const stdout = typeof parsed.stdout === "string" ? parsed.stdout.slice(0, MAX_LEN) : ""
      const stderr = typeof parsed.stderr === "string" ? parsed.stderr.slice(0, MAX_LEN) : ""
      const exitCode =
        typeof parsed.exit_code === "number"
          ? parsed.exit_code
          : typeof parsed.exit_code === "string" && parsed.exit_code.trim() !== "" && Number.isFinite(Number(parsed.exit_code))
            ? Number(parsed.exit_code)
            : typeof res.data?.link?.status === "number"
              ? res.data.link.status
              : null
      return { ok: true, stdout, stderr, exitCode, raw: decoded.slice(0, MAX_LEN) }
    }
  } catch {
    // Plain text output rather than JSON envelope
  }
  return {
    ok: true,
    stdout: decoded.slice(0, MAX_LEN),
    stderr: "",
    exitCode: typeof res.data?.link?.status === "number" ? res.data.link.status : null,
    raw: decoded.slice(0, MAX_LEN),
  }
}

export async function calderaGetOperation(
  slot: ExerciseSlot,
  operationId: string,
): Promise<CalderaResponse<CalderaOperation>> {
  return calderaRequest<CalderaOperation>(slot, "GET", `/api/v2/operations/${encodeURIComponent(operationId)}`)
}

/**
 * Start a Caldera operation strictly in MANUAL approval mode (`autonomous: 0`)
 * so every single ATT&CK step pauses for White Cell approval in LUX.
 */
export async function calderaCreateManualOperation(
  slot: ExerciseSlot,
  input: { name: string; adversaryId: string; group?: string },
): Promise<CalderaResponse<CalderaOperation>> {
  return calderaRequest<CalderaOperation>(slot, "POST", "/api/v2/operations", {
    name: input.name,
    adversary: { adversary_id: input.adversaryId },
    group: sharedCalderaGroupForSlot(slot) ?? input.group ?? "",
    autonomous: 0,
    state: "running",
    auto_close: false,
    jitter: "2/8",
  })
}

/**
 * Approve (`status: -3`, Caldera EXECUTE) or discard/reject (`status: -2`,
 * Caldera DISCARD) a single paused link in a manual-mode Caldera operation.
 */
export async function calderaDecideLink(
  slot: ExerciseSlot,
  operationId: string,
  linkId: string,
  decision: "approve" | "discard",
): Promise<CalderaResponse<CalderaLink>> {
  const status = decision === "approve" ? -3 : -2
  return calderaRequest<CalderaLink>(
    slot,
    "PATCH",
    `/api/v2/operations/${encodeURIComponent(operationId)}/links/${encodeURIComponent(linkId)}`,
    { status },
  )
}

/**
 * Resolve and submit a single ability link inside the Caldera VM over localhost HTTP.
 * Avoids pulling the full `/potential-links/{paw}` payload (often >1 MiB on Windows
 * agents with Stockpile + Atomic Red Team) across Proxmox QEMU guest-agent's stdout cap.
 */
async function calderaAddPotentialLinkViaGuestAgent(
  vmProxmoxId: number | null,
  baseUrl: URL,
  apiKey: string,
  operationId: string,
  paw: string,
  abilityId: string,
): Promise<CalderaResponse<CalderaLink>> {
  if (!vmProxmoxId) {
    return {
      ok: false,
      status: 0,
      error: "Caldera VM Proxmox ID is required for guest_agent Caldera transport.",
    }
  }
  const creds = resolveExerciseProxmoxCredentials()
  const port = baseUrl.port ? Number(baseUrl.port) : baseUrl.protocol === "https:" ? 443 : 80
  const base = `${baseUrl.protocol}//127.0.0.1:${port}${baseUrl.pathname.replace(/\/$/, "")}`

  const script = [
    "import json, ssl, sys, urllib.error, urllib.parse, urllib.request",
    "cfg = json.loads(sys.stdin.read())",
    "base = cfg['base']",
    "op = urllib.parse.quote(cfg['op'], safe='')",
    "paw = urllib.parse.quote(cfg['paw'], safe='')",
    "ab_id = cfg['ability_id']",
    "headers = {'KEY': cfg['key'], 'Content-Type': 'application/json', 'Accept': 'application/json'}",
    "ctx = ssl._create_unverified_context() if base.startswith('https://') else None",
    "def call(method, path, body=None):",
    "  data = json.dumps(body).encode('utf-8') if body is not None else None",
    "  req = urllib.request.Request(base + path, data=data, headers=headers, method=method)",
    "  try:",
    "    with urllib.request.urlopen(req, timeout=20, context=ctx) as resp:",
    "      txt = resp.read().decode('utf-8', 'replace')",
    "      return resp.status, (json.loads(txt) if txt else None), None",
    "  except urllib.error.HTTPError as e:",
    "    return e.code, None, e.read().decode('utf-8', 'replace')[:400]",
    "  except Exception as e:",
    "    return 0, None, str(e)[:400]",
    "def emit(status, data=None, err=None):",
    "  print(json.dumps({'status': status, 'data': data, 'error': err}))",
    "  sys.exit(0)",
    "payload = None",
    "st_pl, links, _ = call('GET', f'/api/v2/operations/{op}/potential-links/{paw}')",
    "if 200 <= st_pl < 300 and isinstance(links, list):",
    "  for item in links:",
    "    if isinstance(item, dict) and isinstance(item.get('ability'), dict) and item['ability'].get('ability_id') == ab_id:",
    "      payload = item",
    "      break",
    "if payload is None:",
    "  st_ab, ab, e_ab = call('GET', f'/api/v2/abilities/{urllib.parse.quote(ab_id, safe=\"\")}')",
    "  st_ag, ag, e_ag = call('GET', f'/api/v2/agents/{paw}')",
    "  if 200 <= st_ab < 300 and isinstance(ab, dict) and 200 <= st_ag < 300 and isinstance(ag, dict):",
    "    plat = (ag.get('platform') or '').lower()",
    "    ag_execs = [str(x).lower() for x in (ag.get('executors') or [])]",
    "    chosen = None",
    "    for ex in (ab.get('executors') or []):",
    "      if isinstance(ex, dict) and (ex.get('platform') or '').lower() == plat and (ex.get('name') or '').lower() in ag_execs:",
    "        chosen = ex",
    "        break",
    "    if chosen is not None:",
    "      payload = {'paw': cfg['paw'], 'ability': {'ability_id': ab_id}, 'executor': chosen}",
    "    else:",
    "      avail = sorted({f\"{e.get('platform')}:{e.get('name')}\" for e in (ab.get('executors') or []) if isinstance(e, dict)})",
    "      emit(400, None, f\"Caldera agent {cfg['paw']} ({plat}, executors={','.join(ag_execs)}) has no compatible executor for ability {ab_id} (available: {', '.join(avail)})\")",
    "  else:",
    "    emit(400, None, e_ab or e_ag or f\"Caldera agent {cfg['paw']} has no compatible executor for ability {ab_id}.\")",
    "st_post, created, err_post = call('POST', f'/api/v2/operations/{op}/potential-links', payload)",
    "if 200 <= st_post < 300 and isinstance(created, dict):",
    "  slim = {'id': created.get('id'), 'paw': created.get('paw'), 'status': created.get('status'), 'host': created.get('host')}",
    "  emit(st_post, slim, None)",
    "emit(st_post, None, err_post or f'Caldera returned HTTP {st_post}')",
  ].join("\n")

  const execRes = await proxmoxGuestExec(creds, vmProxmoxId, ["/usr/bin/python3", "-c", script], {
    inputData: JSON.stringify({ base, key: apiKey, op: operationId, paw, ability_id: abilityId }),
    timeoutMs: 30_000,
  })
  if (!execRes.ok) {
    return { ok: false, status: 0, error: execRes.error || "Caldera guest-agent potential-link relay failed." }
  }
  try {
    const parsed = JSON.parse(execRes.stdout.trim()) as { status?: number; data?: CalderaLink | null; error?: string | null }
    const status = typeof parsed.status === "number" ? parsed.status : 0
    if (status >= 200 && status < 300 && parsed.data) {
      return { ok: true, status, data: parsed.data }
    }
    return { ok: false, status, error: parsed.error || `Caldera returned HTTP ${status}` }
  } catch {
    return { ok: false, status: 0, error: `Unreadable Caldera potential-link response: ${execRes.stdout.slice(0, 200)}` }
  }
}

/**
 * Add a specific ability link to an operation on a specific target agent `paw`.
 * On `guest_agent` transport, resolves and posts the matching potential link inside the
 * Caldera VM so large Windows ability catalogs never exceed Proxmox's guest-agent stdout cap.
 * On direct/SSH transports, falls back to resolving the full potential link when Caldera 5.x
 * rejects the minimal payload.
 */
export async function calderaAddPotentialLink(
  slot: ExerciseSlot,
  operationId: string,
  paw: string,
  abilityId: string,
): Promise<CalderaResponse<CalderaLink>> {
  const target = resolveCalderaTargetForSlot(slot)
  if (target?.transport === "guest_agent") {
    let baseUrl: URL
    try {
      baseUrl = validateCalderaUrl(target.url)
    } catch (err) {
      return { ok: false, status: 0, error: err instanceof Error ? err.message : String(err) }
    }
    return calderaAddPotentialLinkViaGuestAgent(
      target.vmProxmoxId,
      baseUrl,
      target.apiKey,
      operationId,
      paw,
      abilityId,
    )
  }

  const direct = await calderaRequest<CalderaLink>(
    slot,
    "POST",
    `/api/v2/operations/${encodeURIComponent(operationId)}/potential-links`,
    {
      paw,
      ability: { ability_id: abilityId },
    },
  )
  if (direct.ok || (direct.status !== 400 && direct.status !== 422 && direct.status !== 500)) {
    return direct
  }
  const available = await calderaRequest<Array<Record<string, unknown>>>(
    slot,
    "GET",
    `/api/v2/operations/${encodeURIComponent(operationId)}/potential-links/${encodeURIComponent(paw)}`,
  )
  let matched: Record<string, unknown> | undefined
  if (available.ok && Array.isArray(available.data)) {
    matched = available.data.find((item) => {
      const ab = item?.ability as { ability_id?: string } | undefined
      return ab?.ability_id === abilityId
    })
  }
  if (!matched) {
    const [abRes, agRes] = await Promise.all([
      calderaRequest<CalderaAbility>(slot, "GET", `/api/v2/abilities/${encodeURIComponent(abilityId)}`),
      calderaRequest<CalderaAgent>(slot, "GET", `/api/v2/agents/${encodeURIComponent(paw)}`),
    ])
    if (abRes.ok && abRes.data && agRes.ok && agRes.data) {
      const plat = (agRes.data.platform || "").toLowerCase()
      const agExecs = new Set((agRes.data.executors || []).map((e) => e.toLowerCase()))
      const chosen = (abRes.data.executors || []).find(
        (ex) => (ex.platform || "").toLowerCase() === plat && agExecs.has((ex.name || "").toLowerCase()),
      )
      if (chosen) {
        matched = { paw, ability: { ability_id: abilityId }, executor: chosen }
      }
    }
  }
  if (!matched) {
    return {
      ok: false,
      status: 400,
      error: `Caldera agent ${paw} has no compatible executor for ability ${abilityId}.`,
    }
  }
  return calderaRequest<CalderaLink>(
    slot,
    "POST",
    `/api/v2/operations/${encodeURIComponent(operationId)}/potential-links`,
    matched,
  )
}

/** Kill switch: immediately stop a Caldera operation (`cleanup` -> `finished`). */
export async function calderaKillOperation(
  slot: ExerciseSlot,
  operationId: string,
): Promise<CalderaResponse<CalderaOperation>> {
  const outside = await calderaOperationOutsideSlot(slot, operationId)
  if (outside) return { ok: false, status: 403, error: outside }
  const res = await calderaRequest<CalderaOperation>(
    slot,
    "PATCH",
    `/api/v2/operations/${encodeURIComponent(operationId)}`,
    { state: "cleanup" },
  )
  if (res.ok) return res
  return calderaRequest<CalderaOperation>(
    slot,
    "PATCH",
    `/api/v2/operations/${encodeURIComponent(operationId)}`,
    { state: "finished" },
  )
}

export async function calderaKillAllOperations(
  slot: ExerciseSlot,
): Promise<{ ok: boolean; killed: string[]; errors: string[] }> {
  const ops = await calderaListOperations(slot)
  if (!ops.ok || !Array.isArray(ops.data)) {
    return { ok: false, killed: [], errors: [ops.error || "Could not list Caldera operations."] }
  }
  const active = ops.data.filter((op) => op.state !== "finished" && op.state !== "cleanup")
  const killed: string[] = []
  const errors: string[] = []
  for (const op of active) {
    const res = await calderaKillOperation(slot, op.id)
    if (res.ok) killed.push(op.id)
    else errors.push(`${op.id}: ${res.error || "failed"}`)
  }
  return { ok: errors.length === 0, killed, errors }
}

/**
 * Dispatch an approved LUX exercise effect to the slot's Caldera server when
 * Caldera metadata is present and the slot is connected.
 * Never called for pending or rejected effects.
 */
export async function dispatchApprovedEffectToCaldera(
  effect: ExerciseEffect,
  slot: ExerciseSlot | null,
): Promise<{
  dispatchedViaCaldera: boolean
  calderaOperationId?: string
  calderaLinkId?: string
  error?: string
}> {
  if (!slot || !resolveCalderaTargetForSlot(slot)) {
    return { dispatchedViaCaldera: false }
  }

  // Case 1: Approving an existing paused link in an active manual Caldera operation
  if (effect.calderaOperationId && effect.calderaLinkId) {
    const res = await calderaDecideLink(slot, effect.calderaOperationId, effect.calderaLinkId, "approve")
    if (!res.ok) {
      return { dispatchedViaCaldera: true, error: res.error || "Caldera failed to approve link." }
    }
    return {
      dispatchedViaCaldera: true,
      calderaOperationId: effect.calderaOperationId,
      calderaLinkId: effect.calderaLinkId,
    }
  }

  // Case 2: Starting a manual-mode operation for a chosen adversary profile
  if (effect.calderaAdversaryId) {
    const created = await calderaCreateManualOperation(slot, {
      name: `LUX-${effect.label.slice(0, 32)}-${Date.now().toString(36)}`,
      adversaryId: effect.calderaAdversaryId,
    })
    if (!created.ok || !created.data?.id) {
      return { dispatchedViaCaldera: true, error: created.error || "Caldera failed to create operation." }
    }
    return {
      dispatchedViaCaldera: true,
      calderaOperationId: created.data.id,
    }
  }

  // Case 3: Dispatching a single ability against a target Sandcat agent paw
  if (effect.calderaAbilityId && effect.calderaAgentPaw) {
    let opId = effect.calderaOperationId || ""
    if (!opId) {
      const ops = await calderaListOperations(slot)
      const running = ops.ok && Array.isArray(ops.data) ? ops.data.find((o) => o.state === "running") : undefined
      if (running) {
        opId = running.id
      } else {
        const created = await calderaCreateManualOperation(slot, {
          name: `LUX-AdHoc-${slot.rangeId}-${Date.now().toString(36)}`,
          adversaryId: "ad-hoc",
        })
        if (!created.ok || !created.data?.id) {
          return { dispatchedViaCaldera: true, error: created.error || "Caldera failed to open ad-hoc operation." }
        }
        opId = created.data.id
      }
    }
    const added = await calderaAddPotentialLink(slot, opId, effect.calderaAgentPaw, effect.calderaAbilityId)
    if (!added.ok || !added.data?.id) {
      return { dispatchedViaCaldera: true, error: added.error || "Caldera failed to submit ability link." }
    }
    if (added.data.status === undefined || added.data.status === -1) {
      const approved = await calderaDecideLink(slot, opId, added.data.id, "approve")
      if (!approved.ok) {
        return { dispatchedViaCaldera: true, error: approved.error || "Caldera failed to approve ability link." }
      }
    }
    return {
      dispatchedViaCaldera: true,
      calderaOperationId: opId,
      calderaLinkId: added.data.id,
    }
  }

  return { dispatchedViaCaldera: false }
}
