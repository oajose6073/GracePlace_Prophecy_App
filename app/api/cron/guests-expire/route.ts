import { timingSafeEqual } from "node:crypto";

import { NextResponse, type NextRequest } from "next/server";

import { expireGuestWords } from "@/lib/guest-expiry";
import { sweepRecordings } from "@/lib/recording-lifecycle";
import { createAdminClient } from "@/lib/supabase/admin";

/**
 * Daily cleanup, called by the Vercel cron in vercel.json:
 *
 *   - guest-word expiry (lib/guest-expiry.ts)
 *   - meeting recordings (lib/recording-lifecycle.ts): delete any recording
 *     uploaded more than 7 days ago, delete stray files in the recordings
 *     bucket, and mark runs that stalled as failed so "Try again" appears
 *
 * The path still says "guests-expire" because Vercel's cron is pointed at it;
 * renaming it means changing vercel.json in the same deploy.
 *
 * Secured by CRON_SECRET. When that variable is set on the project, Vercel
 * sends it on every cron invocation as `Authorization: Bearer <secret>`, so
 * this checks that header rather than inventing a custom one.
 *
 * There is no user session here — a cron has none — so it runs with the
 * service-role client. That is why the secret matters: without it this route
 * would let anyone on the internet delete guest words on demand.
 *
 * The response carries counts only. No address, label, transcript or name
 * ever reaches the response body or Vercel's logs.
 */
export const dynamic = "force-dynamic";

function authorised(request: NextRequest, secret: string): boolean {
  const header = request.headers.get("authorization") ?? "";
  const expected = `Bearer ${secret}`;

  // Constant-time, so the secret cannot be recovered a byte at a time from
  // how long a wrong guess takes to reject.
  const a = Buffer.from(header);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

export async function GET(request: NextRequest) {
  const secret = process.env.CRON_SECRET;

  // Fail closed: an unset secret must not mean "no check".
  if (!secret || secret.length < 16) {
    return NextResponse.json(
      { ok: false, error: "CRON_SECRET is not configured on this deployment." },
      { status: 500 },
    );
  }

  if (!authorised(request, secret)) {
    return NextResponse.json({ ok: false, error: "Unauthorised." }, { status: 401 });
  }

  const db = createAdminClient();

  // Run separately, so one failing never stops the other.
  const [guests, recordings] = await Promise.allSettled([
    expireGuestWords(db),
    sweepRecordings(db),
  ]);

  const body = {
    ok: guests.status === "fulfilled" && recordings.status === "fulfilled",
    guests:
      guests.status === "fulfilled"
        ? {
            expired: guests.value.expired.length,
            clipsDeleted: guests.value.clipsDeleted,
            markersCleared: guests.value.markersCleared,
            rowsDeleted: guests.value.rowsDeleted,
          }
        : {
            error: guests.reason instanceof Error ? guests.reason.message : "Expiry failed.",
          },
    recordings:
      recordings.status === "fulfilled"
        ? recordings.value
        : {
            error:
              recordings.reason instanceof Error
                ? recordings.reason.message
                : "Recording cleanup failed.",
          },
  };

  return NextResponse.json(body, { status: body.ok ? 200 : 500 });
}
