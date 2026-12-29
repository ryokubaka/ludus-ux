"use client"

import { useQuery } from "@tanstack/react-query"
import { useEffectiveScopeTag } from "@/lib/session/effective-scope-context"
import { queryKeys } from "@/lib/ui/query-keys"
import type { HostResourcesPayload } from "@/lib/proxmox/host-resources"

const POLL_MS = 15_000

export async function fetchHostResourcesPayload(): Promise<HostResourcesPayload> {
  const res = await fetch("/api/host-resources", { cache: "no-store" })
  const body = (await res.json().catch(() => null)) as
    | (Partial<HostResourcesPayload> & { error?: string })
    | null
  if (!res.ok) {
    throw new Error(
      typeof body?.error === "string" ? body.error : `Host metrics request failed (HTTP ${res.status})`,
    )
  }
  if (!body || !Array.isArray(body.nodes) || typeof body.capturedAt !== "number") {
    throw new Error("Host metrics response was invalid")
  }
  return {
    capturedAt: body.capturedAt,
    nodes: body.nodes,
    refreshing: body.refreshing === true,
    ...(body.summary ? { summary: body.summary } : {}),
    ...(typeof body.error === "string" && body.error ? { error: body.error } : {}),
  }
}

export function useHostResources(options?: { refetchInterval?: number }) {
  const scopeTag = useEffectiveScopeTag()
  return useQuery<HostResourcesPayload>({
    queryKey: queryKeys.hostResources(scopeTag),
    queryFn: fetchHostResourcesPayload,
    // Always revalidate on mount: a restored snapshot may be hours old, and the
    // card labels it with its capturedAt timestamp while the refresh runs.
    staleTime: 0,
    refetchInterval: options?.refetchInterval ?? POLL_MS,
    refetchIntervalInBackground: false,
    refetchOnMount: "always",
    refetchOnWindowFocus: true,
  })
}
