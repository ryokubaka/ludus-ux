/**
 * Whether exercise teams may be deployed from a Hot Clone source.
 * Clones keep the source range's addresses and agent group inside their services, so this stays
 * off until a post-clone step fixes them. Every check in LUX reads this one switch.
 */
export const EXERCISE_HOTCLONE_ENABLED: boolean = false

export const EXERCISE_HOTCLONE_BLOCKED_MESSAGE =
  "Hot Clone is not available for exercise teams yet. Cloned ranges keep the source range's addresses and agent group. Deploy from a blueprint."

export function assertExerciseHotcloneAllowed(): void {
  if (!EXERCISE_HOTCLONE_ENABLED) throw new Error(EXERCISE_HOTCLONE_BLOCKED_MESSAGE)
}
