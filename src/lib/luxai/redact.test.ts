import { describe, expect, it } from "vitest"
import { redactSecrets } from "@/lib/luxai/redact"
import { SecretSnapshots } from "@/lib/luxai/secret-snapshots"

const cases: Record<string, string> = {
  "unquoted words": "vm:\n  password: alpha bravo charlie\n  size: 1",
  "literal block": "vm:\n  password: |\n    alpha\n\n    bravo\n  size: 1",
  "folded block in a list": "users:\n  - password: >-\n      alpha\n      bravo\n    size: 1",
  "vault value": "vm:\n  ansible_password: !vault |\n    alpha\n    bravo\n  size: 1",
  "plain value over two lines": "vm:\n  password: alpha\n    bravo\n  size: 1",
  "quoted value over two lines": 'vm:\n  password: "alpha\n    bravo"\n  size: 1',
  "value on the next line": "vm:\n  password:\n    alpha bravo\n  size: 1",
  "escaped quote": 'vm:\n  password: "alpha\\" bravo"\n  size: 1',
  "doubled single quote": "vm:\n  password: 'alpha'' bravo'\n  size: 1",
  "flow mapping": "vm: {password: alpha bravo, size: 1}",
  "comment after the value": "vm:\n  password: alpha bravo # note\n  size: 1",
  "comment before the value": "vm:\n  password:\n    # note\n    alpha bravo\n  size: 1",
  "comment beside the key": "vm:\n  password: # note\n    alpha bravo\n  size: 1",
  "list of values": "vm:\n  password:\n    - alpha bravo\n    - charlie\n  size: 1",
  "colon in a flow list": "vm: {password: [alpha:,bravo], size: 1}",
  "unindented list": "vm:\n  password:\n  - alpha bravo\n  size: 1",
  "values under names": "vm:\n  password: {admin: alpha bravo, guest: charlie}\n  size: 1",
  "quoted flow value over two lines": 'vm: {password: "alpha\n    bravo", size: 1}',
  "plain flow value over two lines": "vm: {password: alpha\n    bravo, size: 1}",
  "quote inside a flow value": "vm: {password: alpha'bravo, size: 1}",
  "json style flow keys": 'vm: {"password": alpha bravo, "api_key":"charlie", size: 1}',
  "closing punctuation in an unnamed item": "users:\n  - password: alpha'\n    secret: bravo]\n    size: 1",
  "explicit key": "vm:\n  ? password\n  : alpha bravo\n  size: 1",
  "escaped key": 'vm:\n  "pass\\u0077ord": alpha bravo\n  size: 1',
  "alias to a value": "base: &p alpha bravo\nvm:\n  password: *p\n  size: 1",
  "alias to a mapping": "base: &p {x: alpha, y: bravo}\nvm:\n  secret: *p\n  size: 1",
  "alias to a commented mapping": "base: &p\n  x: alpha # note\n  y: bravo\nvm:\n  secret: *p\n  size: 1",
  "alias to a mapping with quoted keys": 'base: &p\n  "x": alpha\n  "y": bravo\nvm:\n  secret: *p\n  size: 1',
  "value after an escaped line break": 'vm:\n  cfg: "password:\\n  alpha bravo\\n"\n  size: 1',
  "mapping after an escaped line break": 'vm:\n  cfg: "a: 1\\nsecret:\\n  x: alpha\\n  y: bravo\\nb: 2"\n  size: 1',
  "json over two lines": 'vm:\n  cfg: |\n    {"password":\n      "alpha bravo"}\n  size: 1',
  "json at one indent": 'vm:\n  cfg: |\n    {\n    "password":\n    "alpha bravo",\n    "x": 1\n    }\n  size: 1',
  "json list at one indent": 'vm:\n  cfg: |\n    {\n    "secret": [\n    "alpha",\n    "bravo"\n    ]\n    }\n  size: 1',
  "json mapping in single quotes": "vm: {cfg: '{\n\n    \"secret\": {\n\n    \"x\": \"alpha\",\n\n    \"y\": \"bravo\"\n\n    }}', size: 1}",
  "json mapping in double quotes": 'vm:\n  cfg: "{\\n\\"secret\\": {\\n\\"x\\": \\"alpha\\",\\n\\"y\\": \\"bravo\\"\\n}}"\n  size: 1',
  "json value cut over two lines": 'vm:\n  cfg: |\n    {"password": "alpha\n      bravo"}\n  size: 1',
  "json mapping over lines": 'vm:\n  cfg: |\n    {"secret": {\n      "x": "alpha",\n      "y": "bravo"}}\n  size: 1',
  "command value on the next line": "vm:\n  cfg: |\n    run --password=\n    alpha bravo\n  size: 1",
  "alias before a comment": 'base: &p "alpha bravo"\nvm:\n  password: *p # note\n  size: 1',
  "alias before a comment line": "base: &p alpha bravo\nvm:\n  password: *p\n  # note\n  size: 1",
  "alias in a flow mapping": "base: &p alpha bravo\nvm: {password: *p, size: 1}",
  "anchor on a flow list": "base: &p[alpha, bravo]\nvm:\n  password: *p\n  size: 1",
  "commented secret after a quoted value": 'vm:\n  note: "x" # password: alpha bravo\n  size: 1',
  "mapping under a secret in a block": "vm:\n  file: |\n    secret:\n      name: alpha\n      other: bravo\n    x: 1\n  size: 1",
  "flow mapping under a secret in a block": "vm:\n  file: |\n    secret: {name: alpha,\n      other: bravo}\n    x: 1\n  size: 1",
  "list value in a command": "vm:\n  cmd: 'x {\"secret\": {\"a\": \"alpha\", \"b\": \"bravo\"}}'\n  size: 1",
  "commented secret in a block": "vm:\n  file: |\n    # password: alpha bravo\n    x: 1\n  size: 1",
  "escaped space in a command": "vm:\n  cmd: run password=alpha\\ bravo -x\n  size: 1",
  "quotes joined in a command": "vm:\n  cmd: run password=alpha'x bravo' -x\n  size: 1",
  "comment with spaces": "# password: alpha bravo\nvm:\n  size: 1",
  "text with an escaped line break": 'vm:\n  note: "x\\npassword: alpha bravo"\n  size: 1',
  "escaped quotes in a command": 'vm:\n  cmd: "run --password=\\"alpha bravo\\" -x"\n  size: 1',
  "json in a string": 'vm:\n  cmd: "{\\"password\\": \\"alpha bravo\\"}"\n  size: 1',
  "yaml in a block": "vm:\n  file: |\n    password: alpha bravo\n    x: 1\n  size: 1",
  "not valid yaml": "vm: [\n  password:\n    # note\n    alpha bravo\n  size: 1",
  "list in text that is not valid yaml": "vm: [\n  password:\n  - alpha bravo\n  size: 1",
  "assignment before json in a command": "vm:\n  cmd: |\n    play -e ansible_password=alpha -e '{\"api_key\":\"bravo\"}'\n  size: 1",
  "escaped windows line endings": 'vm:\n  cfg: "password:\\r\\n  alpha bravo\\r\\n"\n  size: 1',
  "alias inside an embedded document": "vm:\n  nested: |\n    shared: &p alpha\n    password: *p\n  size: 1",
  "alias on one line of an embedded document": 'vm:\n  nested: "{shared: &p alpha, password: *p}"\n  size: 1',
  "escaped key in a string": 'vm:\n  nested: "pass\\u0077ord=alpha"\n  size: 1',
  "alias in text that is not valid yaml": "vm: [\nshared: &p\n  x: alpha\nother: &q bravo\npassword: *p\nsecret: [*q]\nsize: 1",
  "hash after an escaped line break": 'vm:\n  password: "alpha\\\n    #bravo"\n  size: 1',
  "hash at the start after an escaped line break": 'vm:\n  password: "\\\n    #alpha"\n  size: 1',
  "hash in a quoted password of a command": 'vm:\n  cmd: run --password="alpha #bravo" -x\n  size: 1',
  "password that looks like an anchor": "vm:\n  password: &alpha\n  secret: &bravo x=1\n  size: 1",
  "password that looks like a tag": "vm:\n  password: !alpha\n  secret: !bravo x=1\n  size: 1",
  "password that looks like a comment": "vm:\n  password: #alpha bravo\n  size: 1",
  "windows line endings": "vm:\r\n  password: alpha bravo\r\n  size: 1\r\n",
}

describe("secret redaction", () => {
  it.each(Object.entries(cases))("hides all of a secret: %s", (_name, text) => {
    for (const out of [redactSecrets(text), new SecretSnapshots().redact("range:a", text)]) {
      expect(out).not.toMatch(/alpha|bravo|charlie/)
      expect(out).toContain("[redacted")
      expect(out).toContain("size: 1")
    }
  })

  it.each(Object.entries(cases))("restores it unchanged in meaning: %s", async (_name, text) => {
    const yaml = (await import("js-yaml")).default
    const secrets = new SecretSnapshots()
    const seen = secrets.redact("range:a", text)
    if (/!(?:vault|alpha)/.test(text) || text.startsWith("vm: [") || text.includes("alpha:,")) {
      // A secret read as a key has no place to go back to. The YAML reader has no vault type, so the edit is refused rather than guessed at.
      expect(() => secrets.restore(seen, "range:a")).toThrow(/redacted/i)
      return
    }
    expect(yaml.load(secrets.restore(seen, "range:a"))).toEqual(yaml.load(text))
  })

  it("keeps inventory fields after a secret on the same line", () => {
    expect(redactSecrets("dc01 ansible_password=alpha ansible_user=admin")).toBe("dc01 ansible_password=[redacted] ansible_user=admin")
  })

  it("hides everything after a secret key in text that is not YAML", () => {
    expect(redactSecrets("a: [\nb: {password: {x: '*alpha', y: \"bravo\"}, z: 1\n   more\nc: 1")).toBe("a: [\nb: {password: [redacted]\nc: 1")
    expect(redactSecrets("[dcs]\ndc01 ansible_password=alpha\\ bravo ansible_user=admin")).toBe("[dcs]\ndc01 ansible_password=[redacted] ansible_user=admin")
    expect(redactSecrets("[a]\nh password='alpha\nbravo' x=1\nh2 -e password=alpha -e '{\"api_key\": \"bravo\"}'")).toBe(
      "[a]\nh password=[redacted] x=1\nh2 -e password=[redacted] -e '{\"api_key\": [redacted]",
    )
    expect(redactSecrets("[a]\nh password='alpha\nbravo")).toBe("[a]\nh password=[redacted]")
    // Password characters that look like YAML anchors, or a comment that ends in a secret word.
    const inventory = redactSecrets(
      '[windows]\nwin01 ansible_user=bob ansible_password="alpha *beta &gamma"\nwin02 ansible_password=bravo # password:\nwin03 ansible_password=alpha:*beta,&gamma',
    )
    expect(inventory).not.toMatch(/alpha|beta|gamma|bravo/)
    expect(inventory).toContain("win01 ansible_user=bob ansible_password=[redacted]")
    expect(redactSecrets('a: [\n"password":\n"alpha",\n"x": 1')).toBe('a: [\n"password":\n[redacted],\n"x": 1')
    expect(redactSecrets("password: &alpha password:")).toBe("password: [redacted] password:")
    expect(redactSecrets("password: !alpha {a: bravo}")).toBe("password: [redacted] {a: [redacted]}")
    // One host is a plain YAML scalar that ends before the hash.
    expect(redactSecrets('win01 ansible_user=bob ansible_password="alpha #bravo" x=1')).toBe("win01 ansible_user=bob ansible_password=[redacted] x=1")
    expect(redactSecrets('win01 ansible_password="alpha: bravo" x=1')).toBe("win01 ansible_password=[redacted] x=1")
    expect(redactSecrets("[all:vars]\nansible_password=alpha bravo\nansible_port=22")).toBe("[all:vars]\nansible_password=[redacted]\nansible_port=22")
  })

  it("hides values, not names, under a secret key and leaves the rest of the text as it was", () => {
    expect(redactSecrets("secret:\n  name: x # n\n  password: &a alpha\nother: *a\n")).toBe(
      "secret:\n  name: [redacted] # n\n  password: &a [redacted]\nother: *a\n",
    )
    expect(redactSecrets("password:\nother: x\n")).toBe("password:\nother: x\n")
  })
})
