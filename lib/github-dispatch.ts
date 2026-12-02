import "server-only";

import { isProductionUrl } from "@/lib/environments";

/**
 * Starts the transcription workflow (.github/workflows/transcribe.yml) for one
 * meeting, through GitHub's repository_dispatch.
 *
 * GITHUB_DISPATCH_TOKEN is a fine-grained token scoped to this repository
 * only, with "Contents: read and write" (what repository_dispatch requires).
 * It has no NEXT_PUBLIC_ prefix and this module is server-only, so it never
 * reaches a browser.
 *
 * Production only: the workflow runs against the production project with the
 * production secrets, so a dispatch from dev would look for a meeting that
 * does not exist there. On dev, the meeting stays "uploaded" and the developer
 * runs `npm run transcribe -- --meeting <id> --from-storage` instead.
 */

export const DISPATCH_EVENT = "transcribe-meeting";

/** Override with GITHUB_DISPATCH_REPO ("owner/name") if the repo moves. */
const DEFAULT_REPO = "oajose6073/GracePlace_Prophecy_App";

export type DispatchResult =
  | { ok: true }
  | { ok: false; reason: "not_configured" }
  | { ok: false; reason: "failed"; status: number | null };

export async function dispatchTranscription(meetingId: string): Promise<DispatchResult> {
  const token = process.env.GITHUB_DISPATCH_TOKEN;
  if (!token || !isProductionUrl(process.env.NEXT_PUBLIC_SUPABASE_URL)) {
    return { ok: false, reason: "not_configured" };
  }

  const repo = process.env.GITHUB_DISPATCH_REPO?.trim() || DEFAULT_REPO;
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) {
    console.error("GITHUB_DISPATCH_REPO is not in owner/name form.");
    return { ok: false, reason: "failed", status: null };
  }

  try {
    const response = await fetch(`https://api.github.com/repos/${repo}/dispatches`, {
      method: "POST",
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: `Bearer ${token}`,
        "X-GitHub-Api-Version": "2022-11-28",
        "Content-Type": "application/json",
        "User-Agent": "graceplace-app",
      },
      body: JSON.stringify({
        event_type: DISPATCH_EVENT,
        client_payload: { meeting_id: meetingId },
      }),
      signal: AbortSignal.timeout(10_000),
      cache: "no-store",
    });

    // 204 No Content is GitHub's success answer.
    if (response.status === 204) return { ok: true };

    // Status only: the body can echo request details, and Vercel keeps logs.
    console.error(`GitHub dispatch refused with HTTP ${response.status}.`);
    return { ok: false, reason: "failed", status: response.status };
  } catch (err) {
    console.error(
      `GitHub dispatch could not be sent: ${err instanceof Error ? err.name : "unknown error"}.`,
    );
    return { ok: false, reason: "failed", status: null };
  }
}
