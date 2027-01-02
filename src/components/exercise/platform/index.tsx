"use client"

import { AccountsPanel } from "@/components/exercise/platform/accounts-panel"
import { announceJobs, api, exerciseApi } from "@/components/exercise/platform/client"
import { JobsPanel } from "@/components/exercise/platform/jobs-panel"
import { PostCloneBanner, ProxmoxScopeNotice, RangePlanCard } from "@/components/exercise/platform/range-plan"
import { SLOT_JOB_ACTIONS } from "@/lib/exercise/platform/types"
import type { ExerciseMember, ExerciseRecord, ExerciseSlot } from "@/lib/exercise/types"

export { CloseExerciseButton, ClosedExercise, useClosure } from "@/components/exercise/platform/close-exercise"
export { announceJobs } from "@/components/exercise/platform/client"

/** Long actions, and any action on several teams, run on the server. */
export function runsInBackground(action: string, teams: number): boolean {
  if (!(SLOT_JOB_ACTIONS as readonly string[]).includes(action)) return false
  return teams > 1 || action === "clean_snapshot" || action === "reset"
}

export async function startBackgroundSlotJob(exerciseId: string, action: string, slotIds: readonly string[]): Promise<void> {
  await api(exerciseApi(exerciseId, "jobs"), "POST", { action, slotIds })
  announceJobs()
}

export function PlatformStatus({ exerciseId, slots, onChanged }: { exerciseId: string; slots: ExerciseSlot[]; onChanged: () => void }) {
  const changed = () => {
    announceJobs()
    onChanged()
  }
  return (
    <>
      {slots.some((s) => s.hotcloneSourceId) && <PostCloneBanner key={`pc-${exerciseId}`} exerciseId={exerciseId} slots={slots} onChanged={onChanged} />}
      <JobsPanel key={exerciseId} exerciseId={exerciseId} onSettled={changed} />
    </>
  )
}

export function PlatformSetup({ exercise, slots, members, isAdmin, onChanged }: { exercise: ExerciseRecord; slots: ExerciseSlot[]; members: ExerciseMember[]; isAdmin: boolean; onChanged: () => void }) {
  return (
    <div className="mt-6 space-y-6">
      <AccountsPanel key={exercise.id} exerciseId={exercise.id} teams={slots} membersKey={members.map((m) => `${m.username}:${m.cell}:${m.slotId}`).join("|")} onChanged={onChanged} />
      {isAdmin && <RangePlanCard key={`rp-${exercise.id}`} exerciseId={exercise.id} slots={slots} hasControlZone={!!exercise.controlRangeId && exercise.redOpsMode !== "manual"} onChanged={onChanged} />}
      {isAdmin && <ProxmoxScopeNotice />}
    </div>
  )
}
