import type { RangeRuleDraft } from "@/lib/luxai/range-vms"
import { insertChange } from "@/lib/luxai/store"
import type { LuxaiHost } from "@/lib/luxai/tools"
import type { LuxaiChangeView } from "@/lib/luxai/types"

export interface RangeProposalSpec {
  lab: string
  extensions: string[]
  rangeId: string
  /** GOAD install arguments. Empty when Apply does not start a GOAD install. */
  args: string
  summary: string
  preview: string
  create?: { name: string; rangeId: string } | null
  rules?: RangeRuleDraft[]
  yaml?: string
  deploy?: boolean
}

/** Stores a form's answer as a proposal, with the config that Apply compares before it uploads. */
export async function proposeRangeChange(
  by: { host: LuxaiHost; apiKey: string; username: string; sessionId: string },
  spec: RangeProposalSpec,
): Promise<LuxaiChangeView> {
  const before = spec.create ? "" : await by.host.readConfig(by.apiKey, spec.rangeId)
  const create = spec.create ?? null
  const rules = spec.rules ?? []
  return insertChange({
    sessionId: by.sessionId,
    username: by.username,
    rangeId: spec.rangeId,
    kind: spec.args ? "goad_deploy" : "range_create",
    summary: spec.summary,
    preview: spec.preview,
    beforeText: before,
    afterText: JSON.stringify(spec.args
      ? { lab: spec.lab, extensions: spec.extensions, args: spec.args, create, rules }
      : {
          name: create?.name || spec.rangeId,
          rangeId: spec.rangeId,
          create: Boolean(create),
          ...(spec.lab ? { lab: spec.lab, extensions: spec.extensions } : {}),
          ...(spec.yaml ? { yaml: spec.yaml } : {}),
          ...(spec.deploy ? { deploy: true } : {}),
          rules,
        }),
    revertable: Boolean(before && spec.yaml && !spec.args),
  })
}
