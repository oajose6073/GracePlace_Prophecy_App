/**
 * Transcribes the recording an admin uploaded in the app.
 *
 * This is what the GitHub workflow runs (`npm run transcribe:ci`, CI mode),
 * and what `npm run transcribe -- --meeting <id> --from-storage` runs on a
 * computer. Same steps either way:
 *
 *   1. refuse unless the meeting is "uploaded"; claim it as "transcribing"
 *   2. refuse if the meeting already has any words or guest words
 *   3. download the recording, cut and transcribe it exactly as the terminal
 *      script does (process.ts), publish pending words
 *   4. success: "ready for review", delete the recording, email reviewers
 *      failure: undo what this run wrote, "failed" with a plain reason, and
 *      keep the recording so "Try again" works
 *
 * Those safeguards are fixed — there are no flags to loosen them — which is
 * what lets CI mode run without a person typing the project ref. Refusing
 * any meeting with words means a run can never replace edited, hand-made or
 * reviewed work.
 *
 * PRIVACY: GitHub keeps the workflow's logs. Everything printed here is a
 * count, an id, a duration or a fixed sentence. Never a transcript, a name,
 * a guest label, an email address or an error message from elsewhere — a
 * message can quote a name. Errors are reduced to their type, step, HTTP
 * status and code by `describe()`.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { probeDurationSeconds } from "../../lib/ffmpeg";
import { markRecordingFailed, rollbackRun } from "../../lib/recording-lifecycle";
import { RECORDING_FAILURE, isUuid, type RecordingFailure } from "../../lib/recordings";
import { composeReviewReadyEmail, sendReviewReadyEmails } from "../../lib/review-ready-email";
import { RECORDINGS_BUCKET } from "../../lib/storage";
import type { Database } from "../../lib/types";
import { PROD, admin, confirmProductionWrite, printEnvironmentBanner } from "../lib";
import {
  AddendumError,
  ClipStepError,
  MarkersPastEndError,
  NameMatchError,
} from "./errors";
import { loadMeetingMarkers } from "./from-db";
import { MarkersError } from "./markers";
import { loadPeople, transcriptionKeywords } from "./people";
import {
  assertMarkersWithinRecording,
  buildWordAudio,
  privateLabel,
  processMarkers,
  resolveMarkers,
} from "./process";
import { TRANSCRIPTION_MODEL } from "./transcribe";

import type { SupabaseClient } from "@supabase/supabase-js";

type Client = SupabaseClient<Database>;

const PRODUCTION_SITE_URL = "https://words.graceplacewpg.ca";

/** The only way anything reaches the log. Keep every call to counts and ids. */
function log(line: string): void {
  console.log(line);
}

/** A known failure: the reason the admin reads, and a safe detail for the log. */
class Failure extends Error {
  constructor(
    readonly reason: RecordingFailure,
    readonly detail: string,
  ) {
    super(detail);
  }
}

/**
 * An error reduced to what is safe to log: its type, and any HTTP status or
 * machine-readable code. Never its message.
 */
function describe(err: unknown): string {
  if (!err || typeof err !== "object") return "non-error value";
  const e = err as { name?: unknown; status?: unknown; statusCode?: unknown; code?: unknown };
  const parts = [typeof e.name === "string" && /^\w{1,60}$/.test(e.name) ? e.name : "Error"];
  const status = e.status ?? e.statusCode;
  if (typeof status === "number" || (typeof status === "string" && /^\d{3}$/.test(status))) {
    parts.push(`status ${status}`);
  }
  if (typeof e.code === "string" && /^[\w.-]{1,60}$/.test(e.code)) parts.push(`code ${e.code}`);
  return parts.join(", ");
}

function transcriptionFailure(cause: unknown): RecordingFailure {
  const e = (cause ?? {}) as { name?: string; status?: number; code?: string };
  if (e.name === "APIConnectionError" || e.name === "APIConnectionTimeoutError") {
    return RECORDING_FAILURE.serviceBusy;
  }
  if (e.code === "insufficient_quota" || e.status === 401 || e.status === 403) {
    return RECORDING_FAILURE.serviceRefused;
  }
  if (e.status === 429 || (typeof e.status === "number" && e.status >= 500)) {
    return RECORDING_FAILURE.serviceBusy;
  }
  return RECORDING_FAILURE.unexpected;
}

/** Turns anything thrown into a fixed reason and a loggable detail. */
function classify(err: unknown): Failure {
  if (err instanceof Failure) return err;
  if (err instanceof NameMatchError) {
    return new Failure(
      err.kind === "ambiguous" ? RECORDING_FAILURE.ambiguousNames : RECORDING_FAILURE.unmatchedNames,
      `names did not resolve (${err.kind})`,
    );
  }
  if (err instanceof AddendumError) {
    return new Failure(RECORDING_FAILURE.orphanAddendum, "an addendum has no earlier word");
  }
  if (err instanceof MarkersPastEndError) {
    return new Failure(RECORDING_FAILURE.markersPastEnd, "markers start after the recording ends");
  }
  if (err instanceof MarkersError) {
    return new Failure(RECORDING_FAILURE.markersInvalid, "the console markers are not valid");
  }
  if (err instanceof ClipStepError) {
    const where = `clip ${err.markerIndex}, ${err.step} step: ${describe(err.cause)}`;
    switch (err.step) {
      case "cut":
        return new Failure(RECORDING_FAILURE.unreadableRecording, where);
      case "size":
        return new Failure(RECORDING_FAILURE.clipTooLong, where);
      case "transcribe":
        return new Failure(transcriptionFailure(err.cause), where);
      default:
        return new Failure(RECORDING_FAILURE.unexpected, where);
    }
  }
  return new Failure(RECORDING_FAILURE.unexpected, describe(err));
}

type MeetingRow = {
  id: string;
  date: string;
  recording_status: string | null;
  recording_path: string | null;
  recording_started_at: string | null;
};

/** What this run has written, so a failure can undo exactly that. */
type RunRecord = { wordIds: string[]; guestWordIds: string[]; clipPaths: string[] };

type Counts = { words: number; addenda: number; guestWords: number; clips: number; minutes: number };

/**
 * Processes one meeting's uploaded recording. Resolves to the exit code; it
 * never throws, so nothing unfiltered reaches the log by way of a crash.
 */
export async function runUploadedRecording(meetingId: string): Promise<number> {
  try {
    return await run(meetingId);
  } catch (err) {
    log(`Stopped before transcription began: ${describe(err)}`);
    return 1;
  }
}

async function run(meetingId: string): Promise<number> {
  printEnvironmentBanner();

  if (!isUuid(meetingId)) {
    log("Refusing: that is not a meeting id.");
    return 1;
  }

  const db = admin();
  log(`Meeting ${meetingId}`);

  const { data: meeting, error } = await db
    .from("meeting")
    .select("id, date, recording_status, recording_path, recording_started_at")
    .eq("id", meetingId)
    .maybeSingle();

  if (error) {
    log(`Could not load the meeting: ${describe(error)}`);
    return 1;
  }
  if (!meeting) {
    log("There is no meeting with that id in this project. Nothing was changed.");
    return 1;
  }
  if (meeting.recording_status !== "uploaded") {
    // Not an error: a repeated dispatch, or a manual rerun of a meeting that
    // has finished. Only "Try again" in the app puts it back to "uploaded".
    log(
      `The recording status is "${meeting.recording_status ?? "none"}", not "uploaded". Nothing to do.`,
    );
    return 0;
  }

  await confirmProductionWrite(`transcribe the uploaded recording for meeting ${meetingId}`);

  // ---- claim it ---------------------------------------------------------------
  // Conditional on "uploaded", so two runs can never both get past here; the
  // workflow's concurrency group is the first line of that, this the second.
  const claimedAt = new Date().toISOString();
  const { data: claimed, error: claimError } = await db
    .from("meeting")
    .update({ recording_status: "transcribing", recording_status_at: claimedAt })
    .eq("id", meetingId)
    .eq("recording_status", "uploaded")
    .select("id");

  if (claimError) {
    log(`Could not mark the meeting as transcribing: ${describe(claimError)}`);
    return 1;
  }
  if (!claimed || claimed.length === 0) {
    log("Another run has already started on this meeting. Nothing to do.");
    return 0;
  }
  log("Status: transcribing");

  const record: RunRecord = { wordIds: [], guestWordIds: [], clipPaths: [] };
  // RUNNER_TEMP is emptied at the end of every GitHub job. Removed below
  // regardless: it holds the recording and every clip.
  const workDir = mkdtempSync(join(process.env.RUNNER_TEMP || tmpdir(), "transcribe-"));

  try {
    const counts = await transcribe(db, meeting, workDir, record);
    await finish(db, meeting, counts);
    return 0;
  } catch (err) {
    const failure = classify(err);
    log(`Failed: ${failure.detail}`);

    const undone = await rollbackRun(db, meetingId, { since: claimedAt, ...record });
    log(
      `Undid this run: ${undone.wordsDeleted} word(s), ${undone.guestWordsDeleted} guest word(s), ${undone.clipsDeleted} clip(s)` +
        (undone.complete ? "." : " - NOT everything could be removed."),
    );

    try {
      await markRecordingFailed(
        db,
        meetingId,
        undone.complete ? failure.reason : RECORDING_FAILURE.cleanupIncomplete,
      );
      log("Status: failed. The recording is kept so \"Try again\" works.");
    } catch (markError) {
      log(`Could not mark the meeting failed: ${describe(markError)}`);
    }
    return 1;
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

async function transcribe(
  db: Client,
  meeting: MeetingRow,
  workDir: string,
  record: RunRecord,
): Promise<Counts> {
  const meetingId = meeting.id;

  // ---- nothing already there ------------------------------------------------
  const [{ count: wordCount, error: wordError }, { count: guestCount, error: guestError }] =
    await Promise.all([
      db.from("word").select("id", { count: "exact", head: true }).eq("meeting_id", meetingId),
      db.from("guest_word").select("id", { count: "exact", head: true }).eq("meeting_id", meetingId),
    ]);
  if (wordError || guestError) {
    throw new Failure(RECORDING_FAILURE.unexpected, `could not count existing words: ${describe(wordError ?? guestError)}`);
  }
  if ((wordCount ?? 0) + (guestCount ?? 0) > 0) {
    throw new Failure(
      RECORDING_FAILURE.alreadyHasWords,
      `meeting already has ${wordCount ?? 0} word(s) and ${guestCount ?? 0} guest word(s)`,
    );
  }

  if (!meeting.recording_path) {
    throw new Failure(RECORDING_FAILURE.missingRecording, "no recording path on the meeting");
  }
  if (!meeting.recording_started_at) {
    throw new Failure(RECORDING_FAILURE.noRecordingStart, "no recording start time");
  }

  const { count: markerCount } = await db
    .from("marker")
    .select("id", { count: "exact", head: true })
    .eq("meeting_id", meetingId);
  if (!markerCount) throw new Failure(RECORDING_FAILURE.noMarkers, "no console markers");

  const { markers: raw } = await loadMeetingMarkers(db, meetingId);
  log(`Markers: ${raw.length}`);

  // ---- the recording ----------------------------------------------------------
  const { data: blob, error: downloadError } = await db.storage
    .from(RECORDINGS_BUCKET)
    .download(meeting.recording_path);

  if (downloadError || !blob) {
    const notFound = /not.?found|404/i.test(
      `${(downloadError as { statusCode?: unknown } | null)?.statusCode ?? ""} ${downloadError?.name ?? ""}`,
    );
    throw new Failure(
      notFound ? RECORDING_FAILURE.missingRecording : RECORDING_FAILURE.unexpected,
      `download failed: ${describe(downloadError)}`,
    );
  }

  const extension = meeting.recording_path.split(".").pop()?.replace(/[^a-z0-9]/gi, "") || "audio";
  const recordingPath = join(workDir, `recording.${extension}`);
  writeFileSync(recordingPath, Buffer.from(await blob.arrayBuffer()));
  log(`Downloaded the recording: ${(blob.size / 1024 / 1024).toFixed(1)} MB`);

  const duration = await probeDurationSeconds(recordingPath);
  log(duration === null ? "Recording length: unknown" : `Recording length: ${(duration / 60).toFixed(1)} min`);

  // ---- names and markers ----------------------------------------------------
  const people = await loadPeople(db);
  if (people.people.length === 0) {
    throw new Failure(RECORDING_FAILURE.unexpected, "the member list is empty");
  }

  // Warnings name people, so only their number is logged.
  const { markers, warnings } = resolveMarkers(raw, people, false);
  if (warnings.length > 0) log(`Warnings: ${warnings.length} (not shown, they can contain names)`);
  assertMarkersWithinRecording(markers, duration);

  // ---- cut, transcribe, publish ---------------------------------------------
  const clipsDir = join(workDir, "clips");
  mkdirSync(clipsDir, { recursive: true });
  const keywords = transcriptionKeywords(people);
  log(`Cutting ${markers.length} clip(s), transcribing with ${TRANSCRIPTION_MODEL} and ${keywords.length} name hint(s).`);

  const outcome = await processMarkers({
    db,
    markers,
    recordingPath,
    meetingId,
    clipsDir,
    keywords,
    dryRun: false,
    // No names or guest labels in object names: they are logged and listed.
    labelFor: privateLabel,
    onGuestSkipped: (marker) => log(`  clip ${marker.index}: skipped, already sent or expired`),
    onClipStart: (marker, _label, span) =>
      log(`  clip ${marker.index} (${marker.isGuest ? "guest" : marker.addendum ? "addendum" : "word"}) ${span}`),
    onClipDone: (result, words) =>
      log(`  clip ${result.marker.index} done: ${result.durationSec.toFixed(0)} s of audio, ${words} words of text`),
    onEvent: (event) => {
      if (event.kind === "clip-uploaded") record.clipPaths.push(event.path);
      else if (event.kind === "word-created") record.wordIds.push(event.wordId);
      else if (event.kind === "guest-word-saved") record.guestWordIds.push(event.guestWordId);
    },
  });

  const joined = await buildWordAudio(db, outcome, meetingId);
  if (joined > 0) log(`Joined ${joined} multi-part word(s) into one clip each.`);

  const seconds = outcome.results.reduce((sum, r) => sum + r.durationSec, 0);
  return {
    words: outcome.wordsCreated,
    addenda: outcome.addendaAttached,
    guestWords: outcome.guestWordsCreated,
    clips: outcome.results.length,
    minutes: seconds / 60,
  };
}

async function finish(db: Client, meeting: MeetingRow, counts: Counts): Promise<void> {
  const meetingId = meeting.id;

  // "Ready" first, with the recording still recorded on the meeting. If the
  // deletion after it fails, the daily cron removes the file within 7 days;
  // if this update fails, the run is undone and the recording is still there
  // for "Try again".
  const { data, error } = await db
    .from("meeting")
    .update({
      recording_status: "ready",
      recording_error: null,
      recording_status_at: new Date().toISOString(),
    })
    .eq("id", meetingId)
    .eq("recording_status", "transcribing")
    .select("id");

  if (error || !data || data.length === 0) {
    throw new Failure(RECORDING_FAILURE.unexpected, `could not mark the meeting ready: ${describe(error)}`);
  }

  log(
    `Status: ready for review. ${counts.words} word(s), ${counts.addenda} addend(a), ${counts.guestWords} guest word(s), ` +
      `${counts.clips} clip(s), ${counts.minutes.toFixed(1)} min transcribed.`,
  );

  // ---- delete the recording ---------------------------------------------------
  if (meeting.recording_path) {
    const { error: removeError } = await db.storage
      .from(RECORDINGS_BUCKET)
      .remove([meeting.recording_path]);

    if (removeError) {
      log(`The recording could not be deleted now (${describe(removeError)}); the daily cleanup will remove it.`);
    } else {
      await db.from("meeting").update({ recording_path: null }).eq("id", meetingId);
      log("Deleted the recording.");
    }
  }

  // ---- tell the reviewers -----------------------------------------------------
  // Best effort: the words are ready either way, and the run stays a success.
  const { data: reviewers, error: reviewerError } = await db
    .from("person")
    .select("email")
    .in("role", ["editor", "admin"])
    .is("removed_at", null)
    .eq("is_congregation", false);

  if (reviewerError) {
    log(`Could not load the reviewers to email: ${describe(reviewerError)}`);
    return;
  }

  const addresses = (reviewers ?? [])
    .map((r) => r.email?.trim())
    .filter((email): email is string => Boolean(email && email.includes("@")));

  const siteUrl = (
    process.env.NEXT_PUBLIC_SITE_URL?.trim() || (PROD ? PRODUCTION_SITE_URL : "http://localhost:3000")
  ).replace(/\/+$/, "");

  const email = composeReviewReadyEmail({
    wordCount: counts.words,
    guestWordCount: counts.guestWords,
    meetingDate: meeting.date,
    reviewUrl: `${siteUrl}/review`,
  });

  const sent = await sendReviewReadyEmails(addresses, email);
  if (!sent.configured) {
    log("Email is not set up (RESEND_API_KEY or RESEND_FROM missing), so no one was emailed.");
  } else {
    log(`Emailed ${sent.sent} of ${addresses.length} reviewer(s)${sent.failed ? `; ${sent.failed} failed` : ""}.`);
  }
}

/**
 * The workflow's last step, when the run above did not finish — the job was
 * cancelled, timed out, or died before it could report. Undoes whatever the
 * run had written and marks it failed, so "Try again" appears.
 *
 * Only acts on "uploaded" or "transcribing": if the run already reported its
 * own result, this changes nothing.
 */
export async function markStoppedRun(meetingId: string): Promise<number> {
  try {
    printEnvironmentBanner();
    if (!isUuid(meetingId)) {
      log("Refusing: that is not a meeting id.");
      return 1;
    }

    const db = admin();
    const { data: meeting } = await db
      .from("meeting")
      .select("id, recording_status, recording_status_at")
      .eq("id", meetingId)
      .maybeSingle();

    if (!meeting || (meeting.recording_status !== "uploaded" && meeting.recording_status !== "transcribing")) {
      log("The run already reported its result. Nothing to do.");
      return 0;
    }

    let reason: RecordingFailure = RECORDING_FAILURE.stalled;
    if (meeting.recording_status === "transcribing" && meeting.recording_status_at) {
      const undone = await rollbackRun(db, meetingId, { since: meeting.recording_status_at });
      log(
        `Undid the stopped run: ${undone.wordsDeleted} word(s), ${undone.guestWordsDeleted} guest word(s), ${undone.clipsDeleted} clip(s).`,
      );
      if (!undone.complete) reason = RECORDING_FAILURE.cleanupIncomplete;
    }

    await markRecordingFailed(db, meetingId, reason, ["uploaded", "transcribing"]);
    log("Status: failed. The recording is kept so \"Try again\" works.");
    return 0;
  } catch (err) {
    log(`Could not mark the stopped run as failed: ${describe(err)}`);
    return 1;
  }
}
