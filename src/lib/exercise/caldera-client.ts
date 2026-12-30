import "server-only"

import http from "http"
import https from "https"
import { Client as SSHClient, type ConnectConfig } from "ssh2"
import { ludusFetch } from "@/lib/ludus/ludus-fetch"
import { proxmoxGuestExec } from "@/lib/proxmox/proxmox-guest-agent"
import { resolveExerciseProxmoxCredentials } from "@/lib/exercise/service-auth"
import { getExerciseSlotCalderaApiKey } from "@/lib/exercise/store"
import type { ExerciseEffect, ExerciseSlot } from "@/lib/exercise/types"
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
  slot: ExerciseSlot,
  baseUrl: URL,
  apiKey: string,
  method: string,
  path: string,
  body?: unknown,
): Promise<CalderaResponse<T>> {
  if (!slot.calderaVmProxmoxId) {
    return {
      ok: false,
      status: 0,
      error: "Slot calderaVmProxmoxId is required for guest_agent Caldera transport.",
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

  const execRes = await proxmoxGuestExec(creds, slot.calderaVmProxmoxId, ["/usr/bin/python3", "-c", relayScript], {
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
  let baseUrl: URL
  try {
    baseUrl = validateCalderaUrl(slot.calderaUrl)
  } catch (err) {
    return { ok: false, status: 0, error: err instanceof Error ? err.message : String(err) }
  }
  const apiKey = getExerciseSlotCalderaApiKey(slot.id)
  if (!apiKey) {
    return { ok: false, status: 0, error: "Caldera API key is not configured for this slot." }
  }

  switch (slot.calderaTransport) {
    case "ssh_tunnel":
      return calderaRequestViaSshTunnel<T>(baseUrl, apiKey, method, path, body)
    case "guest_agent":
      return calderaRequestViaGuestAgent<T>(slot, baseUrl, apiKey, method, path, body)
    default:
      return calderaRequestDirect<T>(baseUrl, apiKey, method, path, body)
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
  return calderaRequest<CalderaOperation[]>(slot, "GET", "/api/v2/operations")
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
    group: input.group || "",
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
 * Add a specific ability link to an operation on a specific target agent `paw`.
 */
export async function calderaAddPotentialLink(
  slot: ExerciseSlot,
  operationId: string,
  paw: string,
  abilityId: string,
): Promise<CalderaResponse<CalderaLink>> {
  return calderaRequest<CalderaLink>(
    slot,
    "POST",
    `/api/v2/operations/${encodeURIComponent(operationId)}/potential-links`,
    {
      paw,
      ability: { ability_id: abilityId },
    },
  )
}

/** Kill switch: immediately stop a Caldera operation (`cleanup` -> `finished`). */
export async function calderaKillOperation(
  slot: ExerciseSlot,
  operationId: string,
): Promise<CalderaResponse<CalderaOperation>> {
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
  if (!slot || !slot.calderaUrl || !slot.calderaHasApiKey) {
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
