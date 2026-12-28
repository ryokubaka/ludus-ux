# One embedded Python program for the Hot Clone operations. It never runs a
# shell and never reads a path the caller chose outside the checks above.
hc_py() {
  local src
  IFS= read -r -d '' src <<'LUX_HC_PY' || true
import fcntl, glob, json, os, re, subprocess, sys, time, urllib.parse

NAME_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$")
SOURCE_RANGE_RE = re.compile(r"^HC[0-9A-Z]{6}$")
ROUTER_RE = re.compile(r"-router-", re.IGNORECASE)
BRIDGE_RE = re.compile(r"^(vmbr[0-9]{4,5}|r[1-9][0-9]{0,3})$")
MAC_RE = re.compile(r"^BC:24:11(:[0-9A-F]{2}){3}$")
MODELS = ("virtio", "e1000", "e1000e", "rtl8139", "vmxnet3")
FILE_STORAGE_TYPES = ("dir", "cifs", "nfs")
BLOCK_STORAGE_TYPES = ("lvm", "lvmthin", "zfspool", "rbd", "iscsi", "iscsidirect")
NIC_EXTRA = ("firewall", "mtu", "queues", "link_down", "rate", "trunks")
DISK_KEY = re.compile(r"^((ide|sata|scsi|virtio)[0-9]+|efidisk0|tpmstate0)$")
UNUSED_KEY = re.compile(r"^unused[0-9]+$")
SNAP_TYPES = ("dir", "cifs", "nfs", "lvmthin", "zfspool", "rbd", "btrfs")


def fail(msg, code=2):
    sys.stderr.write("lux-host: %s\n" % msg)
    sys.exit(code)


def run(argv, timeout=60, data=None):
    try:
        proc = subprocess.run(argv, input=data, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=timeout)
    except (OSError, subprocess.TimeoutExpired) as exc:
        return 127, "", str(exc)
    return proc.returncode, proc.stdout.decode("utf-8", "replace"), proc.stderr.decode("utf-8", "replace")


def pvesh_json(path, *extra, timeout=60):
    rc, out, _ = run(["pvesh", "get", path] + list(extra) + ["--output-format", "json"], timeout)
    if rc != 0:
        return None
    try:
        return json.loads(out)
    except ValueError:
        return None


def node_name():
    _, out, _ = run(["hostname", "-s"], 10)
    return out.strip()


def as_int(value, default=None):
    try:
        return int(str(value).strip())
    except (TypeError, ValueError):
        return default


def pool_vmids(pool):
    data = pvesh_json("/pools/" + pool)
    if isinstance(data, list):
        data = data[0] if data and isinstance(data[0], dict) else None
    if not isinstance(data, dict):
        return None
    out = []
    for member in data.get("members") or []:
        if not isinstance(member, dict) or member.get("type") != "qemu":
            continue
        vmid = member.get("vmid")
        if vmid is None:
            ident = str(member.get("id") or "")
            vmid = ident[5:] if ident.startswith("qemu/") else None
        vmid = as_int(vmid)
        if vmid and vmid > 0:
            out.append(vmid)
    return sorted(set(out))


def vm_resources():
    data = pvesh_json("/cluster/resources", "--type", "vm")
    if not isinstance(data, list):
        return None
    out = {}
    for row in data:
        if isinstance(row, dict) and row.get("type") == "qemu":
            vmid = as_int(row.get("vmid"))
            if vmid:
                out[vmid] = row
    return out


def storage_rows():
    data = pvesh_json("/storage")
    return [row for row in data if isinstance(row, dict)] if isinstance(data, list) else []


def content_has_images(row):
    # Match pve-hotclone: split on commas and do not trim. A spaced token misses.
    return "images" in str(row.get("content") or "").split(",")


def storage_supported(row):
    """True when pve-hotclone 0.2.0 can live-clone disks on this storage."""
    typ = str(row.get("type") or "")
    if not content_has_images(row):
        return False
    if typ == "dir":
        return bool(row.get("path"))
    if typ in ("cifs", "nfs"):
        return True
    if typ == "lvm":
        return bool(row.get("vgname"))
    if typ == "lvmthin":
        return bool(row.get("vgname")) and bool(row.get("thinpool"))
    return False


def file_storage_root(row):
    """Directory that holds images/<vmid> for a file storage, or None."""
    typ = str(row.get("type") or "")
    name = str(row.get("storage") or "")
    if not name:
        return None
    if typ == "dir":
        path = row.get("path")
        return (str(path).rstrip("/") or "/") if path else None
    if typ in ("cifs", "nfs"):
        path = row.get("path") or ("/mnt/pve/" + name)
        return str(path).rstrip("/") or "/"
    return None


def images_subdir(row):
    """Proxmox content-dirs override for 'images', defaulting to 'images'."""
    raw = row.get("content-dirs")
    val = None
    if isinstance(raw, dict):
        val = raw.get("images")
    elif isinstance(raw, str):
        for item in raw.split(","):
            k, sep, v = item.partition("=")
            if sep and k.strip() == "images":
                val = v.strip()
                break
    if not val:
        return "images"
    clean = str(val).strip().strip("/")
    if not clean or "\\" in clean or any(p in ("", ".", "..") for p in clean.split("/")):
        return "images"
    return clean


def file_storages(rows=None):
    """name → image directory (<root>/<content-dirs.images or images>) for dir, cifs, and nfs."""
    out = {}
    for row in storage_rows() if rows is None else rows:
        root = file_storage_root(row)
        name = str(row.get("storage") or "")
        if name and root:
            out[name] = os.path.join(root, images_subdir(row))
    return out


def dir_storages():
    return file_storages()


def conf_files(kind="qemu-server"):
    out = {}
    for path in glob.glob("/etc/pve/nodes/*/%s/*.conf" % kind):
        base = os.path.basename(path)[:-5]
        if base.isdigit():
            out[int(base)] = path
    return out


def conf_sections(path):
    try:
        text = open(path, encoding="utf-8", errors="replace").read()
    except OSError:
        return [{}]
    sections = [{}]
    for line in text.splitlines():
        if line.startswith("["):
            sections.append({})
            continue
        if line.startswith("#") or ":" not in line:
            continue
        key, value = line.split(":", 1)
        sections[-1][key.strip()] = value.strip()
    return sections


def mem_available_mb():
    try:
        for line in open("/proc/meminfo"):
            if line.startswith("MemAvailable:"):
                return int(line.split()[1]) // 1024
    except (OSError, ValueError, IndexError):
        pass
    return 0


# Proxmox directory storage names a linked clone
# `<basevmid>/base-<basevmid>-disk-N.qcow2/<vmid>/vm-<vmid>-disk-N.qcow2`
# and stores the file at `images/<vmid>/vm-<vmid>-disk-N.qcow2`.
LINKED_CLONE_VOL = re.compile(
    r"^(?P<base>\d+)/base-(?P=base)-disk-\d+\.[A-Za-z0-9]+/(?P<owner>\d+)/vm-(?P=owner)-disk-\d+\.qcow2$"
)


def qcow_chain_path(store_root, rel, subdir="images"):
    """Path to pass to qemu-img for a directory-storage qcow2 volume.

    A linked-clone volume is read at its real image file when that file exists.
    Otherwise the literal `<subdir>/<volname>` path is returned so a missing or
    unreadable chain still fails closed.
    """
    if not rel or rel.startswith("/") or "\\" in rel:
        return None
    parts = rel.split("/")
    if any(part in ("", ".", "..") for part in parts):
        return None
    base = os.path.join(store_root, subdir) if subdir else store_root
    match = LINKED_CLONE_VOL.match(rel)
    if match:
        linked = os.path.join(base, match.group("owner"), os.path.basename(rel))
        if os.path.isfile(linked) and not os.path.islink(linked):
            return linked
    return os.path.join(base, rel)


def backing_chain(path):
    """Every file in the qcow2 chain, top first. None when qemu-img cannot read it."""
    rc, out, _ = run(["qemu-img", "info", "-U", "--backing-chain", "--output=json", path], 60)
    if rc != 0:
        return None
    try:
        data = json.loads(out)
    except ValueError:
        return None
    if isinstance(data, dict):
        data = [data]
    if not isinstance(data, list):
        return None
    return [row for row in data if isinstance(row, dict)]


def size_to_bytes(text):
    m = re.match(r"^([0-9]+(?:\.[0-9]+)?)([KMGT]?)$", str(text or "").strip())
    if not m:
        return None
    mult = {"": 1, "K": 1 << 10, "M": 1 << 20, "G": 1 << 30, "T": 1 << 40}[m.group(2)]
    return int(float(m.group(1)) * mult)


def parse_nic(index, value):
    nic = {"index": index, "model": "", "bridge": "", "tag": None, "mac": None, "extraOptions": []}
    for i, part in enumerate(value.split(",")):
        key, _, val = part.partition("=")
        key = key.strip()
        if key == "model":
            nic["model"] = val
        elif key == "macaddr":
            nic["mac"] = val or None
        elif key == "bridge":
            nic["bridge"] = val
        elif key == "tag":
            nic["tag"] = as_int(val)
        elif key in NIC_EXTRA:
            nic["extraOptions"].append(key)
        elif i == 0:
            nic["model"] = key
            nic["mac"] = val or None
    return nic


def parse_disk(key, value, dirs, storage_types=None):
    parts = value.split(",")
    volume = parts[0].strip()
    opts = {}
    for part in parts[1:]:
        k, _, v = part.partition("=")
        opts[k.strip()] = v.strip()
    cdrom = opts.get("media") == "cdrom"
    disk = {"key": key, "volume": None, "storage": None, "format": "unknown", "cdrom": cdrom,
            "sizeBytes": size_to_bytes(opts.get("size")), "backingDepth": 0}
    if not volume or volume == "none":
        return disk
    disk["volume"] = volume
    rel = None
    if ":" in volume:
        disk["storage"], rel = volume.split(":", 1)
    fmt = opts.get("format") or ""
    if not fmt:
        for ext, name in ((".qcow2", "qcow2"), (".raw", "raw"), (".iso", "iso")):
            if volume.endswith(ext):
                fmt = name
    if (
        not fmt
        and not cdrom
        and storage_types
        and disk["storage"]
        and storage_types.get(disk["storage"]) in BLOCK_STORAGE_TYPES
    ):
        fmt = "raw"
    disk["format"] = fmt if fmt in ("qcow2", "raw", "iso") else "unknown"
    if disk["format"] == "qcow2" and rel and disk["storage"] in dirs:
        image = qcow_chain_path(dirs[disk["storage"]], rel, "")
        chain = backing_chain(image) if image else None
        if chain:
            disk["backingDepth"] = len(chain) - 1
            size = as_int(chain[0].get("virtual-size"))
            if size is not None:
                disk["sizeBytes"] = size
    return disk


def agent_enabled(value):
    text = str(value or "").strip()
    if not text:
        return False
    first = text.split(",")[0]
    if "=" not in first:
        return first == "1"
    for part in text.split(","):
        k, _, v = part.partition("=")
        if k.strip() == "enabled":
            return v.strip() == "1"
    return False


def memory_mb(value):
    text = str(value if value is not None else "").strip()
    m = re.search(r"(?:^|current=)([0-9]+)", text)
    return int(m.group(1)) if m else 512


def decode_pve_text(value):
    try:
        return urllib.parse.unquote(str(value or ""))
    except Exception:
        return str(value or "")


def read_qemu_conf(path):
    """Current VM config, decoded description, and snapshot names from a qemu-server conf.

    Returns None when the file cannot be read so the caller can fall back to pvesh.
    """
    try:
        text = open(path, encoding="utf-8", errors="replace").read()
    except OSError:
        return None
    cfg = {}
    desc_lines = []
    snaps = []
    in_current = True
    for line in text.splitlines():
        if line.startswith("[") and line.endswith("]"):
            name = line[1:-1].strip()
            if name and name != "current":
                snaps.append(name)
            in_current = False
            continue
        if not in_current:
            continue
        if line.startswith("#"):
            desc_lines.append(decode_pve_text(line[1:]))
            continue
        if ":" not in line:
            continue
        key, value = line.split(":", 1)
        cfg[key.strip()] = value.strip()
    if desc_lines:
        cfg["description"] = "\n".join(desc_lines)
    elif "description" not in cfg:
        cfg["description"] = ""
    return cfg, snaps


def qemu_status_by_vmid(node):
    """One node VM list with qmpstatus. None when pvesh cannot list guests."""
    data = pvesh_json("/nodes/%s/qemu" % node, "--full", "1")
    if not isinstance(data, list):
        return None
    out = {}
    for row in data:
        if not isinstance(row, dict):
            continue
        vmid = as_int(row.get("vmid"))
        if vmid:
            out[vmid] = row
    return out


def vm_runtime_status(st):
    qmp = str(st.get("qmpstatus") or "")
    raw = str(st.get("status") or "")
    if qmp in ("paused", "suspended") or raw == "paused":
        return "paused"
    if raw in ("running", "stopped"):
        return raw
    return "unknown"


def vm_facts(node, vmid, dirs, storage_types=None, conf_paths=None, status_by_vmid=None):
    base = "/nodes/%s/qemu/%d" % (node, vmid)
    cfg = None
    names = None
    path = (conf_paths or {}).get(vmid)
    if path:
        parsed = read_qemu_conf(path)
        if parsed:
            cfg, names = parsed
    if not isinstance(cfg, dict):
        cfg = pvesh_json(base + "/config")
        if not isinstance(cfg, dict):
            fail("cannot read the config of VM %d" % vmid, 3)
        snaps = pvesh_json(base + "/snapshot")
        names = []
        for snap in snaps if isinstance(snaps, list) else []:
            name = str(snap.get("name") or "") if isinstance(snap, dict) else ""
            if name and name != "current":
                names.append(name)
    st = None
    if status_by_vmid is not None:
        row = status_by_vmid.get(vmid)
        if isinstance(row, dict):
            st = row
    if st is None:
        st = pvesh_json(base + "/status/current")
        st = st if isinstance(st, dict) else {}
    nics = []
    for key in cfg:
        m = re.match(r"^net([0-9]+)$", key)
        if m:
            nics.append(parse_nic(int(m.group(1)), str(cfg[key])))
    nics.sort(key=lambda n: n["index"])
    disks = [parse_disk(key, str(cfg[key]), dirs, storage_types) for key in sorted(cfg) if DISK_KEY.match(key)]
    return {
        "vmid": vmid,
        "name": str(cfg.get("name") or ""),
        "status": vm_runtime_status(st),
        "template": str(cfg.get("template") or "0") == "1",
        "lock": (str(cfg.get("lock") or st.get("lock") or "") or None),
        "ostype": str(cfg.get("ostype") or ""),
        "agentEnabled": agent_enabled(cfg.get("agent")),
        "memoryMb": memory_mb(cfg.get("memory")),
        "description": str(cfg.get("description") or ""),
        "nics": nics,
        "disks": disks,
        "snapshots": names or [],
    }


def cmd_facts(range_id):
    node = node_name()
    vmids = pool_vmids(range_id)
    if vmids is None:
        fail("pool %s not found" % range_id)
    status_rows = pvesh_json("/nodes/%s/storage" % node)
    status_by = {}
    for row in status_rows if isinstance(status_rows, list) else []:
        if isinstance(row, dict):
            status_by[str(row.get("storage"))] = row
    rows = storage_rows()
    storage = []
    for row in rows:
        name = str(row.get("storage") or "")
        if not name:
            continue
        typ = str(row.get("type") or "")
        st = status_by.get(name, {})
        active = str(st.get("active", "")) in ("1", "True", "true") or st.get("status") == "active"
        storage.append({
            "name": name, "type": typ, "path": (str(row.get("path")) if row.get("path") else None),
            "active": active, "snapshotCapable": typ in SNAP_TYPES,
            "supported": storage_supported(row),
        })
    storage_types = {s["name"]: s["type"] for s in storage}
    dirs = file_storages(rows)
    conf_paths = conf_files()
    # Live hosts have qemu-server conf files. One guest list then replaces
    # per-VM config, status, and snapshot pvesh calls. Tests stub pvesh and
    # have no /etc/pve, so they keep the original per-VM reads.
    status_by_vmid = qemu_status_by_vmid(node) if any(vmid in conf_paths for vmid in vmids) else None
    vms = [vm_facts(node, vmid, dirs, storage_types, conf_paths, status_by_vmid) for vmid in vmids]
    print(json.dumps({
        "node": node, "rangeId": range_id, "pool": range_id, "vms": vms, "storage": storage,
        "memAvailableMb": mem_available_mb(), "collectedAt": int(time.time() * 1000),
    }, separators=(",", ":")))


def cmd_pool_vmids(pool):
    vmids = pool_vmids(pool)
    if vmids is None:
        sys.exit(1)
    for vmid in vmids:
        print(vmid)


def cmd_pool_state(pool):
    """Exits 1 unless every member of the pool could be read and named."""
    listed = pvesh_json("/pools")
    if not isinstance(listed, list):
        sys.exit(1)
    if not any(isinstance(row, dict) and str(row.get("poolid")) == pool for row in listed):
        print("pool=no\npool_read=ok\npool_vms=\npool_other=0")
        return
    data = pvesh_json("/pools/" + pool)
    if isinstance(data, list):
        data = data[0] if data else None
    members = data.get("members") if isinstance(data, dict) else None
    res = vm_resources()
    if not isinstance(members, list) or res is None:
        sys.exit(1)
    names, other = {}, 0
    for member in members:
        kind = member.get("type") if isinstance(member, dict) else None
        if kind == "storage":
            continue
        if kind != "qemu":
            other += 1
            continue
        vmid = as_int(member.get("vmid")) or as_int(str(member.get("id") or "").rpartition("/")[2])
        if not vmid:
            sys.exit(1)
        names[vmid] = str(member.get("name") or (res.get(vmid) or {}).get("name") or "")
    for vmid, row in res.items():
        if str(row.get("pool") or "") == pool:
            names.setdefault(vmid, str(row.get("name") or ""))
    names = {vmid: re.sub(r"[^A-Za-z0-9._-]", "", name) for vmid, name in names.items()}
    if not all(names.values()):
        sys.exit(1)
    rows = ",".join("%s:%d" % (names[vmid], vmid) for vmid in sorted(names))
    print("pool=yes\npool_read=ok\npool_vms=%s\npool_other=%d" % (rows, other))


def load_draft(path):
    try:
        return json.loads(open(path, "rb").read().decode("utf-8"))
    except (OSError, ValueError):
        fail("plan is not valid JSON")


def validate_draft_shape(data, tgt, node):
    if not isinstance(data, dict) or set(data) != {"version", "node", "storage", "targets"}:
        fail("plan keys must be version, node, storage, targets")
    if type(data["version"]) is not int or data["version"] != 1:
        fail("plan version must be 1")
    if not isinstance(data["node"], str) or data["node"] != node:
        fail("plan node does not match this host")
    storage = data["storage"]
    if not isinstance(storage, str) or not NAME_RE.match(storage):
        fail("plan storage")
    targets = data["targets"]
    if not isinstance(targets, list) or not 1 <= len(targets) <= 64:
        fail("plan needs 1 to 64 targets")
    names, macs, sources, bridges = set(), set(), [], set()
    for i, target in enumerate(targets):
        where = "targets[%d]" % i
        if not isinstance(target, dict) or set(target) != {"source_vmid", "name", "description", "net"}:
            fail("%s keys must be source_vmid, name, description, net" % where)
        vmid = target["source_vmid"]
        if type(vmid) is not int or not 1 <= vmid <= 999999999:
            fail("%s source_vmid" % where)
        if vmid in sources:
            fail("%s duplicate source_vmid %d" % (where, vmid))
        sources.append(vmid)
        name = target["name"]
        if not isinstance(name, str) or not NAME_RE.match(name):
            fail("%s name" % where)
        if not name.startswith(tgt + "-") or len(name) <= len(tgt) + 1:
            fail("%s name must start with %s-" % (where, tgt))
        if name in names:
            fail("%s duplicate name" % where)
        names.add(name)
        desc = target["description"]
        if not isinstance(desc, str) or "\x00" in desc or len(desc.encode("utf-8")) > 8192:
            fail("%s description" % where)
        net = target["net"]
        if not isinstance(net, list) or not 1 <= len(net) <= 8:
            fail("%s needs 1 to 8 NICs" % where)
        for j, nic in enumerate(net):
            at = "%s.net[%d]" % (where, j)
            if not isinstance(nic, dict) or not set(nic) <= {"model", "bridge", "tag", "mac"}:
                fail("%s keys" % at)
            if nic.get("model") not in MODELS:
                fail("%s model" % at)
            bridge = nic.get("bridge")
            if not isinstance(bridge, str) or not BRIDGE_RE.match(bridge):
                fail("%s bridge must be a Ludus range bridge" % at)
            bridges.add(bridge)
            if "tag" in nic and (type(nic["tag"]) is not int or not 1 <= nic["tag"] <= 4094):
                fail("%s tag" % at)
            mac = nic.get("mac")
            if not isinstance(mac, str) or not MAC_RE.match(mac):
                fail("%s mac must be BC:24:11:XX:XX:XX in upper case" % at)
            if mac in macs:
                fail("%s duplicate mac" % at)
            macs.add(mac)
    return storage, sources, bridges


def cmd_validate_draft(path, src, tgt, node):
    data = load_draft(path)
    storage, sources, bridges = validate_draft_shape(data, tgt, node)
    # Host checks only after the draft itself is well formed.
    for bridge in sorted(bridges):
        if not os.path.isdir("/sys/class/net/" + bridge):
            fail("bridge %s does not exist" % bridge)
    row = next((r for r in storage_rows() if str(r.get("storage")) == storage), None)
    if not row or not storage_supported(row):
        fail("storage %s cannot be used for a live clone" % storage)
    members = pool_vmids(src)
    if members is None:
        fail("source pool %s not found" % src)
    if pool_vmids(tgt) is None:
        fail("target pool %s not found" % tgt)
    for vmid in sources:
        if vmid not in members:
            fail("VM %d is not in pool %s" % (vmid, src))
        base = "/nodes/%s/qemu/%d" % (node, vmid)
        cfg = pvesh_json(base + "/config")
        if not isinstance(cfg, dict) or str(cfg.get("template") or "0") == "1":
            fail("VM %d is a template or has no config" % vmid)
        st = pvesh_json(base + "/status/current")
        if not isinstance(st, dict) or st.get("status") != "running" or st.get("qmpstatus", "running") != "running":
            fail("VM %d is not running" % vmid)


def cmd_validate_source_draft(path, src, tgt, node):
    if not SOURCE_RANGE_RE.match(tgt):
        fail("target range %s must be an HC source range" % tgt)
    data = load_draft(path)
    storage, sources, bridges = validate_draft_shape(data, tgt, node)
    for bridge in sorted(bridges):
        if not os.path.isdir("/sys/class/net/" + bridge):
            fail("bridge %s does not exist" % bridge)
    row = next((r for r in storage_rows() if str(r.get("storage")) == storage), None)
    if not row or not storage_supported(row):
        fail("storage %s cannot be used for a Hot Clone source" % storage)
    storage_type = str(row.get("type") or "")
    members = pool_vmids(src)
    if members is None:
        fail("source pool %s not found" % src)
    tgt_members = pool_vmids(tgt)
    if tgt_members is None:
        fail("target pool %s not found" % tgt)
    res = vm_resources() or {}
    for tv in tgt_members:
        tname = str((res.get(tv) or {}).get("name") or "")
        if not ROUTER_RE.search(tname):
            fail("target pool %s already has non-router VM %d" % (tgt, tv))
    dirs = dir_storages()
    for vmid in sources:
        if vmid not in members:
            fail("VM %d is not in pool %s" % (vmid, src))
        base = "/nodes/%s/qemu/%d" % (node, vmid)
        cfg = pvesh_json(base + "/config")
        if not isinstance(cfg, dict) or str(cfg.get("template") or "0") == "1":
            fail("VM %d is a template or has no config" % vmid)
        st = pvesh_json(base + "/status/current")
        st = st if isinstance(st, dict) else {}
        if cfg.get("lock") or st.get("lock"):
            fail("VM %d is locked" % vmid)
        qmp = str(st.get("qmpstatus") or "")
        raw = str(st.get("status") or "")
        if qmp in ("paused", "suspended") or raw not in ("running", "stopped"):
            fail("VM %d must be running or stopped" % vmid)
        if not agent_enabled(cfg.get("agent")):
            fail("VM %d has QEMU guest agent disabled" % vmid)
        # Snapshots stay on the original range. `qm clone --full` copies current
        # VM state and does not copy snapshot history onto the new source.
        for key in cfg:
            if re.match(r"^tpmstate\d*$", key):
                fail("VM %d has TPM state" % vmid)
            if DISK_KEY.match(key):
                disk = parse_disk(key, str(cfg[key]), dirs)
                if disk["cdrom"] and disk["volume"]:
                    fail("VM %d has a mounted ISO" % vmid)
                if key.startswith("efidisk") and storage_type not in FILE_STORAGE_TYPES:
                    fail("storage %s cannot hold qcow2 EFI disks for VM %d" % (storage, vmid))


def used_vmids(job_dir):
    used = set(conf_files("qemu-server")) | set(conf_files("lxc"))
    res = vm_resources()
    if res:
        used |= set(res)
    jobs = os.path.dirname(job_dir)
    for name in os.listdir(jobs):
        other = os.path.join(jobs, name)
        if other == job_dir or os.path.exists(os.path.join(other, "exit")):
            continue
        try:
            plan = json.load(open(os.path.join(other, "plan.json")))
            for target in plan.get("targets", []):
                used.add(int(target.get("target_vmid")))
        except (OSError, ValueError, TypeError, AttributeError):
            continue
    return used


def cmd_allocate(path, tgt, job_dir, vmin, vmax):
    data = load_draft(path)
    vmin, vmax = int(vmin), int(vmax)
    used = used_vmids(job_dir)
    dirs = list(dir_storages().values())
    count = len(data["targets"])
    picked = []
    for vmid in range(vmin, vmax + 1):
        if vmid in used or any(os.path.lexists(os.path.join(d, str(vmid))) for d in dirs):
            continue
        picked.append(vmid)
        if len(picked) == count:
            break
    if len(picked) < count:
        fail("no free VMID in %d-%d" % (vmin, vmax), 3)
    targets = []
    for target, vmid in zip(data["targets"], picked):
        targets.append({
            "source_vmid": target["source_vmid"], "target_vmid": vmid, "name": target["name"],
            "description": target["description"], "pool": tgt, "storage": data["storage"],
            "net": target["net"],
        })
    plan = {"version": 1, "node": data["node"], "storage": data["storage"], "atomic": True,
            "mode": "instant", "targets": targets}
    fd = os.open(os.path.join(job_dir, "plan.json"), os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(fd, "w") as fh:
        fh.write(json.dumps(plan, indent=2) + "\n")
    print(",".join(str(v) for v in picked))


def cmd_allocate_source(path, src, tgt, job_dir, vmax_excl):
    if not SOURCE_RANGE_RE.match(tgt):
        fail("target range %s must be an HC source range" % tgt)
    data = load_draft(path)
    vmax_excl = int(vmax_excl)
    if vmax_excl <= 100:
        fail("invalid non-band upper bound", 3)
    used = used_vmids(job_dir)
    dirs = list(dir_storages().values())
    row = next((r for r in storage_rows() if str(r.get("storage")) == data["storage"]), None)
    if not row or not storage_supported(row):
        fail("storage %s cannot be used for a Hot Clone source" % data["storage"], 3)
    storage_type = str(row.get("type") or "")
    nxt = as_int(pvesh_json("/cluster/nextid"))
    start = nxt if (nxt is not None and 100 <= nxt < vmax_excl) else 100
    count = len(data["targets"])
    picked = []
    def try_range(lo, hi):
        for vmid in range(lo, hi):
            if vmid in used or any(os.path.lexists(os.path.join(d, str(vmid))) for d in dirs):
                continue
            picked.append(vmid)
            if len(picked) == count:
                return True
        return False
    if not try_range(start, vmax_excl):
        try_range(100, start)
    if len(picked) < count:
        fail("no free VMID in 100-%d" % (vmax_excl - 1), 3)
    targets = []
    for target, vmid in zip(data["targets"], picked):
        targets.append({
            "source_vmid": target["source_vmid"], "target_vmid": vmid, "name": target["name"],
            "description": target["description"], "pool": tgt, "storage": data["storage"],
            "net": target["net"],
        })
    plan = {
        "version": 1, "kind": "source_convert", "node": data["node"], "storage": data["storage"],
        "storage_type": storage_type, "source_range": src, "target_range": tgt,
        "mode": "full", "targets": targets,
    }
    fd = os.open(os.path.join(job_dir, "plan.json"), os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(fd, "w") as fh:
        fh.write(json.dumps(plan, indent=2) + "\n")
    print(",".join(str(v) for v in picked))


def cmd_verify_source_job(job_dir, tgt, vmids_csv, vmax_excl):
    if not SOURCE_RANGE_RE.match(tgt):
        fail("target range %s must be an HC source range" % tgt)
    vmax_excl = int(vmax_excl)
    if not os.path.isdir(job_dir) or os.path.islink(job_dir):
        fail("source conversion job not found")
    if os.path.lexists(os.path.join(job_dir, "finalized")):
        fail("source conversion job is finalized")
    plan_path = os.path.join(job_dir, "plan.json")
    if not os.path.isfile(plan_path) or os.path.islink(plan_path):
        fail("source conversion plan missing")
    try:
        plan = json.load(open(plan_path, encoding="utf-8"))
    except (OSError, ValueError):
        fail("source conversion plan unreadable")
    if not isinstance(plan, dict) or plan.get("kind") != "source_convert" or plan.get("target_range") != tgt:
        fail("source conversion job does not match target range %s" % tgt)
    allowed = set()
    for target in plan.get("targets") or []:
        if isinstance(target, dict) and type(target.get("target_vmid")) is int:
            allowed.add(target["target_vmid"])
    for tok in vmids_csv.split(","):
        if not tok.isdigit():
            fail("invalid vmid %s" % tok)
        v = int(tok)
        if not (100 <= v < vmax_excl):
            fail("vmid %d is outside non-band range" % v)
        if v not in allowed:
            fail("vmid %d does not belong to source conversion job" % v)


def cmd_finalize_source_job(job_dir, tgt):
    if not SOURCE_RANGE_RE.match(tgt):
        fail("target range %s must be an HC source range" % tgt)
    if not os.path.isdir(job_dir) or os.path.islink(job_dir):
        print("finalized=yes")
        return
    plan_path = os.path.join(job_dir, "plan.json")
    if not os.path.isfile(plan_path) or os.path.islink(plan_path):
        print("finalized=yes")
        return
    try:
        plan = json.load(open(plan_path, encoding="utf-8"))
    except (OSError, ValueError):
        fail("source conversion plan unreadable")
    if not isinstance(plan, dict) or plan.get("kind") != "source_convert" or plan.get("target_range") != tgt:
        fail("source conversion job does not match target range %s" % tgt)
    fin = os.path.join(job_dir, "finalized")
    if os.path.islink(fin):
        fail("finalized marker is a symlink")
    if not os.path.exists(fin):
        fd = os.open(fin, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        os.close(fd)
    print("finalized=yes")


def conf_macs(conf):
    out = set()
    for key, value in conf.items():
        if re.match(r"^net\d+$", key):
            m = re.search(r"(?:^|[=,])([0-9A-Fa-f]{2}(?::[0-9A-Fa-f]{2}){5})(?:,|$)", value)
            if m:
                out.add(m.group(1).upper())
    return out


def job_vm_problem(target, tgt, job_dir):
    """Reads the VM now. None: it carries the plan's name, the MACs LUX generated for this job, and
    the pool. A VMID is not proof, because Proxmox reuses it. Anything unread or absent is a problem."""
    vmid = target["target_vmid"]
    if os.path.lexists(os.path.join(job_dir, "finalized")):
        return "the conversion is finalized"
    resources = vm_resources()
    if resources is None:
        return "its pool could not be read"
    path = conf_files("qemu-server").get(vmid)
    conf = conf_sections(path)[0] if path else {}
    planned = {str(n.get("mac") or "").upper() for n in target.get("net") or [] if isinstance(n, dict)}
    if not target.get("name") or conf.get("name") != target.get("name"):
        return "its name is not the one this job set"
    if not planned or "" in planned or conf_macs(conf) != planned:
        return "its network addresses (MAC) are not the ones this job set"
    if str((resources.get(vmid) or {}).get("pool") or "") != tgt:
        return "it is not in pool %s" % tgt
    return None


def destroy_checked(vmid, argv):
    """Runs the destroy command and reports what is left, not what the command claims."""
    rc, _, err = run(argv, 900)
    if vmid in conf_files("qemu-server"):
        return {"vmid": vmid, "status": "error",
                "error": "it could not be destroyed: %s" % (err.strip() or "exit %d" % rc)[:300]}
    return {"vmid": vmid, "status": "destroyed"}


def cmd_band_cleanup(tgt, hc_bin, vmids_csv):
    """For a job without a plan on the host. Name and pool are read again right before each VM."""
    rows = []
    for vmid in sorted({int(tok) for tok in vmids_csv.split(",")}):
        path = conf_files("qemu-server").get(vmid)
        if path is None:
            rows.append({"vmid": vmid, "status": "missing"})
            continue
        resources = vm_resources()
        why = None
        if resources is None:
            why = "its pool could not be read"
        elif not str(conf_sections(path)[0].get("name") or "").startswith(tgt + "-"):
            why = "it is not named %s-*" % tgt
        elif str((resources.get(vmid) or {}).get("pool") or "") != tgt:
            why = "it is not in pool %s" % tgt
        if why is not None:
            rows.append({"vmid": vmid, "status": "kept", "error": why})
            continue
        rows.append(destroy_checked(vmid, [hc_bin, "cleanup", "--vmid", str(vmid), "--force", "--json"]))
    print(json.dumps(rows))


def cmd_job_cleanup(job_dir, tgt, hc_bin, vmin, vmax, only=None):
    """Destroys only the VMs this job's own plan allocated, one at a time, each checked right before."""
    vmin, vmax = int(vmin), int(vmax)
    plan_path = os.path.join(job_dir, "plan.json")
    if not os.path.isdir(job_dir) or os.path.islink(job_dir):
        fail("clone job not found")
    if not os.path.isfile(plan_path) or os.path.islink(plan_path):
        fail("clone job plan missing")
    try:
        plan = json.load(open(plan_path, encoding="utf-8"))
    except (OSError, ValueError):
        fail("clone job plan unreadable")
    targets = plan.get("targets") if isinstance(plan, dict) else None
    if not isinstance(targets, list) or not targets or any(
        not isinstance(t, dict) or type(t.get("target_vmid")) is not int or t.get("pool") != tgt for t in targets
    ):
        fail("clone job does not match target range %s" % tgt)
    full = plan.get("kind") == "source_convert"
    for target in targets:
        vmid = target["target_vmid"]
        if (vmid < 100 or vmid >= vmin) if full else not (vmin <= vmid <= vmax):
            fail("vmid %d is outside the job's band" % vmid)
    if only is not None:
        wanted = {int(tok) for tok in only.split(",")}
        targets = [t for t in targets if t["target_vmid"] in wanted]
    rows = []
    for target in targets:
        vmid = target["target_vmid"]
        if vmid not in conf_files("qemu-server"):
            if vmid in conf_files("lxc"):
                rows.append({"vmid": vmid, "status": "kept", "error": "it is a container, not this job's VM"})
            else:
                rows.append({"vmid": vmid, "status": "missing"})
            continue
        why = job_vm_problem(target, tgt, job_dir)
        if full and why is None:
            run(["qm", "stop", str(vmid), "--timeout", "30"], 60)
            why = job_vm_problem(target, tgt, job_dir)
        if why is not None:
            rows.append({"vmid": vmid, "status": "kept", "error": why})
            continue
        rows.append(destroy_checked(vmid, ["qm", "destroy", str(vmid), "--purge", "--destroy-unreferenced-disks", "1"]
                                    if full else [hc_bin, "cleanup", "--vmid", str(vmid), "--force", "--json"]))
    print(json.dumps(rows))


def read_agent_json():
    try:
        data = json.loads(sys.stdin.read())
    except ValueError:
        sys.exit(1)
    if isinstance(data, dict) and "result" in data:
        data = data["result"]
    if not isinstance(data, list):
        sys.exit(1)
    return [row for row in data if isinstance(row, dict)]


def cmd_macs():
    out = []
    for iface in read_agent_json():
        mac = str(iface.get("hardware-address") or "").lower()
        if iface.get("name") == "lo" or not mac or mac == "00:00:00:00:00:00":
            continue
        if re.match(r"^[0-9a-f]{2}(:[0-9a-f]{2}){5}$", mac) and mac not in out:
            out.append(mac)
    print(",".join(out))


def cmd_ipv4():
    out = []
    for iface in read_agent_json():
        for addr in iface.get("ip-addresses") or []:
            if not isinstance(addr, dict) or addr.get("ip-address-type") != "ipv4":
                continue
            ip = str(addr.get("ip-address") or "")
            if not re.match(r"^[0-9]{1,3}(\.[0-9]{1,3}){3}$", ip):
                continue
            if ip.startswith("127.") or ip.startswith("169.254."):
                continue
            if ip not in out:
                out.append(ip)
    print(",".join(out))


def cmd_exec_json(path):
    try:
        data = json.loads(open(path, encoding="utf-8", errors="replace").read())
    except (OSError, ValueError):
        fail("the guest agent returned no result", 3)
    if not isinstance(data, dict):
        fail("the guest agent returned no result", 3)
    if not data.get("exited"):
        code = 124
    else:
        code = as_int(data.get("exitcode"), 1)
    text = str(data.get("out-data") or "") + str(data.get("err-data") or "")
    raw = text.encode("utf-8")[:65536]
    sys.stdout.write("exit=%d\n---\n" % code)
    sys.stdout.write(raw.decode("utf-8", "ignore"))


def strip_check_json():
    try:
        data = json.loads(sys.stdin.read())
    except ValueError:
        return
    if isinstance(data, dict):
        data.pop("vms", None)
        print(json.dumps(data, separators=(",", ":")))


def resolve_qcow_path(images_dir, vol, rel):
    image = qcow_chain_path(images_dir, rel, "")
    if image is None:
        return None
    if os.path.exists(image):
        return image
    rc, out, _ = run(["pvesm", "path", vol], 30)
    if rc == 0:
        resolved = out.strip()
        if resolved and os.path.isfile(resolved) and not os.path.islink(resolved):
            return resolved
    return image


def scan_dependents(sources):
    """Map source vmid → dependents. Fails closed when a chain cannot be read."""
    dirs = dir_storages()
    prefixes = {}
    for vmid in sources:
        prefixes[vmid] = [os.path.realpath(os.path.join(p, str(vmid))) + os.sep for p in dirs.values()]
    res = vm_resources() or {}
    hits = {vmid: [] for vmid in sources}
    has_source_file_dir = any(os.path.isdir(p.rstrip(os.sep)) for pre in prefixes.values() for p in pre)
    if has_source_file_dir:
        for vmid, path in sorted(conf_files().items()):
            if vmid in sources:
                continue
            sections = conf_sections(path)
            if str(sections[0].get("template") or "0") == "1":
                continue
            vols = set()
            for section in sections:
                for key, value in section.items():
                    if not (DISK_KEY.match(key) or UNUSED_KEY.match(key)):
                        continue
                    vol = value.split(",")[0].strip()
                    if ":" not in vol:
                        continue
                    store, rel = vol.split(":", 1)
                    if store in dirs and rel.endswith(".qcow2"):
                        image = resolve_qcow_path(dirs[store], vol, rel)
                        if image is None:
                            fail("cannot read the disk chain of VM %d (%s)" % (vmid, vol), 3)
                        vols.add(image)
            matched = set()
            for vol in sorted(vols):
                chain = backing_chain(vol)
                if chain is None:
                    fail("cannot read the disk chain of VM %d (%s)" % (vmid, vol), 3)
                for layer in chain:
                    real = os.path.realpath(str(layer.get("filename") or ""))
                    for src, pre in prefixes.items():
                        if any(real.startswith(p) for p in pre):
                            matched.add(src)
            if matched:
                row = res.get(vmid, {})
                dep = {"vmid": vmid, "name": str(sections[0].get("name") or row.get("name") or ""),
                       "pool": (str(row.get("pool")) if row.get("pool") else None),
                       "status": str(row.get("status") or "unknown")}
                for src in matched:
                    hits[src].append(dep)

    def add_dep(src, dep_vmid):
        if dep_vmid in sources or any(item["vmid"] == dep_vmid for item in hits.get(src, ())):
            return
        path = conf_files().get(dep_vmid)
        sections = conf_sections(path) if path else [{}]
        row = res.get(dep_vmid, {})
        hits.setdefault(src, []).append({
            "vmid": dep_vmid,
            "name": str(sections[0].get("name") or row.get("name") or ""),
            "pool": (str(row.get("pool")) if row.get("pool") else None),
            "status": str(row.get("status") or "unknown"),
        })

    # LVM-thin clones are thin snapshots of the source LV. They stay valid if
    # the origin is removed, but a source delete must still see them.
    rows = {str(item.get("storage")): item for item in storage_rows()}
    owners = {}
    confs = conf_files()
    for src in sources:
        path = confs.get(src)
        if not path:
            continue
        for section in conf_sections(path):
            for key, value in section.items():
                if not (DISK_KEY.match(key) or UNUSED_KEY.match(key)):
                    continue
                vol = value.split(",")[0].strip()
                if ":" not in vol:
                    continue
                store, rel = vol.split(":", 1)
                cfg = rows.get(store) or {}
                if str(cfg.get("type") or "") != "lvmthin":
                    continue
                vg = str(cfg.get("vgname") or "")
                lv = rel.rsplit("/", 1)[-1]
                if vg and lv and not lv.endswith((".qcow2", ".raw", ".iso")):
                    owners[(vg, lv)] = src
    if owners:
        rc, out, _err = run(["lvs", "--noheadings", "--separator", "|", "-o", "vg_name,lv_name,origin"], timeout=30)
        if rc != 0:
            fail("cannot list LVM thin snapshots", 3)
        for line in out.splitlines():
            parts = [part.strip() for part in line.split("|")]
            if len(parts) < 3 or not parts[2]:
                continue
            src = owners.get((parts[0], parts[2]))
            match = re.match(r"^vm-([0-9]+)-disk-[0-9]+$", parts[1])
            if src is None or not match:
                continue
            add_dep(src, int(match.group(1)))

    # A clone still on scratch overlays has a state file until normalize finishes.
    norm = "/var/lib/hotclone/normalize"
    if os.path.isdir(norm):
        for name in sorted(os.listdir(norm)):
            if not name.endswith(".json") or name.startswith("."):
                continue
            path = os.path.join(norm, name)
            try:
                data = json.load(open(path, encoding="utf-8"))
            except (OSError, ValueError):
                fail("cannot read normalization state %s" % name, 3)
            if not isinstance(data, dict):
                fail("cannot read normalization state %s" % name, 3)
            src = data.get("source_vmid")
            tgt = data.get("target_vmid")
            if src in hits and isinstance(tgt, int):
                add_dep(src, tgt)
    return hits, dirs


def cmd_dependents(csv):
    sources = [int(v) for v in csv.split(",")]
    hits, dirs = scan_dependents(sources)
    seen, deps = set(), []
    for src in sources:
        for dep in hits[src]:
            if dep["vmid"] not in seen:
                seen.add(dep["vmid"])
                deps.append(dep)
    total = 0
    for vmid in sources:
        for root in dirs.values():
            d = os.path.join(root, str(vmid))
            if os.path.isdir(d) and not os.path.islink(d):
                for entry in os.scandir(d):
                    if entry.is_file(follow_symlinks=False):
                        total += entry.stat(follow_symlinks=False).st_size
    print(json.dumps({"dependents": deps, "layer_bytes": total}, separators=(",", ":")))


def cmd_gc(csv):
    sources = [int(v) for v in csv.split(",")]
    existing = set(conf_files("qemu-server")) | set(conf_files("lxc"))
    hits, dirs = scan_dependents(sources)
    freed, removed, skipped = 0, 0, []
    for vmid in sources:
        if vmid in existing:
            skipped.append("%d:exists" % vmid)
            continue
        if hits[vmid]:
            skipped.append("%d:dependents" % vmid)
            continue
        own = re.compile(r"^vm-%d-disk-[0-9]+(\.hotclone-[0-9]+-[0-9a-f]{8})?\.qcow2$" % vmid)
        found, reason = [], None
        for root in dirs.values():
            d = os.path.join(root, str(vmid))
            if not os.path.lexists(d):
                continue
            if os.path.islink(d) or not os.path.isdir(d):
                reason = "symlink"
                break
            real_root = os.path.realpath(root) + os.sep
            if not os.path.realpath(d).startswith(real_root):
                reason = "escapes"
                break
            found.append((root, d, sorted(os.listdir(d))))
        if reason:
            skipped.append("%d:%s" % (vmid, reason))
            continue
        # A deleted source often leaves vm-<vmid>-disk-N.qcow2. Proxmox names a
        # linked clone <base>/base-.../<vmid>/vm-<vmid>-disk-N.qcow2 and then
        # does not unlink the real file under images/<vmid>/.
        if not any(own.match(name) for _, _, names in found for name in names):
            skipped.append("%d:no_disks" % vmid)
            continue
        for root, d, names in found:
            real_root = os.path.realpath(root) + os.sep
            for name in names:
                p = os.path.join(d, name)
                if not own.match(name) or os.path.islink(p) or not os.path.isfile(p):
                    continue
                if not os.path.realpath(p).startswith(real_root):
                    continue
                size = os.lstat(p).st_size
                os.unlink(p)
                freed += size
                removed += 1
            try:
                os.rmdir(d)
            except OSError:
                pass
    print("freed_bytes=%d" % freed)
    print("removed=%d" % removed)
    print("skipped=%s" % ",".join(skipped))


def rewrite_conf_disk_volume(conf_path, disk_key, new_volume):
    """Atomically replace only the volume prefix of ``disk_key:`` in a Proxmox VM config."""
    text = open(conf_path, encoding="utf-8", errors="replace").read()
    lines = text.splitlines(keepends=True)
    in_pending = False
    changed = False
    for idx, line in enumerate(lines):
        stripped = line.strip()
        if stripped.startswith("["):
            in_pending = stripped == "[PENDING]"
            continue
        if in_pending or stripped.startswith("#") or ":" not in stripped:
            continue
        k, sep, val = stripped.partition(":")
        if not sep or k.strip() != disk_key:
            continue
        parts = val.strip().split(",")
        parts[0] = new_volume
        ending = "\n" if line.endswith("\n") else ""
        lines[idx] = "%s: %s%s" % (disk_key, ",".join(parts), ending)
        changed = True
        break
    if not changed:
        fail("VM config %s has no %s entry" % (conf_path, disk_key), 3)
    st = os.stat(conf_path)
    tmp = os.path.join(os.path.dirname(conf_path), ".%s.lux-efi.tmp" % os.path.basename(conf_path))
    try:
        try:
            os.unlink(tmp)
        except FileNotFoundError:
            pass
        fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            os.fchown(fh.fileno(), st.st_uid, st.st_gid)
            os.fchmod(fh.fileno(), st.st_mode & 0o777)
            fh.write("".join(lines))
        os.replace(tmp, conf_path)
    except OSError as exc:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        fail("cannot rewrite VM config %s: %s" % (conf_path, exc), 3)


def disk_index_from_volume(volume):
    m = re.search(r"-disk-([0-9]+)(?:\.[A-Za-z0-9]+)?$", str(volume or "").strip())
    return int(m.group(1)) if m else None


def avoid_efi_disk_index_collision(vmid, disk_key, storage, new_volume, other_indices, dirs):
    """Avoid a VM-wide -disk-N collision between LVM disks and a moved qcow2 EFI disk.

    pve-hotclone 0.2.0 derives overlay filenames and QMP node names from the
    source disk's -disk-N suffix. Moving efidisk0 from LVM onto an empty
    file-storage directory makes Proxmox allocate vm-<vmid>-disk-0.qcow2, which
    would collide with virtio0's vm-<vmid>-disk-0 on the scratch file storage.
    """
    if not other_indices or storage not in dirs:
        return disk_index_from_volume(new_volume)
    rel = new_volume.split(":", 1)[1] if ":" in new_volume else ""
    base = os.path.basename(rel)
    m = re.match(r"^vm-%d-disk-([0-9]+)\.qcow2$" % vmid, base)
    if not m:
        return disk_index_from_volume(new_volume)
    cur_idx = int(m.group(1))
    if cur_idx not in other_indices:
        return cur_idx
    vm_dir = os.path.join(dirs[storage], str(vmid))
    old_path = os.path.join(vm_dir, base)
    conf_path = conf_files("qemu-server").get(vmid)
    if not conf_path or not os.path.isfile(old_path) or os.path.islink(old_path):
        return cur_idx
    dir_indices = set()
    try:
        for entry in os.listdir(vm_dir):
            dm = re.match(r"^vm-%d-disk-([0-9]+)(?:\.[A-Za-z0-9]+)?$" % vmid, entry)
            if dm:
                dir_indices.add(int(dm.group(1)))
    except OSError:
        pass
    safe_idx = max(other_indices | dir_indices | {cur_idx}) + 1
    new_name = "vm-%d-disk-%d.qcow2" % (vmid, safe_idx)
    new_path = os.path.join(vm_dir, new_name)
    if os.path.lexists(new_path):
        return cur_idx
    rel_dir = os.path.dirname(rel)
    new_rel = ("%s/%s" % (rel_dir, new_name)) if rel_dir else new_name
    new_vol = "%s:%s" % (storage, new_rel)

    lock_fh = None
    lock_dir = "/var/lock/qemu-server"
    if os.path.isdir(lock_dir):
        try:
            lock_fh = open(os.path.join(lock_dir, "lock-%d.conf" % vmid), "a+")
            fcntl.flock(lock_fh.fileno(), fcntl.LOCK_EX)
        except OSError:
            lock_fh = None
    try:
        os.rename(old_path, new_path)
        try:
            rewrite_conf_disk_volume(conf_path, disk_key, new_vol)
        except SystemExit:
            try:
                os.rename(new_path, old_path)
            except OSError:
                pass
            raise
    finally:
        if lock_fh is not None:
            try:
                fcntl.flock(lock_fh.fileno(), fcntl.LOCK_UN)
                lock_fh.close()
            except OSError:
                pass
    return safe_idx


def cmd_convert_efi(range_id, vmid_str, storage):
    if not SOURCE_RANGE_RE.match(range_id):
        fail("source range %s must be an HC source range" % range_id)
    if not vmid_str.isdigit():
        fail("invalid vmid %s" % vmid_str)
    vmid = int(vmid_str)
    if not (100 <= vmid < 800000):
        fail("vmid %d is outside 100-799999" % vmid)
    if not NAME_RE.match(storage):
        fail("invalid storage %s" % storage)

    node = node_name()
    rows = storage_rows()
    row = next((r for r in rows if str(r.get("storage")) == storage), None)
    if not row or not storage_supported(row) or str(row.get("type") or "") not in FILE_STORAGE_TYPES:
        fail("storage %s cannot hold qcow2 EFI disks" % storage)
    status_rows = pvesh_json("/nodes/%s/storage" % node)
    if isinstance(status_rows, list) and status_rows:
        st_row = next((r for r in status_rows if isinstance(r, dict) and str(r.get("storage")) == storage), None)
        if st_row is not None:
            active = str(st_row.get("active", "")) in ("1", "True", "true") or st_row.get("status") == "active"
            if not active:
                fail("storage %s is not active" % storage)

    members = pool_vmids(range_id)
    if members is None:
        fail("pool %s not found" % range_id)
    if vmid not in members:
        fail("VM %d is not in pool %s" % (vmid, range_id))

    base = "/nodes/%s/qemu/%d" % (node, vmid)
    cfg = pvesh_json(base + "/config")
    if not isinstance(cfg, dict) or str(cfg.get("template") or "0") == "1":
        fail("VM %d is a template or has no config" % vmid)
    st = pvesh_json(base + "/status/current")
    st = st if isinstance(st, dict) else {}
    if cfg.get("lock") or st.get("lock"):
        fail("VM %d is locked" % vmid)
    qmp = str(st.get("qmpstatus") or "")
    raw_status = str(st.get("status") or "")
    if qmp in ("paused", "suspended") or raw_status not in ("running", "stopped"):
        fail("VM %d must be running or stopped" % vmid)
    snaps = pvesh_json(base + "/snapshot")
    for snap in snaps if isinstance(snaps, list) else []:
        sname = str(snap.get("name") or "") if isinstance(snap, dict) else ""
        if sname and sname != "current":
            fail("VM %d has snapshots" % vmid)

    hits, dirs = scan_dependents([vmid])
    if hits.get(vmid):
        fail("VM %d has active Hot Clone dependents" % vmid, 3)

    storage_types = {str(r.get("storage")): str(r.get("type") or "") for r in rows if r.get("storage")}
    efi_keys = []
    other_indices = set()
    for key in sorted(cfg):
        if not DISK_KEY.match(key):
            continue
        disk = parse_disk(key, str(cfg[key]), dirs, storage_types)
        if disk["cdrom"] or not disk["volume"]:
            continue
        if re.match(r"^efidisk[0-9]+$", key):
            if disk["format"] != "qcow2":
                efi_keys.append(key)
        else:
            idx = disk_index_from_volume(disk["volume"])
            if idx is not None:
                other_indices.add(idx)

    if not efi_keys:
        print("converted=0")
        print("vmid=%d" % vmid)
        print("restarted=no")
        print("agent_ready=no")
        return

    was_running = raw_status == "running"
    if was_running:
        run(["qm", "shutdown", str(vmid), "--timeout", "120"], 150)
        cur = pvesh_json(base + "/status/current")
        cur_status = str((cur if isinstance(cur, dict) else {}).get("status") or "")
        if cur_status != "stopped":
            run(["qm", "stop", str(vmid), "--timeout", "30"], 60)
            cur = pvesh_json(base + "/status/current")
            cur_status = str((cur if isinstance(cur, dict) else {}).get("status") or "")
        if cur_status != "stopped":
            fail("could not stop VM %d to convert EFI disk" % vmid, 3)

    converted = 0
    try:
        for key in efi_keys:
            rc, _, err = run(
                ["qm", "move-disk", str(vmid), key, storage, "--format", "qcow2", "--delete", "1"],
                300,
            )
            if rc != 0:
                fail(
                    "qm move-disk %d %s -> %s failed: %s"
                    % (vmid, key, storage, (err.strip() or ("exit %d" % rc))[:300]),
                    3,
                )
            new_cfg = pvesh_json(base + "/config")
            new_disk = (
                parse_disk(key, str(new_cfg[key]), dirs, storage_types)
                if isinstance(new_cfg, dict) and key in new_cfg
                else None
            )
            if not new_disk or new_disk["format"] != "qcow2" or new_disk["storage"] != storage:
                fail("VM %d %s is still not qcow2 on %s after move-disk" % (vmid, key, storage), 3)
            final_idx = avoid_efi_disk_index_collision(
                vmid, key, storage, new_disk["volume"], other_indices, dirs
            )
            if final_idx is not None:
                other_indices.add(final_idx)
            converted += 1
    except SystemExit:
        if was_running:
            run(["qm", "start", str(vmid)], 180)
        raise

    restarted = False
    agent_ready = False
    if was_running:
        rc, _, err = run(["qm", "start", str(vmid)], 180)
        if rc != 0:
            fail(
                "converted EFI disk on VM %d, but qm start failed: %s"
                % (vmid, (err.strip() or ("exit %d" % rc))[:300]),
                3,
            )
        restarted = True
        if agent_enabled(cfg.get("agent")):
            wait_s = as_int(os.environ.get("LUX_EFI_AGENT_WAIT_S"), 180)
            wait_s = max(0, min(wait_s if wait_s is not None else 180, 300))
            deadline = time.monotonic() + wait_s
            while time.monotonic() <= deadline:
                rc, _, _ = run(["qm", "guest", "cmd", str(vmid), "ping"], 10)
                if rc == 0:
                    agent_ready = True
                    break
                if time.monotonic() >= deadline:
                    break
                time.sleep(3)

    print("converted=%d" % converted)
    print("vmid=%d" % vmid)
    print("restarted=%s" % ("yes" if restarted else "no"))
    print("agent_ready=%s" % ("yes" if agent_ready else "no"))


def cmd_unpatch_nodes(path):
    blocks = (("# BEGIN hotclone-use\n", "# END hotclone-use\n"), ("# BEGIN hotclone-api\n", "# END hotclone-api\n"))
    text = open(path, encoding="utf-8").read()
    out = text
    for begin, end in blocks:
        while begin in out:
            start = out.index(begin)
            stop = out.find(end, start)
            if stop < 0:
                fail("unterminated %s" % begin.strip(), 3)
            out = out[:start] + out[stop + len(end):]
    if out == text:
        print("unchanged")
        return
    tmp = os.path.join(os.path.dirname(path), ".Nodes.pm.lux-hotclone.tmp")
    with open(tmp, "w", encoding="utf-8") as fh:
        fh.write(out)
    os.chmod(tmp, os.stat(path).st_mode & 0o7777)
    os.replace(tmp, path)
    print("changed")


def cmd_workspace_rewrite(dst, src_range, dst_range, src_inst, dst_inst, src_oct, dst_oct, job):
    real_dst = os.path.realpath(dst)
    for root, dirs, files in os.walk(dst):
        for name in dirs + files:
            p = os.path.join(root, name)
            if os.path.islink(p):
                target = os.path.realpath(p)
                if target != real_dst and not target.startswith(real_dst + os.sep):
                    fail("symlink %s leaves the workspace" % os.path.relpath(p, dst), 3)
    ip_re = re.compile(r"(?<![0-9.])10\.%d\.(?=[0-9]{1,3}\.[0-9]{1,3}(?![0-9]))" % int(src_oct))
    def token(text):
        return re.compile(r"(?<![A-Za-z0-9])" + re.escape(text) + r"(?![A-Za-z0-9])")
    range_re, inst_re = token(src_range), token(src_inst)
    count = 0
    for root, dirs, files in os.walk(dst):
        for name in files:
            p = os.path.join(root, name)
            if os.path.islink(p) or not os.path.isfile(p) or os.path.getsize(p) >= 2 * 1024 * 1024:
                continue
            try:
                text = open(p, "rb").read().decode("utf-8")
            except (OSError, UnicodeDecodeError):
                continue
            new = ip_re.sub("10.%d." % int(dst_oct), text)
            new = range_re.sub(lambda _m: dst_range, new)
            new = inst_re.sub(lambda _m: dst_inst, new)
            if new != text:
                with open(p, "w", encoding="utf-8", newline="") as fh:
                    fh.write(new)
                count += 1
    inst_path = os.path.join(dst, "instance.json")
    try:
        data = json.load(open(inst_path, encoding="utf-8"))
    except (OSError, ValueError):
        fail("instance.json is not valid JSON", 3)
    if not isinstance(data, dict):
        fail("instance.json is not an object", 3)
    data["id"] = dst_inst
    data["ip_range"] = "10.%d.10" % int(dst_oct)
    for key in ("range_id", "ludus_range_id"):
        if key in data:
            data[key] = dst_range
    data["is_default"] = False
    with open(inst_path, "w", encoding="utf-8") as fh:
        fh.write(json.dumps(data, indent=4) + "\n")
    with open(os.path.join(dst, ".goad_range_id"), "w", encoding="utf-8") as fh:
        fh.write(dst_range)
    with open(os.path.join(dst, ".lux-hotclone"), "w", encoding="utf-8") as fh:
        fh.write(job)
    print(count)


COMMANDS = {
    "facts": cmd_facts, "pool-vmids": cmd_pool_vmids, "pool-state": cmd_pool_state,
    "validate-draft": cmd_validate_draft,
    "validate-source-draft": cmd_validate_source_draft,
    "allocate": cmd_allocate, "allocate-source": cmd_allocate_source,
    "verify-source-job": cmd_verify_source_job, "finalize-source-job": cmd_finalize_source_job,
    "job-cleanup": cmd_job_cleanup, "band-cleanup": cmd_band_cleanup,
    "macs": cmd_macs, "ipv4": cmd_ipv4, "exec-json": cmd_exec_json, "strip-check": strip_check_json,
    "dependents": cmd_dependents, "gc": cmd_gc, "convert-efi": cmd_convert_efi, "unpatch-nodes": cmd_unpatch_nodes,
    "workspace-rewrite": cmd_workspace_rewrite,
}

if len(sys.argv) < 2 or sys.argv[1] not in COMMANDS:
    fail("hotclone python command")
COMMANDS[sys.argv[1]](*sys.argv[2:])
LUX_HC_PY
  python3 -c "$src" "$@"
}

