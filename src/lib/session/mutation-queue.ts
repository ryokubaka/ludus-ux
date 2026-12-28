/**
 * Runs identity changes one at a time, in the order they were asked for. The
 * server stores the last write it finishes, so two overlapping changes could
 * leave the session on the older one while the page shows the newer one.
 */
type LockRunner = <T>(task: () => Promise<T>) => Promise<T>

export function createMutationQueue(crossTab?: LockRunner): LockRunner {
  let tail: Promise<unknown> = Promise.resolve()
  return <T,>(task: () => Promise<T>): Promise<T> => {
    const result = tail.then(() => (crossTab ? crossTab(task) : task()))
    tail = result.catch(() => {})
    return result
  }
}

/** Tabs share one cookie, so they share the queue where the browser offers locks (HTTPS). */
export function browserLock(name: string): LockRunner {
  return async <T,>(task: () => Promise<T>): Promise<T> => {
    if (typeof navigator === "undefined" || !navigator.locks) return task()
    let result!: T
    await navigator.locks.request(name, async () => {
      result = await task()
    })
    return result
  }
}

/**
 * For every request that can rewrite the session cookie: entering and leaving
 * impersonation, and the session read, which renews the cookie it was sent. A
 * read that overlaps a change would put the previous identity back.
 */
export const withSessionCookie = createMutationQueue(browserLock("lux-session-cookie"))
