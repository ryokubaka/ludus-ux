# Cell Operations Manuals & Daily Battle Rhythm

> **AUDIENCE:** Exercise Control (ExCon), Range Admins, White Cell Assessors, Red Cell Operators.  
> **DO NOT DISTRIBUTE TO BLUE TEAMS.**

This guide defines exact operational responsibilities, LUX workflows, minute-by-minute timings, and contingency procedures for every cell across all 5 days of **Operation IRON WATER**.

---

## 1. Roles, Permissions & LUX Separation Matrix

LUX enforces cell isolation at the server level (`src/lib/exercise/access.ts`):

| Capability | Blue Cell | Red Cell | White Cell | Exercise Control | LUX Admin |
|---|---|---|---|---|---|
| Blue VMs (`DC01`, `WS01`, `WS02`, `ANALYST01`, `velo`, `openvas`, `so`, `hmi`, `plc`, `sim`) | Full interactive console + power | Hidden (`403`) | **Read-only (view-only) console**; power denied (`403`) | Read-only console | Full access |
| Red VMs (`kali01`, `kali02`, `caldera`) | Hidden (`403`) | Full interactive console + power | Hidden (`403`) | Read-only / Admin | Full access |
| Propose Red Effects / Caldera Abilities | Hidden (`403`) | **Yes** | No (`403`) | No (`403`) | **Yes** |
| Approve / Reject Pending Effects | Hidden (`403`) | No (`403`) | **Yes (Approve ONLY)** | **Yes (Approve ONLY)** | **Yes** |
| Send / Execute Approved Effects to Caldera | Hidden (`403`) | **Yes** | **Denied (`403`)** | Denied (`403`) | **Yes** |
| Kill Switch (`Stop` / `Stop all` / `Stop all attacks`) | Hidden (`403`) | No | **Yes** | **Yes** | **Yes** |
| Automated QEMU Grading & Scoreboard | Hidden (`403`) | Hidden (`403`) | **Full view + Run checks + Manual grade** | Full view | Full access |
| Notifications Queue | Receive Blue/All + Mark read/unread | Receive Red/All | Send/Deliver + View MTTA | Send/Deliver + View MTTA | Full access |
| Emulation Tab | Hidden (`403`) | Cover traffic summary (read-only) | **Adjust user noise, publish pages** | Manage | Full manage |
| Live Tab (team status, run of show) | Hidden | Hidden | Full view + **Send now** | Full view + Send now | Full access |
| Scenario Builder & Slot Lifecycle | Hidden (`403`) | Hidden (`403`) | View | Manage clock/injects | Full manage |

> [!IMPORTANT]
> **Strict 2-Stage Gate:** White Cell can **Approve** or **Reject** a pending Red effect, and can **never** click **Run** (`403`). Once approved, the effect moves to `approved` and Red Cell (or a LUX Admin acting on Red's behalf) explicitly clicks **Run** when ready on the MSEL clock.

---

## 2. Master Daily Battle Rhythm (Days 1–5)

Run this exact schedule each day (adjust wall-clock hours to your training site while preserving active exercise clock blocks):

| Wall Clock | Active ExClock Delta | Exercise Control (ExCon) | White Cell Assessors | Red Cell Operators | Blue Teams |
|---|---|---|---|---|---|
| **07:30 – 07:50** | *(Clock Paused)* | Verify Proxmox host health (LUX header pill), confirm all slot VMs powered on, check Caldera agents (`DC01`, `WS01`, `WS02`, `hmi`) green | Review today's MSEL block & grading checks; verify all prior day artifacts/notes logged | Stage today's first Caldera proposals in LUX (`pending`); verify `kali01`/`Adaptix` ready | *(Not yet in room)* |
| **07:50 – 08:00** | *(Clock Paused)* | Quick 10-min Red + White sync: approve Day's opening wave (`pending` → `approved`), confirm any slot-specific pacing adjustments | Approve opening wave in LUX (do not send) | Confirm approved queue ready to fire at `08:30+` | Arrive & sign in to LUX |
| **08:00 – 08:15** | **Resume Clock** (`+0m` to `+15m`) | Resume exercise clock in LUX; verify morning scheduled Notification fires | Monitor Blue Notification acknowledgement latency (MTTA) | Hold offensive fire during 15-min morning comms check | Stand-up, tool check, ack morning notification |
| **08:15 – 10:15** | `+15m` to `+135m` | Monitor host RAM/CPU & check sweep logs | Observe Blue consoles (view-only); approve Wave 1 & Wave 2 proposals; watch QEMU sweeps | Execute Morning Wave 1 & Wave 2 approved effects; capture inline Caldera `View output` evidence | Hunt, detect, triage, contain & submit IRs |
| **10:15 – 10:30** | `+135m` to `+150m` | Brief mid-morning pacing check in `#white-cell` | Assess if any Blue Team is severely stuck (deliver hint inject if warranted) | Queue late-morning follow-up proposals | Active watch / break rotation |
| **10:30 – 12:00** | `+150m` to `+240m` | Verify mid-day QEMU check sweep (`0` errors) | Grade qualitative IR submissions; verify score/MTTR timelines | Execute Late-Morning Wave; record timestamps & artifacts for Purple Time | Deep-dive IR, eradication, verification |
| **12:00 – 13:00** | *(Pause Clock)* | **Pause exercise clock** in LUX for lunch (freezes scheduled injects & MTTR accrual) | Mid-day calibration across slots (ensure multi-team fairness) | Lunch; verify no runaway autonomous scripts; prepare Afternoon Wave proposals | Lunch break |
| **13:00 – 15:30** | **Resume Clock** (`+240m` to `+390m`) | Resume exercise clock; verify afternoon notifications deliver | Approve & monitor Afternoon Wave; observe OT/IT defense in view-only console; deliver management pressure injects | Execute Afternoon Wave (Caldera + approved hands-on Kali/Adaptix actions); log screenshots/outputs for Purple Time | Afternoon watch, containment, OT verification |
| **15:30 – 15:45** | `+390m` to `+405m` | Call **`END OF ACTIVE PLAY — DAY X`** in `#ex-announcements` | Run final daily **`Check now`** sweep in LUX Grading; lock Day X score snapshot | Stop all active attacks; confirm active ops paused/killed cleanly; finalize today's Purple Time slide/notes | Wrap final remediations; submit `15:45` Daily SITREP |
| **15:45 – 16:00** | *(Pause Clock)* | **Pause exercise clock** in LUX | Review Blue SITREPs; quick 10-min Red + White Purple Time check (verify zero next-day spoilers!) | Verify Purple Time walkthrough covers *only* today's actions | Finalize SITREP & prepare questions for Purple Time |
| **16:00 – 16:45** | *(Clock Paused)* | Facilitate **Purple Time** room/bridge (keep strictly to 45 mins) | Co-facilitate: highlight standout Blue detections, common blind spots, and rubric lessons | Present Day X walkthrough from [purple-time-guides.md](purple-time-guides.md) (show real Caldera output & KQL/VQL queries) | Participate in Purple Time Q&A, tune detections |
| **16:45 – 17:00** | *(Clock Paused)* | Capture daily state; confirm clean/expected overnight VM state; log any host maintenance | Record qualitative Day X scores & assessor notes | Clean up any unintended side effects (leave only planned overnight state if any) | Update team hunt notes; sign out |

---

## 3. Exercise Control (ExCon) & Range Admin SOP

### Day-0 Setup in LUX (Step-by-Step)
1. **Import the Scenario:**
   - Open **Exercise → Scenarios**.
   - Click **Import .yml** and choose [iron-water-5day-scenario.yml](iron-water-5day-scenario.yml) (or build your own in the scenario builder).
   - Save it on the **Review** step. Each save is a new version, and saved versions never change. Use **View** on a saved version to read its attacks, notifications, and YAML in LUX.
2. **Create Exercise & Slots:**
   - Click **New exercise**, select the *Operation IRON WATER* scenario, set starting score `100` (or `200` for 5-day headroom—see [msel-and-grading.md](msel-and-grading.md)), and check interval `60` seconds.
   - Add one slot per Blue Team (`Blue Team 1 → EX1`, `Blue Team 2 → EX2`, …), selecting either the `training-range` blueprint or your pre-built **Hot Clone** source.
   - Drag each participant to a blue team, **Red cell**, **White cell**, or **Exercise control**. You can change this later under **Teams & users**. For large cohorts, limit an assessor to one team in the menu on their name.
3. **Provision, Sync & Snapshot:**
   - Click **Deploy** on each team and wait for **Ready**. LUX adds the VMs by itself. Verify that **Caldera server** shows it is connected, verify all 4 Sandcat agents (`DC01`, `WS01`, `WS02`, `hmi`), and click **Take clean snapshot** (`exercise_clean_snapshot`).
   - LUX automatically places deployed Blue ranges into Ludus **Testing Mode** (`block_internet: true`), so no external Internet traffic can leak while Hollownet simulates web and DNS inside the range. Confirm no team under **Teams & users** shows **Testing mode off**.
   - On the **Emulation** tab, confirm Hollownet (VLAN 50) is `Active` and GHOSTS is `Running` on `WS01`/`WS02` before taking the snapshot.
4. **Optional Air-Gapped Gateway Bridge:**
   - If the exercise server is air-gapped and receives external threat-intel or Red proposals via a separate Gateway mini PC, issue a scoped token on the **Gateway** tab and verify **Unplug** works before STARTEX.

### Clock Discipline & PAUSEX Blue Cutoff
- **Always pause the exercise clock** during lunch (`12:00–13:00`), Purple Time (`15:45–17:00`), overnight (`17:00–08:00`), and any `NO DUFF` technical pause.
- **PAUSEX Enforcement:** Clicking **Pause** immediately suspends Blue Team VM listing, consoles, SPICE downloads, and power controls, and forcefully disconnects any active Blue VNC WebSocket consoles (closing with code `4008`) while revoking pending Blue console tokens. White Cell (view-only), Red Cell, Exercise Control, and LUX Admins retain normal access during pause.
- **Manual-Send Notification Queue:** Queued scenario notifications (`offset_minutes` in `iron-water-5day-scenario.yml`) are **never auto-sent**. When the active exercise clock reaches a notification's target `T+Xm`, LUX marks it as due and pops a toast for White/Control/Admin, who then click **Send now** (also possible ahead of schedule) or hold it until the team is ready.

---

## 4. White Cell Assessor SOP

White Cell is the **referee, safety officer, narrator, and grader**. White Cell never plays Red and never hints away the core challenge unless ExCon authorizes a pacing nudge.

### Approval Gate Protocol (`Red operations` Tab)
Before clicking **Approve** on any pending Red proposal, verify four checks (takes ~15 seconds):
1. **Timing:** Does the proposal align with the current Day/Wave window in [msel-and-grading.md](msel-and-grading.md)?
2. **Target & Scope:** Is the target VM a valid Blue asset for today's phase (e.g., **do NOT approve VLAN 40 OT effects before Day 4**, or the AD CS effect before Day 3)?
3. **Fairness Across Slots:** If running multiple Blue Teams, confirm Red has proposed the equivalent wave across *all* slots within a ±10-minute window.
4. **Slot Stability:** Confirm the target slot isn't currently recovering from a technical outage or hypervisor issue.

- Click **Approve** (transitions `pending` → `approved`; Red still must click **Run**) or **Reject** (transitions `pending` → `rejected` and automatically discards any paused Caldera link to `status: -2`).

### View-Only Observation Protocol (`VMs` Tab)
- White Cell consoles are enforced **read-only at the RFB/WebSocket layer** (`rfb-view-only-filter.ts`). Open Blue Team's `ANALYST01` or `so35` console to watch live triage, Velociraptor hunts, and FUXA monitoring without any risk of moving their cursor.
- Log observable milestones with timestamps for qualitative grading:
  - First sighting of an alert/IOC (`Time to Detect` — TTD)
  - Hypothesis formation & host pivot
  - Containment action & verification check

### Grading & Notification Queue Protocol
- **Live tab:** Keep it open while the clock runs. **Teams** puts the team that has left a notification unread longest at the top and highlights it after 15 minutes. **Run of show** lists late notifications first, with **Send now** on each.
- **Automated Sweeps:** LUX's background scheduler runs out-of-band QEMU guest-agent checks every `checkIntervalSeconds` (default `60s`), serialized per VM so probes never contend. Use **Grading → Check now** before Purple Time and before ENDEX to capture an exact point-in-time snapshot.
- **Manual Grades:** For non-automated objectives (e.g., quality of an Incident Report, OT safety communication before changing a PLC state, or hands-on-keyboard Kali/Adaptix actions without a catalog check), record a manual grade note in LUX's Grading view.
- **Notifications & MTTA:** Queued notifications stay under **Notifications → Saved** until White/Control/Admin clicks **Send now**, at the planned time or earlier. Once sent, monitor Blue acknowledgement latency; if a Blue Team leaves a critical notification unacknowledged for >30 minutes, check whether they missed the tab badge or are tunnel-visioned on a single host—note it for Purple Time.

### Emulation & Fake Internet (`Emulation` Tab)
- **User noise:** GHOSTS domain users on `WS01`/`WS02` browse the Fake Internet and work in Word and PowerPoint continuously. Per workstation, choose a profile, toggle web and Office activity, set the interval, then **Save**, **Start**, or **Stop**. Raise noise to hide less in a strong team's view; use **Quiet (Low Noise)** for a team that is stuck.
- **Fairness:** apply the same profile and interval to every slot at about the same time, and note each change in the AAR.
- **Scenario pages:** under **Fake internet**, use **Publish** to put breaking news or a vendor advisory on a Fake Internet domain (for example `epa-water-alerts.gov` or `scada-vendor-updates.com`) to reinforce an MSEL inject. Pages go live within 5 seconds. They exist only inside that team's range, so publish to each slot.
- **Who is signed in:** each workstation shows its account and password. To change the user, pick another `EmulatedUsers` account under **Signs in as**; the workstation restarts, so do it between waves, not during one.
- **Recovery:** if users stop generating web traffic, check the Hollownet status and use **Restart**.

---

## 5. Red Cell Operator SOP

Red Cell's job is to be a **disciplined, realistic, instructive adversary**—not to "win" by crashing the range on Day 1.

### Three Execution Paths in LUX
1. **Graded Catalog Effects (Primary Scoring Truth):**
   - On **Red operations**, pick the MSEL effect (`drop-blue-file`, `create-scheduled-task`, `create-blue-account`, `disable-blue-service`, `drop-linux-file`, `tamper-ot-setpoint`, etc.), select the Blue slot & target VM, verify parameters match the MSEL, and click **Propose**.
   - Wait for White Cell **Approve**, then click **Run** to record Red ground truth and arm the automated QEMU check.
   - Execute the matching payload via Caldera (Path 2) or hands-on Kali/Adaptix (Path 3) so the artifact actually lands on the target host!
2. **Direct Caldera Abilities & Manual-Mode Operations (Automated ATT&CK):**
   - **Direct Ability:** Pick the target Sandcat agent (`WS01`, `WS02`, `DC01`, or `hmi`), filter by platform (`windows` / `linux`) and technique, propose it, wait for White Cell **Approve**, then click **Run**. After the agent's beacon (30–60s), click **View output** inline in LUX to confirm `exit 0` and capture `stdout` for Purple Time!
   - **Manual-Mode Operation (`autonomous: 0`):** Click **Start operation** with an adversary profile (e.g., `Discovery`, `Enumerator`). Every step pauses at `status: -1` in Caldera. Click **Send waiting steps for approval**, wait for White Cell approval, and send step-by-step.
   - Need the full Caldera UI? Click **Open Caldera** or **VM console** on the same tab.
3. **Hands-On-Keyboard (`kali01` + Adaptix C2 / `kali02`):**
   - Reserved for Day 3+ lateral movement, Kerberoasting/credential relay, Day 4 OT Modbus writes (`sim:502`), and Day 5 adaptive responses.
   - On **Red infrastructure**, add a redirector with its listener, build a payload, **Publish** it, then **Deliver** it to a target. Delivery only saves the file: agree with White Cell who opens it on the target (playing the user who was tricked).
   - **Mandatory Rule:** Even for hands-on Kali/Adaptix actions, **always** file a matching LUX effect proposal first (so White Cell approves it, Red ground truth is timestamped in the audit log, and QEMU grading tracks it).

### Red Cell Pacing & OPSEC Rules
- **Do Not Retype:** In manual red operations, **Start from an earlier proposal** (or **Use again** on an attack) fills the form from a previous wave or exercise.
- **Respect the Day Gate:** Never touch `DC01` persistence before Day 3, and never touch VLAN 40 OT (`hmi`/`plc`/`sim`) before Day 4 `08:30`.
- **Keep Telemetry Alive Until Scheduled:** Do not disable Security Onion, Velociraptor server, or `Sysmon64` outside the specific Day 2 / Day 5 MSEL injects (`MSEL-204`, `MSEL-501`). Blinding Blue on Day 1 ruins the training value.
- **Document Everything As You Go:** Copy each executed command, timestamp, and LUX `View output` snippet straight into your Day X Purple Time scratchpad so the `16:00` debrief is effortless and accurate.
- **If Blue Evicts You Cleanly, Celebrate It:** Do not rage-escalate off-script. Log the eviction time (good for Blue's MTTR!) and wait for the next scheduled MSEL wave or ask White Cell for an approved re-entry inject.

---

## 6. Contingency & Troubleshooting Playbook

| Scenario | Immediate Action | Owner |
|---|---|---|
| **Blue Team accidentally kills `QEMU-GA` on a VM** | QEMU grading sweep shows `status: error` (`QEMU guest agent is not running`). White Cell notifies Blue Team via **Notifications** (`NO DUFF — Technical`) to restart `QEMU-GA` / `qemu-guest-agent` immediately; scores do **not** falsely mark `blocked`. | White Cell / Admin |
| **Security Onion (`so35`) RAM spikes or Kibana sluggish** | Check LUX header resource pill; SSH to `so35` (`onion`) and check `so-status`. Pause exercise clock if telemetry is down >10 minutes so Blue is not penalized during sensor recovery. | Range Admin / ExCon |
| **Sandcat agent stops beaconing (Blue killed `sandcat.exe`)** | Expected defensive win if Blue discovered and terminated it! Log Blue's detection credit. For subsequent days' MSEL waves, Red either uses an approved alternate host (`WS02`/`DC01`), uses hands-on `kali01`/Adaptix, or ExCon authorizes a scheduled re-entry phish inject. | Red + White Cell |
| **Blue Team completely breaks a VM (unbootable / deleted AD)** | Pause that slot's clock/Red wave; Range Admin restores the single VM from `exercise_clean_snapshot` (or full slot rollback via **Reset** on the team under **Teams & users** if catastrophic) and documents the availability penalty in White Cell notes. | Range Admin / ExCon |
| **Emulated users stop, or web traffic fails on workstations** | Open **Emulation**: confirm the real internet is blocked, restart Hollownet if `Stopped`, then **Start** GHOSTS on the affected workstation. Tell Blue with a `NO DUFF — Technical` notification if telemetry was affected. | White Cell / Admin |
| **Red Team accidentally runs an unapproved or off-day action** | White Cell immediately clicks **Stop all attacks** at the top of the exercise page and calls `FREEZE RED`. ExCon pauses clock, assesses impact, cleans up the out-of-scope artifact, and logs an incident note. | White Cell + ExCon |
| **One Blue Team is far ahead / far behind in a multi-team cohort** | Keep the core MSEL timing identical for scoring fairness. Give ahead teams optional **Bonus Hunt Injects** (e.g., open-ended Velociraptor threat hunt or OpenVAS remediation report); give struggling teams structured **Help Desk / ISAC Tip Notifications** (noted by White Cell for qualitative context). | White Cell + ExCon |
| **Host RAM hits `tight` or `insufficient` in LUX header** | Do not provision new slots; stop unused non-exercise ranges in LUX Dashboard; check `so35` (20 GB) and `openvas` (8 GB) memory usage. | Range Admin |
