/**
 * Plugin install, check, repair, and uninstall (spec §5.1).
 *
 * The status cache holds host-wide facts only (no user data), so one key
 * serves every admin.
 */
import "server-only"
import { TtlCache } from "@/lib/core/server-cache"
import { HOTCLONE_DEFAULT_REPO, HOTCLONE_STATUS_TTL_MS } from "@/lib/hotclone/constants"
import { HotcloneError, isHotcloneError } from "@/lib/hotclone/errors"
import { hostOps } from "@/lib/hotclone/host-ops"
import { withPluginVerdict } from "@/lib/hotclone/host-parse"
import { isOfficialPluginSource, normalizePluginRepo, pluginUpdateOffer } from "@/lib/hotclone/plugin-update"
import { HOTCLONE_TAG_MOVED, HOTCLONE_TAGS_UNAVAILABLE, isHotcloneTagAllowed } from "@/lib/hotclone/plugin-tags"
import { listActiveJobs, listSources } from "@/lib/hotclone/store"
import type {
  HotclonePluginAction,
  HotclonePluginActionRequest,
  HotclonePluginActionResponse,
  HotclonePluginStatus,
  HotcloneRelease,
} from "@/lib/hotclone/types"
import { writeAppLog } from "@/lib/logs/app-log"

const STATUS_KEY = "plugin"
const statusCache = new TtlCache<HotclonePluginStatus>(HOTCLONE_STATUS_TTL_MS, 1)
/** Serve a stale host status immediately while refreshing in the background. */
const PLUGIN_STALE_MS = 60 * 60_000
let lastKnownStatus: { value: HotclonePluginStatus; at: number } | null = null
let bgRefreshInflight: Promise<void> | null = null

const ACTIONS: readonly HotclonePluginAction[] = ["install", "update", "repair", "uninstall", "check", "resolve"]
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

async function attachRelease(status: HotclonePluginStatus): Promise<HotclonePluginStatus> {
  try {
    const release = await hostOps.resolveDefaultRelease()
    status.release = release
    status.releaseError = release ? null : HOTCLONE_TAGS_UNAVAILABLE
  } catch {
    status.release = null
    status.releaseError = HOTCLONE_TAGS_UNAVAILABLE
  }
  return status
}

async function readStatus(): Promise<HotclonePluginStatus> {
  try {
    // Re-derive `problem` and `ready` here so the §5.1 order holds whatever the parser did.
    // Tag lookup is separate: a dead git remote must not hide the installed plugin.
    const next = await attachRelease(withPluginVerdict(await hostOps.status()))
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
  | { kind: "pinned"; tag: string; commit: string }
  | { kind: "signed"; source: { repo: string; tag: string; commit: string } }

/**
 * The default repository installs through `pinned`, which forces the helper's
 * own repo URL. Any other https repository is `signed`. The commit is the one
 * Host Tools showed; the helper resolves the tag again and refuses a mismatch.
 */
export function chooseInstall(source: { repo: string; tag: string; commit: string }): HotcloneInstallChoice {
  const repo = source.repo.trim().replace(/\/+$/, "").replace(/\.git$/, "")
  const tag = source.tag.trim()
  const commit = source.commit.trim().toLowerCase()
  if (!REPO_RE.test(repo) || repo.includes("..")) {
    throw new HotcloneError("bad_request", "The repository must be an https:// URL.")
  }
  if (!TAG_RE.test(tag) || !isHotcloneTagAllowed(tag)) {
    throw new HotcloneError("bad_request", "The tag must be a pve-hotclone 0.2.x release, such as v0.2.0.")
  }
  if (!COMMIT_RE.test(commit)) throw new HotcloneError("bad_request", "The commit must be a full 40-character SHA.")
  if (normalizePluginRepo(repo) === normalizePluginRepo(HOTCLONE_DEFAULT_REPO)) return { kind: "pinned", tag, commit }
  return { kind: "signed", source: { repo, tag, commit } }
}

function checkExpect(expect: { tag: string; commit: string } | undefined): { tag: string; commit: string } {
  if (!expect) throw new HotcloneError("bad_request", "Install needs the tag and commit Host Tools showed.")
  const tag = expect.tag.trim()
  const commit = expect.commit.trim().toLowerCase()
  if (!TAG_RE.test(tag) || !isHotcloneTagAllowed(tag)) {
    throw new HotcloneError("bad_request", "The tag must be a pve-hotclone 0.2.x release, such as v0.2.0.")
  }
  if (!COMMIT_RE.test(commit)) throw new HotcloneError("bad_request", "The commit must be a full 40-character SHA.")
  return { tag, commit }
}

/** The tag the UI showed must still be the tag the host resolves. */
async function requireFreshTag(tag: string, commit: string, live: HotcloneRelease | null): Promise<HotcloneRelease> {
  if (!live) throw new HotcloneError("bad_request", HOTCLONE_TAGS_UNAVAILABLE)
  if (live.tag !== tag || live.commit.trim().toLowerCase() !== commit) {
    throw new HotcloneError("bad_request", HOTCLONE_TAG_MOVED)
  }
  return live
}

function parseExpect(value: unknown): { tag: string; commit: string } | undefined {
  if (value == null) return undefined
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new HotcloneError("bad_request", "expect needs tag and commit.")
  }
  const e = value as Record<string, unknown>
  if (typeof e.tag !== "string" || typeof e.commit !== "string") {
    throw new HotcloneError("bad_request", "expect needs tag and commit.")
  }
  return { tag: e.tag, commit: e.commit }
}

function parseSource(value: unknown, commitRequired: boolean): { repo: string; tag: string; commit: string } {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new HotcloneError("bad_request", "A source needs repo, tag, and commit.")
  }
  const s = value as Record<string, unknown>
  if (typeof s.repo !== "string" || typeof s.tag !== "string" || (commitRequired && typeof s.commit !== "string")) {
    throw new HotcloneError("bad_request", "A source needs repo, tag, and commit.")
  }
  return { repo: s.repo, tag: s.tag, commit: typeof s.commit === "string" ? s.commit : "" }
}

/** Request body → typed request. Throws `bad_request`. */
export function parsePluginActionRequest(body: unknown): HotclonePluginActionRequest {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new HotcloneError("bad_request", "Send a JSON object with an action.")
  }
  const b = body as Record<string, unknown>
  const action = b.action as HotclonePluginAction
  if (!ACTIONS.includes(action)) {
    throw new HotcloneError("bad_request", "The action must be install, update, repair, uninstall, check, or resolve.")
  }
  const expect = parseExpect(b.expect)
  if (action === "resolve") return { action, source: parseSource(b.source, false) }
  if (action === "install") {
    if (b.source != null && expect) {
      throw new HotcloneError("bad_request", "Send a source or the tag Host Tools showed, not both.")
    }
    if (b.source != null) return { action, source: parseSource(b.source, true) }
    return expect ? { action, expect } : { action }
  }
  if (action === "update") {
    if (b.source != null) throw new HotcloneError("bad_request", "Only install takes a source.")
    return expect ? { action, expect } : { action }
  }
  if (b.source != null || expect) throw new HotcloneError("bad_request", "Only install takes a source.")
  return { action }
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
  if (action === "resolve") {
    if (!req.source) throw new HotcloneError("bad_request", "A source needs repo and tag.")
    const tag = req.source.tag.trim()
    if (!isHotcloneTagAllowed(tag)) {
      throw new HotcloneError("bad_request", "The tag must be a pve-hotclone 0.2.x release, such as v0.2.0.")
    }
    const official = normalizePluginRepo(req.source.repo) === normalizePluginRepo(HOTCLONE_DEFAULT_REPO)
    let release: HotcloneRelease | null
    try {
      release = official
        ? await hostOps.resolveDefaultTag(tag)
        : await hostOps.resolveSignedTag(req.source.repo, tag)
    } catch (err) {
      const blocked = isHotcloneError(err) && (err.code === "update_key_missing" || err.code === "bad_request")
      logAction(action, actor, blocked ? "blocked" : "failure", isHotcloneError(err) ? err.code : undefined)
      throw err
    }
    if (!release) {
      logAction(action, actor, "blocked", "offline")
      throw new HotcloneError("bad_request", HOTCLONE_TAGS_UNAVAILABLE)
    }
    logAction(action, actor, "success", `${release.tag} ${release.commit}`)
    return { ok: true, status: await getPluginStatus(), log: "", release }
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
          throw new HotcloneError("bad_request", "A custom pve-hotclone source is installed. Uninstall it before installing from the default repository.")
        }
        const shown = checkExpect(req.expect)
        const live = await requireFreshTag(shown.tag, shown.commit, await hostOps.resolveDefaultRelease())
        if (!pluginUpdateOffer(current, live)) {
          throw new HotcloneError("bad_request", "pve-hotclone is already that release.")
        }
        detail = `pinned ${live.tag} ${live.commit}`
        log = await hostOps.installPinned(live.tag, live.commit)
      } else if (req.source) {
        const choice = chooseInstall(req.source)
        if (choice.kind === "pinned") {
          const live = await requireFreshTag(choice.tag, choice.commit, await hostOps.resolveDefaultTag(choice.tag))
          detail = `pinned ${live.tag} ${live.commit}`
          log = await hostOps.installPinned(live.tag, live.commit)
        } else {
          const live = await requireFreshTag(
            choice.source.tag,
            choice.source.commit,
            await hostOps.resolveSignedTag(choice.source.repo, choice.source.tag),
          )
          detail = `signed ${choice.source.repo} ${live.tag} ${live.commit}`
          log = await hostOps.installSigned({ ...choice.source, commit: live.commit })
        }
      } else {
        const shown = checkExpect(req.expect)
        const live = await requireFreshTag(shown.tag, shown.commit, await hostOps.resolveDefaultRelease())
        detail = `pinned ${live.tag} ${live.commit}`
        log = await hostOps.installPinned(live.tag, live.commit)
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
