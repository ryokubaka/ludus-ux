"use client"

import { createContext, useContext } from "react"

/** Display names by member ID. Members are stored by Ludus user ID. */
export const MemberNamesContext = createContext<Record<string, string>>({})

export function useMemberName(): (id: string | null | undefined) => string {
  const names = useContext(MemberNamesContext)
  return (id) => (id ? (names[id] ?? id) : "")
}
