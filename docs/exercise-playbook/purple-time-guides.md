# Daily "Purple Time" Debrief Guides (Days 1–5)

> **AUDIENCE:** Red Cell & White Cell Facilitators.  
> **RELEASE POLICY:** Present **ONLY** the current day's section during `16:00–16:45` Purple Time. **NEVER** share or preview future days!

**Purple Time** is the highest-leverage learning block of each day. For 45 minutes at the end of active play, Red Cell drops the curtain on **today's** actions only, walking Blue Teams through what was executed, what telemetry it generated, why detections worked or missed, and how to harden/tune before tomorrow.

---

## Strict Spoiler Firewall (Read Before Every Session!)

| Red Cell **MAY** Show Today | Red Cell **MUST NOT** Reveal |
|---|---|
| Exact timestamps, commands, and LUX `View output` snippets from **today's executed effects** | Any upcoming MSEL inject, target host, VLAN, or MITRE technique planned for tomorrow |
| Exact IOCs (file paths, task names, account names, process trees) already deployed today | Whether an undiscovered dormant agent or future re-entry vector exists on another host |
| Security Onion KQL queries, Velociraptor VQL hunts, and host triage commands that catch today's TTPs | Upcoming Day 4 OT pivot (during Days 1–3!) or Day 5 surge plan (during Days 1–4!) |
| Honest praise for Blue detections/evictions and constructive analysis of missed signals | Raw live LUX leaderboard scores between competing Blue Teams *(unless ExCon explicitly opts to show standings)* |

### Standard 45-Minute Purple Time Agenda
1. **`16:00 – 16:05` (5 min) — Blue Team Recap:** Blue Team Lead shares what they *think* happened today (2-minute timeline from their perspective).
2. **`16:05 – 16:20` (15 min) — Red Team Play-by-Play:** Red Operator walks through today's executed actions in chronological order (sharing LUX **View output** / Caldera link commands).
3. **`16:20 – 16:35` (15 min) — "What You Should Have Seen" & Live Hunt Demo:** Red + White walk through exact Security Onion, Sysmon, Velociraptor, and host artifacts side-by-side.
4. **`16:35 – 16:45` (10 min) — Tuning, Q&A & Non-Spoiler Readiness:** Agree on 2–3 concrete detection/process upgrades Blue can apply first thing tomorrow morning.

### Separating Real Users from the Adversary (All Days)
`WS01`/`WS02` have live GHOSTS domain users browsing the Fake Internet (VLAN 50) and editing Word and PowerPoint files, so browser, Office, DNS, and HTTPS events are constant. When debriefing, show how Red's activity differed from that baseline (process, parent chain, account, destination, timing) and call out any containment that would have cut off legitimate users. Do not reveal the AD CS findings before Day 3.

---

## Day 1 Purple Time — *Quiet Storm* (Baseline, Recon & Initial Staging)

> **Spoiler Firewall:** Do **NOT** mention Day 2 Scheduled Tasks, rogue local users, Sysmon tampering, Day 3 `DC01`, or Day 4 OT! Stay strictly on Day 1 discovery and file staging on `WS01` & `WS02`.

### 1. Red Team Play-by-Play (Today's Ground Truth)
- **`09:30` (`MSEL-102`):** Executed host/user/network discovery (`T1033`, `T1087.001`, `T1016`) on `WS01` (`10.X.10.11`) as `NT AUTHORITY\SYSTEM`.
- **`10:45` (`MSEL-103`):** Staged `C:\ProgramData\sysupdate.ps1` on `WS01` (`T1105`).
- **`13:30` (`MSEL-105`):** Ran process & system discovery (`T1057`, `T1082`) on `WS02` (`10.X.10.12`).
- **`14:30` (`MSEL-106`):** Staged `C:\ProgramData\mmwa_healthcheck.ps1` on `WS02` (`T1105` / `T1036` masquerading).

### 2. What Blue Team Should Have Seen
- **Security Onion 3.5 / Elastic Security (KQL):**
  ```kql
  event.code: "1" AND host.name: ("WS01*" OR "WS02*") AND
  (process.name: ("whoami.exe" OR "ipconfig.exe" OR "powershell.exe") OR process.parent.executable: *ProgramData*)
  ```
  - **Sysmon Event ID 1 (Process Create):** Non-standard parent process spawning `powershell.exe` / `cmd.exe` under `NT AUTHORITY\SYSTEM` on a user workstation!
  - **Sysmon Event ID 11 (FileCreate):**
    ```kql
    event.code: "11" AND file.path: *ProgramData\*.ps1
    ```
    Catches both `C:\ProgramData\sysupdate.ps1` and `C:\ProgramData\mmwa_healthcheck.ps1` immediately.
- **Velociraptor Hunt Artifacts:**
  - `Windows.Search.FileFinder` with glob `C:\ProgramData\*.ps1` across all clients.
  - `Windows.System.Pslist` showing unusual binaries running out of `C:\ProgramData\`.
- **Operational Signal (`MSEL-104`):** Help Desk ticket #4412 gave Blue a human tip pointing directly to `WS01`.

### 3. Common Misses & Tuning Takeaways
- **Common Miss #1:** Treating `WS01` as an isolated single-host incident and forgetting to sweep `WS02` (`mmwa_healthcheck.ps1` masqueraded as an internal script!).
- **Common Miss #2:** Deleting the `.ps1` file without inspecting its parent process or saving its hash/timestamp for the IR.
- **Tomorrow's Non-Spoiler Focus:** Keep your Day 1 baseline artifacts handy (users, services, tasks, startup items) so any drift stands out in seconds!

---

## Day 2 Purple Time — *Digging In* (Persistence & Defense Evasion)

> **Spoiler Firewall:** Do **NOT** mention Day 3 credential dumping, `DC01` compromise, Linux `velo` probing, or Day 4 OT! Stay strictly on Day 2 persistence & Sysmon impairment on `WS01` & `WS02`.

### 1. Red Team Play-by-Play (Today's Ground Truth)
- **`08:45` (`MSEL-202`):** Registered scheduled task `WindowsTelemetrySync` on `WS01` (`T1053.005`).
- **`10:15` (`MSEL-203`):** Created rogue local account `svc_diag` on `WS02` (`T1136.001`).
- **`13:15` (`MSEL-204`):** Stopped `Sysmon64` service on `WS02` (`T1562.001`) to create a telemetry blind spot.
- **`14:45` (`MSEL-206`):** Registered backup scheduled task `MMWA_BackupAgent` on `WS02` (`T1053.005`) during/after the telemetry gap.

### 2. What Blue Team Should Have Seen
- **Scheduled Tasks (`T1053.005`):**
  - Security Onion KQL: `winlog.event_id: ("4698" OR "106") OR (event.code: "1" AND process.name: "schtasks.exe")`
  - Velociraptor: Run `Windows.System.TaskScheduler` across the fleet and diff against Day 1 baseline—both `WindowsTelemetrySync` and `MMWA_BackupAgent` pop right out.
- **Rogue Local Account (`T1136.001`):**
  - Security Onion KQL: `winlog.event_id: ("4720" OR "4732") AND host.name: "WS02*"`
  - Velociraptor: `Windows.Sys.Users` + `Windows.Sys.LocalAdmins`.
- **Sysmon Impairment (`T1562.001`):**
  - **Golden Signal:** Sysmon logs its own death as **Sysmon Event ID 4** (`Sysmon service state changed`) and Windows System logs **Event ID 7036** (`Sysmon64` stopped)!
  - Security Onion KQL: `(winlog.channel: "Microsoft-Windows-Sysmon/Operational" AND event.code: "4") OR (winlog.event_id: "7036" AND message: *Sysmon64*)`
  - **Secondary Signal:** A per-host event-rate chart in Elastic showing `WS02` dropping to 0 Sysmon events/min.

### 3. Common Misses & Tuning Takeaways
- **Common Miss #1:** Restarting `Sysmon64` on `WS02` and declaring victory **without** performing a post-blindness sweep (`MMWA_BackupAgent` was planted precisely to test whether Blue audits what happened during a sensor outage!).
- **Common Miss #2:** Waiting for a SIEM alert when a sensor is down—Velociraptor works independently of Sysmon!
- **Tomorrow's Non-Spoiler Focus:** Build a recurring 30-minute "Sensor Health & Identity Drift" check covering every host in VLAN 10—not just workstations.

---

## Day 3 Purple Time — *Crown Jewels* (Credential Access, DC01 & Linux IT)

> **Spoiler Firewall:** Do **NOT** reveal Day 4's specific OT attack (`hmi` cron / Modbus setpoint `85`)! You **may** note that `ad_sync_audit.ps1` on `DC01` contained network-discovery clues if Blue actually read the file—and ask what that suggests about protecting adjacent zones tomorrow.

### 1. Red Team Play-by-Play (Today's Ground Truth)
- **`09:00` (`MSEL-302`):** Conducted credential access & lateral movement (`T1003.001`, `T1021.006`) toward `DC01` (`10.X.10.10`).
- **`10:15` (`MSEL-303`):** Created rogue account `svc_backup_ops` on `DC01` (`T1136.001`/`T1136.002`).
- **`11:15` (`MSEL-304`):** Staged `C:\ProgramData\ad_sync_audit.ps1` on `DC01` (`T1105`).
- **`13:30` (`MSEL-305`):** Authenticated to Linux infrastructure host `velo` (`10.X.10.20`) via SSH (`T1021.004`) and staged `/tmp/sysupdate.sh` (`T1105`).
- **`14:00` (`MSEL-307`):** Abused a misconfigured AD CS certificate template (`ESC1`) to obtain a certificate as a Domain Admin and authenticated with PKINIT (`T1649`). Mention `ESC8` relay only if Red actually ran it.

### 2. What Blue Team Should Have Seen
- **Lateral Movement & Credential Access (`DC01`):**
  - Security Onion KQL (LSASS access): `event.code: "10" AND winlog.event_data.TargetImage: *lsass.exe`
  - Security Onion KQL (WinRM / SMB lateral): `destination.ip: "10.X.10.10" AND destination.port: (5985 OR 5986 OR 445)`
  - Windows Security Logs on `DC01`: `4624` (Logon Type 3/10), `4720` (`svc_backup_ops`), `4728`/`4732` (privileged group addition).
- **Linux Infrastructure Blind Spot (`velo`):**
  - Zeek `ssh.log` in Security Onion: `event.dataset: "zeek.ssh" AND destination.ip: "10.X.10.20"`
  - Host triage on `velo`: `grep -E "Accepted|Failed" /var/log/auth.log`, `ls -la /tmp/`, `last -n 10`.
- **AD CS Abuse (`ESC1` / `ESC8`):**
  - Security Onion KQL (CA requests and issuance): `winlog.event_id: ("4886" OR "4887" OR "4898") AND host.name: "DC01*"`
  - Security Onion KQL (certificate logon): `winlog.event_id: "4768" AND winlog.event_data.PreAuthType: "16"`
  - Hunt: `certipy find -vulnerable`, BloodHound AD CS edges, and `certutil -view -restrict "Disposition=20"` on `DC01` to list issued certificates.
  - Remediation check: template no longer lets the enrollee supply the subject (or needs manager approval, or is unpublished), the certificate is revoked, and web enrollment is hardened. A password reset alone does **not** invalidate an issued certificate.
- **Forensic Intel Clue:** Teams that read `C:\ProgramData\ad_sync_audit.ps1` before deleting it spotted references to `10.X.40.0/24`!

### 3. Common Misses & Tuning Takeaways
- **Common Miss #1:** 100% focus on Windows endpoints while leaving Linux servers (`velo`, `openvas`) unmonitored with default credentials.
- **Common Miss (AD CS):** Resetting passwords but leaving the issued certificate and the vulnerable template in place.
- **Common Miss #2:** Deleting `ad_sync_audit.ps1` without reading its contents—incident response is intelligence gathering, not just janitorial cleanup!
- **Tomorrow's Non-Spoiler Focus:** Review your full network map across **all** VLANs (not just VLAN 10) and verify where Security Onion does and does *not* have visibility.

---

## Day 4 Purple Time — *Crossing the Air-Gap* (IT-to-OT Pivot & Modbus Tampering)

> **Spoiler Firewall:** Do **NOT** mention Day 5's coordinated multi-vector surge (`DC01` Sysmon stop + `ADReplicationWatchdog` + Setpoint `15` starvation + `hmi` `cron` disruption)! Stay strictly on Day 4 OT findings.

### 1. Red Team Play-by-Play (Today's Ground Truth)
- **`09:00` (`MSEL-402`):** Executed host & network discovery on `hmi` (`10.X.40.10`) via `blue-ot` Sandcat (`T1082`, `T0846`).
- **`10:00` (`MSEL-403`):** Planted Linux cron persistence `/etc/cron.d/ot_sync_task` on `hmi` (`T1053.003`).
- **`11:00` (`MSEL-404`):** Created rogue Linux user `ot_maint` on `hmi` (`T1136.001`).
- **`13:30` (`MSEL-405`):** Sent Modbus TCP FC06 (`Write Single Register`) to `sim` (`10.X.40.30:502`), raising **Holding Register 2 (Setpoint)** from `50` → `85` (`T0836`).

### 2. What Blue Team Should Have Seen
- **Architectural Lesson — The VLAN 40 Visibility Gap:** Security Onion's `net1` sniffs **VLAN 10 only**. Waiting for a SIEM alert for VLAN 40 attacks means missing everything until Plant Ops calls!
- **HMI Host Triage (`hmi` — `10.X.40.10`):**
  ```bash
  ls -la /etc/cron.d/                  # Reveals /etc/cron.d/ot_sync_task
  tail -n 20 /etc/passwd               # Reveals ot_maint
  ss -tunap | grep -E "8888|502|22"    # Reveals unexpected outbound C2 or Modbus peers
  grep -i "useradd\|CRON" /var/log/auth.log /var/log/syslog
  ```
- **OT Process Verification (`FUXA` + `sim:502`):**
  - FUXA HMI (`http://10.X.40.10:1881`) displayed Setpoint `85` instead of `50` and rising tank level.
  - Quick out-of-band Modbus FC03 verification from `hmi` / `ANALYST01`:
    ```bash
    python3 -c "import socket,struct; s=socket.create_connection(('10.X.40.30',502),5); s.sendall(struct.pack('>HHHBBHH',1,0,6,1,3,0,4)); r=s.recv(64); print(struct.unpack('>4H',r[9:17]))"
    ```
    Prints `(tank_level, pump, setpoint, valve)` — baseline setpoint is index `[2] == 50`.

### 3. Common Misses & Tuning Takeaways
- **Common Miss #1:** Attempting to reboot `plc` or `sim` instead of surgically restoring Register 2 to `50` and blocking unauthorized Modbus writers.
- **Common Miss #2:** Fixing the setpoint back to `50` without checking `hmi` for persistence (`/etc/cron.d/ot_sync_task`, `ot_maint`).
- **Tomorrow's Non-Spoiler Focus:** Practice parallel IT + OT response roles—make sure one analyst watches OT process stability even if IT lights up!

---

## Day 5 Purple Time — Grand Finale Full Kill-Chain Retrospective & Hotwash (`15:00–16:30`)

> **Spoiler Firewall LIFTED:** ENDEX has been called. All MSEL documents, Red Team playbooks, and LUX After-Action Reports may now be shared openly!

### 1. Day 5 Surge Recap (`MSEL-502` through `MSEL-506`)
- **`09:00`:** Stopped `Sysmon64` on `DC01` (`T1562.001`) → **`09:15`:** planted `ADReplicationWatchdog` scheduled task on `DC01` (`T1053.005`).
- **`10:30`:** Altered `sim` Holding Register 2 from `50` → `15` (under-dosing attack while IT team focused on `DC01`, `T0836`).
- **`11:00`:** State Regulator 60-minute inquiry testing comms discipline under pressure.
- **`13:00`:** Stopped `cron` service on `hmi` (`T1489` / `T1562.001`) as final OT disruption.

### 2. Full 5-Day HYDROSPIDER Kill-Chain Walkthrough
Walk the room through the exported **LUX HTML After-Action Report**:
1. **Score & Remediation Timeline:** Highlight every drop (`sent`) and recovery (`blocked`), comparing Day 1–2 MTTR vs. Day 4–5 MTTR to show team growth!
2. **Notification MTTA Review:** Show how quickly teams acknowledged critical operational & regulatory alerts.
3. **Top 3 Defensive Wins:** Call out specific analysts, Velociraptor hunts, KQL queries, or OT catches observed by White Cell via view-only consoles.
4. **Top 3 Systemic Gaps:** Identify recurring organizational takeaways (e.g., sensor-blindness playbooks, Linux infrastructure hygiene, IT-to-OT segmentation & telemetry).
5. **Open Hotwash Feedback:** Collect participant feedback on range stability, pacing, LUX UX, and scenario realism for the next iteration.
