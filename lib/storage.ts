/**
 * The private buckets.
 *
 * Their own module with no imports, so anything can name a bucket without
 * pulling in what lives next to it. It used to sit in lib/word-audio.ts,
 * which imports ffmpeg — so the feed, the cron route and the browser upload
 * form all dragged ffmpeg-static along just to spell "word-audio".
 */
export const AUDIO_BUCKET = "word-audio";

/**
 * Full meeting recordings, waiting to be transcribed. Editors and admins only;
 * members have no policy on it at all. Deleted once the words are prepared,
 * or 7 days after upload. See 20261129000100_recording_upload.sql.
 */
export const RECORDINGS_BUCKET = "meeting-recordings";
