import "server-only"

import { revalidateTag } from "next/cache"
import { notifyInvalidation } from "@/lib/core/process-invalidation"
import {
  ludusCacheTag,
  ludusGlobalCacheTag,
  type LudusCacheResource,
} from "@/lib/ludus/ludus-cache-tags"

type LudusSwrInvalidator = (resource: LudusCacheResource) => void

const swrInvalidators = new Set<LudusSwrInvalidator>()

/**
 * Register an in-process L1 SWRCache invalidator without introducing a
 * circular import between `ludus-cache-revalidate.ts` and `server-prefetch.ts`.
 */
export function registerLudusSwrInvalidator(fn: LudusSwrInvalidator): () => void {
  swrInvalidators.add(fn)
  return () => swrInvalidators.delete(fn)
}

function notifySwrInvalidators(resource: LudusCacheResource): void {
  if (resource === "ranges" || resource === "users" || resource === "groups" || resource === "admin") {
    notifyInvalidation("ludus-write", "*")
  }
  for (const fn of swrInvalidators) {
    try {
      fn(resource)
    } catch {
      /* best-effort */
    }
  }
}

/** `revalidateTag` needs a Next.js request store. Hot Clone jobs run outside one. */
function revalidateTagSafe(tag: string): void {
  try {
    revalidateTag(tag, "max")
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    if (!/static generation store missing/i.test(message)) throw err
  }
}

/** Bust Next.js data cache and in-process L1 SWRCache for one resource across all scopes. */
export function revalidateLudusResource(resource: LudusCacheResource): void {
  revalidateTagSafe(ludusGlobalCacheTag(resource))
  notifySwrInvalidators(resource)
}

/** Bust Next.js data cache and in-process L1 SWRCache for one resource under a single effective scope. */
export function revalidateLudusScopeResource(
  scopeTag: string,
  resource: LudusCacheResource,
): void {
  revalidateTagSafe(ludusCacheTag(scopeTag, resource))
  notifySwrInvalidators(resource)
}

/** Admin/range mutations often affect multiple Ludus-backed lists. */
export function revalidateLudusAdminMutation(): void {
  for (const r of ["admin", "users", "ranges"] as const) {
    revalidateLudusResource(r)
  }
}

/** Source mutations (create, delete, sync, install) invalidate templates, blueprints, and ansible. */
export function revalidateAfterSourceMutation(scopeTag: string): void {
  revalidateLudusResource("templates")
  revalidateLudusResource("blueprints")
  revalidateLudusResource("ansible")
  revalidateLudusScopeResource(scopeTag, "templates")
  revalidateLudusScopeResource(scopeTag, "blueprints")
  revalidateLudusScopeResource(scopeTag, "ansible")
}
