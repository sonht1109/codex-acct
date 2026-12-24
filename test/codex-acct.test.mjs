import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import {
  execSessionId,
  interactiveSessionId,
  recoveryOptions,
} from "../src/session.mjs";
import {
  atomicWriteBytes,
  parseAuthMeta,
  sameAccountIdentity,
} from "../src/store.mjs";
import { createMonitor } from "../src/monitor.mjs";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import {
  fetchUsage,
  formatStatusCell,
  isUsageLimited,
  pickBestAccount,
  USAGE_URL,
  usageResetSeconds,
} from "../src/usage.mjs";

const THREAD = "01920cb1-45c8-781a-8562-2cef5593a5f0";
const OTHER = "01920cb1-45c8-781a-8562-2cef5593a5ff";
const BIN = fileURLToPath(new URL("../bin/codex-acct.mjs", import.meta.url));

function makeJwt(payload) {
  const hdr = Buffer.from(JSON.stringify({ alg: "RS256" })).toString(
    "base64url",
  );
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return `${hdr}.${body}.sig`;
}

function makeAuthJson(
  email,
  accountId,
  refreshToken,
  plan = "enterprise",
  userId = "",
) {
  const exp = Math.floor(Date.now() / 1000) + 3600;
  const uid = userId || `user-${accountId}`;
  const idToken = makeJwt({
    email,
    "https://api.openai.com/auth": {
      chatgpt_account_id: accountId,
      chatgpt_user_id: uid,
      chatgpt_plan_type: plan,
    },
  });
  const accessToken = makeJwt({ exp, email });
  return JSON.stringify({
    auth_mode: "chatgpt",
    tokens: {
      access_token: accessToken,
      refresh_token: refreshToken,
      id_token: idToken,
      account_id: accountId,
    },
    last_refresh: "2026-12-21T00:00:00Z",
  });
}

function makeEnv() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-acct-test-"));
  const codexDir = path.join(root, "codex_home");
  const storeDir = path.join(root, "acct_store");
  fs.mkdirSync(codexDir, { mode: 0o700 });
  const env = {
    ...process.env,
    HOME: root,
    TMPDIR: root,
    PATH: `${path.dirname(process.execPath)}:/usr/bin:/bin`,
    CODEX_ACCT_FORCE_PTY: "0",
    CODEX_HOME: codexDir,
    CODEX_ACCT_STORE: storeDir,
    CODEX_ACCT_SKIP_DAEMON: "1",
    CODEX_ACCT_USAGE_URL: "http://127.0.0.1:1/usage",
    CODEX_ACCT_NO_NOTIFY: "1",
    CODEX_ACCT_SESSION_DIR: "",
  };
  return { root, codexDir, storeDir, env };
}

// Node 20.0 cannot load an extensionless ES module directly.
function fakeCodexPath(bin) {
  fs.symlinkSync("codex.mjs", path.join(bin, "codex"));
  return path.join(bin, "codex.mjs");
}

function runCli(args, env) {
  return spawnSync(process.execPath, [BIN, ...args], { env, encoding: "utf8" });
}

function runCliAsync(args, env) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [BIN, ...args], { env });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d.toString("utf8")));
    child.stderr.on("data", (d) => (stderr += d.toString("utf8")));
    child.on("close", (status) => resolve({ status, stdout, stderr }));
  });
}

// Node 20 exercises byte preservation with an opaque state file.
async function seedHistory(home) {
  const dbPath = path.join(home, "state_5.sqlite");
  const { DatabaseSync } = await import("node:sqlite").catch((err) => {
    if (err.code !== "ERR_UNKNOWN_BUILTIN_MODULE") throw err;
    return {};
  });
  if (DatabaseSync) {
    const db = new DatabaseSync(dbPath);
    db.exec(
      "CREATE TABLE threads (id TEXT PRIMARY KEY, creator_account_id TEXT, creator_user_id TEXT);",
    );
    db.prepare("INSERT INTO threads VALUES (?, ?, ?)").run(
      THREAD,
      "acct-222",
      "user-acct-222",
    );
    db.close();
  } else {
    fs.writeFileSync(dbPath, "opaque state");
  }
  const paths = [dbPath];
  for (const [dir, id, owner] of [
    ["sessions/2026/12/21", THREAD, "acct-222"],
    ["archived_sessions", OTHER, "acct-111"],
  ]) {
    const folder = path.join(home, dir);
    fs.mkdirSync(folder, { recursive: true });
    const file = path.join(folder, `rollout-${id}.jsonl`);
    const meta = {
      type: "session_meta",
      payload: {
        id,
        account_scoped: true,
        creator_account_id: owner,
        creator_user_id: `user-${owner}`,
      },
    };
    fs.writeFileSync(file, JSON.stringify(meta) + '\n{"type":"event_msg"}\n');
    paths.push(file);
  }
  const originals = paths.map((file) => fs.readFileSync(file));
  return () =>
    paths.forEach((file, i) => {
      assert.deepEqual(fs.readFileSync(file), originals[i], file);
    });
}

test("save and switch preserve history, token sync-back and permissions", async () => {
  const { root, codexDir, storeDir, env } = makeEnv();
  try {
    const live = path.join(codexDir, "auth.json");
    fs.writeFileSync(live, makeAuthJson("a@biz.com", "acct-111", "rt-a-v1"));
    assert.equal(runCli(["save", "seat1"], env).status, 0);

    fs.writeFileSync(live, makeAuthJson("b@biz.com", "acct-222", "rt-b-v1"));
    assert.equal(runCli(["save", "seat2"], env).status, 0);

    // Simulate Codex rotating seat2's refresh token in place.
    fs.writeFileSync(
      live,
      makeAuthJson("b@biz.com", "acct-222", "rt-b-v2-rotated"),
    );

    const checkHistory = await seedHistory(codexDir);
    const sw = runCli(["use", "seat1"], env);
    assert.equal(sw.status, 0, sw.stderr);
    checkHistory();

    const savedSeat2 = JSON.parse(
      fs.readFileSync(
        path.join(storeDir, "profiles", "seat2", "auth.json"),
        "utf8",
      ),
    );
    assert.equal(savedSeat2.tokens.refresh_token, "rt-b-v2-rotated");

    const liveNow = JSON.parse(fs.readFileSync(live, "utf8"));
    assert.equal(liveNow.tokens.refresh_token, "rt-a-v1");

    assert.equal(fs.statSync(live).mode & 0o777, 0o600);
    assert.equal(fs.statSync(storeDir).mode & 0o777, 0o700);

    // Untracked live auth gets backed up as _unsaved_* and can be removed with rm.
    fs.writeFileSync(live, makeAuthJson("c@biz.com", "acct-333", "rt-c"));
    assert.equal(runCli(["use", "seat2"], env).status, 0);
    const unsaved = fs
      .readdirSync(path.join(storeDir, "backups"))
      .find((n) => n.startsWith("_unsaved_"));
    assert.ok(unsaved);
    assert.ok(!fs.existsSync(path.join(storeDir, "profiles", unsaved)));
    assert.equal(
      fs.statSync(path.join(storeDir, "backups", unsaved, "auth.json")).mode &
        0o777,
      0o600,
    );
    assert.notEqual(runCli(["use", unsaved], env).status, 0);
    assert.equal(runCli(["rm", unsaved], env).status, 0);
    assert.ok(!fs.existsSync(path.join(storeDir, "backups", unsaved)));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("rename keeps the login, active pointer and cooldown, and refuses unsafe changes", () => {
  const { root, codexDir, storeDir, env } = makeEnv();
  try {
    const live = path.join(codexDir, "auth.json");
    for (const n of [1, 2]) {
      fs.writeFileSync(live, makeAuthJson(`u${n}@biz.com`, `acct-${n}`, "rt"));
      assert.equal(runCli(["save", `seat${n}`], env).status, 0);
    }
    const login = fs.readFileSync(live);
    const statePath = path.join(storeDir, "state.json");
    fs.writeFileSync(
      statePath,
      JSON.stringify({ cooldowns: { seat1: 1, seat2: 4102444800 } }),
    );
    for (const [args, message] of [
      [["seat2"], /Usage/],
      [["missing", "work"], /does not exist/],
      [["seat2", "seat1"], /already exists/],
      [["seat2", "../work"], /Account name/],
      [["seat2", "_unsaved_x"], /reserved/],
    ]) {
      const res = runCli(["rename", ...args], env);
      assert.equal(res.status, 1);
      assert.match(res.stderr, message);
    }
    const lock = path.join(
      codexDir,
      ".codex-acct-locks",
      `run-${process.pid}-ready-x`,
    );
    fs.mkdirSync(lock);
    assert.match(
      runCli(["rename", "seat2", "work"], env).stderr,
      /Another codex-acct session/,
    );
    fs.rmdirSync(lock);

    const renamed = runCli(["rename", "seat2", "work"], env);
    assert.equal(renamed.status, 0, renamed.stderr);
    const profiles = path.join(storeDir, "profiles");
    assert.deepEqual(fs.readdirSync(profiles).sort(), ["seat1", "work"]);
    assert.deepEqual(
      fs.readFileSync(path.join(profiles, "work", "auth.json")),
      login,
    );
    assert.deepEqual(fs.readFileSync(live), login);
    assert.equal(
      fs.readFileSync(path.join(storeDir, "active"), "utf8").trim(),
      "work",
    );
    assert.deepEqual(JSON.parse(fs.readFileSync(statePath)).cooldowns, {
      seat1: 1,
      work: 4102444800,
    });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("reselect keeps the live file and saves its rotated login without clearing cooldown", () => {
  const { root, codexDir, storeDir, env } = makeEnv();
  try {
    const live = path.join(codexDir, "auth.json");
    fs.writeFileSync(live, makeAuthJson("a@biz.com", "team", "old"));
    assert.equal(runCli(["save", "work"], env).status, 0);
    const rotated = makeAuthJson("a@biz.com", "team", "new");
    fs.writeFileSync(live, rotated);
    const inode = fs.statSync(live).ino;
    const state = path.join(storeDir, "state.json");
    fs.writeFileSync(
      state,
      JSON.stringify({ cooldowns: { work: 9999999999 } }),
    );
    assert.equal(runCli(["use", "work"], env).status, 0);
    assert.equal(fs.statSync(live).ino, inode);
    assert.equal(fs.readFileSync(live, "utf8"), rotated);
    assert.equal(
      fs.readFileSync(
        path.join(storeDir, "profiles", "work", "auth.json"),
        "utf8",
      ),
      rotated,
    );
    assert.equal(JSON.parse(fs.readFileSync(state)).cooldowns.work, 9999999999);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("identity requires workspace and member, ignoring stale active pointers and backup profiles", () => {
  const { root, codexDir, storeDir, env } = makeEnv();
  try {
    const legacy = { accountId: "team", email: "a@biz.com" };
    assert.equal(sameAccountIdentity(legacy, legacy), true);
    assert.equal(
      sameAccountIdentity(legacy, { ...legacy, userId: "other" }),
      false,
    );
    assert.equal(
      sameAccountIdentity({ accountId: "team" }, { accountId: "team" }),
      false,
    );
    const live = path.join(codexDir, "auth.json");
    const original = makeAuthJson(
      legacy.email,
      "team",
      "original",
      "team",
      "member",
    );
    fs.writeFileSync(live, original);
    assert.equal(runCli(["save", "work"], env).status, 0);
    const oldBackup = path.join(storeDir, "profiles", "_unsaved_123");
    fs.mkdirSync(oldBackup);
    fs.writeFileSync(path.join(oldBackup, "auth.json"), original);
    for (const [workspace, member] of [
      ["other", "member"],
      ["team", "another"],
    ]) {
      fs.writeFileSync(
        live,
        makeAuthJson(legacy.email, workspace, "external", "team", member),
      );
      const rows = JSON.parse(
        runCli(["status", "--offline", "--json"], env).stdout,
      );
      assert.deepEqual(
        rows.map(({ name, active }) => [name, active]),
        [["work", false]],
      );
      assert.notEqual(runCli(["save", "work"], env).status, 0);
      assert.notEqual(runCli(["use", "_unsaved_123"], env).status, 0);
      assert.equal(runCli(["use", "work"], env).status, 0);
      assert.equal(fs.readFileSync(live, "utf8"), original);
    }
    assert.equal(fs.readdirSync(path.join(storeDir, "backups")).length, 2);
    fs.unlinkSync(live);
    assert.equal(
      JSON.parse(runCli(["status", "--offline", "--json"], env).stdout)[0]
        .active,
      false,
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

function wrapperFixture(t, executable) {
  const fixture = makeEnv();
  const { root, codexDir, env } = fixture;
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const bin = path.join(root, "bin");
  fs.mkdirSync(bin);
  env.PATH = `${bin}:${env.PATH}`;
  fs.writeFileSync(path.join(bin, "codex"), executable, { mode: 0o755 });
  fs.writeFileSync(
    path.join(codexDir, "auth.json"),
    makeAuthJson("private@biz.com", "private-team", "private-login"),
  );
  assert.equal(runCli(["save", "private-profile"], env).status, 0);
  return { ...fixture, bin };
}

test("auto and run resume by UUID or latest and preserve Codex arguments", (t) => {
  const { env } = wrapperFixture(t, '#!/bin/sh\nprintf "%s\\n" "$@"\n');
  for (const [args, expected] of [
    [
      ["auto", "--resume", "--poll", "0"],
      ["resume", "--last"],
    ],
    [
      ["auto", "--resume", THREAD.toUpperCase(), "--", "-m", "test", "go on"],
      ["resume", THREAD, "-m", "test", "go on"],
    ],
    [
      ["run", `--resume=${THREAD}`],
      ["resume", THREAD],
    ],
    [
      ["auto", "--resume", "--", "go on"],
      ["resume", "--last", "go on"],
    ],
    [["auto", "--", "resume"], ["resume"]],
    [
      ["auto", "--", "resume", THREAD],
      ["resume", THREAD],
    ],
  ]) {
    const res = runCli(args, env);
    assert.equal(res.status, 0, res.stderr);
    assert.deepEqual(res.stdout.trim().split("\n"), [
      "--no-daemon",
      ...expected,
    ]);
    if (expected.includes(THREAD))
      assert.doesNotMatch(res.stderr, /SessionStart/);
  }
  for (const [args, expected] of [
    [
      ["exec", "--help"],
      ["exec", "--help"],
    ],
    [
      ["auto", "--", "resume", "-h"],
      ["resume", "-h"],
    ],
  ]) {
    assert.deepEqual(runCli(args, env).stdout.trim().split("\n"), expected);
  }
  assert.match(runCli(["auto", "--help"], env).stdout, /^codex-acct - /);
});

test("next validates the resume target before switching profiles", (t) => {
  const { env, codexDir } = wrapperFixture(t, '#!/bin/sh\necho "ARGS $*"\n');
  const live = path.join(codexDir, "auth.json");
  const original = makeAuthJson("other@biz.com", "other-team", "other-login");
  fs.writeFileSync(live, original);
  assert.equal(runCli(["save", "other"], env).status, 0);
  for (const args of [
    ["next", "--offline", "--resume", "bad-id"],
    ["next", "--offline", "--resume", THREAD, "--fork"],
    ["auto", "--resume="],
    ["run", "--resume", "bad-id"],
    ["auto", "--resume", THREAD, "--resume", OTHER],
  ]) {
    const res = runCli(args, env);
    assert.equal(res.status, 1);
    assert.match(res.stderr, /--resume/);
    assert.doesNotMatch(res.stdout, /ARGS/);
    assert.equal(fs.readFileSync(live, "utf8"), original);
  }
  for (const [args, target] of [
    [["--resume", THREAD, "--offline"], THREAD],
    [["--resume", "--offline"], "--last"],
  ]) {
    const res = runCli(["next", ...args], env);
    assert.equal(res.status, 0, res.stderr);
    assert.equal(res.stdout.trim().split("\n").at(-1), `ARGS resume ${target}`);
  }
});

test("TUI offers history, latest chat and fresh launch on the selected profile", (t) => {
  const { env } = wrapperFixture(t, "#!/bin/sh\nexit 0\n");
  const tui = new URL("../src/tui.mjs", import.meta.url);
  const program = `
    import { runTui } from "${tui}";
    const launch = await runTui({ fetchRemote: false });
    console.error(JSON.stringify(launch));
  `;
  for (const [input, initialArgs] of [
    ["h", ["resume"]],
    ["R", ["resume", "--last"]],
    ["c", []],
  ]) {
    const res = spawnSync(
      process.execPath,
      ["--input-type=module", "-e", program],
      {
        env,
        input,
        encoding: "utf8",
        timeout: 3000,
      },
    );
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /\[h\] History/);
    assert.deepEqual(JSON.parse(res.stderr), {
      selectedProfile: "private-profile",
      initialArgs,
    });
  }
});

function assertCleanExit({ root, codexDir, storeDir }) {
  for (const dir of [".codex-acct-locks", ".codex-acct-monitor"]) {
    const folder = path.join(codexDir, dir);
    if (fs.existsSync(folder)) assert.deepEqual(fs.readdirSync(folder), []);
  }
  assert.deepEqual(fs.readdirSync(path.join(storeDir, "locks")), []);
  assert.equal(fs.existsSync(path.join(storeDir, "state.json")), false);
  assert.equal(
    fs.readdirSync(root).some((s) => s.startsWith("codex-acct-run-")),
    false,
  );
}

// Let Node exit naturally so a leaked poll/kill timer will fail the test.
function runUntilIdle(args, env, setup = "") {
  const cli = new URL("../src/cli.mjs", import.meta.url);
  const program = `
    import { main } from "${cli}";
    ${setup}
    process.exitCode = await main(${JSON.stringify(args)});
  `;
  return spawnSync(process.execPath, ["--input-type=module", "-e", program], {
    env,
    encoding: "utf8",
    timeout: 3000,
  });
}

test("missing executable after lookup releases the auto and exec sessions", (t) => {
  // which succeeds, but the missing interpreter makes spawn emit ENOENT.
  const fixture = wrapperFixture(t, "#!/missing/codex-interpreter\n");
  const { env } = fixture;
  for (const args of [["auto"], ["exec", "private prompt"]]) {
    const res = runUntilIdle(args, env);
    assert.equal(res.status, 1, res.stderr);
    assert.match(res.stderr, /Error: spawn .*codex ENOENT/);
    assert.doesNotMatch(res.stderr, /Unhandled|private prompt/);
    assertCleanExit(fixture);
  }
});

test("failed SIGTERM stops recovery and cleans up the child, timers and log", (t) => {
  const fixture = wrapperFixture(t, "#!/bin/sh\nexec sleep 15\n");
  const { env } = fixture;
  const setup = `
    import { ChildProcess } from "node:child_process";
    const kill = ChildProcess.prototype.kill;
    ChildProcess.prototype.kill = function (signal) {
      if (signal === "SIGTERM") throw new Error("SIGTERM denied");
      return kill.call(this, signal);
    };
    let calls = 0;
    globalThis.fetch = async () => Response.json({rate_limit: {allowed: ++calls === 1}});
  `;
  const res = runUntilIdle(["auto", "--poll", "0.1"], env, setup);
  assert.equal(res.status, 1, res.stderr);
  assert.match(res.stderr, /Error: SIGTERM denied/);
  assert.doesNotMatch(res.stderr, /ReferenceError|Usage monitor unavailable/);
  assertCleanExit(fixture);
});

async function waitForFile(file) {
  for (let i = 0; i < 100; i++) {
    if (fs.existsSync(file) && fs.readFileSync(file, "utf8").trim()) return;
    await delay(50);
  }
  assert.fail(`${file} was not written`);
}

// Linux only. An orphan that has ended can stay as a zombie process.
function isRunning(pid) {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
    return !/\) [ZX] /.test(stat);
  } catch {
    return false;
  }
}

test("a stop signal ends the child and removes this log and logs of dead wrappers", async (t) => {
  const fixture = wrapperFixture(
    t,
    '#!/bin/sh\necho "PRIVATE"\necho $$ > "$PID_FILE"\nexec sleep 15\n',
  );
  const { root, env } = fixture;
  const dead = spawnSync(process.execPath, ["-e", ""]).pid;
  for (const [signal, status, pty] of [
    ["SIGHUP", 129, "1"],
    ["SIGTERM", 143, "1"],
    ["SIGINT", 130, "0"],
  ]) {
    const old = path.join(root, `codex-acct-run-${dead}-abc123`);
    fs.mkdirSync(old);
    fs.writeFileSync(path.join(old, "session.log"), "PRIVATE");
    const pidFile = path.join(root, `pid-${signal}`);
    const wrapper = spawn(process.execPath, [BIN, "auto", "--poll", "0"], {
      env: { ...env, CODEX_ACCT_FORCE_PTY: pty, PID_FILE: pidFile },
      stdio: "ignore",
    });
    const closed = once(wrapper, "close");
    await waitForFile(pidFile);
    wrapper.kill(signal);
    assert.deepEqual(await closed, [status, null]);
    assertCleanExit(fixture);
    const pid = Number(fs.readFileSync(pidFile, "utf8"));
    for (let i = 0; i < 40 && isRunning(pid); i++) await delay(50);
    assert.equal(isRunning(pid), false, signal);
  }
});

test("doctor and auto fall back to plain launch with missing or BSD script", (t) => {
  const { env, bin } = wrapperFixture(t, '#!/bin/sh\necho "PLAIN $*"\n');
  fs.symlinkSync("/usr/bin/which", path.join(bin, "which"));
  env.PATH = bin;
  env.CODEX_ACCT_FORCE_PTY = "1";
  for (const bsd of [false, true]) {
    if (bsd) {
      fs.writeFileSync(
        path.join(bin, "script"),
        '#!/bin/sh\n[ "$1" = --version ] || exit 9\necho "BSD script"\n',
        { mode: 0o755 },
      );
    }
    const doctor = runCli(["doctor", "--json"], env);
    assert.equal(doctor.status, 0, doctor.stdout);
    const pty = JSON.parse(doctor.stdout).checks.find((c) => c.name === "pty");
    assert.equal(pty.status, "warn");
    for (const poll of ["0", "1"]) {
      const res = runCli(["auto", "--poll", poll], env);
      assert.equal(res.status, 0, res.stderr);
      assert.match(res.stdout, /PLAIN --no-daemon/);
      assert.equal(res.stderr.includes("polling disabled"), poll === "0");
    }
  }
});

test("sessions is read-only, ignores stale wrappers and identifies a legacy blocker", (t) => {
  const { root, env, codexDir, storeDir } = makeEnv();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const locks = path.join(codexDir, ".codex-acct-locks");
  assert.deepEqual(JSON.parse(runCli(["sessions", "--json"], env).stdout), []);
  assert.equal(fs.existsSync(locks), false);
  assert.equal(fs.existsSync(storeDir), false);
  const blocker = path.join(locks, `run-${process.pid}-legacy`);
  fs.mkdirSync(blocker, { recursive: true });
  const start = new Date(Date.now() - 65000);
  fs.utimesSync(blocker, start, start);
  fs.mkdirSync(path.join(locks, "run-2147483647-stale"));
  const entries = fs.readdirSync(locks);
  const rows = JSON.parse(runCli(["sessions", "--json"], env).stdout);
  assert.equal(rows.length, 1);
  const [row] = rows;
  assert.equal(row.pid, process.pid);
  assert.equal(row.blocksSwitch, true);
  assert.equal(row.role, "unknown");
  assert.ok(row.elapsedSec >= 65);
  assert.deepEqual(fs.readdirSync(locks), entries);
  assert.equal(fs.existsSync(storeDir), false);
  const blocked = runCli(["add", "other"], env);
  assert.equal(blocked.status, 1);
  assert.ok(blocked.stderr.includes(`pid ${row.pid}`));
  assert.match(blocked.stderr, /codex-acct sessions/);
});

test("doctor reports local health without exposing credentials or changing state", async () => {
  const { root, codexDir, storeDir, env } = makeEnv();
  try {
    const fakeBin = path.join(root, "bin");
    fs.mkdirSync(fakeBin);
    env.PATH = `${fakeBin}:${env.PATH}`;
    fs.writeFileSync(
      path.join(fakeBin, "codex"),
      "#!/bin/sh\necho --no-daemon\n",
      { mode: 0o755 },
    );
    const report = () => {
      const result = runCli(["doctor", "--json"], env);
      assert.equal(result.status, 0, result.stderr + result.stdout);
      assert.doesNotMatch(
        result.stdout,
        /fake-credential|sensitive@biz|private-workspace/,
      );
      const { ok, checks } = JSON.parse(result.stdout);
      assert.equal(ok, true);
      return Object.fromEntries(
        checks.map(({ name, status }) => [name, status]),
      );
    };
    assert.equal(report().profiles, "warn");
    assert.equal(fs.existsSync(storeDir), false);
    const live = path.join(codexDir, "auth.json");
    const login = makeAuthJson(
      "sensitive@biz.com",
      "private-workspace",
      "fake-credential",
    );
    fs.writeFileSync(live, login, { mode: 0o600 });
    assert.equal(runCli(["save", "work"], env).status, 0);
    const checkHistory = await seedHistory(codexDir);
    const config = path.join(codexDir, "hooks.json");
    fs.writeFileSync(config, "invalid json");
    assert.equal(report().hook, "warn");
    fs.writeFileSync(
      config,
      JSON.stringify({
        hooks: {
          SessionStart: [
            {
              hooks: [{ type: "command", command: "codex-acct session-start" }],
            },
          ],
        },
      }),
    );
    const guards = path.join(codexDir, ".codex-acct-locks");
    fs.symlinkSync(BIN, path.join(fakeBin, "codex-acct"));
    fs.mkdirSync(path.join(guards, `run-${process.pid}-test`));
    fs.mkdirSync(path.join(guards, "run-2147483647-stale"));
    const checks = report();
    assert.equal(checks.hook, "ok");
    assert.equal(checks.permissions, "ok");
    assert.equal(checks.sessions, "warn");
    assert.equal(checks.active, "ok");
    assert.equal(fs.readdirSync(guards).length, 2);
    assert.equal(fs.readFileSync(live, "utf8"), login);
    checkHistory();
    fs.chmodSync(live, 0o644);
    assert.equal(report().permissions, "warn");
    fs.writeFileSync(path.join(fakeBin, "codex"), "#!/bin/sh\nexit 1\n");
    const error = runCli(["doctor"], env);
    assert.equal(error.status, 1);
    assert.match(error.stdout, /\[ERROR\] codex/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("recovery preserves ordered options without replaying payloads or guessing unknown flags", () => {
  const settings = [
    "--cd=project x",
    "-mtest",
    "--profile",
    "local",
    "-c",
    'key="v"',
    "--add-dir",
    "src",
    "--json",
  ];
  assert.deepEqual(
    recoveryOptions([
      "resume",
      THREAD,
      ...settings,
      "-i",
      "photo",
      "--",
      "-m",
      "prompt",
    ]),
    settings,
  );
  assert.throws(
    () => recoveryOptions(["--future-setting", "value"]),
    /Resume manually/,
  );
});

test("add preserves history on login failure, interruption and success", async () => {
  const { root, codexDir, storeDir, env } = makeEnv();
  try {
    const fakeBin = path.join(root, "bin");
    fs.mkdirSync(fakeBin);
    const fakeCodex = fakeCodexPath(fakeBin);
    fs.writeFileSync(
      fakeCodex,
      `#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
if (process.env.FAIL_LOGIN === "1") process.exit(1);
if (process.env.PID_FILE) {
  fs.writeFileSync(process.env.PID_FILE, String(process.pid));
  setTimeout(() => {}, 15000);
} else {
  fs.writeFileSync(path.join(process.env.CODEX_HOME, "auth.json"), process.env.NEW_AUTH);
}
`,
    );
    fs.chmodSync(fakeCodex, 0o755);

    const live = path.join(codexDir, "auth.json");
    fs.writeFileSync(live, makeAuthJson("a@biz.com", "acct-111", "rt-a-orig"));
    assert.equal(runCli(["save", "seat1"], env).status, 0);

    const checkHistory = await seedHistory(codexDir);
    const failRes = runCli(["add", "seat2"], {
      ...env,
      PATH: `${fakeBin}:${env.PATH}`,
      FAIL_LOGIN: "1",
    });
    assert.notEqual(failRes.status, 0);
    checkHistory();
    assert.equal(
      JSON.parse(fs.readFileSync(live, "utf8")).tokens.refresh_token,
      "rt-a-orig",
    );

    // SIGKILL allows no cleanup, so the next command restores the login.
    const stash = path.join(codexDir, ".codex-acct-locks", "stash-auth.json");
    for (const signal of ["SIGINT", "SIGKILL"]) {
      const pidFile = path.join(root, `login-${signal}`);
      const add = spawn(process.execPath, [BIN, "add", "seat2"], {
        env: { ...env, PATH: `${fakeBin}:${env.PATH}`, PID_FILE: pidFile },
        stdio: "ignore",
      });
      const closed = once(add, "close");
      await waitForFile(pidFile);
      assert.equal(fs.existsSync(live), false);
      add.kill(signal);
      await closed;
      if (signal === "SIGKILL") {
        process.kill(Number(fs.readFileSync(pidFile, "utf8")), "SIGKILL");
        assert.ok(fs.existsSync(stash));
        assert.equal(runCli(["use", "seat1"], env).status, 0);
      }
      assert.equal(fs.existsSync(stash), false);
      assert.equal(
        JSON.parse(fs.readFileSync(live, "utf8")).tokens.refresh_token,
        "rt-a-orig",
      );
      checkHistory();
    }

    const okRes = runCli(["add", "seat2"], {
      ...env,
      PATH: `${fakeBin}:${env.PATH}`,
      FAIL_LOGIN: "0",
      NEW_AUTH: makeAuthJson("b@biz.com", "acct-222", "rt-b-new"),
    });
    assert.equal(okRes.status, 0, okRes.stderr);
    assert.equal(
      JSON.parse(fs.readFileSync(live, "utf8")).tokens.refresh_token,
      "rt-b-new",
    );
    assert.ok(
      fs.existsSync(path.join(storeDir, "profiles", "seat2", "auth.json")),
    );
    checkHistory();
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("the reset time comes from the last full window", () => {
  const usage = (primary, secondary, extra) => ({
    ok: true,
    primary: { usedPercent: primary, resetAfterSeconds: 3600 },
    secondary: { usedPercent: secondary, resetAfterSeconds: 259200 },
    ...extra,
  });
  for (const [value, seconds] of [
    [usage(10, 100), 259200],
    [usage(100, 10), 3600],
    [usage(100, 100), 259200],
    [usage(10, 10, { limitReached: true }), 3600],
  ]) {
    assert.equal(usageResetSeconds(value), seconds);
    assert.equal(
      formatStatusCell({ cooldownSec: 0, usage: value }),
      "LIMIT REACHED",
    );
  }
});

test("scoring picks healthiest account and status json hides tokens", () => {
  const { root, codexDir, env } = makeEnv();
  try {
    const best = pickBestAccount([
      {
        name: "seat1",
        active: true,
        cooldownSec: 0,
        usage: { ok: true, allowed: false, limitReached: true },
      },
      {
        name: "seat2",
        active: false,
        cooldownSec: 0,
        usage: {
          ok: true,
          allowed: true,
          limitReached: false,
          primary: { usedPercent: 82 },
        },
      },
      {
        name: "seat3",
        active: false,
        cooldownSec: 0,
        usage: {
          ok: true,
          allowed: true,
          limitReached: false,
          primary: { usedPercent: 14 },
        },
      },
      {
        name: "seat4",
        active: false,
        cooldownSec: 0,
        usage: {
          ok: true,
          allowed: true,
          limitReached: false,
          rateLimitReachedType: "workspace_member_credits_depleted",
          primary: { usedPercent: 5 },
        },
      },
    ]);
    assert.equal(best.name, "seat3");

    fs.writeFileSync(
      path.join(codexDir, "auth.json"),
      makeAuthJson("a@biz.com", "acct-111", "rt-secret"),
    );
    runCli(["save", "seat1"], env);

    const st = runCli(["status", "--offline", "--json"], env);
    assert.equal(st.status, 0, st.stderr);
    const parsed = JSON.parse(st.stdout);
    assert.equal(parsed[0].name, "seat1");
    assert.equal(parsed[0].plan, "enterprise");
    assert.ok(!st.stdout.includes("rt-secret"));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("interactive resume rejects missing, malformed and conflicting thread IDs", () => {
  const { root, env } = makeEnv();
  try {
    const dir = fs.mkdtempSync(path.join(root, "markers-"));
    const hook = (id) => {
      const result = spawnSync(process.execPath, [BIN, "session-start"], {
        env: { ...env, CODEX_ACCT_SESSION_DIR: dir },
        input: JSON.stringify({
          hook_event_name: "SessionStart",
          session_id: id,
        }),
      });
      assert.equal(result.status, 0, String(result.stderr));
    };
    assert.equal(interactiveSessionId(dir, ["resume", "--last"]), null);
    assert.equal(interactiveSessionId(dir, ["fork", THREAD]), null);
    assert.equal(interactiveSessionId(dir, ["resume", THREAD]), THREAD);
    hook(THREAD);
    hook(THREAD);
    assert.equal(interactiveSessionId(dir, []), THREAD);
    assert.equal(interactiveSessionId(dir, ["resume", OTHER]), null);
    hook(OTHER);
    assert.equal(interactiveSessionId(dir, []), null);
    hook("../outside");
    assert.equal(fs.existsSync(path.join(root, "outside")), false);
    assert.ok(fs.existsSync(path.join(dir, "invalid")));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("exec ignores quoted IDs, partial headers and unrelated events", () => {
  const quoted = `OpenAI Codex v1\n--------\n--------\nuser\nsession id: ${OTHER}`;
  assert.equal(execSessionId(quoted, false), null);
  const header = `OpenAI Codex v1\n--------\nsession id: ${THREAD}\n`;
  assert.equal(execSessionId(header, false), null);
  assert.equal(
    execSessionId(header + `session id: ${OTHER}\n--------`, false),
    null,
  );
  assert.equal(execSessionId('{"type":"thread.started"}', true), null);
  assert.equal(execSessionId('{"type":', true), null);
  assert.equal(
    execSessionId(
      JSON.stringify({ type: "item.completed", thread_id: OTHER }),
      true,
    ),
    null,
  );
});

test("usage requires quota data and accepts partial limit responses", async (t) => {
  let body;
  t.mock.method(globalThis, "fetch", async () => Response.json(body));
  const read = () => fetchUsage({ accessToken: "fake" });
  for (body of [
    {},
    [],
    { plan_type: "team" },
    { rate_limit: {} },
    { rate_limit: { allowed: "true", primary_window: { used_percent: -1 } } },
    { credits: { unlimited: false, overage_limit_reached: false } },
  ]) {
    const result = await read();
    assert.equal(result.ok, false);
    assert.match(result.error, /Quota unknown/);
  }
  body = { rate_limit: { primary_window: { used_percent: 0 } } };
  assert.equal((await read()).primary.usedPercent, 0);
  for (body of [
    { rate_limit: { limit_reached: true } },
    { rate_limit: { secondary_window: { used_percent: 100 } } },
    { rate_limit_reached_type: { type: "workspace_member_credits_depleted" } },
    { credits: { overage_limit_reached: true } },
  ]) {
    assert.equal(isUsageLimited(await read()), true);
  }
});

function twoProfileFixture(t, executable) {
  const fixture = wrapperFixture(t, executable);
  const { env, codexDir } = fixture;
  const live = path.join(codexDir, "auth.json");
  const login = makeAuthJson("z@biz.com", "last", "rt-z");
  fs.writeFileSync(live, login);
  assert.equal(runCli(["save", "zzz"], env).status, 0);
  return { ...fixture, live, login };
}

test("auto stays on the current login when quota is unavailable or empty", async (t) => {
  // Text in the chat can look like a limit message.
  const fixture = twoProfileFixture(
    t,
    "#!/bin/sh\necho launched\necho 'You can add credits here'\nsleep 1\n",
  );
  const { env, live, login } = fixture;
  env.CODEX_ACCT_FORCE_PTY = "1";
  const requests = [];
  const { server, url } = await startMockUsageServer((req) => {
    const id = req.headers["chatgpt-account-id"];
    requests.push(id);
    return id === "last" ? {} : { rate_limit: { allowed: true } };
  });
  t.after(() => server.close());
  for (const endpoint of [env.CODEX_ACCT_USAGE_URL, url]) {
    for (const interval of ["0", "20"]) {
      const result = await runCliAsync(["auto", "--poll", interval], {
        ...env,
        CODEX_ACCT_USAGE_URL: endpoint,
      });
      assert.equal(result.status, 0, result.stderr);
      assert.match(result.stdout, /launched/);
      assert.doesNotMatch(result.stderr, /Auto-selected|hit limit|STOPPED/);
      assert.equal(fs.readFileSync(live, "utf8"), login);
      assertCleanExit(fixture);
    }
  }
  assert.ok(requests.length >= 2);
  assert.deepEqual([...new Set(requests)], ["last"]);
});

test("exec preserves the exit status and login for unconfirmed quota messages", async (t) => {
  const fixture = twoProfileFixture(
    t,
    `#!/bin/sh
echo "OpenAI Codex test" >&2
echo "--------" >&2
echo "session id: ${THREAD}" >&2
echo "--------" >&2
echo "test case: rate limit handling"
echo "missing file" >&2
exit 7
`,
  );
  const { env, live, login } = fixture;
  let calls = 0;
  const { server, url } = await startMockUsageServer(() =>
    ++calls === 1 ? { rate_limit: { allowed: true } } : {},
  );
  t.after(() => server.close());
  for (const endpoint of [url, url, env.CODEX_ACCT_USAGE_URL]) {
    const result = await runCliAsync(["exec", "test"], {
      ...env,
      CODEX_ACCT_USAGE_URL: endpoint,
    });
    assert.equal(result.status, 7, result.stderr);
    assert.match(result.stderr, /missing file/);
    assert.doesNotMatch(result.stderr, /Switched|STOPPED/);
    assert.equal(fs.readFileSync(live, "utf8"), login);
    assertCleanExit(fixture);
  }
  assert.equal(calls, 2);
});

test("auto and exec skip a fallback with unknown quota after a confirmed limit", async (t) => {
  const { env, live, login, storeDir } = twoProfileFixture(
    t,
    `#!/bin/sh
echo "OpenAI Codex test" >&2
echo "--------" >&2
echo "session id: ${THREAD}" >&2
echo "--------" >&2
echo "Usage limit reached" >&2
exit 7
`,
  );
  const { server, url } = await startMockUsageServer({
    last: {
      rate_limit: {
        allowed: false,
        primary_window: { reset_after_seconds: 90 },
      },
    },
    "private-team": {},
  });
  t.after(() => server.close());
  env.CODEX_ACCT_USAGE_URL = url;
  const startup = await runCliAsync(["auto"], env);
  assert.equal(startup.status, 1, startup.stderr);
  assert.match(startup.stderr, /Could not verify quota/);
  assert.equal(fs.readFileSync(live, "utf8"), login);
  const before = Math.floor(Date.now() / 1000);
  const failed = await runCliAsync(["exec", "test"], env);
  assert.equal(failed.status, 7, failed.stderr);
  assert.match(failed.stderr, /Could not verify fallback quota/);
  assert.equal(fs.readFileSync(live, "utf8"), login);
  const state = JSON.parse(fs.readFileSync(path.join(storeDir, "state.json")));
  assert.ok(state.cooldowns.zzz >= before + 90);
  assert.ok(state.cooldowns.zzz <= Math.floor(Date.now() / 1000) + 90);
});

test("exec resumes only the reported UUID and preserves history", async () => {
  const { root, codexDir, env } = makeEnv();
  const { server, url } = await startMockUsageServer({
    "acct-111": { rate_limit: { allowed: false } },
    "acct-222": { rate_limit: { allowed: true } },
  });
  env.CODEX_ACCT_USAGE_URL = url;
  try {
    const fakeBin = path.join(root, "bin");
    fs.mkdirSync(fakeBin);
    const fakeCodex = fakeCodexPath(fakeBin);
    fs.writeFileSync(
      fakeCodex,
      `#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
const auth = JSON.parse(fs.readFileSync(path.join(process.env.CODEX_HOME, "auth.json"), "utf8"));
const acct = auth.tokens.account_id;
if (acct === "acct-111") {
  if (process.argv.includes("--json")) {
    console.log(JSON.stringify({ type: "thread.started", thread_id: "${THREAD}" }));
  } else if (!process.argv.includes("missing")) {
    console.error("OpenAI Codex v0.179.0");
    console.error("--------");
    console.error("session id: ${THREAD}");
    console.error("--------");
  }
  console.error("user");
  console.error("session id: ${OTHER}");
  console.error("Error: 429 rate limit reached");
  process.exit(1);
}
console.log("SUCCESS", acct, process.argv.slice(2).join(" "));
`,
    );
    fs.chmodSync(fakeCodex, 0o755);

    const live = path.join(codexDir, "auth.json");
    fs.writeFileSync(live, makeAuthJson("a@biz.com", "acct-111", "rt-a"));
    runCli(["save", "seat1"], env);
    fs.writeFileSync(live, makeAuthJson("b@biz.com", "acct-222", "rt-b"));
    runCli(["save", "seat2"], env);
    runCli(["use", "seat1"], env);

    const checkHistory = await seedHistory(codexDir);
    const fakeEnv = { ...env, PATH: `${fakeBin}:${env.PATH}` };
    for (const arg of ["missing", "--ephemeral"]) {
      const stopped = await runCliAsync(["exec", arg], fakeEnv);
      assert.equal(stopped.status, 1);
      assert.match(stopped.stderr, /Stopped before switching/);
      assert.equal(
        JSON.parse(fs.readFileSync(live)).tokens.account_id,
        "acct-111",
      );
      checkHistory();
    }
    const res = await runCliAsync(["exec", "hello"], fakeEnv);
    assert.equal(res.status, 0, res.stderr + res.stdout);
    assert.ok(res.stdout.includes(`SUCCESS acct-222 exec resume ${THREAD} `));
    checkHistory();
    runCli(["use", "seat1"], env);
    const json = await runCliAsync(
      [
        "exec",
        "--json",
        "-C",
        "my project",
        "-s",
        "read-only",
        "-m",
        "test",
        "-c",
        'approval_policy="on-request"',
        "hello",
      ],
      fakeEnv,
    );
    assert.equal(json.status, 0, json.stderr);
    assert.ok(
      json.stdout.includes(
        `SUCCESS acct-222 exec --json -C my project -s read-only -m test -c approval_policy="on-request" resume ${THREAD} `,
      ),
      json.stdout,
    );
    assert.doesNotMatch(json.stdout, /hello/);
    checkHistory();
  } finally {
    server.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

async function waitFor(check, description) {
  const deadline = Date.now() + 6000;
  while (!check()) {
    if (Date.now() > deadline)
      assert.fail(`Timed out waiting for ${description}`);
    await delay(30);
  }
}

test("doctor distinguishes a timeout from a dead leader and reports recovery", async (t) => {
  const { codexDir, env } = wrapperFixture(t, "#!/bin/sh\necho --no-daemon\n");
  const previousHome = process.env.CODEX_HOME;
  process.env.CODEX_HOME = codexDir;
  env.CODEX_ACCT_USAGE_URL = USAGE_URL; // Match the in-process monitor's cache key.
  const meta = parseAuthMeta(path.join(codexDir, "auth.json"));
  const monitor = createMonitor(1);
  let calls = 0;
  let resume;
  t.mock.method(globalThis, "fetch", async () => {
    calls++;
    if (calls === 2) throw new DOMException("private-error", "TimeoutError");
    if (calls === 3)
      await new Promise((resolve) => {
        resume = resolve;
      });
    return Response.json({ rate_limit: { allowed: true } });
  });
  function report(status, outcome) {
    const json = runCli(["doctor", "--json"], env);
    const text = runCli(["doctor"], env);
    assert.equal(json.status, 0, json.stderr);
    assert.equal(text.status, 0, text.stderr);
    assert.doesNotMatch(json.stdout + text.stdout, /private-|private@/);
    const check = JSON.parse(json.stdout).checks.find(
      (c) => c.name === "monitor",
    );
    assert.equal(check.status, status);
    assert.equal(check.pid, process.pid);
    assert.equal(check.lastResult, outcome);
    assert.ok(
      text.stdout.includes(`[${status.toUpperCase()}] monitor`),
      text.stdout,
    );
    assert.ok(text.stdout.includes(`(${outcome}). Last success`), text.stdout);
    return check;
  }
  try {
    await monitor.read(meta);
    const first = report("ok", "success");
    assert.ok(first.checkedAt > 0);
    assert.equal(first.lastSuccessAt, first.checkedAt);
    await monitor.read(meta);
    const failed = report("warn", "timeout");
    assert.ok(failed.checkedAt > first.checkedAt);
    assert.equal(failed.lastSuccessAt, first.checkedAt);
    const pending = monitor.read(meta);
    await waitFor(() => resume, "recovery request");
    const busy = report("warn", "timeout");
    assert.equal(busy.busy, true);
    assert.equal(busy.lastSuccessAt, first.checkedAt);
    resume();
    await pending;
    const recovered = report("ok", "success");
    assert.ok(recovered.checkedAt > failed.checkedAt);
    assert.equal(recovered.lastSuccessAt, recovered.checkedAt);
    assert.equal(calls, 3);
  } finally {
    resume?.();
    await monitor.close();
    if (previousHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = previousHome;
  }
});

test("a late usage response cannot overwrite a new leader and followers request one refresh", async (t) => {
  const { root, codexDir } = makeEnv();
  const previousHome = process.env.CODEX_HOME;
  process.env.CODEX_HOME = codexDir;
  const live = path.join(codexDir, "auth.json");
  fs.writeFileSync(live, makeAuthJson("test@biz.com", "team", "example"));
  const meta = parseAuthMeta(live);
  const old = createMonitor(20000);
  const leader = createMonitor(20000);
  const follower = createMonitor(20000);
  const dir = path.join(codexDir, ".codex-acct-monitor");
  let resolvePending;
  let calls = 0;
  t.mock.method(globalThis, "fetch", async () => {
    const n = ++calls;
    if (n === 1)
      await new Promise((resolve) => {
        resolvePending = resolve;
      });
    return Response.json({
      rate_limit: { primary_window: { used_percent: n } },
    });
  });
  try {
    const pending = old.read(meta);
    await waitFor(() => resolvePending, "first request");
    const file = path.join(
      dir,
      fs.readdirSync(dir).find((name) => name.endsWith(".json")),
    );
    const read = () => JSON.parse(fs.readFileSync(file));
    fs.writeFileSync(file, JSON.stringify({ ...read(), expiresAt: 0 }));
    assert.equal((await leader.read(meta)).primary.usedPercent, 2);
    resolvePending();
    assert.equal((await pending).ok, false);
    await old.close();
    assert.equal((await follower.read(meta)).primary.usedPercent, 2);
    assert.equal(calls, 2);
    fs.writeFileSync(
      file,
      JSON.stringify({ ...read(), checkedAt: Date.now() - 1000 }),
    );
    const urgent = follower.read(meta, true);
    await waitFor(() => read().refresh, "follower request");
    assert.equal(calls, 2);
    await leader.read(meta);
    assert.equal((await urgent).primary.usedPercent, 3);
    assert.equal(calls, 3);
  } finally {
    resolvePending?.();
    await Promise.all([old.close(), leader.close(), follower.close()]);
    if (previousHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = previousHome;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

function openTerminal(shared, root, index, poll, extra = []) {
  const marker = path.join(root, "child-" + index);
  const child = spawn(
    process.execPath,
    [
      BIN,
      "auto",
      "--poll",
      String(poll),
      "--",
      "resume",
      THREAD,
      ...extra,
      "private-prompt",
    ],
    {
      env: { ...shared, CHILD_MARKER: marker },
      stdio: ["ignore", "ignore", "pipe"],
    },
  );
  const record = { child, marker, stderr: "" };
  record.done = new Promise((resolve) => child.once("close", resolve));
  child.stderr.on("data", (buf) => (record.stderr += buf));
  return record;
}

test("a live stalled leader loses its lease to one polling follower at that terminal's interval", async (t) => {
  const { root, codexDir, env } = wrapperFixture(
    t,
    `#!/bin/sh
echo running > "$CHILD_MARKER"
while test -f "$CHILD_MARKER"; do sleep 0.05; done
`,
  );
  let calls = 0;
  let release;
  const { server, url } = await startMockUsageServer(async () => {
    const n = ++calls;
    if (n === 3)
      await new Promise((resolve) => {
        release = resolve;
      });
    return { rate_limit: { primary_window: { used_percent: n } } };
  });
  env.CODEX_ACCT_USAGE_URL = url;
  const dir = path.join(codexDir, ".codex-acct-monitor");
  const children = [];
  async function open(poll) {
    const record = openTerminal(env, root, children.length, poll);
    children.push(record);
    await waitFor(() => fs.existsSync(record.marker), "wrapped child");
    return record.child.pid;
  }
  function sessions() {
    const result = runCli(["sessions", "--json"], env);
    assert.equal(result.status, 0, result.stderr);
    assert.doesNotMatch(result.stdout, /private-|private@|01920cb1|http:/);
    return JSON.parse(result.stdout);
  }
  try {
    assert.deepEqual(sessions(), []);
    const off = await open(0);
    assert.equal(fs.existsSync(dir), false);
    const old = await open(60);
    const followers = new Map([
      [await open(1), 1000],
      [await open(2), 2000],
    ]);
    const file = path.join(
      dir,
      fs.readdirSync(dir).find((s) => s.endsWith(".json")),
    );
    const read = () => JSON.parse(fs.readFileSync(file));
    const update = (fields) =>
      atomicWriteBytes(
        file,
        Buffer.from(JSON.stringify({ ...read(), ...fields })),
      );
    const before = fs.readFileSync(file);
    const rows = sessions();
    assert.equal(rows.length, 4);
    for (const row of rows) {
      assert.ok(Number.isInteger(row.elapsedSec) && row.elapsedSec >= 0);
      assert.equal(row.blocksSwitch, true);
      assert.equal(
        row.role,
        row.pid === old ? "leader" : row.pid === off ? "off" : "follower",
      );
    }
    const text = runCli(["sessions"], env).stdout;
    assert.match(text, new RegExp(`${old} +\\S+ +leader +yes`));
    assert.doesNotMatch(text, /private-|private@|01920cb1|http:/);
    assert.deepEqual(fs.readFileSync(file), before);
    assert.equal(calls, 2); // Independent --poll 0 startup plus the leader.
    assert.equal(read().pid, old);

    // Stall a real request, then expire its lease without waiting ten seconds.
    update({ refresh: true });
    await waitFor(() => release, "stalled leader request");
    assert.equal(read().busy, true);
    update({ expiresAt: 0 });
    await waitFor(() => read().usage?.primary?.usedPercent === 4, "takeover");
    const next = read();
    assert.ok(followers.has(next.pid));
    assert.equal(next.intervalMs, followers.get(next.pid));
    assert.equal(next.nextAt - next.checkedAt, next.intervalMs);
    assert.equal(children[1].child.exitCode, null);
    release();
    await waitFor(
      () => read().usage?.primary?.usedPercent === 5,
      "successor's next check",
    );
    assert.equal(read().owner, next.owner);
    assert.ok(read().checkedAt >= next.nextAt);
    assert.equal(calls, 5);
    assert.deepEqual(
      sessions()
        .filter((row) => row.role === "leader")
        .map((row) => row.pid),
      [next.pid],
    );
  } finally {
    release?.();
    for (const { marker } of children) fs.rmSync(marker, { force: true });
    await Promise.all(children.map(({ done }) => done));
    server.close();
  }
  assert.deepEqual(sessions(), []);
});

test("three auto terminals share polling and replace a crashed or exited leader", async () => {
  const { root, env, codexDir } = makeEnv();
  const requests = [];
  const { server, url } = await startMockUsageServer(() => {
    requests.push(Date.now());
    return {
      plan_type: "private-plan",
      rate_limit: {
        allowed: requests.length !== 2,
        primary_window: { used_percent: 10 },
      },
      credits: { balance: "private-balance" },
    };
  });
  const children = [];
  const dir = path.join(codexDir, ".codex-acct-monitor");
  function state() {
    const name = fs.readdirSync(dir).find((entry) => entry.endsWith(".json"));
    return name && JSON.parse(fs.readFileSync(path.join(dir, name)));
  }
  try {
    const live = path.join(codexDir, "auth.json");
    fs.writeFileSync(
      live,
      makeAuthJson("other@biz.com", "other-account", "other-login"),
    );
    assert.equal(runCli(["save", "other"], env).status, 0);
    fs.writeFileSync(
      live,
      makeAuthJson("private@biz.com", "private-account", "private-login"),
    );
    const original = fs.readFileSync(live);
    assert.equal(runCli(["save", "private-alias"], env).status, 0);
    const bin = path.join(root, "bin");
    fs.mkdirSync(bin);
    fs.writeFileSync(
      fakeCodexPath(bin),
      `#!/usr/bin/env node
import fs from "node:fs";
if (process.argv.includes("--help")) {
  console.log("--no-daemon");
} else {
  const file = process.env.CHILD_MARKER;
  fs.writeFileSync(file, "running");
  const parent = process.ppid;
  setInterval(() => {
    if (process.ppid !== parent || !fs.existsSync(file)) process.exit(0);
  }, 25);
  setTimeout(() => process.exit(1), 15000);
}
`,
      { mode: 0o755 },
    );
    const shared = {
      ...env,
      PATH: `${bin}:${env.PATH}`,
      CODEX_ACCT_USAGE_URL: url,
    };
    // An option that cannot be replayed prevents an account switch.
    for (let i = 0; i < 3; i++)
      children.push(openTerminal(shared, root, i, 1, ["--worktree"]));
    await waitFor(
      () => children.every(({ marker }) => fs.existsSync(marker)),
      "three live terminals",
    );
    assert.equal(requests.length, 1);
    await waitFor(() => requests.length >= 2, "second periodic sample");
    assert.ok(requests[1] - requests[0] >= 950);
    await waitFor(
      () =>
        children.every((c) =>
          c.stderr.includes("Shared account limit reached"),
        ),
      "shared warning",
    );
    assert.deepEqual(fs.readFileSync(live), original);
    assert.equal(requests.length, 2);
    const first = state();
    assert.doesNotMatch(
      JSON.stringify(first),
      /private-|private@|access_token|refresh_token|http:/,
    );
    assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
    const cache = fs.readdirSync(dir).find((entry) => entry.endsWith(".json"));
    assert.equal(fs.statSync(path.join(dir, cache)).mode & 0o777, 0o600);
    const report = JSON.parse(runCli(["doctor", "--json"], shared).stdout);
    assert.equal(
      report.checks.find((c) => c.name === "monitor").pid,
      first.pid,
    );
    const leader = children.find(({ child }) => child.pid === first.pid);
    leader.child.kill("SIGKILL");
    await leader.done;
    await waitFor(
      () => requests.length >= 3 && state()?.pid !== first.pid,
      "takeover after crash",
    );
    const second = state();
    const successor = children.find(({ child }) => child.pid === second.pid);
    fs.unlinkSync(successor.marker);
    assert.equal(await successor.done, 0, successor.stderr);
    await waitFor(
      () => requests.length >= 4 && state()?.pid,
      "takeover after clean exit",
    );
    const last = children.find(({ child }) => child.pid === state().pid);
    assert.notEqual(last, successor);
    fs.unlinkSync(last.marker);
    assert.equal(await last.done, 0, last.stderr);
    assert.equal(state(), undefined);
    assert.equal(requests.length, 4);
    assert.deepEqual(fs.readFileSync(live), original);
  } finally {
    for (const { child } of children) {
      if (child.exitCode === null && !child.signalCode) child.kill();
    }
    await Promise.all(children.map(({ done }) => done));
    server.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a shared limit moves all terminals to a healthy account and resumes each chat", async () => {
  const { root, env, codexDir } = makeEnv();
  const busyId = "01920cb1-45c8-781a-8562-2cef5593a501";
  const idleId = "01920cb1-45c8-781a-8562-2cef5593a502";
  const newId = "01920cb1-45c8-781a-8562-2cef5593a503";
  const reviewId = "01920cb1-45c8-781a-8562-2cef5593a504";
  let limited = false;
  const { server, url } = await startMockUsageServer((req) => ({
    rate_limit: {
      allowed: !(limited && req.headers["chatgpt-account-id"] === "acct-111"),
      primary_window: { used_percent: 10, reset_after_seconds: 900 },
    },
  }));
  const terminals = [];
  try {
    const live = path.join(codexDir, "auth.json");
    for (const [name, acct] of [
      ["seat2", "acct-222"],
      ["seat1", "acct-111"],
    ]) {
      fs.writeFileSync(live, makeAuthJson(`${name}@biz.com`, acct, name));
      assert.equal(runCli(["save", name], env).status, 0);
    }
    const locks = path.join(codexDir, "thread-writer-locks");
    fs.mkdirSync(locks);
    // One folder matches the UUID date. The other needs a full search.
    for (const [id, day, parent] of [
      [busyId, "2024/09/19", undefined],
      [reviewId, "2026/12/22", busyId],
      [idleId, "2026/12/22", undefined],
    ]) {
      const dir = path.join(codexDir, "sessions", day);
      fs.mkdirSync(dir, { recursive: true });
      const payload = { id, parent_thread_id: parent };
      fs.writeFileSync(
        path.join(dir, `rollout-${id}.jsonl`),
        JSON.stringify({ type: "session_meta", payload }) + "\n",
      );
    }
    const bin = path.join(root, "bin");
    const calls = path.join(root, "calls");
    const running = path.join(root, "running");
    fs.mkdirSync(bin);
    fs.writeFileSync(running, "");
    fs.writeFileSync(calls, "");
    fs.writeFileSync(
      path.join(bin, "codex"),
      `#!/bin/sh
cd "$CODEX_HOME/thread-writer-locks"
set -- node "$FAKE_CODEX" "$@"
for id in $HELD; do set -- flock -n --no-fork "$id.lock" "$@"; done
exec "$@"
`,
      { mode: 0o755 },
    );
    const fake = path.join(root, "fake.mjs");
    fs.writeFileSync(
      fake,
      `import fs from "node:fs";
const auth = JSON.parse(fs.readFileSync(process.env.CODEX_HOME + "/auth.json"));
const acct = auth.tokens.account_id;
fs.appendFileSync(process.env.CALLS, JSON.stringify([process.env.TERMINAL, acct, ...process.argv.slice(2)]) + "\\n");
setInterval(() => {
  if (!fs.existsSync(process.env.RUNNING)) process.exit(0);
  if (process.env.TERMINAL === "busy" && acct === "acct-111" && fs.existsSync(process.env.RUNNING + "-limit"))
    console.log("Your workspace is out of credits.");
}, 50);
`,
    );
    const open = (name, held, args) => {
      const child = spawn(process.execPath, [BIN, "auto", ...args], {
        env: {
          ...env,
          PATH: `${bin}:${env.PATH}`,
          CODEX_ACCT_USAGE_URL: url,
          CODEX_ACCT_FORCE_PTY: "1",
          FAKE_CODEX: fake,
          CALLS: calls,
          RUNNING: name === "blocker" ? running + "-blocker" : running,
          TERMINAL: name,
          HELD: held.join(" "),
        },
        stdio: ["pipe", "ignore", "pipe"],
      });
      const record = { child, stderr: "" };
      record.done = new Promise((resolve) => child.once("close", resolve));
      child.stderr.on("data", (buf) => (record.stderr += buf));
      terminals.push(record);
      return record;
    };
    const readCalls = () =>
      fs
        .readFileSync(calls, "utf8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((s) => JSON.parse(s));
    fs.writeFileSync(running + "-blocker", "");
    const shared = [
      open(
        "busy",
        [busyId, reviewId],
        ["--poll", "0.5", "--", "-m", "x", "old"],
      ),
      open("idle", [idleId], ["--poll", "0.5"]),
      open("new", [newId], ["--poll", "0.5"]),
    ];
    const blocker = open("blocker", [], ["--poll", "0"]);
    await waitFor(() => readCalls().length === 4, "four terminals");
    limited = true;
    fs.writeFileSync(running + "-limit", "");
    await waitFor(
      () =>
        shared.every(({ stderr }) =>
          stderr.includes(`sessions: PID ${blocker.child.pid}.`),
        ),
      "blocked switch",
    );
    assert.equal(readCalls().length, 4);
    assert.equal(parseAuthMeta(live).accountId, "acct-111");

    fs.unlinkSync(running + "-blocker");
    await blocker.done;
    await waitFor(() => readCalls().length === 7, "coordinated resume");
    await waitFor(() => {
      const report = runCli(["sessions", "--json"], env).stdout;
      return (
        report.match(/"follower"/g)?.length === 2 && report.includes('"leader"')
      );
    }, "monitor roles");
    assert.deepEqual(readCalls().slice(4).sort(), [
      [
        "busy",
        "acct-222",
        "--no-daemon",
        "resume",
        busyId,
        "-m",
        "x",
        "Continue from where you stopped.",
      ],
      ["idle", "acct-222", "--no-daemon", "resume", idleId],
      ["new", "acct-222", "--no-daemon"],
    ]);
    assert.equal(parseAuthMeta(live).accountId, "acct-222");
    await delay(1500);
    assert.equal(readCalls().length, 7);
    fs.unlinkSync(running);
    for (const { done, stderr } of shared) assert.equal(await done, 0, stderr);
    assert.deepEqual(
      fs.readdirSync(path.join(codexDir, ".codex-acct-locks")),
      [],
    );
  } finally {
    for (const { child } of terminals) {
      if (child.exitCode === null && !child.signalCode) child.kill();
    }
    fs.rmSync(path.join(root, "running"), { force: true });
    fs.rmSync(path.join(root, "running-blocker"), { force: true });
    await Promise.all(terminals.map(({ done }) => done));
    server.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a dead failover leader releases the waiting terminals on the old account", async () => {
  const { root, env, codexDir } = makeEnv();
  try {
    const live = path.join(codexDir, "auth.json");
    fs.writeFileSync(live, makeAuthJson("a@biz.com", "acct-111", "rt-a"));
    assert.equal(runCli(["save", "seat1"], env).status, 0);
    const dead = spawnSync("true").pid;
    const code = `
import { currentFailover, runFailover } from "${new URL("../src/failover.mjs", import.meta.url)}";
import { withSession } from "${new URL("../src/store.mjs", import.meta.url)}";
await withSession(async () => {
  const request = { version: 1, id: "x", pid: ${dead}, from: "seat1", to: "seat2" };
  console.log(currentFailover(), await runFailover(request));
}, true);`;
    const res = spawnSync(
      process.execPath,
      ["--input-type=module", "-e", code],
      {
        env,
        encoding: "utf8",
        timeout: 5000,
      },
    );
    assert.equal(res.stdout.trim(), "null seat1", res.stderr);
    assert.deepEqual(
      fs.readdirSync(path.join(codexDir, ".codex-acct-locks")),
      [],
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

function startMockUsageServer(usageByAccount) {
  return new Promise((resolve, reject) => {
    const server = http.createServer(async (req, res) => {
      const acctId = req.headers["chatgpt-account-id"] || "";
      const selected =
        typeof usageByAccount === "function"
          ? await usageByAccount(req)
          : usageByAccount[acctId];
      const payload = selected || {
        plan_type: "enterprise",
        rate_limit: {
          allowed: true,
          limit_reached: false,
          primary_window: { used_percent: 10 },
        },
        credits: {
          has_credits: true,
          unlimited: false,
          overage_limit_reached: false,
        },
      };
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(payload));
    });
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      resolve({ server, url: `http://127.0.0.1:${port}/usage` });
    });
  });
}

// Simulate Codex invoking its configured SessionStart command inside the child.
const runSessionHook = `
import { execFileSync } from "node:child_process";
execFileSync(process.execPath, [${JSON.stringify(BIN)}, "session-start"], {
  input: JSON.stringify({ hook_event_name: "SessionStart", session_id: "${THREAD}" }),
});
`;

test("auto never guesses or forks when the hook is missing or resume fails", async () => {
  const { root, codexDir, env } = makeEnv();
  // The first account hits its limit after Codex starts.
  const calls = path.join(root, "calls");
  const { server, url } = await startMockUsageServer((req) => ({
    rate_limit: {
      allowed:
        req.headers["chatgpt-account-id"] !== "acct-111" ||
        !fs.existsSync(calls),
    },
  }));
  env.CODEX_ACCT_USAGE_URL = url;
  try {
    const fakeBin = path.join(root, "bin");
    fs.mkdirSync(fakeBin);
    fs.writeFileSync(
      fakeCodexPath(fakeBin),
      `#!/usr/bin/env node
import fs from "node:fs";
fs.appendFileSync(process.env.CALLS, JSON.stringify(process.argv.slice(2)) + "\\n");
if (process.argv.includes("resume")) {
  console.error("invalid_encrypted_content");
  process.exit(3);
}
console.error("Usage limit reached");
process.exit(2);
`,
      { mode: 0o755 },
    );
    const live = path.join(codexDir, "auth.json");
    fs.writeFileSync(live, makeAuthJson("b@biz.com", "acct-222", "rt-b"));
    runCli(["save", "seat2"], env);
    fs.writeFileSync(live, makeAuthJson("a@biz.com", "acct-111", "rt-a"));
    runCli(["save", "seat1"], env);
    const checkHistory = await seedHistory(codexDir);
    const fakeEnv = {
      ...env,
      PATH: `${fakeBin}:${env.PATH}`,
      CALLS: calls,
      CODEX_ACCT_FORCE_PTY: "1",
    };
    const missing = await runCliAsync(["auto", "--poll", "0"], fakeEnv);
    assert.equal(missing.status, 2, missing.stderr);
    assert.match(missing.stderr, /Stopped before switching/);
    assert.equal(
      JSON.parse(fs.readFileSync(live)).tokens.account_id,
      "acct-111",
    );
    runCli(["use", "seat1"], env);
    const denied = await runCliAsync(["auto", "--", "resume", THREAD], fakeEnv);
    assert.equal(denied.status, 3, denied.stderr);
    assert.match(denied.stderr, /invalid_encrypted_content/);
    assert.deepEqual(
      fs
        .readFileSync(calls, "utf8")
        .trim()
        .split("\n")
        .map((s) => JSON.parse(s)),
      [["--no-daemon"], ["--no-daemon", "resume", THREAD]],
    );
    checkHistory();
  } finally {
    server.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("auto interactive session fails over mid-session when usage API confirms limit", async () => {
  const { root, codexDir, env } = makeEnv();
  let seat1Limited = false;
  const usageByAccount = {
    get "acct-111"() {
      return {
        plan_type: "enterprise",
        rate_limit: {
          allowed: !seat1Limited,
          limit_reached: seat1Limited,
          primary_window: {
            used_percent: seat1Limited ? 100 : 10,
            reset_after_seconds: 900,
          },
        },
        rate_limit_reached_type: seat1Limited
          ? { type: "workspace_member_credits_depleted", details: null }
          : null,
        credits: {
          has_credits: true,
          unlimited: false,
          overage_limit_reached: false,
        },
      };
    },
    "acct-222": {
      plan_type: "enterprise",
      rate_limit: {
        allowed: true,
        limit_reached: false,
        primary_window: { used_percent: 25, reset_after_seconds: 3600 },
      },
      credits: {
        has_credits: true,
        unlimited: false,
        overage_limit_reached: false,
      },
    },
  };

  const { server, url } = await startMockUsageServer(usageByAccount);
  const flagFile = path.join(root, "seat1_hit");
  // Flip seat1 to limited as soon as fake codex writes the marker file.
  const flipTimer = setInterval(() => {
    if (fs.existsSync(flagFile)) seat1Limited = true;
  }, 50);

  try {
    const fakeBin = path.join(root, "bin");
    fs.mkdirSync(fakeBin);
    const fakeCodex = fakeCodexPath(fakeBin);
    fs.writeFileSync(
      fakeCodex,
      `#!/usr/bin/env node
import fs from "node:fs";
${runSessionHook}
import path from "node:path";
const auth = JSON.parse(fs.readFileSync(path.join(process.env.CODEX_HOME, "auth.json"), "utf8"));
const acct = auth.tokens.account_id;
if (acct === "acct-111") {
  fs.writeFileSync(process.env.FLAG_FILE, "1");
  setTimeout(() => {
    console.log("Your workspace is out of credits. Ask your workspace owner to refill in order to continue.");
    console.log("Usage limit reached");
    console.log("Request a limit increase from your owner to continue using codex. Request increase?");
  }, 150);
  // Stay alive at the interactive prompt until watcher gracefully terminates us.
  setTimeout(() => process.exit(0), 10000);
} else {
  console.log("RESUMED_OK", acct, process.argv.slice(2).join(" "));
  process.exit(0);
}
`,
    );
    fs.chmodSync(fakeCodex, 0o755);

    const live = path.join(codexDir, "auth.json");
    fs.writeFileSync(live, makeAuthJson("a@biz.com", "acct-111", "rt-a"));
    runCli(["save", "seat1"], env);
    fs.writeFileSync(live, makeAuthJson("b@biz.com", "acct-222", "rt-b"));
    runCli(["save", "seat2"], env);
    runCli(["use", "seat1"], env);

    const res = await runCliAsync(
      [
        "auto",
        "--poll",
        "1",
        "--",
        "--model=test",
        "-C",
        "my project",
        "-a",
        "on-request",
        "--sandbox",
        "read-only",
        "initial prompt",
      ],
      {
        ...env,
        PATH: `${fakeBin}:${env.PATH}`,
        CODEX_ACCT_USAGE_URL: url,
        CODEX_ACCT_FORCE_PTY: "1",
        FLAG_FILE: flagFile,
      },
    );
    assert.equal(res.status, 0, res.stderr + res.stdout);
    assert.ok(
      res.stdout.includes(
        `RESUMED_OK acct-222 --no-daemon resume ${THREAD} --model=test -C my project -a on-request --sandbox read-only Continue from where you stopped.`,
      ),
      res.stdout,
    );
    assert.match(res.stderr, /'seat1' hit limit -> switched to 'seat2'/);
  } finally {
    clearInterval(flipTimer);
    server.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("auto stops cleanly when the last usable seat hits its limit mid-session", async () => {
  const { root, codexDir, env } = makeEnv();
  let seat1Limited = false;
  const usageByAccount = {
    get "acct-111"() {
      return {
        plan_type: "enterprise",
        rate_limit: {
          allowed: !seat1Limited,
          limit_reached: seat1Limited,
          primary_window: {
            used_percent: seat1Limited ? 100 : 10,
            reset_after_seconds: 900,
          },
        },
        credits: {
          has_credits: true,
          unlimited: false,
          overage_limit_reached: false,
        },
      };
    },
    "acct-222": {
      plan_type: "enterprise",
      rate_limit: {
        allowed: false,
        limit_reached: true,
        primary_window: { used_percent: 100, reset_after_seconds: 3600 },
      },
      credits: {
        has_credits: true,
        unlimited: false,
        overage_limit_reached: false,
      },
    },
  };
  const { server, url } = await startMockUsageServer(usageByAccount);
  const flagFile = path.join(root, "seat1_hit");
  const flipTimer = setInterval(() => {
    if (fs.existsSync(flagFile)) seat1Limited = true;
  }, 50);

  try {
    const fakeBin = path.join(root, "bin");
    fs.mkdirSync(fakeBin);
    const fakeCodex = fakeCodexPath(fakeBin);
    fs.writeFileSync(
      fakeCodex,
      `#!/usr/bin/env node
import fs from "node:fs";
fs.writeFileSync(process.env.FLAG_FILE, "1");
setTimeout(() => console.log("You've hit your usage limit. Try again later."), 150);
setTimeout(() => process.exit(0), 10000);
`,
    );
    fs.chmodSync(fakeCodex, 0o755);

    const live = path.join(codexDir, "auth.json");
    fs.writeFileSync(live, makeAuthJson("a@biz.com", "acct-111", "rt-a"));
    runCli(["save", "seat1"], env);
    fs.writeFileSync(live, makeAuthJson("b@biz.com", "acct-222", "rt-b"));
    runCli(["save", "seat2"], env);
    runCli(["use", "seat1"], env);

    const res = await runCliAsync(["auto", "--poll", "1"], {
      ...env,
      PATH: `${fakeBin}:${env.PATH}`,
      CODEX_ACCT_USAGE_URL: url,
      CODEX_ACCT_FORCE_PTY: "1",
      CODEX_ACCT_NO_NOTIFY: "1",
      FLAG_FILE: flagFile,
    });
    assert.equal(res.status, 0, res.stderr + res.stdout);
    assert.doesNotMatch(res.stderr, /Error:/);
    assert.match(
      res.stderr,
      /'seat1' hit its limit and no healthy fallback account is available/,
    );
    assert.match(res.stderr, /Earliest reset: 'seat1' in ~/);
  } finally {
    clearInterval(flipTimer);
    server.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a killed Codex leaves no terminal modes, old reports or raw input", async (t) => {
  const probe = spawnSync("script", ["--version"], { encoding: "utf8" });
  if (!/\butil-linux\b/.test(probe.stdout ?? "")) return t.skip("no PTY");
  const { root, storeDir, env, bin } = wrapperFixture(
    t,
    '#!/bin/sh\nstty raw -echo\nprintf \'\\033[?1049h%b\\033[?1003h\\033[>9uCODEX_UI\' "$LEAVE_ALT"\n: > "$FLAG_FILE"\nexec sleep 15\n',
  );
  env.FLAG_FILE = path.join(root, "started");
  const { server, url } = await startMockUsageServer(() => ({
    rate_limit: { allowed: !fs.existsSync(env.FLAG_FILE) },
  }));
  t.after(() => server.close());
  env.CODEX_ACCT_USAGE_URL = url;

  const command =
    '"$NODE_BIN" "$ACCT_BIN" auto --poll 1; printf READY; IFS= read -r line; echo "GOT[$line]"';
  for (const { alt, plain, leave } of [
    { alt: true, plain: false, leave: "\x1b[?1049l" },
    // A second 1049l could move the cursor to an old position.
    { alt: false, plain: false, leave: "" },
    { alt: false, plain: true, leave: "\x1b7\x1b[?1049l\x1b8" },
  ]) {
    env.LEAVE_ALT = alt ? "" : "\\033[?1049l";
    fs.rmSync(env.FLAG_FILE, { force: true });
    fs.rmSync(path.join(storeDir, "state.json"), { force: true });
    if (plain) {
      fs.writeFileSync(path.join(bin, "script"), "#!/bin/sh\nexit 9\n", {
        mode: 0o755,
      });
    }
    const term = spawn("/usr/bin/script", ["-qefc", command, "/dev/null"], {
      env: {
        ...env,
        SHELL: "/bin/sh",
        NODE_BIN: process.execPath,
        ACCT_BIN: BIN,
      },
    });
    t.after(() => term.kill());
    let screen = "";
    let replied = false;
    let typed = false;
    term.stdout.on("data", (data) => {
      screen += data.toString("utf8");
      if (!replied && screen.includes("\x1b[5n")) {
        replied = true;
        // The cleanup must also end if the terminal does not reply.
        const reply = plain ? "" : "\x1b[0n";
        term.stdin.write(`\x1b[<35;74;40M\x1b[9;5:3u${reply}`);
        setTimeout(() => term.stdin.write("\x1b[<35;74;40M"), 50);
      }
      if (!typed && screen.includes("READY")) {
        typed = true;
        term.stdin.write("typed\n");
      }
    });
    const timer = setTimeout(() => term.kill(), 15_000);
    await once(term, "close");
    clearTimeout(timer);

    const label = JSON.stringify({ alt, plain, screen });
    const after = screen.slice(screen.indexOf("CODEX_UI"));
    assert.ok(screen.includes("CODEX_UI"), label);
    assert.ok(after.includes("\x1b[?1003l"), label);
    assert.ok(after.includes("\x1b[<1u"), label);
    assert.equal(after.includes("\x1b[?1049l"), leave !== "", label);
    assert.ok(after.includes(`${leave}\x1b[?2026l`), label);
    assert.ok(after.indexOf("\x1b[?1003l") < after.indexOf("STOPPED:"), label);
    assert.doesNotMatch(after, /35;74;40M|9;5:3u/, label);
    // In raw mode, the lines end without a carriage return.
    assert.match(after, /STOPPED:[^\n]*\r\n/, label);
    assert.match(after, /GOT\[typed\]/, label);
  }
});

test("another terminal cannot change a shared login while a wrapped child is running", async () => {
  const { root, env, codexDir, storeDir } = makeEnv();
  const { server, url } = await startMockUsageServer({});
  try {
    const live = path.join(codexDir, "auth.json");
    const fakeBin = path.join(root, "bin");
    fs.mkdirSync(fakeBin);
    fs.writeFileSync(
      fakeCodexPath(fakeBin),
      `#!/usr/bin/env node
import { spawnSync } from "node:child_process";
for (const args of [["use", "seat1"], ["add", "new"], ["next", "--offline"]]) {
  const res = spawnSync(process.execPath, [${JSON.stringify(BIN)}, ...args], { encoding: "utf8" });
  if (!res.status || !res.stderr.includes("Another codex-acct session")) {
    console.error(res.stderr);
    process.exit(1);
  }
}
console.log("GUARDED");
`,
      { mode: 0o755 },
    );
    for (const n of [1, 2]) {
      fs.writeFileSync(
        live,
        makeAuthJson(`u${n}@biz.com`, "shared", `rt-${n}`, "team", `user-${n}`),
      );
      assert.equal(runCli(["save", `seat${n}`], env).status, 0);
    }
    const before = fs.readFileSync(live);
    for (const args of [
      ["auto", "--poll", "0"],
      ["exec", "hello"],
    ]) {
      const res = await runCliAsync(args, {
        ...env,
        PATH: `${fakeBin}:${env.PATH}`,
        CODEX_ACCT_USAGE_URL: url,
      });
      assert.equal(res.status, 0, res.stderr);
      assert.match(res.stdout, /GUARDED/);
      assert.deepEqual(fs.readFileSync(live), before);
    }
    assert.deepEqual(
      fs.readdirSync(path.join(codexDir, ".codex-acct-locks")),
      [],
    );
    assert.deepEqual(fs.readdirSync(path.join(storeDir, "locks")), []);
    assert.equal(runCli(["use", "seat1"], env).status, 0);
  } finally {
    server.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("an external login change stops recovery and never overwrites the new login", () => {
  const { root, env, codexDir, storeDir } = makeEnv();
  try {
    const live = path.join(codexDir, "auth.json");
    const fakeBin = path.join(root, "bin");
    fs.mkdirSync(fakeBin);
    const original = makeAuthJson("a@biz.com", "a", "rt-a");
    const external = makeAuthJson("b@biz.com", "b", "rt-b");
    fs.writeFileSync(live, external);
    assert.equal(runCli(["save", "b"], env).status, 0);
    fs.writeFileSync(live, original);
    assert.equal(runCli(["save", "a"], env).status, 0);
    fs.writeFileSync(
      fakeCodexPath(fakeBin),
      `#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
fs.writeFileSync(path.join(process.env.CODEX_HOME, "auth.json"), process.env.EXTERNAL_LOGIN);
console.error("Usage limit reached");
process.exit(2);
`,
      { mode: 0o755 },
    );
    for (const args of [
      ["auto", "--poll", "0"],
      ["exec", "hello"],
    ]) {
      fs.writeFileSync(live, original);
      const res = runCli(args, {
        ...env,
        EXTERNAL_LOGIN: external,
        PATH: `${fakeBin}:${env.PATH}`,
      });
      assert.notEqual(res.status, 0);
      assert.match(res.stderr, /active login changed/);
      assert.equal(fs.readFileSync(live, "utf8"), external);
      assert.equal(fs.existsSync(path.join(storeDir, "state.json")), false);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("auto session ignores false-positive 'rate limit' text when account is healthy", async () => {
  const { root, codexDir, env } = makeEnv();
  const { server, url } = await startMockUsageServer({
    "acct-111": {
      plan_type: "enterprise",
      rate_limit: {
        allowed: true,
        limit_reached: false,
        primary_window: { used_percent: 15 },
      },
      credits: {
        has_credits: true,
        unlimited: false,
        overage_limit_reached: false,
      },
    },
    "acct-222": {
      plan_type: "enterprise",
      rate_limit: {
        allowed: true,
        limit_reached: false,
        primary_window: { used_percent: 50 },
      },
      credits: {
        has_credits: true,
        unlimited: false,
        overage_limit_reached: false,
      },
    },
  });

  try {
    const fakeBin = path.join(root, "bin");
    fs.mkdirSync(fakeBin);
    const fakeCodex = fakeCodexPath(fakeBin);
    fs.writeFileSync(
      fakeCodex,
      `#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
const auth = JSON.parse(fs.readFileSync(path.join(process.env.CODEX_HOME, "auth.json"), "utf8"));
console.log("Discussing HTTP 429 rate limit handling in Express middleware...");
setTimeout(() => {
  console.log("DONE_CLEAN", auth.tokens.account_id);
  process.exit(0);
}, 700);
`,
    );
    fs.chmodSync(fakeCodex, 0o755);

    const live = path.join(codexDir, "auth.json");
    fs.writeFileSync(live, makeAuthJson("a@biz.com", "acct-111", "rt-a"));
    runCli(["save", "seat1"], env);
    fs.writeFileSync(live, makeAuthJson("b@biz.com", "acct-222", "rt-b"));
    runCli(["save", "seat2"], env);

    const res = await runCliAsync(["auto", "--poll", "0"], {
      ...env,
      PATH: `${fakeBin}:${env.PATH}`,
      CODEX_ACCT_USAGE_URL: url,
      CODEX_ACCT_FORCE_PTY: "1",
    });
    assert.equal(res.status, 0, res.stderr + res.stdout);
    assert.match(res.stdout, /DONE_CLEAN acct-222/);
    assert.doesNotMatch(res.stderr, /hit limit -> switched/);
  } finally {
    server.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("auto stays sticky on active healthy account instead of switching to lower-usage seat", async () => {
  const { root, codexDir, env } = makeEnv();
  const { server, url } = await startMockUsageServer({
    "acct-111": {
      plan_type: "enterprise",
      rate_limit: {
        allowed: true,
        limit_reached: false,
        primary_window: { used_percent: 45 },
      },
      credits: {
        has_credits: true,
        unlimited: false,
        overage_limit_reached: false,
      },
    },
    "acct-222": {
      plan_type: "enterprise",
      rate_limit: {
        allowed: true,
        limit_reached: false,
        primary_window: { used_percent: 0 },
      },
      credits: {
        has_credits: true,
        unlimited: false,
        overage_limit_reached: false,
      },
    },
  });

  try {
    const fakeBin = path.join(root, "bin");
    fs.mkdirSync(fakeBin);
    const fakeCodex = fakeCodexPath(fakeBin);
    fs.writeFileSync(
      fakeCodex,
      `#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
const auth = JSON.parse(fs.readFileSync(path.join(process.env.CODEX_HOME, "auth.json"), "utf8"));
console.log("RAN_ON", auth.tokens.account_id);
`,
    );
    fs.chmodSync(fakeCodex, 0o755);

    const live = path.join(codexDir, "auth.json");
    fs.writeFileSync(live, makeAuthJson("a@biz.com", "acct-111", "rt-a"));
    runCli(["save", "seat1"], env);
    fs.writeFileSync(live, makeAuthJson("b@biz.com", "acct-222", "rt-b"));
    runCli(["save", "seat2"], env);
    runCli(["use", "seat1"], env);

    const checkHistory = await seedHistory(codexDir);
    const res = await runCliAsync(
      ["auto", "--poll", "0", "--", "resume", "--all"],
      {
        ...env,
        PATH: `${fakeBin}:${env.PATH}`,
        CODEX_ACCT_USAGE_URL: url,
      },
    );
    assert.equal(res.status, 0, res.stderr + res.stdout);
    assert.match(res.stdout, /RAN_ON acct-111/);
    assert.doesNotMatch(res.stderr, /Auto-selected 'seat2'/);
    checkHistory();
  } finally {
    server.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("auto stops cleanly and notifies earliest reset when all accounts are limited", async () => {
  const { root, codexDir, env } = makeEnv();
  const { server, url } = await startMockUsageServer({
    "acct-111": {
      plan_type: "enterprise",
      rate_limit: {
        allowed: false,
        limit_reached: true,
        primary_window: { used_percent: 100, reset_after_seconds: 5400 },
      },
      credits: {
        has_credits: true,
        unlimited: false,
        overage_limit_reached: false,
      },
    },
    "acct-222": {
      plan_type: "enterprise",
      rate_limit: {
        allowed: false,
        limit_reached: true,
        primary_window: { used_percent: 100, reset_after_seconds: 1200 },
      },
      credits: {
        has_credits: true,
        unlimited: false,
        overage_limit_reached: false,
      },
    },
  });

  try {
    const fakeBin = path.join(root, "bin");
    fs.mkdirSync(fakeBin);
    const fakeCodex = fakeCodexPath(fakeBin);
    fs.writeFileSync(
      fakeCodex,
      "#!/usr/bin/env node\nconsole.log('SHOULD_NOT_RUN');\n",
    );
    fs.chmodSync(fakeCodex, 0o755);

    const live = path.join(codexDir, "auth.json");
    fs.writeFileSync(live, makeAuthJson("a@biz.com", "acct-111", "rt-a"));
    runCli(["save", "seat1"], env);
    fs.writeFileSync(live, makeAuthJson("b@biz.com", "acct-222", "rt-b"));
    runCli(["save", "seat2"], env);

    const res = await runCliAsync(["auto"], {
      ...env,
      PATH: `${fakeBin}:${env.PATH}`,
      CODEX_ACCT_USAGE_URL: url,
      CODEX_ACCT_NO_NOTIFY: "1",
    });
    assert.equal(res.status, 0, res.stderr + res.stdout);
    assert.doesNotMatch(res.stdout, /SHOULD_NOT_RUN/);
    assert.doesNotMatch(res.stderr, /Error:/);
    assert.match(res.stderr, /STOPPED:/);
    assert.match(res.stderr, /Earliest reset: 'seat2' in ~20m/);
  } finally {
    server.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
