/**
 * Plugin install, check, repair, and uninstall (spec §5.1).
 *
 * The status cache holds host-wide facts only (no user data), so one key
 * serves every admin.
 */
import "server-only"
import { TtlCache } from "@/lib/core/server-cache"
import {
  HOTCLONE_DEFAULT_REPO,
  HOTCLONE_DEFAULT_TAG,
  HOTCLONE_PINS,
  HOTCLONE_STATUS_TTL_MS,
} from "@/lib/hotclone/constants"
import { HotcloneError, isHotcloneError } from "@/lib/hotclone/errors"
import { hostOps } from "@/lib/hotclone/host-ops"
import { withPluginVerdict } from "@/lib/hotclone/host-parse"
import { isOfficialPluginSource, pluginUpdateOffer } from "@/lib/hotclone/plugin-update"
import { listActiveJobs, listSources } from "@/lib/hotclone/store"
import type {
  HotclonePluginAction,
  HotclonePluginActionRequest,
  HotclonePluginActionResponse,
  HotclonePluginStatus,
} from "@/lib/hotclone/types"
import { writeAppLog } from "@/lib/logs/app-log"

const STATUS_KEY = "plugin"
const statusCache = new TtlCache<HotclonePluginStatus>(HOTCLONE_STATUS_TTL_MS, 1)
/** Serve a stale host status immediately while refreshing in the background. */
const PLUGIN_STALE_MS = 60 * 60_000
let lastKnownStatus: { value: HotclonePluginStatus; at: number } | null = null
let bgRefreshInflight: Promise<void> | null = null

const ACTIONS: readonly HotclonePluginAction[] = ["install", "update", "repair", "uninstall", "check"]
const TAG_RE = /^v[0-9]{1,4}\.[0-9]{1,4}\.[0-9]{1,4}$/
const COMMIT_RE = /^[0-9a-f]{40}$/
const REPO_RE = /^https:\/\/[A-Za-z0-9.-]{1,253}\/[A-Za-z0-9._/-]{1,200}$/

/** What a host with an old lux-host looks like: the status operation itself is unknown there. */
function helperOutdatedStatus(): HotclonePluginStatus {
  return withPluginVerdict({
    installed: false,
    version: null,
    parts: { cli: false, helper: false, module: false, registered: false, moduleLoads: false, api: null },
    needsRepair: false,
    busy: false,
    source: { repo: null, tag: null, commit: null },
    host: null,
    luxHostVersion: null,
    checkedAt: Date.now(),
  })
}

async function readStatus(): Promise<HotclonePluginStatus> {
  try {
    // Re-derive `problem` and `ready` here so the §5.1 order holds whatever the parser did.
    const next = withPluginVerdict(await hostOps.status())
    lastKnownStatus = { value: next, at: Date.now() }
    return next
  } catch (err) {
    if (isHotcloneError(err) && err.code === "helper_outdated") {
      const outdated = helperOutdatedStatus()
      lastKnownStatus = { value: outdated, at: Date.now() }
      return outdated
    }
    throw err
  }
}

/** Synchronous peek of the last checked plugin status (no SSH). */
export function peekPluginStatus(): HotclonePluginStatus | null {
  if (!lastKnownStatus) return null
  if (Date.now() - lastKnownStatus.at > PLUGIN_STALE_MS) return null
  return lastKnownStatus.value
}

/**
 * Cached for `HOTCLONE_STATUS_TTL_MS`, with stale-while-revalidate up to 5 minutes
 * so UI list/ready queries never block on SSH. `refresh: true` forces a live host check.
 */
export async function getPluginStatus(opts?: { refresh?: boolean }): Promise<HotclonePluginStatus> {
  if (opts?.refresh) {
    statusCache.invalidate(STATUS_KEY)
    lastKnownStatus = null
    return statusCache.resolve(STATUS_KEY, readStatus)
  }
  const fresh = statusCache.get(STATUS_KEY)
  if (fresh) return fresh
  if (lastKnownStatus && Date.now() - lastKnownStatus.at < PLUGIN_STALE_MS) {
    if (!bgRefreshInflight) {
      bgRefreshInflight = statusCache
        .resolve(STATUS_KEY, readStatus, { staleOnError: true })
        .then(() => undefined)
        .catch(() => undefined)
        .finally(() => {
          bgRefreshInflight = null
        })
    }
    return lastKnownStatus.value
  }
  try {
    return await statusCache.resolve(STATUS_KEY, readStatus, { staleOnError: true })
  } catch (err) {
    if (lastKnownStatus) return lastKnownStatus.value
    throw err
  }
}

export function invalidatePluginStatus(): void {
  statusCache.invalidate(STATUS_KEY)
  lastKnownStatus = null
}

export type HotcloneInstallChoice =
  | { kind: "pinned"; tag: string }
  | { kind: "signed"; source: { repo: string; tag: string; commit: string } }

/**
 * No source, or the default repo at a pinned tag and commit → `installPinned`.
 * Any other source must be an https repo, a vX.Y.Z tag, and a full commit → `installSigned`.
 */
export function chooseInstall(source?: { repo: string; tag: string; commit: string }): HotcloneInstallChoice {
  if (!source) return { kind: "pinned", tag: HOTCLONE_DEFAULT_TAG }
  const repo = source.repo.trim().replace(/\/+$/, "").replace(/\.git$/, "")
  const tag = source.tag.trim()
  const commit = source.commit.trim().toLowerCase()
  if (repo === HOTCLONE_DEFAULT_REPO && HOTCLONE_PINS[tag] === commit) return { kind: "pinned", tag }
  if (!REPO_RE.test(repo) || repo.includes("..")) {
    throw new HotcloneError("bad_request", "The repository must be an https:// URL.")
  }
  if (!TAG_RE.test(tag)) throw new HotcloneError("bad_request", "The tag must look like v1.2.3.")
  if (!COMMIT_RE.test(commit)) throw new HotcloneError("bad_request", "The commit must be a full 40-character SHA.")
  return { kind: "signed", source: { repo, tag, commit } }
}

/** Request body → typed request. Throws `bad_request`. */
export function parsePluginActionRequest(body: unknown): HotclonePluginActionRequest {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new HotcloneError("bad_request", "Send a JSON object with an action.")
  }
  const b = body as Record<string, unknown>
  const action = b.action as HotclonePluginAction
  if (!ACTIONS.includes(action)) {
    throw new HotcloneError("bad_request", "The action must be install, update, repair, uninstall, or check.")
  }
  if (b.source == null) return { action }
  if (action !== "install") throw new HotcloneError("bad_request", "Only install takes a source.")
  const s = b.source as Record<string, unknown>
  if (!s || typeof s !== "object" || typeof s.repo !== "string" || typeof s.tag !== "string" || typeof s.commit !== "string") {
    throw new HotcloneError("bad_request", "A source needs repo, tag, and commit.")
  }
  return { action, source: { repo: s.repo, tag: s.tag, commit: s.commit } }
}

function logAction(action: HotclonePluginAction, actor: string, outcome: "success" | "failure" | "blocked", detail?: string) {
  try {
    writeAppLog({ category: "app", event: `hotclone_plugin_${action}`, username: actor, outcome, detail: detail ?? null })
  } catch {
    // The app log is best effort. The action result is what the admin sees.
  }
}

export async function runPluginAction(req: HotclonePluginActionRequest, actor: string): Promise<HotclonePluginActionResponse> {
  const { action } = req
  if (action === "check") {
    const status = await getPluginStatus({ refresh: true })
    logAction(action, actor, "success")
    return { ok: true, status, log: "" }
  }
  if (!ACTIONS.includes(action)) throw new HotcloneError("bad_request", "Unknown plugin action.")

  if (listActiveJobs().length > 0) {
    logAction(action, actor, "blocked", "a Hot Clone job is active")
    throw new HotcloneError("plugin_busy", "A Hot Clone job is running. Try again when it finishes.")
  }
  if (action === "uninstall" && listSources().length > 0) {
    logAction(action, actor, "blocked", "sources exist")
    throw new HotcloneError("source_protected", "Delete every Hot Clone source first.")
  }

  let log: string
  let detail: string | undefined
  try {
    if (action === "install" || action === "update") {
      if (action === "update") {
        const current = await getPluginStatus({ refresh: true })
        if (!current.installed) {
          throw new HotcloneError("bad_request", "pve-hotclone is not installed.")
        }
        if (!isOfficialPluginSource(current.source)) {
          throw new HotcloneError("bad_request", "A custom pve-hotclone source is installed. Uninstall it before installing the pinned release.")
        }
        if (!pluginUpdateOffer(current)) {
          throw new HotcloneError("bad_request", "pve-hotclone is already the pinned release.")
        }
      }
      const choice = chooseInstall(action === "install" ? req.source : undefined)
      if (choice.kind === "pinned") {
        detail = `pinned ${choice.tag}`
        log = await hostOps.installPinned(choice.tag)
      } else {
        detail = `signed ${choice.source.repo} ${choice.source.tag} ${choice.source.commit}`
        log = await hostOps.installSigned(choice.source)
      }
    } else if (action === "repair") {
      log = await hostOps.repair()
    } else {
      log = await hostOps.uninstall()
    }
  } catch (err) {
    invalidatePluginStatus()
    const blocked = isHotcloneError(err) && (err.code === "plugin_busy" || err.code === "update_key_missing" || err.code === "bad_request")
    logAction(action, actor, blocked ? "blocked" : "failure", isHotcloneError(err) ? err.code : undefined)
    throw err
  }

  invalidatePluginStatus()
  const status = await getPluginStatus({ refresh: true })
  logAction(action, actor, "success", detail)
  return { ok: true, status, log }
}
