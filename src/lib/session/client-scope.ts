/**
 * Client view of the effective scope tag (`login|viewAs`). Pure, so the rules
 * that keep a fresh tab on the server's scope can be tested without a browser.
 */
import { IMPERSONATION_STORAGE_KEY } from "@/lib/session/impersonation-headers"

const LOGIN_STORAGE_KEY = "ludus-auth-username"

type ScopeStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">

export function splitScopeTag(tag: string): { login: string; view: string } {
  const at = tag.indexOf("|")
  return at < 0 ? { login: tag, view: "self" } : { login: tag.slice(0, at), view: tag.slice(at + 1) || "self" }
}

/** False for the placeholders used before a login is known. */
export function isSignedInScopeTag(tag: string): boolean {
  const { login } = splitScopeTag(tag)
  return login !== "" && login !== "_guest" && login !== "_pending" && login !== "_unknown"
}

/**
 * Copy the server's scope into this tab's sessionStorage. A new tab starts with
 * empty storage, and a duplicated tab with a copy that may be old; the session
 * cookie the server just read is newer than both.
 */
export function seedScopeStorage(serverTag: string, storage: ScopeStorage): void {
  if (!isSignedInScopeTag(serverTag)) return
  const { login, view } = splitScopeTag(serverTag)
  storage.setItem(LOGIN_STORAGE_KEY, login)
  if (view === "self") storage.removeItem(IMPERSONATION_STORAGE_KEY)
  else storage.setItem(IMPERSONATION_STORAGE_KEY, JSON.stringify({ username: view }))
}

/**
 * True when the session cookie now belongs to someone other than the user this
 * page was rendered for. `login` is null after a sign-out. A page without a
 * signed-in user has nothing to protect.
 */
export function loginReplaced(currentTag: string, login: string | null): boolean {
  return isSignedInScopeTag(currentTag) && splitScopeTag(currentTag).login !== login
}

/** Tag after an impersonation change in this tab. The login does not change with it. */
export function scopeTagWithView(currentTag: string, view: string | null): string {
  return `${splitScopeTag(currentTag).login}|${view || "self"}`
}
