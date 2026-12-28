/**
 * lux-host Hot Clone operations over SSH (spec §1.7).
 *
 * Every call goes through `sshExec(argv)` in `@/lib/goad/goad-ssh`, which
 * single-quotes each argument and runs `[sudo -n] lux-host <op> …`. This file
 * never builds a shell string, for root or for any other account.
 */
import "server-only"
import { sshExec } from "@/lib/goad/goad-ssh"
import {
  HOTCLONE_SOURCE_RANGE_ID,
  HOTCLONE_VMID_MAX,
  HOTCLONE_VMID_MIN,
} from "@/lib/hotclone/constants"
import { HotcloneError, isHotcloneError } from "@/lib/hotclone/errors"
import {
  parseCleanup,
  parseCloneStart,
  parseCloneStatus,
  parseConvertEfi,
  parseDependents,
  parseGuestAddresses,
  parseGuestExec,
  parseGuestReboot,
  parseHostFacts,
  parseHotcloneTags,
  parsePluginStatus,
  parseSourceGc,
  parseSourceHeal,
  parseStorageAcl,
  parseTargetProbe,
} from "@/lib/hotclone/host-parse"
import type {
  HotcloneJobCleanup,
  HotcloneConvertEfiResult,
  HotcloneDependents,
  HotcloneGuestAddresses,
  HotcloneGuestExecResult,
  HotcloneGuestShell,
  HotcloneHostFacts,
  HotcloneHostJobState,
  HotcloneHostOps,
  HotclonePlanDraft,
  HotclonePluginStatus,
  HotcloneRelease,
  HotcloneStorageAclResult,
  HotcloneTargetProbe,
} from "@/lib/hotclone/types"
import { isHotcloneTagAllowed } from "@/lib/hotclone/plugin-tags"
import { luxHostSelfUpdateStdin } from "@/lib/lux/lux-host-install"
import { ensureLuxHostCurrent } from "@/lib/lux/lux-host-sync"
import { luxHostMissingOperation } from "@/lib/range/range-deploy-host-patches"
import { getLuxHostUpdateKey } from "@/lib/settings/settings-store"

export const HELPER_OUTDATED_MESSAGE =
  "lux-host on the Ludus host is older than this LUX build. Open Settings → Host Tools to sync or reinstall lux-host."

const DEFAULT_TIMEOUT_MS = 60_000
const INSTALL_TIMEOUT_MS = 300_000
const FACTS_TIMEOUT_MS = 120_000
const DEPENDENTS_TIMEOUT_MS = 180_000
const GUEST_EXEC_DEFAULT_S = 120
const GUEST_SCRIPT_MAX_BYTES = 16_384
const PLAN_MAX_BYTES = 262_144

const TAG_RE = /^v[0-9]{1,4}\.[0-9]{1,4}\.[0-9]{1,4}$/
const COMMIT_RE = /^[0-9a-f]{40}$/
const REPO_RE = /^https:\/\/[A-Za-z0-9.-]{1,253}\/[A-Za-z0-9._/-]{1,200}$/
const RANGE_ID_RE = /^[A-Za-z0-9_-]{1,64}$/
const UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/

/**
 * Remove secrets from host text before it becomes an error message or a log:
 * `X-API-KEY: …` headers, `LUDUS_API_KEY=…` assignments, and each value in `secrets`.
 */
export function redactHostText(text: string, secrets: readonly string[] = []): string {
  let out = text
    .replace(/(X-API-KEY:\s*)\S+/gi, "$1[redacted]")
    .replace(/(LUDUS_API_KEY=)\S+/g, "$1[redacted]")
  for (const secret of secrets) {
    if (secret && secret.length >= 6) out = out.split(secret).join("[redacted]")
  }
  return out
}

let helperReady: Promise<void> | null = null

/** Memoized per process on success. Throws `helper_outdated` when the sync fails. */
async function ensureHelper(): Promise<void> {
  if (!helperReady) {
    const attempt = (async () => {
      const sync = await ensureLuxHostCurrent()
      if (!sync.ok) throw new HotcloneError("helper_outdated", HELPER_OUTDATED_MESSAGE)
    })()
    helperReady = attempt
    attempt.catch(() => {
      if (helperReady === attempt) helperReady = null
    })
  }
  return helperReady
}

/** Tests only: forget the memoized helper check. */
export function resetHostOpsForTests(): void {
  helperReady = null
}

function tail(text: string, max = 600): string {
  const t = text.trim()
  return t.length > max ? `…${t.slice(-max)}` : t
}

type OpOptions = { stdin?: string; timeoutMs?: number; secrets?: readonly string[] }

/**
 * argv → sshExec. A non-zero exit is a HotcloneError: `helper_outdated` when
 * lux-host does not know the operation, `plugin_busy` / `plugin_not_installed`
 * for those two refusals, `host_op_failed` otherwise. A timeout rejects with
 * `host_timeout` and leaves the remote process running.
 */
async function runOp(argv: readonly string[], opts: OpOptions = {}): Promise<{ stdout: string; stderr: string }> {
  await ensureHelper()
  const op = argv[0]
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const secrets = opts.secrets ?? []
  const call = sshExec([...argv], undefined, opts.stdin != null ? { stdin: opts.stdin } : undefined)
  call.catch(() => undefined)
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new HotcloneError("host_timeout", `lux-host ${op} did not finish within ${Math.round(timeoutMs / 1000)} s.`)),
      timeoutMs,
    )
  })
  let result: { stdout: string; stderr: string; code: number }
  try {
    result = await Promise.race([call, timeout])
  } catch (err) {
    if (isHotcloneError(err)) throw err
    const message = err instanceof Error ? err.message : String(err)
    throw new HotcloneError("host_op_failed", `lux-host ${op}: ${redactHostText(message, secrets)}`)
  } finally {
    if (timer) clearTimeout(timer)
  }
  const stderr = redactHostText(result.stderr, secrets)
  if (result.code !== 0) {
    if (luxHostMissingOperation(stderr)) throw new HotcloneError("helper_outdated", HELPER_OUTDATED_MESSAGE)
    const detail = tail(stderr) || tail(redactHostText(result.stdout, secrets)) || "no output"
    if (result.code === 2 && /lux-host: busy\b/.test(stderr)) {
      throw new HotcloneError("plugin_busy", "The Ludus host is running a Hot Clone, a Ludus deploy, or a Packer build. Try again when it finishes.")
    }
    if (result.code === 2 && /lux-host: not installed\b/.test(stderr)) {
      throw new HotcloneError("plugin_not_installed", "pve-hotclone is not installed on the Ludus host.")
    }
    throw new HotcloneError("host_op_failed", `lux-host ${op} failed (exit ${result.code}): ${detail}`)
  }
  return { stdout: result.stdout, stderr }
}

async function runStdout(argv: readonly string[], opts?: OpOptions): Promise<string> {
  return (await runOp(argv, opts)).stdout
}

/** Shape errors from a parser become `host_op_failed` with the parser's message. */
function parsed<T>(op: string, parse: () => T): T {
  try {
    return parse()
  } catch (err) {
    throw new HotcloneError("host_op_failed", err instanceof Error ? err.message : `lux-host ${op} output is not readable`)
  }
}

/** A VM the helper kept is still there, the same as one it failed to destroy. */
function assertAllRemoved(rows: ReadonlyArray<{ vmid: number; status: string; error?: string }>): void {
  const left = rows.filter((row) => row.status === "error" || row.status === "kept")
  if (left.length === 0) return
  const list = left.map((row) => (row.error ? `${row.vmid} (${row.error})` : String(row.vmid))).join(", ")
  throw new HotcloneError("host_op_failed", `hotclone cleanup did not remove VM ${list}.`)
}

function opLog(out: { stdout: string; stderr: string }, secrets: readonly string[] = []): string {
  return redactHostText([out.stdout.trim(), out.stderr.trim()].filter(Boolean).join("\n"), secrets)
}

function badRequest(message: string): HotcloneError {
  return new HotcloneError("bad_request", message)
}

function checkRangeId(rangeId: string, label = "range ID"): string {
  if (!RANGE_ID_RE.test(rangeId)) throw badRequest(`Invalid ${label}.`)
  return rangeId
}

function checkSourceRangeId(rangeId: string): string {
  if (!HOTCLONE_SOURCE_RANGE_ID.test(rangeId)) {
    throw badRequest("Target range ID must be an HC* Hot Clone source range.")
  }
  return rangeId
}

function checkVmid(vmid: number): string {
  if (!Number.isInteger(vmid) || vmid < 1 || vmid > 999_999_999) throw badRequest(`Invalid VMID ${vmid}.`)
  return String(vmid)
}

function checkBandVmid(vmid: number): string {
  checkVmid(vmid)
  if (vmid < HOTCLONE_VMID_MIN || vmid > HOTCLONE_VMID_MAX) {
    throw badRequest(`VMID ${vmid} is outside the Hot Clone band ${HOTCLONE_VMID_MIN}-${HOTCLONE_VMID_MAX}.`)
  }
  return String(vmid)
}

function checkNonBandVmid(vmid: number): string {
  checkVmid(vmid)
  if (vmid < 100 || vmid >= HOTCLONE_VMID_MIN) {
    throw badRequest(`VMID ${vmid} must be between 100 and ${HOTCLONE_VMID_MIN - 1}.`)
  }
  return String(vmid)
}

function vmidCsv(vmids: readonly number[], mode: "band" | "non-band" | "any"): string {
  if (vmids.length === 0 || vmids.length > 64) throw badRequest("Between 1 and 64 VMIDs are required.")
  const check = mode === "band" ? checkBandVmid : mode === "non-band" ? checkNonBandVmid : checkVmid
  return vmids.map(check).join(",")
}

function checkUuid(uuid: string): string {
  if (!UUID_RE.test(uuid)) throw badRequest("Invalid job ID.")
  return uuid
}

function checkTag(tag: string): string {
  if (!TAG_RE.test(tag)) throw badRequest("The tag must look like v1.2.3.")
  return tag
}

function checkAllowedTag(tag: string): string {
  const value = checkTag(tag.trim())
  if (!isHotcloneTagAllowed(value)) {
    throw badRequest(`Tag ${value} is outside the pve-hotclone 0.2.x releases this LUX build installs.`)
  }
  return value
}

function checkCommit(commit: string): string {
  const value = commit.trim().toLowerCase()
  if (!COMMIT_RE.test(value)) throw badRequest("The commit must be a full 40-character SHA.")
  return value
}

function checkRepo(repo: string): string {
  const trimmed = repo.trim().replace(/\/+$/, "").replace(/\.git$/, "")
  if (!REPO_RE.test(trimmed) || trimmed.includes("..")) throw badRequest("The repository must be an https:// URL.")
  return trimmed
}

function requireUpdateKey(): string {
  const key = getLuxHostUpdateKey()
  if (!key) {
    throw new HotcloneError(
      "update_key_missing",
      "A custom pve-hotclone source needs the lux-host update key. Sync or reinstall lux-host in Settings → Host Tools first.",
    )
  }
  return key
}

function signedTagBody(repo: string, tag: string): string {
  return `repo=${checkRepo(repo)}\ntag=${checkAllowedTag(tag)}\n`
}

export const hostOps: HotcloneHostOps = {
  async status(): Promise<HotclonePluginStatus> {
    const stdout = await runStdout(["hotclone-status"])
    return parsed("hotclone-status", () => parsePluginStatus(stdout))
  },

  async resolveDefaultRelease(): Promise<HotcloneRelease | null> {
    const stdout = await runStdout(["hotclone-tags"], { timeoutMs: 20_000 })
    return parsed("hotclone-tags", () => parseHotcloneTags(stdout))
  },

  async resolveDefaultTag(tag: string): Promise<HotcloneRelease | null> {
    checkAllowedTag(tag)
    const stdout = await runStdout(["hotclone-tags", "tag", tag], { timeoutMs: 20_000 })
    return parsed("hotclone-tags", () => parseHotcloneTags(stdout))
  },

  async resolveSignedTag(repo: string, tag: string): Promise<HotcloneRelease | null> {
    const body = signedTagBody(repo, tag)
    const key = requireUpdateKey()
    const stdin = luxHostSelfUpdateStdin(body, key)
    const stdout = await runStdout(["hotclone-tags", "signed"], { stdin, timeoutMs: 20_000, secrets: [key] })
    return parsed("hotclone-tags", () => parseHotcloneTags(stdout))
  },

  async installPinned(tag: string, commit: string): Promise<string> {
    checkAllowedTag(tag)
    checkCommit(commit)
    return opLog(await runOp(["hotclone-install", "pinned", tag, commit.toLowerCase()], { timeoutMs: INSTALL_TIMEOUT_MS }))
  },

  async installSigned(source: { repo: string; tag: string; commit: string }): Promise<string> {
    const repo = checkRepo(source.repo)
    const tag = checkAllowedTag(source.tag)
    const commit = checkCommit(source.commit)
    const key = requireUpdateKey()
    const body = `repo=${repo}\ncommit=${commit}\ntag=${tag}\n`
    const stdin = luxHostSelfUpdateStdin(body, key)
    const secrets = [key]
    return opLog(await runOp(["hotclone-install", "signed", tag], { stdin, timeoutMs: INSTALL_TIMEOUT_MS, secrets }), secrets)
  },

  async repair(): Promise<string> {
    return opLog(await runOp(["hotclone-repair"], { timeoutMs: INSTALL_TIMEOUT_MS }))
  },

  async uninstall(): Promise<string> {
    return opLog(await runOp(["hotclone-uninstall"], { timeoutMs: INSTALL_TIMEOUT_MS }))
  },

  async facts(rangeId: string): Promise<HotcloneHostFacts> {
    const stdout = await runStdout(["hotclone-facts", checkRangeId(rangeId)], { timeoutMs: FACTS_TIMEOUT_MS })
    return parsed("hotclone-facts", () => parseHostFacts(stdout))
  },

  async targetProbe(rangeId: string, rangeNumber: number): Promise<HotcloneTargetProbe> {
    if (!Number.isInteger(rangeNumber) || rangeNumber < 1 || rangeNumber > 9999) throw badRequest("Invalid range number.")
    const stdout = await runStdout(["hotclone-target-probe", checkRangeId(rangeId), String(rangeNumber)])
    return parsed("hotclone-target-probe", () => parseTargetProbe(stdout))
  },

  async cloneStart(jobUuid: string, srcRangeId: string, tgtRangeId: string, draft: HotclonePlanDraft): Promise<{ vmids: number[] }> {
    checkUuid(jobUuid)
    checkRangeId(srcRangeId, "source range ID")
    checkRangeId(tgtRangeId, "target range ID")
    const stdin = JSON.stringify(draft)
    if (Buffer.byteLength(stdin, "utf8") > PLAN_MAX_BYTES) throw badRequest("The clone plan is too large.")
    const stdout = await runStdout(["hotclone-clone-start", jobUuid, srcRangeId, tgtRangeId], { stdin })
    const result = parsed("hotclone-clone-start", () => parseCloneStart(stdout))
    if (result.vmids.length !== draft.targets.length) {
      throw new HotcloneError("host_op_failed", `lux-host allocated ${result.vmids.length} VMIDs for ${draft.targets.length} targets.`)
    }
    return result
  },

  async cloneStatus(jobUuid: string, offset: number): Promise<{ state: HotcloneHostJobState; rc: number | null; bytes: number; chunk: string }> {
    if (!Number.isInteger(offset) || offset < 0) throw badRequest("Invalid log offset.")
    const stdout = await runStdout(["hotclone-clone-status", checkUuid(jobUuid), String(offset)])
    return parsed("hotclone-clone-status", () => parseCloneStatus(stdout))
  },

  async cleanup(tgtRangeId: string, vmids: number[]): Promise<void> {
    if (vmids.length === 0) return
    const stdout = await runStdout(["hotclone-cleanup", checkRangeId(tgtRangeId), vmidCsv(vmids, "band")], {
      timeoutMs: INSTALL_TIMEOUT_MS,
    })
    const rows = parsed("hotclone-cleanup", () => parseCleanup(stdout))
    assertAllRemoved(rows)
  },

  async jobCleanup(jobUuid: string, tgtRangeId: string): Promise<HotcloneJobCleanup> {
    const stdout = await runStdout(["hotclone-job-cleanup", checkUuid(jobUuid), checkRangeId(tgtRangeId)], {
      timeoutMs: INSTALL_TIMEOUT_MS,
    })
    const rows = parsed("hotclone-job-cleanup", () => parseCleanup(stdout))
    return {
      removed: rows.filter((row) => row.status !== "missing" && row.status !== "kept" && row.status !== "error").map((row) => row.vmid),
      kept: rows
        .filter((row) => row.status === "kept" || row.status === "error")
        .map((row) => ({ vmid: row.vmid, reason: row.error ?? row.status })),
    }
  },

  async guestReboot(tgtRangeId: string, vmid: number, waitSeconds: number): Promise<{ method: "reboot" | "stopstart"; agentOk: boolean; macs: string[] }> {
    if (!Number.isInteger(waitSeconds) || waitSeconds < 30 || waitSeconds > 600) throw badRequest("The wait must be 30 to 600 seconds.")
    const stdout = await runStdout(["hotclone-guest-reboot", checkRangeId(tgtRangeId), checkBandVmid(vmid), String(waitSeconds)], {
      timeoutMs: waitSeconds * 1000 + 150_000,
    })
    return parsed("hotclone-guest-reboot", () => parseGuestReboot(stdout))
  },

  async dependents(sourceVmids: number[]): Promise<HotcloneDependents> {
    if (sourceVmids.length === 0) return { dependents: [], layerBytes: 0 }
    const stdout = await runStdout(["hotclone-dependents", vmidCsv(sourceVmids, "any")], { timeoutMs: DEPENDENTS_TIMEOUT_MS })
    return parsed("hotclone-dependents", () => parseDependents(stdout))
  },

  async sourceHeal(srcRangeId: string): Promise<Array<{ vmid: number; status: string; action: "none" | "resumed" | "failed" }>> {
    const stdout = await runStdout(["hotclone-source-heal", checkRangeId(srcRangeId)], { timeoutMs: 120_000 })
    return parseSourceHeal(stdout)
  },

  async sourceGc(sourceVmids: number[]): Promise<{ freedBytes: number; removed: number; skipped: string[] }> {
    if (sourceVmids.length === 0) return { freedBytes: 0, removed: 0, skipped: [] }
    const stdout = await runStdout(["hotclone-source-gc", vmidCsv(sourceVmids, "any")], { timeoutMs: DEPENDENTS_TIMEOUT_MS })
    return parsed("hotclone-source-gc", () => parseSourceGc(stdout))
  },

  async setOnboot(vmids: number[]): Promise<void> {
    const ids = [...new Set(vmids.filter((vmid) => Number.isInteger(vmid) && vmid > 0))]
    if (ids.length === 0) return
    await runStdout(["hotclone-onboot", vmidCsv(ids, "any")], { timeoutMs: 60_000 })
  },

  async goadCloneWorkspace(args: {
    goadPath: string; srcInstance: string; dstInstance: string; dstUser: string
    srcRangeId: string; dstRangeId: string; srcOctet: number; dstOctet: number; jobUuid: string
  }): Promise<void> {
    for (const octet of [args.srcOctet, args.dstOctet]) {
      if (!Number.isInteger(octet) || octet < 1 || octet > 255) throw badRequest(`Invalid range octet ${octet}.`)
    }
    const stdout = await runStdout(
      [
        "goad-clone-workspace",
        args.goadPath,
        args.srcInstance,
        args.dstInstance,
        args.dstUser,
        checkRangeId(args.srcRangeId, "source range ID"),
        checkRangeId(args.dstRangeId, "target range ID"),
        String(args.srcOctet),
        String(args.dstOctet),
        checkUuid(args.jobUuid),
      ],
      { timeoutMs: FACTS_TIMEOUT_MS },
    )
    if (!stdout.split("\n").some((line) => line.trim() === `instance=${args.dstInstance}`)) {
      throw new HotcloneError("host_op_failed", "lux-host goad-clone-workspace did not report the new instance.")
    }
  },

  async goadRemoveWorkspace(goadPath: string, instanceId: string, jobUuid: string): Promise<void> {
    const stdout = await runStdout(["goad-remove-workspace", goadPath, instanceId, checkUuid(jobUuid)])
    if (!/^removed=yes$/m.test(stdout)) {
      throw new HotcloneError("host_op_failed", "lux-host goad-remove-workspace did not confirm the removal.")
    }
  },

  async guestExec(
    tgtRangeId: string, vmid: number, shell: HotcloneGuestShell, script: string, timeoutSeconds = GUEST_EXEC_DEFAULT_S,
  ): Promise<HotcloneGuestExecResult> {
    if (shell !== "sh" && shell !== "powershell") throw badRequest("The shell must be sh or powershell.")
    if (!Number.isInteger(timeoutSeconds) || timeoutSeconds < 10 || timeoutSeconds > 600) {
      throw badRequest("The guest timeout must be 10 to 600 seconds.")
    }
    const bytes = Buffer.byteLength(script, "utf8")
    if (bytes === 0 || bytes > GUEST_SCRIPT_MAX_BYTES || script.includes("\0")) {
      throw badRequest(`A guest script must be 1 to ${GUEST_SCRIPT_MAX_BYTES} bytes with no NUL.`)
    }
    const stdout = await runStdout(
      ["hotclone-guest-exec", checkRangeId(tgtRangeId), checkBandVmid(vmid), shell, String(timeoutSeconds)],
      { stdin: script, timeoutMs: (timeoutSeconds + 30) * 1000 },
    )
    return parsed("hotclone-guest-exec", () => parseGuestExec(stdout))
  },

  async guestAddresses(tgtRangeId: string, vmids: number[]): Promise<HotcloneGuestAddresses[]> {
    if (vmids.length === 0) return []
    const stdout = await runStdout(["hotclone-guest-addrs", checkRangeId(tgtRangeId), vmidCsv(vmids, "band")], {
      timeoutMs: vmids.length * 16_000 + 30_000,
    })
    return parsed("hotclone-guest-addrs", () => parseGuestAddresses(stdout))
  },

  async sourceCloneStart(
    jobUuid: string, srcRangeId: string, tgtRangeId: string, draft: HotclonePlanDraft,
  ): Promise<{ vmids: number[] }> {
    checkUuid(jobUuid)
    checkRangeId(srcRangeId, "source range ID")
    checkSourceRangeId(tgtRangeId)
    if (srcRangeId === tgtRangeId) throw badRequest("Source and target range IDs must differ.")
    const stdin = JSON.stringify(draft)
    if (Buffer.byteLength(stdin, "utf8") > PLAN_MAX_BYTES) throw badRequest("The clone plan is too large.")
    const stdout = await runStdout(["hotclone-source-clone-start", jobUuid, srcRangeId, tgtRangeId], { stdin })
    const result = parsed("hotclone-source-clone-start", () => parseCloneStart(stdout))
    if (result.vmids.length !== draft.targets.length) {
      throw new HotcloneError("host_op_failed", `lux-host allocated ${result.vmids.length} VMIDs for ${draft.targets.length} targets.`)
    }
    return result
  },

  async sourceCleanup(jobUuid: string, tgtRangeId: string, vmids: number[]): Promise<void> {
    if (vmids.length === 0) return
    const stdout = await runStdout(
      ["hotclone-source-cleanup", checkUuid(jobUuid), checkSourceRangeId(tgtRangeId), vmidCsv(vmids, "non-band")],
      { timeoutMs: INSTALL_TIMEOUT_MS },
    )
    const rows = parsed("hotclone-source-cleanup", () => parseCleanup(stdout))
    assertAllRemoved(rows)
  },

  async sourceGuestExec(
    jobUuid: string, tgtRangeId: string, vmid: number, shell: HotcloneGuestShell, script: string, timeoutSeconds = GUEST_EXEC_DEFAULT_S,
  ): Promise<HotcloneGuestExecResult> {
    if (shell !== "sh" && shell !== "powershell") throw badRequest("The shell must be sh or powershell.")
    if (!Number.isInteger(timeoutSeconds) || timeoutSeconds < 10 || timeoutSeconds > 600) {
      throw badRequest("The guest timeout must be 10 to 600 seconds.")
    }
    const bytes = Buffer.byteLength(script, "utf8")
    if (bytes === 0 || bytes > GUEST_SCRIPT_MAX_BYTES || script.includes("\0")) {
      throw badRequest(`A guest script must be 1 to ${GUEST_SCRIPT_MAX_BYTES} bytes with no NUL.`)
    }
    const stdout = await runStdout(
      ["hotclone-source-guest-exec", checkUuid(jobUuid), checkSourceRangeId(tgtRangeId), checkNonBandVmid(vmid), shell, String(timeoutSeconds)],
      { stdin: script, timeoutMs: (timeoutSeconds + 30) * 1000 },
    )
    return parsed("hotclone-source-guest-exec", () => parseGuestExec(stdout))
  },

  async sourceGuestAddresses(jobUuid: string, tgtRangeId: string, vmids: number[]): Promise<HotcloneGuestAddresses[]> {
    if (vmids.length === 0) return []
    const stdout = await runStdout(
      ["hotclone-source-guest-addrs", checkUuid(jobUuid), checkSourceRangeId(tgtRangeId), vmidCsv(vmids, "non-band")],
      { timeoutMs: vmids.length * 16_000 + 30_000 },
    )
    return parsed("hotclone-source-guest-addrs", () => parseGuestAddresses(stdout))
  },

  async sourceFinalize(jobUuid: string, tgtRangeId: string): Promise<void> {
    const stdout = await runStdout(["hotclone-source-finalize", checkUuid(jobUuid), checkSourceRangeId(tgtRangeId)])
    if (!/^finalized=yes$/m.test(stdout)) {
      throw new HotcloneError("host_op_failed", "lux-host hotclone-source-finalize did not confirm finalization.")
    }
  },

  async convertEfiDisk(rangeId: string, vmid: number, storage: string): Promise<HotcloneConvertEfiResult> {
    const s = storage.trim()
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(s)) throw badRequest("Invalid Proxmox storage ID.")
    const stdout = await runStdout(
      ["hotclone-convert-efi", checkSourceRangeId(rangeId), checkNonBandVmid(vmid), s],
      { timeoutMs: 480_000 },
    )
    return parsed("hotclone-convert-efi", () => parseConvertEfi(stdout))
  },

  async ensureStorageAcl(linuxUser: string, storageId?: string): Promise<HotcloneStorageAclResult> {
    if (linuxUser !== "hotclone") throw badRequest("Storage ACL sync only applies to the hotclone operator user.")
    const argv = ["hotclone-ensure-storage-acl", linuxUser]
    if (storageId?.trim()) {
      const s = storageId.trim()
      if (!/^[A-Za-z][A-Za-z0-9._-]{0,63}$/.test(s)) throw badRequest("Invalid Proxmox storage ID.")
      argv.push(s)
    }
    const stdout = await runStdout(argv)
    return parsed("hotclone-ensure-storage-acl", () => parseStorageAcl(stdout))
  },
}
