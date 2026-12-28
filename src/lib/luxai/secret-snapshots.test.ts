import Database from "better-sqlite3"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { applyStoredChange, revertStoredChange } from "@/lib/luxai/actions"
import { askHowToBuildRange } from "@/lib/luxai/goad-offer"
import { SecretSnapshots } from "@/lib/luxai/secret-snapshots"
import { bindLuxaiDbForTests, createSession, getChangeForUser } from "@/lib/luxai/store"
import { executeTool, prepareUploadedYaml, type LuxaiHost, type ToolContext } from "@/lib/luxai/tools"

const vm = (name: string, password: string) =>
  `  - vm_name: ${name}\n    template: debian-12\n    linux: true\n    role_vars:\n      password: ${password}\n`
const config = (...vms: string[]) => `ludus:\n${vms.join("")}`

let live: string
let written: string[]
let ctx: ToolContext

beforeEach(() => {
  bindLuxaiDbForTests(new Database(":memory:"))
  live = config(vm("web01", "WebSecret"), vm("db01", "DbSecret"))
  written = []
  const host = {
    listRanges: async () => [{ rangeID: "lab" }],
    readRange: async (_key: string, id: string) => {
      if (id !== "lab") throw new Error("missing")
      return { rangeID: "lab", VMs: [] }
    },
    readConfig: async () => live,
    writeConfig: async (_key: string, _id: string, text: string) => {
      written.push(text)
      live = text
    },
    createRange: vi.fn(async () => undefined),
    deploy: vi.fn(async () => undefined),
  } as unknown as LuxaiHost
  ctx = { username: "alice", apiKey: "k", sessionId: createSession("alice", "c").id, userText: "", host }
})

const read = async () => (await executeTool("get_range_config", { rangeId: "lab" }, ctx)).text
const propose = (yaml: string, tool = "propose_range_config", extra: Record<string, unknown> = {}) =>
  executeTool(tool, { rangeId: "lab", name: "lab", summary: "edit", yaml, ...extra }, ctx)

describe("secret placeholders", () => {
  it("refuses a proposal when the config was reordered after the model read it", async () => {
    const seen = await read()
    live = config(vm("db01", "DbSecret"), vm("web01", "WebSecret"))
    const out = await propose(seen)
    expect(out.ok).toBe(false)
    expect(out.text).toMatch(/changed after you read it/)
  })

  it("refuses a placeholder moved to another VM and says where it belongs", async () => {
    const seen = await read()
    const swapped = seen.replace("[redacted-1]", "[x]").replace("[redacted-2]", "[redacted-1]").replace("[x]", "[redacted-2]")
    const out = await propose(swapped)
    expect(out.ok).toBe(false)
    expect(out.text).toContain("[web01]")
  })

  it("fills in a config whose VMs the model reordered, renumbered lists included", async () => {
    await read()
    const out = await propose(config(vm("new01", "Fresh"), vm("db01", "[redacted-2]"), vm("web01", '"[redacted-1]"')))
    expect(out.text).toContain("Proposal")
    expect(out.change?.yaml).toContain("DbSecret")
    expect(out.change?.yaml!.indexOf("DbSecret")).toBeLessThan(out.change!.yaml!.indexOf("WebSecret"))
  })

  it("refuses a placeholder that was not read in this answer", async () => {
    expect((await propose(config(vm("web01", "[redacted-1]"), vm("db01", "[redacted]")))).ok).toBe(false)
    expect((await propose(config(vm("web01", "[redacted]")))).ok).toBe(false)
  })

  it("refuses a number from an older copy of a config", () => {
    const secrets = new SecretSnapshots()
    secrets.redact("range:lab", "password: old")
    const again = secrets.redact("range:lab", "password: new")
    expect(again).toBe("password: [redacted-2]")
    expect(() => secrets.restore("password: [redacted-1]", "range:lab")).toThrow(/older copy/)
    expect(secrets.restore("password: [redacted-2]", "range:lab")).toBe("password: new")
  })

  it("keeps same-named items and unindented lists apart", () => {
    const secrets = new SecretSnapshots()
    const text = "users:\n- name: a\n  password: one\n- name: b\n  password: two\nadmins:\n- name: a\n  password: three\n"
    const seen = secrets.redact("range:lab", text)
    expect(secrets.restore(seen, "range:lab")).toBe(text)
    expect(() => secrets.restore("admins:\n- name: a\n  password: [redacted-1]", "range:lab")).toThrow(/belongs to/)
  })

  it("never lets a leftover placeholder into an uploaded config", () => {
    expect(() => prepareUploadedYaml(config(vm("web01", "[redacted]")))).toThrow(/placeholder/)
    expect(() => prepareUploadedYaml(config(vm("web01", '["redacted-3"]')))).toThrow(/placeholder/)
  })

  it("fills in blueprint secrets when the model proposes the range", async () => {
    const secrets = new SecretSnapshots()
    let choiceId = ""
    const built = await askHowToBuildRange({
      intent: { rangeId: "", labHint: "" },
      configured: true,
      catalogError: false,
      catalog: { labs: [], extensions: [] },
      ranges: [],
      blueprints: [{ id: "bp", name: "Starter" }],
      secrets,
      readBlueprintConfig: async () => config(vm("web01", "BlueprintSecret")),
      rangeExists: false,
      alreadyLinked: false,
      onChoice: (choice) => { choiceId = choice.id },
      takeAnswer: () => ({
        choiceId,
        selected: [],
        values: { kind: "ludus", start: "blueprint", blueprint: "bp", rangeMode: "new", rangeId: "fresh", name: "Fresh", action: "create" },
      }),
      propose: () => { throw new Error("unused") },
      onEvent: () => undefined,
    })
    expect(built.followUp).toContain("[redacted-1]")
    const yaml = built.followUp!.split("```yaml")[1].split("```")[0].trim()
    ctx.secrets = secrets
    const out = await executeTool("propose_create_range", { rangeId: "fresh", name: "Fresh", yaml }, ctx)
    expect(out.ok).toBe(true)
    expect(out.change?.yaml).toContain("BlueprintSecret")
    // The operator chose this blueprint for `fresh`, not for another range.
    expect((await executeTool("propose_create_range", { rangeId: "other", name: "Other", yaml }, ctx)).ok).toBe(false)
    ctx.secrets = undefined
    expect((await executeTool("propose_create_range", { rangeId: "fresh", name: "Fresh", yaml }, ctx)).ok).toBe(false)
  })
})

describe("secret identity", () => {
  const A = "range:a"
  const vms = (list: string[][]) =>
    `ludus:\n${list.map(([name, password]) => `  - "vm_name": "${name}"\n    windows:\n      "password": ${password}\n`).join("")}`

  it("reads quoted keys, so reordered VMs do not swap passwords", () => {
    const secrets = new SecretSnapshots()
    const seen = secrets.redact(A, vms([["web01", "WebSecret"], ["db01", "DbSecret"]]))
    expect(seen).not.toContain("Secret")
    expect(secrets.restore(vms([["db01", "[redacted-2]"], ["web01", "[redacted-1]"]]), A)).toBe(vms([["db01", "DbSecret"], ["web01", "WebSecret"]]))
    expect(secrets.restore(vms([["db01", "[redacted]"]]), A)).toContain("DbSecret")
    expect(() => secrets.restore(vms([["db01", "[redacted-1]"], ["web01", "[redacted-2]"]]), A)).toThrow(/belongs to/)
    const plain = 'ludus:\n  - "vm_name": web01\n    password: One\n  - "vm_name": db01\n    password: Two\n'
    secrets.redact("range:b", plain)
    expect(() => secrets.restore('ludus:\n  - "vm_name": db01\n    password: [redacted-3]\n', "range:b")).toThrow(/belongs to/)
  })

  it("reads flow style", () => {
    const secrets = new SecretSnapshots()
    const text = 'ludus:\n  - {vm_name: a, password: One, cpus: 2}\n  - {vm_name: b, cpus: 2, password: "Two"}\n'
    const seen = secrets.redact(A, text)
    expect(seen).toContain("{vm_name: a, password: [redacted-1], cpus: 2}")
    expect(secrets.restore(seen, A)).toBe(text)
    expect(() => secrets.restore("ludus:\n  - {vm_name: b, password: [redacted-1]}\n", A)).toThrow(/belongs to/)
  })

  it("refuses a secret that would change the YAML around it", () => {
    const secrets = new SecretSnapshots()
    secrets.redact(A, "ludus:\n  - vm_name: a\n    password: x,y\n")
    expect(() => secrets.restore("ludus:\n  - {vm_name: a, password: [redacted-1]}\n", A)).toThrow(/quot/)
  })

  it("does not use a secret from another range, numbered or not", () => {
    const secrets = new SecretSnapshots()
    const seen = secrets.redact(A, vms([["web01", "WebSecret"]]))
    expect(() => secrets.restore(seen, "range:b")).toThrow(/range:a/)
    expect(() => secrets.restore(seen.replace("-1", ""), "range:b")).toThrow(/does not match/)
    secrets.redact("blueprint:bp", vms([["dc01", "BpSecret"]]))
    secrets.allow("blueprint:bp", "range:b")
    expect(secrets.restore(vms([["dc01", "[redacted-2]"]]), "range:b")).toContain("BpSecret")
    expect(() => secrets.restore(vms([["dc01", "[redacted-2]"]]), "range:c")).toThrow(/blueprint:bp/)
    expect(() => secrets.restore(seen, "range:b")).toThrow(/range:a/)
  })

  it("does not give one account's password to another", () => {
    const secrets = new SecretSnapshots()
    const text = "ludus:\n  - vm_name: a\n    role_vars:\n      ad_user: bob\n      ad_password: One\n      local_accounts:\n        - name: Admin\n          username: bob\n          password: Two\n"
    const seen = secrets.redact(A, text)
    expect(secrets.restore(seen, A)).toBe(text)
    expect(() => secrets.restore(seen.replace("username: bob", "username: eve"), A)).toThrow(/different account/)
    expect(() => secrets.restore(seen.replace("          username: bob\n", ""), A)).toThrow(/different account/)
    expect(() => secrets.restore(seen.replace("ad_user: bob", "ad_user: eve"), A)).toThrow(/different account/)
    // Other fields of the VM may change.
    expect(secrets.restore(seen.replace("vm_name: a\n", "vm_name: a\n    hostname: new\n"), A)).toContain("One")
  })

  it.each([
    ["an inventory line", "win01 ansible_user=bob ansible_password=Alpha"],
    ["embedded YAML", "username: bob\n    password: Alpha Bravo"],
    ["a command", "net user bob /password:Alpha /add"],
  ])("does not move a secret inside %s to another account", (_what, inner) => {
    const secrets = new SecretSnapshots()
    const text = `# user bob password: Alpha\nrole_vars:\n  inventory: |\n    ${inner}\n  size: 1\n`
    const seen = secrets.redact(A, text)
    expect(seen).not.toMatch(/Alpha|Bravo/)
    expect(secrets.restore(seen, A)).toBe(text)
    expect(secrets.restore(seen.replace("size: 1", "size: 2"), A)).toContain("Alpha")
    // The whole string is one secret, so its account cannot be edited apart from its password.
    expect(seen).toMatch(/inventory: \[redacted-\d+\]\n/)
    expect(() => secrets.restore(seen.replace("inventory:", "other:"), A)).toThrow(/belongs to/)
    expect(() => secrets.restore(seen.replace("# user bob", "# user eve"), A)).toThrow(/text around it/)
  })

  it("does not trust position for unnamed or same-named items", () => {
    const secrets = new SecretSnapshots()
    const unnamed = "accounts:\n  - login: a\n    password: One\n  - login: b\n    password: Two\n"
    const seen = secrets.redact(A, unnamed)
    expect(secrets.restore(seen, A)).toBe(unnamed)
    expect(secrets.restore("accounts:\n  - login: b\n    password: [redacted-2]\n", A)).toContain("Two")
    expect(() => secrets.restore("accounts:\n  - login: b\n    password: [redacted-1]\n", A)).toThrow(/belongs to/)
    expect(() => secrets.restore("accounts:\n  - login: c\n    password: [redacted]\n", A)).toThrow(/does not match/)
    const same = "ludus:\n  - vm_name: x\n    vlan: 1\n    password: One\n  - vm_name: x\n    vlan: 2\n    password: Two\n"
    const twice = secrets.redact(A, same)
    expect(secrets.restore(twice, A)).toBe(same)
    expect(() => secrets.restore(twice.replace("vlan: 1", "vlan: 9"), A)).toThrow(/belongs to/)
  })

  it("restores comments and text around a secret, and refuses YAML it cannot read", () => {
    const secrets = new SecretSnapshots()
    const text = '# password: Old\nludus:\n  - vm_name: a\n    cmd: "net user x /password:Foo"\n    password: P@ss}\n    note: "a password=One, password=Two"\n'
    const seen = secrets.redact(A, text)
    expect(seen).not.toMatch(/Old|Foo|P@ss|One|Two/)
    expect(secrets.restore(seen, A)).toBe(text)
    expect(() => secrets.restore("ludus:\n  - vm_name: a\n    password: [redacted-3]\n   bad", A)).toThrow(/not valid YAML/)
    const broken = secrets.redact("range:x", "a: [\npassword: Hidden")
    expect(broken).not.toContain("Hidden")
    expect(() => secrets.restore("password: [redacted]", "range:x")).toThrow(/does not match/)
  })
})

describe("a create proposal for an existing range", () => {
  const next = config(vm("web01", "Changed"))
  const stored = async (deploy = false) => {
    const out = await propose(next, "propose_create_range", { deploy })
    return getChangeForUser("alice", out.change!.id)!
  }
  const apply = (change: Awaited<ReturnType<typeof stored>>) =>
    applyStoredChange(change.kind, change.rangeId, change.beforeText, change.afterText, ctx.host, "k")

  it("does not overwrite an edit made before Apply", async () => {
    const change = await stored(true)
    live = config(vm("web01", "SomeoneElse"))
    await expect(apply(change)).rejects.toThrow(/changed after this proposal/)
    expect(written).toEqual([])
    expect(ctx.host.deploy).not.toHaveBeenCalled()
  })

  it("restores the previous config, and leaves a config that changed since", async () => {
    const before = live
    const change = await stored()
    expect(change.revertable).toBe(true)
    expect(await apply(change)).toMatch(/can be restored/)
    const applied = live
    const revert = () => revertStoredChange(change.kind, change.rangeId, change.beforeText, change.afterText, ctx.host, "k")
    live = "ludus: []"
    await expect(revert()).rejects.toThrow(/no longer matches/)
    live = applied
    await revert()
    expect(live).toBe(before)
    expect(ctx.host.createRange).not.toHaveBeenCalled()
  })
})
