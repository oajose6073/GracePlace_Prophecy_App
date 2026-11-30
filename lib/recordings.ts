/**
 * Meeting recordings: the limits, the status wording, and the reasons a run
 * can fail.
 *
 * Shared by the upload step (a client component), the server actions, the
 * GitHub workflow's script and the daily cron, so every one of them says the
 * same thing in the same words. No imports and no "server-only": the browser
 * and the tsx scripts both load it.
 *
 * Everything here is read by a non-technical admin. Keep it plain.
 */
import type { RecordingStatus } from "./types";

/**
 * 50 MB, matching the meeting-recordings bucket's file_size_limit. It is also
 * the Supabase Free plan's ceiling for any single upload, so raising it means
 * changing the migration, this, and the project's global limit together.
 */
export const MAX_RECORDING_BYTES = 50 * 1024 * 1024;
export const MAX_RECORDING_LABEL = "50 MB";

/** A recording that never produces words is deleted this long after upload. */
export const RECORDING_RETENTION_DAYS = 7;

/**
 * How long a run may sit in "uploaded" or "transcribing" before the daily
 * cron decides it has stalled and marks it failed, so "Try again" appears.
 * A real run takes minutes; GitHub stops a job after the workflow's 60.
 */
export const STALLED_AFTER_HOURS = 3;

export const RECORDING_STATUS_LABEL: Record<RecordingStatus, string> = {
  uploaded: "Uploaded",
  transcribing: "Transcribing",
  ready: "Ready for review",
  failed: "Failed",
};

/**
 * Why a run failed, as stored in meeting.recording_error and shown to the
 * admin. Fixed sentences on purpose: the workflow's logs are kept by GitHub,
 * so the script never writes a free-form error message anywhere a name or a
 * transcript could slip through.
 */
export const RECORDING_FAILURE = {
  missingRecording:
    "The recording file couldn't be found. Please upload it again.",
  unreadableRecording:
    "The recording couldn't be read. It may be damaged, or not an audio file. Please upload a different file.",
  noRecordingStart:
    "\"Recording started\" was never tapped in the console for this meeting, so the word times can't be matched to the recording.",
  noMarkers:
    "No words were tapped in the console for this meeting, so there is nothing to transcribe.",
  markersPastEnd:
    "Some words were tapped later than the end of this recording. Check that you uploaded the right meeting's recording.",
  markersInvalid:
    "The words tapped in the console for this meeting have a problem with their times. Check them in the console, then try again.",
  ambiguousNames:
    "Two members share the same name or spelling, so a word couldn't be matched to the right person. Make the names different on the Members page, then try again.",
  unmatchedNames:
    "A name tapped in the console no longer matches anyone on the member list. Check the Members page, then try again.",
  orphanAddendum:
    "An \"add to previous word\" tap came before that person's first word. Fix it in the console, then try again.",
  clipTooLong:
    "One word runs too long for the transcription service. Check that the meeting's last word has an end marker in the console, then try again.",
  alreadyHasWords:
    "This meeting already has words in the review queue, so transcription stopped to avoid making duplicates. Ask an editor to remove them first, then try again.",
  serviceBusy:
    "The transcription service was busy or couldn't be reached. Please try again in a few minutes.",
  serviceRefused:
    "The transcription service turned the request down. Please tell the person who looks after the app.",
  couldNotStart:
    "Transcription couldn't be started. Please try again in a few minutes. If it keeps happening, tell the person who looks after the app.",
  stalled:
    "Transcription stopped before it finished. Please try again.",
  unexpected:
    "Something went wrong while transcribing. Please try again. If it happens again, tell the person who looks after the app.",
  cleanupIncomplete:
    "Something went wrong while transcribing, and some half-made words may be left in the review queue. Ask an editor to delete them, then try again.",
  expired: `The recording was deleted after ${RECORDING_RETENTION_DAYS} days without being transcribed. Upload it again to try again.`,
} as const;

export type RecordingFailure = (typeof RECORDING_FAILURE)[keyof typeof RECORDING_FAILURE];

/** "312 MB" for a byte count, for the size messages. */
export function formatMegabytes(bytes: number): string {
  const mb = bytes / 1024 / 1024;
  return `${mb < 10 ? mb.toFixed(1) : mb.toFixed(0)} MB`;
}

/** The path a meeting's recording is uploaded to. */
export function recordingObjectPath(meetingId: string, extension: string): string {
  const ext = extension.replace(/[^a-z0-9]/gi, "").toLowerCase() || "audio";
  // A random name, not the file's own: phone recordings are often named after
  // the person speaking, and the path ends up in logs.
  return `${meetingId}/${crypto.randomUUID()}.${ext}`;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isUuid(value: unknown): value is string {
  return typeof value === "string" && UUID.test(value);
}

/** True when `path` is a single object directly inside the meeting's folder. */
export function isRecordingPathFor(meetingId: string, path: unknown): path is string {
  if (typeof path !== "string") return false;
  const parts = path.split("/");
  return (
    parts.length === 2 &&
    parts[0] === meetingId &&
    /^[0-9a-f-]{36}\.[a-z0-9]{1,8}$/i.test(parts[1])
  );
}

export type MeetingForUpload = {
  status: string;
  recording_started_at: string | null;
  recording_status: RecordingStatus | null;
  markerCount: number;
  /** Member words and guest words together. */
  wordCount: number;
};

/**
 * Why this meeting cannot take a recording right now, or null if it can.
 * The server actions refuse on it, and the pages use it to explain why the
 * upload step is not offered. `retrying` skips the status check, which "Try
 * again" makes for itself.
 */
export function uploadBlocker(meeting: MeetingForUpload, retrying = false): string | null {
  if (meeting.status !== "complete") {
    return "End the meeting in the console before uploading its recording.";
  }
  if (!meeting.recording_started_at) return RECORDING_FAILURE.noRecordingStart;
  if (meeting.markerCount === 0) return RECORDING_FAILURE.noMarkers;
  if (meeting.wordCount > 0 && meeting.recording_status !== "ready") {
    return RECORDING_FAILURE.alreadyHasWords;
  }

  if (!retrying) {
    if (meeting.recording_status === "uploaded" || meeting.recording_status === "transcribing") {
      return "This recording is already being transcribed. There's no need to upload it again.";
    }
    if (meeting.recording_status === "ready") {
      return "This meeting's recording has already been transcribed. Its words are in the review queue.";
    }
  }
  return null;
}
