import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { request } from "./http.js";
import {
  ClaudeApiUsageResponse,
  ClaudeCredentials,
} from "./types.js";

const USAGE_URL = "https://api.anthropic.com/api/oauth/usage";
const OAUTH_BETA = "oauth-2025-04-20";
const TOKEN_EXPIRED_MESSAGE =
  "Claude Code OAuth token expired, waiting for Claude Code to refresh it. Usage not readable right now.";

const log = (line: string) => console.error(`[client] ${line}`);

export class UsageUnavailableError extends Error {}

export class ClaudeUsageClient {
  private readonly credentialsPath: string;
  private credentials: ClaudeCredentials | null = null;
  private readonly httpState = { preferCurl: false };

  constructor() {
    this.credentialsPath = path.join(os.homedir(), ".claude", ".credentials.json");
  }

  // ---- credential loading -------------------------------------------------

  private loadCredentials(): ClaudeCredentials | null {
    try {
      if (!fs.existsSync(this.credentialsPath)) {
        return this.loadFromKeychain();
      }
      const parsed = JSON.parse(
        fs.readFileSync(this.credentialsPath, "utf-8"),
      ) as ClaudeCredentials;
      if (!parsed?.claudeAiOauth?.accessToken) {
        log("credentials file present but has no claudeAiOauth.accessToken");
        return null;
      }
      this.credentials = parsed;
      return parsed;
    } catch (e) {
      log(`credentials read failed: ${(e as Error).message}`);
      return null;
    }
  }

  private loadFromKeychain(): ClaudeCredentials | null {
    if (process.platform !== "darwin") return null;
    try {
      const content = execFileSync(
        "/usr/bin/security",
        ["find-generic-password", "-s", "Claude Code-credentials", "-w"],
        { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
      ).trim();
      const parsed = JSON.parse(content) as ClaudeCredentials;
      if (!parsed?.claudeAiOauth?.accessToken) return null;
      this.credentials = parsed;
      log("credentials loaded from macOS Keychain");
      return parsed;
    } catch (e) {
      log(`keychain read failed: ${(e as Error).message}`);
      return null;
    }
  }

  private isExpired(creds: ClaudeCredentials): boolean {
    return Date.now() >= creds.claudeAiOauth.expiresAt - 60_000;
  }

  // Re-read on every call so switching Claude accounts is honoured without a
  // restart. This reader never refreshes or writes the shared OAuth token:
  // Claude Code owns ~/.claude/.credentials.json, and the token endpoint
  // rotates the refresh token on every use, so a second refresher burns the
  // chain for every other Claude process (claude-usage-mcp#6).
  private async getValidCredentials(): Promise<ClaudeCredentials | null> {
    const creds = this.loadCredentials() ?? this.credentials;
    if (!creds) return null;
    if (this.isExpired(creds)) {
      const fresh = this.loadCredentials();
      if (fresh && !this.isExpired(fresh)) return fresh;
      log(TOKEN_EXPIRED_MESSAGE);
      throw new UsageUnavailableError(TOKEN_EXPIRED_MESSAGE);
    }
    return creds;
  }

  // ---- usage --------------------------------------------------------------

  private callUsageApi(accessToken: string) {
    return request(
      USAGE_URL,
      {
        method: "GET",
        headers: {
          Authorization: `Bearer ${accessToken}`,
          "anthropic-beta": OAUTH_BETA,
          "Content-Type": "application/json",
        },
      },
      this.httpState,
    );
  }

  /**
   * Fetch the raw usage windows. Throws UsageUnavailableError with a
   * human-readable reason (not signed in, rate-limited, endpoint changed, ...).
   */
  async fetchUsage(): Promise<ClaudeApiUsageResponse> {
    const creds = await this.getValidCredentials();
    if (!creds) {
      throw new UsageUnavailableError(
        "No Claude Code OAuth session found. Sign in with `claude` (Claude Code) first.",
      );
    }

    let res = await this.callUsageApi(creds.claudeAiOauth.accessToken);

    if (res.status === 401) {
      // Claude Code may have rotated the token meanwhile: re-read once, never refresh.
      const fresh = this.loadCredentials();
      if (!fresh || fresh.claudeAiOauth.accessToken === creds.claudeAiOauth.accessToken) {
        log(TOKEN_EXPIRED_MESSAGE);
        throw new UsageUnavailableError(TOKEN_EXPIRED_MESSAGE);
      }
      res = await this.callUsageApi(fresh.claudeAiOauth.accessToken);
    }

    if (res.status === 429) {
      throw new UsageUnavailableError("Rate-limited by the usage endpoint (429). Try again shortly.");
    }
    if (res.status !== 200) {
      throw new UsageUnavailableError(
        `Usage endpoint returned ${res.status}. It is undocumented and may have changed.`,
      );
    }
    return JSON.parse(res.body) as ClaudeApiUsageResponse;
  }


}
