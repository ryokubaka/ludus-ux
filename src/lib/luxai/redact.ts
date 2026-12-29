import yaml from "js-yaml"

const SECRET_KEY =
  "(?:ansible_password|ansible_become_password|ansible_ssh_pass|ansible_become_pass|password|passwd|secret|api[_-]?key)"
/** Ends with a secret word, such as `password` or `domain_admin_password`. */
const SECRET_NAME = new RegExp(`${SECRET_KEY}$`, "i")
const QUOTED = `"(?:\\\\[\\s\\S]|[^"\\\\])*"|'(?:''|[^'])*'`
/** Quotes inside an already quoted YAML value: `\"a b\"` or `''a b''`. */
const NESTED_QUOTED = `\\\\"(?:(?!\\\\").)*\\\\"|''[^']+''`
/** A mapping or list as the value. Nothing in a string says where it ends, so the rest of the string goes. */
const OPEN_FLOW = "[{[][\\s\\S]*"
/** A quote that never closes: the value has no known end. */
const OPEN_QUOTE = `["'][\\s\\S]*`
/** A secret anywhere in a line, such as an INI inventory variable or a password in a command. */
const INLINE = new RegExp(`(${SECRET_KEY}\\\\?["']?\\s*[:=]\\s*)(${OPEN_FLOW}|(?:${NESTED_QUOTED}|${QUOTED})+[^\\s,;"'}\\])]*|${OPEN_QUOTE}|(?:\\\\\\s|(?<=[^\\s"'])(?:${QUOTED})|\\S)+)`, "gi")
/** The same inside `{ }`, where an unquoted value may hold spaces and ends at a comma or bracket. */
const FLOW = new RegExp(
  `(${SECRET_KEY}\\\\?["']?\\s*:\\s*)(${OPEN_FLOW}|${NESTED_QUOTED}|${QUOTED}|(?<=\\s)[^\\s"',}\\]][^,}\\]]*)`,
  "gi",
)
/** In a comment the value has no reliable end, so the rest of the line goes. */
const COMMENT = new RegExp(`(${SECRET_KEY}\\\\?["']?\\s*[:=]\\s*)(\\S.*)`, "i")
/** An INI variable alone on its line. Its value may hold spaces. */
const INI_LINE = new RegExp(`^(\\s*[\\w.-]*${SECRET_KEY}\\s*=\\s*)(\\S.*?)(\\s*)$`, "i")
const HAS_KEY = new RegExp(SECRET_KEY, "i")
/** Text that ends where the value of a secret starts. */
const AT_VALUE = new RegExp(`${SECRET_KEY}["']?\\s*[:=]\\s*(?:[!&]\\S*\\s+)*$`, "i")
/** A secret given a value somewhere inside a string. */
const ASSIGNS = new RegExp(`${SECRET_KEY}[\\\\"']*\\s*[:=]\\s*\\S`, "i")

/** `exact` is set when the YAML parser said where the value ends. A pattern may take too much. */
type Mask = (value: string, exact?: boolean) => string

/** Accepts tags such as `!vault` and `!unsafe`, so a config that uses them can still be read. */
const ANY_TAG = yaml.DEFAULT_SCHEMA.extend({
  explicit: (["scalar", "sequence", "mapping"] as const).map(
    (kind) => new yaml.Type("!", { kind, multi: true, construct: (data: unknown) => data }),
  ),
})
/** Whitespace, comments, tags, and an anchor in front of a value. */
const BEFORE_VALUE = /^(?:\s+|#[^\n]*(?:\n|$)|[!&][^\s,[\]{}]*(?=[\s,[\]{}]|$))*/

interface Leaf {
  start: number
  end: number
  secret: boolean
  isKey: boolean
  /** The string after YAML has resolved its escapes and line breaks. */
  content: string
}
interface Frame {
  open: number
  secret: boolean
  firstLeaf: number
  keys: Leaf[]
  last: { name: string | null; end: number; leaf: Leaf | null } | null
}

/** The parser may read on past the value into comments. Only a block scalar can hold ` #` itself. */
function trimValue(raw: string): string {
  const quoted = new RegExp(`^(?:${QUOTED})`).exec(raw)?.[0]
  if (quoted) return quoted
  if (/^["']/.test(raw)) return raw.trimEnd()
  return (/^[|>]/.test(raw) ? raw : raw.replace(/\s+#[\s\S]*$/, "")).trimEnd()
}

/**
 * Where a password such as `&Pass1` or `!Pass1` starts in `lead`, which YAML reads as an anchor or a
 * tag. -1 when each one has a use: an alias refers to the anchor, or Ansible or YAML knows the tag.
 */
function unusedProperty(text: string, lead: string): number {
  const noted = lead.replace(/#[^\n]*/g, (note) => " ".repeat(note.length))
  for (const { 0: property, index } of noted.matchAll(/[!&]\S*/g)) {
    const used = property.startsWith("&") ? text.includes(`*${property.slice(1)}`) : /^!(?:vault|unsafe|![a-z]+)?$/.test(property)
    if (!used) return index
  }
  return -1
}

/**
 * Every scalar in `text`, at the position the YAML parser read it from. `secret` is set for a value
 * under a secret key at any depth, and for the anchor such a value points to. Null when the text
 * is not YAML.
 */
function yamlLeaves(text: string): Leaf[] | null {
  const leaves: Leaf[] = []
  const anchors: Array<{ name: string; from: number; to: number }> = []
  const aliases: Array<{ name: string; at: number; secret: boolean }> = []
  const stack: Frame[] = [{ open: 0, secret: false, firstLeaf: 0, keys: [], last: null }]
  const open = (position: number) => {
    const parent = stack[stack.length - 1]
    const before = parent.last
    const isValue = before != null && /^\s*:/.test(`${text.slice(before.end, position).replace(/#[^\n]*/g, "")}`)
    if (isValue && before.leaf) {
      before.leaf.isKey = true
      parent.keys.push(before.leaf)
    }
    const secret = parent.secret || (isValue && before.name != null && SECRET_NAME.test(before.name.trim()))
    stack.push({ open: position, secret, firstLeaf: leaves.length, keys: [], last: null })
  }
  const close = (position: number, kind: string | null, result: unknown) => {
    const frame = stack.pop()!
    const raw = text.slice(frame.open, position)
    const lead = BEFORE_VALUE.exec(raw)?.[0] ?? ""
    const isCollection = kind === "mapping" || kind === "sequence"
    const property = frame.secret && !isCollection ? unusedProperty(text, lead) : -1
    const start = frame.open + (property < 0 ? lead.length : property)
    const body = text.slice(start, frame.open + lead.length + trimValue(raw.slice(lead.length)).length).trimEnd()
    const end = start + body.length
    let leaf: Leaf | null = null
    // `[a:,b]` is a list with the pair `a: ",b"`. In a secret list `a` is part of a value, not a name.
    if (kind === "sequence") for (const key of frame.keys) key.isKey = false
    if (!isCollection) {
      // The parser first tries a scalar as a mapping key, which reports it twice.
      leaves.length = frame.firstLeaf
      const alias = /^\*([^\s,[\]{}]+)/.exec(body)?.[1]
      if (alias) {
        aliases.push({ name: alias, at: start, secret: frame.secret })
      } else if (body) {
        leaf = { start, end, secret: frame.secret, isKey: false, content: String(result ?? "") }
        leaves.push(leaf)
      }
    }
    const anchor = /(?:^|\s)&([^\s,[\]{}]+)/.exec(lead.replace(/#[^\n]*/g, ""))?.[1]
    // The whole node, not the trimmed value: a mapping goes on after its first comment or quote.
    if (anchor) anchors.push({ name: anchor, from: start, to: position })
    const name = isCollection || result == null ? null : String(result)
    stack[stack.length - 1].last = { name, end: position, leaf }
  }
  try {
    yaml.loadAll(text, undefined, {
      schema: ANY_TAG,
      json: true,
      listener: (event, state) =>
        event === "open" ? open(state.position) : close(state.position, state.kind, state.result),
    })
  } catch {
    return null
  }
  const names = aliases.filter((alias) => alias.secret).map((alias) => alias.name)
  const seen = new Set<string>()
  for (let name = names.pop(); name !== undefined; name = names.pop()) {
    if (seen.has(name)) continue
    seen.add(name)
    if (!anchors.some((anchor) => anchor.name === name)) return null
    for (const { from, to } of anchors.filter((anchor) => anchor.name === name)) {
      for (const leaf of leaves) if (leaf.start >= from && leaf.end <= to) leaf.secret = true
      for (const alias of aliases) if (alias.at >= from && alias.at < to) names.push(alias.name)
    }
  }
  return leaves.sort((a, b) => a.start - b.start)
}

/**
 * Replaces every secret value in `text`. `mask` receives the whole value as the text writes it.
 * YAML is masked where the parser found the values. A string inside YAML that sets a secret, such as
 * a command or an embedded file, goes as a whole: it can hold any format, so nothing says for sure
 * where the secret in it ends. Other text, such as an INI inventory, is masked by pattern.
 */
export function maskSecrets(text: string, mask: Mask): string {
  const bom = text.startsWith("\uFEFF") ? "\uFEFF" : ""
  const body = text.slice(bom.length)
  const leaves = yamlLeaves(body)
  if (!leaves) return bom + maskPlain(body, mask)
  // An INI inventory or a log line can be one plain YAML scalar, cut short where YAML sees a comment.
  const isScalar = leaves.length === 1 && !/^["'|>]/.test(body.slice(leaves[0].start))
  // The same line with `: ` in a password reads as a mapping, with half of the password in the key.
  const isSplit = leaves.some((leaf) => leaf.isKey && (ASSIGNS.test(leaf.content) || ASSIGNS.test(body.slice(leaf.start, leaf.end))))
  if (isScalar || isSplit) return bom + maskPlain(body, mask)
  const comments = (gap: string) =>
    gap.replace(/#[^\n]*|[!&]\S+/g, (note, at: number) => {
      const cr = note.endsWith("\r") ? "\r" : ""
      const atValue = AT_VALUE.test(body.slice(0, from + at).split("\n").pop()!)
      if (!note.startsWith("#")) return atValue && unusedProperty(body, note) >= 0 ? mask(note) : note
      // `password: #Pass1` is an empty value and a comment to YAML, but not to the person who wrote it.
      if (atValue) return mask(note.slice(0, note.length - cr.length)) + cr
      return note.slice(0, note.length - cr.length).replace(COMMENT, (_match, key: string, value: string) => key + mask(value)) + cr
    })
  let out = ""
  let from = 0
  for (const leaf of leaves) {
    if (leaf.start < from) continue
    const raw = body.slice(leaf.start, leaf.end)
    out += comments(body.slice(from, leaf.start))
    from = leaf.end
    // A key under a secret can start at an unused anchor or tag, which is then the password.
    if (leaf.isKey) out += raw.replace(/^[!&]\S+(?:\s+[!&]\S+)*/, (property) => mask(property))
    else if (ASSIGNS.test(leaf.content) || ASSIGNS.test(raw)) {
      // In `run --password="a #b"` YAML sees a comment, but the writer meant one password.
      const note = /^["'|>]/.test(raw) ? "" : /^[ \t]+#[^\r\n]*/.exec(body.slice(leaf.end))?.[0] ?? ""
      from += note.length
      out += mask(raw + note, true)
    } else if (leaf.secret) out += mask(raw, true)
    else out += raw
  }
  return bom + out + comments(body.slice(from))
}

function firstMatch(pattern: RegExp, text: string): RegExpExecArray | null {
  return new RegExp(pattern.source, "i").exec(text)
}

const AFTER_KEY = new RegExp(`^(.*?${SECRET_KEY}\\\\?["']?\\s*:)(.*)$`, "i")
const AFTER_ANCHOR = /^((?:.*?[\s:,[{])??&[^\s,[\]{}&]+)(\s.*|)$/
const HAS_ALIAS = /(?:^|[:,[{\s-])\*[^\s,[\]{}*]+/m

/**
 * For text that is not a YAML document, such as an INI inventory, a log, or a broken config. Nothing
 * says where a value after `key:` ends, and a config that cannot be read is never restored, so the
 * rest of the line and all deeper lines go. An alias cannot be followed, so anchored values go too.
 */
function maskPlain(text: string, mask: Mask): string {
  const lines = text.split("\n")
  const out: string[] = []
  const aliased = HAS_KEY.test(text) && HAS_ALIAS.test(text)
  let other: string[] = []
  const flush = () => {
    if (other.length > 0) out.push(maskByPattern(other.join("\n"), mask))
    other = []
  }
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trimEnd()
    const found = [AFTER_KEY.exec(line), aliased ? AFTER_ANCHOR.exec(line) : null]
      .filter((match) => match !== null)
      .sort((x, y) => x[1].length - y[1].length)[0]
    if (!found) {
      other.push(lines[i])
      continue
    }
    const column = /^\s*(?:-\s+)*/.exec(lines[i])![0].length
    let end = i + 1
    while (
      end < lines.length &&
      (!lines[end].trim() || lines[end].search(/\S/) > column || (!found[2].trim() && lines[end].search(/-(?:\s|$)/) === column))
    ) end += 1
    while (end > i + 1 && !lines[end - 1].trim()) end -= 1
    const value = [found[2], ...lines.slice(i + 1, end)].join("\n").trim()
    if (!value) {
      // Nothing follows this key, but the line can set another secret before it.
      other.push(lines[i])
      continue
    }
    flush()
    out.push(`${maskByPattern(found[1], mask)} ${mask(value)}`)
    i = end - 1
  }
  flush()
  return out.join("\n")
}

/** Masks `password=value` and similar wherever it stands. A quoted value may end on a later line. */
function maskByPattern(text: string, mask: Mask): string {
  let left = text
  let out = ""
  while (left) {
    const lineEnd = left.indexOf("\n") < 0 ? left.length : left.indexOf("\n")
    const line = left.slice(0, lineEnd)
    if (!/(?:^|\n)$/.test(out) || !HAS_KEY.test(line)) {
      // Past the start of a line, or nothing to hide on it: only the general patterns below apply.
    } else if (/^\s*#/.test(line)) {
      out += line.replace(COMMENT, (_match, prefix: string, value: string) => prefix + mask(value))
      left = left.slice(lineEnd)
      continue
    } else {
      const ini = INI_LINE.exec(line)
      if (ini && !(/^["']/.test(ini[2]) && !new RegExp(`^(?:${QUOTED})`).test(ini[2]))) {
        out += ini[1] + mask(ini[2]) + ini[3]
        left = left.slice(lineEnd)
        continue
      }
    }
    const before = out.slice(out.lastIndexOf("\n") + 1)
    const inline = firstMatch(INLINE, left)
    const flow = (before + line).includes("{") ? firstMatch(FLOW, left) : null
    // The first secret counts. `{` elsewhere on the line must not make a later one win.
    const found = flow && (!inline || flow.index <= inline.index) ? flow : inline
    if (!found || found.index >= lineEnd) {
      out += left.slice(0, lineEnd + 1)
      left = left.slice(lineEnd + 1)
      continue
    }
    const from = found.index + found[1].length
    let to = from + found[2].length
    // An unquoted value on the next line has no known end there.
    if (found[1].includes("\n") && !/^\\?["'{[]/.test(found[2])) to = left.indexOf("\n", to) < 0 ? left.length : left.indexOf("\n", to)
    out += left.slice(0, from) + mask(left.slice(from, to))
    left = left.slice(to)
  }
  return out
}

/** Hide inventory passwords before text is shown to the model or the page. */
export function redactSecrets(text: string): string {
  return maskSecrets(text, () => "[redacted]")
}

export function scrubSecret(text: string, secret: string): string {
  const needle = secret.trim()
  if (needle.length < 8) return text
  return text.split(needle).join("[redacted]")
}

export function clipText(text: string, max: number): string {
  if (text.length <= max) return text
  let end = text.lastIndexOf("\n", max)
  if (end < max * 0.5) end = max
  const omitted = text.length - end
  return `${text.slice(0, end)}\n…[${omitted.toLocaleString("en-US")} characters omitted]`
}

export interface LabPasswordHit {
  host: string
  account: string
  password: string
}

/**
 * Pair ansible_user and ansible_password inside one inventory block.
 * A block ends at a blank line or the next INI group, so a group's vars
 * are not applied to the next group's account.
 */
export function findLabPassword(inventory: string, account: string): LabPasswordHit | null {
  const wanted = account.trim().toLowerCase()
  if (wanted.length < 2 || wanted.length > 64) return null
  for (const block of inventoryBlocks(inventory)) {
    const user = matchField(block, "ansible_user")
    if (!user || user.toLowerCase() !== wanted) continue
    const password = matchField(block, "ansible_password") || matchField(block, "ansible_ssh_pass")
    if (!password) continue
    const host = block.split(/\r?\n/)[0]?.trim().split(/\s+/)[0]?.replace(/:$/, "") || "host"
    return { host, account: user, password }
  }
  return null
}

function inventoryBlocks(inventory: string): string[] {
  const blocks: string[] = []
  let current: string[] = []
  const flush = () => {
    if (current.length > 0) blocks.push(current.join("\n"))
    current = []
  }
  for (const line of inventory.split(/\r?\n/)) {
    if (!line.trim() || /^\s*\[/.test(line)) {
      flush()
      continue
    }
    current.push(line)
  }
  flush()
  return blocks
}

function matchField(text: string, field: string): string | null {
  const pattern = new RegExp(
    `${field}\\s*[:=]\\s*(?:"([^"]*)"|'([^']*)'|([^\\s,]+))`,
    "i",
  )
  const match = pattern.exec(text)
  if (!match) return null
  return match[1] ?? match[2] ?? match[3] ?? null
}

/** The operator's own words must name the account. The model cannot choose a different one. */
export function userNamedAccount(userText: string, account: string): boolean {
  const name = account.trim()
  if (name.length < 2 || name.length > 64) return false
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
  return new RegExp(`(?:^|[^A-Za-z0-9_.-])${escaped}(?:[^A-Za-z0-9_.-]|$)`, "i").test(userText)
}
