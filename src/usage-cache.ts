import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import type { Transport } from "./http.js";

// Cross-process cache in front of the one upstream call (`GET /api/oauth/usage`).
// Files (all under ~/.cache/claude-usage-mcp/):
//   usage-cache.json  {fetchedAt (ms), body (raw upstream body), blockedUntil (ms), preferCurl}
//   upstream.log      one line per HTTP attempt: `<ISO-8601 with offset> status=<n> transport=<fetch|curl> caller=<script>`
//   usage.lock        O_EXCL lock; older than LOCK_STALE_MS counts as stale

export const TTL_S = 330; // not 300: 300 s would allow 13 hits in a closed 1 h window, 330 s allows 11
export const MAX_STALE_S = 3600;
export const DEFAULT_BLOCK_S = 900;

const LOCK_STALE_MS = 30_000;
const LOG_PRUNE_BYTES = 100_000;
const DAY_MS = 24 * 3600_000;
const LOG_RETENTION_MS = 91 * DAY_MS;
const HOUR_MS = 3600_000;

export interface CacheState {
  fetchedAt: number;
  body: string;
  blockedUntil: number;
  preferCurl: boolean;
}

export interface CacheStats {
  lastHour: number;
  maxWindow1h: number;
  status429_24h: number;
}

function isoWithOffset(ms: number): string {
  const d = new Date(ms);
  const p = (n: number) => String(n).padStart(2, "0");
  const off = -d.getTimezoneOffset();
  const sign = off >= 0 ? "+" : "-";
  return (
    `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}` +
    `T${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}` +
    `${sign}${p(Math.floor(Math.abs(off) / 60))}:${p(Math.abs(off) % 60)}`
  );
}

const LINE_RE = /^(\S+) status=(\d+) transport=\S+ caller=/;

export class UsageCache {
  private readonly stateFile: string;
  private readonly lockFile: string;
  private readonly logFile: string;

  constructor(
    private readonly dir = path.join(os.homedir(), ".cache", "claude-usage-mcp"),
    private readonly now: () => number = Date.now,
  ) {
    this.stateFile = path.join(dir, "usage-cache.json");
    this.lockFile = path.join(dir, "usage.lock");
    this.logFile = path.join(dir, "upstream.log");
  }

  read(): CacheState | null {
    try {
      const s = JSON.parse(fs.readFileSync(this.stateFile, "utf8")) as Partial<CacheState>;
      if (typeof s.fetchedAt !== "number" || typeof s.body !== "string" || typeof s.blockedUntil !== "number") {
        return null;
      }
      return { fetchedAt: s.fetchedAt, body: s.body, blockedUntil: s.blockedUntil, preferCurl: s.preferCurl === true };
    } catch {
      return null;
    }
  }

  write(state: CacheState): void {
    fs.mkdirSync(this.dir, { recursive: true });
    const tmp = `${this.stateFile}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(state));
    fs.renameSync(tmp, this.stateFile);
  }

  /** Exclusive lock across processes; returns the release function, or null if another holder is alive. */
  tryLock(): (() => void) | null {
    fs.mkdirSync(this.dir, { recursive: true });
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const fd = fs.openSync(this.lockFile, "wx");
        fs.writeSync(fd, String(process.pid));
        fs.closeSync(fd);
        return () => {
          try {
            fs.unlinkSync(this.lockFile);
          } catch {
            /* already gone */
          }
        };
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
        try {
          // File mtime is wall-clock, so stale detection uses Date.now(), not the injected clock.
          if (Date.now() - fs.statSync(this.lockFile).mtimeMs <= LOCK_STALE_MS) return null;
          fs.unlinkSync(this.lockFile);
        } catch {
          /* vanished meanwhile: retry the open */
        }
      }
    }
    return null;
  }

  logAttempt(status: number, transport: Transport): void {
    try {
      fs.mkdirSync(this.dir, { recursive: true });
      const caller = path.basename(process.argv[1] ?? "unknown");
      fs.appendFileSync(this.logFile, `${isoWithOffset(this.now())} status=${status} transport=${transport} caller=${caller}\n`);
      if (fs.statSync(this.logFile).size > LOG_PRUNE_BYTES) this.pruneLog();
    } catch (e) {
      console.error(`[usage-cache] failed to log attempt: ${(e as Error).message}`);
    }
  }

  stats(): CacheStats {
    const now = this.now();
    const hits: { at: number; status: number }[] = [];
    for (const line of this.readLog()) {
      const m = LINE_RE.exec(line);
      if (!m) continue;
      const at = Date.parse(m[1]);
      if (Number.isFinite(at) && at >= now - DAY_MS) hits.push({ at, status: parseInt(m[2], 10) });
    }
    hits.sort((a, b) => a.at - b.at);
    let maxWindow1h = 0;
    for (let lo = 0, hi = 0; hi < hits.length; hi++) {
      while (hits[hi].at - hits[lo].at > HOUR_MS) lo++;
      maxWindow1h = Math.max(maxWindow1h, hi - lo + 1);
    }
    return {
      lastHour: hits.filter((h) => h.at >= now - HOUR_MS).length,
      maxWindow1h,
      status429_24h: hits.filter((h) => h.status === 429).length,
    };
  }

  private readLog(): string[] {
    try {
      return fs.readFileSync(this.logFile, "utf8").split("\n");
    } catch {
      return [];
    }
  }

  // Retention 91 days; only dated lines older than that go. stats() filters its own 24 h window.
  // Runs under the fetch lock, so no concurrent appender; tmp + rename so the log is never truncated in place.
  private pruneLog(): void {
    const cutoff = this.now() - LOG_RETENTION_MS;
    const lines = this.readLog().filter((l) => l !== "");
    const keep = lines.filter((l) => {
      const m = LINE_RE.exec(l);
      return !(m && Date.parse(m[1]) < cutoff);
    });
    if (keep.length === lines.length) return;
    const tmp = `${this.logFile}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, keep.map((l) => `${l}\n`).join(""));
    fs.renameSync(tmp, this.logFile);
  }
}
