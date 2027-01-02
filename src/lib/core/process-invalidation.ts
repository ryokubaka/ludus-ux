/**
 * Process-wide invalidation hooks. Next.js can load one module in several
 * bundles (instrumentation, route handlers, pages), so the hooks live on
 * `globalThis`. This file imports nothing, which lets low-level stores and
 * transports announce a write without importing their caches.
 */

export type InvalidationTopic = "ludus-write" | "ssh-credentials" | "deploy-start"

type Listener = (detail: string) => void

const g = globalThis as typeof globalThis & {
  __luxInvalidationListeners?: Map<InvalidationTopic, Set<Listener>>
}

function listenersFor(topic: InvalidationTopic): Set<Listener> {
  const all = (g.__luxInvalidationListeners ??= new Map())
  let listeners = all.get(topic)
  if (!listeners) {
    listeners = new Set()
    all.set(topic, listeners)
  }
  return listeners
}

/** Each loaded copy of a module registers, so module-local caches are all reached. */
export function onInvalidation(topic: InvalidationTopic, listener: Listener): void {
  listenersFor(topic).add(listener)
}

export function notifyInvalidation(topic: InvalidationTopic, detail = ""): void {
  for (const listener of listenersFor(topic).values()) {
    try {
      listener(detail)
    } catch {
      /* A failing listener must not fail the write or starve the others. */
    }
  }
}
