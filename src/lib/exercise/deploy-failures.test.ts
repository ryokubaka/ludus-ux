import { describe, expect, it } from "vitest"
import { parseDeployFailures } from "@/lib/exercise/deploy-failures"

const recap = (host: string, failed: number, unreachable = 0) =>
  `${host}   : ok=3   changed=1   unreachable=${unreachable}    failed=${failed}    skipped=0   rescued=0    ignored=0`

describe("parseDeployFailures", () => {
  it("names the task and message that stopped each host the recap counts", () => {
    const log = [
      "TASK [Poll the Sysprep job] ****************************************************",
      'fatal: [IW1-ws01]: UNREACHABLE! => {"changed": false, "msg": "ssl: device not ready"}',
      "...ignoring",
      "TASK [ryokubaka.ludus_sysmon_v2 : Extract Sysmon] *****************************",
      'fatal: [IW1-dc01 -> localhost]: FAILED! => {"changed": false, "msg": "Sysmon64.exe missing"}',
      "PLAY RECAP *********************************************************************",
      recap("IW1-dc01", 1),
      recap("IW1-ws01", 0),
    ].join("\n")
    expect(parseDeployFailures(log)).toEqual([
      {
        host: "IW1-dc01",
        task: "ryokubaka.ludus_sysmon_v2 : Extract Sysmon",
        message: "Sysmon64.exe missing",
        unreachable: false,
      },
    ])
  })

  it("keeps the earlier failure of a host when a later one is ignored", () => {
    const log = [
      "TASK [One] ***",
      'fatal: [a]: FAILED! => {"msg": "real problem"}',
      "TASK [Two] ***",
      'fatal: [a]: FAILED! => {"msg": "harmless"}',
      "...ignoring",
    ].join("\n")
    expect(parseDeployFailures(log).map((f) => f.message)).toEqual(["real problem"])
  })

  it("keeps the loop item's message over the loop summary", () => {
    const log = [
      "TASK [Install packages] ***",
      'failed: [a] (item=nginx) => {"msg": "No package nginx"}',
      'fatal: [a]: FAILED! => {"msg": "One or more items failed"}',
    ].join("\n")
    expect(parseDeployFailures(log)).toEqual([
      { host: "a", task: "Install packages", message: "No package nginx", unreachable: false },
    ])
  })

  it("shows what a failed command printed instead of its bare exit message", () => {
    const failed = (payload: object) =>
      parseDeployFailures(`TASK [Run] ***\nfatal: [a]: FAILED! => ${JSON.stringify(payload)}`)[0]!.message
    expect(failed({ msg: "non-zero return code", rc: 127, stderr: "foo: command not found", stdout: "" })).toBe(
      "foo: command not found",
    )
    expect(failed({ msg: "non-zero return code", rc: 1, stderr: "", stdout: "" })).toBe("non-zero return code")
  })

  it("reports a play that never started", () => {
    expect(parseDeployFailures("ERROR! the role 'x' was not found")).toEqual([
      { host: "", task: null, message: "the role 'x' was not found", unreachable: false },
    ])
  })

  it("is empty for a clean log", () => {
    expect(parseDeployFailures(["TASK [One] ***", "ok: [a]", recap("a", 0)].join("\n"))).toEqual([])
  })
})
