/**
 * "N words from <date> are ready for review", sent to every editor and admin
 * when the GitHub workflow finishes a meeting.
 *
 * No `import "server-only"`: the transcribe script imports this, and that
 * marker throws outside Next. It reads RESEND_API_KEY, so it is server-side
 * by use regardless — nothing in the browser bundle imports it.
 *
 * The email says how many words and which meeting, and links to the review
 * queue. It never quotes a transcript or names anyone: email is easy to
 * forward, and the words themselves are only for signed-in reviewers.
 */
import { Resend } from "resend";

import { CHURCH_NAME, formatDateForPeople } from "./church";

export type ReviewReadyEmail = { subject: string; text: string; html: string };

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

export function composeReviewReadyEmail(options: {
  wordCount: number;
  guestWordCount: number;
  /** YYYY-MM-DD. */
  meetingDate: string;
  reviewUrl: string;
}): ReviewReadyEmail {
  const { wordCount, guestWordCount, reviewUrl } = options;
  const date = formatDateForPeople(options.meetingDate) ?? options.meetingDate;

  const words = `${wordCount} word${wordCount === 1 ? "" : "s"}`;
  const subject =
    wordCount > 0
      ? `${words} from ${date} ${wordCount === 1 ? "is" : "are"} ready for review`
      : `The recording from ${date} is ready for review`;

  const lead =
    wordCount > 0
      ? `${words} from the meeting on ${date} ${wordCount === 1 ? "has" : "have"} been transcribed and ${wordCount === 1 ? "is" : "are"} waiting in the review queue.`
      : `The recording from the meeting on ${date} has been transcribed.`;

  const guests =
    guestWordCount > 0
      ? `${guestWordCount} guest word${guestWordCount === 1 ? " is" : "s are"} also waiting. Add the guest's email address if it's missing, then approve to send it.`
      : null;

  const reminder = "Nothing is shown to members until a pastor or editor approves it.";

  const text = [
    "Hello,",
    "",
    lead,
    ...(guests ? ["", guests] : []),
    "",
    reminder,
    "",
    "Open the review queue:",
    reviewUrl,
    "",
    `— ${CHURCH_NAME}`,
  ].join("\n");

  const html = `<!doctype html>
<html><body style="font-family: -apple-system, Segoe UI, Roboto, sans-serif; font-size: 16px; line-height: 1.5; color: #1c1917;">
<p>Hello,</p>
<p>${escapeHtml(lead)}</p>
${guests ? `<p>${escapeHtml(guests)}</p>` : ""}
<p>${escapeHtml(reminder)}</p>
<p><a href="${escapeHtml(reviewUrl)}" style="display: inline-block; padding: 10px 18px; background: #7c5e3b; color: #ffffff; border-radius: 8px; text-decoration: none; font-weight: 600;">Open the review queue</a></p>
<p style="color: #78716c; font-size: 14px;">— ${escapeHtml(CHURCH_NAME)}</p>
</body></html>`;

  return { subject, text, html };
}

export type ReviewReadyResult = {
  /** False when RESEND_API_KEY or RESEND_FROM is missing; nothing was sent. */
  configured: boolean;
  sent: number;
  failed: number;
};

/**
 * One email per reviewer, so nobody sees anyone else's address. Returns
 * counts only, because the caller logs them and its logs are kept by GitHub.
 */
export async function sendReviewReadyEmails(
  to: string[],
  email: ReviewReadyEmail,
): Promise<ReviewReadyResult> {
  const apiKey = process.env.RESEND_API_KEY;
  const from = process.env.RESEND_FROM;
  if (!apiKey || !from) return { configured: false, sent: 0, failed: 0 };

  const resend = new Resend(apiKey);
  const result: ReviewReadyResult = { configured: true, sent: 0, failed: 0 };

  for (const address of to) {
    try {
      const { error } = await resend.emails.send({
        from,
        to: address,
        subject: email.subject,
        text: email.text,
        html: email.html,
      });
      if (error) result.failed += 1;
      else result.sent += 1;
    } catch {
      result.failed += 1;
    }
  }

  return result;
}
