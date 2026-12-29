/**
 * Browser-safe helper for the Settings form.
 *
 * A saved setting overrides `.env` and whatever LUX detects at startup. Saving the whole form
 * would store every current value, so a later `.env` change would be ignored.
 */

const SECRET_FIELDS: ReadonlySet<string> = new Set(["rootApiKey", "proxmoxSshPassword"])

/** Only what the admin changed. A blank secret means "keep the saved one". */
export function changedSettings<T extends object>(draft: T, saved: T): Partial<T> {
  const changed: Partial<T> = {}
  for (const key of Object.keys(draft) as Array<keyof T & string>) {
    const value: unknown = draft[key]
    if (value === saved[key]) continue
    if (SECRET_FIELDS.has(key) && !(typeof value === "string" && value.trim())) continue
    changed[key] = draft[key]
  }
  return changed
}
