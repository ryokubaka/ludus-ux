import { test, expect, type Page } from "@playwright/test"
import { loginAsAdmin } from "./helpers/auth"

/**
 * Hot Clones (v1.7.3). Read-only against a live LUX: nothing here installs the plugin,
 * builds a source, or starts a deploy. The full flow on the Ludus host is the run sheet
 * in docs/plans/v1.7.3-hotclone-spec.md §7.3.
 */

interface ApiResult {
  status: number
  body: Record<string, unknown> | null
}

/** Same-origin fetch from the signed-in page, so the session cookie and Origin header match a real click. */
async function api(page: Page, method: string, path: string, body?: unknown): Promise<ApiResult> {
  return page.evaluate(
    async ({ method, path, body }) => {
      const res = await fetch(path, {
        method,
        headers: body === undefined ? {} : { "Content-Type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
        cache: "no-store",
      })
      const parsed = (await res.json().catch(() => null)) as Record<string, unknown> | null
      return { status: res.status, body: parsed }
    },
    { method, path, body },
  )
}

test.describe("Hot Clone API (unauthenticated)", () => {
  for (const path of [
    "/api/settings/lux-host",
    "/api/hotclone/plugin",
    "/api/hotclone/sources",
    "/api/hotclone/ready",
    "/api/hotclone/targets",
    "/api/hotclone/deploys",
    "/api/hotclone/available?kind=blueprint&blueprintId=x",
    "/api/hotclone/jobs/hcj_1_aaaaaaaa",
  ]) {
    test(`GET ${path} returns 401`, async ({ request }) => {
      expect((await request.get(path)).status()).toBe(401)
    })
  }

  test("the job stream answers 401 with one error frame", async ({ request }) => {
    const res = await request.get("/api/hotclone/jobs/hcj_1_aaaaaaaa/stream")
    expect(res.status()).toBe(401)
    expect(await res.text()).toContain("[ERROR]")
  })

  test("the admin page redirects to login", async ({ page }) => {
    await page.goto("/admin/hotclones")
    await expect(page).toHaveURL(/\/login/)
  })
})

test.describe("Hot Clones (authenticated admin)", () => {
  test.describe.configure({ timeout: 120_000 })

  test.beforeEach(async ({ page }) => {
    await loginAsAdmin(page, "/")
  })

  test("sidebar link opens the Hot Clones page with its two cards", async ({ page }) => {
    await page.getByRole("link", { name: /^Hot Clones$/ }).click()
    await expect(page).toHaveURL(/\/admin\/hotclones/)
    await expect(page.getByText("Sources", { exact: true }).first()).toBeVisible({ timeout: 30_000 })
    await expect(page.getByText("Recent deploys", { exact: true })).toBeVisible()
  })

  test("Settings shows the Host Tools tab with lux-host and pve-hotclone sections", async ({ page }) => {
    await page.goto("/settings?tab=host-tools")
    const card = page
      .locator("div")
      .filter({ has: page.getByRole("heading", { name: "Host Tools", exact: true }) })
      .filter({ has: page.getByText("lux-host", { exact: true }) })
      .filter({ has: page.getByText("pve-hotclone", { exact: true }) })
      .last()
    await expect(card).toBeVisible({ timeout: 30_000 })
    await expect(card.getByRole("button", { name: /Check/i }).first()).toBeVisible({ timeout: 60_000 })
  })

  test("lux-host status has the documented shape and leaks no update key", async ({ page }) => {
    const res = await api(page, "GET", "/api/settings/lux-host")
    expect(res.status).toBe(200)
    expect(res.body).toMatchObject({
      sshConfigured: expect.any(Boolean),
      sshOk: expect.any(Boolean),
      installed: expect.any(Boolean),
      current: expect.any(Boolean),
      updateKeyOnHost: expect.any(Boolean),
      updateKeyStored: expect.any(Boolean),
      updateKeyReady: expect.any(Boolean),
      canSync: expect.any(Boolean),
    })
    expect(JSON.stringify(res.body)).not.toMatch(/X-API-KEY|update-key|proxmoxSshPassword/i)
  })

  test("plugin status has the documented shape", async ({ page }) => {
    const res = await api(page, "GET", "/api/hotclone/plugin")
    expect(res.status).toBe(200)
    expect(res.body).toMatchObject({ installed: expect.any(Boolean), ready: expect.any(Boolean), needsRepair: expect.any(Boolean) })
    expect(JSON.stringify(res.body)).not.toMatch(/X-API-KEY|update-key/i)
  })

  test("sources and deploys list as arrays, and no response carries a key or a config", async ({ page }) => {
    const sources = await api(page, "GET", "/api/hotclone/sources")
    expect(sources.status).toBe(200)
    expect(Array.isArray(sources.body?.sources)).toBe(true)
    expect(typeof sources.body?.pluginReady).toBe("boolean")
    const deploys = await api(page, "GET", "/api/hotclone/deploys?limit=5")
    expect(deploys.status).toBe(200)
    expect(Array.isArray(deploys.body?.jobs)).toBe(true)
    expect((deploys.body?.jobs as unknown[]).length).toBeLessThanOrEqual(5)
    const text = JSON.stringify([sources.body, deploys.body])
    expect(text).not.toMatch(/apiKey|api_key|configYaml|payload|sshPassword/i)
  })

  test("availability answers 200 with no source for an unknown blueprint", async ({ page }) => {
    const res = await api(page, "GET", "/api/hotclone/available?kind=blueprint&blueprintId=lux-e2e-no-such-blueprint")
    expect(res.status).toBe(200)
    expect(res.body).toMatchObject({ source: null, otherExtensionSets: [] })
    expect((await api(page, "GET", "/api/hotclone/available?kind=nope")).status).toBe(400)
  })

  test("ready catalog returns items array and /range/new opens the Hot Clone Ready wizard", async ({ page }) => {
    const ready = await api(page, "GET", "/api/hotclone/ready")
    expect(ready.status).toBe(200)
    expect(typeof ready.body?.pluginReady).toBe("boolean")
    expect(Array.isArray(ready.body?.items)).toBe(true)
    expect(JSON.stringify(ready.body)).not.toMatch(/apiKey|api_key|configYaml|sshPassword/i)

    await page.goto("/range/new")
    const hcCard = page.getByRole("button", { name: /Hot Clone Ready/i })
    await expect(hcCard).toBeVisible({ timeout: 30_000 })
    await hcCard.click()
    await expect(page.getByText(/Back to Config Method/i)).toBeVisible({ timeout: 15_000 })
    await expect(page.getByText(/Select Hot Clone/i)).toBeVisible()
  })

  test("a deploy request is validated before anything is created", async ({ page }) => {
    const missing = await api(page, "POST", "/api/hotclone/deploys", {})
    expect(missing).toMatchObject({ status: 400, body: { code: "bad_request" } })

    const badRules = await api(page, "POST", "/api/hotclone/deploys", {
      sourceId: "hcs_e2enosuchsrc",
      target: { mode: "new", rangeId: "E2EBADRULE", name: "e2e" },
      entry: "hotclone-ready",
      networkRules: { rules: "wrong" },
    })
    expect(badRules).toMatchObject({ status: 400, body: { code: "bad_request" } })

    const sourceShaped = await api(page, "POST", "/api/hotclone/deploys", {
      sourceId: "hcs_e2enosuchsrc",
      target: { mode: "new", rangeId: "HC1A2B3C", name: "e2e" },
      entry: "admin",
    })
    expect(sourceShaped).toMatchObject({ status: 400, body: { code: "target_invalid" } })

    const unknownSource = await api(page, "POST", "/api/hotclone/deploys", {
      sourceId: "hcs_e2enosuchsrc",
      target: { mode: "new", rangeId: "E2ENOSRC", name: "e2e" },
      entry: "admin",
    })
    expect(unknownSource).toMatchObject({ status: 404, body: { code: "source_not_found" } })
  })

  test("an unknown job is 404 for the job, its cancel, and its stream", async ({ page }) => {
    expect(await api(page, "GET", "/api/hotclone/jobs/hcj_1_aaaaaaaa")).toMatchObject({ status: 404, body: { code: "job_not_found" } })
    expect((await api(page, "POST", "/api/hotclone/jobs/hcj_1_aaaaaaaa/cancel")).status).toBe(404)
    const stream = await page.evaluate(async () => (await fetch("/api/hotclone/jobs/hcj_1_aaaaaaaa/stream")).status)
    expect(stream).toBe(404)
  })

  test("a source range is protected from delete, VM removal, and config change through the Ludus proxy", async ({ page }) => {
    const sources = await api(page, "GET", "/api/hotclone/sources")
    const list = (sources.body?.sources ?? []) as Array<{ rangeId: string; status: string }>
    test.skip(list.length === 0, "No Hot Clone source exists on this LUX")
    const source = list[0]!
    const rangeId = encodeURIComponent(source.rangeId)

    const del = await api(page, "DELETE", `/api/proxy/range?rangeID=${rangeId}`)
    expect(del).toMatchObject({ status: 409, body: { code: "source_protected" } })
    expect(String(del.body?.error)).toContain("Hot Clones")

    const vms = await api(page, "DELETE", `/api/proxy/range/${rangeId}/vms`)
    expect(vms).toMatchObject({ status: 409, body: { code: "source_protected" } })

    if (["ready", "stopped", "verifying", "deleting"].includes(source.status)) {
      const deploy = await api(page, "POST", `/api/proxy/range/deploy?rangeID=${rangeId}`, { tags: "network" })
      expect(deploy).toMatchObject({ status: 409, body: { code: "source_protected" } })
    }
  })
})
