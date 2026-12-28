import { randomBytes } from "node:crypto"
import yaml from "js-yaml"
import { maskSecrets } from "@/lib/luxai/redact"

/**
 * Placeholders the model sees instead of config secrets.
 *
 * A number is never reused inside one answer, and it stays tied to the exact text it was
 * read from. Where a secret sits is read from the parsed YAML: the keys above it, and the name
 * of each list item. A placeholder resolves only at that same place, and only for the range it
 * was read from or a range its source was explicitly allowed for. Anything else is refused.
 */

const PLACEHOLDER = /(["']?)\[redacted(?:-(\d+))?\]\1/gi
const ANY_PLACEHOLDER = /\[\s*["']?redacted(?:-\d+)?["']?\s*\]/i
/** Aliases can make a small file expand without end. */
const MAX_NODES = 200_000

/** Where a secret sits. `id` is compared, `shown` is for messages. */
interface Place {
  id: string
  shown: string
}

interface SecretEntry {
  place: Place | null
  value: string
  snapshot: Snapshot
}

interface Snapshot {
  source: string
  text: string
  redacted: string
  entries: SecretEntry[]
}

export function hasRedactedPlaceholder(text: string): boolean {
  if (ANY_PLACEHOLDER.test(text)) return true
  if (!/redacted/i.test(text)) return false
  // The same placeholder written as a block list, or left without its brackets.
  const found = readYaml(text)
  if (!found) return /redacted-\d/i.test(text)
  return found.strings.some((item) => /^\s*redacted-\d+\s*$/i.test(item)) || holdsLonePlaceholder(found.doc)
}

/** `[redacted]` read as YAML: a list with that one word. */
function holdsLonePlaceholder(node: unknown): boolean {
  if (Array.isArray(node)) {
    if (node.length === 1 && typeof node[0] === "string" && /^\s*redacted\s*$/i.test(node[0])) return true
    return node.some(holdsLonePlaceholder)
  }
  return isMap(node) && Object.values(node).some(holdsLonePlaceholder)
}

export class SecretSnapshots {
  private next = 0
  private readonly latest = new Map<string, Snapshot>()
  private readonly byNumber = new Map<number, SecretEntry>()
  private readonly allowed = new Map<string, Set<string>>()

  /** Lets secrets read from `source`, such as a blueprint the operator chose, be used in `target`. */
  allow(source: string, target: string): void {
    const sources = this.allowed.get(target) ?? new Set<string>()
    sources.add(source)
    this.allowed.set(target, sources)
  }

  /** Redacts `text` for the model and remembers what each placeholder stands for. */
  redact(source: string, text: string): string {
    const known = this.latest.get(source)
    if (known?.text === text) return known.redacted
    const snapshot: Snapshot = { source, text, redacted: "", entries: [] }
    const marks = new Marks()
    const tails: Array<{ value: string; tail: string }> = []
    // Punctuation after a value found by pattern may close a string or a flow mapping. The parser decides.
    const marked = maskSecrets(text, (value, exact) => {
      const whole = exact || value.includes("\n") || /^(["']).*\1$/.test(value)
      const tail = whole ? "" : /[\\"',}\]]*$/.exec(value)?.[0] ?? ""
      tails.push({ value, tail: tail === value ? "" : tail })
      return `${marks.add()}${tails[tails.length - 1].tail}`
    })
    const first = marks.locate(marked)
    const owns = tails.map(({ tail }, index) => !tail || !first || first.after[index] === tail)
    const skipOf = (index: number, after: string) => (owns[index] && after.startsWith(tails[index].tail) ? tails[index].tail.length : 0)
    // Places can include the text around a secret, so they are read as the model will see it.
    const places = marks.locate(marks.replace(marked, (index, after) => ({ text: marks.at(index), skip: skipOf(index, after) })))
    snapshot.redacted = marks.replace(marked, (index, after) => {
      const { value, tail } = tails[index]
      const place = places?.places[index] ?? null
      const ownsTail = owns[index]
      this.next += 1
      const entry = { place, value: ownsTail ? value : value.slice(0, -tail.length), snapshot }
      snapshot.entries.push(entry)
      this.byNumber.set(this.next, entry)
      return { text: `[redacted-${this.next}]`, skip: skipOf(index, after) }
    })
    this.latest.set(source, snapshot)
    return snapshot.redacted
  }

  /** The text the model last read from `source`, or undefined when it has not read it in this answer. */
  textOf(source: string): string | undefined {
    return this.latest.get(source)?.text
  }

  /** Puts each secret back into the config for `target`, or throws. */
  restore(proposed: string, target: string): string {
    if (!ANY_PLACEHOLDER.test(proposed)) return proposed
    const marks = new Marks()
    const tokens: Array<{ token: string; number: string | undefined }> = []
    const marked = proposed.replace(PLACEHOLDER, (token: string, _quote: string, number: string | undefined) => {
      tokens.push({ token, number })
      return marks.add()
    })
    const located = marks.locate(marked)
    if (!located) throw new Error(refusal("A redacted placeholder", "is in a config that is not valid YAML"))
    const restored = marks.replace(marked, (index) => {
      const { token, number } = tokens[index]
      const place = located.places[index]
      if (!place) throw new Error(refusal(token, "is not the value of a key"))
      return { text: number ? this.numbered(Number(number), token, place, target) : this.unnumbered(token, place, target), skip: 0 }
    })
    if (hasRedactedPlaceholder(restored)) throw new Error(refusal("A redacted placeholder", "is not in a form LUXAI can fill in"))
    const result = readYaml(restored)
    if (!result || !marks.sameShape(located.doc, result.doc)) {
      throw new Error("A redacted secret needs quoting where the proposal puts it. Write that item in block style, the way the config you read has it.")
    }
    return restored
  }

  private sources(target: string): Set<string> {
    return new Set([target, ...(this.allowed.get(target) ?? [])])
  }

  private numbered(number: number, token: string, place: Place, target: string): string {
    const entry = this.byNumber.get(number)
    if (!entry) throw new Error(refusal(token, "is not from a config read in this answer"))
    const { source } = entry.snapshot
    if (this.latest.get(source) !== entry.snapshot) {
      throw new Error(refusal(token, "is from an older copy of a config that has changed since"))
    }
    if (!this.sources(target).has(source)) throw new Error(refusal(token, `was read from ${source}, not ${target}`))
    if (!entry.place) throw new Error(refusal(token, "came from a config that is not valid YAML"))
    if (entry.place.id !== place.id) {
      const where = entry.place.shown === place.shown ? "a different account, or a different item with the same name or no name" : `not ${place.shown}`
      throw new Error(refusal(token, `belongs to ${entry.place.shown}, ${where}`))
    }
    return entry.value
  }

  private unnumbered(token: string, place: Place, target: string): string {
    const values = new Set(
      [...this.sources(target)]
        .flatMap((source) => this.latest.get(source)?.entries ?? [])
        .filter((entry) => entry.place?.id === place.id)
        .map((entry) => entry.value),
    )
    if (values.size !== 1) throw new Error(refusal(token, `does not match one redacted secret at ${place.shown}`))
    return [...values][0]
  }
}

function refusal(token: string, why: string): string {
  return `${token} ${why}, so the redacted secret was not filled in. Read the config again and keep each [redacted-N] on the same VM and key, and the text around it as it was, or omit that line.`
}

/** Keys that say whose password sits beside them, such as `username` or `ad_domain_admin`. */
const ACCOUNT_KEY = /(?:user(?:_?name)?|login|account(?:_?name)?|principal|admin)$/i
const NAMING_KEYS = ["vm_name", "hostname", "name", "username", "user"]

const isMap = (node: unknown): node is Record<string, unknown> =>
  Boolean(node) && typeof node === "object" && !Array.isArray(node) && !(node instanceof Date)

/** Parses one YAML document. Null when it is not valid, refers to itself, or expands too far. */
function readYaml(text: string): { doc: unknown; strings: string[] } | null {
  const strings: string[] = []
  const above = new Set<unknown>()
  let count = 0
  const visit = (node: unknown): boolean => {
    if (++count > MAX_NODES) return false
    if (typeof node === "string") strings.push(node)
    if (!node || typeof node !== "object") return true
    if (above.has(node)) return false
    above.add(node)
    const ok = Array.isArray(node) ? node.every(visit) : Object.values(node).every(visit)
    above.delete(node)
    return ok
  }
  try {
    const doc = yaml.load(text)
    return visit(doc) ? { doc, strings } : null
  } catch {
    return null
  }
}

/** Unique words put where secrets are, so the YAML parser can say where each one sits. */
class Marks {
  private readonly nonce = `LUX${randomBytes(12).toString("hex")}X`
  private count = 0

  add(): string {
    return this.at(this.count++)
  }

  at(index: number): string {
    return `${this.nonce}${index}X`
  }

  private pattern(): RegExp {
    return new RegExp(`${this.nonce}(\\d+)X`, "g")
  }

  private mask(text: string): string {
    return text.replace(this.pattern(), "*")
  }

  replace(marked: string, value: (index: number, after: string) => { text: string; skip: number }): string {
    let out = ""
    let from = 0
    for (const match of marked.matchAll(this.pattern())) {
      const end = match.index + match[0].length
      const next = value(Number(match[1]), marked.slice(end, end + 200))
      out += marked.slice(from, match.index) + next.text
      from = end + next.skip
    }
    return out + marked.slice(from)
  }

  /** The place of each mark, and the text that follows it in its parsed value. */
  locate(marked: string): { doc: unknown; places: Array<Place | null>; after: string[] } | null {
    const parsed = readYaml(marked)
    if (!parsed) return null
    const found = Array.from({ length: this.count }, () => [] as Place[])
    const after = Array.from({ length: this.count }, () => "")
    const unusable = new Set<number>()
    const scalar = (text: string, id: string[], shown: string[]) => {
      const keys = new Map<string, number>()
      for (const match of text.matchAll(this.pattern())) {
        const index = Number(match[1])
        const key = innerKey(text.slice(0, match.index))
        const nth = (keys.get(key) ?? 0) + 1
        keys.set(key, nth)
        after[index] = text.slice(match.index + match[0].length)
        const inner = key ? [`=${key}`] : []
        found[index].push({ id: JSON.stringify([...id, ...inner, nth]), shown: [...shown, ...(key ? [key] : [])].join(" > ") })
      }
      // Inside a longer text, such as an inventory or a command, that text says whose secret it is.
      // It must not change.
      if (this.mask(text) !== "*") {
        for (const match of text.matchAll(this.pattern())) {
          const places = found[Number(match[1])]
          places[places.length - 1].id += this.mask(text)
        }
      }
    }
    const walk = (node: unknown, id: string[], shown: string[]): void => {
      if (typeof node === "string") {
        scalar(node, id, shown)
      } else if (Array.isArray(node)) {
        const names = node.map(itemName)
        node.forEach((item, i) => {
          // A name is an identity only when no other item here has it. Otherwise the item's own
          // content is, so a changed or replaced item never takes over a secret by position.
          const unique = names[i] && names.filter((name) => name === names[i]).length === 1
          const label = unique ? `[${itemIdentity(item, names[i])}]` : `[${names[i]}]${this.mask(JSON.stringify(item) ?? "")}`
          walk(item, [...id, label], [...shown, `[${names[i] || `item ${i + 1}`}]`])
        })
      } else if (isMap(node)) {
        const account = this.mask(accountOf(node))
        for (const [key, value] of Object.entries(node)) {
          for (const match of key.matchAll(this.pattern())) unusable.add(Number(match[1]))
          // The account matters for a secret beside it, not for one inside a nested item.
          walk(value, [...id, typeof value === "object" ? `.${key}` : `.${key}${account}`], [...shown, key])
        }
      }
    }
    walk(parsed.doc, [], [])
    const comments = this.comments(marked)
    const places = found.map((list, index): Place | null => {
      if (unusable.has(index)) return null
      if (list.length === 0) return comments.get(index) ?? null
      // An alias puts one value in several places. All of them are its identity.
      return {
        id: list.map((place) => place.id).sort().join("\n"),
        shown: [...new Set(list.map((place) => place.shown))].join(" and "),
      }
    })
    return { doc: parsed.doc, places, after }
  }

  /** Marks the parser never saw. They can only go back into a comment with the same key. */
  private comments(marked: string): Map<number, Place> {
    const out = new Map<number, Place>()
    for (const line of marked.split("\n")) {
      for (const match of line.matchAll(this.pattern())) {
        const before = line.slice(0, match.index)
        if (!before.includes("#")) continue
        const key = innerKey(before)
        out.set(Number(match[1]), { id: `#${key}${this.mask(line.slice(line.indexOf("#")))}`, shown: `a comment about ${key || "a secret"}` })
      }
    }
    return out
  }

  /** True when `actual` differs from the marked document only in the values that hold a mark. */
  sameShape(marked: unknown, actual: unknown): boolean {
    if (typeof marked === "string" && this.pattern().test(marked)) return true
    if (Array.isArray(marked)) {
      return Array.isArray(actual) && marked.length === actual.length && marked.every((item, i) => this.sameShape(item, actual[i]))
    }
    if (isMap(marked)) {
      if (!isMap(actual)) return false
      const keys = Object.keys(marked)
      return keys.length === Object.keys(actual).length && keys.every((key) => key in actual && this.sameShape(marked[key], actual[key]))
    }
    return JSON.stringify(marked) === JSON.stringify(actual)
  }
}

/** The key right before a value inside a longer text, e.g. `ansible_password` in a command. */
function innerKey(before: string): string {
  return /([A-Za-z0-9_.-]+)["']?\s*[:=]\s*["']?$/.exec(before)?.[1]?.toLowerCase() ?? ""
}

/** The account keys and values of a mapping, as text to compare. Empty when it names none. */
function accountOf(node: Record<string, unknown>): string {
  const found = Object.entries(node).filter(([key, value]) => ACCOUNT_KEY.test(key) && (typeof value === "string" || typeof value === "number"))
  return found.length > 0 ? JSON.stringify(found.sort(([a], [b]) => (a < b ? -1 : 1))) : ""
}

/**
 * What a named list item is compared by. A VM is its `vm_name`, so its other fields may change.
 * Any other item is all its naming keys: `name: Admin` can sit beside a different `username`.
 */
function itemIdentity(item: unknown, name: string): string {
  if (!isMap(item) || typeof item.vm_name === "string") return name
  return JSON.stringify(NAMING_KEYS.filter((key) => item[key] != null).map((key) => [key, String(item[key]).trim()]))
}

/** The name of a list item, from its own keys only. */
function itemName(item: unknown): string {
  if (!isMap(item)) return ""
  for (const key of NAMING_KEYS) {
    const value = item[key]
    if ((typeof value === "string" || typeof value === "number") && String(value).trim()) return String(value).trim().toLowerCase()
  }
  return ""
}
