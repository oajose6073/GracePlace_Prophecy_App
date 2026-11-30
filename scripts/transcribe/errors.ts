/**
 * Errors the transcribe scripts raise on purpose.
 *
 * Typed rather than told apart by message, because CI mode never reads a
 * message: GitHub keeps the workflow's logs, and a message can carry a member
 * name. CI mode turns each of these into a fixed plain-language reason from
 * lib/recordings.ts; the terminal script prints the message as before.
 */

/** Something the operator can fix. Printed without a stack trace. */
export class UserError extends Error {}

/** A marker's name matched nobody, or more than one person. */
export class NameMatchError extends UserError {
  constructor(
    message: string,
    readonly kind: "ambiguous" | "unmatched",
  ) {
    super(message);
  }
}

/** An "add to previous word" marker with no earlier word to attach to. */
export class AddendumError extends UserError {}

/** Markers that start at or after the end of the recording. */
export class MarkersPastEndError extends UserError {}

export type ClipStep = "cut" | "size" | "transcribe" | "upload" | "save";

/**
 * A failure in one step of one clip. The message is the cause's own, so the
 * terminal output is unchanged; CI mode reads only `step` and the cause's
 * type, status and code.
 */
export class ClipStepError extends Error {
  constructor(
    readonly step: ClipStep,
    readonly markerIndex: number,
    readonly cause: unknown,
  ) {
    super(cause instanceof Error ? cause.message : String(cause));
  }
}
