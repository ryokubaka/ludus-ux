/**
 * Scripts LUX runs on the GOAD host: the ludus CLI wrapper, goad.ini seeds, and
 * the Python readers. Callers base64-encode them, so no shell quoting applies.
 */

// ── ludus CLI wrapper script (decoded on the remote host) ─────────────────
//
// REAL_LUDUS_PATH is replaced by sed at deploy time with the actual binary path.
// Two responsibilities:
//  1. Inject --range $LUDUS_RANGE_ID into every ludus call (range scoping).
//  2. For `range config set -f <file>`: combine network rules before Ludus
//     stores the config that `range deploy` applies. A wizard review file
//     already contains that combination and is copied over as-is. Otherwise
//     the sidecar keeps the range's existing rules in their storage order and
//     places rules that exist only on the rendered file so iptables -I
//     evaluates them after those rules. ludus_extensions still come from
//     their sidecar.
export const LUDUS_WRAPPER_SH = [
  '#!/bin/sh',
  '_R="REAL_LUDUS_PATH"',
  '',
  '# Do not scope `ludus user …` — GOAD checks global users (lab-user IDs vs',
  '# `user list all`).  With --range, the catalog can omit entries and GOAD',
  '# wrongly runs `ludus user add` for the synthetic lab user.',
  'if [ "$1" = "user" ]; then',
  '  exec "$_R" "$@"',
  'fi',
  '',
  '# Firewall + ludus_extensions preservation: detect `range config set`',
  '# anywhere in argv (GOAD prepends `--user <id>` when impersonating —',
  '# see goad/command/linux.py).',
  '_has_rcs=0',
  '_p2=""',
  '_p1=""',
  'for _a in "$@"; do',
  '  if [ "$_p2" = "range" ] && [ "$_p1" = "config" ] && [ "$_a" = "set" ]; then',
  '    _has_rcs=1',
  '    break',
  '  fi',
  '  _p2="$_p1"',
  '  _p1="$_a"',
  'done',
  '',
  'if [ "$_has_rcs" -eq 1 ]; then',
  '  _CF=""',
  '  _P=""',
  '  for _a in "$@"; do',
  '    case "$_P" in -f|-c) _CF="$_a"; break;; esac',
  '    _P="$_a"',
  '  done',
  '  if [ -n "$_CF" ]; then',
  '    _WIZ=0',
  '    if [ -n "${LUX_WIZARD_CONFIG_YML:-}" ] && [ -f "$LUX_WIZARD_CONFIG_YML" ]; then',
  '      cp "$LUX_WIZARD_CONFIG_YML" "$_CF" 2>/dev/null || true',
  '      _WIZ=1',
  '    fi',
  '    _SD="$(dirname "$_CF")/.lux-network-snapshot.json"',
  '    _SE="$(dirname "$_CF")/.lux-extensions-snapshot.json"',
  '    if [ -f "$_SD" ] || [ -f "$_SE" ]; then',
  "      _LUX_ERR=$(mktemp 2>/dev/null || echo /tmp/lux-net-err.$$)",
  // python3 -c: double-quoted strings only inside single-quoted -c body.
  // argv: config.yml, network sidecar, extensions sidecar, wizard-yaml flag
  "      if ! python3 -c '",
  'import json,yaml,sys,os',
  'cfg,ns,es=sys.argv[1],sys.argv[2],sys.argv[3]',
  'wiz=len(sys.argv)>4 and sys.argv[4]=="1"',
  'with open(cfg) as f: d=yaml.safe_load(f) or {}',
  'if isinstance(d,dict):',
  ' changed=False',
  ' if (not wiz) and ns and os.path.isfile(ns):',
  '  with open(ns) as f: snap=json.load(f)',
  '  if snap is None:',
  '   if "network" in d:',
  '    del d["network"]; changed=True',
  '  elif isinstance(snap, dict):',
  '   cur=d.get("network") if isinstance(d.get("network"), dict) else {}',
  '   cur_rules=cur.get("rules") if isinstance(cur.get("rules"), list) else []',
  '   snap_rules=snap.get("rules") if isinstance(snap.get("rules"), list) else []',
  '   seen=set(); snap_kept=[]',
  '   for r in snap_rules:',
  '    if not isinstance(r, dict):',
  '     continue',
  '    snap_kept.append(r)',
  '    name=r.get("name")',
  '    if name: seen.add(name)',
  '   added=[]',
  '   for r in cur_rules:',
  '    if not isinstance(r, dict):',
  '     continue',
  '    name=r.get("name")',
  '    if name and name in seen:',
  '     continue',
  '    added.append(r)',
  '    if name: seen.add(name)',
  '   kept=added+snap_kept',
  '   merged=dict(cur)',
  '   for k,v in snap.items():',
  '    if k!="rules": merged[k]=v',
  '   merged["rules"]=kept',
  '   if d.get("network")!=merged:',
  '    d["network"]=merged; changed=True',
  ' if es and os.path.isfile(es):',
  '  with open(es) as f: ext=json.load(f)',
  '  if d.get("ludus_extensions")!=ext:',
  '   d["ludus_extensions"]=ext; changed=True',
  ' if changed:',
  '  with open(cfg,"w") as f: yaml.safe_dump(d,f,default_flow_style=False,sort_keys=False)',
  "' \"$_CF\" \"${_SD:-}\" \"${_SE:-}\" \"$_WIZ\" 2>\"$_LUX_ERR\"; then",
  '        echo "[LUX] range-config snapshot merge failed (network / ludus_extensions sidecars). First lines of stderr:" >&2',
  '        head -n 8 "$_LUX_ERR" >&2',
  '      fi',
  '      rm -f "$_LUX_ERR" 2>/dev/null',
  '    fi',
  '  fi',
  'fi',
  '',
  '# Optional: limit `ludus range deploy` (LUX GOAD / Range wizards — GOAD_LUDUS_DEPLOY_TAGS comma list).',
  '_has_rd=0',
  '_p1=""',
  'for _a in "$@"; do',
  '  if [ "$_p1" = "range" ] && [ "$_a" = "deploy" ]; then',
  '    _has_rd=1',
  '    break',
  '  fi',
  '  _p1="$_a"',
  'done',
  'if [ "$_has_rd" -eq 1 ] && [ -n "${GOAD_LUDUS_DEPLOY_TAGS:-}" ]; then',
  '  _has_t=0',
  '  for _a in "$@"; do',
  '    case "$_a" in --tags|-t) _has_t=1;; esac',
  '  done',
  '  if [ "$_has_t" -eq 0 ]; then',
  '    set -- "$@" --tags "$GOAD_LUDUS_DEPLOY_TAGS"',
  '  fi',
  'fi',
  '',
  '# Optional: limit `ludus range deploy` roles (GOAD_LUDUS_ONLY_ROLES comma list).',
  'if [ "$_has_rd" -eq 1 ] && [ -n "${GOAD_LUDUS_ONLY_ROLES:-}" ]; then',
  '  _has_or=0',
  '  for _a in "$@"; do',
  '    case "$_a" in --only-roles) _has_or=1;; esac',
  '  done',
  '  if [ "$_has_or" -eq 0 ]; then',
  '    set -- "$@" --only-roles "$GOAD_LUDUS_ONLY_ROLES"',
  '  fi',
  'fi',
  '',
  '# Optional: Ludus Ansible verbosity (GOAD_LUDUS_VERBOSE_ANSIBLE=1).',
  'if [ "$_has_rd" -eq 1 ] && [ "${GOAD_LUDUS_VERBOSE_ANSIBLE:-}" = "1" ]; then',
  '  _has_v=0',
  '  for _a in "$@"; do',
  '    case "$_a" in --verbose-ansible|-v) _has_v=1;; esac',
  '  done',
  '  if [ "$_has_v" -eq 0 ]; then',
  '    set -- "$@" --verbose-ansible',
  '  fi',
  'fi',
  '',
  '# Range scoping: inject --range unless already supplied.',
  'for _a in "$@"; do case "$_a" in --range|-r) exec "$_R" "$@";; esac; done',
  'exec "$_R" --range "$LUDUS_RANGE_ID" "$@"',
].join('\n')
export const LUDUS_WRAPPER_B64 = Buffer.from(LUDUS_WRAPPER_SH).toString("base64")

/**
 * When ~/.goad/goad.ini is missing, write the same template GOAD's Config.create_config_file()
 * would produce (goad/config.py) with [ludus] use_impersonation=no. GOAD only creates the file
 * if absent — it does not overwrite an existing path — so this pre-seed is not clobbered at startup.
 */
const GOAD_FIRST_RUN_INI_SEED_B64 = Buffer.from(
  [
    "import configparser, os, sys",
    'ini = os.path.expanduser("~/.goad/goad.ini")',
    "if os.path.isfile(ini):",
    "    sys.exit(0)",
    'cdir = os.path.expanduser("~/.goad")',
    "os.makedirs(cdir, mode=0o750, exist_ok=True)",
    "cfg = configparser.ConfigParser(allow_no_value=True)",
    "cfg.add_section('default')",
    "cfg.set('default', '; lab: GOAD / GOAD-Light / MINILAB / NHA / SCCM')",
    "cfg.set('default', 'lab', 'GOAD')",
    "cfg.set('default', '; provider : virtualbox / vmware / vmware_esxi / aws / azure / proxmox')",
    "cfg.set('default', 'provider', 'vmware')",
    "cfg.set('default', '; provisioner method : local / remote')",
    "cfg.set('default', 'provisioner', 'local')",
    "cfg.set('default', '; ip_range (3 first ip digits)')",
    "cfg.set('default', 'ip_range', '192.168.56')",
    "cfg.add_section('aws')",
    "cfg.set('aws', 'aws_region', 'eu-west-3')",
    "cfg.set('aws', 'aws_zone', 'eu-west-3c')",
    "cfg.add_section('azure')",
    "cfg.set('azure', 'az_location', 'westeurope')",
    "cfg.add_section('proxmox')",
    "cfg.set('proxmox', 'pm_api_url', 'https://192.168.1.1:8006/api2/json')",
    "cfg.set('proxmox', 'pm_user', 'infra_as_code@pve')",
    "cfg.set('proxmox', 'pm_node', 'GOAD')",
    "cfg.set('proxmox', 'pm_pool', 'GOAD')",
    "cfg.set('proxmox', 'pm_full_clone', 'false')",
    "cfg.set('proxmox', 'pm_storage', 'local')",
    "cfg.set('proxmox', 'pm_vlan', '10')",
    "cfg.set('proxmox', 'pm_network_bridge', 'vmbr3')",
    "cfg.set('proxmox', 'pm_network_model', 'e1000')",
    "cfg.add_section('proxmox_templates_id')",
    "cfg.set('proxmox_templates_id', 'WinServer2019_x64', '201900')",
    "cfg.set('proxmox_templates_id', 'WinServer2016_x64', '201600')",
    "cfg.set('proxmox_templates_id', 'WinServer2022_x64', '202201')",
    "cfg.set('proxmox_templates_id', 'WinServer2025_x64', '202501')",
    "cfg.set('proxmox_templates_id', 'WinServer2019_x64_utd', '201901')",
    "cfg.set('proxmox_templates_id', 'Windows10_22h2_x64', '102221')",
    "cfg.set('proxmox_templates_id', 'Windows11_23h2_x64', '112321')",
    "cfg.set('proxmox_templates_id', 'Windows11_24h2_x64', '112421')",
    "cfg.set('proxmox_templates_id', 'Windows11_25h2_x64', '112521')",
    "cfg.set('proxmox_templates_id', 'Ubuntu_2204_x64', '922040')",
    "cfg.set('proxmox_templates_id', 'Ubuntu_2404_x64', '924040')",
    "cfg.add_section('ludus')",
    "cfg.set('ludus', '; api key must not have % if you have a % in it, change it by a %%')",
    "cfg.set('ludus', 'ludus_api_key', 'change_me')",
    "cfg.set('ludus', 'use_impersonation', 'no')",
    "cfg.add_section('vmware_esxi')",
    "cfg.set('vmware_esxi', 'esxi_hostname', '10.10.10.10')",
    "cfg.set('vmware_esxi', 'esxi_username', 'root')",
    "cfg.set('vmware_esxi', 'esxi_password', 'password')",
    "cfg.set('vmware_esxi', 'esxi_net_nat', 'VM Network')",
    "cfg.set('vmware_esxi', 'esxi_net_domain', 'GOAD-LAN')",
    "cfg.set('vmware_esxi', 'esxi_datastore', 'datastore1')",
    "with open(ini, 'w') as f:",
    "    cfg.write(f)",
  ].join("\n")
).toString("base64")

export const goadIniSeedCmd = `echo '${GOAD_FIRST_RUN_INI_SEED_B64}' | base64 -d | python3`

/** Patch ~/.goad/goad.ini — when file already exists (or after goad.sh) set use_impersonation=no. */
export const GOAD_INI_DISABLE_IMPERSONATION_B64 = Buffer.from(
  [
    "import configparser, os",
    'p = os.path.expanduser("~/.goad/goad.ini")',
    "if os.path.isfile(p):",
    "    cfg = configparser.ConfigParser()",
    "    cfg.read(p)",
    '    if not cfg.has_section("ludus"):',
    '        cfg.add_section("ludus")',
    '    cfg.set("ludus", "use_impersonation", "no")',
    '    with open(p, "w") as f:',
    "        cfg.write(f)",
  ].join("\n")
).toString("base64")

// Python script that reads the entire workspace in one SSH call.
// Encoded as base64 and piped through the existing SSH connection to avoid
// shell-quoting issues.  Returns a JSON array of instance objects, each with
// a synthetic "__owner__" field containing the Linux username from stat(2).
export const LIST_INSTANCES_PY = `
import os, json, pwd, sys, stat as statmod

if len(sys.argv) < 2:
    sys.exit(1)
goad_path = sys.argv[1]
workspace  = os.path.join(goad_path, 'workspace')

results = []
try:
    entries = sorted(os.listdir(workspace)) if os.path.isdir(workspace) else []
except Exception:
    entries = []

for d in entries:
    dp = os.path.join(workspace, d)
    if not os.path.isdir(dp):
        continue
    fp = os.path.join(dp, 'instance.json')
    if not os.path.isfile(fp):
        continue

    # Get Linux file owner of the instance directory
    owner = ''
    try:
        st = os.stat(dp)
        owner = pwd.getpwuid(st.st_uid).pw_name
    except Exception:
        try:
            owner = str(st.st_uid)
        except Exception:
            pass

    # Read dedicated Ludus rangeID from our tracking file (.goad_range_id)
    goad_range_id = ''
    range_id_path = os.path.join(dp, '.goad_range_id')
    if os.path.isfile(range_id_path):
        try:
            with open(range_id_path) as rf:
                goad_range_id = rf.read().strip()
        except Exception:
            pass

    try:
        with open(fp) as f:
            data = json.load(f)
        data['__owner__']         = owner
        data['__dir__']           = d
        data['__goad_range_id__'] = goad_range_id
        results.append(data)
    except Exception:
        pass

print(json.dumps(results))
`

// Python script that discovers labs and extensions from the GOAD directory.
// Passed to the server via base64 to avoid any shell-quoting issues.
export const DISCOVER_PY = `
import json, os, sys, re

def clean_description(text):
    """Return first substantive plain-text line from README content."""
    skip = re.compile(r'^(<|!\\[|\\[|#|\\|)', re.I)
    for line in text.splitlines():
        line = line.strip().lstrip('- ').strip()
        if len(line) < 10:
            continue
        if skip.match(line):
            continue
        # Strip markdown bold/italic
        line = re.sub(r'[*_]+', '', line).strip()
        if len(line) >= 10:
            return line
    return ""

def read_readme_description(lab_dir):
    for fname in ("README.md", "readme.md"):
        readme = os.path.join(lab_dir, fname)
        if os.path.isfile(readme):
            try:
                with open(readme) as f:
                    return clean_description(f.read())
            except Exception:
                pass
    return ""

def extract_templates_from_yaml_file(path):
    """Scan any YAML file for template/packer_template field values.
    Uses a line-regex approach — no PyYAML dependency required.
    Handles any indentation depth and both 'template:' and 'packer_template:' keys."""
    templates = set()
    if not os.path.isfile(path):
        return templates
    try:
        with open(path) as f:
            for line in f:
                # Match:  template: some-value  OR  packer_template: some-value
                # at any indentation level.  Template names in GOAD Ludus configs
                # are always bare identifiers (win2019-server-x64, etc.) so we
                # match word chars, dots, slashes, and dashes — no quote handling
                # needed, which also avoids JS-template-literal escape issues.
                m = re.match(r'^\\s+(?:packer_)?template:\\s+([\\w][\\w./-]*)', line)
                if m:
                    templates.add(m.group(1).strip())
    except Exception:
        pass
    return templates

def extract_templates_from_json(path):
    """Scan data/config.json host entries for template / packer_template fields."""
    templates = set()
    if not os.path.isfile(path):
        return templates
    try:
        with open(path) as f:
            data = json.load(f)
        hosts = data.get("lab", {}).get("hosts", {})
        for h in hosts.values():
            for key in ("template", "packer_template", "ludus_template"):
                val = h.get(key, "")
                if val and isinstance(val, str):
                    templates.add(val.strip())
    except Exception:
        pass
    return templates

def extract_roles_from_yaml_file(path):
    """Scan Ludus provider YAML for role references (roles: list entries).
    Prefers PyYAML when available (handles inline lists and dict role refs);
    falls back to a line-regex scan so no PyYAML dependency is required."""
    roles = set()
    if not os.path.isfile(path):
        return roles
    # Fast path: proper YAML parse when PyYAML is present on the host.
    try:
        import yaml as _yaml
        def _add_ref(item):
            if isinstance(item, str):
                if item.strip():
                    roles.add(item.strip())
            elif isinstance(item, dict):
                ref = item.get("role") or item.get("name") or item.get("src")
                if isinstance(ref, str) and ref.strip():
                    roles.add(ref.strip())
        def _walk(node):
            if isinstance(node, dict):
                for k, v in node.items():
                    if k == "roles" and isinstance(v, list):
                        for item in v:
                            _add_ref(item)
                    else:
                        _walk(v)
            elif isinstance(node, list):
                for item in node:
                    _walk(item)
        with open(path) as f:
            for doc in _yaml.safe_load_all(f):
                _walk(doc)
        if roles:
            return roles
    except Exception:
        pass
    # Fallback: regex line scan (no PyYAML dependency required).
    try:
        in_roles = False
        with open(path) as f:
            for line in f:
                # Inline list form:  roles: [a, b, c]
                m_inline = re.match(r'^\\s*roles:\\s*\\[(.+)\\]\\s*$', line)
                if m_inline:
                    for part in m_inline.group(1).split(','):
                        val = part.strip().strip('"').strip("'")
                        if val:
                            roles.add(val)
                    in_roles = False
                    continue
                if re.match(r'^\\s*roles:\\s*$', line):
                    in_roles = True
                    continue
                if in_roles:
                    # Dict entry:  - role: x  /  - name: x  /  - src: x
                    m_dict = re.match(r'^\\s+-\\s+(?:role|name|src):\\s*(\\S+)', line)
                    if m_dict:
                        val = m_dict.group(1).strip().strip('"').strip("'")
                        if val:
                            roles.add(val)
                        continue
                    # Plain scalar entry:  - rolename
                    m = re.match(r'^\\s+-\\s+(\\S+)', line)
                    if m:
                        val = m.group(1).strip().strip('"').strip("'")
                        if val and not val.endswith(':'):
                            roles.add(val)
                        continue
                    if re.match(r'^\\s+\\w', line) and not re.match(r'^\\s+-\\s', line):
                        in_roles = False
    except Exception:
        pass
    return roles

def get_required_roles(base_dir):
    """Collect Ansible role refs from providers/ludus/*.yml."""
    roles = set()
    ludus_dir = os.path.join(base_dir, "providers", "ludus")
    if os.path.isdir(ludus_dir):
        for fname in os.listdir(ludus_dir):
            if fname.endswith((".yml", ".yaml")):
                roles |= extract_roles_from_yaml_file(
                    os.path.join(ludus_dir, fname)
                )
    return sorted(roles)

def get_required_templates(base_dir):
    """Collect required Ludus packer template names for a lab or extension.

    Priority order:
      1. Any *.yml / *.yaml under providers/ludus/   (direct Ludus config)
      2. data/config.json host entries                (fallback for labs without a
                                                       dedicated Ludus provider dir)
    """
    templates = set()

    # 1. Scan every YAML file under providers/ludus/
    ludus_dir = os.path.join(base_dir, "providers", "ludus")
    if os.path.isdir(ludus_dir):
        for fname in os.listdir(ludus_dir):
            if fname.endswith((".yml", ".yaml")):
                templates |= extract_templates_from_yaml_file(
                    os.path.join(ludus_dir, fname)
                )

    # 2. Fall back to data/config.json when no Ludus provider dir exists
    if not templates:
        templates |= extract_templates_from_json(
            os.path.join(base_dir, "data", "config.json")
        )

    return sorted(templates)

def load_playbooks_yml(goad_path):
    """Parse playbooks.yml → {lab_name: [playbook.yml, ...]} (comments stripped)."""
    path = os.path.join(goad_path, "playbooks.yml")
    out = {}
    if not os.path.isfile(path):
        return out
    try:
        import yaml as _yaml
        with open(path) as f:
            data = _yaml.safe_load(f) or {}
        if isinstance(data, dict):
            for lab, items in data.items():
                if not isinstance(lab, str) or not isinstance(items, list):
                    continue
                books = []
                for item in items:
                    if isinstance(item, str) and item.strip():
                        books.append(item.strip())
                out[lab] = books
            return out
    except Exception:
        pass
    # Fallback: line scan (no PyYAML) — skip # comments; lab keys end with ':'
    try:
        current = None
        with open(path) as f:
            for raw in f:
                line = raw.split("#", 1)[0].rstrip()
                if not line.strip():
                    continue
                m_lab = re.match(r'^([A-Za-z0-9_.-]+):\\s*$', line)
                if m_lab:
                    current = m_lab.group(1)
                    out.setdefault(current, [])
                    continue
                if current is None:
                    continue
                m_item = re.match(r'^\\s+-\\s+(\\S+)', line)
                if m_item:
                    out[current].append(m_item.group(1).strip().strip('"').strip("'"))
    except Exception:
        pass
    return out

def discover(goad_path):
    result = {"labs": [], "extensions": []}
    playbooks_by_lab = load_playbooks_yml(goad_path)

    ad_path = os.path.join(goad_path, "ad")
    if os.path.isdir(ad_path):
        for lab_name in sorted(os.listdir(ad_path)):
            if lab_name in ("TEMPLATE",):
                continue
            lab_dir = os.path.join(ad_path, lab_name)
            if not os.path.isdir(lab_dir):
                continue
            config_file = os.path.join(lab_dir, "data", "config.json")
            vm_count = 0
            domain_count = 0
            if os.path.isfile(config_file):
                try:
                    with open(config_file) as f:
                        config = json.load(f)
                    hosts = config.get("lab", {}).get("hosts", {})
                    vm_count = len(hosts)
                    domains = set()
                    for h in hosts.values():
                        if h.get("domain"):
                            domains.add(h["domain"])
                    domain_count = len(domains)
                except Exception:
                    pass
            description = read_readme_description(lab_dir)
            required_templates = get_required_templates(lab_dir)
            ludus_dir = os.path.join(lab_dir, "providers", "ludus")
            ludus_supported = os.path.isdir(ludus_dir)
            result["labs"].append({
                "name": lab_name,
                "description": description,
                "vmCount": vm_count,
                "domains": domain_count,
                "requiredTemplates": required_templates,
                "ludusSupported": ludus_supported,
                "playbooks": playbooks_by_lab.get(lab_name) or playbooks_by_lab.get("default") or [],
            })

    ext_path = os.path.join(goad_path, "extensions")
    if os.path.isdir(ext_path):
        for ext_name in sorted(os.listdir(ext_path)):
            ext_dir = os.path.join(ext_path, ext_name)
            if not os.path.isdir(ext_dir):
                continue
            cfg_file = None
            for fname in ("extension.json", "config.json"):
                candidate = os.path.join(ext_dir, fname)
                if os.path.isfile(candidate):
                    cfg_file = candidate
                    break
            if cfg_file:
                try:
                    with open(cfg_file) as f:
                        cfg = json.load(f)
                    required_templates = get_required_templates(ext_dir)
                    required_roles = get_required_roles(ext_dir)
                    machines = cfg.get("machines") or []
                    if not machines and isinstance(cfg.get("lab"), dict):
                        hosts = cfg["lab"].get("hosts") or {}
                        if isinstance(hosts, dict):
                            machines = list(hosts.keys())
                    result["extensions"].append({
                        "name": ext_name,
                        "description": cfg.get("description", ""),
                        "machines": machines,
                        "compatibility": cfg.get("compatibility", ["*"]),
                        "impact": cfg.get("impact", ""),
                        "requiredTemplates": required_templates,
                        "requiredRoles": required_roles,
                    })
                except Exception:
                    pass

    result["capabilities"] = {
        "provisionOnlyExtensions": probe_provision_only_extensions(goad_path),
    }

    print(json.dumps(result))

def probe_provision_only_extensions(goad_path):
    """True when GOAD install_extension skips ludus deploy for machines=[] extensions."""
    goad_py = os.path.join(goad_path, "goad.py")
    ext_py = os.path.join(goad_path, "goad", "extension.py")
    if not os.path.isfile(goad_py) or not os.path.isfile(ext_py):
        return False
    try:
        with open(goad_py, encoding="utf-8", errors="ignore") as f:
            goad_src = f.read()
        with open(ext_py, encoding="utf-8", errors="ignore") as f:
            ext_src = f.read()
    except Exception:
        return False
    install_skip = (
        "extension.machines" in goad_src
        and (
            "adds no provider VMs" in goad_src
            or "skipping install()" in goad_src.lower()
        )
    )
    machines_field = "self.machines" in ext_src and "machines" in ext_src
    return install_skip and machines_field

discover(sys.argv[1])
`

// Python script: list *inventory* files in workspace/<instance_id>/ and return name, path, content as JSON.
export const LIST_INVENTORIES_PY = `
import os, json, sys

goad_path = sys.argv[1]
instance_id = sys.argv[2]
workspace_dir = os.path.join(goad_path, "workspace", instance_id)

results = []
if not os.path.isdir(workspace_dir):
    print(json.dumps(results))
    sys.exit(0)

for f in sorted(os.listdir(workspace_dir)):
    if "inventory" not in f.lower():
        continue
    fp = os.path.join(workspace_dir, f)
    if not os.path.isfile(fp):
        continue
    try:
        with open(fp, "r", encoding="utf-8", errors="replace") as fh:
            content = fh.read()
        results.append({"name": f, "path": fp, "content": content})
    except Exception:
        results.append({"name": f, "path": fp, "content": "(read error)"})

print(json.dumps(results))
`

/** Lab/extension config.json readers shared by both domain scripts. */
const DOMAIN_CONFIG_HELPERS_PY = `def section_hosts(blob):
    if not isinstance(blob, dict):
        return []
    hosts = blob.get("hosts")
    if not isinstance(hosts, dict):
        return []
    rows = []
    for key, host in hosts.items():
        if not isinstance(host, dict):
            continue
        rows.append({
            "key": str(key),
            "hostname": str(host.get("hostname") or ""),
            "type": str(host.get("type") or ""),
            "domain": str(host.get("domain") or ""),
        })
    return rows

def hosts_from(cfg):
    if not isinstance(cfg, dict):
        return []
    return section_hosts(cfg.get("lab")) + section_hosts(cfg.get("lab_extension"))

def section_domains(blob):
    if not isinstance(blob, dict):
        return []
    domains = blob.get("domains")
    if not isinstance(domains, dict):
        return []
    rows = []
    for fqdn, info in domains.items():
        if not isinstance(info, dict):
            info = {}
        rows.append({
            "fqdn": str(fqdn),
            "dc": str(info.get("dc") or ""),
            "trust": str(info.get("trust") or ""),
        })
    return rows

def domains_from(cfg):
    if not isinstance(cfg, dict):
        return []
    return section_domains(cfg.get("lab")) + section_domains(cfg.get("lab_extension"))

def load(path):
    try:
        with open(path, encoding="utf-8") as fh:
            return json.load(fh)
    except Exception:
        return None
`

export const READ_DOMAIN_SOURCES_PY = `
import os, json, re, sys

goad_path = sys.argv[1]
lab = sys.argv[2]
extensions = [name for name in sys.argv[3].split(",") if name] if len(sys.argv) > 3 else []

${DOMAIN_CONFIG_HELPERS_PY}
def unquote(value):
    value = value.strip()
    if len(value) >= 2 and value[0] == value[-1] and value[0] in ("'", '"'):
        return value[1:-1]
    return value

def play_joins(path):
    try:
        with open(path, encoding="utf-8") as fh:
            text = fh.read()
    except Exception:
        return []
    joins = []
    play_hosts = ""
    play_domain = ""
    play_role = ""
    def flush():
        nonlocal play_hosts, play_domain, play_role
        if play_role and play_hosts:
            joins.append({"hosts": play_hosts, "memberDomain": play_domain, "role": play_role})
        play_domain = ""
        play_role = ""
    for raw in text.splitlines():
        line = raw.split("#", 1)[0].strip()
        if not line:
            continue
        if line.startswith("- name:") or line.startswith("- hosts:"):
            flush()
            play_hosts = ""
            if line.startswith("- hosts:"):
                play_hosts = unquote(line.split(":", 1)[1])
            continue
        if line.startswith("hosts:"):
            play_hosts = unquote(line.split(":", 1)[1])
            continue
        role = re.search(r"role:\\s*['\\"]?(commonwkstn|member_server)", line, re.I)
        if role:
            play_role = role.group(1).lower()
            continue
        if line.startswith("member_domain:"):
            play_domain = unquote(line.split(":", 1)[1])
    flush()
    return joins

def ludus_vms(path, extension):
    try:
        with open(path, encoding="utf-8") as fh:
            text = fh.read()
    except Exception:
        return []
    vms = []
    current = None
    item_indent = None
    def assign(item, key, value):
        value = unquote(value)
        if key in ("vm_name", "hostname", "template"):
            item[key] = value
        elif key in ("vlan", "ip_last_octet", "ram_gb", "cpus"):
            try:
                item[key] = int(float(value))
            except Exception:
                pass
    for raw in text.splitlines():
        line = raw.split("#", 1)[0].rstrip()
        if not line.strip():
            continue
        stripped = line.lstrip()
        indent = len(line) - len(stripped)
        # Extension configs indent the list under two spaces. Nested keys such
        # as windows.sysprep stay on the same item and are ignored below.
        if stripped.startswith("-") and (item_indent is None or indent <= item_indent):
            if current:
                vms.append(current)
            current = {}
            item_indent = indent
            inline = re.match(r"^-\\s*(\\w+)\\s*:\\s*(.*)$", stripped)
            if inline:
                assign(current, inline.group(1), inline.group(2) or "")
            continue
        if current is None or item_indent is None or indent <= item_indent:
            continue
        field = re.match(r"^(\\w+)\\s*:\\s*(.*)$", stripped)
        if field:
            assign(current, field.group(1), field.group(2))
    if current:
        vms.append(current)
    out = []
    for vm in vms:
        if not vm.get("vm_name") and not vm.get("hostname"):
            continue
        out.append({
            "extension": extension,
            "vmName": vm.get("vm_name") or "",
            "hostname": vm.get("hostname") or "",
            "template": vm.get("template") or "",
            "vlan": vm.get("vlan") or 0,
            "ipLastOctet": vm.get("ip_last_octet") or 0,
            "ramGb": vm.get("ram_gb") or 0,
            "cpus": vm.get("cpus") or 0,
        })
    return out

def blank_play(extension):
    return {
        "extension": extension,
        "hosts": [],
        "roles": [],
        "memberDomain": "",
        "domain": "",
        "parentDomain": "",
        "domainName": "",
    }

def add_host_token(play, value):
    value = unquote(value.strip().strip(","))
    if not value or value.startswith("{%") or value.startswith("{{"):
        return
    if value.startswith("[") and value.endswith("]"):
        value = value[1:-1]
    for part in re.split(r"[\\s,]+", value):
        part = unquote(part.strip())
        if part and part not in play["hosts"]:
            play["hosts"].append(part)

def playbook_records(path, extension):
    try:
        with open(path, encoding="utf-8") as fh:
            text = fh.read()
    except Exception:
        return []
    records = []
    cur = None
    mode = ""
    mode_indent = -1
    def flush():
        nonlocal cur, mode
        if cur and cur["hosts"] and cur["roles"]:
            records.append(cur)
        cur = None
        mode = ""
    for raw in text.splitlines():
        line = raw.split("#", 1)[0].rstrip()
        if not line.strip():
            continue
        stripped = line.lstrip()
        indent = len(line) - len(stripped)
        if stripped.startswith("- import_playbook") or stripped.startswith("import_playbook"):
            flush()
            continue
        if indent == 0 and (stripped.startswith("- name:") or stripped.startswith("- hosts:")):
            flush()
            cur = blank_play(extension)
            if stripped.startswith("- hosts:"):
                add_host_token(cur, stripped.split(":", 1)[1])
            continue
        if cur is None:
            continue
        if mode == "hosts" and indent <= mode_indent and not stripped.startswith("-"):
            mode = ""
        if stripped.startswith("hosts:"):
            mode = "hosts"
            mode_indent = indent
            rest = stripped.split(":", 1)[1].strip()
            if rest:
                add_host_token(cur, rest)
                mode = ""
            continue
        if mode == "hosts" and stripped.startswith("-"):
            add_host_token(cur, stripped[1:])
            continue
        role = re.search(r"role:\\s*['\\"]?([A-Za-z0-9_./-]+)", stripped, re.I)
        if role:
            name = role.group(1).lower()
            if name not in cur["roles"]:
                cur["roles"].append(name)
            continue
        for key, field in (
            ("member_domain", "memberDomain"),
            ("parent_domain", "parentDomain"),
            ("domain_name", "domainName"),
            ("domain", "domain"),
        ):
            if re.match(r"^%s\\s*:" % key, stripped):
                cur[field] = unquote(stripped.split(":", 1)[1])
                break
    flush()
    return records

def inventory_records(path, extension):
    try:
        with open(path, encoding="utf-8") as fh:
            text = fh.read()
    except Exception:
        return [], []
    groups = {}
    children = {}
    octets = {}
    current = None
    child_mode = False
    for raw in text.splitlines():
        line = raw.split(";", 1)[0].strip()
        if not line or line.startswith("#") or line.startswith("{%") or line.startswith("{{"):
            continue
        header = re.match(r"^\\[([^\\]:]+)(?::([^\\]]+))?\\]$", line)
        if header:
            current = header.group(1).strip().lower()
            kind = (header.group(2) or "").strip().lower()
            child_mode = kind == "children"
            groups.setdefault(current, [])
            children.setdefault(current, [])
            continue
        if current is None or line.startswith("{"):
            continue
        token = unquote(line.split()[0]).strip().lower()
        if not token or token.startswith("{%"):
            continue
        if child_mode:
            if token not in children[current]:
                children[current].append(token)
            continue
        if token not in groups[current]:
            groups[current].append(token)
        found = re.search(r"ansible_host=\\{\\{[^}]+\\}\\}\\.(\\d+)", line)
        if not found:
            found = re.search(r"ansible_host=(?:\\d+\\.){3}(\\d+)", line)
        if found and token not in octets:
            octets[token] = int(found.group(1))
    group_rows = []
    for name, members in groups.items():
        group_rows.append({
            "extension": extension,
            "name": name,
            "hosts": members,
            "children": children.get(name) or [],
        })
    host_rows = []
    for host, octet in octets.items():
        owned = [gname for gname, members in groups.items() if host in members]
        host_rows.append({"extension": extension, "host": host, "octet": octet, "groups": owned})
    return group_rows, host_rows

hosts = []
domains = []
seen_hosts = set()
seen_domains = set()

def absorb(cfg):
    if not isinstance(cfg, dict):
        return
    for row in hosts_from(cfg):
        key = row["key"].lower()
        if not key or key in seen_hosts:
            continue
        seen_hosts.add(key)
        hosts.append(row)
    for row in domains_from(cfg):
        key = row["fqdn"].lower()
        if not key or key in seen_domains:
            continue
        seen_domains.add(key)
        domains.append(row)

joins = []
vms = []
plays = []
groups = []
addresses = []
absorb(load(os.path.join(goad_path, "ad", lab, "data", "config.json")))
joins.extend(play_joins(os.path.join(goad_path, "ansible", "ad-members.yml")))
for rel in ("ansible/ad-members.yml", "ansible/ad-parent_domain.yml", "ansible/ad-child_domain.yml"):
    plays.extend(playbook_records(os.path.join(goad_path, rel), ""))
inv_groups, inv_hosts = inventory_records(os.path.join(goad_path, "ad", lab, "providers", "ludus", "inventory"), "")
if not inv_hosts:
    inv_groups, inv_hosts = inventory_records(os.path.join(goad_path, "ad", lab, "data", "inventory"), "")
groups.extend(inv_groups)
addresses.extend(inv_hosts)
ext_root = os.path.join(goad_path, "extensions")
ext_names = []
if os.path.isdir(ext_root):
    for name in sorted(os.listdir(ext_root)):
        if name in ("TEMPLATE",) or name.startswith("."):
            continue
        if os.path.isdir(os.path.join(ext_root, name)):
            ext_names.append(name)
for name in ext_names:
    ext_dir = os.path.join(ext_root, name)
    for rel in ("config.json", "extension.json", os.path.join("data", "config.json")):
        absorb(load(os.path.join(ext_dir, rel)))
    joins.extend(play_joins(os.path.join(ext_dir, "ansible", "install.yml")))
    plays.extend(playbook_records(os.path.join(ext_dir, "ansible", "install.yml"), name))
    inv_groups, inv_hosts = inventory_records(os.path.join(ext_dir, "inventory"), name)
    groups.extend(inv_groups)
    addresses.extend(inv_hosts)
    # Every extension, not only the ones this instance lists. A deployed VM can
    # still use an older name, such as WS01 for the workstation now called w11-23h2.
    for rel in ("providers/ludus/config.yml", "providers/ludus/config.yaml"):
        found = ludus_vms(os.path.join(ext_dir, rel), name)
        if found:
            vms.extend(found)
            break

print(json.dumps({"hosts": hosts, "domains": domains, "joins": joins, "vms": vms, "plays": plays, "inventory": addresses, "groups": groups}))
`

export const READ_DOMAIN_CATALOG_PY = `
import os, json, sys

goad_path = sys.argv[1]

${DOMAIN_CONFIG_HELPERS_PY}
def collect(root, names):
    found = []
    if not os.path.isdir(root):
        return found
    for name in names:
        if name in ("TEMPLATE",):
            continue
        directory = os.path.join(root, name)
        if not os.path.isdir(directory):
            continue
        hosts = []
        domains = []
        seen_hosts = set()
        seen_domains = set()
        paths = [
            os.path.join(directory, "data", "config.json"),
            os.path.join(directory, "config.json"),
            os.path.join(directory, "extension.json"),
        ]
        for path in paths:
            cfg = load(path)
            if not isinstance(cfg, dict):
                continue
            for row in hosts_from(cfg):
                key = row["key"].lower()
                if not key or key in seen_hosts:
                    continue
                seen_hosts.add(key)
                hosts.append(row)
            for row in domains_from(cfg):
                key = row["fqdn"].lower()
                if not key or key in seen_domains:
                    continue
                seen_domains.add(key)
                domains.append(row)
        if hosts or domains:
            found.append({"name": name, "hosts": hosts, "domains": domains})
    return found

ad_path = os.path.join(goad_path, "ad")
ext_path = os.path.join(goad_path, "extensions")
labs = collect(ad_path, sorted(os.listdir(ad_path)) if os.path.isdir(ad_path) else [])
extensions = collect(ext_path, sorted(os.listdir(ext_path)) if os.path.isdir(ext_path) else [])
print(json.dumps({"labs": labs, "extensions": extensions}))
`
