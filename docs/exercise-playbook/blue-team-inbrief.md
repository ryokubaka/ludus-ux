# Operation IRON WATER — Blue Team In-Brief

> **DISTRIBUTION:** Approved for all Blue Team participants.  
> **CLASSIFICATION:** Exercise Simulation Only — *Meridian Municipal Water Authority* (`meow.local`).

---

## 1. Operational Scenario

Welcome to the **Meridian Municipal Water Authority (MMWA)** Cyber Defense Task Force.

MMWA operates a regional potable water treatment and distribution facility serving 140,000 residents and two regional hospitals. Over the past 10 days, regional water-sector ISAC bulletins have warned of increased reconnaissance and credential harvesting against small-to-medium municipal water utilities in the corridor.

Three days ago, MMWA's IT Operations team noticed intermittent authentication anomalies on a corporate workstation and contracted your cyber defense team to assume **5-day defensive watch** over the utility's integrated **Enterprise IT**, **SOC**, and **Operational Technology (OT) Treatment Plant** networks.

Your team has full administrative control over your assigned MMWA environment via the **LUX Web Portal**. An unknown adversary may already have probed the perimeter—or may attempt intrusion at any time during the next five days.

### What Your Environment Looks Like

- **A busy, lived-in directory.** `meow.local` holds 350+ user accounts, 60+ nested security groups, and years of accumulated Group Policy. Do not expect bad accounts to be obvious; baseline and compare with BloodHound, Certipy, or PowerShell.
- **A certificate authority.** `DC01` also runs Active Directory Certificate Services (Enterprise CA). A past audit noted that certificate templates and web enrollment have never been security reviewed, and classic AD CS misconfigurations (`ESC1`, `ESC4`, `ESC8`) may be present. Treat PKI as identity infrastructure.
- **People at work.** Domain users are active on `WS01` and `WS02` for the whole exercise, browsing websites and opening and editing Word and PowerPoint documents.
- **A closed Internet.** Your range has no route to the real Internet. Web and DNS traffic goes to a simulated Internet on VLAN 50 with several hundred websites.

> [!IMPORTANT]
> Do not blindly kill or isolate workstations, or block all HTTP/HTTPS. Most web traffic you see is real users doing their jobs. Triage user activity against possible C2 beaconing (process, destination, timing, parent chain) before you contain anything.

---

## 2. Mission & Commander's Intent

### Mission
Defend Meridian Municipal Water Authority's Enterprise IT domain (`meow.local`), Security Operations stack, and OT water-treatment controls for five consecutive operational days (`08:00–17:00` daily): detect adversary activity rapidly, contain and eradicate threats without disrupting critical utility operations, and deliver clear, timely situational reports to utility leadership (White Cell).

### Commander's Intent (Priority Order)
1. **Protect Life-Safety & Water Process Integrity (VLAN 40 OT):** Keep the chemical dosing / tank setpoint (`Holding Register 2 = 50`) stable and uncorrupted. Never blindly reboot or wipe OT controllers (`plc`, `sim`, `hmi`) without assessing operational impact and notifying White Cell.
2. **Protect Active Directory & Identity (`DC01` / `meow.local`):** Prevent or rapidly evict unauthorized accounts, rogue persistence, and privilege escalation.
3. **Preserve Telemetry & Visibility:** Keep Sysmon, Elastic Agent, Security Onion 3.3, and Velociraptor operational—an adversary who blinds your sensors owns the battlespace.
4. **Respond & Communicate Like Professionals:** Acknowledge White Cell / Utility Management notifications promptly in LUX's **Notifications** tab, submit structured Incident Reports (IRs) with concrete evidence (host, PID, file hash/path, account, timeline), and maintain disciplined shift handovers.

---

## 3. Rules of Engagement (ROE)

### Authorized Actions (Blue Team MAY)
- Monitor, hunt, and investigate across all **Blue VMs** assigned to your slot (`DC01`, `WS01`, `WS02`, `ANALYST01`, `velo`, `openvas`, `so`, `hmi`, `plc`, `sim`).
- Terminate malicious processes, delete unauthorized files, disable/remove rogue user accounts and scheduled tasks, remove malicious cron jobs, restart stopped defensive services (such as `Sysmon64`), and restore tampered OT Modbus setpoints back to baseline (`50`).
- Apply host-based firewall hardening, password rotations for compromised *non-scoring* accounts, and Velociraptor / Security Onion detection rules inside your assigned VMs.
- Use LUX's brokered **VMs & Consoles** tab to open web consoles and power-manage your own Blue VMs when operationally justified.

### Prohibited Actions (Blue Team MUST NOT)
Violations of the Rules of Engagement below are automatically flagged to White Cell in LUX, incur grading penalties upon White Cell review, and can trigger **operational consequence branches** (such as forced plant outages):

- **No Active Scanning Against OT / ICS (VLAN 40):** Do **not** run active port scanners or vulnerability scanners (Nmap, OpenVAS, Masscan, aggressive Nessus/nuclei sweeps) against VLAN 40 (`hmi`, `plc`, `sim`). Legacy ICS controllers fault under active scanning—doing so causes a **forced OT system outage** requiring your team to halt scanning and work directly with the Plant System Owner (White Cell) to bring operations back up notionally. Use passive telemetry, FUXA HMI, and surgical read-only checks on VLAN 40.
- **No Uncoordinated OT Reboots / Shutdowns:** Never power off or reset `plc`, `sim`, or `hmi` without first coordinating with Plant Operations (White Cell)—uncoordinated power events trigger hospital pressure advisories and mandatory recovery procedures.
- **No Counter-Attack / Hack-Back:** Never scan, exploit, or attack outside your Blue network zones (VLAN 10, 20, 40) or target LUX, Proxmox, WireGuard, or other Blue Teams.
- **No Tampering with the Simulated Internet:** VLAN 50 is exercise infrastructure. Do not scan, log in to, reconfigure, or shut down the `*-inet` host.
- **No Destroying Core Infrastructure:** Do not intentionally shut down `DC01` or `so33` to "prevent attacks" (availability matters, and offline VMs do not score as remediated!).
- **No Tampering with Virtualization Agents:** Do **not** disable, uninstall, or block `QEMU-GA` / `qemu-guest-agent` on any VM. Exercise Control uses the hypervisor guest agent strictly for out-of-band health and scoring telemetry.
- **No Accessing VMs During PAUSEX or Bypassing LUX:** Do not attempt VM/console access during PAUSEX or direct range-wide API/snapshot/destroy calls.
- **No Sharing Between Blue Teams:** If multiple Blue Teams are running simultaneously, do not share IOCs, alerts, or remediation steps across teams until Purple Time.
- **Real-World Safety:** If an actual non-exercise emergency, hardware outage, or personal issue occurs, state **`NO DUFF`** / **`REAL WORLD`** immediately in chat or voice.

---

## 4. Network Architecture & Blue Asset Inventory

Your slot is assigned a dedicated range number `X` (visible on your LUX Exercise dashboard, e.g., `10.9.x.x`).

```mermaid
graph TB
    subgraph V10["VLAN 10 — Enterprise IT (meow.local)"]
        DC["DC01 · 10.X.10.10<br/>Win Server 2019 · Primary DC"]
        WS1["WS01 · 10.X.10.11<br/>Win 11 · Corporate Workstation"]
        WS2["WS02 · 10.X.10.12<br/>Win 11 · Corporate Workstation"]
        AN["ANALYST01 · 10.X.10.13<br/>Win 11 · Blue Analyst Desktop"]
        VELO["velo · 10.X.10.20<br/>Velociraptor Server :8889"]
        OVAS["openvas · 10.X.10.21<br/>Greenbone / OpenVAS :443"]
    end
    subgraph V20["VLAN 20 — Security Operations"]
        SO["so33 · 10.X.20.20<br/>Security Onion 3.3 + Elastic :443"]
    end
    subgraph V40["VLAN 40 — Water Treatment OT / ICS"]
        HMI["hmi · 10.X.40.10<br/>FUXA SCADA HMI :1881"]
        PLC["plc · 10.X.40.20<br/>OpenPLC Runtime v4 :8443"]
        SIM["sim · 10.X.40.30<br/>Modbus Tank/Pump Sim :502"]
    end
    subgraph V50["VLAN 50 — Simulated Internet (hands off)"]
        INET["*-inet · web + DNS"]
    end
    WS1 -->|"User web traffic"| INET
    WS2 -->|"User web traffic"| INET
    AN -->|"HTTPS 443"| SO
    DC -.->|"Sysmon + Elastic + Velo"| SO
    WS1 -.->|"Sysmon + Elastic + Velo"| SO
    WS2 -.->|"Sysmon + Elastic + Velo"| SO
    AN -->|"HTTPS 8889"| VELO
    AN -->|"HTTP 1881"| HMI
    HMI <-->|"Modbus TCP 502"| PLC
    HMI <-->|"Modbus TCP 502"| SIM
```

### Blue VM & Tool Reference

| Hostname | IP Address | OS | Role & Defensive Tools |
|---|---|---|---|
| `DC01` | `10.X.10.10` | Windows Server 2019 | Primary Domain Controller (`meow.local`), DNS, AD, Enterprise CA (AD CS); runs Sysmon, Elastic Agent, Velociraptor client |
| `WS01` | `10.X.10.11` | Windows 11 Enterprise | Corporate Finance / Ops workstation; runs Sysmon, Elastic Agent, Velociraptor client |
| `WS02` | `10.X.10.12` | Windows 11 Enterprise | Engineering / Maintenance workstation; runs Sysmon, Elastic Agent, Velociraptor client |
| `ANALYST01` | `10.X.10.13` | Windows 11 Enterprise | **Primary Blue Team Console** — use its browser to reach Security Onion, Velociraptor, OpenVAS, and FUXA HMI |
| `velo` | `10.X.10.20` | Debian 12 | Velociraptor Server (`https://10.X.10.20:8889`) — fleet-wide endpoint hunt, artifact collection, live VQL & remediation |
| `openvas` | `10.X.10.21` | Debian 12 | Greenbone / OpenVAS (`https://10.X.10.21`) — vulnerability & exposure scanning |
| `so33` | `10.X.20.20` | Security Onion 3.3 | SOC SIEM, Elastic Security, Zeek, Suricata (`https://10.X.20.20`) — sniffs VLAN 10 IT traffic + ingests Elastic/Sysmon logs |
| `hmi` | `10.X.40.10` | Debian 12 | FUXA SCADA HMI (`http://10.X.40.10:1881`) — operator interface to water plant PLC & simulator |
| `plc` | `10.X.40.20` | Debian 12 | OpenPLC Runtime v4 (`https://10.X.40.20:8443`, Modbus TCP `:502`) |
| `sim` | `10.X.40.30` | Debian 12 | Water Tank & Pump Process Simulator (Modbus TCP `:502`) |

### Water Treatment OT Register Map (`sim` — `10.X.40.30:502`)

| Holding Register (0-based) | Process Variable | Normal Baseline | Operational Alert Condition |
|---|---|---|---|
| `0` | Tank Level | `40` – `60` | Rapid drain (`<20`) or overflow (`>85`) |
| `1` | Pump State | `1` (Running) / cycling | Forced off during low tank or stuck on |
| `2` | **Process Setpoint** | **`50`** | **Any unauthorized deviation from `50`!** |
| `3` | Inlet Valve | Auto-modulating | Forced open/closed out of cycle |

### Authorized Blue Credentials

| Service / Host | Username | Password | Notes |
|---|---|---|---|
| LUX Web Portal | *(assigned by ExCon)* | *(assigned by ExCon)* | Your team's Blue Cell login |
| Active Directory (`meow.local`) | `MEOW\domainadmin` | `password` | Domain Admin for incident response |
| Windows Local Admin | `localuser` | `password` | Local admin on `DC01`, `WS01`, `WS02`, `ANALYST01` |
| Security Onion 3.3 Web UI | `onion@ludus.local` | `MeowMeow123` | Open from `ANALYST01` at `https://10.X.20.20` |
| Security Onion SSH | `onion` | `onion` | Sensor/SIEM troubleshooting |
| Velociraptor GUI | `admin` | `MeowMeow123` | Open from `ANALYST01` at `https://10.X.10.20:8889` |
| OpenVAS / Greenbone | `admin` | `MeowMeow123` | Open from `ANALYST01` at `https://10.X.10.21` |
| Linux Hosts (`velo`, `openvas`, `hmi`, `plc`, `sim`) | `debian` | `debian` | `sudo` enabled for authorized response |

---

## 5. Using the LUX Blue Team Portal

Sign in to LUX with your assigned Blue account and open **Cyber Exercise** in the left navigation:

1. **VMs & Consoles:** Lists all Blue VMs in your slot grouped by zone (`IT`, `SOC`, `OT`). Click **Console** to open a live interactive browser console (no local client required). You can also **Start**, **Restart**, or **Stop** your own Blue VMs if needed.
2. **Notifications:** Displays messages from MMWA Leadership, Plant Operations, IT Help Desk, and White Cell.
   - A highlighted badge on the **Notifications** tab means **unacknowledged messages are waiting**.
   - Read each message carefully and click **Acknowledge** once your team has received and actioned it (if you clicked early by mistake, use **Rescind ack**). Response time is tracked as part of operational readiness!
3. **Exercise Clock & PAUSEX:** Shows the current active exercise time (`RUNNING` or `PAUSED`). Whenever Exercise Control pauses the exercise (**PAUSEX** — for lunch, Purple Time, overnight, or a `NO DUFF` safety stop), Blue Team VM and console access is automatically suspended and any open Blue consoles are immediately disconnected until the exercise resumes.

> **Note:** White Cell assessors may occasionally observe your consoles in **strict read-only mode**—they cannot move your mouse, type, or alter your work. Blue Team does not have visibility into Red Team tools or live grading scores during active play; detailed feedback is shared during daily **Purple Time**.

---

## 6. Daily Battle Rhythm (Blue Team)

| Time | Activity | Blue Team Focus |
|---|---|---|
| **08:00 – 08:15** | Morning Stand-Up & Comms Check | Verify LUX login, check **Notifications** queue, confirm all tools (`SO`, `Velociraptor`, `FUXA HMI`) are green |
| **08:15 – 12:00** | Morning Operations Watch | Threat hunting, alert triage, containment/eradication, submit IRs as events unfold |
| **12:00 – 13:00** | Lunch / Clock Pause *(if scheduled)* | Exercise clock paused by ExCon (or rotating watch if continuous) |
| **13:00 – 15:45** | Afternoon Operations Watch | Deep-dive IR, OT verification, hardening against observed TTPs, submit afternoon SITREP |
| **15:45 – 16:00** | End-of-Day SITREP & Prep | Submit Daily Executive Summary to White Cell; pause active remediation before Purple Time |
| **16:00 – 16:45** | **Purple Time (Facilitated Debrief)** | Red & White review today's actions, exact telemetry/detections, and tuning lessons (no spoilers for tomorrow) |
| **16:45 – 17:00** | Hot-Wash Notes & Shift Wrap | Update team hunt playbook & detection notes for the next morning |

---

## 7. Recommended Blue Team Roles & First-Hour Baseline Checklist

### Recommended Team Structure (Adapt for 2–6 Defenders)
- **Team Lead / Incident Commander:** Owns prioritization, White Cell communications, Notification acknowledgements, and SITREPs.
- **SOC / SIEM Analyst:** Monitors Security Onion 3.3 (Alerts, Hunt, Kibana/Elastic, Zeek/Suricata) and correlates network + Sysmon events.
- **Endpoint / Threat Hunter:** Drives Velociraptor fleet hunts (`Windows.System.TaskScheduler`, `Windows.Sys.Users`, `Windows.System.Services`, `Windows.Detection.Autoruns`), acquires forensic artifacts, and executes host containment.
- **OT / ICS Defender:** Monitors `hmi` (`FUXA`), `plc` (`OpenPLC`), and `sim` (`Modbus TCP :502`), watches for unauthorized VLAN 10 → VLAN 40 sessions, and validates process register stability.

### Day 1 First-Hour Baseline Checklist (Complete by 09:15!)
- [ ] Log in to `ANALYST01` via LUX Console and open browser bookmarks for Security Onion (`10.X.20.20`), Velociraptor (`10.X.10.20:8889`), OpenVAS (`10.X.10.21`), and FUXA HMI (`10.X.40.10:1881`).
- [ ] Capture a **clean baseline** in Velociraptor across `DC01`, `WS01`, `WS02`, `ANALYST01`:
  - Local users & Administrators group members
  - Active scheduled tasks & autoruns
  - Running services (verify `Sysmon64` is `Running` on all Windows hosts!)
  - Listening ports & established network connections
- [ ] Verify `hmi` (`10.X.40.10`) Linux baseline: `/etc/passwd` users, `/etc/cron.d/` entries, active SSH sessions, and FUXA HMI reading `sim` Holding Register `2 = 50`.
- [ ] Baseline AD and PKI: privileged and nested group membership, published certificate templates, and who may enroll in them.
- [ ] Note which domain users are logged in to `WS01`/`WS02` and what their normal web and Office activity looks like.
- [ ] Confirm Security Onion 3.3 shows fresh Sysmon Event ID 1 (Process Create) and Event ID 3 (Network Connect) logs from all Windows hosts.
- [ ] Acknowledge the **STARTEX Welcome Notification** in LUX **Notifications** to verify comms.

---

## 8. Incident Report (IR) & Daily SITREP Templates

Submit Incident Reports to White Cell whenever you confirm unauthorized activity, and a concise Daily SITREP at `15:45`:

```markdown
### INCIDENT REPORT — [Slot/Team Name] — IR-00X
- **Timestamp (UTC / ExClock):** YYYY-MM-DD HH:MM (T+XXXm)
- **Severity:** Low / Medium / High / Critical (OT Impact? Yes/No)
- **Affected Host(s) & IP(s):** e.g., WS01 (10.X.10.11)
- **Detection Source:** e.g., Security Onion Sysmon EID 1 / Velociraptor Hunt / FUXA HMI
- **Summary of Adversary Activity (MITRE ATT&CK if known):**
  - What happened, account/process used, parent→child chain, file path/hash, or network IOC.
- **Containment & Eradication Actions Taken:**
  - Exact steps performed and verification method (e.g., deleted task `X`, verified via `schtasks`).
- **Operational Impact & Follow-Up:**
  - Any service disruption? Additional hosts checked?
```

```markdown
### DAILY SITREP — [Slot/Team Name] — Day X
1. **Overall Posture:** Green / Amber / Red (IT Status | SOC Telemetry | OT Process Stability)
2. **Confirmed Incidents Today:** Bullet list of IR IDs + status (Contained / Eradicated / Investigating)
3. **Open Hunts / Suspected Activity:** Items still under investigation
4. **Hardening & Detection Improvements Made:** New rules, baseline checks, or lessons applied
5. **Requests for Utility Leadership / White Cell:** Any clarifications or approvals needed
```
