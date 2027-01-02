import yaml from "js-yaml"
import type { ExerciseRedOpsMode } from "@/lib/exercise/types"

const CTRL_URL_PLACEHOLDER_RE = /https?:\/\/10\.CTRL\.99\.10(?::\d+)?/gi
const CTRL_HOST_PLACEHOLDER_RE = /10\.CTRL\.99\.10/gi

export function extractPrivateIpv4FromUrl(rawUrl: string | null | undefined): string | null {
  const trimmed = (rawUrl || "").trim()
  if (!trimmed) return null
  try {
    const host = new URL(trimmed).hostname
    return isPrivateIpv4(host) ? host : null
  } catch {
    return isPrivateIpv4(trimmed) ? trimmed : null
  }
}

function isPrivateIpv4(host: string): boolean {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host)
  if (!m) return false
  const octets = m.slice(1).map(Number)
  if (octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false
  const [a, b] = octets
  if (a === 10) return true
  if (a === 172 && b >= 16 && b <= 31) return true
  if (a === 192 && b === 168) return true
  return false
}

export function resolveControlCalderaUrl(opts: {
  controlCalderaUrl?: string | null
  controlRangeNumber?: number | null
}): string | null {
  const explicit = (opts.controlCalderaUrl || "").trim().replace(/\/+$/, "")
  if (explicit && !CTRL_HOST_PLACEHOLDER_RE.test(explicit)) return explicit
  if (
    typeof opts.controlRangeNumber === "number" &&
    Number.isInteger(opts.controlRangeNumber) &&
    opts.controlRangeNumber > 0 &&
    opts.controlRangeNumber <= 254
  ) {
    return `http://10.${opts.controlRangeNumber}.99.10:8888`
  }
  return null
}

export function hasControlZonePlaceholder(yamlContent: string): boolean {
  return /10\.CTRL\.99\.10/i.test(yamlContent)
}

export interface PatchSlotBlueprintResult {
  yaml: string
  changed: boolean
  unresolvedControlPlaceholder: boolean
  reason: "substituted_control_url" | "stripped_caldera_agent" | "unchanged" | "missing_control_zone"
}

/**
 * Prepare a Blue range blueprint YAML for an exercise slot:
 * - In `caldera` mode: replaces `http://10.CTRL.99.10:8888` (and bare `10.CTRL.99.10`)
 *   with the attached Control Zone's live Caldera URL/IP.
 * - In non-Caldera modes (`manual`, `adaptix`): removes `ryokubaka.ludus_caldera_agent`
 *   and placeholder `ludus_caldera_*` role_vars when the blueprint only contains the
 *   `10.CTRL.99.10` placeholder so deploys succeed without a Control Zone.
 */
export function patchSlotBlueprintYamlForExercise(
  yamlContent: string,
  opts: {
    redOpsMode: ExerciseRedOpsMode
    controlCalderaUrl?: string | null
    controlRangeNumber?: number | null
  },
): PatchSlotBlueprintResult {
  if (!hasControlZonePlaceholder(yamlContent)) {
    return {
      yaml: yamlContent,
      changed: false,
      unresolvedControlPlaceholder: false,
      reason: "unchanged",
    }
  }

  const resolvedUrl = resolveControlCalderaUrl(opts)
  if (opts.redOpsMode === "caldera") {
    if (!resolvedUrl) {
      return {
        yaml: yamlContent,
        changed: false,
        unresolvedControlPlaceholder: true,
        reason: "missing_control_zone",
      }
    }
    let resolvedHost = resolvedUrl
    try {
      resolvedHost = new URL(resolvedUrl).hostname
    } catch {
      resolvedHost = resolvedUrl.replace(/^https?:\/\//i, "").replace(/:\d+.*$/, "")
    }
    const patched = yamlContent
      .replace(CTRL_URL_PLACEHOLDER_RE, resolvedUrl)
      .replace(CTRL_HOST_PLACEHOLDER_RE, resolvedHost)
    return {
      yaml: patched,
      changed: patched !== yamlContent,
      unresolvedControlPlaceholder: hasControlZonePlaceholder(patched),
      reason: "substituted_control_url",
    }
  }

  // Non-Caldera mode: strip placeholder Caldera agent role & role_vars safely via JSON_SCHEMA.
  try {
    const doc = yaml.load(yamlContent, { schema: yaml.JSON_SCHEMA })
    if (!doc || typeof doc !== "object" || Array.isArray(doc)) {
      return {
        yaml: yamlContent,
        changed: false,
        unresolvedControlPlaceholder: true,
        reason: "unchanged",
      }
    }
    const root = doc as Record<string, unknown>
    let touched = false
    if (Array.isArray(root.ludus)) {
      for (const entry of root.ludus) {
        if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue
        const vm = entry as Record<string, unknown>
        if (Array.isArray(vm.roles)) {
          const filtered = vm.roles.filter((role) => {
            if (typeof role === "string") return role.trim() !== "ryokubaka.ludus_caldera_agent"
            if (role && typeof role === "object" && !Array.isArray(role)) {
              const name = (role as Record<string, unknown>).name
              return typeof name !== "string" || name.trim() !== "ryokubaka.ludus_caldera_agent"
            }
            return true
          })
          if (filtered.length !== vm.roles.length) {
            vm.roles = filtered
            touched = true
          }
        }
        if (vm.role_vars && typeof vm.role_vars === "object" && !Array.isArray(vm.role_vars)) {
          const rv = vm.role_vars as Record<string, unknown>
          for (const key of ["ludus_caldera_server_url", "ludus_caldera_url", "ludus_caldera_agent_group"]) {
            if (key in rv) {
              delete rv[key]
              touched = true
            }
          }
        }
      }
    }
    if (!touched) {
      return {
        yaml: yamlContent,
        changed: false,
        unresolvedControlPlaceholder: hasControlZonePlaceholder(yamlContent),
        reason: "unchanged",
      }
    }
    const dumped = yaml.dump(root, { lineWidth: 120, noRefs: true })
    return {
      yaml: dumped,
      changed: true,
      unresolvedControlPlaceholder: hasControlZonePlaceholder(dumped),
      reason: "stripped_caldera_agent",
    }
  } catch {
    return {
      yaml: yamlContent,
      changed: false,
      unresolvedControlPlaceholder: true,
      reason: "unchanged",
    }
  }
}
