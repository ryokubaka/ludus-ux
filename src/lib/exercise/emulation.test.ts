import { describe, expect, it } from "vitest"
import { decideExerciseVmAccess } from "@/lib/exercise/access"
import {
  buildGhostsTimelineJson,
  findEmulationWorkstations,
  findFakeInternetVm,
} from "@/lib/exercise/emulation"
import { classifyLudusVmForExercise } from "@/lib/exercise/slot-lifecycle"
import type { ExerciseVm } from "@/lib/exercise/types"

describe("exercise infrastructure classification & emulation helpers", () => {
  it("classifies VLAN 50 / *-inet VMs as control infrastructure inaccessible to Blue and Red", () => {
    const inet = classifyLudusVmForExercise({
      name: "EX1-inet",
      ip: "10.9.50.10",
      os: "linux",
    })
    expect(inet).toEqual({
      cell: "control",
      zone: "inet",
      os: "linux",
      roleTag: "inet",
      vlan: 50,
    })

    // Blue and Red must NEVER see or open consoles on control infrastructure VMs
    expect(
      decideExerciseVmAccess({
        isAdmin: false,
        cell: "blue",
        vmCell: inet.cell,
        action: "list",
        memberSlotId: "slot-1",
        vmSlotId: "slot-1",
        exerciseStatus: "running",
      }).allowed,
    ).toBe(false)
    expect(
      decideExerciseVmAccess({
        isAdmin: false,
        cell: "red",
        vmCell: inet.cell,
        action: "console",
        memberSlotId: null,
        vmSlotId: "slot-1",
        exerciseStatus: "running",
      }).allowed,
    ).toBe(false)
    expect(
      decideExerciseVmAccess({
        isAdmin: true,
        cell: null,
        vmCell: inet.cell,
        action: "console",
        memberSlotId: null,
        vmSlotId: "slot-1",
        exerciseStatus: "running",
      }).allowed,
    ).toBe(true)
  })

  it("discovers Hollownet Fake Internet VM and GHOSTS workstations in a slot", () => {
    const vms: ExerciseVm[] = [
      {
        exerciseId: "ex1",
        slotId: "s1",
        rangeId: "EX1",
        proxmoxId: 101,
        ludusId: 1,
        name: "EX1-dc01",
        ip: "10.9.10.10",
        vlan: 10,
        os: "windows",
        zone: "it",
        roleTag: "dc",
        cell: "blue",
      },
      {
        exerciseId: "ex1",
        slotId: "s1",
        rangeId: "EX1",
        proxmoxId: 102,
        ludusId: 2,
        name: "EX1-ws01",
        ip: "10.9.10.11",
        vlan: 10,
        os: "windows",
        zone: "it",
        roleTag: "workstation",
        cell: "blue",
      },
      {
        exerciseId: "ex1",
        slotId: "s1",
        rangeId: "EX1",
        proxmoxId: 103,
        ludusId: 3,
        name: "EX1-inet",
        ip: "10.9.50.10",
        vlan: 50,
        os: "linux",
        zone: "inet",
        roleTag: "inet",
        cell: "control",
      },
      {
        exerciseId: "ex1",
        slotId: "s1",
        rangeId: "EX1",
        proxmoxId: 104,
        ludusId: 4,
        name: "EX1-analyst01",
        ip: "10.9.10.13",
        vlan: 10,
        os: "windows",
        zone: "it",
        roleTag: "analyst",
        cell: "blue",
      },
    ]

    expect(findFakeInternetVm(vms)?.proxmoxId).toBe(103)
    expect(findEmulationWorkstations(vms).map((v) => v.proxmoxId)).toEqual([102])
    const linuxDesktop: ExerciseVm = { ...vms[1], proxmoxId: 105, name: "EX1-ws03", os: "linux" }
    expect(findEmulationWorkstations([linuxDesktop])).toEqual([])
  })

  it("classifies the grey-space redirector as red/inet and never as the Fake Internet VM", () => {
    const redirector = classifyLudusVmForExercise({
      name: "EX1-cdn01",
      ip: "10.9.50.20",
      os: "linux",
    })
    expect(redirector).toEqual({
      cell: "red",
      zone: "inet",
      os: "linux",
      roleTag: "redirector",
      vlan: 50,
    })
    expect(
      decideExerciseVmAccess({
        isAdmin: false,
        cell: "blue",
        vmCell: redirector.cell,
        action: "console",
        memberSlotId: "slot-1",
        vmSlotId: "slot-1",
        exerciseStatus: "running",
      }).allowed,
    ).toBe(false)

    const vms: ExerciseVm[] = [
      {
        exerciseId: "ex1",
        slotId: "s1",
        rangeId: "EX1",
        proxmoxId: 110,
        ludusId: 10,
        name: "EX1-cdn01",
        ip: "10.9.50.20",
        vlan: 50,
        os: "linux",
        zone: "inet",
        roleTag: "redirector",
        cell: "red",
      },
      {
        exerciseId: "ex1",
        slotId: "s1",
        rangeId: "EX1",
        proxmoxId: 111,
        ludusId: 11,
        name: "EX1-inet",
        ip: "10.9.50.10",
        vlan: 50,
        os: "linux",
        zone: "inet",
        roleTag: "inet",
        cell: "control",
      },
    ]
    expect(findFakeInternetVm(vms)?.proxmoxId).toBe(111)
    expect(findFakeInternetVm([vms[0]])).toBeNull()
  })

  it("builds valid GHOSTS 9.9.2 timeline JSON with offline browser + Office activity on Windows", () => {
    const raw = buildGhostsTimelineJson({
      profile: "office_worker",
      browseEnabled: true,
      officeEnabled: true,
      intervalMinutes: 5,
    })
    const parsed = JSON.parse(raw) as {
      Id?: string
      Status: string
      TimeLineHandlers: Array<{ HandlerType: string; TimeLineEvents: Array<{ Command: string; CommandArgs: string[] }> }>
    }
    expect(parsed.Id).toBeUndefined()
    expect(parsed.Status).toBe("Run")
    expect(
      parsed.TimeLineHandlers.some(
        (h) =>
          h.HandlerType === "Command" &&
          h.TimeLineEvents.some(
            (e) =>
              e.Command === "random" &&
              e.CommandArgs.some((a) => a.includes("Invoke-BrowseActivity.ps1 -Profile office_worker")),
          ),
      ),
    ).toBe(true)
    expect(
      parsed.TimeLineHandlers.some(
        (h) =>
          h.HandlerType === "Command" &&
          h.TimeLineEvents.some(
            (e) =>
              e.Command === "random" &&
              e.CommandArgs.some((a) => a.includes("Invoke-OfficeActivity.ps1 -Profile office_worker")),
          ),
      ),
    ).toBe(true)
  })
})
