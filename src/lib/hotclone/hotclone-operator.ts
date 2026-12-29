/**
 * The Ludus user that owns Hot Clone source ranges. Created through the Ludus
 * API the first time a source is built. The API key stays in memory and is
 * validated before it is reused, because Ludus rotates a user's key without
 * touching the copy in the user's ~/.bashrc.
 */
import "server-only"
import type { UserObject } from "@/lib/core/types"
import { HotcloneError } from "@/lib/hotclone/errors"
import { LUDUS_USER_PROVISION_TIMEOUT_MS } from "@/lib/lux/proxy-ludus-timeout"
import { ludusGet, ludusRequest } from "@/lib/ludus/ludus-client"
import { ludusCallerFromGetUser } from "@/lib/ludus/ludus-user-from-profile"
import {
  readUserApiKeyFromBashrc,
  writeUserApiKeyToBashrc,
} from "@/lib/users/user-bashrc-apikey"

export const HOTCLONE_USERNAME = "hotclone"
const LINUX_USER_NAME = /^[a-z_][a-z0-9_-]{0,31}$/

export interface HotcloneOperator {
  userId: string
  /** Linux account GOAD and sudo run as. */
  linuxUser: string
  apiKey: string
}

interface Cache {
  operator: HotcloneOperator
  at: number
}

const g = globalThis as typeof globalThis & {
  __luxHotcloneOperator?: Cache
  __luxHotcloneOperatorInflight?: Promise<HotcloneOperator>
}
const CACHE_MS = 10 * 60 * 1000
const KEY_CHECK_TIMEOUT_MS = 45_000

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function usersOf(data: unknown): UserObject[] {
  if (Array.isArray(data)) return data.filter((row) => row && typeof row === "object") as UserObject[]
  if (data && typeof data === "object" && Array.isArray((data as { result?: unknown }).result)) {
    return (data as { result: UserObject[] }).result
  }
  return []
}

/** The Ludus user that owns every Hot Clone source range. */
export function findHotcloneUser(users: readonly UserObject[]): UserObject | undefined {
  return users.find((user) => {
    const id = (user.userID || "").trim().toLowerCase()
    const name = (user.name || "").trim().toLowerCase()
    const linux = (user.proxmoxUsername || "").trim().toLowerCase()
    return id === HOTCLONE_USERNAME || name === HOTCLONE_USERNAME || linux === HOTCLONE_USERNAME
  })
}

function extractKey(data: unknown): string {
  if (typeof data === "string") return data.trim()
  if (!data || typeof data !== "object") return ""
  const row = data as Record<string, unknown>
  if (typeof row.apiKey === "string") return row.apiKey.trim()
  if (typeof row.result === "string") return row.result.trim()
  if (row.result && typeof row.result === "object") {
    const inner = row.result as Record<string, unknown>
    if (typeof inner.apiKey === "string") return inner.apiKey.trim()
  }
  return ""
}

async function listUsers(adminApiKey: string): Promise<UserObject[]> {
  const listed = await ludusRequest<unknown>("/user/all", {
    apiKey: adminApiKey,
    useAdminEndpoint: true,
    timeout: 60_000,
  })
  if (!listed.error && listed.status < 400) return usersOf(listed.data)
  const self = await ludusRequest<unknown>("/user", { apiKey: adminApiKey, timeout: 60_000 })
  if (self.error || self.status >= 400) return []
  return usersOf(self.data)
}

async function readKey(linuxUser: string, userId: string): Promise<string> {
  for (let attempt = 0; attempt < 8; attempt++) {
    const read = await readUserApiKeyFromBashrc(linuxUser, { ludusUserId: userId })
    if (read.apiKey) return read.apiKey
    await sleep(2_000)
  }
  return ""
}

/**
 * True when Ludus accepts `apiKey` and the caller is the hotclone account.
 * A stale key in ~/.bashrc or an earlier process cache fails here.
 */
async function keyBelongsToHotclone(apiKey: string, userId: string): Promise<boolean> {
  const key = apiKey.trim()
  if (!key) return false
  try {
    const res = await ludusRequest<unknown>("/user", {
      apiKey: key,
      timeout: KEY_CHECK_TIMEOUT_MS,
    })
    if (res.error || res.status !== 200) return false
    const caller = ludusCallerFromGetUser(res.data, HOTCLONE_USERNAME)
    if (!caller?.userId) return false
    const expected = userId.trim().toLowerCase()
    const actual = caller.userId.trim().toLowerCase()
    return actual === expected || actual === HOTCLONE_USERNAME
  } catch {
    return false
  }
}

async function ensureUser(adminApiKey: string): Promise<UserObject> {
  let user = findHotcloneUser(await listUsers(adminApiKey))
  if (!user) {
    const created = await ludusRequest("/user", {
      method: "POST",
      apiKey: adminApiKey,
      useAdminEndpoint: true,
      timeout: LUDUS_USER_PROVISION_TIMEOUT_MS,
      body: {
        userID: HOTCLONE_USERNAME,
        name: HOTCLONE_USERNAME,
        isAdmin: false,
        email: "hotclone@ludus.internal",
      },
    })
    const exists = created.status === 409 || /exist/i.test(created.error || "")
    if (created.error && !exists) {
      throw new HotcloneError("ludus_error", `Ludus could not create the hotclone user: ${created.error.slice(0, 200)}`)
    }
    for (let attempt = 0; attempt < 10 && !user; attempt++) {
      await sleep(2_000)
      user = findHotcloneUser(await listUsers(adminApiKey))
    }
  }
  if (!user) {
    throw new HotcloneError("ludus_error", "Ludus did not list the hotclone user after it was created.")
  }
  return user
}

async function ensureHotcloneOperatorInner(adminApiKey: string): Promise<HotcloneOperator> {
  const key = adminApiKey.trim()
  if (!key) throw new HotcloneError("api_key_unavailable", "An admin Ludus API key is required to use the hotclone user.")

  const user = await ensureUser(key)
  const userId = (user.userID || HOTCLONE_USERNAME).trim()
  const linuxUser = (user.proxmoxUsername || HOTCLONE_USERNAME).trim().toLowerCase()
  if (!LINUX_USER_NAME.test(linuxUser) || linuxUser === "root") {
    throw new HotcloneError("ludus_error", "Ludus returned an invalid Linux username for the hotclone user.")
  }

  const cached = g.__luxHotcloneOperator
  if (
    cached &&
    Date.now() - cached.at < CACHE_MS &&
    cached.operator.apiKey &&
    cached.operator.userId === userId &&
    (await keyBelongsToHotclone(cached.operator.apiKey, userId))
  ) {
    return cached.operator
  }

  let apiKey = await readKey(linuxUser, userId)
  if (apiKey && !(await keyBelongsToHotclone(apiKey, userId))) {
    apiKey = ""
  }

  if (!apiKey) {
    const rolled = await ludusGet<unknown>(`/user/apikey?userID=${encodeURIComponent(userId)}`, {
      apiKey: key,
      timeout: LUDUS_USER_PROVISION_TIMEOUT_MS,
    })
    apiKey = extractKey(rolled.data)
    if (!apiKey) {
      throw new HotcloneError("ludus_error", "Ludus did not return an API key for the hotclone user.")
    }
    if (!(await keyBelongsToHotclone(apiKey, userId))) {
      throw new HotcloneError("ludus_error", "Ludus returned an API key that does not belong to the hotclone user.")
    }
    const written = await writeUserApiKeyToBashrc(linuxUser, apiKey)
    if (!written.ok) {
      console.warn(`[hotclone-operator] could not save the key to ~${linuxUser}/.bashrc: ${written.message ?? "unknown error"}`)
    }
  }

  const operator = { userId, linuxUser, apiKey }
  g.__luxHotcloneOperator = { operator, at: Date.now() }
  return operator
}

/**
 * Returns the hotclone Ludus user, creating it when Ludus does not have one.
 * Concurrent callers share one in-flight run so `GET /user/apikey` is not
 * called twice and rotated keys cannot race.
 */
export function ensureHotcloneOperator(adminApiKey: string): Promise<HotcloneOperator> {
  const existing = g.__luxHotcloneOperatorInflight
  if (existing) return existing
  const promise = ensureHotcloneOperatorInner(adminApiKey).finally(() => {
    if (g.__luxHotcloneOperatorInflight === promise) {
      g.__luxHotcloneOperatorInflight = undefined
    }
  })
  g.__luxHotcloneOperatorInflight = promise
  return promise
}
