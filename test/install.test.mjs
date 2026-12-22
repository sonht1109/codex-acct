import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { hookConfigured } from "../src/hooks.mjs";

const repo = fileURLToPath(new URL("../", import.meta.url));
const command = "codex-acct session-start";
const group = { hooks: [{ type: "command", command }] };

function fixture(t, customHome = false) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "acct-install-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const dir = path.join(home, customHome ? "custom home" : ".codex");
  const link = path.join(home, ".local/bin/codex-acct");
  const file = path.join(dir, "hooks.json");
  function run() {
    const env = {
      HOME: home,
      PATH: [
        path.dirname(process.execPath),
        path.dirname(link),
        process.env.PATH,
      ].join(path.delimiter),
    };
    if (customHome) env.CODEX_HOME = dir;
    return spawnSync(process.execPath, ["bin/install.mjs"], {
      cwd: repo,
      env,
      encoding: "utf8",
      timeout: 5000,
    });
  }
  function install() {
    const result = run();
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /\/hooks.*trust/);
    return result.stdout;
  }
  return { home, dir, file, link, run, install };
}

test("fresh install creates the CLI link and one hook, reinstall changes neither", (t) => {
  const { dir, file, link, install } = fixture(t);
  install();
  assert.equal(fs.realpathSync(link), path.join(repo, "bin/codex-acct.mjs"));
  assert.deepEqual(JSON.parse(fs.readFileSync(file)), {
    hooks: { SessionStart: [group] },
  });
  assert.equal(hookConfigured(dir), "codex-acct");
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  const before = [fs.lstatSync(link).ino, fs.statSync(file).ino];
  assert.match(install(), /already registered/);
  assert.deepEqual([fs.lstatSync(link).ino, fs.statSync(file).ino], before);
  assert.deepEqual(fs.readdirSync(dir), ["hooks.json"]);
});

test("custom CODEX_HOME keeps existing groups, metadata and a hooks.json symlink", (t) => {
  const { home, dir, file, install } = fixture(t, true);
  const existing = {
    matcher: "startup",
    hooks: [{ type: "command", command: "other" }],
  };
  const config = {
    description: "my hooks",
    hooks: { SessionStart: [existing], Stop: [existing] },
  };
  const target = path.join(home, "my-hooks.json");
  fs.mkdirSync(dir);
  fs.writeFileSync(target, JSON.stringify(config));
  fs.symlinkSync(target, file);
  install();
  install();
  config.hooks.SessionStart.push(group);
  assert.deepEqual(JSON.parse(fs.readFileSync(target)), config);
  assert.equal(fs.readlinkSync(file), target);
  assert.equal(fs.existsSync(path.join(home, ".codex")), false);
});

test("manual JSON registrations and inline TOML hooks stay byte-for-byte unchanged", (t) => {
  const { dir, file, install } = fixture(t);
  fs.mkdirSync(dir);
  const manual = {
    type: "command",
    command: '"/my tools/codex-acct" session-start',
    timeout: 3,
  };
  const raw = JSON.stringify({
    hooks: { SessionStart: [{ hooks: [manual] }] },
  });
  fs.writeFileSync(file, raw);
  assert.match(install(), /already registered/);
  assert.equal(fs.readFileSync(file, "utf8"), raw);
  fs.unlinkSync(file);
  const toml = path.join(dir, "config.toml");
  const inline =
    "[[hooks.SessionStart]]\n[[hooks.SessionStart.hooks]]\ntype = 'command'\ncommand = '/opt/bin/codex-acct session-start'\n";
  fs.writeFileSync(toml, inline);
  assert.match(install(), /already registered/);
  assert.equal(fs.readFileSync(toml, "utf8"), inline);
  assert.equal(fs.existsSync(file), false);
});

test("invalid hook configuration is never overwritten or echoed", (t) => {
  const { dir, file, link, run } = fixture(t);
  fs.mkdirSync(dir);
  for (const raw of [
    "private-text{",
    "[]",
    '{"hooks":null}',
    '{"hooks":{"SessionStart":{}}}',
    '{"hooks":{"SessionStart":[null]}}',
  ]) {
    fs.writeFileSync(file, raw);
    const result = run();
    assert.equal(result.status, 1);
    assert.match(result.stderr, /hooks.json/);
    assert.doesNotMatch(result.stderr, /private-text/);
    assert.equal(fs.readFileSync(file, "utf8"), raw);
    assert.equal(fs.existsSync(link), false);
  }
});
