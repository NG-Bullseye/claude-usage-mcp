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
