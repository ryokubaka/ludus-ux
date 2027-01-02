export const WIZARD_DRAFT_KEY = "lux-exercise-wizard-draft"
const KEY = WIZARD_DRAFT_KEY
const AWAY = `${KEY}-away`

/** A half-filled setup form survives leaving the page, for example to create a user. */
export function readWizardDraft<T>(): Partial<T> {
  try {
    const raw = sessionStorage.getItem(KEY)
    const parsed: unknown = raw ? JSON.parse(raw) : null
    return parsed && typeof parsed === "object" ? (parsed as Partial<T>) : {}
  } catch {
    return {}
  }
}

export function clearWizardDraft(): void {
  try {
    sessionStorage.removeItem(KEY)
    sessionStorage.removeItem(AWAY)
  } catch {
    // Storage is off.
  }
}

/** Remember that the person left mid-setup, so returning to the exercise page reopens it. */
export function markWizardAway(): void {
  try {
    sessionStorage.setItem(AWAY, "1")
  } catch {
    // Storage is off.
  }
}

export function takeWizardAway(): boolean {
  try {
    const away = sessionStorage.getItem(AWAY) === "1"
    sessionStorage.removeItem(AWAY)
    return away
  } catch {
    return false
  }
}
