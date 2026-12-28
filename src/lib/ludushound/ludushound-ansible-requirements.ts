/**
 * LudusHound collection (local tarball) install helpers.
 */

import "server-only"

import { fetchInstalledAnsibleServer } from "@/lib/ansible/ansible-requirements-server"
import { revalidateLudusResource } from "@/lib/ludus/ludus-cache-revalidate"
import { ensureAnsibleHomeLayoutAsRoot } from "@/lib/ansible/ansible-home-repair"
import { ludusPost } from "@/lib/ludus/ludus-client"
import { resolveLudushoundPath } from "@/lib/core/runtime-paths"
import {
  LUDUSHOUND_COLLECTION_NAME,
  LUDUSHOUND_COLLECTION_TARBALL,
} from "@/lib/ludushound/ludushound-wizard-args"

function ansibleNameMatch(items: { name?: string; type?: string }[], want: string): boolean {
  const lower = want.toLowerCase()
  return items.some((i) => (i.name || "").toLowerCase() === lower)
}

export async function isLudushoundCollectionInstalled(apiKey: string): Promise<boolean> {
  const items = await fetchInstalledAnsibleServer(apiKey)
  return ansibleNameMatch(items, LUDUSHOUND_COLLECTION_NAME)
}

/** Unpacking the 57 MB archive takes ansible-galaxy a few minutes on a slow disk. */
const COLLECTION_INSTALL_TIMEOUT_MS = 15 * 60_000

/**
 * Install bagelByt3s.ludushound from the tarball in the cloned repo. It is not on Galaxy.
 * Ludus passes the path to ansible-galaxy on its own host, which is all
 * `ludus ansible collection add <path>` does, so no shell on the host is needed.
 */
export async function installLudushoundCollectionFromTarball(opts: {
  apiKey: string
  linuxUser?: string
}): Promise<{ ok: boolean; detail: string }> {
  const tarball = `${resolveLudushoundPath()}/Collections/${LUDUSHOUND_COLLECTION_TARBALL}`
  const res = await ludusPost(
    "/ansible/collection",
    // Without force, Ludus keeps a collection that is already installed.
    { collection: tarball, action: "install", force: true },
    { apiKey: opts.apiKey, timeout: COLLECTION_INSTALL_TIMEOUT_MS },
  )
  if (res.error) return { ok: false, detail: res.error }

  revalidateLudusResource("ansible")
  if (opts.linuxUser) await ensureAnsibleHomeLayoutAsRoot(opts.linuxUser)
  return { ok: true, detail: `Installed ${LUDUSHOUND_COLLECTION_NAME} from ${tarball}` }
}
