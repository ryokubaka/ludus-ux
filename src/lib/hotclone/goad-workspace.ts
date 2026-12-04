/**
 * GOAD workspace for a clone of a GOAD source (spec §0.2.11, §5.5 step 10).
 *
 * The root helper copies the source workspace to a new instance ID and rewrites it.
 * LUX then links the instance to the target range. Rollback removes only a
 * workspace that carries this job's marker file.
 */
import "server-only"
import { randomBytes } from "node:crypto"
import { getDb } from "@/lib/core/db"
import { resolveGoadPath } from "@/lib/core/runtime-paths"
import { setInstanceRangeLocal } from "@/lib/goad/goad-instance-range-store"
import { invalidateGoadInstanceCache, listGoadInstances } from "@/lib/goad/goad-ssh"
import { HotcloneError, isHotcloneError } from "@/lib/hotclone/errors"
import { hostOps } from "@/lib/hotclone/host-ops"
import type { HotcloneSourceInternal } from "@/lib/hotclone/types"
import { setOwnership } from "@/lib/range/range-ownership-store"

const INSTANCE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/
const LEADING_HEX_RE = /^[0-9a-f]{4,}(?=-|$)/i

function randomHex6(): string {
  return randomBytes(3).toString("hex")
}

/**
 * `a3f1c2-goad-mini-ludus` → `7be04d-goad-mini-ludus`. A source ID with no leading
 * hex run gets six hex characters and a hyphen in front. Retries while the ID is in `existing`.
 */
export function newGoadInstanceId(sourceInstanceId: string, existing: Set<string>, hex: () => string = randomHex6): string {
  const src = sourceInstanceId.trim()
  const run = LEADING_HEX_RE.exec(src)?.[0]
  const rest = run ? src.slice(run.length) : `-${src}`
  for (let attempt = 0; attempt < 64; attempt++) {
    const id = `${hex()}${rest}`.slice(0, 64).replace(/-+$/, "")
    if (id !== src && INSTANCE_ID_RE.test(id) && !existing.has(id)) return id
  }
  throw new HotcloneError("goad_workspace_failed", "Could not find a free GOAD instance ID. Try again.")
}

function wrap(err: unknown, what: string): HotcloneError {
  const detail = err instanceof Error ? err.message : String(err)
  if (isHotcloneError(err) && err.code === "helper_outdated") return err
  return new HotcloneError("goad_workspace_failed", `${what}: ${detail}`)
}

async function existingInstanceIds(): Promise<Set<string>> {
  invalidateGoadInstanceCache()
  return new Set((await listGoadInstances()).map((i) => i.instanceId))
}

/** A free instance ID for a clone of `source`. The deploy job stores it before the workspace is copied. */
export async function chooseGoadCloneInstanceId(source: HotcloneSourceInternal): Promise<string> {
  if (!source.goadInstanceId) {
    throw new HotcloneError("goad_workspace_failed", "The source has no GOAD workspace on record. Run Recheck on the source.")
  }
  try {
    return newGoadInstanceId(source.goadInstanceId, await existingInstanceIds())
  } catch (err) {
    throw wrap(err, "Could not list GOAD instances")
  }
}

/**
 * Copies the source workspace for the target range and links it.
 * With `instanceId`, a workspace that already exists under that ID is kept: a
 * resumed job does not copy twice.
 */
export async function registerGoadClone(args: {
  source: HotcloneSourceInternal; targetRangeId: string; srcOctet: number; tgtOctet: number
  targetLinuxUser: string; targetUserId: string | undefined; actor: string; jobUuid: string
  /** Chosen by the caller and stored in the job state. Omitted → a new ID. */
  instanceId?: string
}): Promise<{ instanceId: string }> {
  const { source } = args
  if (!source.goadInstanceId) {
    throw new HotcloneError("goad_workspace_failed", "The source has no GOAD workspace on record. Run Recheck on the source.")
  }
  const dstUser = args.targetLinuxUser.trim()
  if (!dstUser) throw new HotcloneError("goad_workspace_failed", "No Linux account is known for the target user.")

  let existing: Set<string>
  try {
    existing = await existingInstanceIds()
  } catch (err) {
    throw wrap(err, "Could not list GOAD instances")
  }
  const instanceId = args.instanceId ?? newGoadInstanceId(source.goadInstanceId, existing)
  if (!INSTANCE_ID_RE.test(instanceId) || instanceId === source.goadInstanceId) {
    throw new HotcloneError("goad_workspace_failed", "Invalid GOAD instance ID for the clone.")
  }

  if (!existing.has(instanceId)) {
    try {
      await hostOps.goadCloneWorkspace({
        goadPath: resolveGoadPath().replace(/\/+$/, ""),
        srcInstance: source.goadInstanceId,
        dstInstance: instanceId,
        dstUser,
        srcRangeId: source.rangeId,
        dstRangeId: args.targetRangeId,
        srcOctet: args.srcOctet,
        dstOctet: args.tgtOctet,
        jobUuid: args.jobUuid,
      })
    } catch (err) {
      throw wrap(err, "Could not copy the GOAD workspace")
    }
  }

  setInstanceRangeLocal(instanceId, args.targetRangeId)
  if (args.targetUserId) setOwnership(args.targetRangeId, args.targetUserId, args.actor)
  invalidateGoadInstanceCache()
  return { instanceId }
}

/**
 * Rollback half: removes the cloned workspace (only when it carries this job's
 * marker) and its range link. A workspace that is already gone counts as removed.
 */
export async function unregisterGoadClone(instanceId: string, jobUuid: string): Promise<void> {
  if (!INSTANCE_ID_RE.test(instanceId)) {
    throw new HotcloneError("goad_workspace_failed", "Refusing to remove a workspace for this instance ID.")
  }
  try {
    await hostOps.goadRemoveWorkspace(resolveGoadPath().replace(/\/+$/, ""), instanceId, jobUuid)
  } catch (err) {
    const gone = isHotcloneError(err) && err.code === "host_op_failed" && /lux-host: missing /.test(err.message)
    if (!gone) throw wrap(err, `Could not remove the GOAD workspace ${instanceId}`)
  }
  getDb().prepare("DELETE FROM goad_instance_ranges WHERE instance_id = ?").run(instanceId)
  invalidateGoadInstanceCache()
}
