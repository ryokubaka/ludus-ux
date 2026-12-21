import yaml from "js-yaml"
import { describe, expect, it } from "vitest"
import type { GoadDirectory } from "@/lib/goad/goad-domain-map"
import {
  blueprintMatchesExistingConfig,
  buildTargetRangeConfig,
  cloneMembersFromConfig,
  deriveDnsPlanFromGoadDirectory,
  deriveDnsPlanFromLudusConfig,
  hashConfig,
  normalizeSourceConfig,
  osKindFromOstype,
  parseHotcloneConfig,
  resolveRangeIdTemplate,
  rewriteRangeIpPrefix,
  stripRolesFromRangeConfig,
} from "@/lib/hotclone/range-config"
import type { HotcloneDnsPlan, HotcloneHostFacts, HotcloneVmFacts } from "@/lib/hotclone/types"

const SRC = "HC1A2B3C"
const TGT = "LAB7"

type Doc = { ludus: Array<Record<string, unknown>>; router?: Record<string, unknown>; [k: string]: unknown }
const load = (text: string) => yaml.load(text) as Doc
const byName = (doc: Doc, name: string) => doc.ludus.find((e) => e.vm_name === name)!

function vmFacts(vmid: number, name: string, ostype = "win10", over: Partial<HotcloneVmFacts> = {}): HotcloneVmFacts {
  return {
    vmid, name, status: "running", template: false, lock: null, ostype, agentEnabled: true, memoryMb: 4096,
    description: "", nics: [], disks: [], snapshots: [], ...over,
  }
}

function facts(vms: HotcloneVmFacts[], rangeId = SRC): HotcloneHostFacts {
  return { node: "ludus", rangeId, pool: rangeId, vms, storage: [], memAvailableMb: 1, collectedAt: 1 }
}

/** Three domain controllers across two forests, plus members and odd cases. */
const THREE_DC_CONFIG = `
ludus:
  - vm_name: "${SRC}-DC01"
    hostname: DC01
    template: win2019-server-x64-template
    vlan: 10
    ip_last_octet: 10
    windows: { sysprep: false }
    domain: { fqdn: sevenkingdoms.local, role: primary-dc }
  - vm_name: "${SRC}-DC02"
    hostname: DC02
    template: win2019-server-x64-template
    vlan: 10
    ip_last_octet: 11
    windows: { sysprep: false }
    domain: { fqdn: essos.local, role: primary-dc }
  - vm_name: "${SRC}-DC03"
    hostname: DC03
    template: win2019-server-x64-template
    vlan: 10
    ip_last_octet: 12
    windows: { sysprep: false }
    domain: { fqdn: Essos.Local, role: alt-dc }
  - vm_name: "${SRC}-SRV01"
    hostname: SRV01
    template: win2019-server-x64-template
    vlan: 20
    ip_last_octet: 21
    windows: { sysprep: false }
    domain: { fqdn: essos.local, role: member }
  - vm_name: "${SRC}-WS01"
    hostname: WS01
    template: win11-22h2-x64-enterprise-template
    vlan: 20
    ip_last_octet: 22
    windows: { sysprep: false }
    domain: { fqdn: sevenkingdoms.local, role: member }
  - vm_name: "${SRC}-WS02"
    hostname: WS02
    template: win11-22h2-x64-enterprise-template
    vlan: 20
    ip_last_octet: 23
    domain: { fqdn: nowhere.local, role: member }
  - vm_name: "${SRC}-WS03"
    hostname: WS03
    template: win11-22h2-x64-enterprise-template
    vlan: 20
    ip_last_octet: 24
    primary_dns_server: 10.26.10.10
    domain: { fqdn: sevenkingdoms.local, role: member }
  - vm_name: "${SRC}-kali"
    hostname: kali
    template: kali-x64-desktop-template
    vlan: 99
    ip_last_octet: 1
    linux: true
router:
  vm_name: "${SRC}-router-debian11-x64"
  hostname: router
  template: debian-11-x64-server-template
  outbound_wireguard_vlans: [10]
`

describe("rewriteRangeIpPrefix", () => {
  it("changes only whole IPv4 addresses with the source prefix", () => {
    expect(rewriteRangeIpPrefix("10.3.10.11 10.30.10.11 110.3.1.1", 3, 7)).toBe("10.7.10.11 10.30.10.11 110.3.1.1")
  })

  it("handles CIDR, punctuation, and partial addresses", () => {
    expect(rewriteRangeIpPrefix("net=10.3.10.0/24,gw=10.3.10.254;", 3, 7)).toBe("net=10.7.10.0/24,gw=10.7.10.254;")
    expect(rewriteRangeIpPrefix("10.3.10", 3, 7)).toBe("10.3.10")
    expect(rewriteRangeIpPrefix("10.3.10.1000", 3, 7)).toBe("10.3.10.1000")
    expect(rewriteRangeIpPrefix("1.10.3.10.11", 3, 7)).toBe("1.10.3.10.11")
    expect(rewriteRangeIpPrefix("10.{{ range_second_octet }}.10.11", 3, 7)).toBe("10.{{ range_second_octet }}.10.11")
  })

  it("rejects an octet outside 0 to 255", () => {
    expect(() => rewriteRangeIpPrefix("x", 3, 256)).toThrow(RangeError)
    expect(() => rewriteRangeIpPrefix("x", -1, 7)).toThrow(RangeError)
  })
})

describe("small helpers", () => {
  it("resolves {{ range_id }} and maps ostype", () => {
    expect(resolveRangeIdTemplate("{{ range_id }}-DC01 {{range_id}}", SRC)).toBe(`${SRC}-DC01 ${SRC}`)
    expect(osKindFromOstype("l26")).toBe("linux")
    expect(osKindFromOstype("l24")).toBe("linux")
    expect(osKindFromOstype("win11")).toBe("windows")
    expect(osKindFromOstype("w2k19")).toBe("windows")
    expect(osKindFromOstype("wxp")).toBe("windows")
    expect(osKindFromOstype("other")).toBe("other")
    expect(osKindFromOstype("solaris")).toBe("other")
  })

  it("parseHotcloneConfig leaves out the router and reports bad YAML", () => {
    const parsed = parseHotcloneConfig(THREE_DC_CONFIG, SRC)
    expect(parsed.routerName).toBe(`${SRC}-router-debian11-x64`)
    expect(parsed.vms.map((v) => v.resolvedName)).not.toContain(`${SRC}-router-debian11-x64`)
    expect(parseHotcloneConfig(":\n  - [", SRC).errors).toHaveLength(1)
    expect(parseHotcloneConfig("router: {}\n", SRC).errors[0]).toMatch(/no `ludus:`/)
  })
})

describe("normalizeSourceConfig", () => {
  const blueprint = `
ludus:
  - vm_name: "{{ range_id }}-DC01"
    hostname: "{{ range_id }}-DC01"
    template: win2019-server-x64-template
    vlan: 10
    ip_last_octet: 11
  - vm_name: "{{ range_id }}-ubuntu"
    template: ubuntu-22.04-x64-server-template
    vlan: 10
    ip_last_octet: 20
  - vm_name: "{{ range_id }}-workstation-long-name"
    template: win11-22h2-x64-enterprise-template
    vlan: 10
    ip_last_octet: 21
  - vm_name: "fixed-name"
    hostname: fixed
    template: debian-12-x64-server-template
    vlan: 10
    ip_last_octet: 30
router:
  vm_name: "{{ range_id }}-router-debian11-x64"
  hostname: "{{ range_id }}-router"
`

  it("adds a missing hostname, strips the token from hostnames, and substitutes the range ID", () => {
    const { yaml: out } = normalizeSourceConfig(blueprint, SRC)
    const doc = load(out)
    expect(out).not.toMatch(/\{\{\s*range_id\s*\}\}/)
    expect(byName(doc, `${SRC}-DC01`).hostname).toBe("DC01")
    expect(byName(doc, `${SRC}-ubuntu`).hostname).toBe("ubuntu")
    expect(byName(doc, `${SRC}-workstation-long-name`).hostname).toBe("workstation-long-name")
    expect(doc.router!.vm_name).toBe(`${SRC}-router-debian11-x64`)
    expect(doc.router!.hostname).toBe("router")
  })

  it("reports a >15-character Windows hostname and a vm_name without {{ range_id }}", () => {
    const { errors } = normalizeSourceConfig(blueprint, SRC)
    expect(errors).toEqual([
      "Set a hostname of 15 characters or fewer on `{{ range_id }}-workstation-long-name`.",
      "`fixed-name` needs {{ range_id }} in vm_name.",
    ])
  })

  it("does not report a long Linux hostname", () => {
    const { errors } = normalizeSourceConfig(
      `ludus:\n  - vm_name: "{{ range_id }}-a-very-long-linux-hostname"\n    template: debian-12-x64-server-template\n`,
      SRC,
    )
    expect(errors).toEqual([])
  })

  it("reports a config that is not YAML or has no VMs", () => {
    expect(normalizeSourceConfig("- just\n- a list\n", SRC).errors).toHaveLength(1)
    expect(normalizeSourceConfig("ludus: []\n", SRC).errors[0]).toMatch(/no `ludus:`/)
  })
})

describe("cloneMembersFromConfig", () => {
  const f = facts([
    vmFacts(110, `${SRC}-router-debian11-x64`, "l26"),
    vmFacts(111, `${SRC}-DC01`),
    vmFacts(112, `${SRC}-DC02`, "w2k19"),
    vmFacts(113, `${SRC}-DC03`, "w2k19"),
    vmFacts(114, `${SRC}-SRV01`),
    vmFacts(115, `${SRC}-WS01`, "win11"),
    vmFacts(116, `${SRC}-WS02`, "win11"),
    vmFacts(117, `${SRC}-WS03`, "win11"),
    vmFacts(118, `${SRC}-kali`, "l26"),
  ])

  it("joins every config VM except the router with its facts", () => {
    const plan = deriveDnsPlanFromLudusConfig(THREE_DC_CONFIG)
    const { members, errors } = cloneMembersFromConfig(THREE_DC_CONFIG, f, plan)
    expect(errors).toEqual([])
    expect(members.map((m) => m.sourceVmid)).toEqual([111, 112, 113, 114, 115, 116, 117, 118])
    expect(members.find((m) => m.sourceVmid === 110)).toBeUndefined()
    expect(members[0]).toEqual({
      sourceVmName: `${SRC}-DC01`, sourceVmid: 111, os: "windows", vlan: 10, ipLastOctet: 10, hostname: "DC01", isDc: true,
    })
    expect(members.filter((m) => m.isDc).map((m) => m.hostname)).toEqual(["DC01", "DC02", "DC03"])
    expect(members.find((m) => m.hostname === "kali")!.os).toBe("linux")
  })

  it("takes isDc from the DNS plan when it has an entry", () => {
    const plan: HotcloneDnsPlan = [{ vmName: `${SRC}-kali`, role: "dc", via: { kind: "self" } }]
    const { members } = cloneMembersFromConfig(THREE_DC_CONFIG, f, plan)
    expect(members.find((m) => m.hostname === "kali")!.isDc).toBe(true)
  })

  it("resolves {{ range_id }} names, also in DNS plan entries", () => {
    const cfg = `ludus:\n  - vm_name: "{{ range_id }}-GOAD-DC01"\n    hostname: DC01\n    vlan: 10\n    ip_last_octet: 10\n`
    const plan: HotcloneDnsPlan = [{ vmName: "{{ range_id }}-GOAD-DC01", role: "dc", via: { kind: "self" } }]
    const { members, errors } = cloneMembersFromConfig(cfg, facts([vmFacts(201, `${SRC}-GOAD-DC01`)]), plan)
    expect(errors).toEqual([])
    expect(members).toEqual([
      { sourceVmName: `${SRC}-GOAD-DC01`, sourceVmid: 201, os: "windows", vlan: 10, ipLastOctet: 10, hostname: "DC01", isDc: true },
    ])
  })

  it("reports a config VM missing from the range, and one with no hostname or address", () => {
    const cfg = [
      "ludus:",
      `  - { vm_name: "${SRC}-gone", hostname: gone, vlan: 10, ip_last_octet: 5 }`,
      `  - { vm_name: "${SRC}-nohost", vlan: 10, ip_last_octet: 6 }`,
      `  - { vm_name: "${SRC}-novlan", hostname: novlan, ip_last_octet: 7 }`,
      `  - { vm_name: "${SRC}-nooctet", hostname: nooctet, vlan: 10 }`,
    ].join("\n")
    const f2 = facts([vmFacts(1, `${SRC}-nohost`), vmFacts(2, `${SRC}-novlan`), vmFacts(3, `${SRC}-nooctet`)])
    const { members, errors } = cloneMembersFromConfig(cfg, f2, [])
    expect(members).toEqual([])
    expect(errors).toHaveLength(4)
    expect(errors[0]).toContain(`${SRC}-gone`)
  })

  it("falls back to the config OS when the facts have no ostype", () => {
    const cfg = `ludus:\n  - { vm_name: "${SRC}-x", hostname: x, vlan: 10, ip_last_octet: 5, windows: {} }\n`
    const { members } = cloneMembersFromConfig(cfg, facts([vmFacts(1, `${SRC}-x`, "")]), [])
    expect(members[0]!.os).toBe("windows")
  })
})

describe("deriveDnsPlanFromLudusConfig (three DCs)", () => {
  it("derives self, vm, and preserve entries", () => {
    expect(deriveDnsPlanFromLudusConfig(THREE_DC_CONFIG)).toEqual([
      { vmName: `${SRC}-DC01`, role: "dc", via: { kind: "self" } },
      { vmName: `${SRC}-DC02`, role: "dc", via: { kind: "self" } },
      { vmName: `${SRC}-DC03`, role: "dc", via: { kind: "vm", vmName: `${SRC}-DC02` } },
      { vmName: `${SRC}-SRV01`, role: "member", via: { kind: "vm", vmName: `${SRC}-DC02` } },
      { vmName: `${SRC}-WS01`, role: "member", via: { kind: "vm", vmName: `${SRC}-DC01` } },
      // WS02's domain has no DC: no entry. kali has no domain: no entry.
      { vmName: `${SRC}-WS03`, role: "member", via: { kind: "preserve" } },
    ])
  })

  it("gives an alt-dc with no primary DC self", () => {
    const cfg = `ludus:\n  - { vm_name: "${SRC}-DC9", hostname: DC9, domain: { fqdn: lone.local, role: alt-dc } }\n`
    expect(deriveDnsPlanFromLudusConfig(cfg)).toEqual([{ vmName: `${SRC}-DC9`, role: "dc", via: { kind: "self" } }])
  })

  it("returns an empty plan for a config with no domains or bad YAML", () => {
    expect(deriveDnsPlanFromLudusConfig(`ludus:\n  - { vm_name: a, hostname: a }\n`)).toEqual([])
    expect(deriveDnsPlanFromLudusConfig("::: nope")).toEqual([])
  })
})

describe("deriveDnsPlanFromGoadDirectory (three DCs)", () => {
  const goadConfig = `
ludus:
  - { vm_name: "{{ range_id }}-GOAD-DC01", hostname: kingslanding, template: win2019-server-x64-template, vlan: 10, ip_last_octet: 10 }
  - { vm_name: "{{ range_id }}-GOAD-DC02", hostname: winterfell, template: win2019-server-x64-template, vlan: 10, ip_last_octet: 11 }
  - { vm_name: "{{ range_id }}-GOAD-DC03", hostname: meereen, template: win2016-server-x64-template, vlan: 10, ip_last_octet: 12 }
  - { vm_name: "{{ range_id }}-GOAD-SRV02", hostname: castelblack, template: win2019-server-x64-template, vlan: 10, ip_last_octet: 22 }
  - { vm_name: "{{ range_id }}-GOAD-SRV03", hostname: braavos, template: win2016-server-x64-template, vlan: 10, ip_last_octet: 99 }
  - { vm_name: "{{ range_id }}-GOAD-WS01", hostname: ws01, template: win11-22h2-x64-enterprise-template, vlan: 10, ip_last_octet: 31 }
  - { vm_name: "{{ range_id }}-elk", hostname: elk, template: ubuntu-22.04-x64-server-template, vlan: 10, ip_last_octet: 50 }
router:
  vm_name: "{{ range_id }}-router-debian11-x64"
  hostname: router
`
  const directory: GoadDirectory = {
    hosts: [
      { key: "dc01", hostname: "kingslanding", domain: "sevenkingdoms.local", role: "primary-dc", ipLastOctet: 10 },
      { key: "dc02", hostname: "winterfell", domain: "north.sevenkingdoms.local", role: "primary-dc", ipLastOctet: 11 },
      { key: "dc03", hostname: "meereen", domain: "essos.local", role: "primary-dc", ipLastOctet: 12 },
      { key: "srv02", hostname: "castelblack", domain: "north.sevenkingdoms.local", role: "member", ipLastOctet: 22 },
      // No octet match (config says .99): matched by name instead.
      { key: "srv03", hostname: "braavos", domain: "essos.local", role: "member", ipLastOctet: 23 },
    ],
    domains: [
      { fqdn: "sevenkingdoms.local", childOf: null, trust: "essos.local" },
      { fqdn: "north.sevenkingdoms.local", childOf: "sevenkingdoms.local", trust: null },
      { fqdn: "essos.local", childOf: null, trust: "sevenkingdoms.local" },
    ],
  }

  it("matches by octet, then by name, and points members at their domain's DC", () => {
    expect(deriveDnsPlanFromGoadDirectory(goadConfig, directory)).toEqual([
      { vmName: "{{ range_id }}-GOAD-DC01", role: "dc", via: { kind: "self" } },
      { vmName: "{{ range_id }}-GOAD-DC02", role: "dc", via: { kind: "self" } },
      { vmName: "{{ range_id }}-GOAD-DC03", role: "dc", via: { kind: "self" } },
      { vmName: "{{ range_id }}-GOAD-SRV02", role: "member", via: { kind: "vm", vmName: "{{ range_id }}-GOAD-DC02" } },
      { vmName: "{{ range_id }}-GOAD-SRV03", role: "member", via: { kind: "vm", vmName: "{{ range_id }}-GOAD-DC03" } },
      // WS01 (unmatched Windows VM) and elk get no entry. The router is never in the plan.
    ])
  })

  it("treats an alt-dc host as a DC and skips a member whose DC is not in the config", () => {
    const dir: GoadDirectory = {
      hosts: [
        { key: "dc01", hostname: "kingslanding", domain: "sevenkingdoms.local", role: "alt-dc", ipLastOctet: 10 },
        { key: "srv02", hostname: "castelblack", domain: "north.sevenkingdoms.local", role: "member", ipLastOctet: 22 },
      ],
      domains: [],
    }
    expect(deriveDnsPlanFromGoadDirectory(goadConfig, dir)).toEqual([
      { vmName: "{{ range_id }}-GOAD-DC01", role: "dc", via: { kind: "self" } },
    ])
  })
})

describe("buildTargetRangeConfig", () => {
  const source = `
ludus:
  - vm_name: "${SRC}-DC01"
    hostname: DC01
    template: win2019-server-x64-template
    vlan: 10
    ip_last_octet: 10
    domain: { fqdn: sevenkingdoms.local, role: primary-dc }
  - vm_name: "${SRC}-WS01"
    hostname: WS01
    template: win11-22h2-x64-enterprise-template
    vlan: 20
    ip_last_octet: 21
    domain: { fqdn: sevenkingdoms.local, role: member }
  - vm_name: "${SRC}-WS02"
    hostname: WS02
    template: win11-22h2-x64-enterprise-template
    vlan: 20
    ip_last_octet: 22
    primary_dns_server: 10.3.10.10
  - vm_name: "${SRC}-kali"
    hostname: ${SRC}-ish
    template: kali-x64-desktop-template
    vlan: 99
    ip_last_octet: 1
    roles: [ludus_child_domain]
    role_vars:
      ludus_parent_dc_ip: "10.{{ range_second_octet }}.10.10"
      note: "talks to 10.3.10.10 and 10.30.1.1 in ${SRC}"
  - vm_name: "{{ range_id }}-templated"
    hostname: templated
    vlan: 10
    ip_last_octet: 40
router:
  vm_name: "${SRC}-router-debian11-x64"
  hostname: ${SRC}-router
  outbound_wireguard_vlans: [10, 20]
network:
  inter_vlan_default: REJECT
  rules:
    - { name: dc to src, vlan_src: 20, vlan_dst: 10, protocol: all, ports: all, action: ACCEPT }
defaults:
  snapshot_with_RAM: true
  ad_domain_admin: domainadmin
`
  const plan: HotcloneDnsPlan = [
    { vmName: `${SRC}-DC01`, role: "dc", via: { kind: "self" } },
    { vmName: `${SRC}-WS01`, role: "member", via: { kind: "vm", vmName: `${SRC}-DC01` } },
    { vmName: `${SRC}-WS02`, role: "member", via: { kind: "preserve" } },
  ]
  const build = (over: Partial<Parameters<typeof buildTargetRangeConfig>[0]> = {}) =>
    load(buildTargetRangeConfig({
      sourceConfigYaml: source, sourceRangeId: SRC, targetRangeId: TGT, srcOctet: 3, tgtOctet: 7, dnsPlan: plan, ...over,
    }))

  it("renames vm_name and keeps every hostname", () => {
    const doc = build()
    expect(doc.ludus.map((e) => e.vm_name)).toEqual(["LAB7-DC01", "LAB7-WS01", "LAB7-WS02", "LAB7-kali", "{{ range_id }}-templated"])
    expect(doc.ludus.map((e) => e.hostname)).toEqual(["DC01", "WS01", "WS02", `${SRC}-ish`, "templated"])
    expect(doc.router!.vm_name).toBe("LAB7-router-debian11-x64")
    expect(doc.router!.hostname).toBe(`${SRC}-router`)
  })

  it("sets primary_dns_server for self, vm, and preserve, and leaves VMs with no entry alone", () => {
    const doc = build()
    expect(byName(doc, "LAB7-DC01").primary_dns_server).toBe("127.0.0.1")
    expect(byName(doc, "LAB7-WS01").primary_dns_server).toBe("10.7.10.10")
    expect(byName(doc, "LAB7-WS02").primary_dns_server).toBe("10.7.10.10")
    expect(byName(doc, "LAB7-kali")).not.toHaveProperty("primary_dns_server")
  })

  it("rewrites other strings and leaves {{ range_second_octet }} and numbers", () => {
    const doc = build()
    const vars = byName(doc, "LAB7-kali").role_vars as Record<string, string>
    expect(vars.ludus_parent_dc_ip).toBe("10.{{ range_second_octet }}.10.10")
    expect(vars.note).toBe("talks to 10.7.10.10 and 10.30.1.1 in LAB7")
    expect(byName(doc, "LAB7-DC01").vlan).toBe(10)
    expect(byName(doc, "LAB7-DC01").domain).toEqual({ fqdn: "sevenkingdoms.local", role: "primary-dc" })
    expect(doc.router!.outbound_wireguard_vlans).toEqual([10, 20])
    expect(doc.defaults).toEqual({ snapshot_with_RAM: true, ad_domain_admin: "domainadmin" })
  })

  it("resolves a templated DNS target in the plan", () => {
    const doc = build({
      dnsPlan: [{ vmName: "{{ range_id }}-templated", role: "member", via: { kind: "vm", vmName: "{{ range_id }}-DC01" } }],
    })
    expect(doc.ludus.find((e) => e.hostname === "templated")!.primary_dns_server).toBe("10.7.10.10")
  })

  it("merges network rules when given", () => {
    const doc = build({
      networkRules: {
        inter_vlan_default: "ACCEPT",
        rules: [{ name: "new rule", vlan_src: 10, vlan_dst: 20, protocol: "tcp", ports: "443", action: "ACCEPT" }],
      },
    })
    const network = doc.network as { inter_vlan_default: string; rules: Array<{ name: string }> }
    expect(network.inter_vlan_default).toBe("ACCEPT")
    expect(network.rules.map((r) => r.name)).toEqual(["dc to src", "new rule"])
  })

  it("dumps with two-space indent and no line wrapping", () => {
    const text = buildTargetRangeConfig({ sourceConfigYaml: source, sourceRangeId: SRC, targetRangeId: TGT, srcOctet: 3, tgtOctet: 7, dnsPlan: plan })
    expect(text).toMatch(/^ludus:\n {2}- vm_name: LAB7-DC01\n/)
    expect(text).toContain(`note: talks to 10.7.10.10 and 10.30.1.1 in LAB7`)
  })

  it("preserves template, domain, roles, defaults, and network rule names when sourceRangeId is a common word like test", () => {
    const testRangeYaml = `
ludus:
  - vm_name: "test-win2019-srv"
    hostname: win2019-srv
    template: win2019-test-x64-template
    vlan: 10
    ip_last_octet: 11
    domain:
      fqdn: test.local
      role: member
    roles:
      - my-test-role
    role_vars:
      api_url: "http://10.2.10.10:8080"
network:
  inter_vlan_default: REJECT
  rules:
    - name: allow test vlan
      vlan_src: 10
      vlan_dst: 20
      protocol: tcp
      ports: 443
      action: ACCEPT
defaults:
  ad_domain_admin: testadmin
  ad_domain_functional_level: Win2016
`
    const doc = load(
      buildTargetRangeConfig({
        sourceConfigYaml: testRangeYaml,
        sourceRangeId: "test",
        targetRangeId: "HCBPDESD",
        srcOctet: 2,
        tgtOctet: 4,
        dnsPlan: [],
      }),
    )
    const vm = doc.ludus[0]!
    expect(vm.vm_name).toBe("HCBPDESD-win2019-srv")
    expect(vm.hostname).toBe("win2019-srv")
    expect(vm.template).toBe("win2019-test-x64-template")
    expect(vm.domain).toEqual({ fqdn: "test.local", role: "member" })
    expect(vm.roles).toEqual(["my-test-role"])
    expect((vm.role_vars as Record<string, string>).api_url).toBe("http://10.4.10.10:8080")
    expect((doc.network as { rules: Array<{ name: string }> }).rules[0]!.name).toBe("allow test vlan")
    expect(doc.defaults).toEqual({ ad_domain_admin: "testadmin", ad_domain_functional_level: "Win2016" })
  })

  it("throws on a config that is not a mapping", () => {
    expect(() => buildTargetRangeConfig({ sourceConfigYaml: "- a", sourceRangeId: SRC, targetRangeId: TGT, srcOctet: 3, tgtOctet: 7, dnsPlan: [] })).toThrow()
  })
})

describe("hashConfig", () => {
  it("is lower-case sha256 hex of the canonical YAML", () => {
    const a = hashConfig(`ludus:\n  - vm_name: "a"\n    vlan: 10\n`)
    expect(a).toMatch(/^[0-9a-f]{64}$/)
    expect(hashConfig(`ludus:\n    - vm_name: a\n      vlan: 10\n`)).toBe(a)
    expect(hashConfig(`ludus:\n  - vm_name: a\n    vlan: 11\n`)).not.toBe(a)
  })
})

describe("blueprintMatchesExistingConfig", () => {
  const bp = `ludus:
  - vm_name: "{{ range_id }}-dc01"
    hostname: dc01
    template: win2022-server-x64-template
    vlan: 10
    ip_last_octet: 10
    ram_gb: 4
  - vm_name: "{{ range_id }}-kali"
    hostname: kali
    template: kali-x64-desktop-template
    vlan: 99
    ip_last_octet: 1
    ram_gb: 4
`
  it("accepts a deployed range from the same blueprint even with customized RAM or network rules", () => {
    const deployed = `ludus:
  - vm_name: "ALICE-dc01"
    hostname: dc01
    template: win2022-server-x64-template
    vlan: 10
    ip_last_octet: 10
    ram_gb: 8
  - vm_name: "ALICE-kali"
    hostname: kali
    template: kali-x64-desktop-template
    vlan: 99
    ip_last_octet: 1
    ram_gb: 6
network:
  inter_vlan_default: REJECT
`
    expect(blueprintMatchesExistingConfig(bp, deployed, "ALICE")).toEqual({ ok: true, reason: null })
  })

  it("rejects a custom non-Blueprint range with extra or different VMs", () => {
    const custom = `ludus:
  - vm_name: "ALICE-custom-box"
    hostname: custom
    template: debian-12-x64-server-template
    vlan: 10
    ip_last_octet: 50
`
    const res = blueprintMatchesExistingConfig(bp, custom, "ALICE")
    expect(res.ok).toBe(false)
    expect(res.reason).toContain("Custom ranges")
  })
})

describe("stripRolesFromRangeConfig", () => {
  const cfg = `ludus:
  - vm_name: HCBP0001-srv
    hostname: srv
    template: win2019-server-x64-template
    vlan: 10
    ip_last_octet: 10
    roles:
      - my-private-role
      - public.role
`

  it("removes only named un-installable roles while keeping installed ones", () => {
    const out = stripRolesFromRangeConfig(cfg, new Set(["my-private-role"]))
    expect(out.removed).toEqual(["my-private-role"])
    const doc = load(out.yaml)
    expect(doc.ludus[0]!.roles).toEqual(["public.role"])
  })

  it("removes the roles key completely when all roles are stripped", () => {
    const out = stripRolesFromRangeConfig(cfg)
    expect(out.removed).toEqual(["my-private-role", "public.role"])
    const doc = load(out.yaml)
    expect(doc.ludus[0]).not.toHaveProperty("roles")
  })
})
