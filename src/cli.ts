#!/usr/bin/env node
// Standalone CLI entry — reuses the exact same fetch/forecast logic as the MCP
// tools (get_usage), but writes a single JSON report to stdout instead of an
// MCP tool response. Built for non-MCP callers (T-304: project-manager-agent's
// pipeline-liveness quota guard shells out to this instead of duplicating the
// OAuth-fetch logic by hand). No server, no stdio transport — one-shot exit.
//
// Usage: node dist/cli.js
// stdout (exit 0): UsageReport JSON (see forecast.ts). When a window is
//   `idle` (it exists but no period has started) its `resetsAt` and
//   `remainingHours` are null, and `velocityRecommendation` /
//   `projectedEndUtilization` are null too once some of it is used (0 when
//   exhausted, 120 when untouched); check `idle` before doing arithmetic. Windows the plan lacks (e.g. no "5h" on verified Ultra)
//   are simply absent; malformed ones are listed in `unreadableWindows`.
//   Model-scoped weekly limits (e.g. Fable) are in `modelLimits`; a report can
//   hold only those, with `windows` empty, and still be valid.
// stdout (exit 1): {"error": "<message>"} JSON — caller should treat as
//   "unknown" rather than "quota exhausted" (e.g. not logged in, rate-limited,
//   or a response with no usable window and no model-scoped limit).
import { ClaudeUsageClient, UsageUnavailableError } from "./client.js";
import { buildReport, isUnusableReport, unusableMessage } from "./forecast.js";
import { maybeNotifyThreshold } from "./webhook.js";

// Exit only once stdout has flushed: on a pipe (the documented use) a write
// followed straight by process.exit() can be cut short, and the caller then
// fails to parse truncated JSON instead of reading the report or the error.
function emit(payload: unknown, code: number): void {
  // A reader that closes the pipe early (EPIPE) must not turn into an
  // unhandled 'error' with some other exit code: keep the 0/1 contract.
  process.stdout.on("error", () => process.exit(code));
  process.stdout.write(JSON.stringify(payload) + "\n", () => process.exit(code));
}

async function main() {
  const client = new ClaudeUsageClient();
  try {
    const usage = await client.fetchUsage();
    const report = buildReport(usage);
    // Nothing usable is "unknown", not "no quota pressure": exit 1 like any
    // other failure so the caller does not read an empty report as headroom.
    if (isUnusableReport(report)) {
      return emit({ error: unusableMessage(report), unreadableWindows: report.unreadableWindows ?? [] }, 1);
    }
    await maybeNotifyThreshold(report);
    emit(report, 0);
  } catch (e) {
    const msg = e instanceof UsageUnavailableError ? e.message : `Unexpected error: ${(e as Error).message}`;
    emit({ error: msg }, 1);
  }
}

main();
