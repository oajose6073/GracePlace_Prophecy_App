"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";

import {
  prepareRecordingUpload,
  recordingUploaded,
  retryTranscription,
} from "@/app/(app)/review/recording-actions";
import { AUDIO_ACCEPT_ATTRIBUTE, describeAllowedFormats, resolveAudioType } from "@/lib/audio-formats";
import {
  MAX_RECORDING_BYTES,
  MAX_RECORDING_LABEL,
  RECORDING_STATUS_LABEL,
  formatMegabytes,
} from "@/lib/recordings";
import { RECORDINGS_BUCKET } from "@/lib/storage";
import { createClient } from "@/lib/supabase/client";
import type { RecordingStatus } from "@/lib/types";

/**
 * The "Upload recording" step, and how its transcription is going.
 *
 * Used after a meeting is ended in the console and on each meeting in the
 * review queue. The file goes straight from the browser to the private
 * meeting-recordings bucket; storage policies allow that for editors and
 * admins only.
 *
 * Uploads use XMLHttpRequest rather than supabase-js because it is the only
 * browser API that reports upload progress, and a 50 MB file on church wifi
 * needs a progress bar.
 *
 * Every sentence here is read by a non-technical admin.
 */

export type RecordingUploadMeeting = {
  id: string;
  recordingStatus: RecordingStatus | null;
  recordingError: string | null;
  /** The recording is still in storage, so "Try again" can reuse it. */
  hasRecording: boolean;
  /** Why no upload is possible right now, from lib/recordings uploadBlocker. */
  blocker: string | null;
  /** Pending words in this meeting, for the "ready" message. Null if unknown. */
  pendingWordCount: number | null;
};

const EXTENSION_BY_TYPE: Record<string, string> = {
  "audio/mpeg": "mp3",
  "audio/mp4": "m4a",
  "audio/x-m4a": "m4a",
  "audio/wav": "wav",
  "audio/x-wav": "wav",
  "audio/webm": "webm",
  "audio/ogg": "ogg",
  "video/mp4": "mp4",
};

/** How often the page checks on a run that is under way. */
const REFRESH_MS = 15_000;

function tooBigMessage(bytes: number): string {
  return (
    `This file is ${formatMegabytes(bytes)}, which is over the ${MAX_RECORDING_LABEL} limit. ` +
    `If it came from Zoom, upload the audio-only file instead: it ends in .m4a and is much ` +
    `smaller than the video. If it's a phone recording, share or export it as audio only. ` +
    `If you're stuck, ask the person who looks after the app.`
  );
}

type UploadOutcome =
  | { ok: true }
  | { ok: false; error: string };

function uploadWithProgress(options: {
  path: string;
  file: File;
  contentType: string;
  accessToken: string;
  onProgress: (fraction: number) => void;
}): Promise<UploadOutcome> {
  const { path, file, contentType, accessToken, onProgress } = options;
  const base = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const anonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;

  return new Promise((resolve) => {
    const xhr = new XMLHttpRequest();
    xhr.open("POST", `${base}/storage/v1/object/${RECORDINGS_BUCKET}/${path}`);
    xhr.setRequestHeader("Authorization", `Bearer ${accessToken}`);
    if (anonKey) xhr.setRequestHeader("apikey", anonKey);
    xhr.setRequestHeader("Content-Type", contentType);
    xhr.setRequestHeader("x-upsert", "false");

    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable) onProgress(event.loaded / event.total);
    };

    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) {
        resolve({ ok: true });
        return;
      }

      const body = (xhr.responseText ?? "").toLowerCase();
      if (xhr.status === 413 || body.includes("maximum allowed size") || body.includes("too large")) {
        resolve({ ok: false, error: tooBigMessage(file.size) });
      } else if (xhr.status === 415 || body.includes("mime type")) {
        resolve({
          ok: false,
          error: `This type of file can't be used. Please choose an audio file: ${describeAllowedFormats()}.`,
        });
      } else if (xhr.status === 401 || xhr.status === 403 || body.includes("row-level security")) {
        resolve({
          ok: false,
          error: "You don't have permission to upload recordings. Only pastors and editors can. Try signing out and in again.",
        });
      } else {
        resolve({
          ok: false,
          error: "The upload didn't finish. Check your internet connection and try again.",
        });
      }
    };

    xhr.onerror = () =>
      resolve({
        ok: false,
        error: "The upload didn't finish. Check your internet connection and try again.",
      });
    xhr.onabort = () => resolve({ ok: false, error: "The upload was stopped." });

    xhr.send(file);
  });
}

export function RecordingUpload({
  meeting,
  title = "Meeting recording",
  showReviewLink = true,
}: {
  meeting: RecordingUploadMeeting;
  title?: string;
  /** Off on the review page itself, where the words are already below. */
  showReviewLink?: boolean;
}) {
  const router = useRouter();
  const inputRef = useRef<HTMLInputElement>(null);
  const [file, setFile] = useState<File | null>(null);
  const [progress, setProgress] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [replacing, setReplacing] = useState(false);

  const status = meeting.recordingStatus;
  const underway = status === "uploaded" || status === "transcribing";

  // Keep checking while GitHub works, so the admin sees "Ready for review"
  // without having to know to reload.
  useEffect(() => {
    if (!underway) return;
    const timer = window.setInterval(() => router.refresh(), REFRESH_MS);
    return () => window.clearInterval(timer);
  }, [underway, router]);

  // Leaving mid-upload throws the upload away, so ask first.
  useEffect(() => {
    if (progress === null) return;
    const warn = (event: BeforeUnloadEvent) => {
      event.preventDefault();
    };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [progress]);

  function onPick(event: React.ChangeEvent<HTMLInputElement>) {
    setMessage(null);
    setError(null);
    const picked = event.target.files?.[0] ?? null;
    setFile(null);
    if (!picked) return;

    if (picked.size > MAX_RECORDING_BYTES) {
      setError(tooBigMessage(picked.size));
      event.target.value = "";
      return;
    }
    if (picked.size === 0) {
      setError("That file is empty. Please choose the recording again.");
      event.target.value = "";
      return;
    }
    if (!resolveAudioType(picked)) {
      setError(
        `This type of file can't be used. Please choose an audio file: ${describeAllowedFormats()}.`,
      );
      event.target.value = "";
      return;
    }
    setFile(picked);
  }

  async function onUpload() {
    if (!file) return;
    const contentType = resolveAudioType(file);
    if (!contentType) return;

    setBusy(true);
    setMessage(null);
    setError(null);

    try {
      const extension =
        file.name.includes(".") ? (file.name.split(".").pop() ?? "") : (EXTENSION_BY_TYPE[contentType] ?? "");

      const prepared = await prepareRecordingUpload(meeting.id, extension);
      if (!prepared.ok) {
        setError(prepared.error);
        return;
      }

      const supabase = createClient();
      const {
        data: { session },
      } = await supabase.auth.getSession();
      if (!session) {
        setError("You've been signed out. Sign in again, then upload the recording.");
        return;
      }

      setProgress(0);
      const uploaded = await uploadWithProgress({
        path: prepared.data.path,
        file,
        contentType,
        accessToken: session.access_token,
        onProgress: setProgress,
      });
      if (!uploaded.ok) {
        setError(uploaded.error);
        return;
      }

      setProgress(1);
      const result = await recordingUploaded(meeting.id, prepared.data.path);
      if (!result.ok) {
        setError(result.error);
        return;
      }

      setMessage(result.message);
      setFile(null);
      setReplacing(false);
      if (inputRef.current) inputRef.current.value = "";
      router.refresh();
    } catch {
      setError("Something went wrong. Check your internet connection and try again.");
    } finally {
      setBusy(false);
      setProgress(null);
    }
  }

  async function onRetry() {
    setBusy(true);
    setMessage(null);
    setError(null);
    try {
      const result = await retryTranscription(meeting.id);
      if (result.ok) setMessage(result.message);
      else setError(result.error);
      router.refresh();
    } catch {
      setError("Something went wrong. Check your internet connection and try again.");
    } finally {
      setBusy(false);
    }
  }

  const canPick = !busy && (status === null || status === "failed") && meeting.blocker === null;
  const showPicker = canPick && (status === null || replacing || !meeting.hasRecording);

  return (
    <div className="space-y-3 rounded-xl border border-line bg-white p-4 text-sm">
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="text-sm font-semibold">{title}</h2>
        {status ? <StatusBadge status={status} /> : null}
      </div>

      <StatusText
        meeting={meeting}
        showReviewLink={showReviewLink}
      />

      {status === "failed" && meeting.hasRecording && !replacing ? (
        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            onClick={onRetry}
            disabled={busy || meeting.blocker !== null}
            className="rounded-lg bg-brand px-4 py-2 text-sm font-medium text-white disabled:opacity-40"
          >
            {busy ? "Starting…" : "Try again"}
          </button>
          <button
            type="button"
            onClick={() => setReplacing(true)}
            disabled={busy}
            className="rounded-lg border border-line px-4 py-2 text-sm font-medium disabled:opacity-40"
          >
            Upload a different file
          </button>
        </div>
      ) : null}

      {status === null && meeting.blocker ? (
        <p className="text-muted">{meeting.blocker}</p>
      ) : null}

      {showPicker || (busy && progress !== null) ? (
        <div className="space-y-2">
          <label className="block">
            <span className="mb-1 block text-xs font-medium text-muted">
              Choose the recording
            </span>
            <input
              ref={inputRef}
              type="file"
              accept={AUDIO_ACCEPT_ATTRIBUTE}
              onChange={onPick}
              disabled={busy}
              className="block w-full text-sm file:mr-3 file:rounded-lg file:border file:border-line file:bg-white file:px-3 file:py-2 file:text-sm"
            />
          </label>
          <p className="text-xs text-muted">
            Audio files up to <strong>{MAX_RECORDING_LABEL}</strong>: {describeAllowedFormats()}.
            From Zoom, use the audio-only file that ends in .m4a, not the video.
          </p>

          {file && !busy ? (
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={onUpload}
                className="rounded-lg bg-brand px-4 py-2 text-sm font-medium text-white"
              >
                Upload recording
              </button>
              <span className="text-xs text-muted">
                {file.name} · {formatMegabytes(file.size)}
              </span>
              {replacing ? (
                <button
                  type="button"
                  onClick={() => {
                    setReplacing(false);
                    setFile(null);
                  }}
                  className="text-xs text-muted underline"
                >
                  Cancel
                </button>
              ) : null}
            </div>
          ) : null}

          {progress !== null ? (
            <div className="space-y-1" aria-live="polite">
              <progress
                value={Math.round(progress * 100)}
                max={100}
                className="h-2 w-full overflow-hidden rounded-full accent-brand"
              />
              <p className="text-xs text-muted">
                {progress < 1
                  ? `Uploading… ${Math.round(progress * 100)}%. Please keep this page open.`
                  : "Uploaded. Starting transcription…"}
              </p>
            </div>
          ) : null}
        </div>
      ) : null}

      {message ? (
        <p className="rounded-lg border border-emerald-300 bg-emerald-50 px-3 py-2 text-emerald-900" role="status">
          {message}
        </p>
      ) : null}
      {error ? (
        <p className="rounded-lg border border-red-300 bg-red-50 px-3 py-2 text-red-800" role="alert">
          {error}
        </p>
      ) : null}
    </div>
  );
}

function StatusBadge({ status }: { status: RecordingStatus }) {
  const tone: Record<RecordingStatus, string> = {
    uploaded: "bg-sky-100 text-sky-900",
    transcribing: "bg-amber-100 text-amber-900",
    ready: "bg-emerald-100 text-emerald-900",
    failed: "bg-red-100 text-red-800",
  };
  return (
    <span className={`rounded px-2 py-0.5 text-xs font-medium ${tone[status]}`}>
      {RECORDING_STATUS_LABEL[status]}
    </span>
  );
}

function StatusText({
  meeting,
  showReviewLink,
}: {
  meeting: RecordingUploadMeeting;
  showReviewLink: boolean;
}) {
  switch (meeting.recordingStatus) {
    case null:
      return (
        <p className="text-muted">
          Upload the recording of this meeting, and the words tapped in the console
          will be cut out and transcribed automatically.
        </p>
      );
    case "uploaded":
      return (
        <p className="text-muted">
          The recording is uploaded and waiting for transcription to start. This
          page updates on its own.
        </p>
      );
    case "transcribing":
      return (
        <p className="text-muted">
          Transcribing now. This usually takes a few minutes. Everyone who
          reviews words will get an email when they&apos;re ready.
        </p>
      );
    case "ready": {
      const n = meeting.pendingWordCount;
      return (
        <p className="text-muted">
          {n === null
            ? "Done. The words from this meeting are in the review queue."
            : n > 0
              ? `Done. ${n} word${n === 1 ? " is" : "s are"} waiting in the review queue.`
              : "Done. Every word from this meeting has been reviewed."}{" "}
          {meeting.hasRecording ? null : " The recording has been deleted."}
          {showReviewLink && n !== 0 ? (
            <>
              {" "}
              <Link href="/review" className="font-medium text-brand underline underline-offset-2">
                Open the review queue
              </Link>
            </>
          ) : null}
        </p>
      );
    }
    case "failed":
      return (
        <div className="rounded-lg border border-red-300 bg-red-50 px-3 py-2 text-red-800">
          <p className="font-medium">Transcription didn&apos;t finish.</p>
          <p className="mt-1">
            {meeting.recordingError ?? "Something went wrong. Please try again."}
          </p>
          {meeting.blocker && meeting.blocker !== meeting.recordingError ? (
            <p className="mt-1">{meeting.blocker}</p>
          ) : null}
        </div>
      );
  }
}
