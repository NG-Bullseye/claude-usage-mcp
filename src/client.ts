import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { request as httpRequest, type AttemptHook, type HttpResponse } from "./http.js";
import {
  CacheState,
  DEFAULT_BLOCK_S,
  MAX_STALE_S,
  TTL_S,
  UsageCache,
} from "./usage-cache.js";
import {
  ClaudeApiUsageResponse,
  ClaudeCredentials,
} from "./types.js";

const USAGE_URL = "https://api.anthropic.com/api/oauth/usage";
const OAUTH_BETA = "oauth-2025-04-20";
const TOKEN_EXPIRED_MESSAGE =
  "Claude Code OAuth token expired, waiting for Claude Code to refresh it. Usage not readable right now.";

const log = (line: string) => console.error(`[client] ${line}`);

const LOCK_WAIT_POLLS = 60; // x LOCK_WAIT_MS = 15 s
const LOCK_WAIT_MS = 250;

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

export class UsageUnavailableError extends Error {}

type HttpRequest = (
  url: string,
  opts: Parameters<typeof httpRequest>[1],
  state: { preferCurl: boolean },
  onAttempt?: AttemptHook,
) => Promise<HttpResponse>;

export interface ClientDeps {
  request?: HttpRequest;
  cache?: UsageCache;
  now?: () => number;
}

export class ClaudeUsageClient {
  private readonly credentialsPath: string;
  private credentials: ClaudeCredentials | null = null;
  private readonly request: HttpRequest;
  private readonly cache: UsageCache;
  private readonly now: () => number;

  constructor(deps: ClientDeps = {}) {
    this.credentialsPath = path.join(os.homedir(), ".claude", ".credentials.json");
    this.request = deps.request ?? httpRequest;
    this.now = deps.now ?? Date.now;
    this.cache = deps.cache ?? new UsageCache(undefined, this.now);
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

  private callUsageApi(accessToken: string, httpState: { preferCurl: boolean }) {
    return this.request(
      USAGE_URL,
      {
        method: "GET",
        headers: {
          Authorization: `Bearer ${accessToken}`,
          "anthropic-beta": OAUTH_BETA,
          "Content-Type": "application/json",
        },
      },
      httpState,
      (status, transport) => this.cache.logAttempt(status, transport),
    );
  }

  private hasGoodValue(s: CacheState | null): s is CacheState {
    return s !== null && s.body !== "" && this.now() - s.fetchedAt < MAX_STALE_S * 1000;
  }

  private isFresh(s: CacheState | null): s is CacheState {
    return s !== null && s.body !== "" && this.now() - s.fetchedAt < TTL_S * 1000;
  }

  private isBlocked(s: CacheState | null): s is CacheState {
    return s !== null && this.now() < s.blockedUntil;
  }

  // Last good value (still < MAX_STALE) or UsageUnavailableError.
  private serveStaleOrThrow(s: CacheState | null, reason: string, message: string): ClaudeApiUsageResponse {
    if (this.hasGoodValue(s)) {
      log(`serving cached value (age ${Math.round((this.now() - s.fetchedAt) / 1000)}s, reason ${reason})`);
      return JSON.parse(s.body) as ClaudeApiUsageResponse;
    }
    throw new UsageUnavailableError(message);
  }

  private blockedMessage(s: CacheState): string {
    return `Usage endpoint blocked until ${new Date(s.blockedUntil).toISOString()}, no cached value to serve.`;
  }

  /**
   * Fetch the raw usage windows through the cross-process cache: at most one
   * upstream call per TTL window, 429 retry-after respected, last good value
   * served while blocked. Throws UsageUnavailableError with a human-readable
   * reason (not signed in, rate-limited, endpoint changed, ...).
   */
  async fetchUsage(): Promise<ClaudeApiUsageResponse> {
    let state = this.cache.read();
    if (this.isFresh(state)) return JSON.parse(state.body) as ClaudeApiUsageResponse;
    if (this.isBlocked(state)) return this.serveStaleOrThrow(state, "blocked", this.blockedMessage(state));

    let release = this.cache.tryLock();
    for (let polls = 0; !release; polls++) {
      if (this.hasGoodValue(state)) return this.serveStaleOrThrow(state, "locked", "");
      if (polls >= LOCK_WAIT_POLLS) {
        throw new UsageUnavailableError("Another process is fetching usage and no cached value exists yet.");
      }
      await pause(LOCK_WAIT_MS);
      state = this.cache.read();
      if (this.isFresh(state)) return JSON.parse(state.body) as ClaudeApiUsageResponse;
      if (this.isBlocked(state)) return this.serveStaleOrThrow(state, "blocked", this.blockedMessage(state));
      release = this.cache.tryLock();
    }
    try {
      state = this.cache.read(); // double-check under the lock
      if (this.isFresh(state)) return JSON.parse(state.body) as ClaudeApiUsageResponse;
      if (this.isBlocked(state)) return this.serveStaleOrThrow(state, "blocked", this.blockedMessage(state));
      return await this.fetchUpstream(state);
    } finally {
      release();
    }
  }

  private async fetchUpstream(prev: CacheState | null): Promise<ClaudeApiUsageResponse> {
    const httpState = { preferCurl: prev?.preferCurl ?? false };
    const keep = { fetchedAt: prev?.fetchedAt ?? 0, body: prev?.body ?? "" };
    // Record a failed attempt: block the endpoint for blockS, serve the last good value if any.
    const fail = (blockS: number, reason: string, message: string): ClaudeApiUsageResponse => {
      const blockedUntil = this.now() + blockS * 1000;
      const next = { ...keep, blockedUntil, preferCurl: httpState.preferCurl };
      this.cache.write(next);
      return this.serveStaleOrThrow(next, reason, message.replace("<ISO>", new Date(blockedUntil).toISOString()));
    };

    const creds = await this.getValidCredentials();
    if (!creds) {
      throw new UsageUnavailableError(
        "No Claude Code OAuth session found. Sign in with `claude` (Claude Code) first.",
      );
    }

    let res = await this.callUsageApi(creds.claudeAiOauth.accessToken, httpState);

    if (res.status === 401) {
      // Claude Code may have rotated the token meanwhile: re-read once, never refresh.
      const fresh = this.loadCredentials();
      if (!fresh || fresh.claudeAiOauth.accessToken === creds.claudeAiOauth.accessToken) {
        log(TOKEN_EXPIRED_MESSAGE);
        return fail(TTL_S, "401", TOKEN_EXPIRED_MESSAGE);
      }
      res = await this.callUsageApi(fresh.claudeAiOauth.accessToken, httpState);
    }

    if (res.status === 429) {
      const wait = Math.max(res.retryAfter ?? DEFAULT_BLOCK_S, TTL_S);
      return fail(wait, "429", "Rate-limited by the usage endpoint (429), retry nach <ISO>");
    }
    if (res.status !== 200) {
      log(`upstream ${res.status} via ${res.transport}`);
      return fail(
        TTL_S,
        String(res.status),
        `Usage endpoint returned ${res.status}. It is undocumented and may have changed.`,
      );
    }
    let parsed: ClaudeApiUsageResponse;
    try {
      parsed = JSON.parse(res.body) as ClaudeApiUsageResponse;
    } catch {
      // Never let a non-JSON 200 (interstitial, proxy page) overwrite the last good value.
      return fail(TTL_S, "bad-body", "Usage endpoint returned a non-JSON body. It is undocumented and may have changed.");
    }
    this.cache.write({ fetchedAt: this.now(), body: res.body, blockedUntil: 0, preferCurl: httpState.preferCurl });
    return parsed;
  }
}
