import { expect, it } from "vitest"
import { changedSettings } from "@/lib/settings/settings-form"

it("sends only what changed, so detected and .env values are not stored", () => {
  const saved: Record<string, unknown> = { ludusAdminUrl: "https://127.0.0.1:18081", proxmoxSshUser: "root", goadEnabled: true, goadPath: "/opt/GOAD" }
  expect(changedSettings({ ...saved, goadPath: "/opt/goad-mod" }, saved)).toEqual({ goadPath: "/opt/goad-mod" })
  expect(changedSettings({ ...saved, goadEnabled: false, goadPath: "" }, saved)).toEqual({ goadEnabled: false, goadPath: "" })
  expect(changedSettings({ ...saved, rootApiKey: " ", proxmoxSshPassword: "" }, saved)).toEqual({})
  expect(changedSettings({ ...saved, proxmoxSshPassword: "typed" }, saved)).toEqual({ proxmoxSshPassword: "typed" })
})
