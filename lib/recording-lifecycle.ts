/**
 * What happens to an uploaded recording after the upload: undoing a run that
 * failed halfway, marking it failed, and the daily sweep that deletes
 * recordings after 7 days and catches runs that stalled.
 *
 * Shared by the transcription workflow's script and the daily Vercel cron.
 * No `import "server-only"` (the tsx scripts import it) and no import of
 * lib/word-audio.ts (that pulls in ffmpeg, which the cron route must not
 * carry). Every function takes a service-role client and returns counts and
 * ids only, because both callers' logs are kept by someone else.
 */
import type { SupabaseClient } from "@supabase/supabase-js";

import {
  RECORDING_FAILURE,
  RECORDING_RETENTION_DAYS,
  STALLED_AFTER_HOURS,
  type RecordingFailure,
} from "./recordings";
import { AUDIO_BUCKET, RECORDINGS_BUCKET } from "./storage";
import type { Database } from "./types";

type Client = SupabaseClient<Database>;

const DAY_MS = 24 * 60 * 60 * 1000;
const CLOCK_SLACK_MS = 2 * 60 * 1000;

/**
 * Sets "failed" with a plain reason — but only from "uploaded" or
 * "transcribing", so a late call can never knock a finished meeting back.
 */
export async function markRecordingFailed(
  db: Client,
  meetingId: string,
  reason: RecordingFailure,
  from: ("uploaded" | "transcribing")[] = ["transcribing"],
): Promise<boolean> {
  const { data, error } = await db
    .from("meeting")
    .update({
      recording_status: "failed",
      recording_error: reason,
      recording_status_at: new Date().toISOString(),
    })
    .eq("id", meetingId)
    .in("recording_status", from)
    .select("id");

  if (error) throw new Error(`Marking the meeting failed did not work (${error.code ?? "no code"}).`);
  return (data ?? []).length > 0;
}

export type RollbackResult = {
  wordsDeleted: number;
  guestWordsDeleted: number;
  clipsDeleted: number;
  /** False if anything could not be removed. */
  complete: boolean;
};

/**
 * Removes what a failed run had already written, so "Try again" starts from
 * a clean meeting rather than refusing because words exist.
 *
 * Narrow on purpose. A run only starts on a meeting with no words at all, so
 * anything it made is pending, source = script, and created after the run
 * claimed the meeting. Words a person made or approved can never match.
 * Pass `ids` when the caller knows exactly what it wrote; `since` alone is
 * for the fallback that runs after the process has already died.
 */
export async function rollbackRun(
  db: Client,
  meetingId: string,
  options: {
    since: string;
    wordIds?: string[];
    guestWordIds?: string[];
    clipPaths?: string[];
  },
): Promise<RollbackResult> {
  const result: RollbackResult = {
    wordsDeleted: 0,
    guestWordsDeleted: 0,
    clipsDeleted: 0,
    complete: true,
  };

  const none = Promise.resolve({ data: [], error: null });

  // `since` comes from the runner's clock and created_at from the database's.
  // A little slack keeps clock drift from hiding a row the run just made.
  const since = new Date(Date.parse(options.since) - CLOCK_SLACK_MS).toISOString();

  // Known ids narrow the match further; an empty list means "it made none".
  const words =
    options.wordIds?.length === 0
      ? none
      : (() => {
          let query = db
            .from("word")
            .select("id, audio_clip_path, segment ( audio_clip_path )")
            .eq("meeting_id", meetingId)
            .eq("status", "pending")
            .eq("source", "script")
            .gte("created_at", since);
          if (options.wordIds) query = query.in("id", options.wordIds);
          return query;
        })();

  const guests =
    options.guestWordIds?.length === 0
      ? none
      : (() => {
          let query = db
            .from("guest_word")
            .select("id, audio_clip_path")
            .eq("meeting_id", meetingId)
            .gte("created_at", since);
          if (options.guestWordIds) query = query.in("id", options.guestWordIds);
          return query;
        })();

  const [{ data: wordRows, error: wordError }, { data: guestRows, error: guestError }] =
    await Promise.all([words, guests]);

  if (wordError || guestError) return { ...result, complete: false };

  type WordRow = {
    id: string;
    audio_clip_path: string | null;
    segment: { audio_clip_path: string | null }[];
  };

  const paths = new Set<string>(options.clipPaths ?? []);
  for (const w of (wordRows ?? []) as unknown as WordRow[]) {
    if (w.audio_clip_path) paths.add(w.audio_clip_path);
    for (const s of w.segment ?? []) if (s.audio_clip_path) paths.add(s.audio_clip_path);
  }
  for (const g of guestRows ?? []) if (g.audio_clip_path) paths.add(g.audio_clip_path);

  if (paths.size > 0) {
    const { error } = await db.storage.from(AUDIO_BUCKET).remove([...paths]);
    if (error) result.complete = false;
    else result.clipsDeleted = paths.size;
  }

  const guestIds = (guestRows ?? []).map((g) => g.id);
  if (guestIds.length > 0) {
    const { data, error } = await db.from("guest_word").delete().in("id", guestIds).select("id");
    if (error) result.complete = false;
    result.guestWordsDeleted = (data ?? []).length;
  }

  // Segments go with their word (ON DELETE CASCADE).
  const wordIds = ((wordRows ?? []) as unknown as WordRow[]).map((w) => w.id);
  if (wordIds.length > 0) {
    const { data, error } = await db.from("word").delete().in("id", wordIds).select("id");
    if (error) result.complete = false;
    result.wordsDeleted = (data ?? []).length;
  }

  return result;
}

export type RecordingSweepResult = {
  recordingsDeleted: number;
  orphansDeleted: number;
  stalledMarkedFailed: number;
};

/**
 * The daily sweep, run by the same cron as guest expiry:
 *
 *   1. A run stuck in "uploaded" or "transcribing" for hours has died
 *      somewhere the workflow could not report it. Undo what it wrote and
 *      mark it failed, so "Try again" appears.
 *   2. Any recording uploaded more than 7 days ago is deleted, whatever
 *      happened to it. A successful run deletes its own straight away; this
 *      is the backstop for failed and abandoned ones.
 *   3. Files in the bucket that no meeting points at (an upload whose page
 *      was closed before it finished, or a meeting deleted since) go too,
 *      once they are 7 days old.
 */
export async function sweepRecordings(
  db: Client,
  options: { now?: Date } = {},
): Promise<RecordingSweepResult> {
  const now = options.now ?? new Date();
  const result: RecordingSweepResult = {
    recordingsDeleted: 0,
    orphansDeleted: 0,
    stalledMarkedFailed: 0,
  };

  // ---- 1. stalled runs -------------------------------------------------------
  const stalledBefore = new Date(now.getTime() - STALLED_AFTER_HOURS * 60 * 60 * 1000).toISOString();
  const { data: stalled, error: stalledError } = await db
    .from("meeting")
    .select("id, recording_status, recording_status_at")
    .in("recording_status", ["uploaded", "transcribing"])
    .lt("recording_status_at", stalledBefore);

  if (stalledError) throw new Error(`Looking up stalled recordings failed (${stalledError.code ?? "no code"}).`);

  for (const meeting of stalled ?? []) {
    let reason: RecordingFailure = RECORDING_FAILURE.stalled;
    if (meeting.recording_status === "transcribing" && meeting.recording_status_at) {
      const undone = await rollbackRun(db, meeting.id, { since: meeting.recording_status_at });
      if (!undone.complete) reason = RECORDING_FAILURE.cleanupIncomplete;
    }
    if (await markRecordingFailed(db, meeting.id, reason, ["uploaded", "transcribing"])) {
      result.stalledMarkedFailed += 1;
    }
  }

  // ---- 2. recordings older than 7 days --------------------------------------
  const expiredBefore = new Date(now.getTime() - RECORDING_RETENTION_DAYS * DAY_MS).toISOString();
  const { data: old, error: oldError } = await db
    .from("meeting")
    .select("id, recording_path, recording_status")
    .not("recording_path", "is", null)
    .lt("recording_uploaded_at", expiredBefore);

  if (oldError) throw new Error(`Looking up old recordings failed (${oldError.code ?? "no code"}).`);

  for (const meeting of old ?? []) {
    if (!meeting.recording_path) continue;
    const { error } = await db.storage.from(RECORDINGS_BUCKET).remove([meeting.recording_path]);
    if (error) continue; // tried again tomorrow

    const update: Database["public"]["Tables"]["meeting"]["Update"] = { recording_path: null };
    if (meeting.recording_status === "failed") {
      update.recording_error = RECORDING_FAILURE.expired;
    }
    await db.from("meeting").update(update).eq("id", meeting.id);
    result.recordingsDeleted += 1;
  }

  // ---- 3. files nothing points at -------------------------------------------
  const { data: referenced } = await db
    .from("meeting")
    .select("recording_path")
    .not("recording_path", "is", null);
  const keep = new Set((referenced ?? []).map((m) => m.recording_path));

  const { data: folders, error: listError } = await db.storage
    .from(RECORDINGS_BUCKET)
    .list("", { limit: 1000 });
  if (listError) throw new Error("Listing the recordings bucket failed.");

  const orphans: string[] = [];
  for (const folder of folders ?? []) {
    // A folder entry has no id; a stray file at the top level has one.
    const { data: files } = await db.storage
      .from(RECORDINGS_BUCKET)
      .list(folder.name, { limit: 1000 });
    for (const file of files ?? []) {
      const path = `${folder.name}/${file.name}`;
      const created = Date.parse(file.created_at ?? "");
      if (!keep.has(path) && Number.isFinite(created) && created < now.getTime() - RECORDING_RETENTION_DAYS * DAY_MS) {
        orphans.push(path);
      }
    }
  }

  if (orphans.length > 0) {
    const { error } = await db.storage.from(RECORDINGS_BUCKET).remove(orphans);
    if (!error) result.orphansDeleted = orphans.length;
  }

  return result;
}
