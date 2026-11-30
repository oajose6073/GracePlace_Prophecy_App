/**
 * The core of a transcribe run: resolve the markers' names, cut one clip per
 * marker, transcribe it, and publish it as a pending word, an addendum or a
 * guest word.
 *
 * Shared by the terminal script (index.ts) and the uploaded-recording run that
 * the GitHub workflow uses (uploaded.ts), so there is one implementation of
 * how markers become words. It prints nothing: each caller reports progress
 * through the callbacks, which is what lets CI mode log counts and ids only.
 */
import { randomUUID } from "node:crypto";
import { join } from "node:path";

import type { SupabaseClient } from "@supabase/supabase-js";

import {
  CLIP_EXTENSION,
  assertUploadable,
  cutClip,
  probeDurationSeconds,
} from "../../lib/ffmpeg";
import type { Database } from "../../lib/types";
import { syncWordAudio } from "../../lib/word-audio";
import {
  AddendumError,
  ClipStepError,
  MarkersPastEndError,
  NameMatchError,
  type ClipStep,
} from "./errors";
import { formatTime, parseTime } from "./markers";
import { describePerson, matchName, type NameIndex } from "./people";
import { addSegment, createGuestWord, createWord, uploadClip } from "./publish";
import { transcribeClip } from "./transcribe";
import type { ClipResult, RawMarker, ResolvedMarker } from "./types";

type Client = SupabaseClient<Database>;

/** Resolves names to person ids and works out each clip's start and end. */
export function resolveMarkers(
  raw: RawMarker[],
  index: NameIndex,
  dryRun: boolean,
): { markers: ResolvedMarker[]; warnings: string[] } {
  const unmatched = new Map<string, number[]>();
  const ambiguous: string[] = [];
  const warnings: string[] = [];
  const markers: ResolvedMarker[] = [];

  const times = raw.map((m, i) => parseTime(m.at, `marker ${i + 1}`));

  const lookup = (
    name: string | null | undefined,
    position: number,
    role: string,
  ): { id: string | null; name: string | null } => {
    // An explicit null is intentional: "to be confirmed" for a recipient,
    // "not recorded" for a giver. Only a name that matches nobody is a problem.
    if (name === null || name === undefined) return { id: null, name: null };

    const result = matchName(index, name);

    if (result.kind === "matched") {
      if (result.person.removed_at) {
        warnings.push(
          `marker ${position}: ${role} "${name}" matches ${result.person.name}, who has been removed from the member list.`,
        );
      }
      return { id: result.person.id, name: result.person.name };
    }

    if (result.kind === "ambiguous") {
      ambiguous.push(
        `marker ${position}: ${role} "${name}" matches ${result.candidates.length} people - ${result.candidates.map((p) => p.name).join(", ")}. Make the spellings unique on the Members page.`,
      );
      return { id: null, name };
    }

    const seen = unmatched.get(name) ?? [];
    seen.push(position);
    unmatched.set(name, seen);
    return { id: null, name };
  };

  raw.forEach((marker, i) => {
    if (marker.end) return;

    const isGuest = Boolean(marker.guest);

    if (isGuest && !marker.guestEmail?.trim()) {
      warnings.push(
        `marker ${i + 1} at ${formatTime(times[i])}: guest word with no email yet${marker.guestLabel?.trim() ? ` (${marker.guestLabel.trim()})` : ""}. It will wait in the review queue until an admin adds one.`,
      );
    }

    const recipient = isGuest
      ? { id: null, name: null }
      : lookup(marker.recipient, i + 1, "recipient");
    const giver = lookup(marker.giver, i + 1, "giver");

    markers.push({
      index: i + 1,
      clientId: marker.clientId ?? null,
      startSec: times[i],
      // The boundary is the next marker of any kind, including a guest or an
      // end marker. The final marker runs to the end of the recording.
      endSec: i + 1 < times.length ? times[i + 1] : undefined,
      recipientId: recipient.id,
      recipientName: recipient.name,
      giverId: giver.id,
      giverName: giver.name,
      addendum: Boolean(marker.addendum),
      isGuest,
      guestEmail: marker.guestEmail?.trim() || null,
      guestLabel: marker.guestLabel?.trim() || null,
      guestSentAt: marker.guestSentAt ?? null,
      note: marker.note,
    });
  });

  if (ambiguous.length > 0) {
    throw new NameMatchError(`Ambiguous names:\n  - ${ambiguous.join("\n  - ")}`, "ambiguous");
  }

  if (unmatched.size > 0) {
    const lines = [...unmatched.entries()].map(
      ([name, positions]) =>
        `"${name}" (marker${positions.length === 1 ? "" : "s"} ${positions.join(", ")})`,
    );

    if (!dryRun) {
      throw new NameMatchError(
        `${unmatched.size} name${unmatched.size === 1 ? "" : "s"} did not match anyone on the member list:\n` +
          `  - ${lines.join("\n  - ")}\n\n` +
          `Add them on the Members page, or add the spelling as a variant, then run again.\n` +
          `Use null for a recipient who is genuinely to be confirmed.\n\n` +
          `On the member list now:\n  ${index.people.map(describePerson).join("\n  ")}`,
        "unmatched",
      );
    }

    warnings.push(
      `${unmatched.size} unmatched name${unmatched.size === 1 ? "" : "s"}, allowed because this is a dry run: ${lines.join("; ")}`,
    );
  }

  return { markers, warnings };
}

/** Refuses markers that start at or after the end of the recording. */
export function assertMarkersWithinRecording(
  markers: ResolvedMarker[],
  recordingDuration: number | null,
): void {
  if (recordingDuration === null) return;
  const past = markers.filter((m) => m.startSec >= recordingDuration);
  if (past.length > 0) {
    throw new MarkersPastEndError(
      `${past.length} marker${past.length === 1 ? " starts" : "s start"} at or after the end of the recording (${formatTime(recordingDuration)}): markers ${past.map((m) => m.index).join(", ")}.`,
    );
  }
}

function slug(name: string | null): string {
  if (!name) return "tbc";
  return (
    name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-|-$/g, "")
      .slice(0, 32) || "tbc"
  );
}

/**
 * "03-ruth" / "05-guest-man-in-grey" — readable in a local output folder.
 *
 * A guest has no recipient, so slugging the (null) name produced "tbc",
 * which read as an unconfirmed member. Name them as guests, with the
 * operator's label when there is one.
 */
export function namedLabel(marker: ResolvedMarker): string {
  const n = String(marker.index).padStart(2, "0");
  return marker.isGuest
    ? `${n}-guest${marker.guestLabel ? `-${slug(marker.guestLabel)}` : ""}`
    : `${n}-${slug(marker.recipientName)}`;
}

/**
 * "03-word" / "05-guest" — no name and no guest label. For CI mode, where the
 * label ends up in object names in storage and could reach a log line.
 */
export function privateLabel(marker: ResolvedMarker): string {
  const n = String(marker.index).padStart(2, "0");
  return `${n}-${marker.isGuest ? "guest" : marker.addendum ? "addendum" : "word"}`;
}

export type ProcessEvent =
  | { kind: "clip-uploaded"; path: string; guest: boolean }
  | { kind: "word-created"; wordId: string; marker: ResolvedMarker }
  | { kind: "addendum-attached"; wordId: string; marker: ResolvedMarker }
  | { kind: "guest-word-saved"; guestWordId: string; marker: ResolvedMarker };

export type ProcessOptions = {
  db: Client;
  markers: ResolvedMarker[];
  recordingPath: string;
  meetingId: string;
  clipsDir: string;
  keywords: string[];
  dryRun: boolean;
  labelFor: (marker: ResolvedMarker) => string;
  /** Every database row and storage object written, as it is written. */
  onEvent?: (event: ProcessEvent) => void;
  onClipStart?: (marker: ResolvedMarker, label: string, span: string) => void;
  onClipDone?: (result: ClipResult, transcriptWordCount: number) => void;
  onGuestSkipped?: (marker: ResolvedMarker) => void;
};

export type ProcessOutcome = {
  results: ClipResult[];
  /** Storage path -> the local file, so the join never re-downloads. */
  localClips: Map<string, string>;
  /** Words whose audio needs building once all their segments exist. */
  touchedWordIds: Set<string>;
  wordsCreated: number;
  addendaAttached: number;
  guestWordsCreated: number;
  guestsSkipped: number;
};

async function step<T>(name: ClipStep, marker: ResolvedMarker, fn: () => Promise<T> | T): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof ClipStepError) throw err;
    throw new ClipStepError(name, marker.index, err);
  }
}

export async function processMarkers(options: ProcessOptions): Promise<ProcessOutcome> {
  const { db, markers, recordingPath, meetingId, clipsDir, keywords, dryRun, labelFor } = options;
  const emit = options.onEvent ?? (() => {});

  const outcome: ProcessOutcome = {
    results: [],
    localClips: new Map(),
    touchedWordIds: new Set(),
    wordsCreated: 0,
    addendaAttached: 0,
    guestWordsCreated: 0,
    guestsSkipped: 0,
  };
  /** Recipient id -> the word id created for them in this run, for addenda. */
  const wordByRecipient = new Map<string, string>();

  for (const marker of markers) {
    // That guest word has already been emailed, discarded or expired, and its
    // content deleted. Transcribing the audio again would rebuild exactly what
    // the guest was told had been thrown away.
    if (marker.isGuest && marker.guestSentAt && !dryRun) {
      options.onGuestSkipped?.(marker);
      outcome.guestsSkipped += 1;
      continue;
    }

    const label = labelFor(marker);
    const clipPath = join(clipsDir, `${label}.${CLIP_EXTENSION}`);
    const span = marker.endSec
      ? `${formatTime(marker.startSec)}-${formatTime(marker.endSec)}`
      : `${formatTime(marker.startSec)}-end`;

    options.onClipStart?.(marker, label, span);

    await step("cut", marker, () =>
      cutClip({
        input: recordingPath,
        output: clipPath,
        startSec: marker.startSec,
        endSec: marker.endSec,
      }),
    );
    await step("size", marker, () => assertUploadable(clipPath, `Clip ${label}`));

    const durationSec = (await probeDurationSeconds(clipPath)) ?? 0;
    const transcript = await step("transcribe", marker, () =>
      transcribeClip({ file: clipPath, keywords }),
    );

    const result: ClipResult = { marker, clipPath, durationSec, transcript };

    if (!dryRun) {
      // Every clip is uploaded as its own segment's audio, addenda included.
      // That is what was missing before: an addendum had a transcript but no
      // sound, so a word's audio stopped at its first segment.
      const objectName = `${randomUUID()}-${label}.${CLIP_EXTENSION}`;
      const storagePath = await step("upload", marker, () =>
        uploadClip(db, { clipPath, clipsDir, meetingId, objectName }),
      );
      // Remembered so the join below reads the local file instead of
      // downloading back what was just sent.
      outcome.localClips.set(storagePath, clipPath);
      emit({ kind: "clip-uploaded", path: storagePath, guest: marker.isGuest });

      if (marker.isGuest) {
        // A guest word is never a `word` row and never visible to members:
        // the storage policy only grants a clip to a member when it belongs
        // to an approved word, and no word points at this one.
        const guestWordId = await step("save", marker, () =>
          createGuestWord(db, {
            meetingId,
            guestEmail: marker.guestEmail,
            guestLabel: marker.guestLabel,
            transcript,
            storagePath,
            // Links the row back to the console tap, so collecting the
            // address in the console updates this row too.
            markerClientId: marker.clientId,
          }),
        );
        result.guestWordId = guestWordId;
        result.storagePath = storagePath;
        emit({ kind: "guest-word-saved", guestWordId, marker });
        outcome.guestWordsCreated += 1;
      } else if (marker.addendum) {
        const target = marker.recipientId
          ? wordByRecipient.get(marker.recipientId)
          : undefined;

        if (!target) {
          throw new AddendumError(
            `marker ${marker.index}: addendum for ${marker.recipientName ?? "unknown"} has no earlier word in this run to attach to. An addendum must follow that person's first word in the same markers file.`,
          );
        }

        await step("save", marker, () =>
          addSegment(db, {
            wordId: target,
            startSec: marker.startSec,
            endSec: marker.endSec,
            transcript,
            audioClipPath: storagePath,
          }),
        );
        result.attachedToWordId = target;
        result.storagePath = storagePath;
        outcome.touchedWordIds.add(target);
        emit({ kind: "addendum-attached", wordId: target, marker });
        outcome.addendaAttached += 1;
      } else {
        const wordId = await step("save", marker, () =>
          createWord(db, {
            meetingId,
            recipientId: marker.recipientId,
            giverId: marker.giverId,
          }),
        );
        // Recorded before the segment, so a failure adding it still leaves
        // the caller knowing this word exists.
        emit({ kind: "word-created", wordId, marker });

        await step("save", marker, () =>
          addSegment(db, {
            wordId,
            startSec: marker.startSec,
            endSec: marker.endSec,
            transcript,
            audioClipPath: storagePath,
          }),
        );

        if (marker.recipientId) wordByRecipient.set(marker.recipientId, wordId);
        result.wordId = wordId;
        result.storagePath = storagePath;
        outcome.touchedWordIds.add(wordId);
        outcome.wordsCreated += 1;
      }
    } else if (marker.isGuest) {
      outcome.guestWordsCreated += 1;
    } else if (!marker.addendum) {
      outcome.wordsCreated += 1;
    } else {
      outcome.addendaAttached += 1;
    }

    outcome.results.push(result);
    options.onClipDone?.(result, transcript.split(/\s+/).filter(Boolean).length);
  }

  return outcome;
}

/**
 * Builds each touched word's playable audio. Deferred until every segment
 * exists, because a word's audio depends on how many segments it ends up
 * with, and an addendum can arrive several markers later.
 *
 * Returns how many words were joined from several segments.
 */
export async function buildWordAudio(
  db: Client,
  outcome: ProcessOutcome,
  meetingId: string,
  onJoined?: () => void,
): Promise<number> {
  let joined = 0;
  for (const wordId of outcome.touchedWordIds) {
    const sync = await syncWordAudio(db, wordId, {
      localClips: outcome.localClips,
      meetingId,
    });
    if (sync.strategy === "joined") {
      joined += 1;
      onJoined?.();
    }
  }
  return joined;
}
