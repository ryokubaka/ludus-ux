export type ReplExtensionSplit = {
  phase1Parts: string[]
  extensionLines: string[]
  allParts: string[]
}

/**
 * When a piped REPL runs `provision_lab` then `provision_extension …`, ansible-playbook
 * may read the same stdin pipe as goad.py and consume remaining REPL lines (so only
 * lab playbooks run). Split: phase1 through `provision_lab`, then a fresh goad.sh
 * with `unload`, `use <id>`, then extension lines (each phase gets its own stdin pipe).
 */
function trySplitReplAfterProvisionLab(rawCmds: string): ReplExtensionSplit | null {
  const allParts = rawCmds
    .split(";")
    .map((s) => s.trim())
    .filter(Boolean)
  let labIdx = -1
  for (let i = 0; i < allParts.length; i++) {
    const p = allParts[i] ?? ""
    if (p === "provision_lab" || p.startsWith("provision_lab ")) {
      labIdx = i
      break
    }
  }
  if (labIdx < 0) return null
  const afterLab = allParts.slice(labIdx + 1)
  const extensionLines = afterLab.filter((p) => p.startsWith("provision_extension "))
  if (extensionLines.length === 0) return null
  return { phase1Parts: allParts.slice(0, labIdx + 1), extensionLines, allParts }
}

/**
 * Install Extension: `…;provide;provision_extension X`. GOAD keeps reading stdin after
 * a failed provide, so we split and only run the extension phase when provide exits 0
 * (same SSH session — one LUX task / history row).
 */
function trySplitReplAfterProvide(rawCmds: string): ReplExtensionSplit | null {
  const allParts = rawCmds
    .split(";")
    .map((s) => s.trim())
    .filter(Boolean)
  let provideIdx = -1
  for (let i = 0; i < allParts.length; i++) {
    const p = allParts[i] ?? ""
    if (p === "provide" || p.startsWith("provide ")) {
      provideIdx = i
      break
    }
  }
  if (provideIdx < 0) return null
  const after = allParts.slice(provideIdx + 1)
  const extensionLines = after.filter((p) => p.startsWith("provision_extension "))
  if (extensionLines.length === 0) return null
  // Refuse if non-extension cmds remain after provide (unexpected chain).
  if (after.some((p) => !p.startsWith("provision_extension "))) return null
  return { phase1Parts: allParts.slice(0, provideIdx + 1), extensionLines, allParts }
}

/** Prefer lab→extension split; else provide→extension (Install Extension). */
export function trySplitReplForExtensionProvision(rawCmds: string): ReplExtensionSplit | null {
  return trySplitReplAfterProvisionLab(rawCmds) ?? trySplitReplAfterProvide(rawCmds)
}

export function extractUseInstanceIdFromReplParts(parts: string[]): string | null {
  for (const p of parts) {
    const m = p.trim().match(/^use\s+(\S+)$/i)
    if (m) return m[1]
  }
  return null
}
