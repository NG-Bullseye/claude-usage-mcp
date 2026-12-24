// Smoketest for the cross-process usage cache (claude-usage-mcp#7).
// Fake request + fake clock + tmp cache dir; never talks to api.anthropic.com.
import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

// Fake credentials under a tmp HOME (read via os.homedir() at client construction).
const home = fs.mkdtempSync(path.join(os.tmpdir(), "usage-home-"));
fs.mkdirSync(path.join(home, ".claude"));
fs.writeFileSync(
  path.join(home, ".claude", ".credentials.json"),
  JSON.stringify({ claudeAiOauth: { accessToken: "fake-token", expiresAt: 4_000_000_000_000 } }),
);
process.env.HOME = home;

const { ClaudeUsageClient, UsageUnavailableError } = await import("../dist/client.js");
const { UsageCache, TTL_S } = await import("../dist/usage-cache.js");

const BODY = JSON.stringify({ five_hour: { utilization: 12, resets_at: "2030-01-01T00:00:00Z" } });
const T0 = Date.parse("2026-12-18T10:00:00+01:00");

function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "usage-cache-"));
  const clock = { t: T0 };
  const now = () => clock.t;
  const calls = [];
  let responder = () => ({ status: 200, body: BODY, transport: "fetch" });
  const request = async (_url, _opts, _state, onAttempt) => {
    await new Promise((r) => setTimeout(r, 30));
    const res = responder();
    calls.push(clock.t);
    onAttempt?.(res.status, res.transport);
    return res;
  };
  const makeClient = () => new ClaudeUsageClient({ request, cache: new UsageCache(dir, now), now });
  return { dir, clock, calls, makeClient, respond: (fn) => (responder = fn) };
}

test("(i) two fetchUsage within TTL -> one request", async () => {
  const s = setup();
  const client = s.makeClient();
  await client.fetchUsage();
  s.clock.t += (TTL_S - 1) * 1000;
  const second = await client.fetchUsage();
  assert.equal(s.calls.length, 1);
  assert.equal(second.five_hour.utilization, 12);
});

test("(ii) 429 + retry-after: serve last good value, no request until blockedUntil", async () => {
  const s = setup();
  const client = s.makeClient();
  await client.fetchUsage();
  s.clock.t += TTL_S * 1000;
  s.respond(() => ({ status: 429, body: "", retryAfter: 600, transport: "curl" }));
  const stale = await client.fetchUsage();
  assert.equal(stale.five_hour.utilization, 12);
  assert.equal(s.calls.length, 2);
  s.clock.t += 60_000; // +60 s after the 429
  await client.fetchUsage();
  assert.equal(s.calls.length, 2, "no request while blocked");
  s.respond(() => ({ status: 200, body: BODY, transport: "curl" }));
  s.clock.t += 540_000; // 600 s after the 429
  await client.fetchUsage();
  assert.equal(s.calls.length, 3, "request after retry-after elapsed");
});

test("(iii) 429 without a good value -> UsageUnavailableError", async () => {
  const s = setup();
  s.respond(() => ({ status: 429, body: "", transport: "fetch" }));
  const client = s.makeClient();
  await assert.rejects(() => client.fetchUsage(), UsageUnavailableError);
  await assert.rejects(() => client.fetchUsage(), UsageUnavailableError);
  assert.equal(s.calls.length, 1, "second call stays blocked (DEFAULT_BLOCK_S)");
});

test("(iv) two processes in parallel with empty cache -> one request", async () => {
  const s = setup();
  const [a, b] = await Promise.all([s.makeClient().fetchUsage(), s.makeClient().fetchUsage()]);
  assert.equal(s.calls.length, 1);
  assert.equal(a.five_hour.utilization, 12);
  assert.equal(b.five_hour.utilization, 12);
});

test("(v) stats counts only status=429, not a 429 elsewhere in the line", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "usage-stats-"));
  const clock = { t: T0 };
  const cache = new UsageCache(dir, () => clock.t);
  const argv1 = process.argv[1];
  process.argv[1] = "/x/pipeline429.js"; // caller containing "429"
  cache.logAttempt(200, "fetch");
  clock.t += 60_000;
  cache.logAttempt(429, "curl");
  clock.t += 60_000;
  cache.logAttempt(200, "curl");
  process.argv[1] = argv1;
  const stats = cache.stats();
  assert.deepEqual(stats, { lastHour: 3, maxWindow1h: 3, status429_24h: 1 });
  const lines = fs.readFileSync(path.join(dir, "upstream.log"), "utf8").trim().split("\n");
  assert.match(lines[0], /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d[+-]\d\d:\d\d status=200 transport=fetch caller=pipeline429\.js$/);
});

test("(vi) non-JSON 200 never overwrites the last good value", async () => {
  const s = setup();
  const client = s.makeClient();
  await client.fetchUsage();
  s.clock.t += TTL_S * 1000;
  s.respond(() => ({ status: 200, body: "<html>proxy</html>", transport: "fetch" }));
  const stale = await client.fetchUsage();
  assert.equal(stale.five_hour.utilization, 12);
  assert.equal(JSON.parse(fs.readFileSync(path.join(s.dir, "usage-cache.json"), "utf8")).body, BODY);
});

// NG-Bullseye/maintenance#16: no log line is ever dropped, and upstream.log stays below the 100_000 bytes
// at which processes still running the old pruneLog would cut it.
const DAY = 24 * 3600_000;
const logLine = (msAgo, status = 200) => `${new Date(T0 - msAgo).toISOString()} status=${status} transport=curl caller=cli.js`;
const recentLines = () => Array.from({ length: 1000 }, (_, i) => logLine(3600_000 + i * 1000)); // < 24 h, > 50 KB
const linesOf = (file) => fs.readFileSync(file, "utf8").split("\n").filter(Boolean);

function logSetup(initial) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "usage-archive-"));
  const file = path.join(dir, "upstream.log");
  const archive = path.join(dir, "upstream-archive.log");
  if (initial) fs.writeFileSync(file, initial.map((l) => `${l}\n`).join(""));
  const clock = { t: T0 };
  return { dir, file, archive, clock, cache: new UsageCache(dir, () => clock.t) };
}

test("(vii) lines older than 24 h and undated lines move to the archive, none lost or doubled", () => {
  const old = logLine(30 * DAY, 429);
  const undated = "note without a timestamp";
  const recent = recentLines();
  const s = logSetup([old, undated, ...recent]);
  const release = s.cache.tryLock();
  s.cache.logAttempt(200, "fetch");
  assert.deepEqual(linesOf(s.archive), [old, undated]);
  const kept = linesOf(s.file);
  assert.deepEqual(kept.slice(0, -1), recent, "only the new line was added to the last 24 h");
  assert.match(kept.at(-1), /status=200 transport=fetch/);
  assert.deepEqual(s.cache.stats(), { lastHour: 2, maxWindow1h: 1000, status429_24h: 0 });
  const inode = fs.statSync(s.file).ino;
  s.cache.logAttempt(200, "fetch");
  assert.equal(fs.statSync(s.file).ino, inode, "over the size but nothing older than 24 h -> no rewrite");
  release();
  assert.deepEqual(fs.readdirSync(s.dir).sort(), ["upstream-archive.log", "upstream.log"], "no temp file left");
});

test("(viii) archive not writable -> upstream.log is not rewritten", () => {
  const s = logSetup([logLine(100 * DAY), `note ${"x".repeat(100_000)}`]);
  fs.mkdirSync(s.archive); // a directory: append fails
  const before = fs.readFileSync(s.file, "utf8");
  const release = s.cache.tryLock();
  s.cache.logAttempt(200, "fetch");
  release();
  const after = fs.readFileSync(s.file, "utf8");
  assert.ok(after.startsWith(before), "old content untouched");
  assert.equal(after.slice(before.length).trim().split("\n").length, 1, "new line still logged");
  assert.deepEqual(fs.readdirSync(s.dir).sort(), ["upstream-archive.log", "upstream.log"], "no temp file left");
});

test("(ix) 12 KB per day for 30 days: upstream.log stays below 100_000 bytes, every line survives", () => {
  const s = logSetup();
  const release = s.cache.tryLock();
  const perDay = 150; // ~80 bytes per line
  let max = 0;
  for (let i = 0; i < 30 * perDay; i++) {
    s.clock.t = T0 + i * (DAY / perDay);
    s.cache.logAttempt(200, "curl");
    max = Math.max(max, fs.statSync(s.file).size);
  }
  release();
  assert.ok(max < 100_000, `max size ${max}`);
  const all = [...linesOf(s.archive), ...linesOf(s.file)];
  assert.equal(all.length, 30 * perDay);
  assert.equal(new Set(all).size, 30 * perDay, "no line twice");
});

test("(x) lock taken over by another process -> append only, no rewrite", () => {
  const old = logLine(30 * DAY);
  const s = logSetup([old, ...recentLines()]);
  fs.writeFileSync(path.join(s.dir, "usage.lock"), "1");
  s.cache.logAttempt(200, "fetch");
  assert.ok(!fs.existsSync(s.archive));
  assert.equal(linesOf(s.file)[0], old);
  assert.equal(linesOf(s.file).length, 1002);
});
