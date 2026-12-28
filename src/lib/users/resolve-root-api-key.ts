/** Strip Docker/.env quirks (CRLF, BOM, wrapping quotes) from stored keys. */
export function normalizeLudusApiKeyInput(value: string | undefined): string {
  if (value == null) return ""
  let t = value.replace(/\r/g, "").replace(/^\uFEFF/, "").trim()
  if (t.length >= 2) {
    const open = t[0]
    const close = t[t.length - 1]
    if ((open === '"' && close === '"') || (open === "'" && close === "'")) {
      t = t.slice(1, -1).trim()
    }
  }
  return t
}

/** True when the key in use was saved in Settings and `LUDUS_ROOT_API_KEY` holds a different one. */
export function savedRootApiKeyOverridesEnv(effectiveKey: string): boolean {
  const fromEnv = normalizeLudusApiKeyInput(process.env.LUDUS_ROOT_API_KEY)
  return !!fromEnv && fromEnv !== effectiveKey
}
