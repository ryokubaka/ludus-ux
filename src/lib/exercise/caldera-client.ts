import "server-only"

import http from "http"
import https from "https"
import { Client as SSHClient, type ConnectConfig } from "ssh2"
import { ludusFetch } from "@/lib/ludus/ludus-fetch"
import { recoverControlCalderaKey } from "@/lib/exercise/caldera-key"
import { execRelay, PY_EMIT } from "@/lib/exercise/caldera-relay"
import { resolveExerciseProxmoxCredentials } from "@/lib/exercise/service-auth"
import { findVmForHost, vmMatchesHost } from "@/lib/exercise/effect-targets"
import {
  getExerciseControlCalderaApiKey,
  getExerciseRecord,
  getExerciseSlotCalderaApiKey,
  getExerciseVmByProxmoxId,
  listExerciseVms,
  recordEffectCalderaState,
} from "@/lib/exercise/store"
import {
  effectUsesCaldera,
  type ExerciseCalderaTransport,
  type ExerciseEffect,
  type ExerciseSlot,
  type ExerciseVm,
} from "@/lib/exercise/types"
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
  executors?: CalderaExecutor[]
}

export interface CalderaExecutor {
  platform?: string
  name?: string
  command?: string
  cleanup?: string[]
  [key: string]: unknown
}

export interface CalderaLink {
  id: string
  paw: string
  status: number
  ability?: { ability_id?: string; name?: string; tactic?: string; technique_id?: string }
  command?: string
  collect?: string | null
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

/** Abilities and adversaries rarely change, so polls reload only agents and operations. */
const CALDERA_CATALOG_CACHE_TTL_MS = 10 * 60_000
type CalderaCatalog = { adversaries: CalderaAdversary[]; abilities: CalderaAbility[] }
const calderaCatalogCache = new Map<string, { at: number } & CalderaCatalog>()

export function invalidateCalderaSlotSnapshotCache(slotOrExerciseId?: string): void {
  calderaSnapshotGeneration++
  calderaSnapshotInflight.clear()
  if (!slotOrExerciseId) {
    calderaSnapshotCache.clear()
    calderaCatalogCache.clear()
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
const FINISHED_STATES = new Set(["finished", "cleanup", "out_of_time"])

export function isCalderaOperationActive(op: Pick<CalderaOperation, "state">): boolean {
  return !FINISHED_STATES.has(op.state)
}

/** Caldera lists operations by name. Put the oldest first. */
function byStart(ops: CalderaOperation[]): CalderaOperation[] {
  return [...ops].sort((x, y) => (x.start || "").localeCompare(y.start || ""))
}

/** Every active operation plus the newest finished ones of each agent group. */
function trimOperations(unsorted: CalderaOperation[]): CalderaOperation[] {
  const ops = byStart(unsorted)
  const kept = new Map<string, number>()
  const out: CalderaOperation[] = []
  for (let i = ops.length - 1; i >= 0; i--) {
    const op = ops[i]!
    const group = (op.group || "").toLowerCase()
    const count = kept.get(group) ?? 0
    if (count < CALDERA_SNAPSHOT_MAX_OPERATIONS || isCalderaOperationActive(op)) {
      kept.set(group, count + 1)
      out.unshift(op)
    }
  }
  return out
}

/** Python shared by the guest relays: keep only the operation fields LUX reads. */
const PY_SLIM_OPS = [
  "def slim_link(lk, limit=4000):",
  "  ab = lk.get('ability') if isinstance(lk.get('ability'), dict) else {}",
  "  cmd = lk.get('plaintext_command') or lk.get('command') or ''",
  "  return {'id': lk.get('id'), 'paw': lk.get('paw'), 'status': lk.get('status'), 'collect': lk.get('collect'), 'decide': lk.get('decide'), 'finish': lk.get('finish'), 'host': lk.get('host'), 'command': str(cmd)[:limit], 'ability': {'ability_id': ab.get('ability_id'), 'name': ab.get('name'), 'tactic': ab.get('tactic'), 'technique_id': ab.get('technique_id')}}",
  "def slim_op(o, limit=4000, tail=200):",
  "  adv = o.get('adversary') if isinstance(o.get('adversary'), dict) else {}",
  "  chain = [slim_link(lk, limit) for lk in (o.get('chain') or [])[-tail:] if isinstance(lk, dict)]",
  "  return {'id': o.get('id'), 'name': o.get('name'), 'state': o.get('state'), 'autonomous': o.get('autonomous'), 'group': o.get('group'), 'start': o.get('start'), 'adversary': {'adversary_id': adv.get('adversary_id'), 'name': adv.get('name')}, 'chain': chain}",
  "def trim_ops(ops, group=None, limit=4000, tail=200):",
  "  kept, out = {}, []",
  "  for o in reversed(sorted([o for o in ops if isinstance(o, dict)], key=lambda o: o.get('start') or '')):",
  "    g = (o.get('group') or '').lower()",
  "    if group and g != group: continue",
  "    n = kept.get(g, 0)",
  `    if n < ${CALDERA_SNAPSHOT_MAX_OPERATIONS} or o.get('state') not in ('finished', 'cleanup', 'out_of_time'):`,
  "      kept[g] = n + 1",
  "      out.append(slim_op(o, limit, tail))",
  "  return out[::-1]",
]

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
    if (res.status === 403) {
      return {
        ok: false,
        status: 403,
        error:
          "The Caldera server refused a direct connection from LUX (HTTP 403). Its proxy admits the API only from trusted addresses. " +
          "Switch the Caldera connection to guest agent or SSH tunnel, or add this LUX host's address to ludus_caldera_admin_cidrs and redeploy the Control Zone.",
      }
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
  group?: string | null,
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
    ...PY_EMIT,
    ...PY_SLIM_OPS,
    "def trim_body(text):",
    "  if req_data.get('project') in ('operations', 'operation'):",
    "    try:",
    "      items = json.loads(text)",
    "      if isinstance(items, list): return json.dumps(trim_ops(items, req_data.get('group'), 1000, 60))",
    "      if isinstance(items, dict): return json.dumps(slim_op(items))",
    "    except Exception:",
    "      pass",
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
    "    emit({'status': resp.status, 'body': trim_body(resp.read().decode('utf-8', 'replace'))})",
    "except urllib.error.HTTPError as e:",
    "  emit({'status': e.code, 'body': e.read().decode('utf-8', 'replace')})",
  ].join("\n")

  const cleanPath = path.startsWith("/") ? path : `/${path}`
  const inputData = JSON.stringify({
    url: localUrl,
    method,
    key: apiKey,
    body: body ?? null,
    ...(cleanPath === "/api/v2/abilities" && method === "GET" ? { project: "abilities" } : {}),
    ...(cleanPath === "/api/v2/operations" && method === "GET" ? { project: "operations", group } : {}),
    ...(/^\/api\/v2\/operations(\/[^/]+)?$/.test(cleanPath) && !(cleanPath === "/api/v2/operations" && method === "GET")
      ? { project: "operation" }
      : {}),
  })

  const execRes = await execRelay(creds, vmProxmoxId, relayScript, {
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

  const res = await sendCalderaRequest<T>(slot, target, baseUrl, target.apiKey, method, path, body)
  if (res.status !== 401) return res
  // Caldera refuses a bad key before acting, so sending again is safe.
  const fresh = await recoverKey(slot, target)
  return fresh ? sendCalderaRequest<T>(slot, target, baseUrl, fresh, method, path, body) : res
}

async function recoverKey(slot: ExerciseSlot, target: ResolvedCalderaTarget): Promise<string | null> {
  if (target.source !== "control_range") return null
  const fresh = await recoverControlCalderaKey(slot.exerciseId, target.apiKey).catch(() => null)
  if (fresh) invalidateCalderaSlotSnapshotCache(slot.exerciseId)
  return fresh
}

function sendCalderaRequest<T>(
  slot: ExerciseSlot,
  target: ResolvedCalderaTarget,
  baseUrl: URL,
  apiKey: string,
  method: string,
  path: string,
  body?: unknown,
): Promise<CalderaResponse<T>> {
  switch (target.transport) {
    case "ssh_tunnel":
      return calderaRequestViaSshTunnel<T>(baseUrl, apiKey, method, path, body)
    case "guest_agent":
      return calderaRequestViaGuestAgent<T>(
        target.vmProxmoxId,
        baseUrl,
        apiKey,
        method,
        path,
        body,
        target.source === "control_range" ? calderaSlotAgentGroup(slot) : null,
      )
    default:
      return calderaRequestDirect<T>(baseUrl, apiKey, method, path, body)
  }
}

/** Agents that belong to this team. */
export async function calderaListAgents(slot: ExerciseSlot): Promise<CalderaResponse<CalderaAgent[]>> {
  const res = await calderaRequest<CalderaAgent[]>(slot, "GET", "/api/v2/agents")
  const group = sharedCalderaGroupForSlot(slot)
  if (!group || !res.ok || !Array.isArray(res.data)) return res
  return { ...res, data: res.data.filter((agent) => inAgentGroup(agent, group)) }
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
  if (!res.ok || !Array.isArray(res.data)) return res
  const ops = byStart(res.data)
  return { ...res, data: group ? ops.filter((op) => inAgentGroup(op, group)) : ops }
}

async function calderaOperationOutsideSlot(slot: ExerciseSlot, operationId: string): Promise<string | null> {
  const group = sharedCalderaGroupForSlot(slot)
  if (!group) return null
  const op = await calderaGetOperation(slot, operationId)
  if (!op.ok) return op.error || "Could not read Caldera operation."
  return op.data && inAgentGroup(op.data, group) ? null : "That Caldera operation belongs to another team."
}

/** One operation, refused when it belongs to another team. */
export async function calderaGetSlotOperation(
  slot: ExerciseSlot,
  operationId: string,
): Promise<CalderaResponse<CalderaOperation>> {
  const op = await calderaGetOperation(slot, operationId)
  if (!op.ok) return op
  if (!op.data || typeof op.data !== "object") return { ok: false, status: 404, error: "Caldera operation not found." }
  const group = sharedCalderaGroupForSlot(slot)
  if (group && !inAgentGroup(op.data, group)) {
    return { ok: false, status: 403, error: "That Caldera operation belongs to another team." }
  }
  return op
}

async function calderaFetchSlotSnapshotViaGuestAgent(
  vmProxmoxId: number | null,
  baseUrl: URL,
  apiKey: string,
  withCatalog: boolean,
): Promise<CalderaSlotSnapshot & { keyRejected?: boolean }> {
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
    ...PY_EMIT,
    ...PY_SLIM_OPS,
    "s_ag, agents, e_ag = fetch('/api/v2/agents')",
    "if s_ag < 200 or s_ag >= 300:",
    "  emit({'reachable': False, 'status': s_ag, 'error': e_ag or f'HTTP {s_ag}', 'agents': [], 'adversaries': [], 'abilities': [], 'operations': []})",
    "  sys.exit(0)",
    "s_adv, advs, e_adv = fetch('/api/v2/adversaries') if cfg.get('catalog') else (200, [], None)",
    "s_ab, abs_raw, e_ab = fetch('/api/v2/abilities') if cfg.get('catalog') else (200, [], None)",
    "s_op, ops_raw, e_op = fetch('/api/v2/operations')",
    "slim_abs = []",
    "if isinstance(abs_raw, list):",
    "  for a in abs_raw:",
    "    if not isinstance(a, dict): continue",
    "    plats = sorted({e.get('platform') for e in (a.get('executors') or []) if isinstance(e, dict) and e.get('platform')})",
    "    slim_abs.append({'ability_id': a.get('ability_id'), 'name': a.get('name'), 'tactic': a.get('tactic'), 'technique_id': a.get('technique_id'), 'technique_name': a.get('technique_name'), 'description': (a.get('description') or '')[:160], 'platforms': plats})",
    "slim_ops = trim_ops(ops_raw, None, 240, 40) if isinstance(ops_raw, list) else []",
    "slim_advs = [{'adversary_id': x.get('adversary_id'), 'name': x.get('name'), 'description': (x.get('description') or '')[:160]} for x in (advs or []) if isinstance(x, dict)] if isinstance(advs, list) else []",
    "err = e_op or e_adv or e_ab or None",
    "emit({'reachable': True, 'error': err, 'agents': agents if isinstance(agents, list) else [], 'adversaries': slim_advs, 'abilities': slim_abs, 'operations': slim_ops})",
  ].join("\n")

  const execRes = await execRelay(creds, vmProxmoxId, batchScript, {
    inputData: JSON.stringify({ base, key: apiKey, catalog: withCatalog }),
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
    const parsed = JSON.parse(execRes.stdout.trim()) as Partial<CalderaSlotSnapshot> & { status?: number }
    return {
      ...(parsed.status === 401 ? { keyRejected: true } : {}),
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
  const cachedCatalog = calderaCatalogCache.get(cacheKey)
  const catalog =
    !opts?.bypassCache && cachedCatalog && Date.now() - cachedCatalog.at < CALDERA_CATALOG_CACHE_TTL_MS
      ? cachedCatalog
      : null
  const work = readCalderaSnapshot(slot, target, baseUrl, catalog).then((snapshot) => {
    if (!catalog && snapshot.reachable && !snapshot.error && snapshot.abilities.length > 0) {
      calderaCatalogCache.set(cacheKey, { at: Date.now(), adversaries: snapshot.adversaries, abilities: snapshot.abilities })
    }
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
  catalog: CalderaCatalog | null,
): Promise<CalderaSlotSnapshot> {
  let snapshot: CalderaSlotSnapshot
  if (target.transport === "guest_agent") {
    let read = await calderaFetchSlotSnapshotViaGuestAgent(target.vmProxmoxId, baseUrl, target.apiKey, !catalog)
    if (read.keyRejected) {
      const fresh = await recoverKey(slot, target)
      if (fresh) read = await calderaFetchSlotSnapshotViaGuestAgent(target.vmProxmoxId, baseUrl, fresh, !catalog)
      delete read.keyRejected
    }
    snapshot = read
    if (catalog && snapshot.reachable) {
      snapshot = { ...snapshot, adversaries: catalog.adversaries, abilities: catalog.abilities }
    }
  } else {
    const [agentsRes, advRes, abRes, opsRes] = await Promise.all([
      calderaRequest<CalderaAgent[]>(slot, "GET", "/api/v2/agents"),
      catalog ? ({ ok: true, status: 200, data: catalog.adversaries } as CalderaResponse<CalderaAdversary[]>) : calderaListAdversaries(slot),
      catalog ? { ok: true, status: 200, data: catalog.abilities } : calderaListAbilities(slot),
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
      operations: opsRes.ok && Array.isArray(opsRes.data) ? trimOperations(opsRes.data) : [],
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
  decision: "approve" | "discard" | "hold",
): Promise<CalderaResponse<CalderaLink>> {
  const status = decision === "approve" ? -3 : decision === "hold" ? -1 : -2
  return calderaRequest<CalderaLink>(
    slot,
    "PATCH",
    `/api/v2/operations/${encodeURIComponent(operationId)}/links/${encodeURIComponent(linkId)}`,
    { status },
  )
}

export async function calderaGetAbility(slot: ExerciseSlot, abilityId: string): Promise<CalderaResponse<CalderaAbility>> {
  const res = await calderaRequest<CalderaAbility>(slot, "GET", `/api/v2/abilities/${encodeURIComponent(abilityId)}`)
  if (res.ok && (!res.data || typeof res.data !== "object")) {
    return { ok: false, status: 404, error: `Caldera has no ability ${abilityId}.` }
  }
  return res
}

export async function calderaGetAdversary(
  slot: ExerciseSlot,
  adversaryId: string,
): Promise<CalderaResponse<CalderaAdversary>> {
  const res = await calderaRequest<CalderaAdversary>(slot, "GET", `/api/v2/adversaries/${encodeURIComponent(adversaryId)}`)
  if (res.ok && (!res.data || typeof res.data !== "object")) {
    return { ok: false, status: 404, error: `Caldera has no adversary ${adversaryId}.` }
  }
  return res
}

/** The team VM an agent runs on. */
export function vmForCalderaAgent<T extends Pick<ExerciseVm, "name" | "hostname" | "ip">>(
  vms: readonly T[],
  agent: Pick<CalderaAgent, "host" | "host_ip_addrs">,
): T | null {
  const byHost = findVmForHost(vms, agent.host)
  if (byHost) return byHost
  const ips = new Set(agent.host_ip_addrs ?? [])
  const byIp = vms.filter((vm) => vm.ip && ips.has(vm.ip))
  return byIp.length === 1 ? byIp[0]! : null
}

/** The most recently seen trusted agent on a VM. */
export function calderaAgentForVm(
  agents: readonly CalderaAgent[],
  vm: Pick<ExerciseVm, "name" | "hostname" | "ip" | "proxmoxId">,
  teamVms: readonly Pick<ExerciseVm, "name" | "hostname" | "ip" | "proxmoxId">[],
): CalderaAgent | null {
  const matches = agents.filter((a) => a.trusted !== false && vmForCalderaAgent(teamVms, a)?.proxmoxId === vm.proxmoxId)
  matches.sort((a, b) => (b.last_seen || "").localeCompare(a.last_seen || ""))
  return matches[0] ?? null
}

/** The VM whose agent runs an effect: the host the scenario names, else the checked VM. */
export function calderaRunnerVm(effect: Pick<ExerciseEffect, "exerciseId" | "slotId" | "targetProxmoxId" | "calderaHost">): ExerciseVm | null {
  const target = effect.targetProxmoxId != null ? getExerciseVmByProxmoxId(effect.targetProxmoxId) : null
  if (!target || target.exerciseId !== effect.exerciseId || target.slotId !== effect.slotId) return null
  if (!effect.calderaHost || vmMatchesHost(target, effect.calderaHost)) return target
  const team = listExerciseVms(effect.exerciseId, target.slotId).filter((vm) => vm.cell === "blue")
  return findVmForHost(team, effect.calderaHost)
}

export function pickCalderaExecutor(ability: CalderaAbility, agent: CalderaAgent): CalderaExecutor | null {
  const platform = (agent.platform || "").toLowerCase()
  const available = new Set((agent.executors || []).map((e) => e.toLowerCase()))
  return (
    (ability.executors || []).find(
      (ex) =>
        (ex.platform || "").toLowerCase() === platform &&
        (available.size === 0 || available.has((ex.name || "").toLowerCase())) &&
        !!ex.command,
    ) ?? null
  )
}

export function fillCalderaFacts(command: string, facts: Record<string, string> | null | undefined): string {
  return command.replace(/#\{([^}]+)\}/g, (whole, trait: string) => (facts && Object.hasOwn(facts, trait) ? facts[trait]! : whole))
}

/** Placeholders Caldera has to fill from its own facts. */
function openPlaceholders(command: string): string[] {
  return [...command.matchAll(/#\{([^}]+)\}/g)]
    .map((m) => m[1]!)
    .filter((t) => !/^(server|group|paw|origin_link_id|payload|location|exe_name|upstream_dest|app\.)/.test(t))
}

/** Fetch one potential link inside the guest. The full list can exceed the guest agent's output limit. */
async function findPotentialLink(
  slot: ExerciseSlot,
  operationId: string,
  paw: string,
  abilityId: string,
): Promise<Record<string, unknown> | null> {
  const path = `/api/v2/operations/${encodeURIComponent(operationId)}/potential-links/${encodeURIComponent(paw)}`
  const target = resolveCalderaTargetForSlot(slot)
  if (target?.transport === "guest_agent") {
    if (!target.vmProxmoxId) return null
    const baseUrl = validateCalderaUrl(target.url)
    const port = baseUrl.port ? Number(baseUrl.port) : baseUrl.protocol === "https:" ? 443 : 80
    const url = `${baseUrl.protocol}//127.0.0.1:${port}${baseUrl.pathname.replace(/\/$/, "")}${path}`
    const script = [
      "import json, ssl, sys, urllib.request",
      "cfg = json.loads(sys.stdin.read())",
      "ctx = ssl._create_unverified_context() if cfg['url'].startswith('https://') else None",
      "req = urllib.request.Request(cfg['url'], headers={'KEY': cfg['key'], 'Accept': 'application/json'})",
      "found = None",
      "try:",
      "  with urllib.request.urlopen(req, timeout=20, context=ctx) as resp:",
      "    for item in json.loads(resp.read().decode('utf-8', 'replace')) or []:",
      "      if isinstance(item, dict) and (item.get('ability') or {}).get('ability_id') == cfg['ability_id']:",
      "        found = item",
      "        break",
      "except Exception:",
      "  pass",
      "emit(found)",
    ].join("\n")
    const res = await execRelay(resolveExerciseProxmoxCredentials(), target.vmProxmoxId, script, {
      inputData: JSON.stringify({ url, key: target.apiKey, ability_id: abilityId }),
      timeoutMs: 30_000,
    })
    try {
      return res.ok ? (JSON.parse(res.stdout.trim()) as Record<string, unknown> | null) : null
    } catch {
      return null
    }
  }
  const res = await calderaRequest<Array<Record<string, unknown>>>(slot, "GET", path)
  if (!res.ok || !Array.isArray(res.data)) return null
  return res.data.find((item) => (item?.ability as { ability_id?: string } | undefined)?.ability_id === abilityId) ?? null
}

/**
 * Add one ability link for one agent. Caldera's cleanup commands are dropped, so closing the
 * operation later cannot undo what the effect did.
 */
export async function calderaAddPotentialLink(
  slot: ExerciseSlot,
  operationId: string,
  agent: CalderaAgent,
  ability: CalderaAbility,
  facts?: Record<string, string> | null,
): Promise<CalderaResponse<CalderaLink>> {
  const executor = pickCalderaExecutor(ability, agent)
  if (!executor) {
    return { ok: false, status: 400, error: `The Caldera agent on ${agent.host} cannot run "${ability.name}".` }
  }
  let payload: Record<string, unknown> = {
    paw: agent.paw,
    ability: {
      ability_id: ability.ability_id,
      name: ability.name,
      tactic: ability.tactic,
      technique_id: ability.technique_id,
      technique_name: ability.technique_name,
      description: ability.description,
    },
    executor: { ...executor, command: fillCalderaFacts(executor.command!, facts) },
  }
  const open = openPlaceholders((payload.executor as CalderaExecutor).command!)
  if (open.length > 0) {
    const found = await findPotentialLink(slot, operationId, agent.paw, ability.ability_id)
    if (!found) {
      return { ok: false, status: 400, error: `"${ability.name}" needs Caldera facts that are missing: ${open.join(", ")}.` }
    }
    payload = found
  }
  const chosen = payload.executor as CalderaExecutor
  payload = { ...payload, executor: { ...chosen, cleanup: [] } }
  return calderaRequest<CalderaLink>(
    slot,
    "POST",
    `/api/v2/operations/${encodeURIComponent(operationId)}/potential-links`,
    payload,
  )
}

export async function calderaSetOperationState(
  slot: ExerciseSlot,
  operationId: string,
  state: "running" | "paused" | "finished",
): Promise<CalderaResponse<CalderaOperation>> {
  return calderaRequest<CalderaOperation>(slot, "PATCH", `/api/v2/operations/${encodeURIComponent(operationId)}`, { state })
}

/** A link no agent has picked up yet. */
export function isCalderaLinkUncollected(link: CalderaLink): boolean {
  return (link.status === -3 || link.status === -1) && !link.collect
}

async function closeOperation(slot: ExerciseSlot, op: CalderaOperation): Promise<CalderaResponse<CalderaOperation>> {
  if (!isCalderaOperationActive(op)) return { ok: true, status: 200, data: op }
  // Agents keep collecting queued links after an operation is closed, so discard those first.
  for (const link of op.chain ?? []) {
    if (isCalderaLinkUncollected(link)) await calderaDecideLink(slot, op.id, link.id, "discard")
  }
  const res = await calderaSetOperationState(slot, op.id, "finished")
  if (!res.ok && /already finished/i.test(res.error ?? "")) return { ok: true, status: 200, data: op }
  return res
}

/** Stop a Caldera operation and discard the steps it has not run. */
export async function calderaKillOperation(
  slot: ExerciseSlot,
  operationId: string,
): Promise<CalderaResponse<CalderaOperation>> {
  const op = await calderaGetSlotOperation(slot, operationId)
  if (!op.ok || !op.data) return op
  return closeOperation(slot, op.data)
}

export async function calderaKillAllOperations(
  slot: ExerciseSlot,
): Promise<{ ok: boolean; killed: string[]; errors: string[] }> {
  const ops = await calderaListOperations(slot)
  if (!ops.ok || !Array.isArray(ops.data)) {
    return { ok: false, killed: [], errors: [ops.error || "Could not list Caldera operations."] }
  }
  const killed: string[] = []
  const errors: string[] = []
  for (const op of ops.data.filter(isCalderaOperationActive)) {
    const res = await closeOperation(slot, op)
    if (res.ok) killed.push(op.id)
    else errors.push(`${op.id}: ${res.error || "failed"}`)
  }
  return { ok: errors.length === 0, killed, errors }
}

/** Stop one effect. A step inside a larger operation is discarded alone. */
export async function calderaStopEffect(
  slot: ExerciseSlot,
  effect: Pick<ExerciseEffect, "calderaOperationId" | "calderaLinkId">,
): Promise<{ ok: boolean; error?: string }> {
  if (!effect.calderaOperationId) return { ok: true }
  const op = await calderaGetSlotOperation(slot, effect.calderaOperationId)
  if (!op.ok || !op.data) return op
  const chain = op.data.chain ?? []
  const shared = !!effect.calderaLinkId && (chain.length > 1 || (op.data.adversary?.adversary_id ?? "ad-hoc") !== "ad-hoc")
  if (!shared) return closeOperation(slot, op.data)
  const link = chain.find((l) => l.id === effect.calderaLinkId)
  if (!link || !isCalderaLinkUncollected(link)) return { ok: true }
  return calderaDecideLink(slot, op.data.id, link.id, "discard")
}

export interface CalderaDispatchResult {
  dispatchedViaCaldera: boolean
  calderaOperationId?: string
  calderaLinkId?: string
  error?: string
  /** Nothing ran and trying again later may work. */
  retryable?: boolean
}

/** Name of the operation LUX opens for one effect. */
export function effectOperationName(effect: Pick<ExerciseEffect, "id" | "label">): string {
  return `LUX-${effect.label.slice(0, 32)}-${effect.id.slice(-8)}`
}

function notSent(error: string, retryable = true): CalderaDispatchResult {
  return { dispatchedViaCaldera: false, error, retryable }
}

async function addFacts(slot: ExerciseSlot, operationId: string, facts: Record<string, string> | null | undefined): Promise<string | null> {
  for (const [trait, value] of Object.entries(facts ?? {})) {
    const res = await calderaRequest(slot, "POST", "/api/v2/facts", { trait, value, source: operationId })
    if (!res.ok) return `Caldera refused the fact ${trait}: ${res.error || `HTTP ${res.status}`}`
  }
  return null
}

/**
 * Run an approved effect in Caldera. An effect that names Caldera work either runs there or
 * fails; it is never recorded as sent without running. Never called for pending or rejected effects.
 */
export async function dispatchApprovedEffectToCaldera(
  effect: ExerciseEffect,
  slot: ExerciseSlot | null,
): Promise<CalderaDispatchResult> {
  if (!effectUsesCaldera(effect)) return { dispatchedViaCaldera: false }
  if (!slot) return notSent("This effect runs in Caldera and needs a team.", false)
  if (!resolveCalderaTargetForSlot(slot)) return notSent("This effect runs in Caldera, and Caldera is not connected for this team.")

  // Case 1: a paused step of an existing operation.
  if (effect.calderaOperationId && effect.calderaLinkId) {
    const op = await calderaGetSlotOperation(slot, effect.calderaOperationId)
    if (!op.ok || !op.data) return notSent(op.error || "Could not read the Caldera operation.", op.status === 0 || op.status >= 500)
    const link = op.data.chain?.find((l) => l.id === effect.calderaLinkId)
    if (!link) return notSent("That Caldera step no longer exists.", false)
    if (!isCalderaOperationActive(op.data)) return notSent("That Caldera operation has already finished.", false)
    if (link.status !== -1) return notSent("That Caldera step is no longer waiting for approval.", false)
    if (effect.calderaAgentPaw && link.paw !== effect.calderaAgentPaw) return notSent("That Caldera step now targets another agent.", false)
    if (effect.calderaCommand && link.command && link.command.slice(0, effect.calderaCommand.length) !== effect.calderaCommand) {
      return notSent("The Caldera command changed after it was proposed. Propose the step again.", false)
    }
    const res = await calderaDecideLink(slot, op.data.id, link.id, "approve")
    if (!res.ok) return { dispatchedViaCaldera: true, error: res.error || "Caldera failed to approve link." }
    return { dispatchedViaCaldera: true, calderaOperationId: op.data.id, calderaLinkId: link.id }
  }

  const opName = effectOperationName(effect)

  // Case 2: a manual-mode operation for an adversary profile.
  if (effect.calderaAdversaryId) {
    const adversary = await calderaGetAdversary(slot, effect.calderaAdversaryId)
    if (!adversary.ok) return notSent(adversary.error || "Could not read the Caldera adversary.", adversary.status !== 404)
    const created = await calderaCreateManualOperation(slot, { name: opName, adversaryId: effect.calderaAdversaryId })
    if (!created.ok || !created.data?.id) {
      return { dispatchedViaCaldera: true, error: created.error || "Caldera failed to create operation." }
    }
    recordEffectCalderaState(effect.id, { operationId: created.data.id })
    const factError = await addFacts(slot, created.data.id, effect.calderaFacts)
    if (factError) {
      await calderaKillOperation(slot, created.data.id)
      return { dispatchedViaCaldera: true, error: factError }
    }
    return { dispatchedViaCaldera: true, calderaOperationId: created.data.id }
  }

  // Case 3: one ability on one agent, in an operation of its own.
  const abilityId = effect.calderaAbilityId
  if (!abilityId) return notSent("This effect has no Caldera ability.", false)
  const [agents, ability] = await Promise.all([calderaListAgents(slot), calderaGetAbility(slot, abilityId)])
  if (!agents.ok || !Array.isArray(agents.data)) return notSent(agents.error || "Could not list Caldera agents.")
  if (!ability.ok || !ability.data) return notSent(ability.error || "Could not read the Caldera ability.", ability.status !== 404)

  const teamVms = listExerciseVms(effect.exerciseId, slot.id)
  const runner = calderaRunnerVm(effect)
  if (effect.targetProxmoxId != null && !runner) return notSent("The target VM is no longer in this team's range.", false)
  let agent = effect.calderaAgentPaw ? (agents.data.find((a) => a.paw === effect.calderaAgentPaw) ?? null) : null
  if (agent && runner && vmForCalderaAgent(teamVms, agent)?.proxmoxId !== runner.proxmoxId) {
    return notSent("The Caldera agent for this effect runs on another VM.", false)
  }
  if (!agent && runner) agent = calderaAgentForVm(agents.data, runner, teamVms)
  if (!agent) {
    return runner
      ? notSent(`No Caldera agent is checked in from ${runner.name}.`)
      : notSent("That Caldera agent does not belong to this team.", false)
  }
  const executor = pickCalderaExecutor(ability.data, agent)
  if (!executor) return notSent(`The Caldera agent on ${agent.host} cannot run "${ability.data.name}".`, false)
  const command = fillCalderaFacts(executor.command!, effect.calderaFacts)
  if (effect.calderaCommand && command.slice(0, 4000) !== effect.calderaCommand) {
    return notSent("The Caldera command changed after it was proposed. Propose the effect again.", false)
  }

  const created = await calderaCreateManualOperation(slot, { name: opName, adversaryId: "ad-hoc" })
  if (!created.ok || !created.data?.id) {
    return { dispatchedViaCaldera: true, error: created.error || "Caldera failed to open an operation." }
  }
  const opId = created.data.id
  recordEffectCalderaState(effect.id, { operationId: opId, agentPaw: agent.paw, host: effect.calderaHost ?? (runner && !vmMatchesHost(runner, agent.host) ? null : agent.host), command })
  const fail = async (error: string): Promise<CalderaDispatchResult> => {
    await calderaKillOperation(slot, opId)
    return { dispatchedViaCaldera: true, error }
  }
  const factError = await addFacts(slot, opId, effect.calderaFacts)
  if (factError) return fail(factError)
  const added = await calderaAddPotentialLink(slot, opId, agent, ability.data, effect.calderaFacts)
  if (!added.ok || !added.data?.id) return fail(added.error || "Caldera failed to submit ability link.")
  recordEffectCalderaState(effect.id, { linkId: added.data.id })
  if (added.data.status === undefined || added.data.status === -1) {
    const approved = await calderaDecideLink(slot, opId, added.data.id, "approve")
    if (!approved.ok) return fail(approved.error || "Caldera failed to approve ability link.")
  }
  return { dispatchedViaCaldera: true, calderaOperationId: opId, calderaLinkId: added.data.id }
}
