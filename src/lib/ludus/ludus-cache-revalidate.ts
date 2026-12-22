import "server-only"

import { revalidateTag } from "next/cache"
import {
  ludusCacheTag,
  ludusGlobalCacheTag,
  type LudusCacheResource,
} from "@/lib/ludus/ludus-cache-tags"

/** `revalidateTag` needs a Next.js request store. Hot Clone jobs run outside one. */
function revalidateTagSafe(tag: string): void {
  try {
    revalidateTag(tag, "max")
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    if (!/static generation store missing/i.test(message)) throw err
  }
}

/** Bust Next.js data cache for one resource across all scopes. */
export function revalidateLudusResource(resource: LudusCacheResource): void {
  revalidateTagSafe(ludusGlobalCacheTag(resource))
}

/** Bust Next.js data cache for one resource under a single effective scope. */
export function revalidateLudusScopeResource(
  scopeTag: string,
  resource: LudusCacheResource,
): void {
  revalidateTagSafe(ludusCacheTag(scopeTag, resource))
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
