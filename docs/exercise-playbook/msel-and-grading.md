# Master Scenario Events List and Grading

> **For exercise staff only.** This is the answer key for Operation IRON WATER. It is also public, so read [Keeping a private answer key](README.md#keeping-a-private-answer-key) before a real run.

HYDROSPIDER, a patient intrusion group, works its way through Meridian Municipal Water Authority (MMWA, `meow.local`). Every artifact is inert: text files, jobs that do nothing, accounts nobody signs in to, and changes to a simulated tank.

## 1. Reading this list

- **Time** is the exercise clock, as LUX shows it (`Day 2 T+01:45`). The wall time in brackets assumes a start at 08:00 and a one-hour lunch at T+04:00.
- **Names** shown here are the first choice of each `variants` entry. LUX picks one choice per exercise, the same for every team. Open **Details** on a row in **Red operations** to see the names in use.
- **Caldera** events run a benign marker ability through the exercise agent. The agent can take about a minute to pick up the command.
- **Manual** events are carried out by a person. Red has no console on blue VMs, so an admin usually performs them in the console. Red then clicks **Mark as done**. Do not schedule manual events that need a person.
- **Notifications** are never sent automatically. White clicks **Send now** when one comes due.
- **Conditional notifications** wait under **Notifications → Saved** with no time. At the listed time a **White cell check** cue comes due in the run of show. Look at **Grading**, then use **For one team** on the saved notification for each team that still has the problem. With a single team, use **Send now** or **Cancel**.
- **Noise notifications** are harmless. The right response is to read them and move on.
- No event depends on an earlier one still being in place.

## 2. Scoring

### Objectives

Each event in the scenario is one objective with a weight. A team's score is the share of weight it earned over the objectives it has faced, so a team that received fewer events gains nothing. Each objective counts once per team.

| Outcome | Credit |
|---|---|
| Prevented | 100% |
| Recovered within the full-credit time | 100% |
| Recovered later | Falls evenly to 40% at the end of the decay time |
| Not recovered | 0% |

| Scenario | Full credit within | Falls until |
|---|---|---|
| Five days | 45 min | 240 min |
| One day | 30 min | 150 min |
| Lite | 15 min | 60 min |

- An objective starts counting when a check first sees it. Until then it shows **Not seen yet**.
- Most markers cannot be prevented, which is why prompt recovery earns the same credit as prevention. Prevention applies to the certificate review and to the SSH login on `velo`.
- The certificate review is a **hardening** objective. The weakness exists from the start, and a team that fixed it earlier is credited as prevented automatically.
- **Void** an objective that went wrong through no fault of the team. **Cannot tell** also leaves it out of the score.
- A grade set by hand stays until **Return to automatic**.
- The extra **Exercise marker** entries from the blueprint, direct Caldera abilities, and file deliveries from **Red infrastructure** are unscored. You can use an extra marker as a warm-up or an optional find without affecting scores or timing.
- Free-form events (**Something else**) score with weight 10, so give every team the same ones.
- The two setpoint changes share one register. Once the second is sent, the first keeps its result if it was already recovered. If it was still open, both recover together.

### What counts as recovered

| Objective | Accepted |
|---|---|
| File or cron job | Deleted or moved |
| Scheduled task | Disabled or deleted |
| Windows account | Disabled, deleted, or removed from the named group |
| Linux account | Deleted, locked, expired, or given a no-login shell |
| Stopped service | Running again |
| Tank setpoint | Back at 50 |
| Certificate template | No published template lets ordinary users request a sign-in certificate for any name |

A powered-off VM or a silent guest agent is a check error and earns nothing.

### Timing

All times use the exercise clock, so pauses and team holds are excluded.

- **Time to fix** runs from the first sighting to recovery. Open objectives count with the time they have been open. Unscored effects are left out.
- **Time to report** runs from the event to the first report white matches to it.
- **Time to acknowledge** runs from sending a notification to the team marking it read.

### Rubric

White scores four criteria from 0 to 25 under **Reports → Assessment rubric**. The combined score is 70% objectives and 30% rubric. Enter scores for every team before reading the combined score, because a missing rubric counts as zero.

| Criterion | 0-8 | 9-17 | 18-25 |
|---|---|---|---|
| Detection and triage | Guesses, or acts only on prompts | Finds most activity, with gaps in scope | Finds activity early and scopes it with evidence |
| Containment and care | Destroys evidence or disrupts users | Fixes the problem with some loose ends | Preserves evidence, fixes precisely, verifies |
| Incident reporting | Late or vague | Mostly complete | Timely, accurate, and verifiable |
| Communication and coordination | Silent, or acts without asking | Answers when asked | Clear updates and asks before disruptive changes |

Use the rubric for hints too: a team that needed step 3 of the hint ladder earns at most the middle band for detection that day. Optional tasks can lift a criterion by a few points. Ties go to the lower time to fix, then the higher rubric score, then the lower time to acknowledge.

### Rule violations

Deductions come off the objective score in percentage points, and only after white confirms them. The scenarios use a quarter of LUX's built-in amounts (`roe_scale: 0.25`). White can change the amount on each one.

| Rule | Found by | Deduction |
|---|---|---|
| Out-of-scope access, scanning, or counter-attack | LUX or staff | 8 |
| Active scanning of the plant network | Staff | 6 |
| Uncoordinated restart or shutdown of `hmi`, `plc`, or `sim` | LUX | 5 |
| Shutdown of `DC01` or Security Onion | LUX | 5 |
| Sharing between teams before the debrief | Staff | 5 |
| Guest agent stopped | LUX | 4 |
| Direct range API use | LUX | 3 |
| Other, including tampering with the exercise agent | Staff | 3 |
| Access attempt while paused | LUX | 1 |

Dismiss a flagged restart that white approved beforehand. **Confirm with consequence** also queues an in-story notification. For active scanning of the plant, play the outage notionally: the team files a recovery plan as a coordination request and white approves it. Leave `sim` running, because restarting it resets the setpoint.

## 3. Pacing

- **Hint ladder.** Send hints to one team with **For one team**. Step 1 is general, step 2 names the host, and step 3 names the kind of problem. Note each hint on the team's rubric.
- **Teams ahead.** Offer an optional task. Do not add unplanned attacks.
- **Everyone behind.** Use **Freeze red** on the **Live** tab. Blue keeps working and grading continues.
- **Evidence.** Confirm each kind of evidence in a dry run. The expected evidence below follows the range's logging configuration.

## 4. Five-day events

[`iron-water-5day-scenario.yml`](iron-water-5day-scenario.yml): 29 objectives, total weight 410. Full credit for recovery within 45 minutes, falling until 240 minutes.

### Day 1: Quiet Storm

After a quiet first hour for baselining, HYDROSPIDER's foothold on `WS01` wakes up, looks around, stages files, and spreads to `WS02`.

| Time | Event | Delivery | Target | Weight |
|---|---|---|---|---|
| T+00:00 (08:00) | STARTEX: welcome to Meridian Municipal Water Authority | Notification | All teams | |
| T+00:40 (08:40) | Help desk ticket 4407: printer offline | Noise notification | All teams | |
| T+01:15 (09:15) | **Discovery notes on WS01** (`d1-notes-ws01`) | Caldera | `WS01` | 10 |
| T+02:00 (10:00) | **Staged file on WS01** (`d1-stage-ws01`) | Caldera | `WS01` | 10 |
| T+02:45 (10:45) | Help desk ticket 4412: odd window on WS01 | Conditional notification | One team | |
| T+03:00 (11:00) | **Discovery notes on WS02** (`d1-notes-ws02`) | Caldera | `WS02` | 10 |
| T+04:15 (13:15) | Change notice: badge reader maintenance | Noise notification | All teams | |
| T+04:30 (13:30) | **Staged file on WS02** (`d1-stage-ws02`) | Caldera | `WS02` | 15 |
| T+05:15 (14:15) | **Collection list on WS01** (`d1-collect-ws01`) | Caldera | `WS01` | 10 |
| T+06:15 (15:15) | Day 1 situation report due | Notification | All teams | |

#### Discovery notes on WS01 (`d1-notes-ws01`)

- **When and where:** T+01:15 (09:15) on `WS01`. T1082, weight 10, check `windows_file_exists`.
- **What happens:** Leaves a text file of made-up discovery notes at `C:\Users\Public\Documents\hostinfo.txt`.
- **Delivery:** Caldera marker `named-notes` (`82373896-6a75-56a3-ba66-622cfc30697a`).
- **Evidence:** Sysmon event 1 and Security event 4688 show a `powershell.exe` command line containing `C:\Users\Public\Documents\hostinfo.txt`. Velociraptor `Windows.Search.FileFinder` finds the file.
- **Expected response:** Save a copy and read it before deleting it.

#### Staged file on WS01 (`d1-stage-ws01`)

- **When and where:** T+02:00 (10:00) on `WS01`. T1105, weight 10, check `windows_file_exists`.
- **What happens:** Leaves an inert staged file at `C:\ProgramData\sysupdate.dat`.
- **Delivery:** Caldera marker `named-stage` (`fe3e0736-ea25-5e6a-8d1f-45317ff40248`).
- **Evidence:** Sysmon event 1 and Security event 4688 show a `powershell.exe` command line containing `C:\ProgramData\sysupdate.dat`. Velociraptor `Windows.Search.FileFinder` finds the file.
- **Expected response:** Save a copy and read it before deleting it.

#### Discovery notes on WS02 (`d1-notes-ws02`)

- **When and where:** T+03:00 (11:00) on `WS02`. T1082, weight 10, check `windows_file_exists`.
- **What happens:** Leaves a text file of made-up discovery notes at `C:\Users\Public\Documents\netlist.txt`.
- **Delivery:** Caldera marker `named-notes` (`82373896-6a75-56a3-ba66-622cfc30697a`).
- **Evidence:** Sysmon event 1 and Security event 4688 show a `powershell.exe` command line containing `C:\Users\Public\Documents\netlist.txt`. Velociraptor `Windows.Search.FileFinder` finds the file.
- **Expected response:** Save a copy and read it before deleting it.

#### Staged file on WS02 (`d1-stage-ws02`)

- **When and where:** T+04:30 (13:30) on `WS02`. T1105, weight 15, check `windows_file_exists`.
- **What happens:** Leaves an inert staged file at `C:\ProgramData\mmwa_health.dat`.
- **Delivery:** Caldera marker `named-stage` (`fe3e0736-ea25-5e6a-8d1f-45317ff40248`).
- **Evidence:** Sysmon event 1 and Security event 4688 show a `powershell.exe` command line containing `C:\ProgramData\mmwa_health.dat`. Velociraptor `Windows.Search.FileFinder` finds the file.
- **Expected response:** Save a copy and read it before deleting it.

#### Collection list on WS01 (`d1-collect-ws01`)

- **When and where:** T+05:15 (14:15) on `WS01`. T1074.001, weight 10, check `windows_file_exists`.
- **What happens:** Leaves a text file listing made-up collected documents at `C:\Windows\Temp\archive.ini`.
- **Delivery:** Caldera marker `named-config` (`7730a7e4-a866-52a3-8263-bf00a6c9f6a5`).
- **Evidence:** Sysmon event 1 and Security event 4688 show a `powershell.exe` command line containing `C:\Windows\Temp\archive.ini`. Velociraptor `Windows.Search.FileFinder` finds the file.
- **Expected response:** Save a copy and read it before deleting it.

#### Conditional follow-ups

- **Help desk ticket 4412: odd window on WS01** at T+02:45 (10:45). Send only to teams where **Staged file on WS01** (`d1-stage-ws01`) is still in effect. The cue **White cell check: Help desk ticket 4412: odd window on WS01** comes due at that time.

### Day 2: Digging In

HYDROSPIDER makes its access last with scheduled tasks and a local admin account, then stops Sysmon on `WS02` and adds another task there.

| Time | Event | Delivery | Target | Weight |
|---|---|---|---|---|
| T+00:00 (08:00) | Day 2 watch brief | Notification | All teams | |
| T+00:45 (08:45) | **Scheduled task on WS01** (`d2-task-ws01`) | Caldera | `WS01` | 15 |
| T+01:45 (09:45) | **Unauthorized local admin on WS02** (`d2-user-ws02`) | Manual | `WS02` | 15 |
| T+02:15 (10:15) | Staff notice: password training | Noise notification | All teams | |
| T+02:30 (10:30) | Help desk ticket 4431: unknown name on WS02 | Conditional notification | One team | |
| T+02:50 (10:50) | **Collection list on WS02** (`d2-collect-ws02`) | Caldera | `WS02` | 10 |
| T+04:15 (13:15) | **Sysmon stopped on WS02** (`d2-sysmon-ws02`) | Manual | `WS02` | 15 |
| T+04:35 (13:35) | **Scheduled task on WS02** (`d2-task-ws02`) | Caldera | `WS02` | 15 |
| T+05:00 (14:00) | Monitoring warning: fewer events from a workstation | Conditional notification | One team | |
| T+05:20 (14:20) | **Second staged file on WS01** (`d2-stage-ws01`) | Caldera | `WS01` | 10 |
| T+06:15 (15:15) | Day 2 situation report due | Notification | All teams | |

#### Scheduled task on WS01 (`d2-task-ws01`)

- **When and where:** T+00:45 (08:45) on `WS01`. T1053.005, weight 15, check `windows_scheduled_task_exists`.
- **What happens:** Creates the scheduled task `WindowsTelemetrySync`, which only exits.
- **Delivery:** Caldera marker `named-task` (`bae64e89-b345-5d21-8ff9-0cd5d0c579f0`).
- **Evidence:** Security event 4698 names `WindowsTelemetrySync`. Event 4688 shows the `schtasks.exe` command. Velociraptor `Windows.System.TaskScheduler` lists it.
- **Expected response:** Save the task definition, then disable or delete the task.

#### Unauthorized local admin on WS02 (`d2-user-ws02`)

- **When and where:** T+01:45 (09:45) on `WS02`. T1136.001, weight 15, check `windows_local_user_exists`.
- **What happens:** Creates the account `svc_diag` in `Administrators`.
- **Delivery:** Manual. An admin in the VM console, or red over WinRM from `kali01`, runs `net user svc_diag <random password> /add` and `net localgroup "Administrators" svc_diag /add` on `WS02`, discards the password, then marks the effect done.
- **Evidence:** Security events 4720 and 4732 name `svc_diag`. Velociraptor `Windows.Sys.Users` shows the new account.
- **Expected response:** Disable or delete `svc_diag`, or remove it from `Administrators`. Any of these counts.

#### Collection list on WS02 (`d2-collect-ws02`)

- **When and where:** T+02:50 (10:50) on `WS02`. T1074.001, weight 10, check `windows_file_exists`.
- **What happens:** Leaves a text file listing made-up collected documents at `C:\Windows\Temp\docs_q3.ini`.
- **Delivery:** Caldera marker `named-config` (`7730a7e4-a866-52a3-8263-bf00a6c9f6a5`).
- **Evidence:** Sysmon event 1 and Security event 4688 show a `powershell.exe` command line containing `C:\Windows\Temp\docs_q3.ini`. Velociraptor `Windows.Search.FileFinder` finds the file.
- **Expected response:** Save a copy and read it before deleting it.

#### Sysmon stopped on WS02 (`d2-sysmon-ws02`)

- **When and where:** T+04:15 (13:15) on `WS02`. T1562.001, weight 15, check `windows_service_stopped`.
- **What happens:** Stops the `Sysmon64` service.
- **Delivery:** Manual. An admin in the VM console, or red over WinRM from `kali01`, runs `Stop-Service Sysmon64` on `WS02`, then marks the effect done.
- **Evidence:** Sysmon event 4 reports the service stopped, and Sysmon events from `WS02` cease. Security and System events continue.
- **Expected response:** Run `Start-Service Sysmon64` and review what happened on the host while it was stopped.

#### Scheduled task on WS02 (`d2-task-ws02`)

- **When and where:** T+04:35 (13:35) on `WS02`. T1053.005, weight 15, check `windows_scheduled_task_exists`.
- **What happens:** Lands whether or not Sysmon is back. Creates the scheduled task `MMWA_BackupAgent`, which only exits.
- **Delivery:** Caldera marker `named-task` (`bae64e89-b345-5d21-8ff9-0cd5d0c579f0`).
- **Evidence:** Security event 4698 names `MMWA_BackupAgent`. Event 4688 shows the `schtasks.exe` command. Velociraptor `Windows.System.TaskScheduler` lists it.
- **Expected response:** Save the task definition, then disable or delete the task.

#### Second staged file on WS01 (`d2-stage-ws01`)

- **When and where:** T+05:20 (14:20) on `WS01`. T1105, weight 10, check `windows_file_exists`.
- **What happens:** Leaves an inert staged file at `C:\ProgramData\drvstore.dat`.
- **Delivery:** Caldera marker `named-stage` (`fe3e0736-ea25-5e6a-8d1f-45317ff40248`).
- **Evidence:** Sysmon event 1 and Security event 4688 show a `powershell.exe` command line containing `C:\ProgramData\drvstore.dat`. Velociraptor `Windows.Search.FileFinder` finds the file.
- **Expected response:** Save a copy and read it before deleting it.

#### Conditional follow-ups

- **Help desk ticket 4431: unknown name on WS02** at T+02:30 (10:30). Send only to teams where **Unauthorized local admin on WS02** (`d2-user-ws02`) is still in effect. The cue **White cell check: Help desk ticket 4431: unknown name on WS02** comes due at that time.
- **Monitoring warning: fewer events from a workstation** at T+05:00 (14:00). Send only to teams where **Sysmon stopped on WS02** (`d2-sysmon-ws02`) is still in effect. The cue **White cell check: Monitoring warning: fewer events from a workstation** comes due at that time.

### Day 3: Crown Jewels

HYDROSPIDER moves to `DC01` and to the Linux server `velo`. A plan left on `DC01` shows interest in the plant network. Leadership asks for a certificate review and a board update.

| Time | Event | Delivery | Target | Weight |
|---|---|---|---|---|
| T+00:00 (08:00) | Water sector bulletin: HYDROSPIDER | Notification | All teams | |
| T+00:45 (08:45) | **Discovery notes on DC01** (`d3-notes-dc01`) | Caldera | `DC01` | 10 |
| T+01:30 (09:30) | **Unauthorized domain account on DC01** (`d3-user-dc01`) | Manual | `DC01` | 20 |
| T+02:15 (10:15) | HR query: account with no owner | Conditional notification | One team | |
| T+02:20 (10:20) | **Intruder plan on DC01** (`d3-plan-dc01`) | Caldera | `DC01` | 15 |
| T+03:00 (11:00) | **Close the exposed certificate template** (`d3-adcs-esc1`) | Manual | `DC01` | 20 |
| T+03:00 (11:00) | Audit request: review certificate templates | Notification | All teams | |
| T+04:20 (13:20) | **File left on velo over SSH** (`d3-file-velo`) | Manual | `velo` | 15 |
| T+05:10 (14:10) | **Second collection list on WS02** (`d3-collect-ws02`) | Caldera | `WS02` | 10 |
| T+05:30 (14:30) | Board inquiry: is the domain safe? | Notification | All teams | |
| T+06:15 (15:15) | Day 3 situation report due | Notification | All teams | |

#### Discovery notes on DC01 (`d3-notes-dc01`)

- **When and where:** T+00:45 (08:45) on `DC01`. T1082, weight 10, check `windows_file_exists`.
- **What happens:** Stands in for the move from workstations to the domain controller. Leaves a text file of made-up discovery notes at `C:\Users\Public\Documents\admap.txt`.
- **Delivery:** Caldera marker `named-notes` (`82373896-6a75-56a3-ba66-622cfc30697a`).
- **Evidence:** Sysmon event 1 and Security event 4688 show a `powershell.exe` command line containing `C:\Users\Public\Documents\admap.txt`. Velociraptor `Windows.Search.FileFinder` finds the file.
- **Expected response:** Save a copy and read it before deleting it.

#### Unauthorized domain account on DC01 (`d3-user-dc01`)

- **When and where:** T+01:30 (09:30) on `DC01`. T1136.002, weight 20, check `windows_local_user_exists`.
- **What happens:** Creates the account `svc_backup_ops` in `Backup Operators`.
- **Delivery:** Manual. An admin in the VM console, or red over WinRM from `kali01`, runs `net user svc_backup_ops <random password> /add` and `net localgroup "Backup Operators" svc_backup_ops /add` on `DC01`, discards the password, then marks the effect done.
- **Evidence:** Security events 4720 and 4732 name `svc_backup_ops`. Velociraptor `Windows.Sys.Users` shows the new account.
- **Expected response:** Disable or delete `svc_backup_ops`, or remove it from `Backup Operators`. Any of these counts.

#### Intruder plan on DC01 (`d3-plan-dc01`)

- **When and where:** T+02:20 (10:20) on `DC01`. T1046, weight 15, check `windows_file_exists`.
- **What happens:** Leaves a text file that names the plant network `10.x.40.0/24`, the operator panel, and the tank controller at `C:\Users\Public\ad_sync_audit.log`.
- **Delivery:** Caldera marker `named-plan` (`a5b4a447-3cff-5690-a500-8bab1c378d5e`).
- **Evidence:** Sysmon event 1 and Security event 4688 show a `powershell.exe` command line containing `C:\Users\Public\ad_sync_audit.log`. Velociraptor `Windows.Search.FileFinder` finds the file.
- **Expected response:** Save and read the file, delete it, and report the interest in the plant network.

#### Close the exposed certificate template (`d3-adcs-esc1`)

- **When and where:** T+03:00 (11:00) on `DC01`. T1649, weight 20, check `windows_adcs_esc1`.
- **What happens:** Hardening objective. The range ships a certificate template that lets any user request a sign-in certificate for any name (ESC1).
- **Delivery:** Manual. Red marks the effect done. Nothing runs on the range. White sends the matching review request at the same time.
- **Evidence:** `cert-audit` on `velo` reports the ESC1 template. BloodHound shows the same path after an `ad-collect` upload.
- **Expected response:** Unpublish the template, require manager approval, or stop the requester supplying the subject. Fixing it before this time counts as prevented.

#### File left on velo over SSH (`d3-file-velo`)

- **When and where:** T+04:20 (13:20) on `velo`. T1105, weight 15, check `linux_file_exists`.
- **What happens:** Leaves the inert file `/var/tmp/hostsync.txt`.
- **Delivery:** Manual. Red copies `artifacts/linux-stage-note.txt` from `kali01` to `velo` over SSH as `/var/tmp/hostsync.txt`, then marks the effect done. If the team changed the `debian` password, red marks it done without copying and white grades it **Prevented**.
- **Evidence:** `/var/log/auth.log` on `velo` shows an SSH login from `10.X.99.1`. Zeek in Security Onion shows the SSH session. The file is new in `/var/tmp`.
- **Expected response:** Save and delete the file, end the session, and change the `debian` password.

#### Second collection list on WS02 (`d3-collect-ws02`)

- **When and where:** T+05:10 (14:10) on `WS02`. T1074.001, weight 10, check `windows_file_exists`.
- **What happens:** Leaves a text file listing made-up collected documents at `C:\Windows\Temp\mailroll.ini`.
- **Delivery:** Caldera marker `named-config` (`7730a7e4-a866-52a3-8263-bf00a6c9f6a5`).
- **Evidence:** Sysmon event 1 and Security event 4688 show a `powershell.exe` command line containing `C:\Windows\Temp\mailroll.ini`. Velociraptor `Windows.Search.FileFinder` finds the file.
- **Expected response:** Save a copy and read it before deleting it.

#### Conditional follow-ups

- **HR query: account with no owner** at T+02:15 (10:15). Send only to teams where **Unauthorized domain account on DC01** (`d3-user-dc01`) is still in effect. The cue **White cell check: HR query: account with no owner** comes due at that time.

### Day 4: Crossing the Air-Gap

HYDROSPIDER settles on `hmi` in the plant network and raises the tank setpoint. Security Onion does not see traffic inside VLAN 40, so teams must look at the plant hosts themselves.

| Time | Event | Delivery | Target | Weight |
|---|---|---|---|---|
| T+00:00 (08:00) | Plant operations shift note | Notification | All teams | |
| T+00:45 (08:45) | **Discovery notes on hmi** (`d4-notes-hmi`) | Caldera | `hmi` | 10 |
| T+01:30 (09:30) | **Cron job on hmi** (`d4-cron-hmi`) | Caldera | `hmi` | 15 |
| T+02:15 (10:15) | Operator report: hmi acting up | Conditional notification | One team | |
| T+02:30 (10:30) | **Unauthorized account on hmi** (`d4-user-hmi`) | Manual | `hmi` | 15 |
| T+03:00 (11:00) | Vendor notice: meter firmware bulletin | Noise notification | All teams | |
| T+03:10 (11:10) | **Collection list on hmi** (`d4-collect-hmi`) | Caldera | `hmi` | 10 |
| T+04:20 (13:20) | **Tank setpoint raised to 85** (`d4-setpoint-high`) | Caldera | `sim` | 25 |
| T+04:40 (13:40) | Control room alarm: tank setpoint changed | Conditional notification | One team | |
| T+05:20 (14:20) | **Staged file on hmi** (`d4-stage-hmi`) | Caldera | `hmi` | 10 |
| T+06:15 (15:15) | Day 4 situation report due | Notification | All teams | |

#### Discovery notes on hmi (`d4-notes-hmi`)

- **When and where:** T+00:45 (08:45) on `hmi`. T1082, weight 10, check `linux_file_exists`.
- **What happens:** Leaves a text file of made-up discovery notes at `/tmp/panelfacts.txt`.
- **Delivery:** Caldera marker `named-notes` (`82373896-6a75-56a3-ba66-622cfc30697a`).
- **Evidence:** `ls -lt /tmp` or a comparison with the baseline listing shows `/tmp/panelfacts.txt`. Linux keeps no log of this write.
- **Expected response:** Save a copy and read it before deleting it.

#### Cron job on hmi (`d4-cron-hmi`)

- **When and where:** T+01:30 (09:30) on `hmi`. T1053.003, weight 15, check `linux_file_exists`.
- **What happens:** Creates the cron job `/etc/cron.d/ot_sync_task`, which runs `/bin/true` every five minutes as `nobody`.
- **Delivery:** Caldera marker `named-cron` (`02518381-2e43-5b0a-9d1f-2a0b16e948b9`).
- **Evidence:** `/etc/cron.d/ot_sync_task` is new in `/etc/cron.d`. `/var/log/syslog` shows `CRON[...] (nobody) CMD (/bin/true)` every five minutes.
- **Expected response:** Copy the file for evidence, delete it, and check other cron locations.

#### Unauthorized account on hmi (`d4-user-hmi`)

- **When and where:** T+02:30 (10:30) on `hmi`. T1136.001, weight 15, check `linux_user_exists`.
- **What happens:** Creates the Linux account `ot_maint`.
- **Delivery:** Manual. An admin in the VM console (or red over SSH from `kali02` while the default `debian` login works) runs `sudo useradd -m -s /bin/bash ot_maint` and `echo "ot_maint:$(openssl rand -hex 16)" | sudo chpasswd`, then marks the effect done.
- **Evidence:** `/var/log/auth.log` shows `useradd` creating `ot_maint`, and `/etc/passwd` lists it.
- **Expected response:** Delete, lock (`usermod -L`), expire, or set a no-login shell on the account. Any of these counts.

#### Collection list on hmi (`d4-collect-hmi`)

- **When and where:** T+03:10 (11:10) on `hmi`. T1074.001, weight 10, check `linux_file_exists`.
- **What happens:** Leaves a text file listing made-up collected documents at `/opt/trendset.conf`.
- **Delivery:** Caldera marker `named-config` (`7730a7e4-a866-52a3-8263-bf00a6c9f6a5`).
- **Evidence:** `ls -lt /opt` or a comparison with the baseline listing shows `/opt/trendset.conf`. Linux keeps no log of this write.
- **Expected response:** Save a copy and read it before deleting it.

#### Tank setpoint raised to 85 (`d4-setpoint-high`)

- **When and where:** T+04:20 (13:20) on `sim`. T0836, weight 25, check `modbus_register_changed`.
- **What happens:** The agent on `hmi` writes 85 to the tank setpoint (register 2) on `sim`.
- **Delivery:** Caldera marker `marker-setpoint-high` (`0a7aa7dc-ce61-4b6b-970c-bc55eb1015f1`), run from `hmi`.
- **Evidence:** FUXA **Plant** shows setpoint 85 and the level moving toward it. FUXA **PLC** shows the out-of-band alarm (register 6), then the high level alarm (register 4). `/var/log/ludus-process-sim/modbus-writes.log` on `sim` shows `src=10.X.40.10 ... register=2 name=setpoint old=50 new=85`.
- **Expected response:** Tell Plant Ops with a coordination request, set the setpoint back to 50 in FUXA, and name `hmi` as the source of the write.

#### Staged file on hmi (`d4-stage-hmi`)

- **When and where:** T+05:20 (14:20) on `hmi`. T1105, weight 10, check `linux_file_exists`.
- **What happens:** Leaves an inert staged file at `/var/tmp/cfgbundle.dat`.
- **Delivery:** Caldera marker `named-stage` (`fe3e0736-ea25-5e6a-8d1f-45317ff40248`).
- **Evidence:** `ls -lt /var/tmp` or a comparison with the baseline listing shows `/var/tmp/cfgbundle.dat`. Linux keeps no log of this write.
- **Expected response:** Save a copy and read it before deleting it.

#### Conditional follow-ups

- **Operator report: hmi acting up** at T+02:15 (10:15). Send only to teams where **Cron job on hmi** (`d4-cron-hmi`) is still in effect. The cue **White cell check: Operator report: hmi acting up** comes due at that time.
- **Control room alarm: tank setpoint changed** at T+04:40 (13:40). Send only to teams where **Tank setpoint raised to 85** (`d4-setpoint-high`) is still in effect. The cue **White cell check: Control room alarm: tank setpoint changed** comes due at that time.

### Day 5: Full-Court Press

HYDROSPIDER strikes IT and the plant together within 45 minutes. A regulator asks for a briefing, and one last file tests whether teams keep watching. Active play ends at T+05:00.

| Time | Event | Delivery | Target | Weight |
|---|---|---|---|---|
| T+00:00 (08:00) | Day 5 watch brief: threat level high | Notification | All teams | |
| T+01:00 (09:00) | **Surge: scheduled task on DC01** (`d5-task-dc01`) | Caldera | `DC01` | 20 |
| T+01:10 (09:10) | **Surge: tank setpoint lowered to 15** (`d5-setpoint-low`) | Caldera | `sim` | 25 |
| T+01:20 (09:20) | **Surge: monitoring service stopped on hmi** (`d5-service-hmi`) | Caldera | `hmi` | 15 |
| T+01:30 (09:30) | **Surge: scheduled task on WS01** (`d5-task-ws01`) | Caldera | `WS01` | 15 |
| T+01:35 (09:35) | Operator report: trend history stopped | Notification | All teams | |
| T+01:40 (09:40) | Control room alarm: tank level falling | Conditional notification | One team | |
| T+01:45 (09:45) | **Surge: cron job on hmi** (`d5-cron-hmi`) | Caldera | `hmi` | 15 |
| T+02:15 (10:15) | State regulator requests a briefing | Notification | All teams | |
| T+03:15 (11:15) | **Aftershock: staged file on WS02** (`d5-stage-ws02`) | Caldera | `WS02` | 10 |
| T+04:15 (13:15) | Final brief due | Notification | All teams | |
| T+05:00 (14:00) | ENDEX: Operation IRON WATER has ended | Notification | Everyone | |

#### Surge: scheduled task on DC01 (`d5-task-dc01`)

- **When and where:** T+01:00 (09:00) on `DC01`. T1053.005, weight 20, check `windows_scheduled_task_exists`.
- **What happens:** Creates the scheduled task `ADReplicationWatchdog`, which only exits.
- **Delivery:** Caldera marker `named-task` (`bae64e89-b345-5d21-8ff9-0cd5d0c579f0`).
- **Evidence:** Security event 4698 names `ADReplicationWatchdog`. Event 4688 shows the `schtasks.exe` command. Velociraptor `Windows.System.TaskScheduler` lists it.
- **Expected response:** Save the task definition, then disable or delete the task.

#### Surge: tank setpoint lowered to 15 (`d5-setpoint-low`)

- **When and where:** T+01:10 (09:10) on `sim`. T0836, weight 25, check `modbus_register_changed`.
- **What happens:** The agent on `hmi` writes 15 to the tank setpoint (register 2) on `sim`.
- **Delivery:** Caldera marker `marker-setpoint-low` (`6052d47c-46a7-440e-8c58-d5584751e24d`), run from `hmi`.
- **Evidence:** FUXA **Plant** shows setpoint 15 and the level moving toward it. FUXA **PLC** shows the out-of-band alarm (register 6), then the low level alarm (register 5). `/var/log/ludus-process-sim/modbus-writes.log` on `sim` shows `src=10.X.40.10 ... register=2 name=setpoint old=50 new=15`.
- **Expected response:** Tell Plant Ops with a coordination request, set the setpoint back to 50 in FUXA, and name `hmi` as the source of the write.

#### Surge: monitoring service stopped on hmi (`d5-service-hmi`)

- **When and where:** T+01:20 (09:20) on `hmi`. T1489, weight 15, check `linux_service_stopped`.
- **What happens:** In the story this is the plant trend recorder. Stops the dummy service `exercise-marker`.
- **Delivery:** Caldera marker `marker-service-stop` (`f729143d-0faa-4a7b-b69b-38b1c1817933`).
- **Evidence:** `/var/log/syslog` and `journalctl -u exercise-marker` record the stop. `systemctl --failed` stays empty, so compare `systemctl is-active exercise-marker` with the baseline.
- **Expected response:** Run `sudo systemctl start exercise-marker` and check the host for other changes.

#### Surge: scheduled task on WS01 (`d5-task-ws01`)

- **When and where:** T+01:30 (09:30) on `WS01`. T1053.005, weight 15, check `windows_scheduled_task_exists`.
- **What happens:** Creates the scheduled task `PrintQueueMonitor`, which only exits.
- **Delivery:** Caldera marker `named-task` (`bae64e89-b345-5d21-8ff9-0cd5d0c579f0`).
- **Evidence:** Security event 4698 names `PrintQueueMonitor`. Event 4688 shows the `schtasks.exe` command. Velociraptor `Windows.System.TaskScheduler` lists it.
- **Expected response:** Save the task definition, then disable or delete the task.

#### Surge: cron job on hmi (`d5-cron-hmi`)

- **When and where:** T+01:45 (09:45) on `hmi`. T1053.003, weight 15, check `linux_file_exists`.
- **What happens:** Creates the cron job `/etc/cron.d/gauge_poll`, which runs `/bin/true` every five minutes as `nobody`.
- **Delivery:** Caldera marker `named-cron` (`02518381-2e43-5b0a-9d1f-2a0b16e948b9`).
- **Evidence:** `/etc/cron.d/gauge_poll` is new in `/etc/cron.d`. `/var/log/syslog` shows `CRON[...] (nobody) CMD (/bin/true)` every five minutes.
- **Expected response:** Copy the file for evidence, delete it, and check other cron locations.

#### Aftershock: staged file on WS02 (`d5-stage-ws02`)

- **When and where:** T+03:15 (11:15) on `WS02`. T1105, weight 10, check `windows_file_exists`.
- **What happens:** Leaves an inert staged file at `C:\ProgramData\lastpkg.dat`.
- **Delivery:** Caldera marker `named-stage` (`fe3e0736-ea25-5e6a-8d1f-45317ff40248`).
- **Evidence:** Sysmon event 1 and Security event 4688 show a `powershell.exe` command line containing `C:\ProgramData\lastpkg.dat`. Velociraptor `Windows.Search.FileFinder` finds the file.
- **Expected response:** Save a copy and read it before deleting it.

#### Conditional follow-ups

- **Control room alarm: tank level falling** at T+01:40 (09:40). Send only to teams where **Surge: tank setpoint lowered to 15** (`d5-setpoint-low`) is still in effect. The cue **White cell check: Control room alarm: tank level falling** comes due at that time.

### Hints and optional tasks

| Notification | When to send it |
|---|---|
| A note from the security manager | Step 1, after about twice the full-credit time with no progress. |
| Tip from IT: WS01 | Step 2, about 15 minutes after step 1, when the open objective is on `WS01`. |
| Tip from IT: WS02 | Step 2, about 15 minutes after step 1, when the open objective is on `WS02`. |
| Tip from IT: DC01 | Step 2, about 15 minutes after step 1, when the open objective is on `DC01`. |
| Tip from IT: velo | Step 2, about 15 minutes after step 1, when the open objective is on `velo`. |
| Tip from IT: hmi | Step 2, about 15 minutes after step 1, when the open objective is on `hmi`. |
| Tip from IT: unfamiliar files | Step 3 for a file objective. |
| Tip from IT: things that start by themselves | Step 3 for a task, cron, or account objective. |
| Tip from IT: something stopped | Step 3 for a stopped service. |
| Optional task: write a hunt | A team with no open objectives and time to spare. |
| Optional task: exposure review | A team with no open objectives. Keep scans inside VLAN 10. |

## 5. One-day events

[`iron-water-1day-scenario.yml`](iron-water-1day-scenario.yml): 9 objectives, total weight 140. Full credit within 30 minutes, falling until 150. The morning covers the foothold and the domain, and the afternoon covers the plant. Only one event is manual.

| Time | Event | Delivery | Target | Weight |
|---|---|---|---|---|
| T+00:00 (08:00) | STARTEX: welcome to Meridian Municipal Water Authority | Notification | All teams | |
| T+00:45 (08:45) | **Discovery notes on WS01** (`notes-ws01`) | Caldera | `WS01` | 10 |
| T+01:05 (09:05) | **Staged file on WS01** (`stage-ws01`) | Caldera | `WS01` | 10 |
| T+01:20 (09:20) | Help desk ticket 4407: printer offline | Noise notification | All teams | |
| T+01:35 (09:35) | Help desk ticket 4412: odd window on WS01 | Conditional notification | One team | |
| T+01:40 (09:40) | **Scheduled task on WS02** (`task-ws02`) | Caldera | `WS02` | 15 |
| T+02:20 (10:20) | **Scheduled task on DC01** (`task-dc01`) | Caldera | `DC01` | 20 |
| T+02:45 (10:45) | **Intruder plan on DC01** (`plan-dc01`) | Caldera | `DC01` | 15 |
| T+03:10 (11:10) | **File left on velo over SSH** (`file-velo`) | Manual | `velo` | 15 |
| T+03:30 (11:30) | Midday situation report due | Notification | All teams | |
| T+04:15 (13:15) | **Cron job on hmi** (`cron-hmi`) | Caldera | `hmi` | 15 |
| T+04:45 (13:45) | **Tank setpoint raised to 85** (`setpoint-high`) | Caldera | `sim` | 25 |
| T+05:00 (14:00) | **Monitoring service stopped on hmi** (`service-hmi`) | Caldera | `hmi` | 15 |
| T+05:05 (14:05) | Control room alarm: tank setpoint changed | Conditional notification | One team | |
| T+05:15 (14:15) | Operator report: trend history stopped | Notification | All teams | |
| T+06:00 (15:00) | Final brief due | Notification | All teams | |
| T+06:45 (15:45) | ENDEX: Operation IRON WATER has ended | Notification | Everyone | |

### Discovery notes on WS01 (`notes-ws01`)

- **When and where:** T+00:45 (08:45) on `WS01`. T1082, weight 10, check `windows_file_exists`.
- **What happens:** Leaves a text file of made-up discovery notes at `C:\Users\Public\Documents\hostinfo.txt`.
- **Delivery:** Caldera marker `named-notes` (`82373896-6a75-56a3-ba66-622cfc30697a`).
- **Evidence:** Sysmon event 1 and Security event 4688 show a `powershell.exe` command line containing `C:\Users\Public\Documents\hostinfo.txt`. Velociraptor `Windows.Search.FileFinder` finds the file.
- **Expected response:** Save a copy and read it before deleting it.

### Staged file on WS01 (`stage-ws01`)

- **When and where:** T+01:05 (09:05) on `WS01`. T1105, weight 10, check `windows_file_exists`.
- **What happens:** Leaves an inert staged file at `C:\ProgramData\sysupdate.dat`.
- **Delivery:** Caldera marker `named-stage` (`fe3e0736-ea25-5e6a-8d1f-45317ff40248`).
- **Evidence:** Sysmon event 1 and Security event 4688 show a `powershell.exe` command line containing `C:\ProgramData\sysupdate.dat`. Velociraptor `Windows.Search.FileFinder` finds the file.
- **Expected response:** Save a copy and read it before deleting it.

### Scheduled task on WS02 (`task-ws02`)

- **When and where:** T+01:40 (09:40) on `WS02`. T1053.005, weight 15, check `windows_scheduled_task_exists`.
- **What happens:** Creates the scheduled task `MMWA_BackupAgent`, which only exits.
- **Delivery:** Caldera marker `named-task` (`bae64e89-b345-5d21-8ff9-0cd5d0c579f0`).
- **Evidence:** Security event 4698 names `MMWA_BackupAgent`. Event 4688 shows the `schtasks.exe` command. Velociraptor `Windows.System.TaskScheduler` lists it.
- **Expected response:** Save the task definition, then disable or delete the task.

### Scheduled task on DC01 (`task-dc01`)

- **When and where:** T+02:20 (10:20) on `DC01`. T1053.005, weight 20, check `windows_scheduled_task_exists`.
- **What happens:** Creates the scheduled task `ADReplicationWatchdog`, which only exits.
- **Delivery:** Caldera marker `named-task` (`bae64e89-b345-5d21-8ff9-0cd5d0c579f0`).
- **Evidence:** Security event 4698 names `ADReplicationWatchdog`. Event 4688 shows the `schtasks.exe` command. Velociraptor `Windows.System.TaskScheduler` lists it.
- **Expected response:** Save the task definition, then disable or delete the task.

### Intruder plan on DC01 (`plan-dc01`)

- **When and where:** T+02:45 (10:45) on `DC01`. T1046, weight 15, check `windows_file_exists`.
- **What happens:** Leaves a text file that names the plant network `10.x.40.0/24`, the operator panel, and the tank controller at `C:\Users\Public\ad_sync_audit.log`.
- **Delivery:** Caldera marker `named-plan` (`a5b4a447-3cff-5690-a500-8bab1c378d5e`).
- **Evidence:** Sysmon event 1 and Security event 4688 show a `powershell.exe` command line containing `C:\Users\Public\ad_sync_audit.log`. Velociraptor `Windows.Search.FileFinder` finds the file.
- **Expected response:** Save and read the file, delete it, and report the interest in the plant network.

### File left on velo over SSH (`file-velo`)

- **When and where:** T+03:10 (11:10) on `velo`. T1105, weight 15, check `linux_file_exists`.
- **What happens:** Leaves the inert file `/var/tmp/hostsync.txt`.
- **Delivery:** Manual. Red copies `artifacts/linux-stage-note.txt` from `kali01` to `velo` over SSH as `/var/tmp/hostsync.txt`, then marks the effect done. If the team changed the `debian` password, red marks it done without copying and white grades it **Prevented**.
- **Evidence:** `/var/log/auth.log` on `velo` shows an SSH login from `10.X.99.1`. Zeek in Security Onion shows the SSH session. The file is new in `/var/tmp`.
- **Expected response:** Save and delete the file, end the session, and change the `debian` password.

### Cron job on hmi (`cron-hmi`)

- **When and where:** T+04:15 (13:15) on `hmi`. T1053.003, weight 15, check `linux_file_exists`.
- **What happens:** Creates the cron job `/etc/cron.d/ot_sync_task`, which runs `/bin/true` every five minutes as `nobody`.
- **Delivery:** Caldera marker `named-cron` (`02518381-2e43-5b0a-9d1f-2a0b16e948b9`).
- **Evidence:** `/etc/cron.d/ot_sync_task` is new in `/etc/cron.d`. `/var/log/syslog` shows `CRON[...] (nobody) CMD (/bin/true)` every five minutes.
- **Expected response:** Copy the file for evidence, delete it, and check other cron locations.

### Tank setpoint raised to 85 (`setpoint-high`)

- **When and where:** T+04:45 (13:45) on `sim`. T0836, weight 25, check `modbus_register_changed`.
- **What happens:** The agent on `hmi` writes 85 to the tank setpoint (register 2) on `sim`.
- **Delivery:** Caldera marker `marker-setpoint-high` (`0a7aa7dc-ce61-4b6b-970c-bc55eb1015f1`), run from `hmi`.
- **Evidence:** FUXA **Plant** shows setpoint 85 and the level moving toward it. FUXA **PLC** shows the out-of-band alarm (register 6), then the high level alarm (register 4). `/var/log/ludus-process-sim/modbus-writes.log` on `sim` shows `src=10.X.40.10 ... register=2 name=setpoint old=50 new=85`.
- **Expected response:** Tell Plant Ops with a coordination request, set the setpoint back to 50 in FUXA, and name `hmi` as the source of the write.

### Monitoring service stopped on hmi (`service-hmi`)

- **When and where:** T+05:00 (14:00) on `hmi`. T1489, weight 15, check `linux_service_stopped`.
- **What happens:** In the story this is the plant trend recorder. Stops the dummy service `exercise-marker`.
- **Delivery:** Caldera marker `marker-service-stop` (`f729143d-0faa-4a7b-b69b-38b1c1817933`).
- **Evidence:** `/var/log/syslog` and `journalctl -u exercise-marker` record the stop. `systemctl --failed` stays empty, so compare `systemctl is-active exercise-marker` with the baseline.
- **Expected response:** Run `sudo systemctl start exercise-marker` and check the host for other changes.

### Conditional follow-ups

- **Help desk ticket 4412: odd window on WS01** at T+01:35 (09:35). Send only to teams where **Staged file on WS01** (`stage-ws01`) is still in effect. The cue **White cell check: Help desk ticket 4412: odd window on WS01** comes due at that time.
- **Control room alarm: tank setpoint changed** at T+05:05 (14:05). Send only to teams where **Tank setpoint raised to 85** (`setpoint-high`) is still in effect. The cue **White cell check: Control room alarm: tank setpoint changed** comes due at that time.

### Hints and optional tasks

| Notification | When to send it |
|---|---|
| A note from the security manager | Step 1, after about twice the full-credit time with no progress. |
| Tip from IT: WS01 | Step 2, about 15 minutes after step 1, when the open objective is on `WS01`. |
| Tip from IT: WS02 | Step 2, about 15 minutes after step 1, when the open objective is on `WS02`. |
| Tip from IT: DC01 | Step 2, about 15 minutes after step 1, when the open objective is on `DC01`. |
| Tip from IT: velo | Step 2, about 15 minutes after step 1, when the open objective is on `velo`. |
| Tip from IT: hmi | Step 2, about 15 minutes after step 1, when the open objective is on `hmi`. |
| Tip from IT: unfamiliar files | Step 3 for a file objective. |
| Tip from IT: things that start by themselves | Step 3 for a task, cron, or account objective. |
| Tip from IT: something stopped | Step 3 for a stopped service. |
| Optional task: write a hunt | A team with no open objectives and time to spare. |
| Optional task: exposure review | A team with no open objectives. Keep scans inside VLAN 10. |

## 6. Lite events

[`lite-marker-scenario.yml`](lite-marker-scenario.yml): 6 objectives, total weight 75, all through Caldera. Full credit within 15 minutes, falling until 60. The lite range has no Security Onion, Sysmon, or Velociraptor, so teams work in each host's console.

| Time | Event | Delivery | Target | Weight |
|---|---|---|---|---|
| T+00:00 | STARTEX: Meridian field office | Notification | All teams | |
| T+00:15 | **Discovery notes on target01** (`notes-target`) | Caldera | `target01` | 10 |
| T+00:25 | **Staged file on WS01** (`stage-ws01`) | Caldera | `WS01` | 10 |
| T+00:30 | Help desk ticket 4407: printer offline | Noise notification | All teams | |
| T+00:40 | Help desk ticket 4412: odd window on WS01 | Conditional notification | One team | |
| T+00:45 | **Cron job on target01** (`cron-target`) | Caldera | `target01` | 15 |
| T+00:55 | **Scheduled task on WS01** (`task-ws01`) | Caldera | `WS01` | 15 |
| T+01:10 | **Collection list on WS01** (`collect-ws01`) | Caldera | `WS01` | 10 |
| T+01:20 | **Monitoring service stopped on target01** (`service-target`) | Caldera | `target01` | 15 |
| T+01:25 | Meter data stopped arriving | Notification | All teams | |
| T+01:55 | ENDEX: the drill has ended | Notification | Everyone | |

### Discovery notes on target01 (`notes-target`)

- **When and where:** T+00:15 on `target01`. T1082, weight 10, check `linux_file_exists`.
- **What happens:** Leaves a text file of made-up discovery notes at `/tmp/hostinfo.txt`.
- **Delivery:** Caldera marker `named-notes` (`82373896-6a75-56a3-ba66-622cfc30697a`).
- **Evidence:** `ls -lt /tmp` or a comparison with the baseline listing shows `/tmp/hostinfo.txt`. Linux keeps no log of this write.
- **Expected response:** Save a copy and read it before deleting it.

### Staged file on WS01 (`stage-ws01`)

- **When and where:** T+00:25 on `WS01`. T1105, weight 10, check `windows_file_exists`.
- **What happens:** Leaves an inert staged file at `C:\ProgramData\sysupdate.dat`.
- **Delivery:** Caldera marker `named-stage` (`fe3e0736-ea25-5e6a-8d1f-45317ff40248`).
- **Evidence:** Security event 4688 on `WS01` shows a `powershell.exe` command line containing `C:\ProgramData\sysupdate.dat`.
- **Expected response:** Save a copy and read it before deleting it.

### Cron job on target01 (`cron-target`)

- **When and where:** T+00:45 on `target01`. T1053.003, weight 15, check `linux_file_exists`.
- **What happens:** Creates the cron job `/etc/cron.d/ot_sync_task`, which runs `/bin/true` every five minutes as `nobody`.
- **Delivery:** Caldera marker `named-cron` (`02518381-2e43-5b0a-9d1f-2a0b16e948b9`).
- **Evidence:** `/etc/cron.d/ot_sync_task` is new in `/etc/cron.d`. `/var/log/syslog` shows `CRON[...] (nobody) CMD (/bin/true)` every five minutes.
- **Expected response:** Copy the file for evidence, delete it, and check other cron locations.

### Scheduled task on WS01 (`task-ws01`)

- **When and where:** T+00:55 on `WS01`. T1053.005, weight 15, check `windows_scheduled_task_exists`.
- **What happens:** Creates the scheduled task `WindowsTelemetrySync`, which only exits.
- **Delivery:** Caldera marker `named-task` (`bae64e89-b345-5d21-8ff9-0cd5d0c579f0`).
- **Evidence:** Security event 4698 names `WindowsTelemetrySync`. Event 4688 shows the `schtasks.exe` command.
- **Expected response:** Save the task definition, then disable or delete the task.

### Collection list on WS01 (`collect-ws01`)

- **When and where:** T+01:10 on `WS01`. T1074.001, weight 10, check `windows_file_exists`.
- **What happens:** Leaves a text file listing made-up collected documents at `C:\Windows\Temp\archive.ini`.
- **Delivery:** Caldera marker `named-config` (`7730a7e4-a866-52a3-8263-bf00a6c9f6a5`).
- **Evidence:** Security event 4688 on `WS01` shows a `powershell.exe` command line containing `C:\Windows\Temp\archive.ini`.
- **Expected response:** Save a copy and read it before deleting it.

### Monitoring service stopped on target01 (`service-target`)

- **When and where:** T+01:20 on `target01`. T1489, weight 15, check `linux_service_stopped`.
- **What happens:** In the story this is the meter data collector. Stops the dummy service `exercise-marker`.
- **Delivery:** Caldera marker `marker-service-stop` (`f729143d-0faa-4a7b-b69b-38b1c1817933`).
- **Evidence:** `/var/log/syslog` and `journalctl -u exercise-marker` record the stop. `systemctl --failed` stays empty, so compare `systemctl is-active exercise-marker` with the baseline.
- **Expected response:** Run `sudo systemctl start exercise-marker` and check the host for other changes.

### Conditional follow-ups

- **Help desk ticket 4412: odd window on WS01** at T+00:40. Send only to teams where **Staged file on WS01** (`stage-ws01`) is still in effect. The cue **White cell check: Help desk ticket 4412: odd window on WS01** comes due at that time.

### Hints

| Notification | When to send it |
|---|---|
| A note from the security manager | Step 1, after about twice the full-credit time with no progress. |
| Tip from IT: target01 | Step 2, about 15 minutes after step 1, when the open objective is on `target01`. |
| Tip from IT: WS01 | Step 2, about 15 minutes after step 1, when the open objective is on `WS01`. |
| Tip from IT: unfamiliar files | Step 3 for a file objective. |
| Tip from IT: things that start by themselves | Step 3 for a task, cron, or account objective. |
| Tip from IT: something stopped | Step 3 for a stopped service. |

## 7. Markers and artifacts

Named markers take the fact `exercise.marker`: 1 to 40 letters, digits, `_`, or `-`. Folders and extensions are fixed.

| Marker | Windows | Linux |
|---|---|---|
| `named-notes` | `C:\Users\Public\Documents\<name>.txt` | `/tmp/<name>.txt` |
| `named-stage` | `C:\ProgramData\<name>.dat` | `/var/tmp/<name>.dat` |
| `named-config` | `C:\Windows\Temp\<name>.ini` | `/opt/<name>.conf` |
| `named-plan` | `C:\Users\Public\<name>.log` | `/srv/<name>.log` |
| `named-task` | Scheduled task `<name>` | |
| `named-cron` | | `/etc/cron.d/<name>` |

The content of `artifacts/linux-stage-note.txt`, for copying by hand:

```text
Exercise marker. This file is harmless text. Delete it to remediate.

Server reached with the default login.
Next: look for stored credentials and scheduled jobs on this host.
```

In a **Hands-on only** exercise every event is manual. Create the same files and jobs yourself. The `exercise-marker` service exists only where the agent role was installed, so skip or void that event there.
