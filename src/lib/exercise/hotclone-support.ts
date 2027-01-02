/**
 * Whether exercise teams may be deployed from a Hot Clone source. A clone then goes through the
 * post-clone step its blueprint's exercise manifest describes.
 */
export const EXERCISE_HOTCLONE_ENABLED: boolean = true

export const EXERCISE_HOTCLONE_BLOCKED_MESSAGE = "Hot Clone is turned off for exercise teams. Deploy from a blueprint."

export function assertExerciseHotcloneAllowed(): void {
  if (!EXERCISE_HOTCLONE_ENABLED) throw new Error(EXERCISE_HOTCLONE_BLOCKED_MESSAGE)
}
