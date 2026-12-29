/** The effective user the shared deploy log belongs to. */
export interface StreamScope {
  /** True when the user changed, so the current stream and its lines must go. */
  moveTo(tag: string): boolean
  /** False for a caller that was created for an earlier user. */
  owns(tag: string): boolean
}

export function createStreamScope(initial: string): StreamScope {
  let current = initial
  return {
    moveTo(tag) {
      if (tag === current) return false
      current = tag
      return true
    },
    owns: (tag) => tag === current,
  }
}
