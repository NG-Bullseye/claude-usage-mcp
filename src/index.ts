#!/usr/bin/env node
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

import { ClaudeUsageClient, UsageUnavailableError } from "./client.js";
import { buildReport, describeUnavailableWindow, isUnusableReport, unusableMessage } from "./forecast.js";
import { WindowAlias } from "./types.js";
import { maybeNotifyThreshold } from "./webhook.js";

const client = new ClaudeUsageClient();

function errorContent(e: unknown) {
  const msg = e instanceof UsageUnavailableError ? e.message : `Unexpected error: ${(e as Error).message}`;
  return { content: [{ type: "text" as const, text: msg }], isError: true };
}

const server = new McpServer({ name: "claude-usage-mcp", version: "0.2.0" });

server.registerTool(
  "get_usage",
  {
    title: "Get Claude usage + forecast",
    description:
      "Current Claude subscription usage for every window the plan has (5-hour, weekly, " +
      "weekly-Opus — which ones exist depends on the subscription, e.g. verified Ultra " +
      "accounts have no 5-hour window): " +
      "utilization %, reset time, a forecast of where you'll land at reset, when you'd hit " +
      "the limit at the current pace, and a velocity recommendation (0-120%; 100 = full " +
      "speed lands exactly at the limit, <100 = throttle, >100 = headroom to spare). " +
      "A window with idle: true exists but has no running period: its resetsAt and " +
      "remainingHours are null, and so are its velocity and forecast once some of it is used. " +
      "Malformed windows are listed under unreadableWindows; model-scoped weekly limits " +
      "(e.g. Fable) under modelLimits. " +
      "Reuses Claude Code's OAuth session; no API key needed.",
    inputSchema: {},
  },
  async () => {
    try {
      const usage = await client.fetchUsage();
      const report = buildReport(usage);
      // No window and no scoped limit is not a plan, it is a broken response:
      // report it as an error rather than as an empty, healthy-looking quota,
      // and before the webhook acts on data we are about to call broken.
      if (isUnusableReport(report)) {
        return {
          content: [
            { type: "text" as const, text: unusableMessage(report) },
            { type: "text" as const, text: JSON.stringify(report, null, 2) },
          ],
          isError: true,
        };
      }
      await maybeNotifyThreshold(report);
      const lines: string[] = [];
      for (const [name, f] of Object.entries(report.windows)) {
        if (!f) continue;
        if (f.idle) {
          lines.push(`${name}: ${f.utilization}% used, ${f.recommendation}`);
          continue;
        }
        lines.push(
          `${name}: ${f.utilization}% used, resets ${f.resetsAt} ` +
            `(in ${f.remainingHours}h) — forecast at reset ${f.projectedEndUtilization}%, ` +
            `velocity ${f.velocityRecommendation == null ? "n/a" : `${f.velocityRecommendation}%`} (${f.recommendation})` +
            (f.exhaustAt ? `, would hit 100% at ${f.exhaustAt}` : ""),
        );
      }
      for (const w of report.unreadableWindows ?? []) {
        lines.push(`${w.window}: unreadable — ${w.error}`);
      }
      for (const m of report.modelLimits ?? []) {
        lines.push(`${m.model} (model-scoped ${m.kind ?? "limit"}): ${m.utilization}% used, resets ${m.resetsAt ?? "unknown"}`);
      }
      return {
        content: [
          { type: "text" as const, text: lines.join("\n") },
          { type: "text" as const, text: JSON.stringify(report, null, 2) },
        ],
      };
    } catch (e) {
      return errorContent(e);
    }
  },
);

server.registerTool(
  "get_velocity",
  {
    title: "Get velocity recommendation",
    description:
      "Velocity recommendation (0-120%) for one window. 100% = keep going at full speed and " +
      "you'll land exactly at the limit at reset; <100% = the fraction of your current pace " +
      "you should slow to; >100% (capped at 120) = you have so much headroom you can't burn " +
      "through the quota. window: '5h' (rolling 5-hour), 'weekly' (7-day), or 'weekly_opus'. " +
      "Not every plan has every window (verified Ultra accounts have no '5h'); asking for " +
      "one the plan lacks returns, without isError, a payload with status: 'unavailable' " +
      "and the windows that do exist. An idle window returns a null velocity once some of " +
      "it is used (no running pace to compare against).",
    inputSchema: {
      window: z
        .enum(["5h", "weekly", "weekly_opus"])
        .describe("Which limit window to evaluate."),
    },
  },
  async ({ window }: { window: WindowAlias }) => {
    try {
      const usage = await client.fetchUsage();
      // Same report as get_usage and the CLI, so all three agree on what is
      // readable, missing or malformed.
      const report = buildReport(usage);
      const f = report.windows[window];
      if (!f) {
        // A window the plan lacks (verified Ultra accounts have no 5-hour
        // limit) is not a failure: flagging it as one invites the caller to
        // retry something that can never succeed. A malformed or missing
        // field, or a response with nothing readable, stays an error.
        const u = describeUnavailableWindow(report, window);
        return {
          content: [
            { type: "text" as const, text: u.text },
            { type: "text" as const, text: JSON.stringify(u.detail, null, 2) },
          ],
          ...(u.isError ? { isError: true } : {}),
        };
      }
      return {
        content: [
          {
            type: "text" as const,
            text:
              `${window} velocity: ${f.velocityRecommendation == null ? "n/a" : `${f.velocityRecommendation}%`} — ${f.recommendation}. ` +
              (f.idle
                ? `(${f.utilization}% used, no reset scheduled yet)`
                : `(${f.utilization}% used, forecast ${f.projectedEndUtilization}% at reset in ${f.remainingHours}h)`),
          },
          { type: "text" as const, text: JSON.stringify(f, null, 2) },
        ],
      };
    } catch (e) {
      return errorContent(e);
    }
  },
);

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error("[claude-usage-mcp] ready on stdio");
}

main().catch((e) => {
  console.error("[claude-usage-mcp] fatal:", e);
  process.exit(1);
});
