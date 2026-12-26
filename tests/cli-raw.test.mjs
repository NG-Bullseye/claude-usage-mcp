// `claude-usage --raw` prints the cached endpoint response unmapped. Hermetic: HOME is a tmp dir with a
// seeded cache, so there is no network call and no credential read.
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const cli = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "dist", "cli.js");

function runRaw(t, state) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "usage-raw-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const dir = path.join(home, ".cache", "claude-usage-mcp");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "usage-cache.json"), JSON.stringify(state));
  return spawnSync(process.execPath, [cli, "--raw"], { env: { ...process.env, HOME: home }, encoding: "utf8" });
}

test("--raw keeps windows and keys the report would drop", (t) => {
  const body = {
    five_hour: { utilization: 3, resets_at: null },
    some_future_window: { utilization: 9 },
    limits: [{ group: "weekly", percent: 7, scope: { model: { display_name: "Some Model" } } }],
  };
  const r = runRaw(t, { fetchedAt: Date.now(), body: JSON.stringify(body), blockedUntil: 0 });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout), body);
});

test("--raw reports an unavailable endpoint as {error} with exit code 1", (t) => {
  const r = runRaw(t, { fetchedAt: 0, body: "", blockedUntil: Date.now() + 60_000 });
  assert.equal(r.status, 1);
  assert.match(JSON.parse(r.stdout).error, /blocked until/);
});
