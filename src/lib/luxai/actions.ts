import { randomUUID } from "node:crypto"
import type { NextRequest } from "next/server"
import { cookieImpersonation } from "@/lib/admin/admin-impersonation-request"
import { getInstanceIdForRange } from "@/lib/goad/goad-instance-range-store"
import { hotcloneRangeGuard, type HotcloneGuardAction } from "@/lib/hotclone/guard"
import { assertGoadInstanceAccess } from "@/lib/goad/goad-instance-access"
import { discoverGoadCatalog, getInstanceInventories, isGoadConfigured, sshExec } from "@/lib/goad/goad-ssh"
import { launchGoadInstall } from "@/lib/luxai/goad-launch"
import { ludusFetch } from "@/lib/ludus/ludus-fetch"
import { ludusGet, ludusPost, ludusPut, ludusRequest } from "@/lib/ludus/ludus-client"
import { ludusCallerFromGetUser } from "@/lib/ludus/ludus-user-from-profile"
import { setOwnership } from "@/lib/range/range-ownership-store"
import { getSettings } from "@/lib/settings/settings-store"
import { liveSessionIsAdmin } from "@/lib/session/session-admin-check"
import type { ResolvedSession } from "@/lib/session/session"
import { presentCommandOutput } from "@/lib/luxai/command-output"
import { htmlToText } from "@/lib/luxai/html-text"
import { LUXAI_LIMITS } from "@/lib/luxai/defaults"
import { clipText, redactSecrets, scrubSecret } from "@/lib/luxai/redact"
import { rangeCreateKeys, rangeCreateNeedsAdminKey } from "@/lib/luxai/range-create-auth"
import { guestAnsibleStdin } from "@/lib/luxai/guest-stdin"
import { isGoadCatalogName } from "@/lib/goad/goad-wizard-args"
import { renderGoadProviderConfig } from "@/lib/goad/render-goad-provider-config"
import { stripRangeIdHostnames } from "@/lib/range/hostname-range-id"
import { configWithGoadRules, goadRulesSnapshotJson } from "@/lib/luxai/goad-rules"
import type { RangeRuleDraft } from "@/lib/luxai/range-vms"
import { ensureLuxHostCurrent } from "@/lib/lux/lux-host-sync"
import { hasRedactedPlaceholder } from "@/lib/luxai/secret-snapshots"
import type { DeploySpec, LuxaiHost } from "@/lib/luxai/tools"

const DOC_URLS: Record<string, string> = {
  configuration: "https://docs.ludus.cloud/docs/configuration/",
  mcp: "https://docs.ludus.cloud/docs/using-ludus/mcp/",
  "quick-start": "https://docs.ludus.cloud/docs/category/quick-start/",
}

function ludusError(status: number, error: string | undefined, apiKey: string): Error {
  const detail = scrubSecret(error || `HTTP ${status}`, apiKey).slice(0, 300)
  if (status === 401 || status === 403 || status === 404) {
    return Object.assign(new Error("That range is not available to this user."), { ludusStatus: status })
  }
  return new Error(detail || "Ludus request failed.")
}

function configText(data: unknown): string {
  if (data && typeof data === "object" && typeof (data as { result?: unknown }).result === "string") {
    return (data as { result: string }).result
  }
  if (typeof data === "string") return data
  throw new Error("Ludus did not return a range config.")
}

async function putRangeConfig(apiKey: string, rangeId: string, yamlText: string): Promise<void> {
  const settings = getSettings()
  const base = settings.ludusUrl.trim().replace(/\/$/, "")
  const form = new FormData()
  form.append("file", new Blob([yamlText], { type: "application/x-yaml" }), "range-config.yml")
  form.append("force", "true")
  const url = `${base}/api/v2/range/config?rangeID=${encodeURIComponent(rangeId)}`
  const response = await ludusFetch(url, {
    method: "PUT",
    headers: { "X-API-KEY": apiKey },
    body: form,
    cache: "no-store",
  })
  if (!response.ok) {
    const body = await response.json().catch(() => null) as { error?: string } | null
    throw ludusError(response.status, body?.error, apiKey)
  }
}

export class HotcloneBlockedError extends Error {
  readonly status = 409
  constructor(message: string) {
    super(message)
    this.name = "HotcloneBlockedError"
  }
}

/** A Hot Clone source, or the target of a running Hot Clone deploy, is not changed by an assistant action. */
function assertHotcloneAllows(rangeId: string, action: HotcloneGuardAction): void {
  const guard = hotcloneRangeGuard(rangeId, action)
  if (!guard.allowed) throw new HotcloneBlockedError(guard.error)
}

export function createLiveHost(session: ResolvedSession, request: NextRequest): LuxaiHost {
  return {
    async listRanges(apiKey) {
      const result = await ludusGet<unknown>("/ranges/accessible", { apiKey })
      if (result.error || result.status >= 400) throw ludusError(result.status, result.error, apiKey)
      return result.data
    },
    async readRange(apiKey, rangeId) {
      const result = await ludusGet<unknown>(`/range?rangeID=${encodeURIComponent(rangeId)}`, { apiKey })
      if (result.error || result.status >= 400 || result.data == null) {
        throw ludusError(result.status, result.error, apiKey)
      }
      return result.data
    },
    async readConfig(apiKey, rangeId) {
      const result = await ludusGet<unknown>(`/range/config?rangeID=${encodeURIComponent(rangeId)}`, { apiKey })
      if (result.error || result.status >= 400) throw ludusError(result.status, result.error, apiKey)
      return configText(result.data)
    },
    async writeConfig(apiKey, rangeId, yamlText) {
      assertHotcloneAllows(rangeId, "set_config")
      await putRangeConfig(apiKey, rangeId, yamlText)
    },
    async power(apiKey, rangeId, mode, machines) {
      assertHotcloneAllows(rangeId, "deploy")
      const path = mode === "on" ? "poweron" : "poweroff"
      const result = await ludusPut(
        `/range/${path}?rangeID=${encodeURIComponent(rangeId)}`,
        { machines },
        { apiKey },
      )
      if (result.error || result.status >= 400) throw ludusError(result.status, result.error, apiKey)
    },
    async deploy(apiKey, rangeId, spec: DeploySpec) {
      assertHotcloneAllows(rangeId, "deploy")
      const body: Record<string, unknown> = {}
      if (spec.tags.length > 0) body.tags = spec.tags.join(",")
      if (spec.limit) body.limit = spec.limit
      if (spec.onlyRoles.length > 0) body.only_roles = spec.onlyRoles
      if (spec.force) body.force = true
      const result = await ludusPost(
        `/range/deploy?rangeID=${encodeURIComponent(rangeId)}`,
        Object.keys(body).length > 0 ? body : undefined,
        { apiKey },
      )
      if (result.error || result.status >= 400) throw ludusError(result.status, result.error, apiKey)
    },
    async readInventory(apiKey, rangeId) {
      const result = await ludusGet<unknown>(
        `/range/ansibleinventory?rangeID=${encodeURIComponent(rangeId)}`,
        { apiKey, timeout: 120_000 },
      )
      if (result.error || result.status >= 400) throw ludusError(result.status, result.error, apiKey)
      return configText(result.data)
    },
    async runGuest(apiKey, rangeId, host, module, command) {
      assertHotcloneAllows(rangeId, "set_config")
      const stdin = guestAnsibleStdin(apiKey, command)
      const synced = await ensureLuxHostCurrent()
      if (!synced.ok) throw new Error(synced.detail)
      let result: { stdout: string; stderr: string; code: number }
      try {
        result = await sshExec(["guest-ansible", rangeId, host, module], undefined, { stdin })
      } catch (err) {
        const message = err instanceof Error ? err.message : "Guest command failed."
        throw new ChangeStartedError(scrubSecret(message, apiKey).slice(0, 500))
      }
      const output = scrubSecret(`${result.stdout}\n${result.stderr}`.trim(), apiKey)
      const shown = presentCommandOutput(output)
      if (result.code !== 0) {
        throw new ChangeStartedError(clipText(shown || `guest command exited ${result.code}`, LUXAI_LIMITS.outputMax))
      }
      return clipText(shown, LUXAI_LIMITS.outputMax)
    },
    async describeGoad(rangeId) {
      const instanceId = getInstanceIdForRange(rangeId)
      if (!instanceId) return "No GOAD instance is linked to this range in LUX."
      const impersonation = cookieImpersonation(session)
      const asOperator = impersonation.apiKey
        ? (impersonation.sshLogin || impersonation.ludusPrincipal || undefined)
        : undefined
      const denied = await assertGoadInstanceAccess(
        session,
        request,
        instanceId,
        asOperator ? { asOperator } : {},
      )
      if (denied) return "This user cannot read that GOAD instance."
      const inventories = await getInstanceInventories(instanceId)
      const names = inventories.map((file) => file.name || file.path || "inventory").join(", ")
      const body = inventories
        .map((file) => `## ${file.name || "inventory"}\n${redactSecrets(file.content || "")}`)
        .join("\n\n")
      return clipText(`GOAD instance ${instanceId}. Inventories: ${names || "none"}.\n\n${body}`, LUXAI_LIMITS.outputMax)
    },
    async listGoadCatalog() {
      if (!isGoadConfigured()) return "GOAD is not configured on this server."
      const creds = session.sshPassword
        ? { username: session.username, password: session.sshPassword }
        : undefined
      const catalog = await discoverGoadCatalog(creds)
      const labs = catalog.labs.map((lab) => lab.name).join(", ") || "none"
      const extensions = catalog.extensions.map((ext) => ext.name).join(", ") || "none"
      return `Labs: ${labs}\nExtensions: ${extensions}`
    },
    async createRange(apiKey, rangeId, name, marker) {
      assertHotcloneAllows(rangeId, "set_config")
      const impersonation = cookieImpersonation(session)
      const hint = impersonation.apiKey && impersonation.apiKey === apiKey
        ? (impersonation.ludusUserId || impersonation.ludusPrincipal || session.username)
        : session.username
      const who = await ludusRequest<unknown>("/user", { apiKey })
      if (who.error || who.status !== 200) throw new Error(who.error || "Could not read the Ludus user.")
      const caller = ludusCallerFromGetUser(who.data, hint)
      if (!caller?.userId) throw new Error("Could not read the Ludus user id for this account.")
      const keys = rangeCreateKeys(apiKey, getSettings().rootApiKey)
      if (keys.length === 0) throw new Error("No Ludus API key for range creation. Log in with a Ludus API key, or set the root key in Settings.")
      let createdKey = ""
      let lastError = "Range creation failed."
      for (const createKey of keys) {
        const created = await ludusRequest<unknown>("/ranges/create", {
          method: "POST",
          apiKey: createKey,
          useAdminEndpoint: true,
          body: { rangeID: rangeId, name, description: marker, userID: [caller.userId] },
        })
        if (!created.error && created.status < 400) {
          createdKey = createKey
          break
        }
        lastError = created.error || `HTTP ${created.status}`
        // Someone else's range, or one this account made earlier. Either way it is not this proposal's to overwrite.
        if (/already in use|already exists/i.test(lastError)) {
          throw new Error(`Range ${rangeId} already exists, and this proposal did not create it. Nothing was uploaded. Reject it and propose again.`)
        }
        if (!rangeCreateNeedsAdminKey(created.error, created.status)) throw new Error(lastError)
      }
      if (!createdKey) {
        throw new Error("This account cannot create a range on the admin API. Set the root API key in Settings so LUX can create it for this user.")
      }
      // CreateRange grants payload.userID access. /ranges/assign is admin-only and rejects this user.
      setOwnership(rangeId, caller.userId, session.username)
    },
    async deleteRange(apiKey, rangeId) {
      assertHotcloneAllows(rangeId, "delete_range")
      const removed = await ludusRequest(`/range?rangeID=${encodeURIComponent(rangeId)}&force=true`, {
        method: "DELETE",
        apiKey,
      })
      if (removed.error || removed.status >= 400) throw new Error(removed.error || "Range delete failed.")
    },
    async renderGoadConfig(lab, extensions) {
      if (!isGoadConfigured()) throw new Error("GOAD is not configured on this server.")
      const isAdmin = await liveSessionIsAdmin(session)
      const impersonation = cookieImpersonation(session)
      const sshUser = (impersonation.sshLogin || impersonation.ludusPrincipal || "").trim()
      const asUser = Boolean(isAdmin && impersonation.apiKey && sshUser)
      const creds = !asUser && session.sshPassword?.trim()
        ? { username: session.username, password: session.sshPassword }
        : undefined
      if (!asUser && !creds) {
        throw new Error("Log in with your SSH password before deploying GOAD.")
      }
      return renderGoadProviderConfig({ lab, extensions, creds })
    },
    async startGoadDeploy(_apiKey, rangeId, args, networkRulesJson, workspaceConfigYaml) {
      assertHotcloneAllows(rangeId, "goad_action")
      const taskId = await launchGoadInstall({
        request,
        session,
        apiKey: _apiKey,
        rangeId,
        args,
        networkRulesJson,
        workspaceConfigYaml,
      })
      return taskId
    },
    async fetchDoc(slug) {
      const url = DOC_URLS[slug]
      if (!url) throw new Error("Unknown doc slug. Use configuration, mcp, or quick-start.")
      const response = await fetch(url, { redirect: "manual", signal: AbortSignal.timeout(8_000) })
      if (response.status >= 300 && response.status < 400) {
        throw new Error("The doc URL redirected. LUXAI did not follow it.")
      }
      if (!response.ok) throw new Error(`Ludus docs returned HTTP ${response.status}.`)
      const html = await response.text()
      return htmlToText(html).slice(0, 8_000)
    },
  }
}


export class ChangeStartedError extends Error {
  /** When true, Apply can be pressed again. A sent guest, power, or deploy command stays applied. */
  readonly retryable: boolean
  constructor(message: string, retryable = false) {
    super(message)
    this.name = "ChangeStartedError"
    this.retryable = retryable
  }
}

/** Chat owner is the login name, or the impersonated Ludus user id from the cookie. */
export async function luxaiActor(
  session: ResolvedSession,
  _request: NextRequest,
): Promise<{ username: string; apiKey: string }> {
  if (await liveSessionIsAdmin(session)) {
    const impersonation = cookieImpersonation(session)
    const owner = impersonation.ludusUserId || impersonation.ludusPrincipal
    if (impersonation.apiKey && owner) {
      return { username: owner, apiKey: impersonation.apiKey }
    }
  }
  return { username: session.username, apiKey: session.apiKey }
}

/**
 * Ludus keeps the first 15 characters of each Windows computer name.
 * `{range id}-` is that whole name once the range id is 14 characters or longer.
 */
function withHostnameHint(message: string, rangeId: string): string {
  if (!/duplicate Windows hostname/i.test(message)) return message
  const id = rangeId.trim()
  if (id.length < 14) return message
  return `${message} Range id "${id}" is ${id.length} characters. With the hyphen, that fills the 15 characters Windows keeps, so every Windows computer name in this lab is the same name. Use a range id of 13 characters or fewer.`
}

/**
 * Lab config from the GOAD checkout, with the operator's firewall rules merged in.
 * This replaces the stock Ludus config a new range is created with.
 */
async function goadLabConfig(
  host: LuxaiHost,
  lab: string,
  extensions: readonly string[],
  rules: RangeRuleDraft[],
): Promise<string> {
  const name = lab.trim()
  if (!isGoadCatalogName(name)) {
    throw new ChangeStartedError("The stored GOAD deploy has no lab. The stock Ludus config was not changed.", true)
  }
  if (!host.renderGoadConfig) {
    throw new ChangeStartedError("Could not read the GOAD lab configuration. The stock Ludus config was not changed.", true)
  }
  const clean = extensions.map((item) => item.trim()).filter((item) => isGoadCatalogName(item))
  let rendered = ""
  try {
    rendered = await host.renderGoadConfig(name, clean)
  } catch (err) {
    const message = err instanceof Error ? err.message : "Could not read the GOAD lab configuration."
    throw new ChangeStartedError(`${message} The stock Ludus config was not changed.`, true)
  }
  const yaml = stripRangeIdHostnames(rules.length > 0 ? configWithGoadRules(rendered, rules) : rendered)
  if (!yaml.trim()) {
    throw new ChangeStartedError("The GOAD lab configuration was empty. The stock Ludus config was not changed.", true)
  }
  return yaml
}

const STALE = "The range config changed after this proposal. Reject it and propose again."
const REVERT_STALE = "The range config no longer matches the applied copy, so it was left as it is."
const NO_BASELINE = "This proposal has no record of the config it was based on, so it could overwrite someone's edit. Reject it and propose again."

function assertNoPlaceholder(yaml: string): void {
  if (hasRedactedPlaceholder(yaml)) {
    throw new Error("The config still has a [redacted] placeholder instead of a secret. Nothing was uploaded. Reject it and propose again, or enter the value.")
  }
}

/**
 * The only place an assistant change writes a range config.
 *
 * `baseline` is the config the change was based on. Empty means Ludus said there was none. Ludus has no compare-and-swap, so an edit in the instant between
 * the read and the write is not detected.
 */
async function uploadRangeConfig(input: {
  host: LuxaiHost
  apiKey: string
  rangeId: string
  yaml: string
  baseline: string
  stale?: string
}): Promise<void> {
  const { host, apiKey, rangeId, yaml, baseline } = input
  assertNoPlaceholder(yaml)
  if (!yaml.trim()) throw new Error("Range config is empty.")
  const live = baseline.trim() ? await host.readConfig(apiKey, rangeId) : await readConfigOrEmpty(host, apiKey, rangeId)
  // A retry may find its own upload already in place.
  if (live.trim() !== yaml.trim() && live.trim() !== baseline.trim()) {
    throw new Error(baseline ? input.stale ?? STALE : NO_BASELINE)
  }
  try {
    await host.writeConfig(apiKey, rangeId, yaml)
  } catch (err) {
    if (err instanceof HotcloneBlockedError || err instanceof ChangeStartedError) throw err
    throw new ChangeStartedError(withHostnameHint(err instanceof Error ? err.message : "The config upload failed.", rangeId), true)
  }
}

/** Empty only when Ludus answers that the range has no config. Any other failure throws: unread is not absent. */
async function readConfigOrEmpty(host: LuxaiHost, apiKey: string, rangeId: string): Promise<string> {
  try {
    return await host.readConfig(apiKey, rangeId)
  } catch (err) {
    if ((err as { ludusStatus?: number })?.ludusStatus === 404) return ""
    throw err
  }
}

/** Kept in the stored change once Apply has created the range, so a retry knows the range is its own. */
interface CreatedRange {
  /** The config the range started with. Null when it could not be read. */
  baseline: string | null
  /** The text in its Ludus description that no other range carries. */
  marker?: string
}

/** Creates the range once per proposal, and returns the config that an upload may replace. */
async function createRangeOnce(
  host: LuxaiHost,
  apiKey: string,
  rangeId: string,
  name: string,
  spec: { created?: CreatedRange },
  remember: ((afterText: string) => void) | undefined,
): Promise<string> {
  if (spec.created) {
    if (typeof spec.created.baseline !== "string") throw new Error(NO_BASELINE)
    const range = await host.readRange(apiKey, rangeId) as { description?: unknown } | null
    const { marker } = spec.created
    if (!marker || typeof range?.description !== "string" || !range.description.includes(marker)) {
      throw new Error(`LUX cannot confirm that range ${rangeId} is still the one this proposal created, so nothing was uploaded. Reject it and propose a change to that range instead.`)
    }
    return spec.created.baseline
  }
  const marker = `[lux-change:${randomUUID()}]`
  await host.createRange(apiKey, rangeId, name, marker)
  spec.created = { baseline: null, marker }
  remember?.(JSON.stringify(spec))
  let baseline: string
  try {
    baseline = await readConfigOrEmpty(host, apiKey, rangeId)
  } catch (err) {
    // A later read could already hold someone's edit, so it is not tried again.
    const why = err instanceof Error ? err.message : "Ludus did not answer."
    throw new ChangeStartedError(`Range ${rangeId} was created, but its config could not be read, so nothing was uploaded. ${why}`)
  }
  spec.created = { baseline, marker }
  remember?.(JSON.stringify(spec))
  return baseline
}

export async function applyStoredChange(
  kind: "range_config" | "power" | "deploy" | "guest_command" | "goad_deploy" | "range_create" | "range_delete",
  rangeId: string,
  beforeText: string,
  afterText: string,
  host: LuxaiHost,
  apiKey: string,
  /** Saves the stored change again when Apply learns something a retry needs. */
  remember?: (afterText: string) => void,
): Promise<string> {
  if (kind === "range_config") {
    await uploadRangeConfig({ host, apiKey, rangeId, yaml: afterText, baseline: beforeText })
    return "Range config uploaded. The previous copy can be restored."
  }
  if (kind === "power") {
    const spec = JSON.parse(afterText) as { mode?: string; machines?: string[] }
    const mode = spec.mode === "off" ? "off" : "on"
    try {
      await host.power(apiKey, rangeId, mode, Array.isArray(spec.machines) ? spec.machines : [])
    } catch (err) {
      if (err instanceof HotcloneBlockedError) throw err
      throw new ChangeStartedError(err instanceof Error ? err.message : "Power request failed.")
    }
    return "Power request sent. This entry cannot be reverted automatically."
  }
  if (kind === "deploy") {
    const spec = JSON.parse(afterText) as DeploySpec
    try {
      await host.deploy(apiKey, rangeId, spec)
    } catch (err) {
      if (err instanceof HotcloneBlockedError) throw err
      throw new ChangeStartedError(err instanceof Error ? err.message : "Deploy failed.")
    }
    return "Deploy started. This entry cannot be reverted automatically."
  }
  if (kind === "goad_deploy") {
    const spec = JSON.parse(afterText) as {
      args?: string
      lab?: string
      extensions?: string[]
      create?: { name?: string; rangeId?: string } | null
      created?: CreatedRange
      rules?: RangeRuleDraft[]
    }
    if (!spec.args) throw new Error("The stored GOAD deploy is incomplete.")
    const targetRange = spec.create?.rangeId || rangeId
    const rules = Array.isArray(spec.rules) ? spec.rules : []
    const extensions = Array.isArray(spec.extensions) ? spec.extensions.filter((item) => typeof item === "string") : []
    const labYaml = await goadLabConfig(host, spec.lab || "", extensions, rules)
    assertNoPlaceholder(labYaml)
    const baseline = spec.create?.rangeId && spec.create.name
      ? await createRangeOnce(host, apiKey, spec.create.rangeId, spec.create.name, spec, remember)
      : beforeText
    await uploadRangeConfig({ host, apiKey, rangeId: targetRange, yaml: labYaml, baseline })
    const taskId = await host.startGoadDeploy(
      apiKey,
      targetRange,
      spec.args,
      goadRulesSnapshotJson(rules) ?? undefined,
      labYaml,
    )
    return `GOAD deploy started as task ${taskId}. This entry cannot be reverted automatically.`
  }
  if (kind === "range_create") {
    const spec = JSON.parse(afterText) as {
      name?: string
      rangeId?: string
      create?: boolean
      created?: CreatedRange
      yaml?: string
      deploy?: boolean
      rules?: RangeRuleDraft[]
      lab?: string
      extensions?: string[]
    }
    if (!spec.rangeId || !spec.name) throw new Error("The stored range is incomplete.")
    const shouldCreate = spec.create !== false
    const rules = Array.isArray(spec.rules) ? spec.rules : []
    const extensions = Array.isArray(spec.extensions) ? spec.extensions.filter((item) => typeof item === "string") : []
    const goadYaml = !spec.yaml?.trim() && spec.lab?.trim()
      ? await goadLabConfig(host, spec.lab, extensions, rules)
      : ""
    const readyYaml = spec.yaml?.trim() || goadYaml
    // Checked before the range is created, so a refused config does not leave an empty range behind.
    assertNoPlaceholder(readyYaml)
    const baseline = shouldCreate
      ? await createRangeOnce(host, apiKey, spec.rangeId, spec.name, spec, remember)
      : beforeText
    const rulesYaml = !readyYaml && rules.length > 0 ? configWithGoadRules(baseline, rules) : ""
    const configYaml = readyYaml || rulesYaml
    if (configYaml) {
      await uploadRangeConfig({ host, apiKey, rangeId: spec.rangeId, yaml: configYaml, baseline })
    }
    if (spec.deploy) {
      try {
        await host.deploy(apiKey, spec.rangeId, { tags: [], limit: "", onlyRoles: [], force: false })
      } catch (err) {
        if (err instanceof HotcloneBlockedError) throw err
        const prefix = shouldCreate ? "The range was created, but the deploy did not start." : "The deploy did not start."
        throw new ChangeStartedError(err instanceof Error ? err.message : prefix)
      }
    }
    const uploaded = Boolean(configYaml)
    if (shouldCreate) {
      if (spec.deploy && uploaded) return `Range ${spec.rangeId} created, the config uploaded, and a full deploy started. This entry cannot be reverted automatically.`
      if (spec.deploy) return `Range ${spec.rangeId} created and a full deploy started. This entry cannot be reverted automatically.`
      if (uploaded) return `Range ${spec.rangeId} created and the config uploaded. This entry cannot be reverted automatically.`
      return `Range ${spec.rangeId} created. This entry cannot be reverted automatically.`
    }
    const kept = uploaded && Boolean(spec.yaml?.trim()) && Boolean(beforeText)
    if (kept && spec.deploy) return `Range ${spec.rangeId} config uploaded and a full deploy started. The previous config can be restored. That does not undo the deploy.`
    if (kept) return `Range ${spec.rangeId} config uploaded. The previous copy can be restored.`
    if (spec.deploy && uploaded) return `Range ${spec.rangeId} config uploaded and a full deploy started. This entry cannot be reverted automatically.`
    if (spec.deploy) return `Range ${spec.rangeId} full deploy started. This entry cannot be reverted automatically.`
    if (uploaded) return `Range ${spec.rangeId} config uploaded. This entry cannot be reverted automatically.`
    return `Range ${spec.rangeId} updated. This entry cannot be reverted automatically.`
  }
  if (kind === "range_delete") {
    await host.deleteRange(apiKey, rangeId)
    return `Range ${rangeId} deleted. This entry cannot be reverted automatically.`
  }
  const spec = JSON.parse(afterText) as { host?: string; module?: string; command?: string }
  if (!spec.host || !spec.module || !spec.command) throw new Error("The stored guest command is incomplete.")
  const output = await host.runGuest(apiKey, rangeId, spec.host, spec.module, spec.command)
  return clipText(output || "Command finished with no output.", LUXAI_LIMITS.outputMax)
}

export async function revertStoredChange(
  kind: string,
  rangeId: string,
  beforeText: string,
  afterText: string,
  host: LuxaiHost,
  apiKey: string,
): Promise<string> {
  if (kind === "range_create") {
    const spec = JSON.parse(afterText) as { rangeId?: string; create?: boolean; yaml?: string; deploy?: boolean }
    const uploaded = spec.yaml?.trim()
    if (spec.create === false && spec.rangeId && uploaded && beforeText) {
      await uploadRangeConfig({ host, apiKey, rangeId: spec.rangeId, yaml: beforeText, baseline: uploaded, stale: REVERT_STALE })
      return spec.deploy ? "Previous range config restored. The deploy was not undone." : "Previous range config restored."
    }
  }
  if (kind !== "range_config") {
    throw new Error("This change cannot be reverted automatically. The journal still has the command or request.")
  }
  await uploadRangeConfig({ host, apiKey, rangeId, yaml: beforeText, baseline: afterText, stale: REVERT_STALE })
  return "Previous range config restored."
}
