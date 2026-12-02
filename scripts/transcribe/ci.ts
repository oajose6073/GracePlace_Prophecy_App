/**
 * The transcription workflow's entry point (.github/workflows/transcribe.yml).
 *
 *   npm run transcribe:ci -- --meeting <id>
 *   npm run transcribe:ci -- --meeting <id> --mark-failed
 *
 * The npm script passes --ci, which ../lib only accepts inside GitHub Actions:
 * keys come from GitHub Secrets and the typed production confirmation is
 * skipped. Every other safeguard is in uploaded.ts and cannot be turned off.
 *
 * --mark-failed is the workflow's last step, run only when the main step did
 * not finish (cancelled, timed out, crashed).
 *
 * The meeting id arrives through an environment variable in the workflow and
 * is passed here as an argument; it is checked to be a UUID before use.
 */
import { CI_MODE } from "../lib";
import { markStoppedRun, runUploadedRecording } from "./uploaded";

function parseArgs(argv: string[]) {
  let meeting = "";
  let markFailed = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--meeting") meeting = argv[++i] ?? "";
    else if (arg === "--mark-failed") markFailed = true;
    else if (arg === "--ci") continue; // handled in ../lib before anything loads
    else {
      console.error(`Unknown argument. Usage: npm run transcribe:ci -- --meeting <id> [--mark-failed]`);
      process.exit(1);
    }
  }

  return { meeting, markFailed };
}

async function main() {
  if (!CI_MODE) {
    console.error("This entry point is for the GitHub workflow only. Use npm run transcribe on a computer.");
    process.exit(1);
  }

  const args = parseArgs(process.argv.slice(2));
  process.exitCode = args.markFailed
    ? await markStoppedRun(args.meeting)
    : await runUploadedRecording(args.meeting);
}

// Both functions above catch everything themselves. This is the last line,
// and it still prints no message: GitHub keeps these logs.
main().catch((err) => {
  console.error(`Stopped: ${err instanceof Error ? err.name : "unknown error"}.`);
  process.exit(1);
});
