import "server-only"

import { ludusRequest } from "@/lib/ludus/ludus-client"
import { routerTemplateBlockMessage } from "@/lib/ludus/ludus-router-template"
import { assertRouterTemplateReady } from "@/lib/ludus/ludus-router-template-assert"
import { ensureRangeDeployHostPatches } from "@/lib/range/range-deploy-host-patches"
import { getSettings } from "@/lib/settings/settings-store"

export type RangeDeployPreparation =
  | { ok: true }
  | {
      ok: false
      status: 409 | 503
      body: { error: string; code: "router_template_required" | "deploy_host_patch"; template?: string; reason?: string }
    }

/** What every range deploy needs first: a built router template and LUX's host playbook patches. */
export async function prepareRangeDeploy(
  apiKey: string,
  body: unknown,
  opts?: { userOverride?: string; configYaml?: string },
): Promise<RangeDeployPreparation> {
  const router = await assertRouterTemplateReady(apiKey, { userOverride: opts?.userOverride, configYaml: opts?.configYaml })
  if (!router.ok) {
    return {
      ok: false,
      status: 409,
      body: { error: routerTemplateBlockMessage(router), code: "router_template_required", template: router.template, reason: router.reason },
    }
  }
  const patches = await ensureRangeDeployHostPatches(body, { configText: opts?.configYaml || router.template })
  if (!patches.ok) return { ok: false, status: 503, body: { error: patches.error, code: "deploy_host_patch" } }
  return { ok: true }
}

/** Start a full deploy of one range from server code. Throws with a readable reason. */
export async function startRangeDeploy(apiKey: string, rangeId: string, configYaml?: string): Promise<void> {
  const body = { tags: "all", force: false, verbose: getSettings().ludusAnsibleVerbose }
  const prepared = await prepareRangeDeploy(apiKey, body, { configYaml: configYaml || undefined })
  if (!prepared.ok) throw new Error(`Could not start deploy for ${rangeId}: ${prepared.body.error}`)
  const deploy = await ludusRequest(`/range/deploy?rangeID=${encodeURIComponent(rangeId)}`, {
    method: "POST",
    apiKey,
    body,
    timeout: 60_000,
  })
  if (deploy.error) throw new Error(`Could not start deploy for ${rangeId}: ${deploy.error}`)
}

/** Start a deploy limited to some tags, and optionally some roles. */
export async function startPartialRangeDeploy(
  apiKey: string,
  rangeId: string,
  opts: { tags: string[]; onlyRoles?: string[]; configYaml?: string },
): Promise<void> {
  // Ludus reads an empty role list as every role.
  if (opts.tags.length === 0 || opts.onlyRoles?.length === 0) throw new Error("A partial deploy needs tags and roles.")
  const body = {
    tags: opts.tags.join(","),
    force: false,
    verbose: getSettings().ludusAnsibleVerbose,
    ...(opts.onlyRoles ? { only_roles: opts.onlyRoles } : {}),
  }
  const prepared = await prepareRangeDeploy(apiKey, body, { configYaml: opts.configYaml || undefined })
  if (!prepared.ok) throw new Error(`Could not start deploy for ${rangeId}: ${prepared.body.error}`)
  const deploy = await ludusRequest(`/range/deploy?rangeID=${encodeURIComponent(rangeId)}`, { method: "POST", apiKey, body, timeout: 60_000 })
  if (deploy.error) throw new Error(`Could not start deploy for ${rangeId}: ${deploy.error}`)
}
