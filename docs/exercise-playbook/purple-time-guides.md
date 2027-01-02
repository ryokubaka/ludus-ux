# Debrief Guides

> **For exercise staff.** Present one day at a time.

## Running a debrief

| Minutes | Part |
|---|---|
| 5 | Each team gives its version of the day |
| 15 | Red walks through what ran and when |
| 15 | Compare with the evidence teams found or missed |
| 10 | Questions, and one or two habits to keep |

- Cover only what has already run. Do not hint at later hosts, networks, or techniques, even as general advice.
- Show the names used in this run. They are on each event under **Red operations**.
- Teach the method with today's examples. Later days reuse some methods in other places and under other names, which is intended: applying a lesson is part of the exercise.
- Blue applies improvements in the half hour before the pause, or first thing the next morning.
- The exercise agent starts every automated event. Discuss what it did and skip how to remove it.
- Keep scores between teams private unless control decides otherwise.

Queries below are for the Security Onion hunt bar. Replace `NAME` with the name used.

## Day 1: Quiet Storm

**What ran:** discovery notes and staged files on `WS01` and `WS02`, then a list of collected documents on `WS01`.

**Evidence**

- `event.code:1 AND process.command_line:*NAME*` or `event.code:4688 AND process.command_line:*NAME*`
- Velociraptor `Windows.Search.FileFinder` on `C:\Users\Public\Documents\*.txt` and `C:\ProgramData\*.dat`.

Sysmon in this range does not log the creation of plain data files, so the process command line is the main trail.

**Discuss:** Did the team look beyond the first host? Did anyone read the files before deleting them? How did this activity differ from the simulated staff?

## Day 2: Digging In

**What ran:** scheduled tasks on both workstations, a local admin on `WS02`, collected documents, and Sysmon stopped on `WS02` shortly before the second task.

**Evidence**

- `event.code:4698` for new tasks, and Velociraptor `Windows.System.TaskScheduler`.
- `event.code:(4720 OR 4732)` for the account and its group.
- `event.module:sysmon AND event.code:4` when Sysmon stops. Security events such as 4698 kept arriving.

**Discuss:** How would the team notice a silent sensor? Did they review the gap after restoring Sysmon? Was disabling the account enough?

## Day 3: Crown Jewels

**What ran:** discovery notes, a new domain account, and an intruder plan on `DC01`; a certificate review; a file copied to `velo` over SSH; collected documents on `WS02`.

**Evidence**

- `event.code:(4720 OR 4732) AND host.name:DC01*`
- `cert-audit` on `velo`. Unpublishing the template or requiring manager approval closes the path. If certificates had been issued, events 4886 and 4887 would show them, and a password reset alone would not revoke them.
- `grep Accepted /var/log/auth.log` on `velo` and `event.dataset:zeek.ssh` in Security Onion.

**Discuss:** Who owns the Linux servers? Which default passwords were still in place? If a team found the plan, let them say what it implies and do not confirm it.

## Day 4: Crossing the Air-Gap

**What ran:** discovery notes, a cron job, a new account, collected readings, and a staged file on `hmi`, and the tank setpoint raised to 85.

**Evidence**

- `ls -l /etc/cron.d` and `grep CRON /var/log/syslog`
- `grep useradd /var/log/auth.log`
- `cat /var/log/ludus-process-sim/modbus-writes.log` on `sim`. The write came from `hmi`, the same address operators use through FUXA, so timing and host evidence decide whether it was legitimate.

**Discuss:** How often did the team look at hosts the sensor cannot see? Did they coordinate with plant operations before acting?

## Day 5: Full-Court Press

**What ran:** within 45 minutes, tasks on `DC01` and `WS01`, the setpoint lowered to 15, a stopped service and a cron job on `hmi`. A last file followed on `WS02`.

Walk through the whole intrusion with the **Printable report**:

1. The path from `WS01` to the plant, and where it could have been cut.
2. Time to report and time to fix, early days against late days.
3. How the team divided work during the surge, and whether anyone kept watch afterwards.
4. Three things that went well and three to change.
5. Feedback on the range and the scenario.

## Shorter formats

**One day.** Take 45 minutes after ENDEX. Follow the same path in order: workstation, domain controller, `velo`, plant. Pick one example from each stage above.

**Lite.** Take 15 to 20 minutes. On `WS01` show `Get-WinEvent -FilterHashtable @{LogName='Security'; Id=4688,4698} -MaxEvents 20`. On `target01` show `/etc/cron.d`, `/var/log/syslog`, and `systemctl status exercise-marker`. Ask what baseline would have made each find faster.
