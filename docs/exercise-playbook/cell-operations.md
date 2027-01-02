# Cell Operations

> **For exercise staff only.**

## Who can do what

| | Blue | Red | White | Control | Admin |
|---|---|---|---|---|---|
| Blue VMs | Own team, full | No | View only | View only | Full |
| Red VMs | No | Full | No | No | Full |
| Propose and run events | No | Yes | No | No | Yes |
| Approve, reject, stop, void | No | No | Yes | Yes | Yes |
| Clock, holds, notifications | No | No | Yes | Yes | Yes |
| Grading, reports review, rubric | No | No | Yes | Yes | Yes |
| Emulation | No | Summary | Yes | Yes | Yes |
| Scenarios, users, exercise accounts | No | No | No | Yes | Yes |
| Deploy, reset, close out | No | No | No | No | Yes |

Red can see that an event ran but not whether blue fixed it. Because neither red nor control can operate blue VMs, have an admin available for manual events.

## The day

Each day has 420 active minutes. LUX shows the clock as `Day 2 T+01:30`.

| Wall time | Clock | Staff | Blue |
|---|---|---|---|
| 07:30-08:00 | Paused | Check VMs and agents. Propose, approve, and schedule the morning's automated events | Arrive |
| 08:00-12:00 | T+00:00 to T+04:00 | **Resume**. Run events and send notifications | Morning watch |
| 12:00-13:00 | Paused | **Pause** with the reason "Lunch break". Compare teams and schedule the afternoon | Lunch |
| 13:00-15:30 | T+04:00 to T+06:30 | **Resume**. No new events after T+05:30 | Afternoon watch |
| 15:30-16:00 | T+06:30 to T+07:00 | **Freeze red**. Review reports | Finish reports and apply improvements |
| 16:00-16:45 | Paused | **Check all teams now**, then **Pause** | Debrief |
| 16:45-17:00 | Paused | Enter rubric scores. **Set clock** to the next day at T+00:00 and **Release red** | |

On Day 5, send ENDEX at T+05:00 (14:00), run a final check, and **Pause**. Wait to end the exercise until after the debrief, because ending closes reports.

In the one-day format the same frame applies, with the last event at T+05:00 and ENDEX at T+06:45. The lite drill runs two hours without a break.

### Clock

- Start on Day 1 with **Start exercise**. **Ready to start?** checks staffing, ranges, isolation, snapshots, agents, and every grading check. LUX refuses to start past a failure unless someone ticks **Start anyway. I know about these problems.**
- **Pause** takes an optional reason and return time. It closes blue consoles and holds queued Caldera steps. Scoring and timing stop.
- Pausing a few minutes early or late shifts the next day. **Set clock** on the **Live** tab corrects that without touching scores. Scheduled events more than 10 minutes overdue after a jump wait to be run by hand.
- **Hold** on a team's row pauses that team alone. **Release** resumes it.
- **Freeze red** stops new events for everyone while blue keeps working.

## Running events

With **All teams** selected, **Red operations** shows one row per event in planned order.

1. Red opens **Details** to read the names chosen for this run, then clicks **Propose for all**.
2. White checks the time and target and clicks **Approve**. **Approve all** covers the whole list.
3. Red clicks **Schedule** and **Run then** to use the planned time, or **Run** to go now.

For one team, select it, pick the event under **From the scenario**, and click **Ask for approval**. **I will carry this out by hand** turns an automated event into a manual one.

**Manual events.** After approval, the person named in the MSEL performs the step with the exact name shown on the event. Red then clicks **Mark as done**. An admin can do both.

**Corrections.** Red can **Withdraw** before an event runs. **Try again** reopens a failed one. White uses **Void** with a reason to drop one that should not count.

The extra **Exercise marker** rows below the plan are unscored and stay out of the time-to-fix average, so they work as optional practice. **Any Caldera ability** and **Red infrastructure** deliveries are unscored too, though this plan does not rely on them. **Something else** scores with weight 10.

## White cell

Keep **Live** open. It lists teams, unread notifications, and the **Run of show**.

- **Notifications.** Click **Send now** when one is due. For a **White cell check** cue, read it under **Notifications**, look up the event in **Grading**, and use **For one team** on the matching saved notification. Then send or cancel the cue itself. Blue never sees cues.
- **Reports.** Match each incident report to the event it describes and click **Accept** or **Ask for more**. **Approve** or **Deny** coordination requests promptly. Blue never sees the match.
- **Grading.** Checks run every minute. Use **Check now** before a decision. **Prevented** credits a team that stopped an event in advance. **Add a finding** records an observation for the report.
- **Rule violations.** Use **Report a violation**, then **Confirm**, **Confirm with consequence**, or **Dismiss**.
- **Rubric.** Update **Assessment rubric** on the **Reports** tab at the end of each day.
- Watch consoles from **VMs**. You cannot type in them.

### Emulation

**Emulation** controls the simulated users and internet. Apply the same profile and interval to every team at the same time. To help one team, use a hint. **Add a website** publishes a page inside one team's range, so repeat it for each team.

## When things go wrong

| Problem | Response |
|---|---|
| An event stays **Not seen yet** | Open the team's events and check the Caldera outcome. Retry, run it by hand, or void it |
| An agent is missing | An admin restarts `CalderaSandcatAgent` or `caldera-sandcat`. If blue disabled it, report a violation under the catch-all rule |
| A check reports a silent guest agent | Ask the team to start `QEMU-GA` again. Dismiss the violation if it was a fault |
| One team's range is broken | **Hold** that team. An admin repairs it or uses **Reset** under **Teams & users**, which restores the whole range and archives that team's events |
| Security Onion is down for everyone | **Pause** until it recovers |
| An event ran by mistake | **Stop** it if still queued, remove the artifact, and **Void** it |
| Red must stop now | **Freeze red**, then **Stop all attacks** |
| A team is stuck or far ahead | Use the hints and optional tasks in the [MSEL](msel-and-grading.md#3-pacing) |
| Simulated users stop | **Restart** the fake internet or **Start** the user under **Emulation** |
| The setpoint was left changed overnight | Ask the team to restore it before the next setpoint event, or accept that both recover together |

## Closing

1. Run **Check all teams now** and finish rubric scores and pending reviews.
2. Save **Report (Markdown)** and open **Printable report** from **Grading**.
3. Hold the debrief.
4. An admin clicks **Close out**. LUX runs a final check, ends the exercise, and archives the report. Choose **Power off**, **Reset for the next cohort**, **Destroy**, or **Leave running**.
5. **Release each team's debrief now** lets each blue team read its own results. Leave exercise accounts enabled if participants should read them later.
