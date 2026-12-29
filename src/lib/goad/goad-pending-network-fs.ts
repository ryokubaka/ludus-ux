/**
 * Filesystem helpers for DATA_DIR/pending-network/{instanceId}.json
 * (shared by API route and server-side post-GOAD workflow).
 */

import { randomUUID } from "crypto"
import fs from "fs"
import path from "path"

function pendingNetworkDir(): string {
  const dataDir = process.env.DATA_DIR || path.join(process.cwd(), "data")
  return path.join(dataDir, "pending-network")
}

/** Instance ids are a single path segment. They never contain separators or "..". */
export const INSTANCE_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/

export class InvalidInstanceIdError extends Error {
  constructor() {
    super("Invalid instance id")
    this.name = "InvalidInstanceIdError"
  }
}

export function assertSafeInstanceId(instanceId: string): string {
  const id = instanceId.trim()
  if (!INSTANCE_ID_PATTERN.test(id)) {
    throw new InvalidInstanceIdError()
  }
  return id
}

export function pendingNetworkJsonPath(instanceId: string): string {
  const id = assertSafeInstanceId(instanceId)
  const root = path.resolve(pendingNetworkDir())
  const filePath = path.resolve(root, `${id}.json`)
  if (filePath !== path.join(root, `${id}.json`)) {
    throw new InvalidInstanceIdError()
  }
  return filePath
}

export type PendingNetworkEnvelope = {
  snapshot: Record<string, unknown>
  savedAt?: number
  username?: string
}

/** Names the newest rules an instance was given. It stays after they were claimed. */
function generationPath(instanceId: string): string {
  return `${pendingNetworkJsonPath(instanceId)}.generation`
}

/** Older rules that are still held somewhere can no longer be put back after this. */
export function startPendingNetworkGeneration(instanceId: string): string {
  const generation = randomUUID()
  fs.mkdirSync(pendingNetworkDir(), { recursive: true })
  fs.writeFileSync(generationPath(instanceId), generation, "utf8")
  return generation
}

/** Read this right after a claim, and hand it back with the rules if they could not be applied. */
export function pendingNetworkGeneration(instanceId: string): string {
  try {
    return fs.readFileSync(generationPath(instanceId), "utf8")
  } catch {
    return startPendingNetworkGeneration(instanceId)
  }
}

export function readPendingNetworkEnvelope(instanceId: string): PendingNetworkEnvelope | null {
  const filePath = pendingNetworkJsonPath(instanceId)
  if (!fs.existsSync(filePath)) return null
  try {
    const data = JSON.parse(fs.readFileSync(filePath, "utf8")) as {
      snapshot?: unknown
      savedAt?: number
      username?: unknown
    }
    const snap = data?.snapshot
    if (!snap || typeof snap !== "object" || Array.isArray(snap)) return null
    return {
      snapshot: snap as Record<string, unknown>,
      savedAt: typeof data.savedAt === "number" ? data.savedAt : undefined,
      username: typeof data.username === "string" ? data.username : undefined,
    }
  } catch (err) {
    if (err instanceof InvalidInstanceIdError) throw err
    return null
  }
}

/** Non-admins may read only their own snapshot. A file with no owner is admin-only. */
export function canAccessPendingNetwork(
  envelope: PendingNetworkEnvelope,
  username: string,
  isAdmin: boolean,
): boolean {
  if (isAdmin) return true
  const owner = envelope.username?.trim() ?? ""
  if (!owner) return false
  return owner.toLowerCase() === username.trim().toLowerCase()
}

/**
 * Write a pending-network snapshot to disk from the deploy handoff route.
 * The file format matches what POST .../pending-network writes so that
 * readUnlinkPendingNetworkSnapshot can consume it regardless of which path
 * created it.
 */
export function writePendingNetworkSnapshot(
  instanceId: string,
  snapshotJson: string,
  username: string,
): void {
  const filePath = pendingNetworkJsonPath(instanceId)
  startPendingNetworkGeneration(instanceId)
  // Path is one instance-id segment. The body is that lab's network rules.
  fs.writeFileSync(
    filePath,
    // codeql[js/http-to-file-access]
    JSON.stringify({
      snapshot: JSON.parse(snapshotJson),
      savedAt: Date.now(),
      username,
    }),
    "utf8",
  )
}

/**
 * Puts claimed rules back after they could not be applied. False when newer rules arrived since,
 * whether those are still waiting or already applied.
 */
export function returnPendingNetworkSnapshot(
  instanceId: string,
  snapshot: Record<string, unknown>,
  username: string,
  generation: string,
): boolean {
  if (pendingNetworkGeneration(instanceId) !== generation) return false
  writePendingNetworkSnapshot(instanceId, JSON.stringify(snapshot), username)
  return true
}

function parsePendingNetworkEnvelopeFile(filePath: string): PendingNetworkEnvelope | null {
  try {
    const data = JSON.parse(fs.readFileSync(filePath, "utf8")) as {
      snapshot?: unknown
      savedAt?: number
      username?: unknown
    }
    const snap = data?.snapshot
    if (!snap || typeof snap !== "object" || Array.isArray(snap)) return null
    return {
      snapshot: snap as Record<string, unknown>,
      savedAt: typeof data.savedAt === "number" ? data.savedAt : undefined,
      username: typeof data.username === "string" ? data.username : undefined,
    }
  } catch {
    return null
  }
}

/**
 * Atomically claim and remove the pending-network envelope for `instanceId`
 * by renaming `{instanceId}.json` to a unique `.claiming-<id>` path.
 * Only one concurrent consumer wins; losers see ENOENT and return null.
 */
export function claimPendingNetworkEnvelope(instanceId: string): PendingNetworkEnvelope | null {
  const filePath = pendingNetworkJsonPath(instanceId)
  const claimingPath = `${filePath}.claiming-${process.pid}-${randomUUID()}`
  try {
    fs.renameSync(filePath, claimingPath)
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code
    if (code === "ENOENT") return null
    return null
  }
  try {
    return parsePendingNetworkEnvelopeFile(claimingPath)
  } finally {
    try {
      fs.unlinkSync(claimingPath)
    } catch {
      /* ignore cleanup error */
    }
  }
}

/**
 * Read wizard snapshot from disk and delete the file atomically (single consumer).
 * Trusted server workflow only. HTTP routes must check the owner first.
 * @returns snapshot object, or null if missing / invalid / unreadable / already claimed
 */
export function readUnlinkPendingNetworkSnapshot(instanceId: string): Record<string, unknown> | null {
  return claimPendingNetworkEnvelope(instanceId)?.snapshot ?? null
}
