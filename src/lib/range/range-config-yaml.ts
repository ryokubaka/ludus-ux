/** YAML text from a GET /range/config response. Empty when the range has none. */
export function rangeConfigYaml(data: unknown): string {
  if (typeof data === "string") return data
  const result = (data as { result?: unknown } | null | undefined)?.result
  return typeof result === "string" ? result : ""
}
