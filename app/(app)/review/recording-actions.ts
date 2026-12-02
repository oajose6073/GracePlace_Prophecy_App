"use server";

import { revalidatePath } from "next/cache";

import { requireWriter } from "@/lib/auth";
import { dispatchTranscription } from "@/lib/github-dispatch";
import {
  RECORDING_FAILURE,
  isRecordingPathFor,
  isUuid,
  recordingObjectPath,
  uploadBlocker,
  type MeetingForUpload,
} from "@/lib/recordings";
import { RECORDINGS_BUCKET } from "@/lib/storage";
import { createAdminClient } from "@/lib/supabase/admin";
import { createClient } from "@/lib/supabase/server";
import { zeroRowReason } from "@/lib/write-guards";

/**
 * Uploading a meeting recording and starting its transcription.
 *
 * The file itself goes straight from the browser to the private
 * meeting-recordings bucket — a recording is far past a server action's body
 * limit — so the flow is three steps:
 *
 *   1. prepareRecordingUpload  checks the meeting can take a recording, and
 *                              names the object, before any bytes are sent
 *   2. (browser)               uploads to that path, with a progress bar
 *   3. recordingUploaded       confirms the file arrived, sets "uploaded",
 *                              and starts the GitHub workflow
 *
 * Everything an admin reads from here is a plain sentence. The status
 * changes are enforced by meeting_recording_guard in the database as well.
 */

export type RecordingActionResult<T = undefined> =
  | { ok: true; message: string; data: T }
  | { ok: false; error: string };

function fail(error: string): RecordingActionResult<never> {
  return { ok: false, error };
}

type MeetingRow = MeetingForUpload & {
  id: string;
  recording_path: string | null;
};

async function loadMeeting(
  supabase: Awaited<ReturnType<typeof createClient>>,
  meetingId: string,
): Promise<MeetingRow | null> {
  const { data } = await supabase
    .from("meeting")
    .select(
      "id, status, recording_started_at, recording_status, recording_path, marker(count), word(count), guest_word(count)",
    )
    .eq("id", meetingId)
    .maybeSingle();

  if (!data) return null;

  const counts = data as unknown as {
    marker: { count: number }[];
    word: { count: number }[];
    guest_word: { count: number }[];
  };

  return {
    id: data.id,
    status: data.status,
    recording_started_at: data.recording_started_at,
    recording_status: data.recording_status,
    recording_path: data.recording_path,
    markerCount: counts.marker?.[0]?.count ?? 0,
    wordCount: (counts.word?.[0]?.count ?? 0) + (counts.guest_word?.[0]?.count ?? 0),
  };
}

/**
 * Deletes an uploaded recording that will not be used. The service role does
 * it because members, admins and editors have no delete policy on the bucket:
 * deleting recordings is the workflow's and the cron's job, and this is the
 * one case where the app itself knows a file is unwanted.
 */
async function discardRecording(path: string | null): Promise<void> {
  if (!path) return;
  try {
    await createAdminClient().storage.from(RECORDINGS_BUCKET).remove([path]);
  } catch {
    // Best effort. The daily cron removes anything left over after 7 days.
  }
}

async function recordingExists(
  supabase: Awaited<ReturnType<typeof createClient>>,
  path: string,
): Promise<boolean> {
  const [folder, name] = path.split("/");
  const { data, error } = await supabase.storage
    .from(RECORDINGS_BUCKET)
    .list(folder, { search: name, limit: 10 });
  if (error) return false;
  return (data ?? []).some((object) => object.name === name);
}

function refresh() {
  revalidatePath("/console");
  revalidatePath("/review");
}

/** Step 1: may this meeting take a recording, and where should it go? */
export async function prepareRecordingUpload(
  meetingId: string,
  extension: string,
): Promise<RecordingActionResult<{ path: string }>> {
  await requireWriter();
  if (!isUuid(meetingId)) return fail("That meeting couldn't be found. Reload the page.");

  const supabase = await createClient();
  const meeting = await loadMeeting(supabase, meetingId);
  if (!meeting) return fail("That meeting couldn't be found. Reload the page.");

  const blocker = uploadBlocker(meeting);
  if (blocker) return fail(blocker);

  return {
    ok: true,
    message: "",
    data: { path: recordingObjectPath(meetingId, extension) },
  };
}

/** Step 3: the file is in the bucket — record it and start transcribing. */
export async function recordingUploaded(
  meetingId: string,
  path: string,
): Promise<RecordingActionResult> {
  await requireWriter();
  if (!isUuid(meetingId) || !isRecordingPathFor(meetingId, path)) {
    return fail("That upload didn't look right. Please try again.");
  }

  const supabase = await createClient();
  const meeting = await loadMeeting(supabase, meetingId);
  if (!meeting) {
    await discardRecording(path);
    return fail("That meeting couldn't be found. Reload the page.");
  }

  const blocker = uploadBlocker(meeting);
  if (blocker) {
    await discardRecording(path);
    return fail(blocker);
  }

  if (!(await recordingExists(supabase, path))) {
    return fail("The upload didn't finish. Check your internet connection and try again.");
  }

  const now = new Date().toISOString();
  const { data, error } = await supabase
    .from("meeting")
    .update({
      recording_status: "uploaded",
      recording_path: path,
      recording_error: null,
      recording_uploaded_at: now,
      recording_status_at: now,
    })
    .eq("id", meetingId)
    .or("recording_status.is.null,recording_status.eq.failed")
    .select("id");

  if (error) {
    await discardRecording(path);
    // meeting_recording_guard's refusals are written as plain sentences.
    return fail(error.code === "42501" ? error.message : "The recording couldn't be saved. Please try again.");
  }
  if (!data || data.length === 0) {
    await discardRecording(path);
    const reason = await zeroRowReason(supabase, "meeting", meetingId);
    return fail(
      reason === "forbidden"
        ? "This recording is already being transcribed. Reload the page to see how it's going."
        : "That meeting couldn't be found. Reload the page.",
    );
  }

  // A file uploaded again after a failed run replaces the old one.
  if (meeting.recording_path && meeting.recording_path !== path) {
    await discardRecording(meeting.recording_path);
  }

  const result = await startTranscription(meetingId, "The recording is uploaded.");
  refresh();
  return result;
}

/** "Try again" on a failed run: same recording, new run. */
export async function retryTranscription(meetingId: string): Promise<RecordingActionResult> {
  await requireWriter();
  if (!isUuid(meetingId)) return fail("That meeting couldn't be found. Reload the page.");

  const supabase = await createClient();
  const meeting = await loadMeeting(supabase, meetingId);
  if (!meeting) return fail("That meeting couldn't be found. Reload the page.");

  if (meeting.recording_status !== "failed") {
    return fail("This recording isn't waiting to be tried again. Reload the page to see how it's going.");
  }
  if (!meeting.recording_path || !(await recordingExists(supabase, meeting.recording_path))) {
    return fail("The recording is no longer stored. Please upload it again.");
  }

  const blocker = uploadBlocker(meeting, true);
  if (blocker) return fail(blocker);

  const { data, error } = await supabase
    .from("meeting")
    .update({
      recording_status: "uploaded",
      recording_error: null,
      recording_status_at: new Date().toISOString(),
    })
    .eq("id", meetingId)
    .eq("recording_status", "failed")
    .select("id");

  if (error) {
    return fail(error.code === "42501" ? error.message : "Couldn't try again. Please reload the page.");
  }
  if (!data || data.length === 0) {
    return fail("This recording is already being transcribed. Reload the page to see how it's going.");
  }

  const result = await startTranscription(meetingId, "Trying again.");
  refresh();
  return result;
}

async function startTranscription(
  meetingId: string,
  lead: string,
): Promise<RecordingActionResult> {
  const dispatch = await dispatchTranscription(meetingId);

  if (dispatch.ok) {
    return {
      ok: true,
      data: undefined,
      message: `${lead} Transcription has started. It usually takes a few minutes, and everyone who reviews words will get an email when they're ready.`,
    };
  }

  if (dispatch.reason === "not_configured") {
    // Only reachable on dev: production always has the token.
    return {
      ok: true,
      data: undefined,
      message: `${lead} Automatic transcription only runs on the live site. To transcribe it on this copy, run: npm run transcribe -- --meeting ${meetingId} --from-storage`,
    };
  }

  // The status is the service role's to set, so "failed" goes through it.
  await createAdminClient()
    .from("meeting")
    .update({
      recording_status: "failed",
      recording_error: RECORDING_FAILURE.couldNotStart,
      recording_status_at: new Date().toISOString(),
    })
    .eq("id", meetingId)
    .eq("recording_status", "uploaded");

  return {
    ok: false,
    error: `The recording is saved, but transcription couldn't be started. Press "Try again" in a few minutes. If it keeps happening, tell the person who looks after the app.`,
  };
}
