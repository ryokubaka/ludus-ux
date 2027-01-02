# Operation IRON WATER — 5-Day Cyber Training Exercise Playbook

**Operation IRON WATER** is a five-day, full-spectrum Red vs. Blue cyber defense exercise built for **Ludus UX (LUX)** and the `ludus-source-meow/training-range` blueprint. One or more isolated Blue Teams defend a simulated municipal water utility (**Meridian Municipal Water Authority**, domain `meow.local`) spanning Enterprise IT, a dedicated SOC stack, and an ICS/OT treatment plant network against a realistic, progressive adversary (**HYDROSPIDER**) orchestrated through LUX's White Cell–gated MITRE Caldera workflow and human Red Team operators.

### Realism Layer: Enterprise Clutter, Fake Internet & Live Users

- **Enterprise Active Directory:** `meow.local` (or `ironwater.local`, if your blueprint is configured with that name) is seeded BadBlood-style with 350+ enterprise users, 60+ nested security groups, and random corporate GPOs. `DC01` also runs an Active Directory Certificate Services **Enterprise CA** with deliberately misconfigured certificate templates (`ESC1`, `ESC4`, `ESC8`). Blue has to hunt through real AD clutter with BloodHound, Certipy, or PowerShell; three obvious accounts will not jump out.
- **Fake Internet (Hollownet):** an `*-inet` VM on **VLAN 50** serves 360+ predefined websites over HTTPS (certificates from a lab CA) and answers catch-all DNS.
- **Constant user emulation (CMU SEI GHOSTS):** domain users on `WS01` and `WS02` browse those sites and open and edit Word (`.docx`) and PowerPoint (`.pptx`) documents all day.
- **Automatic Testing Mode:** LUX places deployed Blue ranges into Ludus Testing Mode (`block_internet: true`), so no external Internet traffic leaks out while Hollownet simulates web and DNS traffic inside the range.

---

## Playbook Package & OPSEC Distribution

This playbook is intentionally split by audience so Exercise Control can distribute the Blue Team packet without leaking the MSEL, Red Cell playbooks, or future-day Purple Time material.

| Document | Audience | Classification / Spoiler Policy | What It Covers |
|---|---|---|---|
| [README.md](README.md) *(this file)* | Exercise Control, Admins, White, Red | Control / Facilitator | Exercise overview, 5-day arc, range topology, scaling & capacity, pre-exercise timeline, safety & teardown |
| [blue-team-inbrief.md](blue-team-inbrief.md) | **Blue Teams** *(safe to distribute)* | **BLUE-SAFE — ZERO SPOILERS** | Scenario brief, Commander's Intent, ROE, asset & tool map, LUX Blue portal guide, reporting templates, shift checklists |
| [cell-operations.md](cell-operations.md) | Exercise Control, White, Red, Admins | Control / Cell Staff | Minute-by-minute daily battle rhythm, per-cell LUX SOPs, 2-stage approval discipline, contingencies & troubleshooting |
| [msel-and-grading.md](msel-and-grading.md) | White Cell & Red Cell ONLY | **SPOILERS — DO NOT SHARE WITH BLUE** | Complete 5-day MSEL (25+ injects & exploits), exact MITRE ATT&CK / ICS mappings, expected Blue telemetry, intended responses, automated QEMU grading & rubric |
| [purple-time-guides.md](purple-time-guides.md) | Red Cell & White Cell (presented daily) | **DAY-GATED** *(release 1 day at a time)* | End-of-day 45-minute Purple Time walkthroughs for Days 1–5 with exact queries, IOCs, tuning tips, and strict next-day spoiler firewalls |
| [iron-water-5day-scenario.yml](iron-water-5day-scenario.yml) | Exercise Control / LUX Import | Control / LUX Scenario | Ready-to-import LUX Scenario YAML with all automated QEMU checks, scoring weights, and exercise-clock scheduled notifications |

> [!CAUTION]
> **OPSEC Rule:** Never give Blue Team access to `msel-and-grading.md`, `purple-time-guides.md`, `iron-water-5day-scenario.yml`, or `cell-operations.md` before the Day 5 Hotwash. Blue Teams receive **only** `blue-team-inbrief.md` prior to STARTEX.

---

## Five-Day Narrative Arc

**Adversary Persona:** *HYDROSPIDER* — a patient, financially/geopolitically motivated intrusion group targeting regional critical infrastructure. Rather than smashing the network on Day 1, HYDROSPIDER follows a realistic operational tempo so Blue Teams build baseline mastery before facing escalating multi-domain pressure:

```mermaid
flowchart LR
    D1["Day 1: Baseline & Recon<br/>08:00–17:00 (T+0–480m)<br/>Foothold on WS01/WS02,<br/>AD & host discovery,<br/>initial payload staging"]
    D2["Day 2: Persistence & Evasion<br/>08:00–17:00 (T+480–960m)<br/>Scheduled tasks, rogue accounts,<br/>Sysmon impairment attempt,<br/>first containment battles"]
    D3["Day 3: Escalation & Lateral<br/>08:00–17:00 (T+960–1440m)<br/>Credential harvesting, DC01<br/>foothold, IT Linux probing,<br/>management escalation"]
    D4["Day 4: IT-to-OT Pivot<br/>08:00–17:00 (T+1440–1920m)<br/>Pivot into VLAN 40 HMI,<br/>OT cron persistence,<br/>Modbus setpoint tampering"]
    D5["Day 5: Surge & Hotwash<br/>08:00–17:00 (T+1920–2400m)<br/>Coordinated IT+OT wave,<br/>executive comms pressure,<br/>ENDEX, AAR & full debrief"]
    D1 --> D2 --> D3 --> D4 --> D5
```

| Day | Theme | Exercise Clock Range | Primary Zones Hit | Key Training Objectives |
|---|---|---|---|---|
| **Day 1** | *Quiet Storm* — Onboarding, Baseline & Initial Foothold | `T+0m` – `T+480m` | VLAN 10 (IT), VLAN 20 (SOC) | Tool orientation, asset & account baselining, first alert triage, identifying anomalous discovery & staging on `WS01`/`WS02` |
| **Day 2** | *Digging In* — Persistence & Defense Evasion | `T+480m` – `T+960m` | VLAN 10 (IT) | Hunting scheduled tasks & rogue local users, spotting Sysmon tampering, executing live eradication without breaking services |
| **Day 3** | *Crown Jewels* — Credential Access & Domain Pivot | `T+960m` – `T+1440m` | VLAN 10 (IT: `DC01`, `velo`) | Detecting credential theft & lateral movement, protecting Active Directory (`meow.local`), investigating Linux infrastructure hosts |
| **Day 4** | *Crossing the Air-Gap* — IT-to-OT Pivot & Process Impact | `T+1440m` – `T+1920m` | VLAN 10 → VLAN 40 (OT) | Recognizing IT→OT pivot on `hmi`, monitoring FUXA/OpenPLC/Modbus registers, safe OT incident response without causing process outage |
| **Day 5** | *Full-Court Press* — Multi-Vector Surge, ENDEX & AAR | `T+1920m` – `T+2400m` | VLAN 10 + VLAN 40 | Operating under sustained tempo, coordinating IT + OT remediation simultaneously, executive SITREPs, full kill-chain Purple retrospective |

> **Exercise Clock Convention:** LUX pauses the exercise clock overnight (`17:00` → `08:00`). All `offset_minutes` values in `iron-water-5day-scenario.yml` and `msel-and-grading.md` count **active exercise minutes** (480 minutes per 8-hour day, excluding overnight pause).

---

## Range Architecture & Deployment Options

### Standard Multi-Team Architecture (Recommended)

Deploy **one isolated Ludus range slot per Blue Team** (`EX1`, `EX2`, …, `EXn`) using `ryokubaka-ludus-source-meow/training-range` (or `training-range-lite` for slim rehearsals), paired with a single shared out-of-scope `training-control-zone` attached under **Exercise → Teams & users → Caldera server** so Blue Teams never discover a Caldera VM inside their own range.

```mermaid
graph TB
    subgraph CTRL["LUX Control Plane"]
        LUX["LUX Web UI (HTTPS)<br/>Role-Based Cell Portal<br/>2-Stage Approval + QEMU Grading"]
    end
    subgraph SLOT["Per-Blue-Team Slot Range (EXn · 10.X.0.0/16)"]
        subgraph V99["VLAN 99 — Red Cell Only"]
            K1["kali01 + Adaptix C2<br/>10.X.99.1"]
            K2["kali02<br/>10.X.99.2"]
            CAL["caldera 5.2.0<br/>10.X.99.10:8888"]
        end
        subgraph V10["VLAN 10 — Blue IT (meow.local)"]
            DC["DC01 (Win2019)<br/>10.X.10.10"]
            WS1["WS01 (Win11)<br/>10.X.10.11"]
            WS2["WS02 (Win11)<br/>10.X.10.12"]
            AN["ANALYST01 (Win11)<br/>10.X.10.13"]
            VELO["velo (Velociraptor)<br/>10.X.10.20:8889"]
            OVAS["openvas (Greenbone)<br/>10.X.10.21:443"]
        end
        subgraph V20["VLAN 20 — Blue SOC"]
            SO["so35 (Security Onion 3.5)<br/>10.X.20.20:443"]
        end
        subgraph V50["VLAN 50 — Fake Internet"]
            INET["*-inet (Hollownet)<br/>DNS + HTTPS"]
        end
        subgraph V40["VLAN 40 — Blue OT / ICS"]
            HMI["hmi (FUXA)<br/>10.X.40.10:1881"]
            PLC["plc (OpenPLC v4)<br/>10.X.40.20:8443"]
            SIM["sim (Modbus Tank/Pump)<br/>10.X.40.30:502"]
        end
    end
    LUX -->|"Proxmox QEMU Guest Agent<br/>(Out-of-Band Grading + Caldera)"| SLOT
    CAL -.->|"Sandcat TCP 8888"| DC
    CAL -.->|"Sandcat TCP 8888"| WS1
    CAL -.->|"Sandcat TCP 8888"| WS2
    CAL -.->|"Sandcat TCP 8888"| HMI
    AN -->|"SOC Console"| SO
    WS1 -->|"Emulated user web traffic"| INET
    WS2 -->|"Emulated user web traffic"| INET
    HMI <-->|"Modbus TCP 502"| PLC
    HMI <-->|"Modbus TCP 502"| SIM
```

### Capacity Planning & Multi-Team Scaling

Always check LUX's header **Host Resources pill** (free RAM, CPU %, disk %) and deploy pre-flight capacity banner before provisioning slots.

| Blueprint Profile | VMs / Slot | RAM / Slot | vCPUs / Slot | Recommended Use Case |
|---|---|---|---|---|
| `training-range` + `training-control-zone` | 13 + router (+ 1 shared) | ~64 GB (+ 3 GB shared) | 30 (+ 2 shared) | Full 5-day Operation IRON WATER per team (IT + AD/BadBlood/ADCS + GHOSTS + Hollownet Fake Internet + SO + OT + Red Kali/Adaptix) |
| `training-range-lite` + `training-control-zone` | 3 + router (+ 1 shared) | ~8 GB (+ 3 GB shared) | 6 (+ 2 shared) | Dry runs, Red/White facilitator rehearsals, small lab servers (adapts Days 1–3 Windows `ws01` + Linux `target01` modules) |

> [!NOTE]
> The `training-range` figures above do not include the Hollownet VM. Use LUX's pre-deploy capacity banner for the exact total.

> [!TIP]
> **Hot Clone Acceleration:** When running 2 or more Blue Teams on `training-range`, create **one** Hot Clone source range from `training-range` 3–5 days before STARTEX (verifying Security Onion, Velociraptor, FUXA, OpenPLC, and Caldera are fully healthy and settled), then deploy each Blue Team slot (`EX1`, `EX2`, …) via **Hot Clone** in LUX. This reduces multi-slot provisioning from hours to minutes and guarantees identical starting baselines across teams.

### Baseline Lab Credentials (Control / Admin Reference)

Blue Teams receive **only** the Blue-scoped accounts listed in [blue-team-inbrief.md](blue-team-inbrief.md). Exercise Control and Red Cell retain the full matrix below:

| System / Scope | Username | Password / Key | Access Cell |
|---|---|---|---|
| Active Directory (`meow.local`) Domain Admin | `MEOW\domainadmin` | `password` *(rotate pre-STARTEX if desired)* | Blue, White (view-only) |
| Active Directory Standard User | `MEOW\domainuser` | `password` | Blue |
| Windows Local Admin (`DC01`/`WS01`/`WS02`/`ANALYST01`) | `localuser` | `password` | Blue |
| Security Onion 3.5 Web Console (`https://10.X.20.20`) | `onion@ludus.local` | `MeowMeow123` | Blue |
| Security Onion SSH | `onion` | `onion` | Blue / Admin |
| Velociraptor GUI (`https://10.X.10.20:8889`) | `admin` | `MeowMeow123` | Blue |
| OpenVAS / Greenbone (`https://10.X.10.21`) | `admin` | `MeowMeow123` | Blue |
| Linux Hosts (`velo`, `openvas`, `hmi`, `plc`, `sim`) | `debian` | `debian` | Blue / Admin |
| Kali Attack Boxes (`kali01`, `kali02`) | `kali` | `kali` | **Red ONLY** |
| Adaptix C2 (`https://10.X.99.1:4321/endpoint`) | *(any)* | `pass` | **Red ONLY** |
| MITRE Caldera 5.2.0 Red UI (`http://10.X.99.10:8888`) | `red` | `MeowRedPassword123!` | **Red / Control ONLY** |
| MITRE Caldera REST API Red Key | `KEY` header | `LUX-CALDERA-RED-KEY-CHANGE-ME` *(rotate in production!)* | **LUX Server ONLY** |

---

## Pre-Exercise Preparation Checklist (T-14 Days to T-0)

Things that are easiest to forget — complete these before STARTEX so Day 1 runs without technical friction:

### T-14 to T-7 Days (Infrastructure & Accounts)
- [ ] Enable the Cyber Training Exercise module in LUX (**Settings → Deploy & Integrations → Enable Cyber Training Exercise**, or `ENABLE_EXERCISE=true`).
- [ ] In **Exercise** setup, run **Set up prerequisites** if LUX lists anything missing. It adds the `ludus-source-meow` source, installs the global Ansible roles (`ryokubaka.ludus_caldera_server`, `ryokubaka.ludus_caldera_agent` `>=1.1.1`, `ryokubaka.ludus_securityonion`, `ryokubaka.ludus_sysmon`, `ryokubaka.ludus_velociraptor_*`, `ryokubaka.ludus_fuxa_hmi`, `ryokubaka.ludus_openplc`, `ryokubaka.ludus_process_sim`, `ryokubaka.ludus_openvas`).
- [ ] Verify Packer templates are built on Proxmox: `securityonion-3.5-x64-template`, `win2019-server-x64-template`, `win11-25h2-x64-enterprise-template`, `kali-x64-desktop-template`, `debian-13-x64-server-template`, `debian-12-x64-server-template` (Caldera).
- [ ] Check Proxmox host capacity via LUX's header resource pill (confirm `~66 GB × N slots` + ≥15% RAM headroom).
- [ ] Create LUX/PAM user accounts for every participant (`blue1a`, `blue1b`, …, `red1`, `white1`, `ctrl1`) — do **not** grant Ludus admin privileges to Blue, Red, or White exercise accounts.
- [ ] Rotate default Caldera red API key (`LUX-CALDERA-RED-KEY-CHANGE-ME`) if participants have external network access or prior familiarity with `ludus-source-meow`.

### T-5 to T-2 Days (Range Provisioning & Dry Run)
- [ ] Import [iron-water-5day-scenario.yml](iron-water-5day-scenario.yml) via **Exercise → Scenarios → Import .yml**, review its attacks and notifications, and save it.
- [ ] Create the exercise in LUX with **New exercise**: pick the scenario, add one blue team per slot, and drag each user to a team or cell.
- [ ] Deploy each team range (Blueprint or Hot Clone). LUX adds its VMs when the deploy ends; **Sync VMs** in the team's menu reads them again. Confirm VM classification (`cell`, `zone`, `os`, `roleTag`) matches expectations (`DC01`, `WS01`, `WS02`, `ANALYST01`, `velo`, `openvas`, `so`, `hmi`, `plc`, `sim` = Blue; `kali01`, `kali02`, `caldera` = Red).
- [ ] Complete post-deploy manual setup on every slot:
  - Open FUXA (`http://10.X.40.10:1881`) and confirm the **Plant** screen shows live values from the process simulator (`10.X.40.30:502`): tank level (reg 0), pump (reg 1), setpoint `50` (reg 2), and inlet valve (reg 3). The range deploy sets this up. Blue restores the setpoint by typing it there. OpenPLC (`10.X.40.20:8443`) answers Modbus only after someone uploads a program.
  - Verify Security Onion 3.5 (`https://10.X.20.20`) is receiving Elastic Agent + Sysmon telemetry from `DC01`, `WS01`, `WS02`, `ANALYST01`.
  - Verify Velociraptor (`https://10.X.10.20:8889`) shows all 4 Windows hosts online and green.
  - Verify Caldera (**Red operations** tab in LUX) shows **4 live trusted Sandcat agents** per slot: `DC01`, `WS01`, `WS02` (`blue-it`), and `hmi` (`blue-ot`).
  - Run a **test QEMU grading sweep** (`Grading → Check now`) and confirm `0` errors across Windows (`cmd.exe` ~1s), Linux (`/bin/sh` ~1s), and OT Modbus (`python3` FC03 on `sim:502`).
  - Test a Blue user login (confirm Red/White tabs & Red VMs are invisible), a White user login (confirm consoles are **view-only** and Approve button NEVER sends), and a Red user login (confirm Blue consoles are hidden and unapproved effects return `409`).
  - On the **Emulation** tab, confirm Hollownet is `Active` with its Root CA ready, and GHOSTS is `Running` on `WS01` and `WS02` with a domain user logged in.
  - Verify the ADCS CA on `DC01` publishes its templates and that Certification Services auditing records Event IDs `4886`/`4887` for a test request.
- [ ] Take a **Clean Baseline Snapshot** (`exercise_clean_snapshot`) on every slot via LUX!

### T-1 Day (Final Readiness)
- [ ] Confirm no team under **Teams & users** shows **Testing mode off**. LUX turns testing mode on for deployed Blue ranges; if a team shows it off, click **Turn on testing mode** after every role has finished.
- [ ] Confirm out-of-band communications channels (voice/chat rooms: `#ex-announcements`, `#blue-team-N`, `#white-cell`, `#red-cell`, `#excon-private`).
- [ ] Distribute [blue-team-inbrief.md](blue-team-inbrief.md) and individual LUX login credentials to Blue Teams.
- [ ] Hold a 30-minute Red + White + Control sync to confirm Day 1 MSEL timing, safety phrase (**"REAL WORLD / NO DUFF"**), and emergency kill-switch ownership.

---

## Safety, Rules of Engagement & Emergency Procedures

- **Real-World Break Word:** Prefix any non-exercise safety, hardware, or personal issue with **`NO DUFF`** / **`REAL WORLD`**. All simulation pauses immediately for affected personnel.
- **Exercise Scope Boundary:** All offensive and defensive actions stay strictly inside each slot's Proxmox VLANs (`10.X.10.0/24`, `10.X.20.0/24`, `10.X.40.0/24`, `10.X.50.0/24`, `10.X.99.0/24`). Targeting the LUX server, Proxmox hypervisor, WireGuard host, or another Blue Team's slot is strictly forbidden and grounds for immediate suspension.
- **Emergency Red Stop (Kill Switch):** White Cell, Exercise Control, or any LUX Admin can halt every team's Caldera operations with **Stop all attacks** at the top of the exercise page, one team's with **Red operations → Stop all**, or a single attack with **Stop**. Red Team must immediately freeze hands-on-keyboard activity on `kali01`/`kali02` when White Cell calls **`FREEZE RED`** in `#red-cell`.
- **No Unapproved Effects:** Every Caldera ability, manual-op step, and hands-on-keyboard exploit must be proposed in LUX and explicitly approved by White Cell/Control/Admin before Red Cell clicks **Run**.

---

## Post-Exercise Wrap-Up, AAR & Teardown (Day 5 + T+1)

1. **Freeze Grading (`15:00` Day 5):** Click **Check now** one final time, pause the exercise clock, and click **End** in LUX.
2. **Export Evidence & Reports:** From **Exercise → Grading**, export both the **HTML After-Action Report** (for leadership) and **Markdown AAR** (for archival/metrics) containing final scores, MTTR, notification MTTA, full effect timeline, and White Cell qualitative notes.
3. **Preserve Artifacts (Optional):** Before resetting or deleting slots, export any standout Blue Team hunt queries, Velociraptor notebooks, or Security Onion case notes for training reuse.
4. **Teardown / Reset:** Either roll back slots to `exercise_clean_snapshot` for the next cohort or destroy temporary ranges via LUX Administration once the AAR is archived.
