  hotclone-status)
    [[ $# -eq 0 ]] || die "hotclone-status"
    node=$(hostname -s)
    is_node "$node" || hc_fail "hostname"
    cli=missing; [[ -x "$HC_BIN" ]] && cli=ok
    helper=missing; [[ -x "$HC_PREFIX/start-incoming.pl" ]] && helper=ok
    module=missing; [[ -f "$HC_PM" ]] && module=ok
    registered=no
    if grep -qxF 'use PVE::API2::HotClone;' "$HC_NODES_PM" 2>/dev/null \
      && grep -qF 'subclass => "PVE::API2::HotClone"' "$HC_NODES_PM" 2>/dev/null; then
      registered=yes
    fi
    module_loads=no
    if [[ "$module" == ok ]] && timeout 60 perl -MPVE::API2::HotClone -e1 >/dev/null 2>&1; then
      module_loads=yes
    fi
    api=skipped
    if [[ "$registered" == yes && "$module_loads" == yes ]]; then
      if timeout 30 pvesh get "/nodes/$node/hotclone" --output-format json >/dev/null 2>&1; then api=ok; else api=fail; fi
    fi
    installed=no
    if [[ "$cli" == ok || "$module" == ok || -f "$HC_SOURCE_FILE" ]]; then installed=yes; fi
    needs_repair=no
    if [[ "$installed" == yes ]]; then
      if [[ "$cli" != ok || "$helper" != ok || "$module" != ok || "$registered" != yes || "$module_loads" != yes || "$api" == fail ]]; then
        needs_repair=yes
      fi
    fi
    source_repo=$(hc_source_field repo); is_hc_repo "$source_repo" || source_repo=""
    source_tag=$(hc_source_field tag); is_hc_tag "$source_tag" || source_tag=""
    source_commit=$(hc_source_field commit); is_hc_commit "$source_commit" || source_commit=""
    busy=no; hc_busy && busy=yes
    check_json=""
    if [[ "$cli" == ok ]]; then
      check_json=$(timeout 60 "$HC_BIN" check --json 2>/dev/null | hc_py strip-check 2>/dev/null)
    fi
    printf 'installed=%s\nversion=%s\ncli=%s\nhelper=%s\nmodule=%s\nregistered=%s\nmodule_loads=%s\napi=%s\nneeds_repair=%s\n' \
      "$installed" "$(hc_version)" "$cli" "$helper" "$module" "$registered" "$module_loads" "$api" "$needs_repair"
    printf 'source_repo=%s\nsource_tag=%s\nsource_commit=%s\nbusy=%s\nlux_host_version=%s\nnode=%s\n' \
      "$source_repo" "$source_tag" "$source_commit" "$busy" "$LUX_HOST_VERSION" "$node"
    printf 'check_json=%s\n' "${check_json//$'\n'/}"
    ;;
  hotclone-tags)
    # Read-only. A failed lookup prints ok=no so Host Tools can still show the install.
    # Install below fails closed on the same failure.
    if [[ $# -eq 0 ]]; then
      hc_tags_report "$HC_DEFAULT_REPO" "-"
    elif [[ $# -eq 2 && "$1" == tag ]]; then
      is_hc_tag "$2" || die "tag"
      hc_tag_allowed "$2" || die "tag"
      hc_tags_report "$HC_DEFAULT_REPO" "$2"
    elif [[ $# -eq 1 && "$1" == signed ]]; then
      hc_tmpfile raw
      hc_tmpfile body
      head -c 1025 > "$raw"
      [[ -s "$raw" ]] || die "empty"
      [[ "$(wc -c < "$raw")" -le 1024 ]] || die "too large"
      verify_update_hmac "$raw" "$body"
      [[ "$(wc -l < "$body")" -eq 2 ]] || die "body"
      repo=$(sed -n '1s/^repo=//p' "$body")
      tag=$(sed -n '2s/^tag=//p' "$body")
      is_hc_repo "$repo" || die "repo"
      is_hc_tag "$tag" || die "tag"
      hc_tag_allowed "$tag" || die "tag"
      printf 'repo=%s\ntag=%s\n' "$repo" "$tag" | cmp -s - "$body" || die "body"
      hc_tags_report "$repo" "$tag"
    else
      die "hotclone-tags"
    fi
    ;;
  hotclone-install)
    # pinned <tag> <commit>: default repo. signed <tag>: HMAC, then
    # exactly "repo=<url>\ncommit=<sha>\ntag=<tag>\n".
    # The commit is an equality check against a fresh `git ls-remote` of that
    # tag. It is not a ref the caller can check out. A mismatch is "tag moved"
    # and nothing is cloned. Git failure fails closed.
    [[ "$1" == pinned || "$1" == signed ]] || die "install form"
    if [[ "$1" == pinned ]]; then
      [[ $# -eq 3 ]] || die "hotclone-install"
      is_hc_tag "$2" || die "tag"
      hc_tag_allowed "$2" || die "tag"
      is_hc_commit "$3" || die "commit"
      hc_install_resolved "$HC_DEFAULT_REPO" "$2" "$3"
    else
      [[ $# -eq 2 ]] || die "hotclone-install"
      is_hc_tag "$2" || die "tag"
      hc_tag_allowed "$2" || die "tag"
      tag="$2"
      hc_tmpfile raw
      hc_tmpfile body
      head -c 1025 > "$raw"
      [[ -s "$raw" ]] || die "empty"
      [[ "$(wc -c < "$raw")" -le 1024 ]] || die "too large"
      verify_update_hmac "$raw" "$body"
      [[ "$(wc -l < "$body")" -eq 3 ]] || die "body"
      repo=$(sed -n '1s/^repo=//p' "$body")
      commit=$(sed -n '2s/^commit=//p' "$body")
      body_tag=$(sed -n '3s/^tag=//p' "$body")
      is_hc_repo "$repo" || die "repo"
      is_hc_commit "$commit" || die "commit"
      is_hc_tag "$body_tag" || die "tag"
      hc_tag_allowed "$body_tag" || die "tag"
      [[ "$body_tag" == "$tag" ]] || die "tag"
      printf 'repo=%s\ncommit=%s\ntag=%s\n' "$repo" "$commit" "$tag" | cmp -s - "$body" || die "body"
      hc_install_resolved "$repo" "$tag" "$commit"
    fi
    ;;
  hotclone-repair)
    [[ $# -eq 0 ]] || die "hotclone-repair"
    [[ -f "$HC_SOURCE_FILE" && -d "$HC_CHECKOUT" ]] || die "no recorded checkout; install again"
    assert_not_symlink "$HC_SHARE"
    assert_not_symlink "$HC_CHECKOUT"
    want=$(hc_source_field commit)
    is_hc_commit "$want" || die "recorded commit"
    [[ "$(git -C "$HC_CHECKOUT" rev-parse HEAD 2>/dev/null)" == "$want" ]] || die "checkout does not match the recorded commit"
    git -C "$HC_CHECKOUT" diff --quiet HEAD -- 2>/dev/null || die "checkout has local changes"
    [[ -f "$HC_CHECKOUT/repair.sh" && ! -L "$HC_CHECKOUT/repair.sh" ]] || die "checkout is missing repair.sh"
    hc_busy && die "busy"
    hc_heavy_busy && die "busy"
    sh "$HC_CHECKOUT/repair.sh"
    rc=$?
    [[ $rc -eq 0 ]] || exit "$rc"
    install -d -o root -g root -m 700 "$HC_STATE" "$HC_STATE/jobs" || hc_fail "install -d"
    echo "installed=yes"
    echo "version=$(hc_version)"
    ;;
  hotclone-uninstall)
    # Clone disks and job logs under HC_STATE are kept.
    [[ $# -eq 0 ]] || die "hotclone-uninstall"
    hc_busy && die "busy"
    hc_heavy_busy && die "busy"
    if [[ -f "$HC_CHECKOUT/uninstall.sh" && ! -L "$HC_CHECKOUT/uninstall.sh" && ! -L "$HC_CHECKOUT" ]]; then
      sh "$HC_CHECKOUT/uninstall.sh"
      rc=$?
      [[ $rc -eq 0 ]] || exit "$rc"
    else
      # No checkout. Nodes.pm must stop loading the module before the module goes,
      # or pvedaemon fails on its next start.
      unpatched=yes
      if grep -qF '# BEGIN hotclone-' "$HC_NODES_PM" 2>/dev/null; then
        cp -p -- "$HC_NODES_PM" "$HC_NODES_PM.lux-hotclone.bak" || hc_fail "backup Nodes.pm"
        if ! hc_py unpatch-nodes "$HC_NODES_PM" >/dev/null || ! perl -c "$HC_NODES_PM" >/dev/null 2>&1; then
          mv -f -- "$HC_NODES_PM.lux-hotclone.bak" "$HC_NODES_PM"
          unpatched=no
        else
          rm -f -- "$HC_NODES_PM.lux-hotclone.bak"
        fi
      elif grep -qF 'PVE::API2::HotClone' "$HC_NODES_PM" 2>/dev/null; then
        unpatched=no
      fi
      rm -f -- "$HC_BIN"
      rm -rf -- "$HC_PREFIX"
      if [[ "$unpatched" == yes ]]; then
        rm -f -- "$HC_PM"
        systemctl restart pvedaemon pveproxy || hc_fail "could not restart pvedaemon and pveproxy"
      else
        echo "registered=left"
      fi
    fi
    rm -rf -- "$HC_SHARE"
    echo "installed=no"
    ;;
  hotclone-facts)
    [[ $# -eq 1 ]] || die "hotclone-facts"
    is_range_id "$1" || die "range"
    hc_py facts "$1"
    ;;
  hotclone-target-probe)
    [[ $# -eq 2 ]] || die "hotclone-target-probe"
    is_range_id "$1" || die "range"
    is_range_number "$2" || die "range number"
    n=$((10#$2))
    node=$(hostname -s)
    # pool_read=failed: the pool may hold anything. It is not an empty pool.
    pool=$(hc_py pool-state "$1") || pool=$'pool=no\npool_read=failed\npool_vms=\npool_other=0'
    bridge_vmbr=no; [[ -e "/sys/class/net/vmbr$((1000 + n))" ]] && bridge_vmbr=yes
    bridge_sdn=no; [[ -e "/sys/class/net/r$n" ]] && bridge_sdn=yes
    mem=$(awk '/^MemAvailable:/ { printf "%d", $2 / 1024 }' /proc/meminfo 2>/dev/null)
    printf '%s\nbridge_vmbr=%s\nbridge_sdn=%s\nmem_available_mb=%s\nnode=%s\n' \
      "$pool" "$bridge_vmbr" "$bridge_sdn" "${mem:-0}" "$node"
    ;;
  hotclone-clone-start)
    # stdin: the plan draft. The helper picks the target VMIDs, the pool, and the
    # mode, then runs `hotclone clone` as a transient unit that outlives SSH.
    [[ $# -eq 3 ]] || die "hotclone-clone-start"
    is_uuid "$1" || die "uuid"
    is_range_id "$2" || die "source range"
    is_range_id "$3" || die "target range"
    [[ "$2" != "$3" ]] || die "source and target must differ"
    job="$1"
    hc_tmpfile draft
    head -c 262145 > "$draft"
    [[ -s "$draft" ]] || die "empty plan"
    [[ "$(wc -c < "$draft")" -le 262144 ]] || die "plan too large"
    node=$(hostname -s)
    is_node "$node" || hc_fail "hostname"
    hc_start_lock "$job"
    hc_py validate-draft "$draft" "$2" "$3" "$node" || exit 2
    [[ -x "$HC_BIN" ]] || die "not installed"
    dir="$HC_STATE/jobs/$job"
    [[ ! -e "$dir" && ! -L "$dir" ]] || die "job exists"
    hc_state_init
    mkdir -m 700 -- "$dir" 2>/dev/null || die "job exists"
    : > "$dir/start" || { rm -rf -- "$dir"; hc_fail "write start"; }
    exec 8>"$HC_LOCK.alloc" || hc_fail "lock"
    flock -w 60 8 || hc_fail "allocation lock"
    vmids=$(hc_py allocate "$draft" "$3" "$dir" "$HC_VMID_MIN" "$HC_VMID_MAX") || { rm -rf -- "$dir"; exit 3; }
    printf '%s\n' \
      '#!/bin/bash' \
      "dir=$dir" \
      'exec >>"$dir/clone.out" 2>&1' \
      "exec 9>$HC_LOCK" \
      'if ! flock -n 9; then echo "waiting for the host clone lock"; flock 9; fi' \
      "$HC_BIN"' clone --plan "$dir/plan.json" --mode instant --json' \
      'rc=$?' \
      'printf "%s\n" "$rc" > "$dir/exit.tmp" && mv -f "$dir/exit.tmp" "$dir/exit"' \
      > "$dir/run.sh" || { rm -rf -- "$dir"; hc_fail "write run.sh"; }
    chmod 700 "$dir/run.sh"
    if ! systemd-run --quiet --unit="lux-hotclone-$job" --collect /bin/bash "$dir/run.sh"; then
      # Without a clear "no unit" the job record stays, so the job is not taken for one that never ran.
      unit=$(systemctl show -p ActiveState --value "lux-hotclone-$job.service" 2>/dev/null) || unit=""
      [[ "$unit" == inactive || "$unit" == failed ]] && rm -rf -- "$dir"
      hc_fail "systemd-run"
    fi
    flock -u 8
    echo "started"
    echo "vmids=$vmids"
    ;;
  hotclone-clone-status)
    [[ $# -eq 2 ]] || die "hotclone-clone-status"
    is_uuid "$1" || die "uuid"
    [[ "$2" =~ ^[0-9]{1,12}$ ]] || die "offset"
    dir="$HC_STATE/jobs/$1"
    # startup=tracked: this helper can tell a job that is starting from one that ended.
    hc_job_state "$1"
    if [[ "$HC_JOB_STATE" == missing ]]; then
      printf 'startup=tracked\nstate=missing\nrc=-\nbytes=0\n---\n'
      exit 0
    fi
    out="$dir/clone.out"
    bytes=0
    [[ -f "$out" ]] && bytes=$(stat -c %s -- "$out")
    printf 'startup=tracked\nstate=%s\nrc=%s\nbytes=%s\n---\n' "$HC_JOB_STATE" "$HC_JOB_RC" "$bytes"
    off=$((10#$2))
    if [[ -f "$out" && "$off" -lt "$bytes" ]]; then
      tail -c +"$((off + 1))" -- "$out" | head -c 65536
    fi
    ;;
  hotclone-source-clone-start)
    # Full-clones eligible VMs from an existing range into non-band VMIDs (100..799999)
    # in a fresh HC* source pool. Never uses instant mode so the new source has no
    # backing chain back to the original range.
    [[ $# -eq 3 ]] || die "hotclone-source-clone-start"
    is_uuid "$1" || die "uuid"
    is_range_id "$2" || die "source range"
    is_hc_source_range_id "$3" || die "target source range"
    [[ "$2" != "$3" ]] || die "source and target must differ"
    job="$1"
    hc_tmpfile draft
    head -c 262145 > "$draft"
    [[ -s "$draft" ]] || die "empty plan"
    [[ "$(wc -c < "$draft")" -le 262144 ]] || die "plan too large"
    node=$(hostname -s)
    is_node "$node" || hc_fail "hostname"
    hc_start_lock "$job"
    hc_py validate-source-draft "$draft" "$2" "$3" "$node" || exit 2
    hc_state_init
    dir="$HC_STATE/jobs/$job"
    [[ ! -e "$dir" && ! -L "$dir" ]] || die "job exists"
    mkdir -m 700 -- "$dir" 2>/dev/null || die "job exists"
    : > "$dir/start" || { rm -rf -- "$dir"; hc_fail "write start"; }
    exec 8>"$HC_LOCK.alloc" || hc_fail "lock"
    flock -w 60 8 || hc_fail "allocation lock"
    vmids=$(hc_py allocate-source "$draft" "$2" "$3" "$dir" "$HC_VMID_MIN") || { rm -rf -- "$dir"; exit 3; }
    cat >"$dir/source-clone.py" <<'LUX_SC_PY'
import json, os, re, subprocess, sys, time

FILE_STORAGE_TYPES = ("dir", "cifs", "nfs")
SOURCE_RANGE_RE = re.compile(r"^HC[0-9A-Z]{6}$")

def run(argv, timeout, stdin=None):
    try:
        r = subprocess.run(argv, input=stdin, capture_output=True, text=True, timeout=timeout)
        return r.returncode, r.stdout, r.stderr
    except subprocess.TimeoutExpired:
        return 124, "", "command timed out"

def guest_port(vmid):
    # "on" when the guest has opened the virtio-serial agent port, "off" when
    # it has not, "" when the monitor output does not say. This does not send
    # a guest-agent command.
    rc, out, err = run(["qm", "monitor", str(vmid)], 20, stdin="info qtree\n")
    if rc not in (0, 124):
        return ""
    lines = (out + "\n" + err).splitlines()
    for i, line in enumerate(lines):
        if "org.qemu.guest_agent.0" not in line:
            continue
        window = "\n".join(lines[i:i + 4])
        match = re.search(r"guest (on|off)", window)
        if match:
            return match.group(1)
    return ""

load_state = {}

def guest_load(vmid, mem_bytes):
    # ratio of guest RSS to configured RAM, seconds the disk has stayed quiet
    # while that ratio is high, and current read bytes/sec. A missing pid
    # reads as not booted. LUX_SC_STAT_DIR is a test seam.
    stat_dir = os.environ.get("LUX_SC_STAT_DIR")
    if stat_dir:
        try:
            raw = open(os.path.join(stat_dir, str(vmid)), encoding="utf-8").read().split()
            return float(raw[0]), float(raw[1]), float(raw[2])
        except Exception:
            return 0.0, 0.0, 0.0
    try:
        pid = int(open("/run/qemu-server/%d.pid" % vmid, encoding="utf-8").read().strip())
    except Exception:
        return 0.0, 0.0, 0.0
    rss = 0
    read_b = 0
    try:
        for line in open("/proc/%d/status" % pid, encoding="utf-8", errors="replace"):
            if line.startswith("VmRSS:"):
                rss = int(line.split()[1]) * 1024
                break
        for line in open("/proc/%d/io" % pid, encoding="utf-8", errors="replace"):
            if line.startswith("read_bytes:"):
                read_b = int(line.split()[1])
                break
    except Exception:
        return 0.0, 0.0, 0.0
    now = time.monotonic()
    prev = load_state.get(vmid)
    idle = 0.0
    bps = 0.0
    ratio = (float(rss) / float(mem_bytes)) if mem_bytes else 0.0
    if prev is not None:
        dt = max(0.001, now - prev[0])
        bps = max(0.0, float(read_b - prev[1])) / dt
        if ratio >= 0.85 and bps < 1000000.0:
            idle = prev[2] + dt
    load_state[vmid] = (now, read_b, idle)
    return ratio, idle, bps

def vm_memory_bytes(vmid):
    rc, out, _ = run(["qm", "config", str(vmid)], 15)
    if rc != 0:
        return 0
    for line in out.splitlines():
        if line.startswith("memory:"):
            try:
                return int(line.split(":", 1)[1].strip()) * 1024 * 1024
            except ValueError:
                return 0
    return 0

def destroy_all(vmids):
    for vmid in reversed(vmids):
        run(["qm", "stop", str(vmid), "--timeout", "30"], 60)
        run(["qm", "destroy", str(vmid), "--purge", "--destroy-unreferenced-disks", "1"], 180)

def format_nic(nic):
    parts = ["%s=%s" % (nic["model"], nic["mac"]), "bridge=%s" % nic["bridge"]]
    if "tag" in nic:
        parts.append("tag=%d" % int(nic["tag"]))
    return ",".join(parts)

def main():
    plan = json.load(open(sys.argv[1], encoding="utf-8"))
    if plan.get("kind") != "source_convert" or not SOURCE_RANGE_RE.match(str(plan.get("target_range") or "")):
        print("invalid source conversion plan", flush=True)
        sys.exit(2)
    storage_type = str(plan.get("storage_type") or "")
    targets = plan.get("targets") or []
    created, results = [], []
    failed = False
    for target in targets:
        src = int(target["source_vmid"])
        tgt = int(target["target_vmid"])
        if not (100 <= tgt < 800000):
            print("target VMID %d outside non-band range" % tgt, flush=True)
            failed = True
            break
        name = str(target["name"])
        pool = str(target["pool"])
        storage = str(target["storage"])
        desc = str(target.get("description") or "")
        nets = target.get("net") or []
        t0 = time.monotonic()
        print("Full-cloning VM %d -> %d (%s) onto %s..." % (src, tgt, name, storage), flush=True)
        clone_argv = [
            "qm", "clone", str(src), str(tgt),
            "--full", "1", "--name", name, "--pool", pool, "--storage", storage,
        ]
        if storage_type in FILE_STORAGE_TYPES:
            clone_argv.extend(["--format", "qcow2"])
        rc, _, err = run(clone_argv, 3600)
        if rc != 0:
            msg = (err.strip() or ("qm clone exited %d" % rc))[:300]
            print("Failed to clone VM %d -> %d: %s" % (src, tgt, msg), flush=True)
            results.append({"source_vmid": src, "target_vmid": tgt, "name": name, "ok": False,
                            "elapsed_ms": int((time.monotonic() - t0) * 1000), "error": msg})
            failed = True
            break
        created.append(tgt)
        set_argv = ["qm", "set", str(tgt), "--onboot", "1"]
        if desc:
            set_argv.append("--description=" + desc)
        for idx, nic in enumerate(nets):
            set_argv.extend(["--net%d" % idx, format_nic(nic)])
        # Remove any extra NICs present on the source that are not in the plan.
        rc_cfg, cfg_out, _ = run(["qm", "config", str(tgt)], 30)
        if rc_cfg == 0:
            extra = []
            for line in cfg_out.splitlines():
                m = re.match(r"^net([0-9]+):", line)
                if m and int(m.group(1)) >= len(nets):
                    extra.append("net" + m.group(1))
            if extra:
                set_argv.extend(["--delete", ",".join(sorted(extra))])
        rc, _, err = run(set_argv, 120)
        if rc != 0:
            msg = (err.strip() or ("qm set exited %d" % rc))[:300]
            print("Failed to configure VM %d: %s" % (tgt, msg), flush=True)
            results.append({"source_vmid": src, "target_vmid": tgt, "name": name, "ok": False,
                            "elapsed_ms": int((time.monotonic() - t0) * 1000), "error": msg})
            failed = True
            break
        elapsed = int((time.monotonic() - t0) * 1000)
        print("Cloned VM %d (%s) in %dms." % (tgt, name, elapsed), flush=True)
        results.append({"source_vmid": src, "target_vmid": tgt, "name": name, "ok": True,
                        "elapsed_ms": elapsed, "error": None})

    if not failed and created:
        # Boot one VM at a time. Four Windows guests booting together on the
        # clone storage keep Windows 11 busy past the moment qemu-ga 106 stops
        # retrying the virtio-serial port, and the port then stays closed after
        # the guest is idle. A reset during that first boot just repeats it.
        print("Starting %d cloned VM(s) one at a time." % len(created), flush=True)
        agent_wait_s = 900
        agent_poll_s = 3
        idle_need_s = 60
        # Disk-quiet can happen before qemu-ga opens the virtio port. A reset
        # then leaves the port closed for the rest of that boot. Wait out a
        # full first boot before resetting, and cold-start once if reset fails.
        min_boot_s = 240
        reset_grace_s = 240
        for row in results:
            if not row["ok"]:
                continue
            tgt = row["target_vmid"]
            name = row["name"]
            rc, _, err = run(["qm", "start", str(tgt)], 180)
            if rc != 0:
                msg = (err.strip() or ("qm start exited %d" % rc))[:300]
                print("Failed to start VM %d: %s" % (tgt, msg), flush=True)
                row["ok"] = False
                row["error"] = msg
                failed = True
                break
            print("Started VM %d (%s). Waiting for its QEMU guest agent." % (tgt, name), flush=True)
            mem_bytes = vm_memory_bytes(tgt)
            started_wait = time.monotonic()
            deadline = started_wait + agent_wait_s
            warned_slow = False
            rebooted = False
            cold_started = False
            reset_at = 0.0
            ready = False
            while time.monotonic() < deadline:
                rc_st, st_out, _ = run(["qm", "status", str(tgt)], 15)
                if rc_st == 0 and "status: stopped" in st_out:
                    row["ok"] = False
                    row["error"] = "VM stopped before the QEMU guest agent responded"
                    print("VM %d (%s) stopped before the guest agent responded." % (tgt, name), flush=True)
                    failed = True
                    break
                port = guest_port(tgt)
                if port != "off":
                    rc, _, _ = run(["qm", "guest", "cmd", str(tgt), "ping"], 10)
                    if rc != 0:
                        rc, _, _ = run(["qm", "guest", "cmd", str(tgt), "ping"], 10)
                    if rc == 0:
                        print("Guest agent ready on VM %d (%s)." % (tgt, name), flush=True)
                        ready = True
                        break
                ratio, idle_s, bps = guest_load(tgt, mem_bytes)
                settled = ratio >= 0.85 and idle_s >= idle_need_s and bps < 1000000.0
                elapsed = time.monotonic() - started_wait
                if (not rebooted) and port == "off" and elapsed >= min_boot_s and settled:
                    print("Resetting VM %d (%s) once. The first boot finished and the guest agent port is still closed." % (tgt, name), flush=True)
                    rc_r, _, err_r = run(["qm", "reset", str(tgt)], 60)
                    rebooted = True
                    reset_at = time.monotonic()
                    load_state.pop(tgt, None)
                    deadline = max(deadline, time.monotonic() + reset_grace_s)
                    if rc_r != 0:
                        print("Failed to reset VM %d: %s" % (tgt, (err_r.strip() or ("qm reset exited %d" % rc_r))[:200]), flush=True)
                elif rebooted and (not cold_started) and port == "off" and settled and (time.monotonic() - reset_at) >= min_boot_s:
                    print("Cold-starting VM %d (%s) once. The guest agent port stayed closed after the reset." % (tgt, name), flush=True)
                    run(["qm", "stop", str(tgt), "--timeout", "60"], 90)
                    rc_s, _, err_s = run(["qm", "start", str(tgt)], 180)
                    cold_started = True
                    load_state.pop(tgt, None)
                    deadline = max(deadline, time.monotonic() + reset_grace_s)
                    if rc_s != 0:
                        print("Failed to start VM %d: %s" % (tgt, (err_s.strip() or ("qm start exited %d" % rc_s))[:200]), flush=True)
                if not warned_slow and time.monotonic() - started_wait >= 360:
                    print("Still waiting for QEMU guest agent; Windows guests can take longer than 360s to answer.", flush=True)
                    warned_slow = True
                time.sleep(agent_poll_s)
            if failed:
                break
            if not ready:
                row["ok"] = False
                row["error"] = "QEMU guest agent did not respond within %ds" % agent_wait_s
                print("Timed out waiting for guest agent on VM %d (%s)." % (tgt, name), flush=True)
                failed = True
                break

    if failed:
        if created:
            print("Rolling back %d cloned VM(s)..." % len(created), flush=True)
            destroy_all(created)
        print(json.dumps(results, indent=2), flush=True)
        sys.exit(1)

    print(json.dumps(results, indent=2), flush=True)

if __name__ == "__main__":
    main()
LUX_SC_PY
    chmod 600 "$dir/source-clone.py"
    printf '%s\n' \
      '#!/bin/bash' \
      "dir=$dir" \
      'exec >>"$dir/clone.out" 2>&1' \
      "exec 9>$HC_LOCK" \
      'if ! flock -n 9; then echo "waiting for the host clone lock"; flock 9; fi' \
      'python3 "$dir/source-clone.py" "$dir/plan.json"' \
      'rc=$?' \
      'printf "%s\n" "$rc" > "$dir/exit.tmp" && mv -f "$dir/exit.tmp" "$dir/exit"' \
      > "$dir/run.sh" || { rm -rf -- "$dir"; hc_fail "write run.sh"; }
    chmod 700 "$dir/run.sh"
    if ! systemd-run --quiet --unit="lux-hotclone-$job" --collect /bin/bash "$dir/run.sh"; then
      # Without a clear "no unit" the job record stays, so the job is not taken for one that never ran.
      unit=$(systemctl show -p ActiveState --value "lux-hotclone-$job.service" 2>/dev/null) || unit=""
      [[ "$unit" == inactive || "$unit" == failed ]] && rm -rf -- "$dir"
      hc_fail "systemd-run"
    fi
    flock -u 8
    echo "started"
    echo "vmids=$vmids"
    ;;
  hotclone-source-cleanup)
    [[ $# -eq 3 ]] || die "hotclone-source-cleanup"
    is_uuid "$1" || die "uuid"
    is_hc_source_range_id "$2" || die "target source range"
    is_vmid_csv "$3" || die "vmids"
    IFS=, read -r -a vmids <<< "$3"
    for v in "${vmids[@]}"; do
      is_non_band_vmid "$v" || die "VMID $v must be in 100-$((HC_VMID_MIN - 1))"
    done
    hc_py verify-source-job "$HC_STATE/jobs/$1" "$2" "$3" "$HC_VMID_MIN" || exit 2
    exec 7>"$HC_LOCK.start-$1" || hc_fail "start lock"
    flock -n 7 || die "busy"
    hc_idle || die "busy"
    hc_py job-cleanup "$HC_STATE/jobs/$1" "$2" "$HC_BIN" "$HC_VMID_MIN" "$HC_VMID_MAX" "$3"
    ;;
  hotclone-source-guest-exec)
    # stdin: the script. Runs through the QEMU guest agent only for an active,
    # unfinalized source conversion job targeting an HC* range's non-band VMs.
    [[ $# -eq 5 ]] || die "hotclone-source-guest-exec"
    is_uuid "$1" || die "uuid"
    is_hc_source_range_id "$2" || die "target source range"
    is_non_band_vmid "$3" || die "vmid must be in 100-$((HC_VMID_MIN - 1))"
    [[ "$4" == sh || "$4" == powershell ]] || die "shell"
    [[ "$5" =~ ^[0-9]{1,3}$ ]] || die "timeout"
    t=$((10#$5))
    [[ "$t" -ge 10 && "$t" -le 600 ]] || die "timeout must be 10-600"
    hc_tmpfile script
    hc_tmpfile result
    hc_tmpfile errors
    head -c 16385 > "$script"
    [[ -s "$script" ]] || die "empty script"
    size=$(wc -c < "$script")
    [[ "$size" -le 16384 ]] || die "script too large"
    [[ "$(tr -d '\000' < "$script" | wc -c)" -eq "$size" ]] || die "script contains NUL"
    hc_py verify-source-job "$HC_STATE/jobs/$1" "$2" "$3" "$HC_VMID_MIN" || exit 2
    hc_in_pool "$2" "$3" || die "VM $3 is not in pool $2"
    conf=$(hc_conf_path "$3") || die "VM $3 config not found"
    name=$(sed -n '/^\[/q; s/^name: *//p' "$conf" | head -n 1)
    [[ "$name" == "$2-"* ]] || die "VM $3 is not named $2-*"
    qm status "$3" 2>/dev/null | grep -qx 'status: running' || die "VM $3 is not running"
    if [[ "$4" == sh ]]; then
      guest=(sh -s)
    else
      guest=(powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -Command
        '& ([scriptblock]::Create([Console]::In.ReadToEnd())); exit $LASTEXITCODE')
    fi
    timeout "$((t + 30))" qm guest exec "$3" --timeout "$t" --pass-stdin 1 -- "${guest[@]}" \
      < "$script" > "$result" 2> "$errors"
    rc=$?
    if [[ $rc -ne 0 && ! -s "$result" ]]; then
      head -c 2000 "$errors" >&2
      hc_fail "qm guest exec $3 exited $rc"
    fi
    hc_py exec-json "$result"
    ;;
  hotclone-source-guest-addrs)
    [[ $# -eq 3 ]] || die "hotclone-source-guest-addrs"
    is_uuid "$1" || die "uuid"
    is_hc_source_range_id "$2" || die "target source range"
    is_vmid_csv "$3" || die "vmids"
    IFS=, read -r -a vmids <<< "$3"
    for v in "${vmids[@]}"; do
      is_non_band_vmid "$v" || die "VMID $v must be in 100-$((HC_VMID_MIN - 1))"
    done
    hc_py verify-source-job "$HC_STATE/jobs/$1" "$2" "$3" "$HC_VMID_MIN" || exit 2
    members=$(hc_py pool-vmids "$2") || die "pool $2 not found"
    for v in "${vmids[@]}"; do
      grep -qx -- "$v" <<< "$members" || die "VM $v is not in pool $2"
    done
    for v in "${vmids[@]}"; do
      if json=$(timeout 15 qm guest cmd "$v" network-get-interfaces 2>/dev/null) \
        && ips=$(printf '%s' "$json" | hc_py ipv4 2>/dev/null); then
        printf 'vmid=%s agent=ok ips=%s\n' "$v" "$ips"
      else
        printf 'vmid=%s agent=timeout ips=\n' "$v"
      fi
    done
    ;;
  hotclone-source-finalize)
    [[ $# -eq 2 ]] || die "hotclone-source-finalize"
    is_uuid "$1" || die "uuid"
    is_hc_source_range_id "$2" || die "target source range"
    hc_py finalize-source-job "$HC_STATE/jobs/$1" "$2" || exit 2
    ;;
  hotclone-ensure-storage-acl)
    # Checks and grants PVEDatastoreUser (Datastore.AllocateSpace + Datastore.Audit)
    # to hotclone@pam (and any privsep=1 API tokens) on Ludus/Proxmox VM storage pools
    # so Ludus deploys owned by `hotclone` never fail with 403 Datastore.AllocateSpace.
    [[ $# -eq 1 || $# -eq 2 ]] || die "hotclone-ensure-storage-acl"
    [[ "$1" == "hotclone" ]] || die "only hotclone is permitted"
    extra_storage="${2:-}"
    if [[ -n "$extra_storage" ]]; then
      [[ "$extra_storage" =~ ^[A-Za-z][A-Za-z0-9._-]{0,63}$ ]] || die "invalid storage id"
    fi
    python3 - "$extra_storage" <<'LUX_ACL_PY'
import json, os, re, subprocess, sys

STORAGE_RE = re.compile(r"^[A-Za-z][A-Za-z0-9._-]{0,63}$")
USERID = "hotclone@pam"

def run(argv):
    r = subprocess.run(argv, capture_output=True, text=True, timeout=30)
    return r.returncode, r.stdout, r.stderr

def run_json(argv):
    rc, out, _ = run(argv)
    if rc != 0 or not out.strip():
        return None
    try:
        return json.loads(out)
    except Exception:
        return None

def has_allocate_space(principal, pool):
    path = f"/storage/{pool}"
    data = run_json(["pveum", "user", "permissions", principal, "--path", path, "--output-format", "json"])
    if not isinstance(data, dict):
        return False
    perms = data.get(path)
    return isinstance(perms, dict) and bool(perms.get("Datastore.AllocateSpace"))

def collect_storages(extra):
    pools = []
    seen = set()
    def add(name):
        s = (name or "").strip().strip("'\"")
        if s and STORAGE_RE.match(s) and s not in seen:
            seen.add(s)
            pools.append(s)

    if extra:
        add(extra)

    cfg = "/opt/ludus/config.yml"
    if os.path.isfile(cfg) and not os.path.islink(cfg):
        try:
            with open(cfg, encoding="utf-8", errors="ignore") as f:
                for line in f:
                    m = re.match(r"^\s*proxmox_(?:vm|iso)_storage_pool\s*:\s*([^\s#]+)", line)
                    if m:
                        add(m.group(1))
        except Exception:
            pass

    rc, out, _ = run(["pvesm", "status", "--content", "images"])
    if rc == 0:
        for line in out.splitlines()[1:]:
            parts = line.split()
            if len(parts) >= 3 and parts[2].lower() == "active":
                add(parts[0])

    return pools

def main():
    extra = sys.argv[1] if len(sys.argv) > 1 else ""
    users = run_json(["pveum", "user", "list", "--output-format", "json"])
    if not isinstance(users, list):
        print("pveum user list failed", file=sys.stderr)
        sys.exit(1)
    user_row = next((u for u in users if isinstance(u, dict) and u.get("userid") == USERID), None)
    if not user_row:
        print("status=missing_user\nchecked=\ngranted=")
        return

    groups = run_json(["pveum", "group", "list", "--output-format", "json"])
    if isinstance(groups, list) and any(isinstance(g, dict) and g.get("groupid") == "ludus_users" for g in groups):
        existing_groups = str(user_row.get("groups") or "").split(",")
        if "ludus_users" not in existing_groups:
            run(["pveum", "user", "modify", USERID, "--groups", "ludus_users", "--append"])

    privsep_tokens = []
    tokens = run_json(["pveum", "user", "token", "list", USERID, "--output-format", "json"])
    if isinstance(tokens, list):
        for tok in tokens:
            if isinstance(tok, dict) and tok.get("privsep") and tok.get("tokenid"):
                tid = str(tok["tokenid"]).strip()
                if re.match(r"^[A-Za-z0-9._-]{1,64}$", tid):
                    privsep_tokens.append(f"{USERID}!{tid}")

    pools = collect_storages(extra)
    granted = []
    for pool in pools:
        path = f"/storage/{pool}"
        pool_granted = False
        if not has_allocate_space(USERID, pool):
            rc, _, err = run(["pveum", "acl", "modify", path, "--users", USERID, "--roles", "PVEDatastoreUser"])
            if rc != 0:
                print(f"pveum acl modify {path} for {USERID} failed: {err.strip()}", file=sys.stderr)
                sys.exit(1)
            pool_granted = True
        for tok in privsep_tokens:
            if not has_allocate_space(tok, pool):
                rc, _, err = run(["pveum", "acl", "modify", path, "--tokens", tok, "--roles", "PVEDatastoreUser"])
                if rc != 0:
                    print(f"pveum acl modify {path} for {tok} failed: {err.strip()}", file=sys.stderr)
                    sys.exit(1)
                pool_granted = True
        if pool_granted:
            granted.append(pool)

    print(f"status=ok\nchecked={','.join(pools)}\ngranted={','.join(granted)}")

if __name__ == "__main__":
    main()
LUX_ACL_PY
    ;;
  hotclone-cleanup)
    [[ $# -eq 2 ]] || die "hotclone-cleanup"
    is_range_id "$1" || die "range"
    is_vmid_csv "$2" || die "vmids"
    IFS=, read -r -a vmids <<< "$2"
    for v in "${vmids[@]}"; do
      is_hc_band "$v" || die "VMID $v is outside $HC_VMID_MIN-$HC_VMID_MAX"
    done
    hc_idle || die "busy"
    [[ -x "$HC_BIN" ]] || die "not installed"
    hc_py band-cleanup "$1" "$HC_BIN" "$2"
    ;;
  hotclone-job-cleanup)
    # Rollback of one clone job, instant or full. Takes no VMID: the job's own
    # plan.json names them, and each VM must still match that plan. With the start lock
    # held and no unit listed, the job does not run and cannot start.
    [[ $# -eq 2 ]] || die "hotclone-job-cleanup"
    is_uuid "$1" || die "uuid"
    is_range_id "$2" || die "range"
    exec 7>"$HC_LOCK.start-$1" || hc_fail "start lock"
    flock -n 7 || die "busy"
    hc_idle || die "busy"
    hc_py job-cleanup "$HC_STATE/jobs/$1" "$2" "$HC_BIN" "$HC_VMID_MIN" "$HC_VMID_MAX"
    ;;
  hotclone-guest-reboot)
    [[ $# -eq 3 ]] || die "hotclone-guest-reboot"
    is_range_id "$1" || die "range"
    is_hc_band "$2" || die "vmid must be in $HC_VMID_MIN-$HC_VMID_MAX"
    [[ "$3" =~ ^[0-9]{1,3}$ ]] || die "wait"
    wait_s=$((10#$3))
    [[ "$wait_s" -ge 30 && "$wait_s" -le 600 ]] || die "wait must be 30-600"
    hc_in_pool "$1" "$2" || die "VM $2 is not in pool $1"
    method=reboot
    if ! qm reboot "$2" --timeout 120 >/dev/null 2>&1; then
      method=stopstart
      qm stop "$2" --timeout 60 >/dev/null 2>&1
      qm start "$2" >/dev/null 2>&1 || hc_fail "qm start $2 failed"
    fi
    agent=timeout
    deadline=$((SECONDS + wait_s))
    while [[ $SECONDS -lt $deadline ]]; do
      if timeout 10 qm guest cmd "$2" ping >/dev/null 2>&1; then
        agent=ok
        break
      fi
      sleep 3
    done
    macs=""
    if [[ "$agent" == ok ]]; then
      macs=$(timeout 15 qm guest cmd "$2" network-get-interfaces 2>/dev/null | hc_py macs 2>/dev/null)
    fi
    printf 'reboot=%s\nagent=%s\nmacs=%s\n' "$method" "$agent" "$macs"
    ;;
  hotclone-guest-exec)
    # stdin: the script. Runs through the QEMU guest agent of a Hot Clone target
    # only (band and pool), so it cannot reach a source VM.
    [[ $# -eq 4 ]] || die "hotclone-guest-exec"
    is_range_id "$1" || die "range"
    is_hc_band "$2" || die "vmid must be in $HC_VMID_MIN-$HC_VMID_MAX"
    [[ "$3" == sh || "$3" == powershell ]] || die "shell"
    [[ "$4" =~ ^[0-9]{1,3}$ ]] || die "timeout"
    t=$((10#$4))
    [[ "$t" -ge 10 && "$t" -le 600 ]] || die "timeout must be 10-600"
    hc_tmpfile script
    hc_tmpfile result
    hc_tmpfile errors
    head -c 16385 > "$script"
    [[ -s "$script" ]] || die "empty script"
    size=$(wc -c < "$script")
    [[ "$size" -le 16384 ]] || die "script too large"
    [[ "$(tr -d '\000' < "$script" | wc -c)" -eq "$size" ]] || die "script contains NUL"
    hc_in_pool "$1" "$2" || die "VM $2 is not in pool $1"
    qm status "$2" 2>/dev/null | grep -qx 'status: running' || die "VM $2 is not running"
    if [[ "$3" == sh ]]; then
      guest=(sh -s)
    else
      # The whole script is read first and run as one script block. `-Command -`
      # runs stdin line by line and stops at a multi-line statement.
      guest=(powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -Command
        '& ([scriptblock]::Create([Console]::In.ReadToEnd())); exit $LASTEXITCODE')
    fi
    timeout "$((t + 30))" qm guest exec "$2" --timeout "$t" --pass-stdin 1 -- "${guest[@]}" \
      < "$script" > "$result" 2> "$errors"
    rc=$?
    if [[ $rc -ne 0 && ! -s "$result" ]]; then
      head -c 2000 "$errors" >&2
      hc_fail "qm guest exec $2 exited $rc"
    fi
    hc_py exec-json "$result"
    ;;
  hotclone-guest-addrs)
    [[ $# -eq 2 ]] || die "hotclone-guest-addrs"
    is_range_id "$1" || die "range"
    is_vmid_csv "$2" || die "vmids"
    IFS=, read -r -a vmids <<< "$2"
    for v in "${vmids[@]}"; do
      is_hc_band "$v" || die "VMID $v is outside $HC_VMID_MIN-$HC_VMID_MAX"
    done
    members=$(hc_py pool-vmids "$1") || die "pool $1 not found"
    for v in "${vmids[@]}"; do
      grep -qx -- "$v" <<< "$members" || die "VM $v is not in pool $1"
    done
    for v in "${vmids[@]}"; do
      if json=$(timeout 15 qm guest cmd "$v" network-get-interfaces 2>/dev/null) \
        && ips=$(printf '%s' "$json" | hc_py ipv4 2>/dev/null); then
        printf 'vmid=%s agent=ok ips=%s\n' "$v" "$ips"
      else
        printf 'vmid=%s agent=timeout ips=\n' "$v"
      fi
    done
    ;;
  hotclone-dependents)
    [[ $# -eq 1 ]] || die "hotclone-dependents"
    is_vmid_csv "$1" || die "vmids"
    hc_py dependents "$1"
    ;;
  hotclone-onboot)
    [[ $# -eq 1 ]] || die "hotclone-onboot"
    is_vmid_csv "$1" || die "vmids"
    IFS=, read -r -a vmids <<< "$1"
    for v in "${vmids[@]}"; do
      qm config "$v" >/dev/null 2>&1 || die "VM $v"
      qm set "$v" --onboot 1 >/dev/null || die "onboot $v"
    done
    echo "onboot=${#vmids[@]}"
    ;;
  hotclone-source-heal)
    [[ $# -eq 1 ]] || die "hotclone-source-heal"
    is_range_id "$1" || die "range"
    hc_busy && die "busy"
    members=$(hc_py pool-vmids "$1") || die "pool $1 not found"
    while read -r v; do
      is_vmid "$v" || continue
      st=$(qm status "$v" --verbose 2>/dev/null | sed -n 's/^qmpstatus: *//p' | head -n 1 | tr -cd 'a-z-')
      action=none
      if [[ "$st" == paused ]]; then
        if qm resume "$v" >/dev/null 2>&1; then action=resumed; else action=failed; fi
      fi
      printf 'vmid=%s status=%s action=%s\n' "$v" "${st:-unknown}" "$action"
    done <<< "$members"
    ;;
  hotclone-source-gc)
    # Deletes the leftover disk files of deleted source VMs. Refuses a VMID that
    # still has a config, that a clone still depends on, or whose image directory
    # holds none of that VM's qcow2 disks.
    [[ $# -eq 1 ]] || die "hotclone-source-gc"
    is_vmid_csv "$1" || die "vmids"
    hc_py gc "$1"
    ;;
  hotclone-convert-efi)
    # Converts raw efidisk0 on an HC* source VM to qcow2 on an active file
    # storage (stopping and restarting the VM around qm move-disk).
    [[ $# -eq 3 ]] || die "hotclone-convert-efi"
    is_hc_source_range_id "$1" || die "source range"
    is_non_band_vmid "$2" || die "vmid outside 100-799999"
    [[ "$3" =~ ^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$ ]] || die "storage"
    hc_idle || die "busy"
    hc_py convert-efi "$1" "$2" "$3"
    ;;
  goad-clone-workspace)
    [[ $# -eq 9 ]] || die "goad-clone-workspace"
    goad="$1"; src_inst="$2"; dst_inst="$3"; dst_user="$4"
    src_range="$5"; dst_range="$6"; src_oct="$7"; dst_oct="$8"; job="$9"
    is_goad_root "$goad" || die "goad path"
    is_goad_instance "$src_inst" || die "source instance"
    is_goad_instance "$dst_inst" || die "destination instance"
    [[ "$src_inst" != "$dst_inst" ]] || die "instances must differ"
    is_range_id "$src_range" || die "source range"
    is_range_id "$dst_range" || die "destination range"
    is_octet "$src_oct" || die "source octet"
    is_octet "$dst_oct" || die "destination octet"
    is_uuid "$job" || die "uuid"
    reject_system_account "$dst_user"
    ws="$goad/workspace"
    src="$ws/$src_inst"
    dst="$ws/$dst_inst"
    [[ -d "$src" ]] || die "missing $src"
    assert_not_symlink "$src"
    [[ -f "$src/instance.json" && ! -L "$src/instance.json" ]] || die "no instance.json in $src"
    realpath_under "$src" "$ws" >/dev/null
    [[ ! -e "$dst" && ! -L "$dst" ]] || die "$dst exists"
    realpath_under "$dst" "$ws" >/dev/null
    if ! cp -a --no-dereference -- "$src" "$dst"; then
      rm -rf -- "$dst"
      hc_fail "copy failed"
    fi
    if ! rewritten=$(hc_py workspace-rewrite "$dst" "$src_range" "$dst_range" "$src_inst" "$dst_inst" "$src_oct" "$dst_oct" "$job"); then
      rm -rf -- "$dst"
      exit 3
    fi
    if ! chown -R "$dst_user:$dst_user" -- "$dst"; then
      rm -rf -- "$dst"
      hc_fail "chown failed"
    fi
    echo "instance=$dst_inst"
    echo "files_rewritten=$rewritten"
    ;;
  goad-remove-workspace)
    # Only a workspace this job created: .lux-hotclone must hold the job UUID.
    [[ $# -eq 3 ]] || die "goad-remove-workspace"
    is_goad_root "$1" || die "goad path"
    is_goad_instance "$2" || die "instance"
    is_uuid "$3" || die "uuid"
    ws="$1/workspace"
    dest="$ws/$2"
    [[ -d "$dest" ]] || die "missing $dest"
    assert_not_symlink "$dest"
    marker="$dest/.lux-hotclone"
    [[ -f "$marker" && ! -L "$marker" ]] || die "no Hot Clone marker in $dest"
    [[ "$(head -c 64 "$marker")" == "$3" ]] || die "Hot Clone marker belongs to another job"
    real=$(realpath_under "$dest" "$ws") || exit 2
    rm -rf -- "$real"
    echo "removed=yes"
    ;;
  "")
    die "missing operation"
    ;;
  *)
    die "operation not allowed: $op"
    ;;
esac
