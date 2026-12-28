/**
 * Whether any chat is still being answered. Panes the user left are not
 * refreshed, so their last status counts only while this tab streams them; the
 * session list is authoritative for the rest.
 */
export function anyLuxaiChatRunning(input: {
  sessions: readonly { runStatus: string | null }[]
  panes: ReadonlyMap<string, { status: string }>
  streaming: { has(id: string): boolean }
  selectedId: string | null
}): boolean {
  if (input.sessions.some((session) => session.runStatus === "running")) return true
  for (const [id, pane] of input.panes) {
    if (pane.status === "running" && (id === input.selectedId || input.streaming.has(id))) return true
  }
  return false
}
