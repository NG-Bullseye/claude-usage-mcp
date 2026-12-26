// A fresh build must leave the `claude-usage` command executable.
// Builds a copy of the package in a tmp dir; the live dist/ is not touched.
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("claude-usage is executable after a fresh build", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "usage-build-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const name of ["package.json", "tsconfig.json", "src"]) {
    fs.cpSync(path.join(repo, name), path.join(dir, name), { recursive: true });
  }
  fs.symlinkSync(path.join(repo, "node_modules"), path.join(dir, "node_modules"));

  execFileSync("npm", ["run", "build"], { cwd: dir, stdio: "pipe" });

  const { bin } = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8"));
  const cli = path.join(dir, bin["claude-usage"]);
  assert.equal(fs.statSync(cli).mode & 0o111, 0o111);
  assert.match(fs.readFileSync(cli, "utf8"), /^#!\/usr\/bin\/env node\n/);
});
